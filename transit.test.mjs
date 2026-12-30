import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, LIVE, DAY } from './store.mjs'
import { Transit } from './transit.mjs'
import { Unavailable, makeRequest } from './providers.mjs'
import { frontend } from './frontend.mjs'
import { app } from './server.mjs'

const route = { name:'113',from:'客运总站',to:'火车站' }
const dir = { name:'113',startSn:route.from,endSn:route.to,lineId:'q1',direction:0 }
const raw = {
  cities:{cities:[{cityId:'383',cityName:'启东'}]},
  search:{lines:[dir],stations:[{physicalStId:'s1',sn:'中医院',sId:'bus1'}]},
  'lines/detail':{line:dir,stations:[{sn:route.from,order:1},{sn:route.to,order:2}]},
  'lines/buses':{targetOrder:2,buses:[]},
  'stops/detail':{stations:[{sId:'bus1',lines:[{...dir,buses:[{travelTime:100}]}]}]}
}
const alt = {line:'113路',start:route.from,end:route.to,stops:[{name:route.from,order:1},{name:route.to,order:2}]}
function setup(t, env={AMAP_KEY:'mock'}) {
  let now = Date.now()
  const db = new Store(':memory:',()=>now)
  t.after(()=>db.close())
  const called = [], requests = [], fail = new Set()
  const sample = structuredClone({...raw, line:alt,'line-live':{...alt,buses:[{station:'中医院'}]},
    'line-search':{lines:[{...alt,has_reverse:true}]},stations:{stations:[{name:'中医院',station_id:'z1'}]},
    'station-live':{station:'中医院',lines:[{line:'113路',directions:[{start:route.from,terminal:route.to,direction:1,buses:[{travel_minutes:2}]}]}]},
    linename:{buslines:[{name:'113路(客运总站--火车站)',start_stop:route.from,end_stop:route.to,busstops:[{name:route.from},{name:route.to}]}]}})
  const service = new Transit(db,frontend().routes,{env,request:async (src,path,params)=>{
    called.push(path)
    requests.push({src,path,params})
    if (fail.has(path)) throw new Unavailable('upstream_timeout')
    return sample[path]
  }})
  const run = (path,params) => service.run('/api/'+path,new URLSearchParams(params))
  return {db,sample,called,requests,fail,run,advance:x=>{now+=x},
    count:path=>called.filter(x=>x===path).length,
    settled:()=>Promise.allSettled(db.pending.values()),
    cities:()=>run('transit/cities'),
    local:()=>run('realtime',{route:'113',direction:'outbound'}),
    search:()=>run('transit/search',{city:'383',keyword:'113'}),
    stop:()=>run('transit/stop-lines',{city:'383',stop:'s1',stationId:'bus1'})}
}

test('empty buses are valid, cache lifetimes and concurrent deduplication',async t=>{
  const f=setup(t)
  const [a,b]=await Promise.all([f.local(),f.local()])
  assert.equal(a.status,'ok')
  assert.equal(b.vehicles.length,0)
  assert.deepEqual(f.called,['search','lines/detail','lines/buses'])
  f.advance(LIVE-1)
  assert.equal((await f.local()).queriedAt,a.queriedAt)
  f.advance(1)
  assert.notEqual((await f.local()).queriedAt,a.queriedAt)
  f.advance(DAY-LIVE-1)
  await f.local()
  assert.equal(f.called.filter(v=>v==='lines/detail').length,1)
  f.advance(1)
  await f.local()
  assert.equal(f.called.filter(v=>v==='lines/detail').length,2)
  await f.run('transit/cities')
  f.advance(30*DAY-1)
  await f.run('transit/cities')
  assert.equal(f.called.filter(v=>v==='cities').length,1)
  f.advance(1)
  await f.run('transit/cities')
  assert.equal(f.called.filter(v=>v==='cities').length,2)
})

test('city cleanup allows 30 days plus a bounded history, even if refresh fails',async t=>{
  const f=setup(t,{APIZERO_DAILY_LIMIT:'0'})
  const initial=await f.cities()
  f.advance(30*DAY-1)
  f.db.put('other',1)
  assert.deepEqual((await f.cities()).cities,initial.cities)
  assert.equal(f.count('cities'),1)
  f.advance(1)
  f.fail.add('cities')
  const old=await f.cities()
  assert.match(old.info,/缓存 · 历史目录/)
  assert.deepEqual(old.cities,initial.cities)
  await f.settled()
  assert.equal(f.count('cities'),2)
  f.advance(7*DAY-1)
  f.db.put('other',2)
  assert.equal((await f.cities()).info,old.info)
  await f.settled()
  f.advance(1)
  await assert.rejects(f.cities(),{code:'upstream_timeout'})
  f.advance(60_000)
  f.db.put('other',3)
  assert.equal(f.db.get('last:["cities",[]]'),undefined)
  assert.equal(f.db.get('static:["cities",[],"primary"]'),undefined)
  assert.equal(f.db.cityName('383'),'启东')
})

test('city and search queries return before the shared background requests finish',async t=>{
  const f=setup(t)
  const cityGate=Promise.withResolvers(), searchGate=Promise.withResolvers()
  await f.cities()
  f.advance(29*DAY)
  await f.search()
  f.advance(DAY-1)
  await f.search()
  assert.equal(f.count('search'),1)
  f.advance(1)
  f.db.put('other',1)
  f.sample.cities=cityGate.promise
  f.sample.search=searchGate.promise
  const [city,a,b]=await Promise.all([f.cities(),f.search(),f.search()])
  assert.match(city.info,/历史目录/)
  assert.equal(city.cities.length,1)
  assert.match(a.info,/历史搜索/)
  assert.deepEqual(b,a)
  assert.equal(a.stops[0].name,'中医院')
  assert.equal((await f.cities()).cities.length,1)
  assert.equal(f.count('cities'),2)
  assert.equal(f.count('search'),2)
  cityGate.resolve({cities:[...raw.cities.cities,{cityId:'034',cityName:'上海'}]})
  searchGate.resolve({lines:[],stations:[{physicalStId:'s2',sn:'新站'}]})
  await f.settled()
  const fresh=await f.search()
  assert.doesNotMatch(fresh.info,/历史/)
  assert.deepEqual(fresh.lines,[])
  assert.equal(fresh.stops[0].name,'新站')
  assert.equal((await f.cities()).cities.length,2)
  assert.equal(f.db.cityName('034'),'上海')
  assert.equal(f.count('cities'),2)
  assert.equal(f.count('search'),2)
})

test('daily schedules leave the weekly station clock and live target intact',async t=>{
  const f=setup(t)
  f.sample['lines/detail'].line={...dir,firstTime:'0600',lastTime:'1900',price:'2'}
  const original=await f.local()
  const changed={line:{...dir,firstTime:'0630',lastTime:'2030',price:'3'},
    stations:[{sn:route.from,order:1},{sn:'新站',order:2},{sn:route.to,order:3}]}
  f.advance(DAY)
  const gate=Promise.withResolvers()
  f.sample['lines/detail']=gate.promise
  const [a,b]=await Promise.all([f.local(),f.local()])
  assert.equal(f.count('lines/detail'),2)
  assert.equal(f.count('search'),1)
  assert.deepEqual(a.schedule,original.schedule)
  assert.match(b.staticInfo,/历史班次和票价/)
  assert.doesNotMatch(b.staticInfo,/历史站表/)
  assert.notEqual(b.queriedAt,original.queriedAt)
  gate.resolve(changed)
  await f.settled()
  const daily=await f.local()
  assert.deepEqual(daily.schedule,{first:'06:30',last:'20:30',fare:'3元'})
  assert.doesNotMatch(daily.staticInfo,/历史/)
  assert.deepEqual(daily.stations,original.stations)
  f.advance(6*DAY-1)
  f.sample['lines/detail']=changed
  const before=await f.local()
  assert.equal(before.status,'ok')
  assert.deepEqual(before.stations,original.stations)
  await f.settled()
  assert.equal(f.count('lines/detail'),3)
  f.advance(1)
  const weekly=await f.local()
  assert.match(weekly.staticInfo,/历史站表/)
  assert.doesNotMatch(weekly.staticInfo,/历史班次/)
  assert.deepEqual(weekly.stations,original.stations)
  await f.settled()
  f.sample['lines/buses'].targetOrder=3
  const updated=await f.local()
  assert.equal(updated.status,'ok')
  assert.deepEqual(updated.stations,[route.from,'新站',route.to])
  assert.doesNotMatch(updated.staticInfo,/历史/)
  assert.equal(f.count('lines/detail'),4)
  assert.equal(f.count('lines/buses'),4)
})

test('a failed timetable refresh keeps its age, then recovers on a later query',async t=>{
  const f=setup(t)
  f.sample['lines/detail'].line.price='2'
  await f.local()
  f.advance(DAY)
  f.fail.add('lines/detail')
  const stale=await f.local()
  await f.settled()
  assert.equal(stale.status,'ok')
  assert.equal(stale.schedule.fare,'2元')
  f.fail.clear()
  f.sample['lines/detail'].line.price='4'
  assert.equal((await f.local()).staticInfo,stale.staticInfo)
  await f.settled()
  assert.equal((await f.local()).schedule.fare,'4元')
  assert.equal(f.count('lines/detail'),3)
})

test('a weekly detail with missing prices does not erase a still valid daily fare',async t=>{
  const f=setup(t)
  await f.local()
  f.advance(7*DAY-1000)
  f.sample['lines/detail'].line.price='3'
  await f.local()
  await f.settled()
  f.advance(1000)
  delete f.sample['lines/detail'].line.price
  await f.local()
  await f.settled()
  const result=await f.local()
  assert.doesNotMatch(result.staticInfo,/历史/)
  assert.equal(result.schedule.fare,'3元')
  assert.equal(f.count('lines/detail'),3)
})

test('a daily request still in flight at the weekly boundary serves both refreshes',async t=>{
  const f=setup(t)
  await f.local()
  const gate=Promise.withResolvers()
  f.sample['lines/detail']=gate.promise
  f.advance(7*DAY-1)
  await f.local()
  f.advance(1)
  assert.match((await f.local()).staticInfo,/历史站表/)
  gate.resolve({...raw['lines/detail'],line:{...dir,price:'3'}})
  await f.settled()
  const result=await f.local()
  assert.doesNotMatch(result.staticInfo,/历史/)
  assert.equal(result.schedule.fare,'3元')
  assert.equal(f.count('lines/detail'),2)
})

test('expired static search fails over once, then switches back to primary',async t=>{
  const f=setup(t)
  await f.search()
  f.advance(DAY)
  f.fail.add('search')
  const results=await Promise.all([f.search(),f.search(),f.search()])
  assert.ok(results.every(r=>r.source==='primary' && r.info.includes('历史搜索')))
  await f.settled()
  assert.equal(f.count('line-search'),1)
  assert.equal(f.count('stations'),1)
  assert.equal((await f.search()).source,'az')
  f.fail.clear()
  assert.equal((await f.search()).source,'primary')
})

test('timeout uses current station from backup, primary resumes without restart',async t=>{
  const f=setup(t)
  f.fail.add('lines/buses')
  const a=await f.local()
  assert.equal(a.source,'az')
  assert.equal(a.vehicles[0].state,'current')
  assert.equal(a.vehicles[0].stopName,'中医院')
  f.fail.clear()
  assert.equal((await f.local()).source,'primary')
})

test('malformed result, wrong direction and quota exhaustion do not become empty buses',async t=>{
  const f=setup(t)
  f.sample['lines/buses']={}
  f.sample['line-live'].start='别处'
  assert.equal((await f.local()).status,'vehicles_unavailable')
  assert.equal(f.called.filter(x=>x==='line-live').length,2)
  assert.equal((await f.local()).vehicles,undefined)
  assert.equal(f.called.filter(x=>x==='line-live').length,2)
})

test('cold primary failure switches to backup route and vehicle lookup',async t=>{
  const f=setup(t)
  f.fail.add('search')
  const result=await f.local()
  assert.equal(result.source,'az')
  assert.equal(result.staticSource,'az')
  assert.deepEqual(result.stations,[route.from,route.to])
})

test('station arrival fallback, static only on expiry',async t=>{
  const f=setup(t)
  await f.search()
  assert.equal((await f.stop()).arrivals[0].etaSeconds,100)
  f.advance(LIVE)
  f.fail.add('stops/detail')
  const a=await f.stop()
  assert.equal(a.source,'az')
  assert.equal(a.arrivals[0].etaSeconds,120)
  f.advance(LIVE)
  f.fail.add('station-live')
  const b=await f.stop()
  assert.equal(b.lines.length,1)
  assert.deepEqual(b.arrivals,[])
  assert.equal(b.arrivalsUnavailable,true)
  assert.equal(b.queriedAt,'')
  assert.match(b.info,/暂不可用/)
})

test('stop history never supplies arrivals and a delayed static refresh cannot overwrite live lines',async t=>{
  const f=setup(t,{AMAP_KEY:'mock',APIZERO_DAILY_LIMIT:'0'})
  await f.search()
  const live=await f.stop()
  assert.equal(live.arrivals[0].etaSeconds,100)
  f.advance(LIVE-1)
  f.fail.add('stops/detail')
  assert.equal((await f.stop()).queriedAt,live.queriedAt)
  f.advance(1)
  const unavailable=await f.stop()
  assert.deepEqual(unavailable.arrivals,[])
  assert.equal(unavailable.arrivalsUnavailable,true)
  assert.equal(unavailable.expiresInMs,0)
  f.advance(DAY-LIVE-1)
  assert.doesNotMatch((await f.stop()).info,/历史/)
  assert.equal(f.count('stopname'),0)
  f.advance(1)
  const gate=Promise.withResolvers()
  f.sample.stopname=gate.promise
  const [a,b]=await Promise.all([f.stop(),f.stop()])
  assert.match(a.info,/历史途经线路/)
  assert.deepEqual(b.arrivals,[])
  assert.equal(f.count('stopname'),1)
  f.sample['stops/detail'].stations[0].lines[0].name='202'
  f.fail.clear()
  assert.equal((await f.stop()).lines[0].label,'202')
  gate.resolve({busstops:[{name:'中医院',buslines:f.sample.linename.buslines}]})
  await f.settled()
  f.advance(LIVE)
  f.fail.add('stops/detail')
  const after=await f.stop()
  assert.equal(after.lines[0].label,'202')
  assert.deepEqual(after.arrivals,[])
  assert.doesNotMatch(after.info,/历史/)
})

test('backup search supports direction mapping and stop names',async t=>{
  const f=setup(t)
  f.fail.add('search')
  const r=await f.search()
  assert.equal(r.lines[0].directions.length,2)
  assert.equal(r.stops[0].name,'中医院')
})

test('Amap provides static stops only',async t=>{
  const f=setup(t)
  f.fail.add('lines/detail')
  f.fail.add('line')
  f.fail.add('line-live')
  const r=await f.local()
  assert.equal(r.staticSource,'amap')
  assert.equal(r.status,'vehicles_unavailable')
  assert.equal(r.stations.length,2)
})

test('backup city IDs and favorites survive primary recovery',async t=>{
  const db=new Store(':memory:')
  t.after(()=>db.close())
  let online=false
  const service=new Transit(db,new Map(),{env:{},request:async (source,path,p)=>{
    if (source==='az') {
      assert.equal(path,'cities')
      return {cities:[{name:'上海'}]}
    }
    if (!online) throw new Unavailable('upstream_timeout')
    if (path==='cities') return {cities:[{cityName:'上海',cityId:'034'}]}
    assert.equal(p.city_id,'034')
    return raw.search
  }})
  const query=(path,p)=>service.run('/api/transit/'+path,new URLSearchParams(p))
  const first=await query('cities')
  assert.equal(first.source,'az')
  const city=first.cities[0].id
  online=true
  assert.equal((await query('search',{city,keyword:'113'})).source,'primary')
  assert.equal((await query('cities')).cities[0].id,city)
  assert.equal(db.cityName('034'),'上海')
})

test('a saved stop with no prior search can fall back by name',async t=>{
  const f=setup(t)
  delete f.sample['stops/detail'].stations[0].lines[0].buses
  const r=await f.run('transit/stop-lines',{city:'383',stop:'s1',stationId:'bus1',stopName:'中医院'})
  assert.equal(r.source,'az')
  assert.equal(r.arrivals[0].etaSeconds,120)
  assert.equal(r.arrivalsUnavailable,false)
})

test('valid empty arrivals stay on primary, expired live rows never return as historical data',async t=>{
  const f=setup(t)
  f.sample['stops/detail'].stations[0].lines[0].buses=[]
  await f.search()
  const r=await f.stop()
  assert.equal(r.source,'primary')
  assert.equal(r.arrivalsUnavailable,false)
  assert.deepEqual(r.arrivals,[])
  assert.ok(!f.called.includes('station-live'))
  const ok=await f.local()
  f.advance(7*DAY)
  for (const path of ['search','lines/detail','line','linename','lines/buses','line-live']) f.fail.add(path)
  const stale=await f.local()
  assert.match(stale.staticInfo,/历史站表/)
  assert.deepEqual(stale.stations,ok.stations)
  assert.equal(stale.status,'vehicles_unavailable')
  assert.equal(stale.vehicles,undefined)
})

test('a new primary lookup supersedes cached backup schedules and vehicles',async t=>{
  const f=setup(t)
  f.fail.add('search')
  assert.equal((await f.local()).staticSource,'az')
  f.fail.clear()
  const r=await f.local()
  assert.equal(r.source,'primary')
  assert.equal(r.staticSource,'primary')
  assert.equal(r.current,false)
})

test('SQLite preserves static data and the daily budget across a restart', t=>{
  const dir=mkdtempSync(join(tmpdir(),'national-transit-'))
  const file=join(dir,'cache.sqlite')
  let now=Date.now()
  let db=new Store(file,()=>now)
  t.after(()=>{
    db.close()
    unlinkSync(file)
    rmdirSync(dir)
  })
  const city=db.cityId('上海')
  db.cityId('上海','034')
  db.put('static:test',{source:'primary'})
  db.put('last:["cities",[]]',{source:'primary',cities:[{id:city,name:'上海'}]})
  db.put('ref:test',{name:'113'})
  db.put('live:test',{vehicles:[1]})
  const counter='quota:'+new Date(now+8*3600_000).toISOString().slice(0,10)
  db.put(counter,2)
  db.close()
  now+=LIVE
  db=new Store(file,()=>now)
  assert.equal(db.primaryCity(city),'034')
  assert.equal(db.get('static:test',DAY).data.source,'primary')
  assert.equal(db.get('live:test',LIVE),undefined)
  assert.equal(db.get(counter).data,2)
  now+=29*DAY
  db.put('other',1)
  assert.equal(db.get('last:["cities",[]]',30*DAY).data.cities[0].id,city)
  assert.equal(db.get('ref:test').data.name,'113')
  assert.equal(db.get('live:test'),undefined)
  assert.equal(db.get('static:test'),undefined)
})

test('disabled backup makes no external request and anonymous limits cannot exceed two',async t=>{
  const db=new Store(':memory:')
  t.after(()=>db.close())
  const make=env=>new Transit(db,new Map(),{env,request:()=>assert.fail('unexpected request')})
  assert.equal(make({APIZERO_DAILY_LIMIT:'100'}).limit,2)
  assert.equal(make({APIZERO_API_KEY:'mock'}).limit,20)
  const disabled=make({APIZERO_DAILY_LIMIT:'0'})
  await assert.rejects(disabled.call({end:Date.now()+5000},'az','cities',{}),{code:'upstream_rate_limited'})
})

test('API errors are sanitized, no redirect with backend key',async ()=>{
  const api=makeRequest({APIZERO_API_KEY:'private'},async(url,init)=>{
    assert.equal(init.headers.Authorization,'Bearer private')
    assert.equal(init.redirect,'error')
    return Response.json({code:999,msg:'private'})
  })
  await assert.rejects(api('az','cities',{},500),{message:'upstream_error'})
})

test('station distinguishes missing estimates from no buses, including partial results by direction',async t=>{
  const f=setup(t)
  const lines=f.sample['stops/detail'].stations[0].lines
  lines[0].buses=[{travelTime:null}]
  const missing=await f.stop()
  assert.equal(missing.arrivalStatus,'missing_time')
  assert.equal(missing.missingTimeCount,1)
  assert.equal(missing.arrivalsUnavailable,true)
  assert.ok(missing.queriedAt)
  assert.equal(f.count('station-live'),0)
  f.advance(LIVE)
  lines.push({...dir,lineId:'q2',buses:[{travelTime:80},{travelTime:0},{travelTime:-1}]})
  const partial=await f.stop()
  assert.equal(partial.arrivalStatus,'partial')
  assert.deepEqual(partial.missingByLine,[{lineId:'q1',count:1},{lineId:'q2',count:1}])
  assert.deepEqual(partial.arrivals.map(b=>b.etaSeconds),[0,80])
  assert.equal(partial.arrivalsUnavailable,false)
  f.advance(LIVE)
  lines.forEach(l=>l.buses=[])
  assert.equal((await f.stop()).arrivalStatus,'empty')
  f.advance(LIVE)
  f.fail.add('stops/detail')
  const failed=await f.run('transit/stop-lines',{city:'383',stop:'s1',stationId:'bus1',auto:'1'})
  assert.equal(failed.arrivalStatus,'unavailable')
  assert.equal(failed.queriedAt,'')
  assert.equal(failed.lines.length,2)
})

test('backup station normalizes seconds and milliseconds and never invents missing times',async t=>{
  const f=setup(t)
  await f.search()
  f.fail.add('stops/detail')
  f.sample['station-live'].lines[0].directions[0].buses=[{travel_minutes:null},
    {travel_minutes:1,arrival_timestamp:1800000000},{travel_minutes:1.5,arrival_timestamp:1800000030000}]
  const r=await f.stop()
  assert.equal(r.source,'az')
  assert.equal(r.missingTimeCount,1)
  assert.deepEqual(r.arrivals.map(b=>b.arrivalAt),[1800000000000,1800000030000].map(ms=>new Date(ms).toISOString()))
})

test('105 schedule and stations are independent of a pending live lookup on both line endpoints',async t=>{
  const f=setup(t,{APIZERO_DAILY_LIMIT:'0'})
  const line={name:'105路',lineId:'qd105',startSn:'城东站',endSn:'城西站',firstTime:'0625',price:'3'}
  f.sample.search={lines:[line],stations:[]}
  f.sample['lines/detail']={line,stations:[{order:1,sn:'城东站'},{order:2,sn:'城西站'}]}
  const p={route:'105',direction:'outbound'}
  const first=await f.run('realtime',{...p,view:'stops'})
  assert.deepEqual(first.stations,['城东站','城西站'])
  assert.deepEqual(first.schedule,{first:'06:25',last:'',fare:'3元'})
  assert.equal(first.vehicles,undefined)
  const online=await f.run('transit/line',{city:'383',line:'qd105',view:'stops'})
  assert.deepEqual(online.stations,first.stations)
  assert.equal(f.count('lines/buses'),0)
  const gate=Promise.withResolvers()
  f.sample['lines/buses']=gate.promise
  const live=f.run('realtime',{...p,view:'vehicles'})
  await new Promise(done=>setImmediate(done))
  try {
    assert.equal(f.count('lines/buses'),1)
    assert.deepEqual((await f.run('realtime',{...p,view:'stops'})).stations,first.stations)
  } finally { gate.reject(new Unavailable('upstream_timeout')) }
  const result=await live
  assert.equal(result.status,'vehicles_unavailable')
  assert.deepEqual(result.stations,first.stations)
})

test('automatic refresh never spends ApiZero quota, manual failover still works',async t=>{
  const f=setup(t,{})
  await f.search()
  await f.local()
  await f.stop()
  f.advance(LIVE)
  f.fail.add('lines/buses')
  f.fail.add('stops/detail')
  const params={route:'113',direction:'outbound',view:'vehicles',auto:'1'}
  for (let i=0;i<3;i++) {
    assert.equal((await f.run('realtime',params)).status,'vehicles_unavailable')
    assert.equal((await f.run('transit/stop-lines',{city:'383',stop:'s1',stationId:'bus1',auto:'1'})).arrivalStatus,'unavailable')
    f.advance(DAY)
  }
  assert.ok(!f.requests.some(q=>q.src==='az'))
  assert.equal((await f.local()).source,'az')
  assert.equal((await f.stop()).source,'az')
})

test('split views reuse a backup selection briefly and then retry the primary',async t=>{
  const f=setup(t,{})
  const args={route:'113',direction:'outbound'}
  f.fail.add('search')
  const result=await f.run('realtime',{...args,view:'stops'})
  assert.equal(result.staticSource,'az')
  assert.equal(f.count('line-live'),0)
  const vehicles=()=>f.run('realtime',{...args,view:'vehicles'})
  assert.equal((await vehicles()).source,'az')
  assert.equal(f.count('search'),1)
  f.fail.clear()
  f.advance(LIVE)
  assert.equal((await vehicles()).source,'primary')
  assert.equal(f.count('search'),2)
})

test('an automatic cold retry cannot spend quota on a search, route or station',async t=>{
  const f=setup(t,{})
  f.fail.add('search')
  f.fail.add('stops/detail')
  await assert.rejects(f.run('realtime',{route:'113',direction:'outbound',view:'stops',auto:'1'}),{code:'upstream_timeout'})
  await assert.rejects(f.run('transit/stop-lines',{city:'383',stop:'s1',stopName:'中医院',auto:'1'}),{code:'upstream_timeout'})
  assert.ok(f.requests.every(q=>q.src==='primary'))
  assert.equal(f.db.db.prepare("SELECT count(*) n FROM cache WHERE k LIKE 'quota:%'").get().n,0)
})

test('commute vehicle target is the validated boarding station and has a separate cache',async t=>{
  const f=setup(t)
  const p={route:'113',direction:'outbound',view:'vehicles',boarding:'2',stopName:'人民桥'}
  f.sample['lines/detail'].stations=[{sn:route.from,order:1},{sn:'人民桥',order:4},{sn:route.to,order:8}]
  f.sample['lines/buses']={targetOrder:8,buses:[{nextStop:'人民桥',eta:{travelTime:600}}]}
  assert.equal((await f.local()).vehicles[0].etaSeconds,600)
  f.sample['lines/buses']={targetOrder:4,buses:[{nextStop:'人民桥',eta:{travelTime:90}},{nextStop:'人民桥'}]}
  const result=await f.run('realtime',p)
  assert.equal(result.targetStopName,'人民桥')
  assert.equal(result.targetIsTerminal,false)
  assert.equal(result.vehicles[0].etaSeconds,90)
  assert.equal(result.vehicles[1].etaSeconds,null)
  assert.equal(f.requests.at(-1).params.target_order,4)
  assert.equal(f.requests.at(-1).params.station_name,'人民桥')
  assert.equal((await f.local()).vehicles[0].etaSeconds,600)
  for(const bad of [{boarding:'3'},{boarding:'0'},{stopName:route.from},{view:'stops'},{auto:'true'}])
    await assert.rejects(f.run('realtime',{...p,...bad}),{code:'invalid_selection'})
  assert.equal(f.count('lines/buses'),2)
})

test('legacy station lists are enriched on demand without guessing orders or extending their lifetime',async t=>{
  const f=setup(t,{})
  const stops=Array.from({length:12},(_,i)=>({sn:i===0?route.from:i===11?route.to:'站'+i,order:i*2+1}))
  f.sample['lines/detail'].stations=stops
  const args={route:'113',direction:'outbound'}
  const first=await f.run('realtime',{...args,view:'stops'})
  const k='last:["line",["383",null,"113","客运总站","火车站"]]'
  const old=f.db.get(k)
  delete old.data.orders
  f.db.put(k,old.data,old.stamp)
  f.advance(60_000)
  f.sample['lines/buses']={targetOrder:19,buses:[{eta:{travelTime:50}}]}
  const query=()=>f.run('realtime',{...args,view:'vehicles',boarding:'10',stopName:'站9'})
  const bus=await query()
  assert.equal(bus.status,'ok')
  assert.equal(bus.missingNextStopCount,1)
  assert.deepEqual(bus.unlocatedEtas,[50])
  assert.equal(f.requests.at(-1).params.target_order,19)
  assert.deepEqual((await query()).stations,first.stations)
  assert.equal(f.count('lines/detail'),2)
  assert.equal(f.db.get(k).stamp,old.stamp)
})

test('local server only serves app assets and validates requests',async t=>{
  const server=app(':memory:')
  await new Promise(done=>server.listen(0,'127.0.0.1',done))
  t.after(()=>server.close())
  const root='http://127.0.0.1:'+server.address().port
  const get=(path,headers={'X-Transit':'local'})=>fetch(root+path,{headers})
  for (const name of ['/.env','/.git/config','/server.mjs','/transit.sqlite']) assert.equal((await get(name)).status,404)
  assert.equal((await get('/api/realtime/status',{})).status,403)
  assert.equal((await get('/api/realtime/status',{Origin:'http://example.com','X-Transit':'local'})).status,403)
  assert.equal((await get('/api/transit/search?city=383&keyword=x&keyword=y')).status,400)
  assert.equal((await get('/api/realtime/status')).status,200)
  const html=await (await get('/')).text()
  const js=await (await get('/'+html.match(/src="\.\/([^"]+\.js)"/)[1])).text()
  assert.match(js,/X-Transit/)
  assert.doesNotThrow(()=>new Function(js))
})
