'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet'), { attachPurchases } = require('../src/purchases'), { attachGiving } = require('../src/giving'), { buildServer } = require('../src/app');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' }, MEM = { role: 'MEMBER', id: 'x' };
const PW = 'correct horse 7', code = c => e => e.code === c;
async function make({ enable = true } = {}) {
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t });
  const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e); attachGiving(e, { hashKey: 'k' });
  const pu = await attachPurchases(e, w); if (enable) await pu.configure({ enabled: true }, SUP);
  const signup = async email => { const x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); return (await e.get('SELECT member FROM users WHERE email=?', email)).member; };
  let n = 0;
  const paid = (intent, o = {}) => pu.ingest({ provider: 'SANDBOX', providerRef: 'pr' + ++n, status: 'SUCCEEDED', currency: 'ETB', amountMinor: intent.grossMinor, intentRef: intent.ref, ...o });
  return { e, b, a, w, pu, signup, paid, adv: ms => { t += ms; } };
}

test('P1. ETB 100 buys 90 purchased points: 10 ETB to Standard, 90 ETB held as a separate liability, books balance', async () => {
  const { e, w, pu, signup, paid } = await make(); const m = await signup('a@example.com');
  const i = await pu.createIntent({ member: m, amount: '100', idemKey: 'key-0000001' }); assert.equal(i.points, 90); assert.equal(i.status, 'PENDING');
  assert.equal(await w.balance(m, 'PURCHASED'), 0);                                   // nothing credited before a verified payment
  const r = await paid(i); assert.equal(r.credited, true); assert.equal(r.points, 90);
  assert.equal(await w.balance(m, 'PURCHASED'), 90);
  assert.equal(await e.balance('STANDARD'), 1000); assert.equal(await e.balance('OBLIG_PURCHASED'), 9000); assert.equal(await e.balance('EXTERNAL'), -10000);
  const rc = await e.reconcile(ADM); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(c => !c.ok)));
  assert.ok(rc.checks.some(c => /Purchased points/.test(c.name)));
});
test('P2. the browser cannot create points: no payment, failed payment, wrong currency, wrong amount, unknown or repeated intent all credit nothing', async () => {
  const { e, w, pu, signup, paid } = await make(); const m = await signup('a@example.com'), i = await pu.createIntent({ member: m, amount: '200', idemKey: 'key-0000001' });
  assert.equal((await paid(i, { status: 'FAILED' })).reason, 'NOT_SUCCEEDED');
  assert.equal((await paid(i, { currency: 'USD' })).reason, 'CURRENCY_NOT_SUPPORTED');
  assert.equal((await paid(i, { amountMinor: 100 })).reason, 'AMOUNT_MISMATCH');
  assert.equal((await paid(i, { intentRef: 'PP-NOPE' })).reason, 'UNKNOWN_INTENT');
  assert.equal((await paid(i, { intentRef: undefined })).reason, 'UNKNOWN_INTENT');
  assert.equal(await w.balance(m, 'PURCHASED'), 0); assert.equal(await e.balance('STANDARD'), 0);
  assert.equal((await paid(i)).credited, true);
  assert.equal((await paid(i)).reason, 'INTENT_ALREADY_PAID');                          // a second, different payment for the same intent
  assert.equal(await w.balance(m, 'PURCHASED'), 180);
  assert.ok((await e.get("SELECT COUNT(*) c FROM payment_events_rejected WHERE reason LIKE 'POINT_PURCHASE:%'")).c >= 6);   // rejected events stay visible to admins
});
test('P3. the same provider reference is never credited twice, even when replayed', async () => {
  const { e, w, pu, signup } = await make(); const m = await signup('a@example.com'), i = await pu.createIntent({ member: m, amount: '100', idemKey: 'key-0000001' });
  const ev = { provider: 'SANDBOX', providerRef: 'same', status: 'SUCCEEDED', currency: 'ETB', amountMinor: 10000, intentRef: i.ref };
  assert.equal((await pu.ingest(ev)).credited, true); const again = await pu.ingest(ev); assert.equal(again.credited, false); assert.equal(again.duplicate, true);
  assert.equal(await w.balance(m, 'PURCHASED'), 90); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('P4. concurrent duplicate webhooks credit exactly once', async () => {
  const { e, w, pu, signup } = await make(); const m = await signup('a@example.com'), i = await pu.createIntent({ member: m, amount: '100', idemKey: 'key-0000001' });
  const ev = { provider: 'SANDBOX', providerRef: 'race', status: 'SUCCEEDED', currency: 'ETB', amountMinor: 10000, intentRef: i.ref };
  const rs = await Promise.all([pu.ingest(ev), pu.ingest(ev), pu.ingest(ev)]); assert.equal(rs.filter(r => r.credited).length, 1);
  assert.equal(await w.balance(m, 'PURCHASED'), 90); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('P5. whole points only: odd amounts round down and the remainder stays in Standard; too-small amounts are refused', async () => {
  const { e, w, pu, signup, paid } = await make(); const m = await signup('a@example.com');
  const i = await pu.createIntent({ member: m, amount: '150.50', idemKey: 'key-0000001' });   // net 135.45 -> 135 points, 15.50 stays in Standard
  assert.equal(i.points, 135); await paid(i); assert.equal(await w.balance(m, 'PURCHASED'), 135);
  assert.equal(await e.balance('STANDARD'), 1550); assert.equal(await e.balance('OBLIG_PURCHASED'), 13500); assert.equal((await e.reconcile(ADM)).ok, true);
  await assert.rejects(pu.createIntent({ member: m, amount: '100', idemKey: 'k2-00000002' }).then(() => pu.createIntent({ member: m, amount: '1', idemKey: 'k3-00000003' })), code('BAD_AMOUNT'));
  await assert.rejects(pu.createIntent({ member: m, amount: '-5', idemKey: 'k4-00000004' }), code('BAD_AMOUNT'));
  await assert.rejects(pu.createIntent({ member: m, amount: '10.999', idemKey: 'k5-00000005' }), code('BAD_AMOUNT'));
});
test('P6. off by default; only a Super Admin can switch it on or change the fee; changes are audited; a quote never creates anything', async () => {
  const { e, pu, signup } = await make({ enable: false }); const m = await signup('a@example.com');
  await assert.rejects(pu.createIntent({ member: m, amount: '100', idemKey: 'key-0000001' }), code('FEATURE_DISABLED'));
  assert.equal((await pu.quote('100')).points, 90); assert.equal((await pu.quote('100')).enabled, false); assert.equal((await e.get('SELECT COUNT(*) c FROM point_purchases')).c, 0);
  await assert.rejects(pu.configure({ enabled: true }, ADM), code('FORBIDDEN')); await assert.rejects(pu.configure({ enabled: true }, MEM), code('FORBIDDEN'));
  await assert.rejects(pu.configure({ feeBps: 10000 }, SUP), code('BAD_CONFIG')); await assert.rejects(pu.configure({ enabled: 'yes' }, SUP), code('BAD_CONFIG'));
  await pu.configure({ enabled: true, feeBps: 2000 }, SUP); assert.equal((await pu.createIntent({ member: m, amount: '100', idemKey: 'key-0000001' })).points, 80);
  assert.ok((await e.get("SELECT COUNT(*) c FROM audit WHERE action='PURCHASE_CONFIG_CHANGED'")).c === 1);
});
test('P7. intents are idempotent per member and key; the fee is frozen at intent time; money already received is still booked after the feature is switched off', async () => {
  const { e, w, pu, signup, paid } = await make(); const m = await signup('a@example.com'), m2 = await signup('b@example.com');
  const i = await pu.createIntent({ member: m, amount: '100', idemKey: 'same-key-001' }), again = await pu.createIntent({ member: m, amount: '100', idemKey: 'same-key-001' });
  assert.equal(again.ref, i.ref); assert.equal((await e.get('SELECT COUNT(*) c FROM point_purchases')).c, 1);
  await assert.rejects(pu.createIntent({ member: m, amount: '300', idemKey: 'same-key-001' }), code('IDEMPOTENCY_CONFLICT'));
  assert.notEqual((await pu.createIntent({ member: m2, amount: '100', idemKey: 'same-key-001' })).ref, i.ref);   // another member may reuse the text
  await pu.configure({ feeBps: 5000, enabled: false }, SUP); await paid(i);
  assert.equal(await w.balance(m, 'PURCHASED'), 90); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('P8. only active members can buy; the ledger and purchase rows cannot be edited or deleted; PURCHASED is the only transferable category', async () => {
  const { e, pu, w, signup, paid } = await make(); const m = await signup('a@example.com'); await e.run("UPDATE members SET status='SUSPENDED' WHERE member=?", m);
  await assert.rejects(pu.createIntent({ member: m, amount: '100', idemKey: 'key-0000001' }), code('ACCOUNT_NOT_ACTIVE'));
  await e.run("UPDATE members SET status='ACTIVE' WHERE member=?", m); const i = await pu.createIntent({ member: m, amount: '100', idemKey: 'key-0000001' }); await paid(i);
  await assert.rejects(e.run('DELETE FROM point_purchases'), /never deleted/); await assert.rejects(e.run("UPDATE wallet_ledger SET amount=999"), /append-only/);
  await assert.rejects(e.run('UPDATE point_purchases SET points=999, liability_minor=99900 WHERE id=1'), /CHECK/i);   // liability must equal points x 100 and add up to the amount
  const cats = await e.all('SELECT code FROM point_categories WHERE transferable=1'); assert.deepEqual(cats.map(c => c.code), ['PURCHASED']);
});
test('P9. admin report matches the books', async () => {
  const { pu, signup, paid } = await make(); const m = await signup('a@example.com');
  await paid(await pu.createIntent({ member: m, amount: '100', idemKey: 'key-0000001' })); await paid(await pu.createIntent({ member: m, amount: '250', idemKey: 'key-0000002' })); await pu.createIntent({ member: m, amount: '500', idemKey: 'key-0000003' });
  const r = await pu.adminReport(ADM); assert.equal(r.verified, 2); assert.equal(r.pendingIntents, 1); assert.equal(r.grossMinor, 35000); assert.equal(r.pointsSold, 315);
  assert.equal(r.standardIncomeMinor, 3500); assert.equal(r.liabilityMinor, 31500); assert.equal(r.outstandingPoints, 315);
  await assert.rejects(pu.adminReport(MEM), code('FORBIDDEN'));
});
test('P10. HTTP: member buys through an intent and a signed webhook; members cannot hit admin routes; webhook without signature is refused', async () => {
  const { e, b, a, w, pu, signup } = await make(); await a.createStaff({ email: 'adm@example.com', password: PW, role: 'ADMIN' }, SUP);
  process.env.GIVANA_WEBHOOK_SECRET_SANDBOX = process.env.GIVANA_WEBHOOK_SECRET_SANDBOX || 'whsec';
  const adapters = { sandbox: body => ({ provider: 'SANDBOX', providerRef: body.ref, status: body.status, kind: body.kind, intentRef: body.intentRef, amountMinor: Number(body.amountMinor), currency: body.currency, sandbox: true }) };
  const srv = buildServer({ engine: e, benefits: b, accounts: a, purchases: pu, wallet: w, secret: 'sec', adapters }); await new Promise(res => srv.listen(0, '127.0.0.1', res)); const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (m, p, body, tok) => { const x = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: x.status, j: await x.json() }; };
  try {
    const reg = await call('POST', '/auth/register', { email: 'm@example.com', password: PW }); await call('POST', '/auth/verify-email', { token: reg.j.devToken }); const tok = (await call('POST', '/auth/login', { email: 'm@example.com', password: PW })).j.token;
    const tAdm = (await call('POST', '/auth/login', { email: 'adm@example.com', password: PW })).j.token;
    assert.equal((await call('GET', '/points/purchase-quote?amount=100', null, tok)).j.points, 90);
    assert.equal((await call('POST', '/me/points/purchase-intents', { amount: '100', idemKey: 'key-0000001' })).status, 401);
    const i = await call('POST', '/me/points/purchase-intents', { amount: '100', idemKey: 'key-0000001' }, tok); assert.equal(i.status, 200); assert.equal(i.j.points, 90);
    assert.equal((await call('POST', '/me/points/purchase-intents', { amount: '300', idemKey: 'key-0000001' }, tok)).status, 409);
    assert.equal((await call('POST', '/me/points/purchase-intents', { amount: '0', idemKey: 'key-0000009' }, tok)).status, 422);
    assert.equal((await call('GET', '/admin/purchases/report', null, tok)).status, 403); assert.equal((await call('POST', '/admin/purchases/settings', { enabled: false }, tAdm)).status, 403);
    assert.equal((await call('POST', '/webhooks/sandbox', { ref: 'w1', status: 'SUCCEEDED', kind: 'POINT_PURCHASE', intentRef: i.j.ref, amountMinor: 10000, currency: 'ETB' })).status, 401);   // unsigned
    assert.equal((await call('GET', '/me/wallet', null, tok)).j.balances.length, 0);
    const out = await call('POST', '/sandbox/payment', { ref: 'w2', kind: 'POINT_PURCHASE', intentRef: i.j.ref, amountMinor: 10000, currency: 'ETB' }, tAdm); assert.equal(out.j.credited, true);
    assert.deepEqual((await call('GET', '/me/wallet', null, tok)).j.balances, [{ category: 'PURCHASED', points: 90 }]);
    assert.equal((await call('GET', '/me/points/purchases', null, tok)).j[0].status, 'VERIFIED');
    assert.equal((await call('GET', '/admin/purchases/report', null, tAdm)).j.pointsSold, 90);
  } finally { srv.close(); }
});
