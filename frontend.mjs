import { readFileSync } from 'node:fs'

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
  function replace(before,after) {
    if (code.split(before).length !== 2) throw new Error('Incompatible web build: '+before)
    code = code.replace(before,()=>after)
  }
  // Use the web app's existing internal endpoints. Keep the native paths intact.
  replace('if(n==="web"&&Gi)return lf(Gi,e,t)','if(n==="web")return fetch(e,{...t,headers:{...t?.headers,"X-Transit":"local"}})')
  replace('J.source==="tundrey"','J.source==="primary"')
  replace('H.source==="tundrey"!==Z','["primary","az","amap"].includes(H.source)!==Z')
  replace('Se?.state==="next_stop"&&typeof Se.nextStopName=="string"&&Se.nextStopName.trim()',
    '((Se?.state==="next_stop"&&typeof Se.nextStopName==="string"&&Se.nextStopName.trim())||(Se?.state==="current"&&typeof Se.stopName==="string"&&Se.stopName.trim()))')
  replace('if(z&&H.status==="vehicles_unavailable"){me(eo(H.code));return}',
    'if(H.status==="vehicles_unavailable"){i.value={...We("error",eo(H.code)),info:H.info,staticInfo:H.staticInfo};return}')
  replace('...We("stale"),queriedAt:H.queriedAt','...We("stale"),queriedAt:H.queriedAt,info:H.info,staticInfo:H.staticInfo')
  replace('missingNextStopCount:H.missingNextStopCount,vehicles:H.vehicles}', 'missingNextStopCount:H.missingNextStopCount,vehicles:H.vehicles,current:H.current,info:H.info,staticInfo:H.staticInfo}')
  replace('return"已查到车辆下一站"','return c.value.current?"已查到车辆位置":"已查到车辆下一站"')
  replace('return"暂无下一站信息"','return c.value.current?"暂无站点信息":"暂无下一站信息"')
  replace('case"reported":return`接口', 'case"reported":return c.value.current?"已查到 "+p.length+" 辆车的当前站点。":`接口')
  replace('但没有提供下一站','但没有提供站点信息')
  replace('g.state==="at_stop"?(S(),k("span",ep,','g.state==="current"?u("span",null,"当前站："+N(g.stopName),1):g.state==="at_stop"?(S(),k("span",ep,')
  replace('E.value?"车辆下一站":"车辆当前位置"','E.value&&!q(c).current?"车辆下一站":"车辆当前位置"')
  // The compiled Vue blocks require a VNode even before a request completes.
  // Keep the dynamic children stable and let Vue patch their text in place.
  const origin = expr => 'u("div",{class:"data-origin"},N('+expr+'.info||""),1)'
  replace('N(Pl.value),1),q(x)?','N(Pl.value),1),'+origin('q(c)')+',q(x)&&!q(c).info?')
  replace('_.value?(S(),k("p",fp,[p[50]', '_.value&&q(c).staticInfo?(S(),k("p",{...fp,key:"online"},"站表来源："+N(q(c).staticInfo),1)):_.value?(S(),k("p",fp,[p[50]')
  replace('return bt(e,$,{flush:"sync"})','const cityOrigin=de("");return bt(e,$,{flush:"sync"})')
  replace('t.value=B.cities.some','cityOrigin.value=B.info,t.value=B.cities.some')
  replace('{cities:t,citiesStatus:n','{cityOrigin,cities:t,citiesStatus:n')
  replace('{cities:te,citiesStatus:P','{cityOrigin,cities:te,citiesStatus:P')
  replace('u("span",Nf,N(Ml.value),1)','u("span",Nf,N(Ml.value)+(q(P)==="ready"?" · "+q(cityOrigin):""),1)')
  replace('keyword:P,lines:R.lines,stops:R.stops','keyword:P,info:R.info,lines:R.lines,stops:R.stops')
  replace('stop:P.physical,...P.namesake', 'stop:P.physical,stopName:P.name,...P.namesake')
  replace('stop:P,lines:R.lines,code:""','stop:P,info:R.info,arrivalsUnavailable:R.arrivalsUnavailable,lines:R.lines,code:""')
  // The request controller is cleared in finally, before the expiry timer runs.
  replace('W()&&i.value&&(i.value={...i.value,arrivals:[]','i.value?.stop.physical===P.physical&&(i.value={...i.value,arrivals:[]')
  replace('u("p",null,N(El.value),1)','u("p",null,N(El.value),1),'+origin('ke.value'))
  replace('q(F).status==="error"?(S(),k("p",id,','q(F).status==="error"||q(F).arrivalsUnavailable?(S(),k("p",id,')
  replace('u("p",zf,"接口预计驶向「"','u("p",zf,q(F).arrivalsUnavailable?"可切换方向查看站表，稍后点击「刷新到站」重试。":"接口预计驶向「"')
  replace('k("p",id,"车辆到站暂不可用，途经线路仍可查看。")','k("p",id,q(F).lines.length?"车辆到站暂不可用，途经线路仍可查看。":"站点数据暂不可用，请稍后重试。",1)')
  replace('q(F).status==="ready"&&!Vr.value?', 'q(F).status==="ready"?')
  return {routes, assets:new Map([
    ['/',['text/html',html]],
    ['/'+js,['text/javascript',code]],
    ['/'+css,['text/css',read(css)+'\n.data-origin{font-size:12px;line-height:1.6;color:#38675f;margin:5px 0;overflow-wrap:anywhere}.data-origin:empty{display:none}']]
  ])}
}
