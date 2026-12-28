import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, LIVE, STATIC, DAY } from './store.mjs'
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
function setup(t) {
  let now = Date.now()
  const db = new Store(':memory:',()=>now)
  t.after(()=>db.close())
  const called = [], fail = new Set()
  const sample = structuredClone({...raw, line:alt,'line-live':{...alt,buses:[{station:'中医院'}]},
    'line-search':{lines:[{...alt,has_reverse:true}]},stations:{stations:[{name:'中医院',station_id:'z1'}]},
    'station-live':{station:'中医院',lines:[{line:'113路',directions:[{start:route.from,terminal:route.to,direction:1,buses:[{travel_minutes:2}]}]}]},
    linename:{buslines:[{name:'113路(客运总站--火车站)',start_stop:route.from,end_stop:route.to,busstops:[{name:route.from},{name:route.to}]}]}})
  const service = new Transit(db,frontend().routes,{env:{AMAP_KEY:'mock'},request:async (src,path)=>{
    called.push(path)
    if (fail.has(path)) throw new Unavailable('upstream_timeout')
    return sample[path]
  }})
  const run = (path,params) => service.run('/api/'+path,new URLSearchParams(params))
  return {db,sample,called,fail,run,advance:x=>{now+=x},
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
  f.advance(STATIC)
  await f.local()
  assert.equal(f.called.filter(v=>v==='lines/detail').length,2)
  await f.run('transit/cities')
  f.advance(DAY-1)
  await f.run('transit/cities')
  assert.equal(f.called.filter(v=>v==='cities').length,1)
  f.advance(1)
  await f.run('transit/cities')
  assert.equal(f.called.filter(v=>v==='cities').length,2)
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
  f.advance(STATIC)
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
  db.put('live:test',{vehicles:[1]})
  const counter='quota:'+new Date(now+8*3600_000).toISOString().slice(0,10)
  db.put(counter,2)
  db.close()
  now+=LIVE
  db=new Store(file,()=>now)
  assert.equal(db.primaryCity(city),'034')
  assert.equal(db.get('static:test',STATIC).data.source,'primary')
  assert.equal(db.get('live:test',LIVE),undefined)
  assert.equal(db.get(counter).data,2)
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
