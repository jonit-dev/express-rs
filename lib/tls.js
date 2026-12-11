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

// The native listener honors only these options. Any other one (ciphers, pfx, SNICallback, ...) throws instead of
// being dropped: an app that asks for a restriction must not get a weaker server (fail closed).
const SUPPORTED = ['cert', 'key', 'passphrase', 'ca', 'requestCert', 'rejectUnauthorized', 'minVersion', 'maxVersion']

function unsupported(message) {
  return Object.assign(new TypeError(message), { code: 'ERR_RX_UNSUPPORTED_TLS_OPTION' })
}

// rustls speaks TLS 1.2 and 1.3 only: an older minVersion is raised to TLSv1.2 (Node 24 refuses TLS 1.0/1.1 at its default security level).
function tlsVersion(name, value) {
  if (value === undefined) return undefined
  if (value === 'TLSv1.2' || value === 'TLSv1.3') return value
  if (name === 'minVersion' && (value === 'TLSv1' || value === 'TLSv1.1')) return 'TLSv1.2'
  throw unsupported(`tls.${name} ${JSON.stringify(value)} is not supported (use 'TLSv1.2' or 'TLSv1.3')`)
}

function checkOptions(tls) {
  const bad = Object.keys(tls).filter((k) => tls[k] !== undefined && !SUPPORTED.includes(k))
  if (bad.length) {
    throw unsupported(`tls.${bad.join(', tls.')} not supported by express-rs (supported: ${SUPPORTED.join(', ')})`)
  }
  // Node keeps a client certificate optional with rejectUnauthorized:false and reports socket.authorized; rustls cannot.
  if (tls.requestCert && tls.rejectUnauthorized === false) {
    throw unsupported(
      'tls.rejectUnauthorized:false with tls.requestCert is not supported (the client certificate stays mandatory)',
    )
  }
  const min = tlsVersion('minVersion', tls.minVersion)
  const max = tlsVersion('maxVersion', tls.maxVersion)
  if (min === 'TLSv1.3' && max === 'TLSv1.2') throw unsupported('tls.minVersion is above tls.maxVersion')
  return { minVersion: min, maxVersion: max }
}

function prepareTls(tls) {
  if (!tls || typeof tls !== 'object' || Array.isArray(tls)) {
    throw new TypeError('tls options must be an object')
  }
  const versions = checkOptions(tls)
  if (tls.cert == null) throw new Error('tls.cert is required')
  if (tls.key == null) throw new Error('tls.key is required')
  const cert = toPemBuffer(tls.cert, 'cert')
  const key = decryptKey(toPemBuffer(tls.key, 'key'), tls.passphrase)
  const ca = tls.ca !== undefined ? toPemBuffer(tls.ca, 'ca') : undefined
  return { cert, key, ca, requestCert: Boolean(tls.requestCert), ...versions }
}

module.exports = { prepareTls }
