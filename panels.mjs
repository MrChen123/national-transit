export function createPanels({h,ref,watch,local,city,cityName,route,direction,choose,filter,links}) {
  const {saved,active,settings,detail,onlineStops,station,bus,now} = local
  const icon = id => h('svg',{class:'icon','aria-hidden':'true'},[h('use',{href:'#i-'+id})])
  const button = (name,fn,props={}) => h('button',{type:'button',class:'link-button',onClick:fn,...props},name)
  const note = (text,cls='data-origin') => text && h('p',{class:cls},text)
  const label = text => /^[0-9]+$/.test(text) ? text+'路' : text
  const clock = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
  const since = at => Math.max(0,Math.floor((now.value-Date.parse(at))/1000))
  function duration(seconds,at) {
    const left = seconds-since(at)
    if (left<=0) return '预计时间已到'
    return left<60 ? '约 '+Math.ceil(left/10)*10+' 秒' : '约 '+Math.ceil(left/60)+' 分钟'
  }
  function freshness(data,task) {
    if (task.busy.value) return data.queriedAt?'正在刷新…':'正在查询…'
    if (task.retry.value) return '约 '+Math.max(1,Math.ceil((task.retry.value-now.value)/1000))+' 秒后重试'
    if (!data.queriedAt) return ''
    const age = since(data.queriedAt)
    return (age<1?'刚刚':age<60?age+' 秒前':Math.floor(age/60)+' 分钟前')+'更新 · 自动刷新'
  }
  const refresh = (task,text) => button([icon('refresh'),task.busy.value?'刷新中':text],task.refresh,
    {class:'refresh-button',disabled:task.busy.value})
  const dialog = ref(null), editing = ref(false), start = ref(-1), end = ref(-1), warning = ref('')
  function edit() {
    const trip = settings.validStops(active.value,onlineStops.value) ? active.value : null
    start.value = trip?.start ?? -1
    end.value = trip?.end ?? -1
    editing.value = true
  }
  function show() {
    warning.value = ''
    editing.value = false
    if (!saved.value) edit()
    dialog.value.showModal()
  }
  function go(trip) {
    if (!trip) {
      if (!settings.clear()) {warning.value='浏览器不允许修改本地设置。';return}
      saved.value = null
    }
    local.restore(trip)
    dialog.value.close()
    window.scrollTo(0,0)
  }
  function save() {
    const r = route.value, d = direction.value, stops = onlineStops.value
    if (!r || !d || start.value<0 || end.value<=start.value || !stops[end.value]) return
    const trip = {version:1,city:city.value,cityName:cityName.value,routeId:r.id,directionId:d.id,label:r.label,
      directions:r.directions.map(({id,from,to})=>({id,from,to})),from:d.from,to:d.to,
      start:start.value,end:end.value,on:stops[start.value],off:stops[end.value]}
    if (!settings.save(trip)) {warning.value='无法保存，请检查浏览器本地存储权限。';return}
    saved.value = trip
    const result = local.favorites.addLine({...trip,keyword:d.online?r.label:''})
    if (result==='full' || local.favorites.storageFailed.value) {
      editing.value = false
      warning.value = '通勤已保存，收藏夹未能新增线路。'
    } else dialog.value.close()
  }
  function selectStop(boarding) {
    const value = boarding ? start : end
    return h('label',{class:'trip-stop'},[boarding?'上车站':'下车站',
      h('select',{value:value.value,disabled:!boarding && start.value<0,onChange:event=>{
        value.value = Number(event.target.value)
        if (boarding && end.value<=start.value) end.value = -1
      }},[h('option',{value:-1,disabled:true},'请选择'),...onlineStops.value.flatMap((name,i)=>{
        if (boarding ? i===onlineStops.value.length-1 : i<=start.value) return []
        return [h('option',{value:i,key:i},(i+1)+' · '+name)]
      })])])
  }
  const tripText = trip => trip.cityName+' · '+trip.label+' 往'+trip.to+'，'+trip.on+' → '+trip.off
  function Commute() {
    const trip = saved.value, canEdit = onlineStops.value.length>=2
    return h('div',{class:'commute-entry'},[
      button([icon('bus'),trip?'我的通勤':'设置通勤'],show,{class:'trip-button','aria-haspopup':'dialog'}),
      h('dialog',{class:'trip-dialog',ref:dialog,'aria-labelledby':'trip-title'},[
        h('div',{class:'trip-head'},[h('h2',{id:'trip-title'},editing.value?'设置通勤':'我的通勤'),
          button([icon('close')],()=>dialog.value.close(),{'aria-label':'关闭通勤设置'})]),
        trip && note('当前默认 · '+tripText(trip),'trip-current'),
        editing.value && canEdit ? h('div',{class:'trip-editor'},[
          h('strong',null,cityName.value+' · '+route.value.label+'　'+direction.value.from+' → '+direction.value.to),
          note('保存后，每次打开都将查询此方向和上车站。'),selectStop(true),selectStop(false),
          button(trip?'更新默认通勤':'保存并设为默认',save,{class:'trip-primary',disabled:start.value<0 || end.value<=start.value})
        ]) : editing.value ? note('请先选择乘车方向，等站表加载完成后再设置。','trip-instruction') :
          h('div',{class:'trip-options'},[button('查看通勤线路',()=>go(trip),{class:'trip-primary'}),
            button(active.value?'修改上下车站':'改用当前线路和方向',edit,{disabled:!canEdit})]),
        trip && button('取消通勤，恢复启东 105 路',()=>go(null),{class:'trip-clear'}),
        warning.value && h('p',{role:'alert'},warning.value)
      ])])
  }

  function Live() {
    const data = local.live.value, trip = active.value, busy = bus.busy.value
    const count = data.vehicles.length+(data.missingNextStopCount||0)
    const etas = [...data.vehicles.map(v=>v.etaSeconds),...(data.unlocatedEtas || [])].filter(Number.isSafeInteger)
    const missing = count-etas.length
    const expired = data.status==='stale'
    const error = ['unsupported','error'].includes(data.status)
    const headings = {loading:'正在查询车辆',empty:'本次未查到车辆',stale:busy?'结果已过期，正在刷新':'车辆信息已过期',
      unsupported:'暂未匹配此方向',error:'车辆查询异常'}
    const heading = headings[data.status] || (trip && etas.length ? trip.on+' · '+duration(Math.min(...etas),data.queriedAt) :
      '查到 '+count+' 辆车'+(data.current?' · 当前站':data.vehicles.length?' · 下一站':''))
    const summary = []
    if (data.status==='empty') summary.push('当前方向未返回车辆记录，不代表线路停运。')
    if (error) summary.push(data.reason==='upstream_timeout'?'查询超时，请稍后重试。':
      data.reason==='upstream_rate_limited'?'查询次数受限，稍后将自动重试。':'实时服务暂不可用，可稍后重试。')
    if (trip && detail.value && !settings.validStops(trip,onlineStops.value)) summary.push('站序已变更，请重新设置通勤。')
    if (missing) summary.push((etas.length?'另有 ':'')+missing+' 辆未提供到站时间。')
    if (data.missingNextStopCount) summary.push(data.missingNextStopCount+' 辆未提供'+(data.current?'当前站。':'下一站。'))
    if (expired) summary.push('旧车辆位置和预测已隐藏。')
    const target = trip ? '到上车站' : data.targetIsTerminal?'到终点':'到查询站'
    const rows = data.vehicles.map((v,i)=>h('li',{key:v.id},[
      h('strong',null,'车辆 '+(i+1)),h('span',null,v.state==='current'?'当前站 · '+v.stopName:'下一站 · '+v.nextStopName),
      v.etaSeconds!==null && h('span',{class:'eta'},target+'「'+data.targetStopName+'」'+duration(v.etaSeconds,data.queriedAt))
    ]))
    for (const eta of data.unlocatedEtas || []) rows.push(h('li',null,[h('span',null,'下一站未提供'),
      h('span',{class:'eta'},target+'「'+data.targetStopName+'」'+duration(eta,data.queriedAt))]))
    return h('section',{class:'realtime-section','aria-labelledby':'live-title'},[
      h('div',{class:'live-panel '+(error||expired?'warning':'')},[
        h('div',{class:'live-top'},[h('div',null,[
          h('div',{class:'live-meta'},[icon('signal'),trip?'通勤 · '+trip.on+' → '+trip.off:'车辆动态']),
          h('h3',{id:'live-title',role:'status'},heading)]),refresh(bus,'刷新')]),
        summary.length ? note(summary.join(''),'live-note') : null,
        rows.length ? h('ul',{class:'vehicle-list','aria-label':data.current?'车辆当前站':'车辆下一站'},rows) : null,
        h('div',{class:'live-foot'},[h('span',null,freshness(data,bus)),h('span',null,data.info || '')]),
        error && h('div',{class:'live-links'},[city.value==='383' && h('a',{href:links.notice,target:'_blank',rel:'noopener noreferrer'},'飞鹤公交查询说明'),
          h('a',{href:links.app,target:'_blank',rel:'noopener noreferrer'},'车来了 App')])
      ])])
  }

  watch(()=>local.stop.value?.lines,lines=>{
    if (!lines?.some(l=>l.directions.some(d=>d.id===filter.value))) filter.value='all'
  })
  function Stop() {
    const data = local.stop.value
    if (!data) return null
    const all = filter.value==='all', matches = row=>all || row.lineId===filter.value
    const arrivals = data.arrivals.filter(matches)
    const missing = (data.missingByLine || []).filter(matches).reduce((n,v)=>n+v.count,0)
    const directions = data.lines.flatMap(l=>l.directions.map(d=>({id:d.id,name:label(l.label)+' 往'+d.to})))
    const choice = (id,name) => button(name,()=>choose(id),{key:id,class:'station-direction-button'+(filter.value===id?' is-active':''),'aria-pressed':filter.value===id})
    let message = ''
    if (data.status==='loading') message = '正在查询车辆到站…'
    else if (data.arrivalStatus==='unavailable') message = data.lines.length?'实时到站暂不可用，途经线路仍可查看。':'站点查询异常，请稍后重试。'
    else if (data.arrivalStatus==='expired') message = station.busy.value?'到站信息已过期，正在刷新。':'到站信息已过期，请刷新。'
    else if (missing) message = (arrivals.length?'另有 ':'查到 ')+missing+' 辆车，未提供到站时间。'
    else if (!arrivals.length) message = all?'本站暂未查到车辆。':'该方向暂未查到车辆。'
    return h('div',null,[
      h('div',{class:'stop-arrivals-head'},[h('h3',{id:'stop-arrivals-title'},data.stop.name+' · 到站'),refresh(station,'刷新到站')]),
      note(freshness(data,station)),
      directions.length ? h('div',{class:'arrival-filter'},[choice('all','全部'),...directions.map(d=>choice(d.id,d.name))]) : null,
      message && h('p',{class:'live-note',role:'status'},message),
      arrivals.length ? h('ul',{class:'stop-times'},arrivals.map(a=>h('li',null,[
        h('span',null,label(a.lineName)+' 往'+a.to),h('strong',null,duration(a.etaSeconds,data.queriedAt)),
        a.arrivalAt && h('span',null,'预计 '+clock.format(new Date(a.arrivalAt))),
        a.distanceMeters!==null && h('span',null,'距 '+a.distanceMeters+' 米')
      ]))) : null,
      arrivals.length ? note('到站时间为预测值，请以实际到站为准。') : null
    ])
  }
  function mark(index) {
    const trip = active.value
    if (!settings.validStops(trip,onlineStops.value)) return ''
    return index===trip.start?'上车':index===trip.end?'下车':''
  }
  return {Commute,Live,Stop,mark}
}
