import * as c from 'node:crypto'

const INFO = 'agent-dm/1'
export const sha256 = text => c.createHash('sha256').update(text).digest('hex')

const rawPublic = key => key.export({ format: 'jwk' }).x
const publicKey = (crv, x) => c.createPublicKey({ key: { kty: 'OKP', crv, x }, format: 'jwk' })
const privateKey = der => c.createPrivateKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'pkcs8' })

const pair = type => {
  const { publicKey, privateKey } = c.generateKeyPairSync(type)
  return [rawPublic(publicKey), privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')]
}
export function newBox() {
  const [box, boxKey] = pair('x25519')
  return { box, boxKey }
}
export function newIdentity() {
  const [addr, signKey] = pair('ed25519')
  return { addr, signKey, ...newBox() }
}
export const sharedSecret = (boxKey, peerBox) => c.diffieHellman({ privateKey: privateKey(boxKey), publicKey: publicKey('X25519', peerBox) })

function cipherKey(me, peerBox, salt) {
  const out = Buffer.from(c.hkdfSync('sha256', sharedSecret(me.boxKey, peerBox), salt, INFO, 44))
  return [out.subarray(0, 32), out.subarray(32)]
}

export function seal(me, peer, message) {
  const salt = c.randomBytes(16)
  const cipher = c.createCipheriv('aes-256-gcm', ...cipherKey(me, peer.box, salt))
  cipher.setAAD(Buffer.from(`${me.addr}>${peer.addr}`))
  const data = Buffer.concat([cipher.update(JSON.stringify(message)), cipher.final(), cipher.getAuthTag()])
  return { v: 1, from: me.addr, to: peer.addr, box: me.box, salt: salt.toString('base64'), data: data.toString('base64') }
}

export function open(me, peerBox, env) {
  const data = Buffer.from(env.data, 'base64')
  const decipher = c.createDecipheriv('aes-256-gcm', ...cipherKey(me, peerBox, Buffer.from(env.salt, 'base64')), { authTagLength: 16 })
  decipher.setAAD(Buffer.from(`${env.from}>${me.addr}`))
  decipher.setAuthTag(data.subarray(-16))
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString())
}

const requestText = (method, path, ts, body) => Buffer.from(`${INFO} ${method} ${path} ${ts} ${sha256(body)}`)

export function signedHeaders(me, token, method, path, body) {
  const ts = String(Date.now())
  return {
    'x-dm-addr': me.addr, 'x-dm-ts': ts, authorization: `Bearer ${token}`,
    'x-dm-sig': c.sign(null, requestText(method, path, ts, body), privateKey(me.signKey)).toString('base64'),
  }
}

export function verifyRequest(req, body) {
  try {
    const { 'x-dm-addr': addr, 'x-dm-ts': ts, 'x-dm-sig': sig } = req.headers
    return c.verify(null, requestText(req.method, req.url, ts, body), publicKey('Ed25519', addr), Buffer.from(sig, 'base64'))
  } catch { return false }
}
