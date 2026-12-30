import test from 'node:test'
import assert from 'node:assert/strict'
import { frontend } from './frontend.mjs'
import { createPoller } from './refresh.mjs'
import { commuteSettings } from './commute.mjs'

test('published build still provides both Qidong directions and the adapted local script',()=>{
  const {routes,assets}=frontend()
  assert.equal(routes.size,103)
  for (const [id,from,to] of [['105','城东站','城西站'],['113','客运总站','火车站']]) {
    for (const [i,d] of ['outbound','inbound'].entries()) {
      const r=routes.get(id+'/'+d)
      assert.deepEqual([r.from,r.to,r.index],i?[to,from,2]:[from,to,1])
    }
  }
  const html=assets.get('/')[1]
  const script=assets.get('/'+html.match(/src="\.\/([^"]+\.js)"/)[1])[1]
  const css=assets.get('/'+html.match(/href="\.\/([^"]+\.css)"/)[1])[1]
  assert.doesNotThrow(()=>new Function(script))
  assert.match(script,/national-transit-favorites-v1/)
  assert.match(script,/national-transit-commute-v1/)
  assert.match(css,/\.live-panel/)
})

function fixture(load) {
  const page=new EventTarget()
  const timers=new Map(),busy=[],errors=[],retries=[]
  const task=createPoller({load,busy:v=>busy.push(v),error:e=>errors.push(e),retryIn:s=>retries.push(s)},page,{
    setTimeout(fn,ms) {timers.set(fn,ms); return fn},
    clearTimeout(fn) {timers.delete(fn)}
  })
  function visibility(hidden) {
    page.hidden=hidden
    page.dispatchEvent(new Event('visibilitychange'))
  }
  return {task,busy,errors,retries,visibility,timers,async next(ms) {
    assert.deepEqual([...timers.values()],[ms])
    const fn=[...timers.keys()][0]
    timers.delete(fn)
    await fn()
  }}
}

test('a visible selection polls every 20 seconds, pauses when hidden and resumes once',async ()=>{
  const modes=[]
  const f=fixture(async(_,auto)=>{modes.push(auto);return true})
  await f.task.start()
  await f.next(20_000)
  f.visibility(true)
  assert.equal(f.timers.size,0)
  await f.task.refresh()
  f.visibility(false)
  await Promise.resolve()
  await f.next(20_000)
  await f.task.refresh()
  assert.deepEqual(modes,[false,true,true,true,false])
  f.task.dispose()
  f.visibility(false)
  assert.equal(f.timers.size,0)
  assert.equal(modes.length,5)
})

test('overlap is suppressed and an ignored abort cannot restart an obsolete timer',async ()=>{
  const jobs=[]
  const f=fixture(signal=>{
    const gate=Promise.withResolvers()
    jobs.push({signal,...gate})
    return gate.promise
  })
  const first=f.task.start()
  f.visibility(true)
  f.visibility(false)
  await f.task.refresh()
  assert.equal(jobs.length,1)
  const second=f.task.start()
  assert.ok(jobs[0].signal.aborted)
  jobs[0].reject(new Error('stale'))
  await first
  assert.equal(f.errors.length,0)
  assert.equal(f.busy.at(-1),true)
  assert.equal(f.timers.size,0)
  jobs[1].resolve(true)
  await second
  assert.deepEqual([...f.timers.values()],[20_000])
  f.task.stop()
  assert.equal(f.timers.size,0)
})

test('errors and static-only results back off, recovery resets the timer',async ()=>{
  let tries=0
  const f=fixture(async()=>{
    if (++tries===1) throw Error('timeout')
    return tries>=5
  })
  await f.task.start()
  for (const delay of [40,80,160,160,20]) await f.next(delay*1000)
  assert.deepEqual(f.retries,[0,40,80,160,160,0,0])
  assert.equal(f.errors.length,1)
  f.task.dispose()
})

test('only explicit commute settings persist and a changed direction or stop invalidates the match',()=>{
  const storage=new Map([['national-transit-favorites-v1','original']])
  const settings=commuteSettings(()=>({getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}))
  const d={id:'inbound',from:'城西站',to:'城东站'}
  const trip={version:1,city:'383',cityName:'启东',routeId:'105',label:'105路',directionId:d.id,
    from:d.from,to:d.to,directions:[d],start:0,end:1,on:d.from,off:d.to}
  assert.equal(settings.read(),null)
  for (const invalid of [{start:-1},{end:0},{directionId:'outbound'},{city:383},{routeId:''},{directions:[]}])
    assert.equal(settings.save({...trip,...invalid}),false)
  assert.equal(settings.save(trip),true)
  assert.deepEqual(settings.read(),trip)
  assert.equal(settings.matches(trip,'383',{id:'105'},d),true)
  assert.equal(settings.matches(trip,'383',{id:'105'},{...d,id:'outbound'}),false)
  assert.equal(settings.validStops(trip,[d.from,d.to]),true)
  assert.equal(settings.validStops(trip,[d.to,d.from]),false)
  assert.equal(settings.clear(),true)
  assert.deepEqual([...storage],[['national-transit-favorites-v1','original']])
  const blocked=commuteSettings(()=>{throw Error('storage denied')})
  assert.equal(blocked.save(trip),false)
  assert.equal(blocked.read(),null)
  assert.equal(blocked.clear(),false)
})
