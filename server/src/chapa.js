'use strict';

// Chapa custom webhook receiver for the v1 Chapa Ethiopia API.
// Basic Auth authenticates the delivery; the configured webhook secret additionally
// validates Chapa's documented signature headers. Payment fulfillment always re-verifies
// tx_ref with Chapa's API before creating a neutral Givana payment event.
const crypto = require('node:crypto');
const M = require('./money');

function safeEqualText(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function createChapaAdapter(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const username = env.CHAPA_WEBHOOK_USERNAME || '';
  const password = env.CHAPA_WEBHOOK_PASSWORD || '';
  const webhookSecret = env.CHAPA_WEBHOOK_SECRET || '';
  const apiSecret = env.CHAPA_SECRET_KEY || '';
  const apiBase = String(env.CHAPA_API_BASE_URL || 'https://api.chapa.co/v1').replace(/\/$/, '');
  const configured = !!(username && password && webhookSecret && apiSecret && typeof fetchImpl === 'function');

  function authenticate(headers, rawBody) {
    if (!configured) return false;
    const auth = headers && (headers.authorization || headers.Authorization);
    const expected = 'Basic ' + Buffer.from(username + ':' + password, 'utf8').toString('base64');
    if (!safeEqualText(auth, expected)) return false;

    // Chapa's custom webhook setup asks for both Basic Auth credentials and a Secret Hash.
    // Accept either documented signature header, but require at least one valid signature.
    const payloadSig = headers['x-chapa-signature'] || headers['X-Chapa-Signature'];
    const secretSig = headers['chapa-signature'] || headers['Chapa-Signature'];
    const expectedPayload = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    const expectedSecret = crypto.createHmac('sha256', webhookSecret).update(webhookSecret).digest('hex');
    const payloadOk = typeof payloadSig === 'string' && /^[a-f0-9]{64}$/i.test(payloadSig) && safeEqualText(payloadSig.toLowerCase(), expectedPayload);
    const secretOk = typeof secretSig === 'string' && /^[a-f0-9]{64}$/i.test(secretSig) && safeEqualText(secretSig.toLowerCase(), expectedSecret);
    return payloadOk || secretOk;
  }

  async function verifyAndMap(body) {
    if (!configured) throw Object.assign(new Error('Chapa adapter is not configured'), { code: 'CHAPA_NOT_CONFIGURED' });
    const txRef = typeof body.tx_ref === 'string' ? body.tx_ref.trim() : '';
    if (!txRef || txRef.length > 128) throw Object.assign(new Error('Missing Chapa tx_ref'), { code: 'BAD_EVENT' });

    // Non-success notifications are acknowledged without granting value. Successful
    // notifications must be independently verified using Chapa's transaction API.
    const event = String(body.event || '').toLowerCase();
    const status = String(body.status || '').toLowerCase();
    if (event !== 'charge.success' || status !== 'success') {
      return { provider: 'CHAPA', providerRef: String(body.reference || txRef), status: 'FAILED', kind: 'POINT_PURCHASE', intentRef: txRef, amountMinor: 0, currency: String(body.currency || '').toUpperCase() };
    }

    const response = await fetchImpl(apiBase + '/transaction/verify/' + encodeURIComponent(txRef), {
      method: 'GET', headers: { authorization: 'Bearer ' + apiSecret, accept: 'application/json' },
      signal: AbortSignal.timeout(15000)
    });
    if (!response || !response.ok) throw Object.assign(new Error('Chapa payment verification unavailable'), { code: 'CHAPA_VERIFY_UNAVAILABLE' });
    const result = await response.json();
    const data = result && result.data;
    if (!data || String(data.status || '').toLowerCase() !== 'success') {
      return { provider: 'CHAPA', providerRef: String(body.reference || txRef), status: 'FAILED', kind: 'POINT_PURCHASE', intentRef: txRef, amountMinor: 0, currency: String(body.currency || '').toUpperCase() };
    }

    const verifiedTxRef = String(data.tx_ref || data.txRef || '');
    const currency = String(data.currency || '').toUpperCase();
    const amount = data.amount;
    if (verifiedTxRef !== txRef || currency !== 'ETB' || amount == null) {
      throw Object.assign(new Error('Chapa verification details do not match the webhook'), { code: 'CHAPA_VERIFY_MISMATCH' });
    }
    return {
      provider: 'CHAPA', providerRef: String(data.reference || body.reference || txRef),
      status: 'SUCCEEDED', kind: 'POINT_PURCHASE', intentRef: txRef,
      amountMinor: M.toMinor(String(amount)), currency, sandbox: String(data.mode || body.mode || '').toLowerCase() === 'test'
    };
  }

  return { configured, authenticate, verifyAndMap };
}

module.exports = { createChapaAdapter };
