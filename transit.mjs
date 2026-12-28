import { DAY, STATIC, LIVE } from './store.mjs'
import { check, Unavailable, makeRequest, cities, search, detail, vehicles, station, label, norm, pair, validId } from './providers.mjs'

const sourceNames = {primary:'车来了 · Tundrey', az:'ApiZero', amap:'高德地图'}
const stamp = row => new Date(row.stamp).toISOString()
function info(row, extra = '') {
  const display = new Date(row.stamp + 8 * 3600_000).toISOString().slice(5,19).replace('T',' ')
  return [sourceNames[row.data.source], row.cached && '缓存', extra, '更新于 ' + display + ' 北京时间'].filter(Boolean).join(' · ')
}
const key = (...parts) => JSON.stringify(parts)
const reference = (city, id, sid = '') => 'ref:' + key(city,id,sid)
const primary = 'primary'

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

  // Only failures advance to the next provider. A validated [] is a success.
  async choose(ctx, kind, args, ttl, handlers) {
    let failure
    for (const [source, fn] of Object.entries(handlers)) {
      if (!fn || (source === 'amap' && !this.amap)) continue
      const k = (ttl === LIVE ? 'live:' : 'static:') + key(kind,args,source)
      try {
        const result = await this.db.load(k,ttl,async () => {
          const data = await fn()
          return { source, ...data }
        })
        if (ttl !== LIVE) this.db.put('last:' + key(kind,args),result.data,result.stamp)
        return result
      } catch(err) {
        if (!(err instanceof Unavailable)) throw err
        failure ||= err
      }
    }
    if (ttl !== LIVE) {
      const old = this.db.get('last:' + key(kind,args),7*DAY)
      if (old) return {...old,stale:true}
    }
    throw failure || new Unavailable()
  }

  async directory(ctx, onlyPrimary = false) {
    const save = (raw,backup) => this.db.transaction(()=>({cities:cities(raw,backup,this.db)}))
    return this.choose(ctx,'cities',[],DAY,{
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
    const row = await this.choose(ctx,'search',[city,keyword],STATIC,{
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

  async line(ctx, ref) {
    const {city,cityName} = ctx
    const tag = [city,ref.id,ref.name,ref.from,ref.to]
    let mainRef
    const getMain = async () => mainRef ||= await this.findPrimary(ctx,ref)
    const az = async (method, which) => {
      check(ref.name)
      return this.call(ctx,'az',method,{city:cityName,line:ref.name,direction:which})
    }
    const base = await this.choose(ctx,'line',tag,STATIC,{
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
    })
    const r = base.data
    const route = {stations:r.stations,from:r.from,to:r.to,schedule:r.schedule,targetStopName:r.targetStopName,
      targetIsTerminal:r.targetIsTerminal,staticInfo:info(base,base.stale?'历史站表':''),staticSource:r.source}
    try {
      const row = await this.choose(ctx,'vehicles',[...tag,r.targetStopName,r.targetOrder],LIVE,{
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
      row = await this.choose(ctx,'stop',tag,LIVE,{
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
      row = this.db.get(saved,STATIC)
      if (!row && ref.name && this.amap) {
        const raw = await this.call(ctx,'amap',ref.amapId?'stopid':'stopname',
          ref.amapId?{id:ref.amapId}:{city:cityName,keywords:ref.name})
        row = this.db.put(saved,{...station(raw,'amap',city,ref),source:'amap'})
      }
      if (!row) throw err
      row = {...row,unavailable:true}
    }
    this.db.transaction(()=>this.remember(city,row.data))
    const extra = row.unavailable ? '仅途经线路，实时到站暂不可用' :
      row.data.source === 'az' && !ref.azId ? '按同名站汇总，注意方向' : ''
    return {...p,...row.data,arrivals:row.data.arrivals || [],arrivalsUnavailable:!!row.unavailable,status:'ok',info:info(row,extra),
      queriedAt:row.unavailable?'':stamp(row),expiresInMs:row.unavailable?0:120000-(this.db.now()-row.stamp)}
  }

  async run(path, params) {
    const ctx = {end:Date.now()+13100}
    const fields = {
      '/api/realtime/status':[], '/api/realtime':['route','direction'], '/api/transit/cities':[],
      '/api/transit/search':['city','keyword'], '/api/transit/line':['city','line'],
      '/api/transit/stop-lines':['city','stop','namesake?','stationId?','stopName?']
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
    try { return {...p,...await this.line(ctx,ref)} }
    catch(err) {
      if (err.code === 'unsupported') return {...p,status:'unsupported',source:primary}
      throw err
    }
  }
}
