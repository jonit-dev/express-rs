// TLS option normalization and PEM passphrase decryption via node:crypto.
const crypto = require('node:crypto')

const ENCRYPTED_PEM = /BEGIN ENCRYPTED PRIVATE KEY|Proc-Type:\s*4,\s*ENCRYPTED/

function toPemBuffer(value, name) {
  if (typeof value === 'string') return Buffer.from(value)
  if (Buffer.isBuffer(value)) return value
  if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' || Buffer.isBuffer(v))) {
    return Buffer.concat(value.flatMap((v, i) => (i ? [Buffer.from('\n'), Buffer.from(v)] : [Buffer.from(v)])))
  }
  throw new TypeError(`tls.${name} must be a non-empty PEM string, Buffer, or array`)
}

function decryptKey(key, passphrase) {
  const hasPass = passphrase !== undefined
  if (hasPass && typeof passphrase !== 'string' && !Buffer.isBuffer(passphrase)) {
    throw new TypeError('tls.passphrase must be a string or Buffer')
  }
  if (ENCRYPTED_PEM.test(key.toString('utf8')) && !hasPass) {
    throw Object.assign(new Error('TLS private key is encrypted; passphrase required'), {
      code: 'ERR_OSSL_BAD_DECRYPT',
    })
  }
  if (!hasPass) return key
  return Buffer.from(crypto.createPrivateKey({ key, passphrase }).export({ format: 'pem', type: 'pkcs8' }))
}

function prepareTls(tls) {
  if (!tls || typeof tls !== 'object' || Array.isArray(tls)) {
    throw new TypeError('tls options must be an object')
  }
  if (tls.cert == null) throw new Error('tls.cert is required')
  if (tls.key == null) throw new Error('tls.key is required')
  const cert = toPemBuffer(tls.cert, 'cert')
  const key = decryptKey(toPemBuffer(tls.key, 'key'), tls.passphrase)
  const ca = tls.ca !== undefined ? toPemBuffer(tls.ca, 'ca') : undefined
  return { cert, key, ca, requestCert: Boolean(tls.requestCert) }
}

module.exports = { prepareTls }
