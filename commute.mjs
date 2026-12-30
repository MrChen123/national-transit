export function commuteSettings(storage) {
  const key = 'national-transit-commute-v1'
  const name = v => typeof v === 'string' && !!v.trim() && v.length<=120
  const validId = v => name(v) && /^[A-Za-z0-9_.:-]{1,96}$/.test(v)
  function valid(c) {
    return c?.version === 1 && name(c.city) && /^[0-9]{3,5}$/.test(c.city) && name(c.cityName) && name(c.label) &&
      name(c.routeId) && validId(c.directionId) && name(c.from) && name(c.to) &&
      name(c.on) && name(c.off) && Number.isInteger(c.start) && Number.isInteger(c.end) &&
      c.start >= 0 && c.start < c.end && c.end < 512 && Array.isArray(c.directions) &&
      c.directions.length <= 512 && c.directions.every(d=>validId(d?.id) && name(d.from) && name(d.to)) &&
      c.directions.some(d=>d.id===c.directionId && d.from===c.from && d.to===c.to) &&
      (c.routeId.startsWith(c.city+':') && c.routeId.length>c.city.length+1 ||
        c.city==='383' && validId(c.routeId) && ['outbound','inbound'].includes(c.directionId))
  }
  return {
    read() {
      try {
        const data = JSON.parse(storage().getItem(key))
        return valid(data) ? data : null
      } catch { return null }
    },
    save(data) {
      if (!valid(data)) return false
      try {
        storage().setItem(key,JSON.stringify(data))
        return true
      } catch { return false }
    },
    clear() {
      try {
        storage().removeItem(key)
        return true
      } catch { return false }
    },
    matches(c, city, route, direction) {
      return !!c && c.city===city && c.routeId===route?.id && c.directionId===direction?.id &&
        c.from===direction.from && c.to===direction.to
    },
    validStops(c, stops) {
      return !!c && stops[c.start]===c.on && stops[c.end]===c.off
    }
  }
}
