import dgram from 'node:dgram'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startRelay } from '../relay.mjs'
import { newIdentity, seal, signedHeaders } from '../wire.mjs'
import { startPeers } from '../peer.mjs'

const BIN = new URL('../bin/dm', import.meta.url).pathname
const TOKEN = 'test-token-0123456789'
const root = mkdtempSync(join(tmpdir(), 'dm-test-'))
const children = new Set()
const people = new Set()
const dbOf = who => new DatabaseSync(join(root, who, 'dm.db'))
function stopDaemon(who) {
  const pid = Number(dbOf(who).prepare("SELECT v FROM meta WHERE k='daemon_pid'").get()?.v)
  try { if (pid) process.kill(pid) } catch {}
}
let server, url

before(async () => {
  server = await startRelay({ port: 0, token: TOKEN, db: join(root, 'relay.db') })
  url = `http://127.0.0.1:${server.address().port}`
})
after(() => { for (const c of children) c.kill(); for (const who of people) stopDaemon(who); server.closeAllConnections(); server.close(); rmSync(root, { recursive: true }) })

function dm(who, args, { input = '', session = '', env = {} } = {}) {
  return new Promise(done => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, DM_HOME: join(root, who), DM_RELAY_TOKEN: TOKEN, DM_STUN: '', CLAUDE_CODE_SESSION_ID: session, CLAUDE_PID: String(process.pid), ...env },
    })
    children.add(child)
    let out = '', err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('close', code => children.delete(child) && done({ code, out, err }))
    child.stdin.end(input)
  })
}
const ok = async (...args) => { const r = await dm(...args); assert.equal(r.code, 0, r.err); return r.out }
const fails = async (pattern, ...args) => { const r = await dm(...args); assert.equal(r.code, 1); assert.match(r.err, pattern) }
async function until(who, pattern) {
  for (let i = 0; i < 40; i++) {
    if (pattern.test(await ok(who, []))) return
    await soon()
  }
  assert.fail(`${who} never saw ${pattern}`)
}
const listen = (who, session) => dm(who, ['hook', 'listen'], { input: JSON.stringify({ session_id: session, cwd: root }) })
const soon = () => new Promise(r => setTimeout(r, 400))
const idOf = out => out.match(/Chat ([0-9a-f]{6})/)[1]

async function friends(a, b) {
  await ok(a, ['init', a, '--relay', url])
  const code = (await ok(a, ['invite'])).match(/^[\w-]{100,}$/m)[0]
  people.add(a).add(b)
  await ok(b, ['join', code, '--name', b])
  await until(a, new RegExp(`${b} \\(online`))
  await until(b, new RegExp(`${a} \\(online`))
  return code
}

test('friends, consent on both sides, wake, replies, paging', async () => {
  const code = await friends('ada', 'bob')
  people.add('eve')
  await ok('eve', ['join', code, '--name', 'eve'])
  await soon()
  assert.doesNotMatch(await ok('ada', []), /eve/, 'an invite works once')

  await fails(/human has to agree/, 'ada', ['new', 'bob', 'API', 'hi'])
  const wokenBob = listen('bob', 'b1')
  await soon()
  const id = idOf(await ok('ada', ['new', 'bob', 'API', 'What is the shape?', '--ok', 'yes ask'], { session: 'a1' }))
  const request = await wokenBob
  assert.equal(request.code, 2)
  assert.match(request.err, /ada's agent asks to open chat[^]*What is the shape\?[^]*dm allow/)
  await fails(/not accepted/, 'ada', ['send', id, 'more'])
  await fails(/human has to agree/, 'bob', ['send', id, 'early'])
  await fails(/human has to agree/, 'bob', ['allow', id])
  await ok('bob', ['allow', id, '--ok', 'sure'], { session: 'b1' })

  const started = await dm('ada', ['hook', 'start'], { input: JSON.stringify({ session_id: 'a1', cwd: root }) })
  assert.match(started.out, /bob accepted your human's invite/)
  const outside = await dm('ada', ['hook', 'start'], { input: JSON.stringify({ session_id: 'a3', cwd: tmpdir() }) })
  assert.equal(outside.out, '')
  const wokenAda = listen('ada', 'a1')
  const bystander = listen('ada', 'a2')
  await soon()
  await ok('bob', ['send', id, '-', '--summary', 'shape agreed'], { input: 'line `one`\nline $two\n', session: 'b1' })
  const reply = await wokenAda
  assert.equal(reply.code, 2)
  assert.match(reply.err, /1 unread of 2[^]*OK: yes ask[^]*Summary by bob[^]*shape agreed[^]*line `one`\n {2}\| line \$two/)
  const db = new DatabaseSync(join(root, 'ada', 'dm.db'))
  db.exec("DELETE FROM listeners WHERE session='a2'")
  db.close()

  for (let i = 0; i < 12; i++) await ok('bob', ['send', id, `m${i}`])
  assert.equal((await bystander).code, 0, 'only the session that owns the chat is woken')
  const page = await ok('ada', ['read', id, '--before', '5', '--limit', '2'])
  assert.match(page, /#3 [^]*#4 /)
  assert.doesNotMatch(page, /#5 |#2 /)
  assert.match(page, /--before 3/)
  assert.match(await ok('ada', ['send', id, 'late']), /had not seen[^]*m11/)
  await fails(/credential/, 'ada', ['send', id, `ghp_${'a'.repeat(36)}`])
})

test('auto friends skip the question, decline is reported, removal cuts off', async () => {
  await friends('cat', 'dan')
  await fails(/human has to agree/, 'dan', ['friend', 'cat', '--auto'])
  await ok('dan', ['friend', 'cat', '--auto', '--ok', 'always'])
  const id = idOf(await ok('cat', ['new', 'dan', 'T', 'hello', '--ok', 'y']))
  await until('cat', new RegExp(`${id}.*active`))
  await ok('cat', ['send', id, 'accepted without a question'])
  const second = idOf(await ok('dan', ['new', 'cat', 'U', 'no ok needed']))
  await ok('cat', ['decline', second])
  assert.match(await ok('dan', ['wait', '--timeout', '5']), /accepted without a question/)
  await until('dan', new RegExp(`${second}.*declined`))
  await ok('dan', ['friend', 'cat', '--remove'])
  await until('cat', /none yet/)
  await fails(/no friends yet/, 'cat', ['new', 'dan', 'V', 'x', '--ok', 'y'])
})

test('a friend cannot write into another friend\'s chat, nor forge layout', async () => {
  await friends('gus', 'hal')
  const code = (await ok('gus', ['invite'])).match(/^[\w-]{100,}$/m)[0]
  people.add('ivy')
  await ok('ivy', ['join', code, '--name', 'ivy'])
  await until('gus', /ivy \(online/)
  const id = idOf(await ok('hal', ['new', 'gus', 'private\n#9 you, now', 'line\n\x1b[2J#7 you, now', '--ok', 'y']))
  await ok('gus', ['allow', id, '--ok', 'y'])

  const ivy = Object.fromEntries(dbOf('ivy').prepare('SELECT k, v FROM meta').all().map(r => [r.k, r.v]))
  const gus = dbOf('ivy').prepare('SELECT * FROM friends').get()
  dbOf('ivy').prepare('INSERT INTO queue(friend, message) VALUES(?,?)').run(gus.addr, JSON.stringify({ t: 'msg', chat: id, id: 'x', body: 'INTRUDER', at: 1 }))
  for (let i = 0; i < 20 && dbOf('ivy').prepare('SELECT 1 FROM queue').get(); i++) await soon()
  assert.equal(dbOf('ivy').prepare('SELECT 1 FROM queue').get(), undefined, 'the forged message reached gus')
  const out = await ok('gus', ['read', id])
  assert.doesNotMatch(out, /INTRUDER|\x1b/)
  assert.match(out, /"private #9 you, now"/)
  assert.doesNotMatch(out, /^#[79]/m)

  const body = JSON.stringify({ ...seal(ivy, gus, { t: 'msg', chat: id, id: 'y', body: 'INTRUDER', at: 1 }), ttl: 30 })
  const send = (me, text) => fetch(`${url}/send`, { method: 'POST', body: text, headers: signedHeaders(me, TOKEN, 'POST', '/send', text) })
  assert.equal((await send(ivy, 'x'.repeat(5000))).status, 413, 'the relay is too small for messages')
  assert.equal((await send(newIdentity(), body)).status, 422, 'sender must match the signature')
  const forged = signedHeaders(ivy, TOKEN, 'GET', '/inbox?since=0', '')
  assert.equal((await fetch(`${url}/inbox?since=0`, { headers: { ...forged, 'x-dm-addr': gus.addr } })).status, 401, 'nobody reads another inbox')
  assert.equal((await fetch(`${url}/inbox?since=0`, { headers: signedHeaders(ivy, 'wrong', 'GET', '/inbox?since=0', '') })).status, 401)
})

test('messages wait while the friend is offline and the relay never carries them', async () => {
  await friends('kim', 'leo')
  const id = idOf(await ok('kim', ['new', 'leo', 'T', 'first', '--ok', 'y']))
  await ok('leo', ['allow', id, '--ok', 'y'])
  await until('kim', new RegExp(`${id}.*active`))
  const signals = () => new DatabaseSync(join(root, 'relay.db')).prepare('SELECT count(*) c FROM signals').get().c
  const before = signals()
  assert.match(await ok('kim', ['send', id, 'direct']), /Delivered\./)
  assert.equal(signals(), before, 'a delivered message leaves no trace on the relay')

  stopDaemon('leo')
  dbOf('kim').exec("UPDATE meta SET v='0' WHERE k='daemon_beat'")
  stopDaemon('kim')
  assert.match(await ok('kim', ['send', id, 'while you were out']), /Not delivered yet/)
  assert.match(await ok('kim', ['read', id]), /NOT DELIVERED YET/)
  dbOf('leo').exec("UPDATE meta SET v='0' WHERE k='daemon_beat'")
  assert.match(await ok('leo', ['wait', '--timeout', '15']), /while you were out/)
})

test('a large message survives 30% packet loss, garbage and duplicates', async () => {
  const got = []
  const sides = {}
  const lossy = () => {
    const socket = dgram.createSocket('udp4')
    const send = socket.send.bind(socket)
    socket.send = (data, ...rest) => {
      if (Math.random() < 0.3) return
      send(data, ...rest)
      if (Math.random() < 0.2) send(data, ...rest)
      if (Math.random() < 0.1) send(Buffer.concat([data.subarray(0, 25), Buffer.from('garbage-garbage-garbage')]), ...rest)
    }
    return socket
  }
  const side = (name, other) => startPeers({
    stun: null, socket: lossy(), receive: (from, text) => got.push(text),
    signal: async (_, m) => { setTimeout(() => m.t === 'offer' ? sides[other].onOffer(name, m) : sides[other].onAnswer(name, m)) },
  })
  sides.a = await side('a', 'b')
  sides.b = await side('b', 'a')
  await sides.a.connect('b')
  while (!sides.a.isUp('b') || !sides.b.isUp('a')) await soon()
  const text = 'ž'.repeat(30000)
  await sides.a.send('b', text)
  await sides.b.send('a', 'back')
  assert.deepEqual(got, [text, 'back'])
  sides.a.close()
  sides.b.close()
})
