// One controller per visible selection. After a change even an upstream that
// ignores abort cannot publish through the old signal or schedule another tick.
export function createPoller({load, busy, error, retryIn}, page = document, clock = window) {
  let request, timer, enabled = false, delay = 20_000

  async function refresh(auto = false) {
    if (!enabled || request || page.hidden) return
    clock.clearTimeout(timer)
    const current = new AbortController()
    request = current
    busy(true)
    let ok = false
    try {
      ok = await load(current.signal,auto)
    } catch (err) {
      if (!current.signal.aborted) error(err)
    } finally {
      if (current === request) {
        request = null
        busy(false)
        delay = ok ? 20_000 : Math.min(delay*2,160_000)
        retryIn(ok ? 0 : delay/1000)
        if (!page.hidden) timer = clock.setTimeout(()=>refresh(true),delay)
      }
    }
  }

  function stop() {
    enabled = false
    clock.clearTimeout(timer)
    request?.abort()
    request = null
    delay = 20_000
    busy(false)
    retryIn(0)
  }
  function start() {
    stop()
    enabled = true
    return refresh()
  }
  function visibility() {
    clock.clearTimeout(timer)
    if (!page.hidden) refresh(true)
  }
  page.addEventListener('visibilitychange',visibility)
  return {start,stop,refresh:()=>refresh(),dispose() {
    stop()
    page.removeEventListener('visibilitychange',visibility)
  }}
}
