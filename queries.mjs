// This module runs in the browser with the Vue runtime already shipped by the app.
export function createQueries({ref,computed,watch,mounted,unmounted,poller,settings,favorites,catalog}) {
  const stored = settings.read()
  const supported = stored && (stored.routeId.startsWith(stored.city+':') ||
    catalog.get(stored.routeId)?.directions.some(d=>d.id===stored.directionId && d.from===stored.from && d.to===stored.to))
  const saved = ref(supported ? stored : null)
  const now = ref(Date.now())
  const stopResult = ref(null)
  const detail = ref(null)
  const realtime = ref({status:'loading',vehicles:[]})
  const empty = () => ({status:'idle',keyword:'',lines:[],stops:[],code:''})
  const searchResult = ref(empty())
  const home = {id:'383',name:'启东',pinyin:'QiDong',hot:false}
  const cities = ref([home]), cityOrigin = ref('')
  const citiesStatus = ref('loading'), citiesCode = ref('')
  const active = ref(null)
  let timer
  function tick() {
    now.value = Date.now()
    clearInterval(timer)
    if (!document.hidden) timer = setInterval(()=>{now.value=Date.now()},1000)
  }
  mounted(()=>{tick();document.addEventListener('visibilitychange',tick)})
  unmounted(()=>{clearInterval(timer);document.removeEventListener('visibilitychange',tick)})

  function check(ok,code='upstream_error') {
    if (!ok) throw Object.assign(new Error(code),{code})
  }
  async function get(path,params,signal) {
    const controller = new AbortController()
    const abort = ()=>controller.abort()
    signal.throwIfAborted()
    signal.addEventListener('abort',abort,{once:true})
    const timeout = setTimeout(abort,15_000)
    try {
      const url = '/api/'+path+'?'+new URLSearchParams(params)
      const response = await fetch(url,{cache:'no-store',headers:{'X-Transit':'local'},signal:controller.signal})
      const data = await response.json()
      signal.throwIfAborted()
      check(response.ok && data?.status!=='error',data?.code)
      return data
    } catch (err) {
      if (controller.signal.aborted) check(false,'upstream_timeout')
      throw err
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort',abort)
    }
  }
  function expiry(data) {
    const time = Date.parse(data.queriedAt)
    check(Number.isFinite(time) && Number.isFinite(data.expiresInMs) && data.expiresInMs>=0 && data.expiresInMs<=120_000)
    return Math.min(time+120_000,Date.now()+data.expiresInMs)
  }
  function channel(load,error) {
    const busy = ref(false), retry = ref(0)
    const task = poller({load,error,busy:v=>{busy.value=v},retryIn:s=>{
      now.value = Date.now()
      retry.value = s ? now.value+s*1000 : 0
    }})
    unmounted(task.dispose)
    return {...task,busy,retry}
  }
  const station = channel(async(signal,auto)=>{
    const {city,stop} = stopResult.value
    const params = {city,stop:stop.physical,stopName:stop.name}
    if (stop.namesake) params.namesake = stop.namesake
    if (stop.stationId) params.stationId = stop.stationId
    if (auto) params.auto = '1'
    const data = await get('transit/stop-lines',params,signal)
    signal.throwIfAborted()
    check(data.city===city && data.stop===stop.physical && data.namesake===(stop.namesake||'') &&
      data.stationId===(stop.stationId||'') && Array.isArray(data.lines) && Array.isArray(data.arrivals) &&
      data.arrivals.every(a=>a.lineId && Number.isSafeInteger(a.etaSeconds) && a.etaSeconds>=0))
    const available = data.arrivalStatus!=='unavailable'
    const validUntil = available ? expiry(data) : 0
    stopResult.value = {...data,stop,status:'ready',validUntil}
    return available
  },err=>{
    const previous = stopResult.value
    stopResult.value = {...previous,arrivals:[],missingByLine:[],arrivalStatus:'unavailable',queriedAt:'',validUntil:0,
      info:previous.lines.length?'保留上次途经线路':'',status:previous.lines.length?'ready':'error',code:err.code}
  })
  const filteredStop = computed(()=>{
    const data = stopResult.value
    if (data?.validUntil && now.value>=data.validUntil)
      return {...data,arrivals:[],missingByLine:[],arrivalStatus:'expired'}
    return data
  })

  function directory(city) {
    let directoryRequest, searchRequest
    async function loadCities() {
      directoryRequest?.abort()
      const request = directoryRequest = new AbortController()
      citiesStatus.value = 'loading'
      try {
        const data = await get('transit/cities',{},request.signal)
        if (request.signal.aborted) return
        check(data.cities?.length && data.cities.every(c=>/^[0-9]{3,5}$/.test(c.id) && c.name && typeof c.pinyin==='string'))
        const retained = cities.value.filter(c=>[home.id,city.value].includes(c.id) && !data.cities.some(v=>v.id===c.id))
        cities.value = [...retained,...data.cities]
        cityOrigin.value = data.info
        citiesStatus.value = 'ready'
      } catch(err) {
        if (request.signal.aborted) return
        citiesStatus.value = 'error'
        citiesCode.value = err.code
      }
    }
    function backToSearch() {
      station.stop()
      stopResult.value = null
    }
    function resetSearch() {
      searchRequest?.abort()
      backToSearch()
      searchResult.value = empty()
    }
    async function runSearch(keyword) {
      resetSearch()
      if (!keyword) return
      const request = searchRequest = new AbortController()
      searchResult.value = {...empty(),status:'loading',keyword}
      try {
        const data = await get('transit/search',{city:city.value,keyword},request.signal)
        if (request.signal.aborted) return
        check(data.city===city.value && data.keyword===keyword && Array.isArray(data.lines) && Array.isArray(data.stops))
        searchResult.value = {...data,status:'ready'}
      } catch (err) {
        if (!request.signal.aborted) searchResult.value = {...empty(),keyword,status:'error',code:err.code}
      }
    }
    function inspectStop(stop) {
      searchRequest?.abort()
      stopResult.value = {city:city.value,stop,status:'loading',lines:[],arrivals:[]}
      return station.start()
    }
    watch(city,resetSearch,{flush:'sync'})
    mounted(loadCities)
    unmounted(()=>{directoryRequest?.abort();searchRequest?.abort()})
    return {cities,cityOrigin,citiesStatus,citiesCode,searchResult,stopResult:filteredStop,
      loadCities,runSearch,inspectStop,backToSearch,resetSearch}
  }

  const onlineStops = computed(()=>detail.value?.stations || [])
  const current = computed(()=>{
    const data = realtime.value
    if (data.validUntil && now.value>=data.validUntil)
      return {status:'stale',vehicles:[],queriedAt:data.queriedAt,info:data.info}
    return data
  })
  function line({city,keyword,route,direction,routeId,directionId,reset,online}) {
    function restore(trip) {
      reset()
      city.value = trip?.city || home.id
      if (trip && !cities.value.some(c=>c.id===trip.city))
        cities.value = [...cities.value,{id:trip.city,name:trip.cityName,pinyin:''}]
      keyword.value = ''
      if (trip?.routeId.startsWith(trip.city+':')) {
        keyword.value = trip.label
        searchResult.value = {...empty(),status:'ready',keyword:trip.label,info:'来自通勤收藏',
          lines:[{id:trip.routeId.slice(trip.city.length+1),label:trip.label,directions:trip.directions}]}
      }
      routeId.value = trip?.routeId || '105'
      directionId.value = trip?.directionId || 'outbound'
    }
    function selection() {
      const r = route.value, d = direction.value
      if (!r || !d) return ''
      return JSON.stringify([city.value,r.id,d.id,d.from,d.to])
    }
    const selectedTrip = computed(()=>settings.matches(saved.value,city.value,route.value,direction.value) ? saved.value : null)
    const normalize = text=>text?.normalize('NFKC').replace(/\s+/gu,'').toLowerCase()
    const bus = channel(async(signal,auto)=>{
      const selected = direction.value
      const params = online.value ? {city:city.value,line:selected.id} : {route:route.value.id,direction:selected.id}
      const path = online.value ? 'transit/line' : 'realtime'
      const matches = data => Object.entries(params).every(([k,v])=>data[k]===v)
      const valid = data => matches(data) && Array.isArray(data.stations) && data.stations.length &&
        data.stations.every(s=>typeof s==='string' && s.trim()) && normalize(data.from)===normalize(selected.from) &&
        normalize(data.to)===normalize(selected.to)
      const mode = auto ? {auto:'1'} : {}
      if (!detail.value) {
        const data = await get(path,{...params,view:'stops',...mode},signal)
        signal.throwIfAborted()
        check(valid(data),data.status==='unsupported'?'unsupported':'upstream_error')
        detail.value = data
        if (document.hidden) return true
      }
      const trip = active.value
      const target = trip ? {boarding:String(trip.start+1),stopName:trip.on} : {}
      const data = await get(path,{...params,view:'vehicles',...target,...mode},signal)
      signal.throwIfAborted()
      check(valid(data),data.status==='unsupported'?'unsupported':'upstream_error')
      detail.value = data
      check(data.status==='ok',data.code)
      check((!trip || settings.validStops(trip,data.stations)) && data.targetStopName===(trip?.on || data.stations.at(-1)) &&
        Number.isSafeInteger(data.missingNextStopCount) && data.missingNextStopCount>=0 && Array.isArray(data.vehicles) &&
        data.vehicles.every(v=>(v.state==='current' && v.stopName || v.state==='next_stop' && v.nextStopName) &&
          (v.etaSeconds===null || Number.isSafeInteger(v.etaSeconds) && v.etaSeconds>=0)))
      realtime.value = {...data,validUntil:expiry(data),status:data.vehicles.length?'reported':data.missingNextStopCount?'missing_next_stop':'empty'}
      return true
    },err=>{realtime.value={status:err.code==='unsupported'?'unsupported':'error',reason:err.code,vehicles:[]}})
    mounted(()=>{
      if (saved.value) restore(saved.value)
      watch([selection,selectedTrip],([key,trip],[previous])=>{
        bus.stop()
        if (key!==previous) detail.value = null
        realtime.value = {status:'loading',vehicles:[]}
        active.value = trip
        if (key) bus.start()
      },{immediate:true})
    })
    Object.assign(api,{bus,restore})
    return {realtime:current,onlineStops,onlineSchedule:computed(()=>detail.value?.schedule),retry:bus.refresh}
  }
  const api = {now,saved,active,settings,directory,line,detail,onlineStops,station,stop:filteredStop,live:current,favorites}
  return api
}
