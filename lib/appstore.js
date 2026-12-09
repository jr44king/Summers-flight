// Checks an App Store subscription sent by the iPhone app (StoreKit 2 signed transaction, "JWS").
// The transaction is signed by Apple: we check the certificate chain ends at Apple's root
// (Apple Root CA - G3, pinned by fingerprint), that the signature is valid, and what it says.
'use strict';
const crypto = require('crypto');

const APPLE_ROOT_CA_G3_FINGERPRINT = '63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79';
// Apple marks its App Store signing certificates with these OIDs (DER-encoded).
const OID_LEAF = Buffer.from('060a2a864886f76364060b01', 'hex'); // 1.2.840.113635.100.6.11.1
const OID_INTERMEDIATE = Buffer.from('060a2a864886f76364060201', 'hex'); // 1.2.840.113635.100.6.2.1

const fromB64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// Returns the decoded transaction if it's genuine, otherwise throws.
function verifySignedTransaction(jws, { rootFingerprint = APPLE_ROOT_CA_G3_FINGERPRINT, now = Date.now(), checkOids = true } = {}) {
  const parts = String(jws || '').split('.');
  if (parts.length !== 3) throw new Error('Not a signed transaction');
  const header = JSON.parse(fromB64url(parts[0]).toString('utf8'));
  if (header.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length !== 3) throw new Error('Unexpected signature format');
  const certs = header.x5c.map((c) => new crypto.X509Certificate(Buffer.from(c, 'base64')));
  for (const c of certs) {
    if (!(new Date(c.validFrom).getTime() <= now && now <= new Date(c.validTo).getTime())) throw new Error('Certificate expired');
  }
  for (let i = 0; i < certs.length - 1; i++) {
    if (!certs[i].checkIssued(certs[i + 1]) || !certs[i].verify(certs[i + 1].publicKey)) throw new Error('Broken certificate chain');
  }
  const root = certs[2];
  if (!root.verify(root.publicKey) || root.fingerprint256 !== rootFingerprint) throw new Error('Not signed by Apple');
  if (checkOids && (!certs[0].raw.includes(OID_LEAF) || !certs[1].raw.includes(OID_INTERMEDIATE))) throw new Error('Not an App Store certificate');
  const ok = crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key: certs[0].publicKey, dsaEncoding: 'ieee-p1363' }, fromB64url(parts[2]));
  if (!ok) throw new Error('Bad signature');
  return JSON.parse(fromB64url(parts[1]).toString('utf8'));
}

// Is this transaction an active Pro subscription for our app? → { pro, until, sandbox, productId, reason }
function proFromTransaction(jws, { bundleId, productIds, allowSandbox, now = Date.now(), verify = verifySignedTransaction } = {}) {
  let t;
  try {
    t = verify(jws, { now });
  } catch (e) {
    return { pro: false, reason: e.message };
  }
  const sandbox = t.environment === 'Sandbox' || t.environment === 'Xcode';
  if (bundleId && t.bundleId !== bundleId) return { pro: false, reason: 'Different app' };
  if (!productIds.includes(t.productId)) return { pro: false, reason: 'Not a Pro product' };
  if (sandbox && !allowSandbox) return { pro: false, reason: 'Test purchase' };
  if (t.revocationDate) return { pro: false, reason: 'Refunded' };
  const until = Number(t.expiresDate) || 0;
  if (until && until < now) return { pro: false, reason: 'Expired', until };
  return { pro: true, until: until || now + 31 * 86400000, sandbox, productId: t.productId };
}

module.exports = { verifySignedTransaction, proFromTransaction, APPLE_ROOT_CA_G3_FINGERPRINT };
