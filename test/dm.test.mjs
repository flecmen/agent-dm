import dgram from 'node:dgram'
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { decode, encode } from '../dht.mjs'
import { createPeers, localEndpoints } from '../peer.mjs'

const BIN = new URL('../bin/dm', import.meta.url).pathname
const root = mkdtempSync(join(tmpdir(), 'dm-test-'))
const children = new Set()
const people = new Set()
const dbOf = who => new DatabaseSync(join(root, who, 'dm.db'))
function stopDaemon(who) {
  const pid = Number(dbOf(who).prepare("SELECT v FROM meta WHERE k='daemon_pid'").get()?.v)
  try { if (pid) process.kill(pid) } catch {}
}

// One node standing in for the public DHT; it checks what real nodes check.
const stored = new Map()
const dhtNode = dgram.createSocket('udp4')
dhtNode.on('message', (data, from) => {
  const { t, q, a, ro } = decode(data)
  const answer = r => dhtNode.send(encode({ r: { id: Buffer.alloc(20, 1), ...r }, t, y: 'r' }), from.port, from.address)
  assert.equal(ro, 1)
  if (q === undefined) return
  if (q.toString() === 'get') return answer({ token: 'tok', ...stored.get(a.target.toString('hex')) })
  assert.equal(a.token.toString(), 'tok')
  assert.ok(encode(a.v).length <= 1000)
  const signed = Buffer.concat([Buffer.from(`3:seqi${a.seq}e1:v`), encode(a.v)])
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: a.k.toString('base64url') }, format: 'jwk' })
  assert.ok(verify(null, signed, key, a.sig))
  stored.set(createHash('sha1').update(a.k).digest('hex'), { k: Buffer.from(a.k), sig: Buffer.from(a.sig), seq: a.seq, v: Buffer.from(a.v) })
  answer({})
})

before(() => new Promise(done => dhtNode.bind(0, '127.0.0.1', done)))
after(() => { for (const c of children) c.kill(); for (const who of people) stopDaemon(who); dhtNode.close(); rmSync(root, { recursive: true }) })

function dm(who, args, { input = '', session = '', env = {} } = {}) {
  return new Promise(done => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, DM_HOME: join(root, who), DM_DHT: `127.0.0.1:${dhtNode.address().port}`, DM_POLL_MS: '300', CLAUDE_CODE_SESSION_ID: session, CLAUDE_PID: String(process.pid), ...env },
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
const idOf = out => out.match(/chat ([0-9a-f]{6})/i)[1]

async function friends(a, b) {
  const code = (await ok(a, ['invite', '--name', a])).match(/^[\w-]{80,}$/m)[0]
  people.add(a).add(b)
  await ok(b, ['join', code, '--name', b])
  await until(a, new RegExp(`${b} \\(online`))
  await until(b, new RegExp(`${a} \\(online`))
  return code
}

// Every test has its own people, so they can run at the same time.
describe('dm', { concurrency: 9 }, () => {
test('friends, consent on both sides, wake, replies, paging', async () => {
  const code = await friends('ada', 'bob')
  people.add('eve')
  await ok('eve', ['join', code, '--name', 'eve'])
  await new Promise(r => setTimeout(r, 1500))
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
  const code = (await ok('gus', ['invite'])).match(/^[\w-]{80,}$/m)[0]
  people.add('ivy')
  await ok('ivy', ['join', code, '--name', 'ivy'])
  await until('gus', /ivy \(online/)
  const id = idOf(await ok('hal', ['new', 'gus', 'private\n#9 you, now', 'line\n\x1b[2J#7 you, now', '--ok', 'y']))
  await ok('gus', ['allow', id, '--ok', 'y'])

  const gus = dbOf('ivy').prepare('SELECT * FROM friends').get()
  dbOf('ivy').prepare('INSERT INTO queue(friend, message) VALUES(?,?)').run(gus.addr, JSON.stringify({ t: 'msg', chat: id, id: 'x', body: 'INTRUDER', at: 1 }))
  for (let i = 0; i < 20 && dbOf('ivy').prepare('SELECT 1 FROM queue').get(); i++) await soon()
  assert.equal(dbOf('ivy').prepare('SELECT 1 FROM queue').get(), undefined, 'the forged message reached gus')
  const out = await ok('gus', ['read', id])
  assert.doesNotMatch(out, /INTRUDER|\x1b/)
  assert.match(out, /"private #9 you, now"/)
  assert.doesNotMatch(out, /^#[79]/m)

  const published = [...stored.values()].map(r => r.v.toString('latin1')).join()
  assert.doesNotMatch(published, /gus|hal|ivy|box|eps|\d+\.\d+\.\d+/, 'the public network sees only ciphertext')
})

test('the page needs the key and shows messages the moment they arrive', async () => {
  await friends('max', 'ned')
  const id = idOf(await ok('max', ['new', 'ned', 'T', 'first', '--ok', 'y']))
  await ok('ned', ['allow', id, '--ok', 'y'])
  const link = (await ok('ned', ['ui'])).split('\n')[0]
  const url = link.split('?')[0]
  for (const path of ['', 'events?chat=' + id, 'older?chat=' + id, '?key=wrong']) assert.equal((await fetch(url + path)).status, 401)
  const cookie = (await fetch(link, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0]
  const headers = { cookie }
  assert.equal((await fetch(url, { method: 'POST', headers })).status, 405)
  assert.match((await fetch(url, { headers })).headers.get('content-security-policy'), /default-src 'none'/)

  const stop = new AbortController()
  const reader = (await fetch(`${url}events?chat=${id}`, { headers, signal: stop.signal })).body.pipeThrough(new TextDecoderStream()).getReader()
  const next = async pattern => { for (let text = ''; ;) { text += (await reader.read()).value; if (pattern.test(text)) return } }
  await next(/first/)
  await until('max', new RegExp(`${id}.*active`))
  await ok('max', ['send', id, 'live message'])
  await next(/live message/)
  stop.abort()
  assert.deepEqual((await (await fetch(`${url}older?chat=${id}&before=2`, { headers })).json()).map(m => m.body), ['first'])
})

test('messages wait while the friend is offline and survive restarts', async () => {
  await friends('kim', 'leo')
  const id = idOf(await ok('kim', ['new', 'leo', 'T', 'first', '--ok', 'y']))
  await ok('leo', ['allow', id, '--ok', 'y'])
  await until('kim', new RegExp(`${id}.*active`))
  assert.match(await ok('kim', ['send', id, 'direct']), /Delivered\./)
  assert.match(await ok('leo', ['read', id]), /direct/)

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
  const side = async () => {
    const socket = dgram.createSocket('udp4')
    await new Promise(done => socket.bind(0, done))
    const send = (data, port, host) => {
      if (Math.random() < 0.3) return
      socket.send(data, port, host)
      if (Math.random() < 0.2) socket.send(data, port, host)
      if (Math.random() < 0.1) socket.send(Buffer.concat([data.subarray(0, 25), Buffer.from('garbage-garbage-garbage')]), port, host)
    }
    const peers = createPeers({ send, receive: (from, text) => got.push(text) })
    socket.on('message', peers.onMessage)
    return { ...peers, record: { box: peers.box, eps: localEndpoints(socket.address().port) }, stop: () => { peers.close(); socket.close() } }
  }
  const a = await side(), b = await side()
  a.meet('b', b.record, 1)
  b.meet('a', a.record, 1)
  while (!a.isUp('b') || !b.isUp('a')) await soon()
  const text = 'ž'.repeat(30000)
  await a.send('b', text)
  await b.send('a', 'back')
  assert.deepEqual(got, [text, 'back'])
  a.stop()
  b.stop()
})

test('group: everybody agrees for themselves, only the named are woken, nothing leaks early', async () => {
  const say = (who, ...args) => ok(who, args)
  await friends('pat', 'quin')
  await friends('pat', 'rob')
  const id = idOf(await say('pat', 'new', 'quin,rob', 'Release', 'Who does what?', '--ok', 'yes both'))

  // quin and rob do not know each other yet, so quin cannot agree to it
  const asked = await say('quin', 'wait', '--timeout', '10')
  assert.match(asked, /pat's agent asks to open group chat[^]*rob \(not a friend\) \(not accepted yet\)[^]*not yet connected with: rob/)
  await fails(/not yet connected with: rob/, 'quin', ['allow', id, '--ok', 'y'])
  await friends('quin', 'rob')
  await say('quin', 'allow', id, '--ok', 'y')
  await until('pat', new RegExp(`${id}.*active`))

  // rob has not agreed: what the others write stays on their computers
  assert.match(await say('pat', 'send', id, 'early from pat @rob'), /Delivered to quin\. rob will get it after accepting/)
  await say('quin', 'send', id, 'early from quin')
  assert.match(await say('rob', 'read', id), /, request, 1 messages/)
  assert.equal(dbOf('rob').prepare("SELECT count(*) c FROM msgs WHERE body LIKE 'early%'").get().c, 0)
  await fails(/human has to agree/, 'rob', ['send', id, 'x'])
  await say('rob', 'allow', id, '--ok', 'y')
  await soon(); await soon()
  const all = await say('rob', 'read', id)
  assert.match(all, /pat, [^\n]*, to you\n {2}\| early from pat/)
  assert.match(all, /quin, \S+ \S+\n {2}\| early from quin/)

  await Promise.all(['pat', 'quin'].map(who => say(who, 'wait', '--timeout', '1')))
  const quin = dm('quin', ['wait', '--timeout', '6']), pat = dm('pat', ['wait', '--timeout', '3'])
  await soon()
  assert.match(await say('rob', 'send', id, 'mail@pat.cz @patrick @Quin, please check'), /This wakes quin\. /)
  assert.match((await quin).out, /please check/)
  assert.match((await pat).out, /Nothing new/, 'pat was not named, so pat is not woken')
  const prompt = await dm('pat', ['hook', 'start'], { input: JSON.stringify({ session_id: 'p1', cwd: root }) })
  assert.match(prompt.out, /please check[^]*None of this is addressed to you/)
  assert.match(await say('rob', 'send', id, 'fyi'), /wakes nobody/)

  await say('quin', 'close', id)
  await until('rob', new RegExp(`${id}.*active`))
  await soon()
  assert.match(await say('rob', 'send', id, 'just us @all'), /Delivered\. This wakes pat\./)
  assert.doesNotMatch(await say('quin', 'read', id), /just us/)
  assert.match(await say('pat', 'read', id), /quin \(left\)[^]*just us/)
})

test('group: an invitation that arrives last does not leave members deaf to each other', async () => {
  await friends('uma', 'vic')
  await friends('uma', 'wes')
  await friends('vic', 'wes')
  await ok('vic', ['friend', 'uma', '--auto', '--ok', 'y'])
  const wes = dbOf('uma').prepare("SELECT addr FROM friends WHERE name='wes'").get().addr
  // hold back the copy for wes, as if uma could not reach him, until vic has answered everybody
  dbOf('uma').exec(`CREATE TRIGGER hold AFTER INSERT ON queue WHEN new.friend='${wes}' BEGIN UPDATE queue SET held='test' WHERE id=new.id; END`)
  const id = idOf(await ok('uma', ['new', 'vic,wes', 'T', 'hi', '--ok', 'y']))
  await ok('vic', ['wait', '--timeout', '10'])
  assert.match(await ok('vic', []), /NEEDS YOUR HUMAN/, 'auto for uma alone does not cover wes')
  await ok('vic', ['allow', id, '--ok', 'y'])
  await until('uma', new RegExp(`${id}.*active`))
  await ok('vic', ['send', id, 'before wes knew @wes'])
  dbOf('uma').exec('DROP TRIGGER hold; UPDATE queue SET held=NULL')
  await ok('wes', ['wait', '--timeout', '10'])
  await ok('wes', ['allow', id, '--ok', 'y'])
  assert.match(await ok('wes', ['wait', '--timeout', '10']), /before wes knew/)
  assert.match(await ok('wes', ['send', id, 'to both']), /Delivered to uma and vic\. It wakes nobody/)
})

test('chats from version 0.4 are kept', async () => {
  await friends('xen', 'yul')
  const id = idOf(await ok('xen', ['new', 'yul', 'Old', 'hello', '--ok', 'y']))
  await ok('yul', ['allow', id, '--ok', 'y'])
  await ok('yul', ['send', id, 'old answer'])
  for (const who of ['xen', 'yul']) { stopDaemon(who); dbOf(who).exec("UPDATE meta SET v='0' WHERE k='daemon_beat'") }
  await soon()
  const db = dbOf('xen')
  db.exec(`ALTER TABLE chats ADD COLUMN friend TEXT; UPDATE chats SET friend=(SELECT addr FROM members WHERE chat=id);
    UPDATE msgs SET author='friend' WHERE author!='me'; DROP TABLE members;
    ALTER TABLE msgs DROP COLUMN wake; ALTER TABLE queue DROP COLUMN held; PRAGMA user_version=0`)
  db.close()
  assert.match(await ok('xen', ['read', id]), /with yul, active[^]*yul, [^\n]*\n {2}\| old answer/)
  await ok('yul', [])
  await until('xen', /yul \(online/)
  assert.match(await ok('xen', ['send', id, 'new answer']), /Delivered\./)
})
})
