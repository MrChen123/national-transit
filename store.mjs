import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

export const DAY = 86_400_000
export const STATIC = 6 * 3600_000
export const LIVE = 15_000

// IDs for alternative providers must survive a restart (including saved favorites).
export const idFor = (...parts) => 'alt:' + createHash('sha256')
  .update(JSON.stringify(parts)).digest('hex').slice(0, 24)

export class Store {
  constructor(file, clock = Date.now) {
    this.now = clock
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;')
    this.db.exec('PRAGMA busy_timeout=2500; CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, stamp INTEGER, value TEXT); CREATE TABLE IF NOT EXISTS city (id TEXT PRIMARY KEY, name TEXT UNIQUE)')
    // An offline-first directory can allocate a local ID before the primary
    // provider is reachable. Keep the local ID stable for existing favorites.
    this.db.exec('CREATE TABLE IF NOT EXISTS city_alias (local TEXT PRIMARY KEY, remote TEXT UNIQUE)')
    this.read = this.db.prepare('SELECT stamp,value FROM cache WHERE k=?')
    this.write = this.db.prepare('INSERT OR REPLACE INTO cache VALUES (?,?,?)')
    this.pending = new Map()
    this.nextClean = 0
  }

  transaction(fn) {
    this.db.exec('BEGIN')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  cityId(name, preferred) {
    const known = this.db.prepare('SELECT id FROM city WHERE name=?').get(name)
    if (known) {
      if (preferred && known.id !== preferred)
        this.db.prepare('INSERT OR REPLACE INTO city_alias VALUES (?,?)').run(known.id,preferred)
      return known.id
    }
    const id = preferred || String(this.db.prepare('SELECT max(80000,coalesce(max(cast(id AS INTEGER)),0))+1 AS n FROM city').get().n)
    this.db.prepare('INSERT INTO city VALUES (?,?)').run(id, name)
    if (!preferred) this.db.prepare('INSERT INTO city_alias VALUES (?,NULL)').run(id)
    return id
  }

  primaryCity(id) {
    const alias = this.db.prepare('SELECT remote FROM city_alias WHERE local=?').get(id)
    return alias ? alias.remote : id
  }

  cityName(id) {
    return this.db.prepare('SELECT name FROM city WHERE id=? OR id=(SELECT local FROM city_alias WHERE remote=?)').get(id,id)?.name
  }

  get(key, ttl = Infinity) {
    const row = this.read.get(key)
    if (!row || row.stamp > this.now() || this.now() - row.stamp >= ttl) return
    return { data: JSON.parse(row.value), stamp: row.stamp, cached: true }
  }

  put(key, data, stamp = this.now()) {
    if (this.nextClean <= this.now()) {
      this.db.prepare("DELETE FROM cache WHERE (k LIKE 'live:%' AND stamp <= ?) OR (k NOT LIKE 'ref:%' AND stamp <= ?)").run(this.now()-LIVE, this.now()-7*DAY)
      this.nextClean = this.now() + 60_000
    }
    this.write.run(key, stamp, JSON.stringify(data))
    return { data, stamp, cached: false }
  }

  // Coalesce concurrent identical requests, including a failing primary.
  async load(key, ttl, load) {
    const hit = this.get(key, ttl)
    if (hit) return hit
    if (!this.pending.has(key)) {
      const task = Promise.resolve().then(load).then(data => this.put(key, data))
      this.pending.set(key, task.finally(() => this.pending.delete(key)))
    }
    return this.pending.get(key)
  }

  close() { this.db.close() }
}
