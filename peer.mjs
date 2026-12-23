import * as c from 'node:crypto'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { derive, newBox, open, seal, sharedSecret } from './wire.mjs'

export const TYPE = 0xd1
const CHUNK = 800
const WINDOW = 16
const MAX_PARTS = 400
const RESEND_MS = 300
const KNOCK_FAST_MS = 15e3
const KNOCK_MS = 10 * 60e3
const PING_MS = 15e3
const DEAD_MS = 45e3
const STALL_MS = 10e3
const VIRTUAL = /^(docker|br-|veth|lxd|virbr|vmnet|vbox|vEthernet|tap|tun|utun|wg|ppp|nordlynx|tailscale|zt|feth)/i

const usable = ep => Array.isArray(ep) && isIPv4(ep[0]) && !/^(0|127|22[4-9]|2[3-5]\d)\./.test(ep[0]) && Number.isInteger(ep[1]) && ep[1] > 0 && ep[1] < 65536

export const localEndpoints = port => Object.entries(networkInterfaces()).filter(([name]) => !VIRTUAL.test(name)).flatMap(([, list]) => list)
  .filter(a => a.family === 'IPv4' && !a.internal && a.netmask !== '255.255.255.255').map(a => [a.address, port])

// ponytail: IPv4 only; add a udp6 socket when two friends are both behind carrier NAT
export function createPeers({ send: sendPacket, receive, changed = () => {} }) {
  const mine = newBox()
  const conns = new Map()

  function transmit(conn, packet, [host, port] = conn.remote) {
    const data = seal(conn.key, packet, conn.first ? 'first' : 'second')
    sendPacket(Buffer.concat([Buffer.from([TYPE]), Buffer.from(conn.sid, 'hex'), data]), port, host)
  }

  function onMessage(data, from) {
    if (data.length < 38 || data[0] !== TYPE) return
    const conn = conns.get(data.subarray(1, 9).toString('hex'))
    if (!conn) return
    let p
    try { p = open(conn.key, data.subarray(9), conn.first ? 'second' : 'first') } catch { return }
    conn.seen = Date.now()
    const back = [from.address, from.port]
    if (p.k === 'ping') {
      transmit(conn, { k: 'pong', x: p.x }, back)
      if (conn.remote?.join() !== back.join()) transmit(conn, { k: 'ping', x: conn.probe }, back)
    } else if (p.k === 'pong' && p.x === conn.probe) {
      conn.remote = back
      if (!conn.up) { conn.up = true; clearTimeout(conn.knocking); changed(conn.friend) }
    } else if (p.k === 'part') onPart(conn, p, back)
    else if (p.k === 'ack') conn.sending.get(p.m)?.ack(p.i)
    else if (p.k === 'done') conn.sending.get(p.m)?.done()
  }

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
        if (Date.now() - progress > STALL_MS || conns.get(conn.sid) !== conn) return end(() => { drop(conn); reject(new Error('connection lost')) })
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

  function drop(conn) {
    clearTimeout(conn.knocking)
    if (conns.get(conn.sid) === conn) { conns.delete(conn.sid); changed(conn.friend) }
  }

  // Both sides derive the same connection from the two published keys, so there is nothing to negotiate.
  function meet(friend, theirs, seq) {
    if (typeof theirs?.box !== 'string' || !Array.isArray(theirs.eps) || theirs.box === mine.box) return
    const secret = sharedSecret(mine.boxKey, theirs.box)
    const sid = c.createHash('sha256').update([mine.box, theirs.box].sort().join()).digest('hex').slice(0, 16)
    let conn = conns.get(sid)
    if (conn?.up) return
    if (!conn) {
      for (const old of conns.values()) if (old.friend === friend && !old.up) drop(old)
      conn = { friend, sid, key: derive(secret, sid), first: mine.box < theirs.box, up: false, remote: null, seen: Date.now(), pinged: 0, probe: c.randomBytes(6).toString('hex'), sending: new Map(), finished: new Set(), partial: null }
      conns.set(sid, conn)
    }
    conn.targets = theirs.eps.filter(usable).slice(0, 8)
    if (conn.seq === seq) return
    conn.seq = seq
    const born = Date.now()
    const knock = () => {
      for (const ep of conn.targets) transmit(conn, { k: 'ping', x: conn.probe }, ep)
      const age = Date.now() - born
      if (age < KNOCK_MS) conn.knocking = setTimeout(knock, age < KNOCK_FAST_MS ? 250 : 1000)
    }
    clearTimeout(conn.knocking)
    knock()
  }

  const upkeep = setInterval(() => {
    const now = Date.now()
    for (const conn of conns.values()) {
      if (!conn.up) continue
      if (now - conn.seen > DEAD_MS) drop(conn)
      else if (now - conn.pinged > PING_MS) {
        conn.pinged = now
        conn.probe = c.randomBytes(6).toString('hex')
        transmit(conn, { k: 'ping', x: conn.probe })
      }
    }
  }, 1000)

  return {
    box: mine.box, meet, send, onMessage,
    isUp: friend => [...conns.values()].some(x => x.friend === friend && x.up),
    forget(friend) { for (const conn of conns.values()) if (conn.friend === friend) drop(conn) },
    close() { clearInterval(upkeep); for (const conn of conns.values()) drop(conn) },
  }
}
