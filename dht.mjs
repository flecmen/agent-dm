import * as c from 'node:crypto'
import dns from 'node:dns/promises'
import { isIPv4 } from 'node:net'

const BOOTSTRAP = ['router.bittorrent.com:6881', 'dht.transmissionbt.com:6881', 'router.utorrent.com:6881', 'dht.libtorrent.org:25401']
const TIMEOUT_MS = 800
const PARALLEL = 24
const CLOSEST = 12
const MAX_QUERIES = 120
const PRIVATE = /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|22[4-9]|2[3-5]\d)\./
const SEED_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

export function encode(x) {
  if (Buffer.isBuffer(x)) return Buffer.concat([Buffer.from(`${x.length}:`), x])
  if (typeof x === 'string') return encode(Buffer.from(x))
  if (typeof x === 'number') return Buffer.from(`i${x}e`)
  return Buffer.concat([Buffer.from('d'), ...Object.keys(x).sort().flatMap(k => [encode(k), encode(x[k])]), Buffer.from('e')])
}
export function decode(data) {
  let at = 0
  const until = char => {
    const end = data.indexOf(char, at)
    if (end < 0 || end - at > 20) throw new Error('bad bencode')
    const text = data.toString('latin1', at, end)
    at = end + 1
    return text
  }
  const value = depth => {
    if (depth > 8 || at >= data.length) throw new Error('bad bencode')
    const type = data[at]
    if (type === 0x69) { at++; return Number(until('e')) }
    if (type === 0x6c || type === 0x64) {
      at++
      const items = []
      while (data[at] !== 0x65) items.push(value(depth + 1))
      at++
      return type === 0x6c ? items : Object.fromEntries(Array.from({ length: items.length / 2 }, (_, i) => [items[2 * i].toString('latin1'), items[2 * i + 1]]))
    }
    const size = Number(until(':'))
    if (!(size >= 0) || at + size > data.length) throw new Error('bad bencode')
    at += size
    return data.subarray(at - size, at)
  }
  return value(0)
}

const sha1 = data => c.createHash('sha1').update(data).digest()
const endpoint = b => [b.subarray(0, 4).join('.'), b.readUInt16BE(4)]
const signedText = (seq, v) => Buffer.concat([Buffer.from(`3:seqi${seq}e1:v`), encode(v)])

export function slot(seed) {
  const key = c.createPrivateKey({ key: Buffer.concat([SEED_PREFIX, seed]), format: 'der', type: 'pkcs8' })
  const k = Buffer.from(c.createPublicKey(key).export({ format: 'jwk' }).x, 'base64url')
  return { key, k, target: sha1(k) }
}

// Mainline DHT client (BEP 5, 43, 44). It only asks: read-only nodes are never asked by others.
export function createDht({ send, bootstrap = BOOTSTRAP, nodes = [], onAddress = () => {} }) {
  const id = c.randomBytes(20)
  const pending = new Map()
  const nearest = new Map()
  let known = nodes

  function query(q, args, [host, port]) {
    return new Promise(resolve => {
      const t = c.randomBytes(4)
      const key = t.toString('hex')
      const finish = r => { clearTimeout(timer); pending.delete(key); resolve(r) }
      const timer = setTimeout(finish, TIMEOUT_MS, null)
      pending.set(key, { host, finish })
      send(encode({ a: { id, ...args }, q, ro: 1, t, v: 'DM01', y: 'q' }), port, host)
    })
  }
  function onMessage(data, from) {
    let m
    try { m = decode(data) } catch { return }
    if (!Buffer.isBuffer(m?.t)) return
    const p = pending.get(m.t.toString('hex'))
    if (p?.host !== from.address) return
    if (Buffer.isBuffer(m.ip) && m.ip.length === 6) onAddress(endpoint(m.ip), from.address)
    p.finish(Buffer.isBuffer(m.r?.id) && m.r.id.length === 20 ? m.r : null)
  }
  async function entry() {
    const found = await Promise.all(bootstrap.map(async b => {
      const [host, port] = b.split(':')
      try { return [isIPv4(host) ? host : (await dns.lookup(host, 4)).address, Number(port)] } catch { return null }
    }))
    return found.filter(Boolean)
  }

  async function lookup(target, onReply) {
    const seen = new Set()
    const queue = []
    const answered = []
    const near = nid => Buffer.from(nid.map((b, i) => b ^ target[i]))
    const add = (ep, nid) => {
      const key = ep.join(':')
      if (seen.has(key) || !ep[1]) return
      seen.add(key)
      queue.push({ ep, distance: nid ? near(nid) : Buffer.alloc(20) })
    }
    const name = target.toString('hex')
    const start = nearest.get(name) ?? known
    for (const ep of [...start, ...start.length < 8 ? [...known, ...await entry()] : []]) add(ep)
    let asked = 0, busy = 0
    const worker = async () => {
      while (asked < MAX_QUERIES) {
        queue.sort((a, b) => Buffer.compare(a.distance, b.distance))
        const limit = answered.length >= CLOSEST ? answered[CLOSEST - 1].distance : null
        const next = queue[0]
        if (!next || limit && Buffer.compare(next.distance, limit) > 0) {
          if (!busy) return
          await new Promise(resolve => setTimeout(resolve, 50))
          continue
        }
        queue.shift()
        asked++
        busy++
        const r = await query('get', { target }, next.ep)
        busy--
        if (!r) continue
        answered.push({ ep: next.ep, distance: near(r.id), token: r.token })
        answered.sort((a, b) => Buffer.compare(a.distance, b.distance))
        if (Buffer.isBuffer(r.nodes)) for (let i = 0; i + 26 <= r.nodes.length; i += 26) {
          const ep = endpoint(r.nodes.subarray(i + 20, i + 26))
          if (!PRIVATE.test(ep[0])) add(ep, r.nodes.subarray(i, i + 20))
        }
        onReply?.(r)
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, worker))
    if (answered.length) known = [...answered.map(a => a.ep), ...known].filter((ep, i, list) => list.findIndex(o => o[0] === ep[0]) === i).slice(0, 40)
    nearest.set(name, answered.slice(0, CLOSEST).map(a => a.ep))
    return answered.slice(0, CLOSEST)
  }

  return {
    onMessage,
    nodes: () => known,
    async put(where, v) {
      if (v.length > 990) throw new Error('record too large')
      const seq = Date.now()
      const sig = c.sign(null, signedText(seq, v), where.key)
      const closest = await lookup(where.target)
      const stored = await Promise.all(closest.filter(n => n.token).map(n => query('put', { k: where.k, seq, sig, token: n.token, v }, n.ep)))
      return stored.filter(Boolean).length
    },
    async get(where) {
      let best = null
      await lookup(where.target, r => {
        if (!Buffer.isBuffer(r.v) || !Buffer.isBuffer(r.sig) || !Number.isInteger(r.seq) || r.seq <= (best?.seq ?? 0) || !where.k.equals(r.k ?? Buffer.alloc(0))) return
        if (c.verify(null, signedText(r.seq, r.v), c.createPublicKey(where.key), r.sig)) best = { seq: r.seq, v: Buffer.from(r.v) }
      })
      return best
    },
  }
}
