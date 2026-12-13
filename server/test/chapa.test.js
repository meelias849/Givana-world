'use strict';
// The Chapa webhook receiver (src/chapa.js + the /webhooks/chapa route): who may call it, what Chapa itself must confirm, and that a payment credits once.
const test = require('node:test'), assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { assemble } = require('../src/assemble'), { createChapaAdapter } = require('../src/chapa');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, PW = 'correct horse 7';
const ENVV = { CHAPA_WEBHOOK_USERNAME: 'hook-user', CHAPA_WEBHOOK_PASSWORD: 'hook-pass-123', CHAPA_WEBHOOK_SECRET: 'whsec-test-0123456789', CHAPA_SECRET_KEY: 'CHASECK_TEST-abc', CHAPA_API_BASE_URL: 'https://chapa.test/v1' };
const basic = (u = ENVV.CHAPA_WEBHOOK_USERNAME, p = ENVV.CHAPA_WEBHOOK_PASSWORD) => 'Basic ' + Buffer.from(u + ':' + p).toString('base64');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest('hex');

// Chapa's verify API is replaced; every other request (the test's own calls to the local server) goes through the real fetch.
// The adapter keeps the fetch it finds when the application is assembled, so the stub must be installed BEFORE assemble().
const state = { reply: null, calls: [] }; const realFetch = globalThis.fetch;
function stubChapa() { state.calls = []; state.reply = null; globalThis.fetch = async (url, init) => { if (String(url).startsWith('https://chapa.test/')) { state.calls.push({ url: String(url), headers: init && init.headers }); return state.reply(String(url)); } return realFetch(url, init); }; }
const unstub = () => { globalThis.fetch = realFetch; };
const ok = data => ({ ok: true, json: async () => ({ status: 'success', data }) });

async function setup() {
  stubChapa();
  const app = await assemble({ dbPath: ':memory:', secret: 'test-secret-test-secret', env: 'sandbox', scryptN: 1024, paymentEnv: ENVV }); await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port, reg = await app.accounts.register({ email: 'abebe@example.com', password: PW }); await app.accounts.verifyEmail(reg.devToken);
  const member = (await app.engine.get('SELECT member FROM users WHERE email=?', 'abebe@example.com')).member; await app.purchases.configure({ enabled: true }, SUP);
  const intent = async (amount, key) => app.purchases.createIntent({ member, amount, idemKey: key });
  const hook = async (body, headers = {}) => { const raw = JSON.stringify(body); return fetch(base + '/webhooks/chapa', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', authorization: basic(), 'x-chapa-signature': hmac(ENVV.CHAPA_WEBHOOK_SECRET, raw), ...headers } }); };
  return { app, member, intent, hook, close: () => { app.server.close(); unstub(); } };
}

test('CH1. the adapter is only switched on when every secret is set, and checks Basic Auth plus a valid signature', () => {
  for (const drop of Object.keys(ENVV).filter(k => k !== 'CHAPA_API_BASE_URL')) { const e = { ...ENVV }; delete e[drop]; assert.equal(createChapaAdapter({ env: e, fetchImpl: async () => {} }).configured, false, drop); }
  const a = createChapaAdapter({ env: ENVV, fetchImpl: async () => {} }); assert.equal(a.configured, true); const raw = '{"a":1}', sigs = { 'x-chapa-signature': hmac(ENVV.CHAPA_WEBHOOK_SECRET, raw) };
  assert.equal(a.authenticate({ authorization: basic(), ...sigs }, raw), true);
  assert.equal(a.authenticate({ authorization: basic(), 'chapa-signature': hmac(ENVV.CHAPA_WEBHOOK_SECRET, ENVV.CHAPA_WEBHOOK_SECRET) }, raw), true, 'the documented secret-hash header');
  for (const bad of [{ ...sigs }, { authorization: basic('hook-user', 'wrong'), ...sigs }, { authorization: basic('other', ENVV.CHAPA_WEBHOOK_PASSWORD), ...sigs }, { authorization: basic() }, { authorization: basic(), 'x-chapa-signature': hmac('another-secret', raw) }, { authorization: basic(), 'x-chapa-signature': 'zz' }, { authorization: basic(), 'x-chapa-signature': hmac(ENVV.CHAPA_WEBHOOK_SECRET, '{"a":2}') }, {}]) assert.equal(a.authenticate(bad, raw), false);
  assert.equal(createChapaAdapter({ env: {}, fetchImpl: async () => {} }).authenticate({ authorization: basic(), ...sigs }, raw), false, 'unconfigured never authenticates');
});

test('CH2. a successful payment credits 90 points once and 10 ETB to Edir & Badge; the same notification again changes nothing', async () => {
  const s = await setup();
  try {
    const i = await s.intent('100', 'idem-ch2-00001'); state.reply = () => ok({ status: 'success', tx_ref: i.ref, currency: 'ETB', amount: '100.00', reference: 'CHAPA-REF-1' });
    const body = { event: 'charge.success', status: 'success', tx_ref: i.ref, reference: 'CHAPA-REF-1', currency: 'ETB' };
    const r1 = await s.hook(body); assert.equal(r1.status, 200); assert.equal((await r1.json()).credited, true);
    assert.equal(await s.app.wallet.balance(s.member, 'PURCHASED'), 90); assert.equal(await s.app.engine.balance('PURCHASE_COMMISSION_EDIR'), 1000); assert.equal(await s.app.engine.balance('PURCHASE_COMMISSION_REWARD'), 0);
    assert.ok(state.calls[0].url.endsWith('/transaction/verify/' + encodeURIComponent(i.ref))); assert.equal(state.calls[0].headers.authorization, 'Bearer ' + ENVV.CHAPA_SECRET_KEY, 'Chapa itself is asked to confirm the payment');
    const r2 = await s.hook(body); assert.equal(r2.status, 200); assert.equal(await s.app.wallet.balance(s.member, 'PURCHASED'), 90, 'no second credit'); assert.equal(await s.app.engine.balance('PURCHASE_COMMISSION_EDIR'), 1000);
    assert.equal((await s.app.engine.reconcile({ role: 'ADMIN', id: 'a' })).ok, true);
  } finally { s.close(); }
});

test('CH3. who may call: wrong or missing Basic Auth or signature is refused before anything else happens, and nothing is credited', async () => {
  const s = await setup(), i = await s.intent('100', 'idem-ch3-00001'); state.reply = () => ok({ status: 'success', tx_ref: i.ref, currency: 'ETB', amount: '100.00' });
  try {
    const body = { event: 'charge.success', status: 'success', tx_ref: i.ref };
    for (const h of [{ authorization: basic('hook-user', 'nope') }, { authorization: undefined }, { 'x-chapa-signature': 'a'.repeat(64) }, { 'x-chapa-signature': undefined }]) { const r = await s.hook(body, h); assert.equal(r.status, 401, JSON.stringify(h)); assert.equal((await r.json()).error, 'BAD_WEBHOOK_AUTH'); }
    assert.equal(state.calls.length, 0, 'Chapa is not even asked'); assert.equal(await s.app.wallet.balance(s.member, 'PURCHASED'), 0);
    assert.equal((await fetch('http://127.0.0.1:' + s.app.server.address().port + '/webhooks/unknown', { method: 'POST', body: '{}' })).status, 404);
  } finally { s.close(); }
});

test('CH4. value is granted only when Chapa itself confirms the same reference, ETB and amount; anything else grants nothing', async () => {
  const s = await setup();
  try {
    const i = await s.intent('100', 'idem-ch4-00001'); const body = { event: 'charge.success', status: 'success', tx_ref: i.ref, reference: 'R1' };
    state.reply = () => ok({ status: 'failed', tx_ref: i.ref, currency: 'ETB', amount: '100.00' }); let r = await s.hook(body); assert.equal(r.status, 200); assert.equal((await r.json()).credited, false);
    for (const data of [{ status: 'success', tx_ref: 'someone-else', currency: 'ETB', amount: '100.00' }, { status: 'success', tx_ref: i.ref, currency: 'USD', amount: '100.00' }, { status: 'success', tx_ref: i.ref, currency: 'ETB' }]) { state.reply = () => ok(data); r = await s.hook(body); assert.ok(r.status >= 400, JSON.stringify(data)); }
    state.reply = () => ok({ status: 'success', tx_ref: i.ref, currency: 'ETB', amount: '50.00', reference: 'R1' }); r = await s.hook(body); assert.ok(r.status >= 400 || (await r.json()).credited !== true, 'a different amount than the intent is not credited');
    state.reply = () => ({ ok: false, status: 503, json: async () => ({}) }); r = await s.hook(body); assert.ok(r.status >= 400, 'Chapa unreachable: an error, so Chapa retries the notification');
    const before = state.calls.length; state.reply = () => { throw new Error('must not be called'); };
    for (const nb of [{ event: 'charge.failed', status: 'failed', tx_ref: i.ref }, { event: 'charge.success', status: 'pending', tx_ref: i.ref }]) { r = await s.hook(nb); assert.equal(r.status, 200); assert.equal((await r.json()).credited, false); }
    assert.equal(state.calls.length, before, 'failed and pending notifications never reach Chapa and never grant value');
    r = await s.hook({ event: 'charge.success', status: 'success' }); assert.ok(r.status >= 400, 'no tx_ref'); r = await s.hook({ event: 'charge.success', status: 'success', tx_ref: 'x'.repeat(200) }); assert.ok(r.status >= 400, 'oversized tx_ref');
    assert.equal(await s.app.wallet.balance(s.member, 'PURCHASED'), 0, 'nothing was ever credited');
  } finally { s.close(); }
});
