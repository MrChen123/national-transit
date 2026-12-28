import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { frontend } from './frontend.mjs'
import { Store } from './store.mjs'
import { Transit } from './transit.mjs'
import { Unavailable } from './providers.mjs'

export function app(file, options) {
  const {assets, routes} = frontend()
  const db = new Store(file)
  const service = new Transit(db,routes,options)
  const server = createServer(async (req,res) => {
    const host = '127.0.0.1:' + server.address().port
    const origin = 'http://' + host
    function respond(status, body, type = 'application/json') {
      res.writeHead(status, {
        'Content-Type': type+'; charset=utf-8', 'Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff', 'Cross-Origin-Resource-Policy':'same-origin',
        'Content-Security-Policy':"default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        'Referrer-Policy':'no-referrer'
      })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    }
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin) ||
      ['cross-site','same-site'].includes(req.headers['sec-fetch-site']) && req.headers['sec-fetch-mode'] !== 'navigate')
      return respond(403,{code:'forbidden'})
    if (req.method !== 'GET' && req.method !== 'HEAD') return respond(405,{code:'method_not_allowed'})
    if (!req.url.startsWith('/') || req.url.startsWith('//') || req.url.length > 2048) return respond(400,{code:'invalid_url'})
    try {
      const {pathname,searchParams} = new URL(req.url,origin)
      const file = assets.get(pathname === '/index.html' ? '/' : pathname)
      if (file) return respond(200,file[1],file[0])
      if (pathname === '/health') return respond(200,{service:'national-transit',status:'ok'})
      if (pathname === '/favicon.ico') return respond(204,'')
      if (!pathname.startsWith('/api/')) return respond(404,{code:'not_found'})
      if (req.method !== 'GET' || req.headers['x-transit'] !== 'local') return respond(403,{code:'forbidden'})
      respond(200,await service.run(pathname,searchParams))
    } catch (err) {
      const code = err instanceof Unavailable ? err.code : 'internal_error'
      if (code === 'internal_error') console.error('Local query failed:',err.name)
      const status = {invalid_selection:400,unknown_endpoint:404,upstream_timeout:504,upstream_rate_limited:429}[code]
      respond(status || 502, {status:'error',code})
    }
  })
  server.once('close',()=>db.close())
  return server
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 8080)
  const server = app(fileURLToPath(new URL('transit.sqlite',import.meta.url)))
  server.listen(port,'127.0.0.1',()=>console.log('http://127.0.0.1:'+port+'/'))
}
