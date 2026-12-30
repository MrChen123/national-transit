import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { app } from './server.mjs'
import { Unavailable } from './providers.mjs'

// Optional end-to-end suite. No external provider or persistent user profile.
const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const lines = [
  ['105','城东站','城西站'],['113','客运总站','火车站'],['71','甲站','乙站']
].map(([name,startSn,endSn])=>({name,lineNo:'l'+name,directions:[
  {lineId:'a'+name,startSn,endSn,direction:0},{lineId:'b'+name,startSn:endSn,endSn:startSn,direction:1}
]}))
const gates = new Set()
let blocked, backup = false
async function request(source,path,p) {
  if (path==='cities') return {cities:[{cityId:'383',cityName:'启东',pinyin:'QiDong'},{cityId:'034',cityName:'上海',pinyin:'Shanghai'}]}
  if (path==='search') return {lines:lines.filter(l=>l.name===p.keyword.replace('路','')),
    stations:p.keyword==='中医院'?[{physicalStId:'s1',sn:'中医院',sId:'bus1'}]:[]}
  if (path==='lines/detail') {
    const l=lines.find(l=>l.directions.some(d=>d.lineId===p.line_id))
    const d=l.directions.find(d=>d.lineId===p.line_id)
    return {line:{...d,name:l.name,firstTime:'0615',lastTime:'1845',price:'3'},
      stations:[d.startSn,'人民桥','中医院',d.endSn].map((sn,i)=>({sn,order:i+1}))}
  }
  if (path==='lines/buses') {
    if (blocked && p.line_id==='a105') {
      blocked.started.resolve()
      await blocked.promise
    }
    if (backup) throw new Unavailable('upstream_timeout')
    return {targetOrder:p.target_order,buses:p.target_order===4?[]:[
      {nextStop:'人民桥',eta:{travelTime:120}},{nextStop:'中医院',eta:{travelTime:null}}
    ]}
  }
  if (source==='az' && path==='line-live') return {line:'105',start:'城东站',end:'城西站',buses:[{station:'人民桥'}]}
  if (path==='stops/detail') return {stations:[{sId:'bus1',lines:lines.slice(0,2).map(l=>({
    ...l.directions[0],name:l.name,buses:l.name==='105'?[{travelTime:null}]:[{travelTime:127,distanceToDest:231},{travelTime:null}]
  }))}]}
  throw new Unavailable()
}
const browser = await chromium.launch(process.env.BROWSER_PATH ? {executablePath:process.env.BROWSER_PATH} : {})
const errors=[]
async function scenario(name,run) {
  const server=app(':memory:',{env:{APIZERO_DAILY_LIMIT:backup?'2':'0'},request})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1280,height:720}})
  page.setDefaultTimeout(5000)
  page.on('pageerror',err=>errors.push(err.message))
  const api=[]
  page.on('request',req=>{if(req.url().includes('/api/')) api.push(new URL(req.url()))})
  const el=s=>page.locator(s), click=s=>el(s).click(), text=s=>el(s).innerText()
  const ready=()=>el('.live-top .refresh-button:enabled').waitFor()
  const search=async term=>{await el('#transit-search').fill(term);await click('.search-button')}
  const open=()=>page.goto('http://127.0.0.1:'+server.address().port+'/')
  try {
    await run({page,api,el,click,text,ready,search,open})
    assert.deepEqual(errors,[])
    console.log('PASS',name)
  } finally {
    for (const g of gates) g.resolve()
    gates.clear()
    blocked=null
    await page.close()
    server.close()
  }
}
try {
  await scenario('105, first paint, direction races, legacy favorites and commute',async({page,api,el,click,text,ready,search,open})=>{
    blocked={...Promise.withResolvers(),started:Promise.withResolvers()}
    gates.add(blocked)
    await page.addInitScript(()=>{
      if (!localStorage.getItem('national-transit-favorites-v1')) localStorage.setItem('national-transit-favorites-v1',JSON.stringify({
        version:1,items:[{type:'line',city:'383',cityName:'启东',routeId:'113',directionId:'inbound',label:'113路',keyword:'',from:'火车站',to:'客运总站'}]
      }))
    })
    await open()
    await el('.station-name').first().waitFor()
    await el('.citation').filter({hasText:'Tundrey'}).waitFor()
    assert.equal(await text('#route-title'),'105路')
    assert.match(await text('.schedule-grid'),/06:15[\s\S]*18:45[\s\S]*3元/)
    assert.match(await text('#live-title'),/正在查询/)
    assert.equal(await el('.station').count(),4)
    assert.equal(api.filter(u=>u.searchParams.get('view')==='vehicles').length,1)
    await blocked.started.promise
    await click('.direction-button:nth-child(2)')
    await ready()
    blocked.resolve()
    assert.equal(await el('.station-name').first().innerText(),'城西站')
    assert.match(await text('#live-title'),/未查到车辆/)
    for(const width of [1280,1024,850,760,390,320]) {
      await page.setViewportSize({width,height:720})
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      for(const selector of ['#route-title','.direction-select','#live-title','.refresh-button']) {
        const box=await el(selector).boundingBox()
        assert.ok(box.y>=0 && box.y+box.height<=720,width+' '+selector)
      }
    }
    await click('.trip-button')
    await el('.trip-stop select').first().selectOption('1')
    await el('.trip-stop select').last().selectOption('2')
    await click('.trip-primary')
    await ready()
    assert.match(await text('#live-title'),/人民桥 · 约 2 分钟/)
    assert.match(await text('.live-note'),/另有 1 辆未提供到站时间/)
    assert.doesNotMatch(await text('.vehicle-list'),/到终点/)
    assert.equal(api.at(-1).searchParams.get('boarding'),'2')
    assert.deepEqual(await el('.trip-mark:not(:empty)').allTextContents(),['上车','下车'])
    await page.reload()
    await ready()
    assert.match(await text('.direction-button[aria-pressed=true]'),/城西站.*城东站/)
    assert.match(await text('.live-meta'),/人民桥 → 中医院/)
    await click('.favorites-entry')
    await el('.favorite-item-main').filter({hasText:'113路'}).click()
    await ready()
    assert.equal(await text('#route-title'),'113路')
    assert.match(await text('.direction-button[aria-pressed=true]'),/火车站.*客运总站/)
    await click('.trip-button')
    await click('.trip-clear')
    await ready()
    assert.equal(await text('#route-title'),'105路')
    await search('113')
    await ready()
    assert.equal(await text('#route-title'),'113路')
    await page.reload()
    await ready()
    assert.equal(await text('#route-title'),'105路')
    await el('#city-select').selectOption('034')
    await search('71')
    await ready()
    await click('.trip-button')
    await el('.trip-stop select').first().selectOption('1')
    await el('.trip-stop select').last().selectOption('3')
    await click('.trip-primary')
    await ready()
    const count=api.length
    await page.reload()
    await ready()
    assert.equal(await el('#city-select').inputValue(),'034')
    assert.equal(await text('#route-title'),'71路')
    assert.ok(!api.slice(count).some(url=>url.pathname==='/api/realtime'))
    assert.ok((await el('.refresh-button').boundingBox()).y<680)
  })

  await scenario('station arrivals, filters, expiry, visibility, recovery and favorite',async({page,api,el,click,text,ready,search,open})=>{
    await page.clock.install()
    await open()
    await ready()
    await search('中医院')
    await click('.stop-option')
    await ready()
    assert.match(await text('.stop-arrivals'),/另有 2 辆车/)
    assert.match(await text('.stop-times'),/231 米/)
    await click('.station-direction-button:nth-child(2)')
    assert.match(await text('.stop-arrivals'),/查到 1 辆车，未提供到站时间/)
    assert.doesNotMatch(await text('.stop-arrivals'),/暂未查到车辆/)
    await click('.station-direction-button:nth-child(3)')
    await ready()
    assert.equal(await text('#route-title'),'113路')
    await click('.favorite-inline')
    assert.match(await text('.favorite-inline'),/已收藏/)
    const visible=hidden=>page.evaluate(value=>{
      Object.defineProperty(document,'hidden',{value,configurable:true})
      document.dispatchEvent(new Event('visibilitychange'))
    },hidden)
    const expected=api.length
    await page.clock.fastForward(21_000)
    await ready()
    await el('.stop-arrivals .refresh-button:enabled').waitFor()
    assert.deepEqual(api.slice(expected).map(u=>u.pathname).sort(),['/api/transit/line','/api/transit/stop-lines'])
    assert.ok(api.slice(expected).every(u=>u.searchParams.get('auto')==='1'))
    await visible(true)
    await page.clock.fastForward(121_000)
    assert.equal(api.length,expected+2)
    const gate=Promise.withResolvers()
    gates.add(gate)
    await page.route('**/api/transit/*?**',async route=>{
      await gate.promise
      await route.fulfill({status:504,json:{status:'error',code:'upstream_timeout'}})
    })
    await visible(false)
    await el('.stop-arrivals').filter({hasText:'已过期'}).waitFor()
    assert.match(await text('#live-title'),/过期/)
    assert.equal(await el('.stop-times').count(),0)
    gate.resolve()
    await ready()
    await el('.stop-arrivals .refresh-button:enabled').waitFor()
    assert.match(await text('#live-title'),/异常/)
    assert.match(await text('.stop-arrivals'),/暂不可用/)
    assert.equal(await el('.station').count(),4)
    assert.equal(await el('.route-option').count(),2)
    await page.unrouteAll({behavior:'wait'})
    // The in-memory HTTP server still uses the real clock.
    await page.clock.setFixedTime(new Date())
    await click('.live-top .refresh-button')
    await click('.stop-arrivals .refresh-button')
    await ready()
    await el('.stop-times').waitFor()
    assert.match(await text('#live-title'),/未查到车辆/)
    await click('.stop-result-back .link-button')
    await el('.stop-option').waitFor()
    await click('.favorites-entry')
    await el('.favorite-item-main').filter({hasText:'中医院'}).click()
    await el('.stop-times').waitFor()
  })

  backup=true
  await scenario('backup station is never presented as a predicted next stop',async({open,ready,text})=>{
    await open()
    await ready()
    assert.match(await text('.vehicle-list'),/当前站 · 人民桥/)
    assert.doesNotMatch(await text('.vehicle-list'),/下一站/)
    assert.match(await text('.live-foot'),/ApiZero/)
  })
} finally { await browser.close() }
