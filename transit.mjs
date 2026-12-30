import { CITIES, SEARCH, STATIONS, SCHEDULE, HISTORY, LIVE } from './store.mjs'
import { check, Unavailable, makeRequest, cities, search, detail, vehicles, station, label, norm, pair, validId } from './providers.mjs'

const sourceNames = {primary:'车来了 · Tundrey', az:'ApiZero', amap:'高德地图'}
const stamp = row => new Date(row.stamp).toISOString()
const beijing = ms => new Date(ms + 8 * 3600_000).toISOString().slice(5,19).replace('T',' ') + ' 北京时间'
function info(row, extra = '') {
  return [sourceNames[row.data.source], row.cached && '缓存', extra, '更新于 ' + beijing(row.stamp)].filter(Boolean).join(' · ')
}
const key = (...parts) => JSON.stringify(parts)
const reference = (city, id, sid = '') => 'ref:' + key(city,id,sid)
const primary = 'primary'

function timetable(base, saved) {
  const current = {data:base.data.schedule,stamp:base.stamp}
  if (!saved || base.stamp-saved.stamp >= SCHEDULE) return current
  // A weekly response can omit a fare or time that is still valid. Keep the
  // daily snapshot together with its original timestamp in that case.
  if (saved.stamp > base.stamp || ['first','last','fare'].some(k=>saved.data[k] && !current.data[k]))
    return saved
  return current
}

export class Transit {
  constructor(db, routes, {env = process.env, request = makeRequest(env)} = {}) {
    this.db = db
    this.routes = routes
    this.request = request
    this.amap = !!env.AMAP_KEY
    const limit = Number(env.APIZERO_DAILY_LIMIT ?? (env.APIZERO_API_KEY ? 20 : 2))
    this.limit = Number.isSafeInteger(limit) && limit > 0 ? (env.APIZERO_API_KEY ? limit : Math.min(limit,2)) : 0
    this.startAz = 0
    this.db.cityId('启东','383')
  }

  // A cold query can involve a search, a stop list and a live call.
  // Bound the entire chain below the page's 15 s timeout.
  async call(ctx, source, method, params) {
    if (source === primary && params.city_id) {
      const city_id = this.db.primaryCity(params.city_id)
      check(city_id,'unsupported')
      params = {...params,city_id}
    }
    if (source === 'az') {
      // Polling may reuse a valid backup cache entry, but never buy another one.
      check(!ctx.auto,'upstream_rate_limited')
      const day = new Date(Date.now()+8*3600_000).toISOString().slice(0,10)
      const counter = 'quota:' + day
      const count = this.db.get(counter)?.data || 0
      check(count < this.limit,'upstream_rate_limited')
      const start = Math.max(Date.now(),this.startAz)
      check(start+100 < ctx.end,'upstream_timeout')
      this.db.put(counter,count+1)
      this.startAz = start+510
      if (start>Date.now()) await new Promise(done => setTimeout(done,start-Date.now()))
    }
    const timeout = Math.min(source === primary ? 3800 : 3100,ctx.end-Date.now())
    check(timeout > 100,'upstream_timeout')
    return this.request(source,method,params,timeout)
  }

  refresh(k, load) {
    if (this.db.pending.has(k)) return
    this.db.once(k,load).catch(err => {
      // A failed refresh leaves the original value and its timestamp intact.
      if (!(err instanceof Unavailable)) console.error('Background refresh failed:',err.name)
    })
  }

  // Only failures advance to the next provider. A validated [] is a success.
  async choose(kind, args, ttl, handlers) {
    let failure
    for (const [source, fn] of Object.entries(handlers)) {
      if (!fn || (source === 'amap' && !this.amap)) continue
      const k = (ttl === LIVE ? 'live:' : 'static:') + key(kind,args,source)
      try {
        return await this.db.load(k,ttl,async () => {
          const data = await fn()
          return { source, ...data }
        })
      } catch(err) {
        if (!(err instanceof Unavailable)) throw err
        failure ||= err
      }
    }
    throw failure || new Unavailable()
  }

  // Keep the existing SQLite keys so previously cached data works after an upgrade.
  async cached(kind, args, ttl, handlers) {
    const k = 'last:' + key(kind,args)
    const old = this.db.get(k,ttl+HISTORY)
    const load = async () => {
      const next = await this.choose(kind,args,ttl,handlers)
      if (!old || old.data.source !== next.data.source || old.stamp !== next.stamp)
        this.db.put(k,next.data,next.stamp)
      return next
    }
    // A primary-only lookup must never use a backup's city or line IDs.
    if (old && handlers[old.data.source]) {
      if (this.db.now()-old.stamp >= ttl) {
        this.refresh(k,load)
        return {...old,stale:true}
      }
      if (old.data.source === primary) return old
    }
    // On a fresh backup hit, still try to recover the primary immediately.
    return load()
  }

  async directory(ctx, onlyPrimary = false) {
    const save = (raw,backup) => this.db.transaction(()=>({cities:cities(raw,backup,this.db)}))
    return this.cached('cities',[],CITIES,{
      primary:async () => save(await this.call(ctx,primary,'cities',{hot_only:'false'}),false),
      az:!onlyPrimary && (async () => save(await this.call(ctx,'az','cities',{}),true))
    })
  }

  remember(city, data) {
    for (const r of data.lines)
      for (const d of r.directions) this.db.put(reference(city,d.id),{...d,name:r.label})
    for (const s of data.stops || [])
      this.db.put(reference(city,s.physical,s.stationId),s)
  }

  async lookup(ctx, keyword, onlyPrimary = false) {
    const {city,cityName} = ctx
    const combined = async source => {
      const az = source === 'az'
      const params = az ? {city:cityName} : {city:cityName, keywords:keyword}
      const parts = await Promise.allSettled(az ? [
        this.call(ctx,source,'line-search',{...params,line:keyword}),
        this.call(ctx,source,'stations',{...params,station:keyword})
      ] : [this.call(ctx,source,'linename',params),this.call(ctx,source,'stopname',params)])
      for (const p of parts) if (p.status === 'rejected' && !(p.reason instanceof Unavailable)) throw p.reason
      const lines = parts[0].value?.[az ? 'lines' : 'buslines']
      const stations = parts[1].value?.[az ? 'stations' : 'busstops']
      const partial = !Array.isArray(lines) || !Array.isArray(stations)
      const out = search({lines:lines ?? [],stations:stations ?? []},source,city)
      check(!partial || out.lines.length || out.stops.length)
      return {...out,partial}
    }
    const row = await this.cached('search',[city,keyword],SEARCH,{
      primary:async () => search(await this.call(ctx,primary,'search',{city_id:city,keyword}),primary,city),
      az:!onlyPrimary && (()=>combined('az')),
      amap:!onlyPrimary && (()=>combined('amap'))
    })
    if (onlyPrimary) check(row.data.source === primary)
    this.db.transaction(()=>this.remember(city,row.data))
    return row
  }

  async findPrimary(ctx, ref) {
    if (ref.id && !ref.id.startsWith('alt:')) return ref
    const result = await this.lookup(ctx,ref.name,true)
    const matches = result.data.lines.filter(l => label(l.label) === label(ref.name))
      .flatMap(l=>l.directions).filter(d=>pair(d,ref))
    check(matches.length === 1,'unsupported')
    return {...ref,...matches[0]}
  }

  async line(ctx, ref, {view,boarding,stopName} = {}) {
    const {city,cityName} = ctx
    const tag = [city,ref.id,ref.name,ref.from,ref.to]
    let mainRef
    const getMain = async () => mainRef ||= await this.findPrimary(ctx,ref)
    const az = async (method, which) => {
      check(ref.name)
      return this.call(ctx,'az',method,{city:cityName,line:ref.name,direction:which})
    }
    const handlers = {
      primary:async () => {
        const d = await getMain()
        const raw = await this.call(ctx,primary,'lines/detail',{city_id:city,line_id:d.id})
        check(!raw.empty,'unsupported')
        const route = detail(raw,primary,d)
        if (ref.local) check(norm(route.stations[0]) === norm(ref.from) && route.targetIsTerminal)
        return {...route,mainId:d.id,index:d.index}
      },
      az:async () => {
        let index = mainRef?.index || ref.index || 1
        let raw = await az('line',index)
        if (raw.start && raw.end && !pair(ref,{from:raw.start,to:raw.end}) && raw.has_reverse) {
          index = 3-index
          raw = await az('line',index)
        }
        return {...detail(raw,'az',ref),index}
      },
      amap:async () => {
        check(ref.name)
        const raw = await this.call(ctx,'amap',ref.amapId?'lineid':'linename',
          ref.amapId ? {id:ref.amapId} : {city:cityName,keywords:ref.name})
        return detail(raw,'amap',ref)
      }
    }
    // A daily request may still be running as the weekly boundary is crossed.
    const fetchDetail = source => this.db.once('detail:' + key(tag,source),handlers[source])
    // Reuse the just-resolved direction on the second half of a split request.
    const resolved = view === 'vehicles' && this.db.get('last:' + key('line',tag),LIVE)
    const base = resolved || await this.cached('line',tag,STATIONS,{
      primary:()=>fetchDetail(primary),
      az:()=>fetchDetail('az'),
      amap:()=>fetchDetail('amap')
    })
    let r = base.data
    // The detail endpoint returns both. A daily update must not reset the
    // weekly station clock or change the target used to query live vehicles.
    const scheduleKey = 'schedule:' + key('line',tag,r.source)
    const times = timetable(base,this.db.get(scheduleKey))
    const expired = this.db.now()-times.stamp >= SCHEDULE
    if (expired && !base.stale && (r.source !== 'amap' || this.amap)) {
      this.refresh(scheduleKey,async () => {
        if (r.mainId) mainRef = {...ref,id:r.mainId,index:r.index}
        const next = await fetchDetail(r.source)
        this.db.put(scheduleKey,next.schedule)
      })
    }
    let staticInfo = info(base,base.stale?'历史站表':'')
    if (expired || times.stamp !== base.stamp)
      staticInfo += ' · ' + (expired?'历史班次和票价':'班次和票价') + '更新于 ' + beijing(times.stamp)
    const route = {stations:r.stations,from:r.from,to:r.to,schedule:times.data,targetStopName:r.targetStopName,
      targetIsTerminal:r.targetIsTerminal,staticInfo,staticSource:r.source,staticStale:!!base.stale || expired}
    if (view === 'stops') return {...route,status:'ok',source:r.source}
    const index = Number(boarding)-1
    if (boarding) check(index < r.stations.length-1 && r.stations[index] === stopName,'invalid_selection')
    try {
      if (boarding) {
        // Pre-upgrade caches contain names and the terminal order only. Never
        // assume that a list index is a provider order or reset the weekly TTL.
        if (r.mainId && !r.orders) {
          mainRef = {...ref,id:r.mainId,index:r.index}
          const fresh = await fetchDetail(primary)
          check(fresh.mainId === r.mainId && key(fresh.stations) === key(r.stations),'unmatched_stop')
          r = {...r,orders:fresh.orders}
          for (const k of ['last:'+key('line',tag),'static:'+key('line',tag,primary)]) {
            if (this.db.get(k)?.stamp === base.stamp) this.db.put(k,r,base.stamp)
          }
        }
        r = {...r,targetOrder:r.orders?.[index],targetStopName:stopName}
        route.targetStopName = stopName
        route.targetIsTerminal = false
      }
      const row = await this.choose('vehicles',[...tag,r.targetStopName,r.targetOrder],LIVE,{
        primary:r.mainId && (async () => vehicles(await this.call(ctx,primary,'lines/buses',{
          city_id:city,line_id:r.mainId,target_order:r.targetOrder,station_name:r.targetStopName
        }),primary,r)),
        az:async () => {
          const fetchDirection = async direction => {
            const raw = await this.call(ctx,'az','line-live',{city:cityName,line:r.name,direction})
            return vehicles(raw,'az',r)
          }
          const index = r.index || ref.index || 1
          try { return await fetchDirection(index) }
          catch (err) {
            if (err.code !== 'wrong_direction' || norm(r.from) === norm(r.to)) throw err
            return fetchDirection(3-index)
          }
        }
      })
      return {...route,...row.data,status:'ok',info:info(row),queriedAt:stamp(row),expiresInMs:120000-(this.db.now()-row.stamp)}
    } catch(err) {
      if (!(err instanceof Unavailable)) throw err
      return {...route,status:'vehicles_unavailable',code:err.code,info:'实时服务暂不可用',source:r.source}
    }
  }

  async stop(ctx, p) {
    const {city,cityName} = ctx
    const ref = this.db.get(reference(city,p.stop,p.stationId))?.data || {name:p.stopName}
    const tag = [city,p.stop,p.namesake,p.stationId]
    const saved = 'station:' + key(tag)
    let row
    try {
      row = await this.choose('stop',tag,LIVE,{
        primary:async () => {
          let s = {physical:p.stop,namesake:p.namesake,stationId:p.stationId}
          if (p.stop.startsWith('alt:')) {
            check(ref.name)
            const r = await this.lookup(ctx,ref.name,true)
            const matches = r.data.stops.filter(item=>norm(item.name)===norm(ref.name))
            check(matches.length === 1,'unmatched_stop')
            s = matches[0]
          }
          const params = {city_id:city, physical_st_id:s.physical}
          if (s.namesake) params.namesake_st_id = s.namesake
          return station(await this.call(ctx,primary,'stops/detail',params),primary,city,s)
        },
        az:async () => {
          check(ref.name)
          const params = ref.azId ? {station_id:ref.azId} : {station:ref.name}
          return station(await this.call(ctx,'az','station-live',{city:cityName,...params}),'az',city,ref)
        }
      })
      this.db.put(saved,{lines:row.data.lines, source:row.data.source},row.stamp)
    } catch (err) {
      if (!(err instanceof Unavailable)) throw err
      row = this.db.get(saved,SEARCH+HISTORY)
      if (row && this.db.now()-row.stamp >= SEARCH) row.stale = true
      if ((!row || row.stale) && ref.name && this.amap) {
        const load = async () => {
          const raw = await this.call(ctx,'amap',ref.amapId?'stopid':'stopname',
            ref.amapId?{id:ref.amapId}:{city:cityName,keywords:ref.name})
          const {lines} = station(raw,'amap',city,ref)
          // A new live response may already have supplied the stop's lines.
          return this.db.get(saved,SEARCH) || this.db.put(saved,{lines,source:'amap'})
        }
        if (row) this.refresh(saved,load)
        else row = await this.db.once(saved,load)
      }
      if (!row) throw err
      row = {...row,unavailable:true}
    }
    this.db.transaction(()=>this.remember(city,row.data))
    const extra = row.unavailable ? (row.stale?'历史途经线路':'仅途经线路')+'，实时到站暂不可用' :
      row.data.source === 'az' && !ref.azId ? '按同名站汇总，注意方向' : ''
    const arrivals = row.unavailable ? [] : row.data.arrivals
    const missingTimeCount = row.data.missingTimeCount || 0
    const arrivalStatus = row.unavailable ? 'unavailable' : missingTimeCount ?
      (arrivals.length ? 'partial' : 'missing_time') : (arrivals.length ? 'reported' : 'empty')
    return {...p,...row.data,arrivals,missingTimeCount,missingByLine:row.data.missingByLine || [],arrivalStatus,
      arrivalsUnavailable:!!row.unavailable || arrivalStatus==='missing_time',status:'ok',info:info(row,extra),
      queriedAt:row.unavailable?'':stamp(row),expiresInMs:row.unavailable?0:120000-(this.db.now()-row.stamp)}
  }

  async run(path, params) {
    const ctx = {end:Date.now()+13100}
    const lineOptions = ['view?','auto?','boarding?','stopName?']
    const fields = {
      '/api/realtime/status':[], '/api/realtime':['route','direction',...lineOptions], '/api/transit/cities':[],
      '/api/transit/search':['city','keyword'], '/api/transit/line':['city','line',...lineOptions],
      '/api/transit/stop-lines':['city','stop','namesake?','stationId?','stopName?','auto?']
    }[path]
    check(fields,'unknown_endpoint')
    const p = Object.fromEntries(params)
    check(params.size === Object.keys(p).length && Object.keys(p).every(k=>fields.includes(k)||fields.includes(k+'?')),'invalid_selection')
    for (const field of fields) {
      if (field.endsWith('?') && !params.has(field.slice(0,-1))) continue
      const k = field.replace('?','')
      const v = p[k]
      check(k==='keyword' || k==='stopName' ? v?.trim() && v.length<=(k==='keyword'?60:120) && !/[\p{Cc}\p{Cf}]/u.test(v) :
        k==='city' ? /^\d{3,5}$/.test(v) : validId(v),'invalid_selection')
    }
    if (path.endsWith('/status')) return {status:'configured',source:'primary'}
    check(!p.view || ['stops','vehicles'].includes(p.view),'invalid_selection')
    check(!p.auto || p.auto==='1' && (p.view || path.endsWith('/stop-lines')),'invalid_selection')
    if (p.boarding || p.stopName && !p.stop)
      check(p.view==='vehicles' && /^[1-9][0-9]{0,2}$/.test(p.boarding) && p.stopName,'invalid_selection')
    ctx.auto = p.auto === '1'
    if (path.endsWith('/cities')) {
      const row = await this.directory(ctx)
      return {...row.data,status:'ok',info:info(row,row.stale?'历史目录':'')}
    }
    ctx.city = p.city || '383'
    if (!this.db.cityName(ctx.city)) await this.directory(ctx)
    else if (!this.db.primaryCity(ctx.city)) {
      // A saved city from the backup directory may become available again.
      try { await this.directory(ctx,true) }
      catch (err) { if (!(err instanceof Unavailable)) throw err }
    }
    ctx.cityName = this.db.cityName(ctx.city)
    check(ctx.cityName,'invalid_selection')
    if (path.endsWith('/search')) {
      const row = await this.lookup(ctx,p.keyword)
      return {...row.data,...p,status:'ok',info:info(row,row.stale?'历史搜索':row.data.partial?'部分结果':'')}
    }
    if (path.endsWith('/stop-lines')) return this.stop(ctx,{namesake:'',stationId:'',...p})
    const ref = p.route ? this.routes.get(p.route + '/' + p.direction) :
      this.db.get(reference(p.city,p.line))?.data || {id:p.line}
    check(ref,'invalid_selection')
    try { return {...p,...await this.line(ctx,ref,p)} }
    catch(err) {
      if (err.code === 'unsupported') return {...p,status:'unsupported',source:primary}
      throw err
    }
  }
}
