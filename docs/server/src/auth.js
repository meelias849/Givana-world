'use strict';
const crypto = require('node:crypto');
const b64 = b => Buffer.from(b).toString('base64url');
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('base64url');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Signed, expiring tokens: base64url(json).signature. Issued by your auth service; verified here.
function signToken({ role, sub, ttlSec = 3600 }, secret, now = Date.now()) {
  const body = b64(JSON.stringify({ role, sub, exp: Math.floor(now / 1000) + ttlSec }));
  return body + '.' + hmac(secret, body);
}
function verifyToken(token, secret, now = Date.now()) {
  if (!token || !secret) return null;
  const [body, sig] = String(token).split('.');
  if (!body || !sig || !safeEq(sig, hmac(secret, body))) return null;
  try { const d = JSON.parse(Buffer.from(body, 'base64url').toString()); return d.exp * 1000 > now ? { role: d.role, id: d.sub } : null; } catch { return null; }
}
// Webhook signature over the RAW body. Each real provider (Chapa, Telebirr, Stripe, PayPal) has its own scheme;
// add one adapter per provider here once merchant credentials exist. SANDBOX uses plain HMAC-SHA256 (hex).
function verifyWebhook(provider, rawBody, signature, env = process.env) {
  const secret = env['GIVANA_WEBHOOK_SECRET_' + provider.toUpperCase()];
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEq(expected, signature);
}
module.exports = { signToken, verifyToken, verifyWebhook };
