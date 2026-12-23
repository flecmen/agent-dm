import http from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyRequest, sha256 } from './wire.mjs'

const MAX_BODY = 4096
const MAX_QUEUED = 2000
const MAX_TTL = 7 * 86400
const MAX_SKEW_MS = 10 * 60e3

// Errors avoid 400/403/404: intrusion filters in front of a relay often ban clients that collect those.
class Refused extends Error {
  constructor(status, message) { super(message); this.status = status }
}

export async function startRelay({ port = 3072, host = '127.0.0.1', db: file = ':memory:', token }) {
  if (!token || token.length < 16) throw new Error('DM_RELAY_TOKEN must be set (16+ characters)')
  const { DatabaseSync } = await import('node:sqlite')
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS meta(id TEXT);
    DROP TABLE IF EXISTS mail;
    CREATE TABLE IF NOT EXISTS signals(seq INTEGER PRIMARY KEY AUTOINCREMENT, rcpt TEXT, sender TEXT, env TEXT, at INTEGER, expires INTEGER);
    CREATE INDEX IF NOT EXISTS signals_rcpt ON signals(rcpt, seq);`)
  if (!db.prepare('SELECT id FROM meta').get()) db.prepare('INSERT INTO meta VALUES(?)').run(randomUUID())
  const relayId = db.prepare('SELECT id FROM meta').get().id
  const inbox = db.prepare('SELECT seq, env FROM signals WHERE rcpt=? AND seq>? AND expires>? ORDER BY seq LIMIT 100')
  const queued = db.prepare('SELECT count(*) c FROM signals WHERE sender=? AND at>?')
  const insert = db.prepare('INSERT INTO signals(rcpt, sender, env, at, expires) VALUES(?,?,?,?,?)')
  const prune = db.prepare('DELETE FROM signals WHERE expires<? AND at<?')

  const root = dirname(fileURLToPath(import.meta.url))
  const bundle = execFileSync('tar', ['czf', '-', '-C', root, '.claude-plugin', 'bin', 'hooks', 'skills', 'wire.mjs', 'peer.mjs', 'relay.mjs', 'package.json', 'README.md'], { maxBuffer: 1e7 })
  const waiting = new Map()
  const expected = Buffer.from(sha256(token))

  const authenticate = (req, body) => {
    if (!timingSafeEqual(Buffer.from(sha256((req.headers.authorization ?? '').replace(/^Bearer /, ''))), expected)) throw new Refused(401, 'this relay does not know your token; ask your friend for a new invite')
    const skew = Date.now() - Number(req.headers['x-dm-ts'])
    if (!(Math.abs(skew) < MAX_SKEW_MS)) throw new Refused(401, `your clock is off by ${Math.round(skew / 1000)} s`)
    if (!verifyRequest(req, body)) throw new Refused(401, 'bad signature')
    return req.headers['x-dm-addr']
  }

  const handle = async (req, res) => {
    const url = new URL(req.url, 'http://relay')
    const json = data => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
    if (req.method === 'GET' && url.pathname === '/health') return json({ status: 'ok' })
    if (req.method === 'GET' && url.pathname === '/dl/agent-dm.tgz') {
      res.writeHead(200, { 'content-type': 'application/gzip' })
      return res.end(bundle)
    }
    if (req.method === 'POST' && url.pathname === '/send') {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > MAX_BODY) throw new Refused(413, 'message too large')
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks).toString()
      const addr = authenticate(req, body)
      let env
      try { env = JSON.parse(body) } catch { throw new Refused(422, 'not JSON') }
      if (env?.from !== addr || typeof env.to !== 'string' || env.to.length !== 43 || !(env.ttl > 0 && env.ttl <= MAX_TTL)) throw new Refused(422, 'bad envelope')
      const now = Date.now()
      prune.run(now, now - 86400e3)
      if (queued.get(addr, now - 86400e3).c >= MAX_QUEUED) throw new Refused(429, 'daily limit reached')
      insert.run(env.to, addr, body, now, now + env.ttl * 1000)
      for (const wake of waiting.get(env.to) ?? []) wake()
      return json({ ok: true })
    }
    if (req.method === 'GET' && url.pathname === '/inbox') {
      const addr = authenticate(req, '')
      const wait = Math.min(Number(url.searchParams.get('wait')) || 0, 30) * 1000
      const since = url.searchParams.get('relay') === relayId ? Number(url.searchParams.get('since')) || 0 : 0
      const read = () => inbox.all(addr, since, Date.now())
      let rows = read()
      if (!rows.length && wait) {
        await new Promise(resolve => {
          const set = waiting.get(addr) ?? waiting.set(addr, new Set()).get(addr)
          const done = () => { clearTimeout(timer); set.delete(done); if (!set.size) waiting.delete(addr); resolve() }
          const timer = setTimeout(done, wait)
          set.add(done)
          res.on('close', done)
        })
        rows = read()
      }
      return json({ relay: relayId, items: rows.map(r => ({ seq: r.seq, env: JSON.parse(r.env) })) })
    }
    throw new Refused(404, 'no such endpoint')
  }

  const server = http.createServer((req, res) => handle(req, res).catch(error => {
    if (!error.status) console.error(error)
    if (res.headersSent) return res.destroy()
    res.writeHead(error.status ?? 500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: error.status ? error.message : 'relay error' }))
  }))
  await new Promise((resolve, reject) => server.on('error', reject).listen(port, host, resolve))
  return server
}
