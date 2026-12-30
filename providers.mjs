import { idFor } from './store.mjs'

export class Unavailable extends Error {
  constructor(code = 'upstream_error') { super(code); this.code = code }
}
export function check(ok, reason) {
  if (!ok) throw new Unavailable(reason)
}
export const text = v => typeof v === 'string' ? v.trim().slice(0, 120) : ''
export const norm = v => text(v).normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
export const label = v => norm(v).replace(/路$/, '')
export const validId = v => typeof v === 'string' && /^[\w.:-]{1,96}$/.test(v)
const list = v => {
  check(Array.isArray(v) && v.every(x => x && typeof x === 'object' && !Array.isArray(x)))
  return v
}
const integer = v => Number.isSafeInteger(v) && v >= 0
const time = v => /^\d\d:\d\d$/.test(text(v)) ? text(v) : ''
const money = v => typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? v + '元' : text(v)
export const pair = (a, b) => norm(a.from) === norm(b.from) && norm(a.to) === norm(b.to)

export function makeRequest(env = process.env, send = fetch) {
  return async function request(provider, method, params, timeout) {
    let url, body
    const headers = { Accept: 'application/json' }
    if (provider === 'az') {
      url = new URL('https://v1.apizero.cn/api/bus-realtime')
      headers['Content-Type'] = 'application/json'
      if (env.APIZERO_API_KEY) headers.Authorization = 'Bearer ' + env.APIZERO_API_KEY
      body = JSON.stringify({ type: method, ...params })
    } else if (provider === 'amap') {
      check(env.AMAP_KEY)
      url = new URL('https://restapi.amap.com/v3/bus/' + method)
      url.search = new URLSearchParams({ ...params, key: env.AMAP_KEY, extensions: 'all', output: 'JSON' })
    } else {
      url = new URL('https://ts-api.tundrey.com/v1/' + method)
      url.search = new URLSearchParams(params)
    }
    const signal = AbortSignal.timeout(timeout)
    try {
      const res = await send(url, { method: body ? 'POST' : 'GET', headers, body, redirect: 'error', signal })
      if (!res.ok || !res.headers.get('content-type')?.includes('json')) {
        await res.body?.cancel()
        throw new Unavailable(res.status === 429 ? 'upstream_rate_limited' : 'upstream_error')
      }
      let size = 0
      const chunks = []
      for await (const chunk of res.body) {
        size += chunk.length
        check(size <= 2_097_152)
        chunks.push(chunk)
      }
      const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      check(result && typeof result === 'object')
      if (provider === 'az') {
        check(result.code === 0 && result.data && typeof result.data === 'object',
          result.code === 429 ? 'upstream_rate_limited' : 'upstream_error')
        if (params.city && result.data.city)
          check(norm(params.city).replace(/市$/, '') === norm(result.data.city).replace(/市$/, ''))
        return result.data
      }
      if (provider === 'amap') check(result.status === '1')
      return result
    } catch (err) {
      if (err instanceof Unavailable) throw err
      throw new Unavailable(signal.aborted ? 'upstream_timeout' : 'upstream_error')
    }
  }
}

export function cities(raw, backup, db) {
  const rows = list(raw.cities).flatMap(c => {
    const name = text(backup ? c.name : c.cityName)
      .replace(/^(?:中国|中國)?(香港|澳门|澳門|台湾|臺灣)(?:特别行政区|特別行政區|省)?/u,
        (_, region) => '中国' + region.replace('澳門','澳门').replace('臺灣','台湾'))
    if (!name || (!backup && (typeof c.cityId !== 'string' || !/^\d{3,5}$/.test(c.cityId)))) return []
    if (!backup) {
      const known = db.cityName(c.cityId)
      check(!known || known === name)
    }
    return [{ id: db.cityId(name, backup ? undefined : c.cityId), name, pinyin: text(c.pinyin), hot: c.hot === true }]
  })
  check(rows.length)
  return rows
}

function group(rows) {
  const out = new Map()
  for (const { groupId, name, ...dir } of rows) {
    if (!validId(dir.id) || !name || !dir.from || !dir.to) continue
    if (!out.has(groupId)) out.set(groupId, { id: groupId, label: name, directions: [] })
    const dirs = out.get(groupId).directions
    if (!dirs.some(d => d.id === dir.id)) dirs.push(dir)
  }
  return [...out.values()]
}

export function primaryLines(raw) {
  const rows = []
  for (const r of list(raw)) {
    if (r.isSubway) continue
    const dirs = r.directions?.length ? list(r.directions) : [r]
    const name = text(r.name)
    const groupId = validId(r.lineNo) ? 'route:' + r.lineNo + ':' + norm(name) : 'line:' + dirs[0].lineId
    for (const d of dirs) rows.push({ groupId, name, id: d.lineId, from: text(d.startSn), to: text(d.endSn), index: d.direction === 1 ? 2 : 1 })
  }
  const lines = group(rows)
  check(!rows.length || lines.length)
  return lines
}

function altDir(city, name, from, to, index, extra = {}) {
  name = text(name)
  from = text(from)
  to = text(to)
  return { id: idFor(city, name, from, to, index), groupId: idFor(city,name), name, from, to, index, ...extra }
}

export function search(raw, source, city) {
  const stops = new Map()
  let lines
  if (source === 'primary') {
    lines = primaryLines(raw.lines)
    for (const r of list(raw.stations)) {
      if (r.isSubway || !validId(r.physicalStId) || !text(r.sn)) continue
      const namesake = validId(r.namesakeStId) ? r.namesakeStId : ''
      const id = r.physicalStId + '|' + namesake
      if (!stops.get(id)?.stationId)
        stops.set(id, { id, name: text(r.sn), physical: r.physicalStId, namesake, stationId: validId(r.sId) ? r.sId : '' })
    }
    check(!raw.stations.some(s => !s.isSubway) || stops.size)
  } else {
    const rows = []
    for (const r of list(raw.lines)) {
      if (r.queryable === false || r.kind === 'subway') continue
      if (source === 'amap') {
        rows.push(altDir(city, text(r.name).split('(')[0], r.start_stop, r.end_stop, 1, { amapId: r.id }))
      } else {
        rows.push(altDir(city,r.line,r.start,r.end,1))
        if (r.has_reverse) rows.push(altDir(city,r.line,r.end,r.start,2))
      }
    }
    lines = group(rows)
    for (const r of list(raw.stations)) {
      if (r.queryable === false || r.kind === 'subway' || !text(r.name)) continue
      const physical = idFor(city, r.name, r.station_id || r.id)
      stops.set(physical, { id: physical + '|', physical, name: text(r.name), namesake: '', stationId: '',
        azId: source === 'az' ? text(r.station_id) : '', amapId: source === 'amap' ? text(r.id) : '' })
    }
  }
  return { lines, stops: [...stops.values()] }
}

export function detail(raw, source, ref) {
  let name, from, to, first, last, fare, stops
  if (source === 'primary') {
    const r = raw.line
    check(r && r.lineId === ref.id)
    name = r.name; from = r.startSn; to = r.endSn
    first = r.firstTime; last = r.lastTime; fare = r.price
    stops = list(raw.stations).map(s => ({ order:s.order, name:s.sn }))
  } else if (source === 'az') {
    name = raw.line; from = raw.start; to = raw.end
    first = raw.first_time; last = raw.last_time; fare = raw.price
    stops = list(raw.stops)
  } else {
    const matches = list(raw.buslines).filter(b => label(text(b.name).split('(')[0]) === label(ref.name)
      && pair(ref, {from:b.start_stop,to:b.end_stop}))
    check(matches.length === 1)
    const r = matches[0]
    name = ref.name; from = r.start_stop; to = r.end_stop
    first = r.start_time; last = r.end_time; fare = r.total_price || r.basic_price
    stops = list(r.busstops).map((s, i) => ({ name:s.name, order:i+1 }))
  }
  check(text(name) && text(from) && text(to) && stops.length && stops.length <= 512)
  check(!ref.from || (pair({from,to},ref) && label(name) === label(ref.name)))
  check(stops.every(s => integer(s.order) && s.order > 0 && text(s.name)) &&
    new Set(stops.map(s => s.order)).size === stops.length)
  stops.sort((a,b) => a.order - b.order)
  const stations = stops.map(s => text(s.name))
  const targetStopName = stations.at(-1)
  const fmt = s => time(text(s).replace(/^(\d\d)(\d\d)$/, '$1:$2'))
  return { name:text(name), from:text(from), to:text(to), stations, orders:stops.map(s=>s.order), targetOrder:stops.at(-1).order, targetStopName,
    targetIsTerminal:norm(to) === norm(targetStopName), schedule:{ first:fmt(first), last:fmt(last), fare:money(fare) } }
}

export function vehicles(raw, source, route) {
  const backup = source === 'az'
  if (backup) {
    check(label(raw.line) === label(route.name) && pair(route,{ from:raw.start, to:raw.end }), 'wrong_direction')
  } else check(raw.targetOrder === route.targetOrder)
  const buses = list(raw.buses)
  check(buses.length <= 200 && (!backup || raw.bus_count == null || raw.bus_count === buses.length))
  const items = []
  const unlocatedEtas = []
  for (const b of buses) {
    const name = text(backup ? b.station : b.nextStop)
    const eta = b.eta?.travelTime
    if (!name) {
      if (!backup && integer(eta)) unlocatedEtas.push(eta)
      continue
    }
    items.push({ id:'vehicle-' + (items.length+1), ...(backup
      ? { state:'current', stopName:name, etaSeconds:null }
      : { state:'next_stop', nextStopName:name, etaSeconds:integer(eta) ? eta : null }) })
  }
  return { vehicles:items, missingNextStopCount:buses.length-items.length, unlocatedEtas, current:backup }
}

function arrivalTime(value, backup) {
  if (!integer(value)) return ''
  const ms = backup && value < 1e10 ? value*1000 : value
  return ms >= Date.UTC(2000,0) && ms < Date.UTC(2100,0) ? new Date(ms).toISOString() : ''
}

export function station(raw, source, city, ref) {
  const arrivals = []
  const missing = new Map()
  const rows = []
  function collect(buses, dir, name, order) {
    for (const b of list(buses)) {
      const az = source === 'az'
      const minutes = b.travel_minutes
      const etaSeconds = az ? (Number.isFinite(minutes) && minutes>=0 ? Math.round(minutes*60) : -1) : b.travelTime
      check(validId(dir.id) && text(name))
      if (!integer(etaSeconds)) {
        missing.set(dir.id,(missing.get(dir.id) || 0)+1)
        continue
      }
      const at = az ? b.arrival_timestamp : b.arrivalTime
      arrivals.push({ lineId:dir.id, lineName:text(name), from:text(dir.from), to:text(dir.to),
        targetOrder:order, etaSeconds, arrivalAt:arrivalTime(at,az),
        distanceMeters:integer(b.distanceToDest) ? b.distanceToDest : null, capacity:integer(b.capacity) ? b.capacity : null })
    }
  }
  let lines
  if (source === 'primary') {
    const ss = list(raw.stations).filter(s => !ref.stationId || s.sId === ref.stationId)
    check(ss.length === 1, 'unmatched_stop')
    const listAt = list(ss[0].lines)
    lines = primaryLines(listAt)
    for (const r of listAt) {
      if (!r.isSubway) collect(r.buses, {id:r.lineId,from:r.startSn,to:r.endSn},r.name,r.targetOrder)
    }
  } else if (source === 'az') {
    check(norm(raw.station) === norm(ref.name) && !raw.partial, 'unmatched_stop')
    for (const r of list(raw.lines)) {
      for (const d of list(r.directions)) {
        if (ref.azId && ref.azId !== d.station_id) continue
        check(d.bus_count == null || d.bus_count === d.buses?.length)
        const dir = altDir(city,r.line,d.start,d.terminal,d.direction === 2 ? 2 : 1)
        rows.push(dir)
        collect(d.buses, dir, r.line)
      }
    }
    lines = group(rows)
    check(!raw.lines.length || lines.length || arrivals.length, 'unmatched_stop')
  } else {
    const ss = list(raw.busstops).filter(s => norm(s.name) === norm(ref.name) && (!ref.amapId || s.id === ref.amapId))
    check(ss.length === 1, 'unmatched_stop')
    lines = search({ lines:ss[0].buslines, stations:[] },'amap',city).lines
    check(lines.length)
  }
  arrivals.sort((a,b) => a.etaSeconds - b.etaSeconds)
  const missingByLine = Array.from(missing,([lineId,count])=>({lineId,count}))
  const missingTimeCount = missingByLine.reduce((n,line)=>n+line.count,0)
  return { lines, arrivals:arrivals.slice(0,200), missingTimeCount, missingByLine }
}
