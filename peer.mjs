import dgram from 'node:dgram'
import * as c from 'node:crypto'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { newBox, sharedSecret } from './wire.mjs'

const TYPE = 0xd1
const COOKIE = 0x2112a442
const CHUNK = 800
const WINDOW = 16
const MAX_PARTS = 400
const RESEND_MS = 300
const PUNCH_MS = 10e3
const PING_MS = 15e3
const DEAD_MS = 45e3
const STALL_MS = 10e3
const VIRTUAL = /^(docker|br-|veth|lxd|virbr|vmnet|vbox|vEthernet|tap|tun|utun|wg|ppp|nordlynx|tailscale|zt|feth)/i

const usable = ep => Array.isArray(ep) && isIPv4(ep[0]) && !/^(0|127|22[4-9]|23\d|24\d|25\d)\./.test(ep[0]) && Number.isInteger(ep[1]) && ep[1] > 0 && ep[1] < 65536

// ponytail: IPv4 only; add a udp6 socket when two friends are both behind carrier NAT
export async function startPeers({ stun, signal, receive, changed = () => {}, socket = dgram.createSocket('udp4') }) {
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.bind(0, resolve) })
  socket.on('error', () => {})
  const conns = new Map()
  const stunReplies = new Map()

  async function publicEndpoint() {
    if (!stun) return null
    const id = c.randomBytes(12)
    const request = Buffer.concat([Buffer.from([0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]), id])
    const [host, port] = stun
    return new Promise(resolve => {
      const finish = ep => { clearInterval(again); clearTimeout(giveUp); stunReplies.delete(id.toString('hex')); resolve(ep) }
      const ask = () => socket.send(request, port, host, () => {})
      const again = setInterval(ask, 500)
      const giveUp = setTimeout(finish, 2000, null)
      stunReplies.set(id.toString('hex'), finish)
      ask()
    })
  }
  function onStun(data) {
    const finish = stunReplies.get(data.subarray(8, 20).toString('hex'))
    if (!finish) return
    for (let i = 20; i + 12 <= data.length; i += 4 + Math.ceil(data.readUInt16BE(i + 2) / 4) * 4) {
      if (data.readUInt16BE(i) !== 0x20 || data[i + 5] !== 1) continue
      const ip = (data.readUInt32BE(i + 8) ^ COOKIE) >>> 0
      return finish([[24, 16, 8, 0].map(s => ip >>> s & 255).join('.'), data.readUInt16BE(i + 6) ^ COOKIE >>> 16])
    }
  }
  async function endpoints() {
    const { port } = socket.address()
    const local = Object.entries(networkInterfaces()).filter(([name]) => !VIRTUAL.test(name)).flatMap(([, list]) => list)
      .filter(a => a.family === 'IPv4' && !a.internal && a.netmask !== '255.255.255.255').map(a => [a.address, port])
    const mapped = await publicEndpoint()
    return [...mapped ? [mapped] : [], ...local].slice(0, 8)
  }

  const aad = (sid, offerer) => Buffer.from(`${sid} ${offerer ? 'offerer' : 'answerer'}`)
  function transmit(conn, packet, [host, port] = conn.remote) {
    const nonce = c.randomBytes(12)
    const cipher = c.createCipheriv('chacha20-poly1305', conn.key, nonce, { authTagLength: 16 })
    cipher.setAAD(aad(conn.sid, conn.offerer))
    const data = Buffer.concat([cipher.update(JSON.stringify(packet)), cipher.final(), cipher.getAuthTag()])
    socket.send(Buffer.concat([Buffer.from([TYPE]), Buffer.from(conn.sid, 'hex'), nonce, data]), port, host, () => {})
  }
  function decrypt(conn, data) {
    try {
      const decipher = c.createDecipheriv('chacha20-poly1305', conn.key, data.subarray(9, 21), { authTagLength: 16 })
      decipher.setAAD(aad(conn.sid, !conn.offerer))
      decipher.setAuthTag(data.subarray(-16))
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(21, -16)), decipher.final()]).toString())
    } catch { return null }
  }

  socket.on('message', (data, from) => {
    if (data.length >= 20 && data.readUInt32BE(4) === COOKIE && data[0] === 1) return onStun(data)
    if (data.length < 38 || data[0] !== TYPE) return
    const conn = conns.get(data.subarray(1, 9).toString('hex'))
    const p = conn?.key && decrypt(conn, data)
    if (!p) return
    conn.seen = Date.now()
    const back = [from.address, from.port]
    if (conn.up || p.k === 'pong') conn.remote = back
    if (p.k === 'ping') transmit(conn, { k: 'pong' }, back)
    else if (p.k === 'pong') {
      if (!conn.up) { conn.up = true; clearInterval(conn.punching); changed(conn.friend) }
    } else if (p.k === 'part') onPart(conn, p, back)
    else if (p.k === 'ack') conn.sending.get(p.m)?.ack(p.i)
    else if (p.k === 'done') conn.sending.get(p.m)?.done()
  })

  function onPart(conn, { m, i, c: count, d }, back) {
    if (conn.finished.has(m)) return transmit(conn, { k: 'done', m }, back)
    if (typeof m !== 'string' || typeof d !== 'string' || !Number.isInteger(i) || !Number.isInteger(count) || i < 0 || i >= count || count > MAX_PARTS) return
    if (conn.partial?.m !== m) conn.partial = { m, count, parts: new Map() }
    if (conn.partial.count !== count) return
    conn.partial.parts.set(i, d)
    transmit(conn, { k: 'ack', m, i }, back)
    if (conn.partial.parts.size < count) return
    const text = Buffer.concat(Array.from({ length: count }, (_, n) => Buffer.from(conn.partial.parts.get(n), 'base64'))).toString()
    receive(conn.friend, text)
    conn.partial = null
    conn.finished.add(m)
    transmit(conn, { k: 'done', m }, back)
  }

  function send(friend, text) {
    const conn = [...conns.values()].filter(x => x.friend === friend && x.up).sort((a, b) => b.seen - a.seen)[0]
    if (!conn) return Promise.reject(new Error('not connected'))
    const m = c.randomBytes(6).toString('hex')
    const bytes = Buffer.from(text)
    const count = Math.ceil(bytes.length / CHUNK)
    const part = i => transmit(conn, { k: 'part', m, i, c: count, d: bytes.subarray(i * CHUNK, (i + 1) * CHUNK).toString('base64') })
    return new Promise((resolve, reject) => {
      const waiting = new Set()
      let next = 0, progress = Date.now()
      const more = () => { while (waiting.size < WINDOW && next < count) { waiting.add(next); part(next++) } }
      const end = result => { clearInterval(timer); conn.sending.delete(m); result() }
      const timer = setInterval(() => {
        if (Date.now() - progress > STALL_MS || !conns.has(conn.sid)) return end(() => { drop(conn); reject(new Error('connection lost')) })
        if (waiting.size) for (const i of waiting) part(i)
        else part(0)
      }, RESEND_MS)
      conn.sending.set(m, {
        ack(i) { if (waiting.delete(i)) { progress = Date.now(); more() } },
        done() { end(resolve) },
      })
      more()
    })
  }

  function add(friend, sid, offerer, box) {
    const conn = { friend, sid, offerer, box, key: null, up: false, remote: null, born: Date.now(), seen: Date.now(), pinged: 0, sending: new Map(), finished: new Set(), partial: null }
    conns.set(sid, conn)
    return conn
  }
  function drop(conn) {
    clearInterval(conn.punching)
    if (conns.delete(conn.sid)) changed(conn.friend)
  }
  function punch(conn, theirs) {
    conn.key = Buffer.from(c.hkdfSync('sha256', sharedSecret(conn.box.boxKey, theirs.box), conn.sid, 'agent-dm/peer/1', 32))
    conn.box = null
    conn.born = Date.now()
    const targets = theirs.eps.filter(usable).slice(0, 8)
    const knock = () => { for (const ep of targets) transmit(conn, { k: 'ping' }, ep) }
    conn.punching = setInterval(knock, 250)
    knock()
  }
  const valid = m => /^[0-9a-f]{16}$/.test(m.sid) && typeof m.box === 'string' && Array.isArray(m.eps)

  async function connect(friend) {
    const conn = add(friend, c.randomBytes(8).toString('hex'), true, newBox())
    try { await signal(friend, { t: 'offer', sid: conn.sid, box: conn.box.box, eps: await endpoints() }) } catch { drop(conn) }
  }
  async function onOffer(friend, m) {
    if (!valid(m) || conns.has(m.sid)) return
    const mine = newBox()
    const conn = add(friend, m.sid, false, mine)
    try {
      await signal(friend, { t: 'answer', sid: conn.sid, box: mine.box, eps: await endpoints() })
      punch(conn, m)
    } catch { drop(conn) }
  }
  function onAnswer(friend, m) {
    const conn = conns.get(m.sid)
    if (!valid(m) || conn?.friend !== friend || !conn.offerer || conn.key) return
    try { punch(conn, m) } catch { drop(conn) }
  }

  const upkeep = setInterval(() => {
    const now = Date.now()
    for (const conn of conns.values()) {
      if (conn.up ? now - conn.seen > DEAD_MS : now - conn.born > PUNCH_MS + 5e3) drop(conn)
      else if (conn.up && now - conn.pinged > PING_MS) { conn.pinged = now; transmit(conn, { k: 'ping' }) }
    }
  }, 1000)

  return {
    connect, onOffer, onAnswer, send,
    isUp: friend => [...conns.values()].some(x => x.friend === friend && x.up),
    isTrying: friend => [...conns.values()].some(x => x.friend === friend),
    forget(friend) { for (const conn of conns.values()) if (conn.friend === friend) drop(conn) },
    close() { clearInterval(upkeep); for (const conn of conns.values()) drop(conn); socket.close() },
  }
}
