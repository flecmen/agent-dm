import http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

const PAGE = new URL('./ui.html', import.meta.url)
const FIRST = 100
const OLDER = 50
const hash = text => createHash('sha256').update(text).digest()

// Read-only view of the local history. The key keeps out other users of this computer and other sites in the browser.
export function startUi({ db, host, port, key, onListen }) {
  const all = (sql, ...args) => db.prepare(sql).all(...args)
  const get = (sql, ...args) => db.prepare(sql).get(...args)
  const clients = new Set()

  const overview = () => ({
    me: get("SELECT v FROM meta WHERE k='name'").v,
    chats: all(`SELECT c.id, c.topic, c.status, c.ok, c.summary, c.summary_by summaryBy, m.body preview, m.author lastBy, m.at last FROM chats c
      LEFT JOIN msgs m ON m.chat=c.id AND m.n=(SELECT max(n) FROM msgs WHERE chat=c.id) ORDER BY m.at DESC`)
      .map(c => ({ ...c, preview: c.preview?.slice(0, 120), people: all(`SELECT m.addr, m.status, coalesce(f.name, m.name || ' (not a friend)') name, o.friend IS NOT NULL online
        FROM members m LEFT JOIN friends f ON f.addr=m.addr LEFT JOIN online o ON o.friend=m.addr WHERE m.chat=? ORDER BY m.rowid`, c.id) })),
  })
  const page = (chat, before, limit) => all('SELECT n, author, body, at FROM msgs WHERE chat=? AND n<? ORDER BY n DESC LIMIT ?', chat, before, limit).reverse()

  function push(client) {
    const fresh = client.last === null ? page(client.chat, Number.MAX_SAFE_INTEGER, FIRST)
      : all('SELECT n, author, body, at FROM msgs WHERE chat=? AND n>? ORDER BY n', client.chat, client.last)
    client.last = fresh.at(-1)?.n ?? client.last ?? 0
    const state = { ...overview(), undelivered: all('SELECT m.n, q.friend addr FROM queue q JOIN msgs m ON m.id=q.msg WHERE m.chat=?', client.chat) }
    const text = JSON.stringify(state)
    if (text === client.sent && !fresh.length) return
    client.sent = text
    client.res.write(`data: ${JSON.stringify({ ...state, messages: fresh })}\n\n`)
  }

  let version
  setInterval(() => {
    if (!clients.size) return
    const now = get('PRAGMA data_version').data_version
    if (now === version) return
    version = now
    for (const client of clients) push(client)
  }, 200).unref()
  setInterval(() => { for (const { res } of clients) res.write(':\n\n') }, 20e3).unref()

  const allowed = given => timingSafeEqual(hash(given ?? ''), hash(key))
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://ui')
    const reply = (status, type, body, headers = {}) => {
      res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', ...headers })
      res.end(body)
    }
    if (req.method !== 'GET') return reply(405, 'text/plain', 'read only')
    if (url.searchParams.has('key') && allowed(url.searchParams.get('key'))) {
      return reply(302, 'text/plain', '', { location: './', 'set-cookie': `agent-dm=${key}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000` })
    }
    if (!allowed(/(?:^|; )agent-dm=([^;]*)/.exec(req.headers.cookie)?.[1])) {
      return reply(401, 'text/plain', 'This browser is not signed in to dm yet. Run "dm ui" on the computer where dm runs and open the link it prints.')
    }
    if (url.pathname === '/') {
      const nonce = randomBytes(16).toString('base64')
      return reply(200, 'text/html', readFileSync(PAGE, 'utf8').replaceAll('{{nonce}}', nonce), {
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      })
    }
    const chat = url.searchParams.get('chat') ?? ''
    if (url.pathname === '/older') return reply(200, 'application/json', JSON.stringify(page(chat, Number(url.searchParams.get('before')) || 0, OLDER)))
    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
      const client = { res, chat, last: null, sent: '' }
      clients.add(client)
      res.on('close', () => clients.delete(client))
      return push(client)
    }
    reply(404, 'text/plain', 'not found')
  })
  const listen = wanted => server.listen(wanted, host)
  server.on('listening', () => onListen(`http://${host}:${server.address().port}/`))
  server.on('error', e => e.code === 'EADDRINUSE' ? listen(0) : setTimeout(listen, 10e3, port))
  listen(port)
}
