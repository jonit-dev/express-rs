// Pure-JS X.509 v3 test certificate/key fixture generator using node:crypto (no external openssl binary).
import crypto from 'node:crypto'

const derLen = (n) => (n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff])
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), Buffer.from(derLen(body.length)), body])
}
const seq = (...parts) => tlv(0x30, ...parts)
const set = (...parts) => tlv(0x31, ...parts)
const oid = (nums) => {
  const out = [nums[0] * 40 + nums[1]]
  for (const n of nums.slice(2)) {
    const bytes = []
    let v = n
    do {
      bytes.unshift((v & 0x7f) | (bytes.length ? 0x80 : 0))
      v >>>= 7
    } while (v > 0)
    out.push(...bytes)
  }
  return tlv(0x06, Buffer.from(out))
}
const int = (buf) => tlv(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf)
const bits = (buf, unused = 0) => tlv(0x03, Buffer.from([unused]), buf)
const cn = (name) => seq(set(seq(oid([2, 5, 4, 3]), tlv(0x0c, Buffer.from(name)))))
const utc = (d) => tlv(0x17, Buffer.from(`${d.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`))
const ext = (nums, critical, val) =>
  seq(oid(nums), ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), tlv(0x04, val))

const ECDSA_SHA256 = seq(oid([1, 2, 840, 10045, 4, 3, 2]))
const SAN = [
  tlv(0x82, Buffer.from('localhost')),
  tlv(0x87, Buffer.from([127, 0, 0, 1])),
  tlv(0x87, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])),
]

function buildExtensions({ isCa, eku, san }) {
  const list = [
    ext([2, 5, 29, 19], true, isCa ? seq(Buffer.from([0x01, 0x01, 0xff])) : seq()),
    ext([2, 5, 29, 15], true, isCa ? bits(Buffer.from([0x06]), 1) : bits(Buffer.from([0xa0]), 5)),
  ]
  if (eku) list.push(ext([2, 5, 29, 37], false, seq(oid(eku))))
  if (san) list.push(ext([2, 5, 29, 17], false, seq(...san)))
  return tlv(0xa3, seq(...list))
}

function signCert({ subject, issuer, subjectPub, issuerKey, isCa, eku, san }) {
  const now = Date.now()
  const serial = crypto.randomBytes(16)
  serial[0] &= 0x7f
  serial[0] ||= 1
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))),
    int(serial),
    ECDSA_SHA256,
    cn(issuer),
    seq(utc(new Date(now - 86_400_000)), utc(new Date(now + 30 * 86_400_000))),
    cn(subject),
    subjectPub.export({ type: 'spki', format: 'der' }),
    buildExtensions({ isCa, eku, san }),
  )
  const sig = crypto.sign('sha256', tbs, issuerKey)
  const b64 = seq(tbs, ECDSA_SHA256, bits(sig))
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trimEnd()
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`
}

const ecPair = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })

function serverCert(subjectPub, issuer, issuerKey) {
  return signCert({
    subject: 'localhost',
    issuer,
    subjectPub,
    issuerKey,
    isCa: false,
    eku: [1, 3, 6, 1, 5, 5, 7, 3, 1],
    san: SAN,
  })
}

function clientCert(subject, issuer, subjectPub, issuerKey) {
  return signCert({ subject, issuer, subjectPub, issuerKey, isCa: false, eku: [1, 3, 6, 1, 5, 5, 7, 3, 2] })
}

export function createTestCerts() {
  const caPair = ecPair()
  const ca = signCert({
    subject: 'ExpressRs Test CA',
    issuer: 'ExpressRs Test CA',
    subjectPub: caPair.publicKey,
    issuerKey: caPair.privateKey,
    isCa: true,
  })
  const interPair = ecPair()
  const interCert = signCert({
    subject: 'ExpressRs Test Intermediate',
    issuer: 'ExpressRs Test CA',
    subjectPub: interPair.publicKey,
    issuerKey: caPair.privateKey,
    isCa: true,
  })
  const serverEc = ecPair()
  const cert = serverCert(serverEc.publicKey, 'ExpressRs Test CA', caPair.privateKey)
  const chainLeaf = serverCert(serverEc.publicKey, 'ExpressRs Test Intermediate', interPair.privateKey)
  const rsaPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const rsaCert = serverCert(rsaPair.publicKey, 'ExpressRs Test CA', caPair.privateKey)
  const clientPair = ecPair()
  const roguePair = ecPair()
  const passphrase = 'test-passphrase'
  return {
    ca,
    interCert,
    cert,
    chainPem: `${chainLeaf}${interCert}`,
    chainArray: [chainLeaf, interCert],
    ecPkcs8Key: serverEc.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    ecSec1Key: serverEc.privateKey.export({ type: 'sec1', format: 'pem' }),
    ecEncryptedKey: serverEc.privateKey.export({
      type: 'pkcs8',
      format: 'pem',
      cipher: 'aes-256-cbc',
      passphrase,
    }),
    passphrase,
    rsaCert,
    rsaPkcs1Key: rsaPair.privateKey.export({ type: 'pkcs1', format: 'pem' }),
    rsaPkcs8Key: rsaPair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    rsaEncryptedPkcs1Key: rsaPair.privateKey.export({
      type: 'pkcs1',
      format: 'pem',
      cipher: 'aes-256-cbc',
      passphrase,
    }),
    clientCert: clientCert('client', 'ExpressRs Test CA', clientPair.publicKey, caPair.privateKey),
    clientKey: clientPair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    rogueCert: clientCert('rogue', 'rogue', roguePair.publicKey, roguePair.privateKey),
    rogueKey: roguePair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
}
