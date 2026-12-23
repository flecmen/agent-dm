import * as c from 'node:crypto'

export function newBox() {
  const { publicKey, privateKey } = c.generateKeyPairSync('x25519')
  return { box: publicKey.export({ format: 'jwk' }).x, boxKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') }
}
export const sharedSecret = (boxKey, peerBox) => c.diffieHellman({
  privateKey: c.createPrivateKey({ key: Buffer.from(boxKey, 'base64'), format: 'der', type: 'pkcs8' }),
  publicKey: c.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: peerBox }, format: 'jwk' }),
})
export const derive = (secret, label) => Buffer.from(c.hkdfSync('sha256', secret, 'agent-dm/3', label, 32))

export function seal(key, value, context = '') {
  const nonce = c.randomBytes(12)
  const cipher = c.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.from(context))
  return Buffer.concat([nonce, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()])
}
export function open(key, data, context = '') {
  const decipher = c.createDecipheriv('chacha20-poly1305', key, data.subarray(0, 12), { authTagLength: 16 })
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(data.subarray(-16))
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString())
}
