'use strict';
// Two-step sign-in helpers. No database access here: accounts.js uses these.
//   * TOTP exactly as RFC 6238 / RFC 4226 (HMAC-SHA1, 6 digits, 30-second steps), so any authenticator app works.
//   * The shared secret is stored ENCRYPTED (AES-256-GCM, bound to the user id); the key comes from the server's own secrets, never from the database.
//   * Recovery codes are random, shown once, and stored only as SHA-256 hashes.
//   * The "password was right, now give the code" challenge is a short-lived signed token, so no half-signed-in session exists.
const crypto = require('node:crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } val &= (1 << bits) - 1; }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch); if (i < 0) throw new Error('bad base32');
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; val &= (1 << bits) - 1; }
  }
  return Buffer.from(out);
}

function hotp(key, counter, digits = 6) {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(c).digest(), o = h[19] & 15;
  const bin = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}
const stepOf = (ms, period = 30) => Math.floor(ms / 1000 / period);
// Returns the matching step number, or null. A step at or below minStep is refused (a code can be used once, even inside its validity window).
function verifyTotp(key, code, nowMs, { window = 1, minStep = 0 } = {}) {
  const c = String(code == null ? '' : code).replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const now = stepOf(nowMs); let hit = null;
  for (let d = -window; d <= window; d++) {                  // every step is checked (no early exit)
    const st = now + d; if (st < 0) continue;
    const ok = crypto.timingSafeEqual(Buffer.from(hotp(key, st)), Buffer.from(c));
    if (ok && st > minStep && (hit === null || st > hit)) hit = st;
  }
  return hit;
}
const newSecret = () => base32Encode(crypto.randomBytes(20));
const otpauthUri = (issuer, account, secretB32) =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

// ---------- keys, encryption of the stored secret, signed challenge ----------
const derive = (material, purpose) => crypto.createHash('sha256').update('givana-mfa-v1|' + purpose + '|' + material).digest();
function encrypt(plain, material, aad) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', derive(material, 'enc'), iv);
  c.setAAD(Buffer.from(String(aad)));
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}
function decrypt(enc, material, aad) {
  const [v, iv, tag, ct] = String(enc).split('.'); if (v !== 'v1' || !iv || !tag || !ct) throw new Error('bad secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', derive(material, 'enc'), Buffer.from(iv, 'base64url'));
  d.setAAD(Buffer.from(String(aad))); d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
}
const sign = (material, body) => crypto.createHmac('sha256', derive(material, 'challenge')).update(body).digest('base64url');
function signChallenge(userId, expMs, material) {
  const body = Buffer.from(JSON.stringify({ u: userId, e: expMs, n: crypto.randomBytes(8).toString('base64url') })).toString('base64url');
  return body + '.' + sign(material, body);
}
function verifyChallenge(token, nowMs, material) {
  const [body, sig] = String(token || '').split('.'); if (!body || !sig) return null;
  const want = Buffer.from(sign(material, body)), got = Buffer.from(sig); if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try { const d = JSON.parse(Buffer.from(body, 'base64url').toString()); return d.e > nowMs && Number.isInteger(d.u) ? { userId: d.u } : null; } catch { return null; }
}

// ---------- recovery codes ----------
const RC = 'abcdefghjkmnpqrstuvwxyz23456789';                 // no i, l, o, 0, 1: nothing to misread
const normalizeRecovery = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const hashRecovery = s => crypto.createHash('sha256').update('givana-recovery|' + normalizeRecovery(s)).digest('hex');
function newRecoveryCodes(n = 8, randomInt = x => crypto.randomInt(0, x)) {
  const codes = [];
  while (codes.length < n) { let c = ''; for (let i = 0; i < 10; i++) c += RC[randomInt(RC.length)]; const f = c.slice(0, 5) + '-' + c.slice(5); if (!codes.includes(f)) codes.push(f); }
  return codes;
}

module.exports = { base32Encode, base32Decode, hotp, stepOf, verifyTotp, newSecret, otpauthUri, encrypt, decrypt, signChallenge, verifyChallenge, newRecoveryCodes, hashRecovery, normalizeRecovery };
