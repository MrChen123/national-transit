import { readFileSync } from 'node:fs'
import { createPoller } from './refresh.mjs'
import { commuteSettings } from './commute.mjs'
import { createQueries } from './queries.mjs'
import { createPanels } from './panels.mjs'

// Only the published bundle is available. Keep it intact on disk for static
// hosting and refuse to patch a different build without a compatibility check.
export function frontend() {
  const read = path => readFileSync(new URL(path,import.meta.url),'utf8')
  const html = read('./index.html')
  const js = html.match(/src="\.\/(assets\/index-[\w-]+\.js)"/)[1]
  const css = html.match(/href="\.\/(assets\/index-[\w-]+\.css)"/)[1]
  let code = read(js)
  const routes = new Map()
  const catalog = code.match(/const Eu=(\[.*?\]),Ri=/)[1]
    .replaceAll('void 0','null').replace(/le\(("[^"]+"),("[^"]+")\)/g,'[[$1,$2],[$2,$1]]')
  for (const [id,dirs,,name] of JSON.parse(catalog)) {
    dirs.forEach(([from,to],i)=>routes.set(id+'/'+(i?'inbound':'outbound'),{
      name:name || id,from,to,index:i+1,local:true
    }))
  }
  function offset(marker) {
    const i = code.indexOf(marker)
    if (i<0 || code.indexOf(marker,i+1)>=0) throw new Error('Incompatible web build: '+marker)
    return i
  }
  function replace(before,after) {
    offset(before)
    code = code.replace(before,()=>after)
  }
  function section(start,end,after) {
    const i=offset(start), j=offset(end)
    if (i>=j) throw new Error('Incompatible web build: '+start)
    code = code.slice(0,i)+after+code.slice(j)
  }

  // Keep the catalog, favorites, search controls and route list from the
  // published app. Replace whole composables and panels at their boundaries.
  section('function df(e,t,n=de(null))','function Te(e)','')
  section('function hf(e){','const Lr="national-transit-favorites-v1"','')
  replace('ji=["113","105",','ji=["105","113",')
  replace('o=de("113")','o=de("105")')
  replace('o.value=re.value?"113":""','o.value=re.value?"105":""')
  replace('const{cities:te,citiesStatus:P','const local=('+createQueries+')({ref:de,computed:U,watch:bt,mounted:ln,unmounted:an,'+
    'poller:'+createPoller+',settings:('+commuteSettings+')(()=>window.localStorage),favorites:gf(),catalog:pl});'+
    'const{cityOrigin,cities:te,citiesStatus:P')
  replace(',refreshStop:J}=hf(s),re=','}=local.directory(s),re=')
  section('{connection:dt,source:Dr',',_=U(()=>h.value.length>0)',
    '{realtime:c,onlineStops:h,onlineSchedule:y,retry:T}=local.line({city:s,keyword:i,route:Ae,direction:ie,routeId:o,directionId:l,reset:z,online:At})')
  replace('Ee=U(()=>At.value?y.value:', 'Ee=U(()=>_.value?y.value:At.value?null:')
  replace('!dn.value&&ie.value.scheduleSource?', '!_.value&&!dn.value&&ie.value.scheduleSource?')
  replace('N(Ue.value),1)', 'N(_.value?"开往「"+ie.value.to+"」 · 按乘车方向排列":Ue.value),1)')
  section(',jr=U(()=>["live","reported"]','const{count:Zt,lineItems:Os',
    ',Dt=de("all");function qr(id){Dt.value=id;const entry=_e.value.find(v=>v.directionIds.includes(id));'+
    'if(entry){Yn(entry);l.value=id}}bt(()=>F.value?.stop.physical,()=>{Dt.value="all"});')
  replace('clear:Gr}=gf()', 'clear:Gr}=local.favorites')
  replace('return(m,p)=>(S(),k(ae,null,[p[76]',
    'const panels=('+createPanels+')({h:St,ref:de,watch:bt,local,city:s,cityName:ge,route:Ae,direction:ie,choose:qr,filter:Dt,links:ns});'+
    'return(m,p)=>(S(),k(ae,null,[p[76]')
  section('u("span",{class:Ge(["header-status"','])])]),u("main",xf','St(panels.Commute)')
  section('q(F)?(S(),k("section",qf,[',':H.value.length?(S(),k("section",cd,',
    'q(F)?(S(),k("section",qf,[St(panels.Stop)]))')
  section('u("section",Kd,[','u("section",ap,[','St(panels.Live),')
  replace('数据目录 · ','')
  replace('u("span",Nf,N(Ml.value),1)','u("span",Nf,N(Ml.value)+(q(P)==="ready"?" · "+q(cityOrigin):""),1)')
  replace('u("p",null,N(El.value),1)','u("p",null,N(El.value),1),u("div",{class:"data-origin"},N(ke.value.info||""),1)')
  section('_.value?(S(),k("p",fp,[p[50]',':(S(),k("p",dp,[',
    '_.value?(S(),k("p",fp,"站表来源 · "+N(local.detail.value.staticInfo),1))')
  replace('g===null?(S(),k("span",yp,','u("span",{class:"trip-mark"},N(panels.mark(D)),1),g===null?(S(),k("span",yp,')
  replace('也可在左侧「附近车辆到站」按方向切换。','也可在站点到站区按方向筛选。')
  replace('class:"card route-panel","aria-labelledby"','class:"card route-panel","data-home":!q(F)&&(!se.value||!!local.active.value),"aria-labelledby"')
  replace('Df=["aria-busy"]','Df=["aria-busy","data-home"]')
  return {routes, assets:new Map([
    ['/',['text/html',html]],
    ['/'+js,['text/javascript',code]],
    ['/'+css,['text/css',read(css)+'\n'+read('./transit.css')]]
  ])}
}
