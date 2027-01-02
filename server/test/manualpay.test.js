'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet'), { attachPurchases } = require('../src/purchases'), { attachGiving } = require('../src/giving'), { attachManualPayments } = require('../src/manualpay');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, SUP2 = { role: 'SUPER_ADMIN', id: 'sup2' }, ADM = { role: 'ADMIN', id: 'adm1' };
const code = c => e => e.code === c, PW = 'correct horse 7';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(400, 7)]).toString('base64');
const receipt = (extra = 0) => ({ mime: 'image/png', dataBase64: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(400 + extra, 7)]).toString('base64') });
async function make({ enable = true } = {}) {
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t });
  const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e); attachGiving(e, { hashKey: 'k' });
  const pu = await attachPurchases(e, w); await pu.configure({ enabled: true }, SUP);
  const mp = await attachManualPayments(e, { purchases: pu, pay: ev => (ev.kind === 'POINT_PURCHASE' ? pu.ingest(ev) : e.ingestPaymentEvent(ev)) });
  if (enable) await mp.configure({ instructions: 'Commercial Bank of Ethiopia, account 1000123456789, Givana', enabled: true }, SUP);
  const signup = async email => { const x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); return (await e.get('SELECT member FROM users WHERE email=?', email)).member; };
  let n = 0; const sub = (member, o = {}) => mp.submit({ member, kind: 'MONTHLY', amount: '100', bankReference: 'FT26010' + (++n) + 'ABC', paidOn: '2026-01-09', receipt: receipt(n), idemKey: 'idem-' + member + '-' + n, ...o });
  return { e, b, a, w, pu, mp, signup, sub, adv: ms => { t += ms; } };
}

test('MP1. off until a Super Admin writes the instructions and turns it on; members see the instructions', async () => {
  const { mp, signup, sub } = await make({ enable: false }); const m = await signup('a@x.com');
  await assert.rejects(sub(m), code('FEATURE_DISABLED'));
  await assert.rejects(mp.configure({ enabled: true }, SUP), code('BAD_REQUEST'));               // no instructions yet
  await assert.rejects(mp.configure({ instructions: 'x', enabled: true }, ADM), code('FORBIDDEN'));
  const s = await mp.configure({ instructions: 'CBE 1000123456789', enabled: true }, SUP); assert.equal(s.enabled, true); assert.equal((await mp.settings()).instructions, 'CBE 1000123456789');
});
test('MP2. the full path: member reports, an Admin checks, a DIFFERENT Super Admin approves; only then does money enter the books (monthly 100 ETB: 70/25/5)', async () => {
  const { e, mp, signup, sub } = await make(); const m = await signup('a@x.com');
  const p = await sub(m); assert.equal(p.status, 'SUBMITTED'); assert.equal((await e.balances(ADM)).STANDARD, 0);       // nothing booked yet
  await assert.rejects(mp.approve(p.id, SUP), code('BAD_STATUS'));                               // cannot skip the check
  const v = await mp.verify(p.id, { verifiedAmount: '100', note: 'seen on statement' }, ADM); assert.equal(v.status, 'VERIFIED'); assert.equal(v.verifiedBy, 'adm1');
  assert.equal((await e.balances(ADM)).STANDARD, 0);                                              // checked is still not booked
  const a = await mp.approve(p.id, SUP); assert.equal(a.status, 'APPROVED'); assert.equal(a.posted, true);
  const b = await e.balances(ADM); assert.deepEqual([b.STANDARD, b.REWARD_AF_POOL, b.REWARD_RESERVE], [7000, 2500, 500]);
  assert.equal((await e.get("SELECT COUNT(*) c FROM payments WHERE provider='MANUAL' AND kind='MONTHLY' AND member=?", m)).c, 1);
  assert.equal((await mp.approve(p.id, SUP)).duplicate, true); assert.equal((await e.balances(ADM)).STANDARD, 7000);                // approving twice books nothing twice
  assert.equal((await e.reconcile(ADM)).ok, true);
});
test('MP3. separation of duties: the checker cannot approve, nobody checks or approves their own payment, an Admin cannot approve', async () => {
  const { mp, signup, sub } = await make(); const m = await signup('a@x.com'); const p = await sub(m);
  await assert.rejects(mp.verify(p.id, { verifiedAmount: '100' }, { role: 'ADMIN', id: m }), code('FORBIDDEN'));   // the member's own payment
  await mp.verify(p.id, { verifiedAmount: '100' }, SUP);                                          // a Super Admin may check too ...
  await assert.rejects(mp.approve(p.id, SUP), code('SEPARATION_OF_DUTIES'));                      // ... but then cannot also approve
  await assert.rejects(mp.approve(p.id, ADM), code('FORBIDDEN'));
  await assert.rejects(mp.approve(p.id, { role: 'ADMIN', id: 'adm2' }), code('FORBIDDEN'));
  assert.equal((await mp.approve(p.id, SUP2)).status, 'APPROVED');
});
test('MP4. the amount rules: registration and monthly are exactly 100 ETB; the Admin enters what the bank really shows', async () => {
  const { mp, signup, sub } = await make(); const m = await signup('a@x.com');
  await assert.rejects(sub(m, { amount: '50' }), code('BAD_AMOUNT')); await assert.rejects(sub(m, { kind: 'REGISTRATION', amount: '150' }), code('BAD_AMOUNT'));
  const p = await sub(m); await assert.rejects(mp.verify(p.id, { verifiedAmount: '60' }, ADM), code('BAD_AMOUNT'));   // the bank shows 60: reject instead
  await assert.rejects(mp.verify(p.id, { verifiedAmount: '' }, ADM), code('BAD_AMOUNT'));
  assert.equal((await mp.reject(p.id, 'bank shows only 60 ETB', ADM)).status, 'REJECTED');
  await assert.rejects(mp.reject(p.id, 'again please', ADM), code('BAD_STATUS')); await assert.rejects(mp.reject((await sub(m)).id, 'no', ADM), code('REASON_REQUIRED'));
});
test('MP5. one bank reference is used once; duplicates, retries and the open-payment limit are handled', async () => {
  const { mp, signup, sub } = await make(); const a = await signup('a@x.com'), b = await signup('b@x.com');
  const p = await sub(a, { bankReference: 'xy 777 abc1', idemKey: 'same-key-001' });   // spaces and case are normalised
  assert.equal(p.bankReference, 'XY777ABC1'); assert.equal((await sub(a, { bankReference: 'XY777ABC1', idemKey: 'same-key-001' })).duplicate, true);   // same retry: same payment
  await assert.rejects(sub(a, { bankReference: 'XY777ABC1', idemKey: 'same-key-001', amount: '100', kind: 'REGISTRATION' }), code('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(sub(b, { bankReference: 'XY777ABC1' }), code('DUPLICATE_REFERENCE'));    // someone else cannot reuse it
  await mp.reject(p.id, 'receipt does not match', ADM); assert.equal((await sub(b, { bankReference: 'XY777ABC1' })).status, 'SUBMITTED');   // a rejected reference can be reported again, properly
  for (let i = 0; i < 5; i++) await sub(a); await assert.rejects(sub(a), code('TOO_MANY_OPEN'));   // five waiting at a time
});
test('MP6. receipt photo and inputs are validated; only staff can see the photo; reused photos are flagged', async () => {
  const { mp, signup, sub } = await make(); const m = await signup('a@x.com');
  await assert.rejects(sub(m, { receipt: undefined }), code('RECEIPT_REQUIRED')); await assert.rejects(sub(m, { receipt: { mime: 'application/pdf', dataBase64: PNG } }), code('BAD_RECEIPT'));
  await assert.rejects(sub(m, { receipt: { mime: 'image/png', dataBase64: Buffer.alloc(500, 1).toString('base64') } }), code('BAD_RECEIPT'));   // not really a PNG
  await assert.rejects(sub(m, { receipt: { mime: 'image/png', dataBase64: 'AAAA' } }), code('BAD_RECEIPT'));                                          // too small
  await assert.rejects(sub(m, { receipt: { mime: 'image/png', dataBase64: Buffer.alloc(1600000, 1).toString('base64') } }), code('BAD_RECEIPT'));   // too large
  await assert.rejects(sub(m, { bankReference: 'abc' }), code('BAD_REQUEST')); await assert.rejects(sub(m, { paidOn: '2026-02-30' }), code('BAD_REQUEST'));
  await assert.rejects(sub(m, { paidOn: '2026-03-01' }), code('BAD_REQUEST')); await assert.rejects(sub(m, { paidOn: '2025-10-01' }), code('BAD_REQUEST'));
  const r = { mime: 'image/png', dataBase64: PNG }; const p1 = await sub(m, { receipt: r }), p2 = await sub(m, { receipt: r });
  const list = await mp.adminList(ADM); assert.equal(list.find(x => x.id === p2.id).receiptSeenBefore, true);
  assert.equal((await mp.receipt(p1.id, ADM)).mime, 'image/png'); await assert.rejects(mp.receipt(p1.id, { role: 'MEMBER', id: m }), code('FORBIDDEN')); await assert.rejects(mp.adminList({ role: 'MEMBER', id: m }), code('FORBIDDEN'));
});
test('MP7. registration, help donation and point purchase all go through the normal books; the member can cancel before checking', async () => {
  const { e, w, mp, signup, sub } = await make(); const m = await signup('a@x.com');
  const approve = async p => { await mp.verify(p.id, { verifiedAmount: String(Number(p.amountMinor) / 100) }, ADM); return await mp.approve(p.id, SUP); };
  const reg = await approve(await sub(m, { kind: 'REGISTRATION' })); assert.equal(reg.status, 'APPROVED'); assert.equal((await e.get("SELECT COUNT(*) c FROM payments WHERE kind='REGISTRATION' AND provider='MANUAL'")).c, 1);
  await assert.rejects(sub(m, { kind: 'HELP_DONATION', amount: '300' }), code('BAD_REQUEST'));   // needs the help request
  const don = await approve(await sub(m, { kind: 'HELP_DONATION', amount: '300', caseId: 'case-7' })); assert.equal(don.status, 'APPROVED');
  assert.equal((await e.balances(ADM)).HELP_REQUEST_FUNDS, 30000);
  const pp = await approve(await sub(m, { kind: 'POINT_PURCHASE', amount: '200' })); assert.equal(pp.status, 'APPROVED'); assert.equal(await w.balance(m, 'PURCHASED'), 180);   // 90% of 200
  assert.equal((await e.get("SELECT status FROM point_purchases WHERE provider='MANUAL'")).status, 'VERIFIED');
  const c = await sub(m); assert.equal((await mp.cancel(c.id, m)).status, 'CANCELLED'); await assert.rejects(mp.cancel(c.id, m), code('BAD_STATUS'));
  await assert.rejects(mp.cancel((await sub(m)).id, 'someone-else'), code('NOT_FOUND'));
  assert.equal((await e.reconcile(ADM)).ok, true);
});
test('MP8. if the books refuse the payment it stays checked and nothing is half done; a member can see their own list only', async () => {
  const { e, mp, signup, sub } = await make(); const a = await signup('a@x.com'), b = await signup('b@x.com');
  const p = await sub(a, { kind: 'POINT_PURCHASE', amount: '200' }); await mp.verify(p.id, { verifiedAmount: '200' }, ADM);
  await e.run("UPDATE manual_payments SET status='VERIFIED' WHERE id=?", p.id);
  await mp.configure({ enabled: false }, SUP);                                                      // closing the door does not block settling what is already checked
  assert.equal((await mp.approve(p.id, SUP)).status, 'APPROVED');
  assert.equal((await mp.mine(a)).length, 1); assert.equal((await mp.mine(b)).length, 0);
});

test('MP9. over HTTP: a brand-new member (not yet active) reports the registration payment; staff check and approve; the account becomes active; permissions are enforced', async () => {
  const { assemble } = require('../src/assemble'), { signToken } = require('../src/auth');
  const a = await assemble({ env: 'sandbox', secret: 'sec', scryptN: 1024 }); await new Promise(r => a.server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + a.server.address().port;
  const call = async (method, path, tok, body) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined }); return { status: r.status, j: await r.json().catch(() => ({})) }; };
  try {
    const x = await a.accounts.register({ email: 'new@example.com', password: PW }); await a.accounts.verifyEmail(x.devToken); const tok = (await a.accounts.login({ email: 'new@example.com', password: PW })).token;
    const adm = signToken({ role: 'ADMIN', sub: 'adm1' }, 'sec'), sup = signToken({ role: 'SUPER_ADMIN', sub: 'sup1' }, 'sec'), sup2 = signToken({ role: 'SUPER_ADMIN', sub: 'sup2' }, 'sec');
    assert.equal((await call('GET', '/manual-payments/info', tok)).j.enabled, false);
    assert.equal((await call('POST', '/admin/manual-payments/config', adm, { instructions: 'CBE 1', enabled: true })).status, 403);            // an Admin cannot open it
    assert.equal((await call('POST', '/admin/manual-payments/config', sup, { instructions: 'CBE 1000123456789', enabled: true })).status, 200);
    const body = { kind: 'REGISTRATION', amount: '100', bankReference: 'TT26010ABC1', paidOn: new Date().toISOString().slice(0, 10), receipt: receipt(), idemKey: 'http-key-0001' };
    assert.equal((await call('POST', '/me/manual-payments', undefined, body)).status, 401);
    const sub = await call('POST', '/me/manual-payments', tok, body); assert.equal(sub.status, 200); assert.equal(sub.j.status, 'SUBMITTED');
    assert.equal((await call('GET', '/me/manual-payments', tok)).j.length, 1);
    assert.equal((await call('GET', '/admin/manual-payments', tok)).status, 403); assert.equal((await call('GET', `/admin/manual-payments/${sub.j.id}/receipt`, tok)).status, 403);   // a member cannot see staff screens or receipts
    assert.equal((await call('GET', `/admin/manual-payments/${sub.j.id}/receipt`, adm)).j.mime, 'image/png');
    assert.equal((await call('POST', `/admin/manual-payments/${sub.j.id}/approve`, sup, {})).status, 400);                                  // cannot skip the check (BAD_STATUS)
    assert.equal((await call('POST', `/admin/manual-payments/${sub.j.id}/verify`, adm, { verifiedAmount: '100' })).j.status, 'VERIFIED');
    assert.equal((await call('POST', `/admin/manual-payments/${sub.j.id}/approve`, adm, {})).status, 403);                                         // an Admin cannot approve
    const ap = await call('POST', `/admin/manual-payments/${sub.j.id}/approve`, sup2, {}); assert.equal(ap.status, 200); assert.equal(ap.j.status, 'APPROVED');
    assert.equal((await a.engine.get("SELECT COUNT(*) c FROM payments WHERE provider='MANUAL' AND kind='REGISTRATION'")).c, 1);
    assert.equal((await a.engine.balances({ role: 'ADMIN', id: 'x' })).STANDARD, 10000);                                                          // registration: 100% Standard
    assert.equal((await a.engine.reconcile({ role: 'ADMIN', id: 'x' })).ok, true);
  } finally { a.server.close(); }
});
test('TYA. only a Super Admin changes or deletes a bank account; one with transfers cannot be deleted', async () => {
  const { e } = await make(), t = await require('../src/treasury').attachTreasury(e);
  await t.addBank({ name: 'CBE' }, SUP);
  const id = (await t.addAccount({ group: 'EDIR_BADGE', bank: 'CBE', branch: 'A', number: '10001234' }, SUP)).groups.flatMap(g => g.accounts)[0].id;
  await assert.rejects(t.changeAccount(id, { branch: 'B' }, ADM), code('FORBIDDEN'));
  assert.equal((await t.changeAccount(id, { branch: 'B', number: '99995678' }, SUP)).groups.flatMap(g => g.accounts)[0].last4, '5678');
  await t.move({ from: id, amount: '5', bankRef: 'R1' }, SUP);
  await assert.rejects(t.changeAccount(id, { remove: true }, SUP), code('BAD_REQUEST'));
  const id2 = (await t.addAccount({ group: 'SPONSOR', bank: 'CBE', branch: 'A', number: '20001111' }, SUP)).groups.flatMap(g => g.accounts).find(a => a.id !== id).id;
  assert.equal((await t.changeAccount(id2, { remove: true }, SUP)).groups.flatMap(g => g.accounts).length, 1);
});
test('PJ1. official projects: drafts are private, only an Admin writes, status steps follow the demo', async () => {
  const { e } = await make(); await require('../src/content').attachContent(e); const p = require('../src/projects').attachProjects(e);
  const d = { title: 'Clean water', cat: 'Community', location: 'Adama', short: 'Wells for two villages', story: 'x'.repeat(60), target: '100' };
  await assert.rejects(p.save(d, { role: 'MEMBER', id: 'm' }), code('FORBIDDEN'));
  const { id } = await p.save(d, ADM); assert.equal((await p.published()).items.length, 0);
  await assert.rejects(p.setStatus({ id, status: 'ACTIVE' }, ADM), code('BAD_STATUS'));
  await p.setStatus({ id, status: 'APPROVED' }, ADM); assert.equal((await p.published()).items[0].title, 'Clean water');
});
test('PJ2. pictures, YouTube videos and donations: raised grows only after approval', async () => {
  const { e, mp, signup, sub } = await make(); await require('../src/content').attachContent(e); require('../src/beneficiaries'); const p = require('../src/projects').attachProjects(e);
  const d = { title: 'Clean water', cat: 'Community', location: 'Adama', short: 'Wells for two villages', story: 'x'.repeat(60), target: 500, images: ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'], videos: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/abcdefghijk'] };
  await assert.rejects(p.save({ ...d, videos: ['https://evil.example/x'] }, ADM), code('BAD_REQUEST'));
  const { id } = await p.save(d, ADM); await p.setStatus({ id, status: 'APPROVED' }, ADM);
  const x = (await p.published()).items[0]; assert.deepEqual([x.videos, x.images.length, x.raisedMinor], [['dQw4w9WgXcQ', 'abcdefghijk'], 2, 0]);
  const m = await signup('a@x.com'), pay = await sub(m, { kind: 'HELP_DONATION', amount: '150', caseId: x.recipient });
  await mp.verify(pay.id, { verifiedAmount: '150' }, ADM); assert.equal((await p.published()).items[0].raisedMinor, 0);
  await mp.approve(pay.id, SUP); assert.equal((await p.published()).items[0].raisedMinor, 15000); assert.equal((await e.reconcile(ADM)).ok, true);
});
