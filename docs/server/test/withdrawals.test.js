'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachGiving } = require('../src/giving'), { attachBeneficiaries } = require('../src/beneficiaries'), { attachWithdrawals } = require('../src/withdrawals');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' }, ADM2 = { role: 'ADMIN', id: 'adm2' }, FIN = { role: 'FINANCE', id: 'fin1' }, FIN2 = { role: 'FINANCE', id: 'fin2' }, NGO = { role: 'CHARITY_PARTNER', id: 'ngo1' }, NGO2 = { role: 'CHARITY_PARTNER', id: 'ngo2' }, MEM = { role: 'MEMBER', id: 'm1' };
const code = c => e => e.code === c, ETB = n => n * 100; let n = 0;
const PDF = Buffer.from('%PDF-1.4\n% supporting document').toString('base64'), PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('xxxx')]).toString('base64');
async function make() {
  const e = await createEngine({ clock: () => Date.UTC(2026, 0, 10, 9) + (n++) }); const G = attachGiving(e, { hashKey: 'k' }); await attachBeneficiaries(e); const W = await attachWithdrawals(e, {});
  await G.submitRecipient({ id: 'ben-a', kind: 'CASE', source: 'GIVANA', name: 'Name A', purpose: 'Purpose', targetMinor: ETB(100000), bankAccount: 'ET-BANK-000111' }, NGO); await G.decideRecipient('ben-a', 'approve', { note: 'reviewed', bankReviewNote: 'checked' }, ADM);
  const donate = etb => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'don' + ++n, status: 'SUCCEEDED', kind: 'HELP_DONATION', member: 'd' + n, caseId: 'ben-a', amountMinor: ETB(etb), currency: 'ETB', sandbox: true });
  const ask = (o = {}, who = NGO) => W.request({ recipientId: 'ben-a', amountMinor: ETB(1000), bankName: 'Commercial Bank', holderName: 'Name A Foundation', accountNumber: '1000123456789', idemKey: 'req-key-' + ++n, ...o }, who);
  const full = async (o = {}) => { const w = await ask(o); await W.transition(w.id, 'review', {}, ADM); await W.addDocument(w.id, { kind: 'SUPPORTING', filename: 'letter.pdf', contentBase64: PDF }, NGO); return w; };
  const approve = id => W.transition(id, 'approve', { bankDetailsVerified: true, note: 'account holder name matches the registration letter' }, FIN);
  const pay = async (id, o = {}, who = FIN) => { const d = await W.addDocument(id, { kind: 'PAYMENT_EVIDENCE', filename: 'slip.png', contentBase64: PNG }, FIN).catch(() => null); const w = await W.get(id, FIN); const ev = (w.documents.find(x => x.kind === 'PAYMENT_EVIDENCE') || {}).id;
    return W.transition(id, 'pay', { bankReference: 'CBE-TRX-' + ++n, amountMinor: w.netMinor, paidDate: '2026-01-12', evidenceDocId: ev, evidenceReviewed: true, ...o }, who); };
  return { e, G, W, donate, ask, full, approve, pay };
}
const ok = async e => { const r = await e.reconcile(ADM); assert.equal(r.ok, true, JSON.stringify(r.checks.filter(c => !c.ok))); };

test('W1. full workflow: 5% fee deducted from the request, reserved at approval, fee becomes Standard revenue only when PAID, history kept, books reconcile', async () => {
  const { e, W, donate, ask, approve, pay } = await make(); await donate(3000);
  assert.deepEqual(await W.quote('ben-a', ETB(1000)), { requestedMinor: 100000, feeBps: 500, basis: 'DEDUCTED_FROM_REQUEST', feeMinor: 5000, netPayoutMinor: 95000, debitedFromBeneficiaryMinor: 100000 });
  const w = await ask(); assert.equal(w.status, 'REQUESTED'); assert.equal(w.bankAccountLast4, '6789');
  assert.equal((await W.transition(w.id, 'review', {}, ADM)).status, 'UNDER_REVIEW');
  await W.addDocument(w.id, { kind: 'SUPPORTING', filename: 'letter.pdf', contentBase64: PDF }, NGO);
  const a = await approve(w.id); assert.equal(a.status, 'APPROVED'); assert.equal(a.feeMinor, 5000); assert.equal(a.netMinor, 95000);
  assert.equal(await e.balance('BEN:ben-a'), ETB(2000)); assert.equal(await e.balance('WITHDRAWAL_PAYABLE'), ETB(1000)); assert.equal(await e.balance('STANDARD'), 0); await ok(e);   // reserved, not yet income
  assert.equal((await W.transition(w.id, 'process', {}, FIN)).status, 'PROCESSING');
  const p = await pay(w.id); assert.equal(p.status, 'PAID');
  assert.equal(await e.balance('STANDARD'), 5000); assert.equal(await e.balance('WITHDRAWAL_PAID'), 95000); assert.equal(await e.balance('WITHDRAWAL_PAYABLE'), 0); assert.equal(await e.balance('BEN:ben-a'), ETB(2000)); await ok(e);
  const d = await W.get(w.id, FIN); assert.deepEqual(d.history.map(h => h.to_status), ['REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING', 'PAID']); assert.deepEqual(d.history.map(h => h.kind), ['REQUEST', 'REVIEW', 'APPROVAL', 'APPROVAL', 'APPROVAL']);
  assert.equal(d.payment.amount_minor, 95000); assert.equal(d.documents.length, 2);
  for (const t of ['WITHDRAWAL_RESERVED', 'WITHDRAWAL_PAID']) assert.equal((await e.get('SELECT COUNT(*) c FROM finance_transactions WHERE type=?', t)).c, 1);
});
test('W2. roles and order are enforced: Admin reviews, Finance approves and pays, Super Admin and members cannot, nobody approves their own request', async () => {
  const { W, donate, ask, full, approve } = await make(); await donate(5000); const w = await ask();
  for (const [act, who] of [['review', FIN], ['review', SUP], ['review', NGO], ['approve', ADM], ['approve', SUP], ['process', ADM], ['pay', SUP]]) await assert.rejects(W.transition(w.id, act, {}, who), code('FORBIDDEN'), act + who.role);
  await assert.rejects(W.transition(w.id, 'approve', { bankDetailsVerified: true, note: 'a long enough note' }, FIN), code('INVALID_STATE'));    // not reviewed yet
  const own = await ask({}, ADM); await assert.rejects(W.transition(own.id, 'review', {}, ADM), code('SELF_APPROVAL'));                      // an Admin who requested cannot review it
  await W.transition(w.id, 'review', {}, ADM);
  await assert.rejects(W.transition(w.id, 'approve', { note: 'a long enough note' }, FIN), code('BANK_VERIFICATION_REQUIRED')); await assert.rejects(W.transition(w.id, 'approve', { bankDetailsVerified: true, note: 'short' }, FIN), code('BANK_VERIFICATION_REQUIRED'));
  await assert.rejects(approve(w.id), code('DOCUMENTS_REQUIRED'));
  await assert.rejects(W.transition(w.id, 'review', {}, ADM), code('INVALID_STATE')); await assert.rejects(W.transition(w.id, 'process', {}, FIN), code('INVALID_STATE')); await assert.rejects(W.transition(w.id, 'nope', {}, FIN), code('BAD_REQUEST'));
  const f = await full(); await approve(f.id); await assert.rejects(W.transition(f.id, 'review', {}, ADM), code('INVALID_STATE'));
});
test('W3. PAID needs a unique bank reference, reviewed evidence, the exact net amount and a valid date; duplicates and replays cannot pay twice', async () => {
  const { e, W, donate, full, approve } = await make(); await donate(9000); const a = await full(), b = await full(); await approve(a.id); await approve(b.id); await W.transition(a.id, 'process', {}, FIN); await W.transition(b.id, 'process', {}, FIN);
  await assert.rejects(W.transition(a.id, 'pay', { bankReference: 'CBE-TRX-9001', amountMinor: 95000, paidDate: '2026-01-12', evidenceDocId: 1, evidenceReviewed: true }, FIN), code('EVIDENCE_REQUIRED'));
  const ev = async id => (await W.addDocument(id, { kind: 'PAYMENT_EVIDENCE', filename: 's.png', contentBase64: PNG }, FIN)).documentId, ea = await ev(a.id), eb = await ev(b.id);
  const base = { bankReference: 'CBE-TRX-9001', amountMinor: 95000, paidDate: '2026-01-12', evidenceDocId: ea, evidenceReviewed: true };
  await assert.rejects(W.transition(a.id, 'pay', { ...base, evidenceReviewed: false }, FIN), code('EVIDENCE_REVIEW_REQUIRED')); await assert.rejects(W.transition(a.id, 'pay', { ...base, amountMinor: 94999 }, FIN), code('AMOUNT_MISMATCH'));
  await assert.rejects(W.transition(a.id, 'pay', { ...base, paidDate: '12/01/2026' }, FIN), code('BAD_REQUEST')); await assert.rejects(W.transition(a.id, 'pay', { ...base, bankReference: 'x' }, FIN), code('BAD_REQUEST'));
  await assert.rejects(W.transition(a.id, 'pay', { ...base, evidenceDocId: eb }, FIN), code('EVIDENCE_REQUIRED'));                                       // someone else's evidence
  assert.equal((await W.get(a.id, FIN)).status, 'PROCESSING'); assert.equal(await e.balance('WITHDRAWAL_PAID'), 0);                                    // every refusal left no trace in the books
  assert.equal((await W.transition(a.id, 'pay', base, FIN)).status, 'PAID'); assert.equal((await W.transition(a.id, 'pay', base, FIN)).duplicate, true);   // replay is harmless
  await assert.rejects(W.transition(b.id, 'pay', { ...base, evidenceDocId: eb }, FIN), code('DUPLICATE_BANK_REFERENCE'));                              // same bank reference on another withdrawal
  await assert.rejects(W.transition(a.id, 'pay', { ...base, bankReference: 'CBE-TRX-9002' }, FIN), code('INVALID_STATE'));
  assert.equal((await e.get('SELECT COUNT(*) c FROM withdrawal_payments')).c, 1); assert.equal(await e.balance('WITHDRAWAL_PAID'), 95000); assert.equal(await e.balance('STANDARD'), 5000); await ok(e);
  await assert.rejects(e.run('UPDATE withdrawal_payments SET amount_minor=1'), /append-only/); await assert.rejects(e.run('DELETE FROM withdrawal_history'), /append-only/);
});
test('W3b. simultaneous payment confirmations pay exactly once', async () => {
  const { e, W, donate, full, approve } = await make(); await donate(5000); const a = await full(); await approve(a.id); await W.transition(a.id, 'process', {}, FIN);
  const ev = (await W.addDocument(a.id, { kind: 'PAYMENT_EVIDENCE', filename: 's.png', contentBase64: PNG }, FIN)).documentId; const d = { bankReference: 'CBE-TRX-7777', amountMinor: 95000, paidDate: '2026-01-12', evidenceDocId: ev, evidenceReviewed: true };
  const rs = await Promise.allSettled([W.transition(a.id, 'pay', d, FIN), W.transition(a.id, 'pay', d, FIN), W.transition(a.id, 'pay', d, FIN2)]);
  assert.ok(rs.filter(r => r.status === 'fulfilled' && !r.value.duplicate).length === 1); assert.equal((await e.get('SELECT COUNT(*) c FROM withdrawal_payments')).c, 1); assert.equal(await e.balance('WITHDRAWAL_PAID'), 95000); await ok(e);
});
test('W4. funds: a request or approval can never exceed the beneficiary\'s restricted balance, including other pending requests', async () => {
  const { e, G, W, donate, ask, full, approve } = await make(); await donate(1500);
  await assert.rejects(ask({ amountMinor: ETB(1501) }), code('INSUFFICIENT_BENEFICIARY_FUNDS'));
  const a = await ask({ amountMinor: ETB(1000) }); await assert.rejects(ask({ amountMinor: ETB(600) }), code('INSUFFICIENT_BENEFICIARY_FUNDS')); assert.ok((await ask({ amountMinor: ETB(500) })).id);     // 1000 pending + 500 fits exactly
  await G.submitRecipient({ id: 'ben-b', kind: 'CASE', source: 'GIVANA', name: 'B', purpose: 'P', targetMinor: ETB(1000), bankAccount: 'ET-BANK-000222' }, NGO); await G.decideRecipient('ben-b', 'approve', { note: 'ok', bankReviewNote: 'ok' }, ADM);
  await W.transition(a.id, 'review', {}, ADM); await W.addDocument(a.id, { kind: 'SUPPORTING', filename: 'l.pdf', contentBase64: PDF }, NGO);
  await assert.rejects(W.request({ recipientId: 'ben-b', amountMinor: ETB(10), bankName: 'Bank', holderName: 'Name', accountNumber: '123456789', idemKey: 'other-key-1' }, NGO2), code('FORBIDDEN'));   // not the submitter of ben-b
  await e.post('move:1', 'TEST', [{ account: 'BEN:ben-a', amount: -ETB(1200) }, { account: 'STANDARD', amount: ETB(1200) }]).catch(() => {});    // funds leave the beneficiary before approval
  await assert.rejects(approve(a.id), code('INSUFFICIENT_BENEFICIARY_FUNDS')); assert.equal((await W.get(a.id, FIN)).status, 'UNDER_REVIEW'); assert.equal(await e.balance('WITHDRAWAL_PAYABLE'), 0);
});
test('W5. reject and cancel release any reservation; roles and stages for each are enforced', async () => {
  const { e, W, donate, full, approve } = await make(); await donate(9000);
  const a = await full(); await approve(a.id); assert.equal(await e.balance('BEN:ben-a'), ETB(8000));
  await assert.rejects(W.transition(a.id, 'reject', { note: 'x' }, FIN), code('REASON_REQUIRED')); await assert.rejects(W.transition(a.id, 'reject', { note: 'documents do not match the bank' }, ADM), code('FORBIDDEN'));   // Admin cannot reject after approval
  assert.equal((await W.transition(a.id, 'reject', { note: 'bank holder name does not match' }, FIN)).status, 'REJECTED'); assert.equal(await e.balance('BEN:ben-a'), ETB(9000)); assert.equal(await e.balance('WITHDRAWAL_PAYABLE'), 0);
  const b = await full(); await approve(b.id); await W.transition(b.id, 'process', {}, FIN);
  await assert.rejects(W.transition(b.id, 'cancel', { note: 'requester changed their mind' }, NGO), code('FORBIDDEN')); await assert.rejects(W.transition(b.id, 'cancel', { note: 'admin cancels processing' }, ADM), code('FORBIDDEN'));
  assert.equal((await W.transition(b.id, 'cancel', { note: 'bank transfer failed, account closed' }, FIN)).status, 'CANCELLED'); assert.equal(await e.balance('BEN:ben-a'), ETB(9000));
  const c = await full(); await approve(c.id); assert.equal((await W.transition(c.id, 'cancel', { note: 'requester withdrew the request' }, NGO)).status, 'CANCELLED'); assert.equal(await e.balance('BEN:ben-a'), ETB(9000));
  await assert.rejects(W.transition(c.id, 'cancel', { note: 'cancel a second time please' }, NGO), code('INVALID_STATE')); await assert.rejects(W.transition(a.id, 'approve', { bankDetailsVerified: true, note: 'approve after reject' }, FIN), code('INVALID_STATE'));
  assert.equal((await e.get("SELECT COUNT(*) c FROM finance_transactions WHERE type='WITHDRAWAL_RELEASED'")).c, 3); await ok(e);
});
test('W6. the fee is a versioned Super Admin rule: new rate and basis apply to later approvals only, floor rounding, frozen once approved', async () => {
  const { e, W, donate, full, approve, pay } = await make(); await donate(9000); const first = await full(); await approve(first.id);
  const r = await e.foundation.proposeRule({ type: 'WITHDRAWAL_FEE', params: { fee_bps: 1000, basis: 'ADDED_TO_REQUEST' }, reason: 'approved fee change' }, SUP); await e.foundation.approveRule(r.id, SUP);
  assert.equal((await W.get(first.id, FIN)).feeMinor, 5000);                                                    // already approved: frozen
  const second = await full({ amountMinor: 33333 }); const a2 = await approve(second.id);
  assert.equal(a2.feeMinor, 3333); assert.equal(a2.netMinor, 33333); assert.equal(a2.debitMinor, 36666);       // fee on top: the beneficiary receives the full request; 33333 x 10% floors to 3333
  assert.equal(await e.balance('BEN:ben-a'), ETB(9000) - 100000 - 36666);
  await assert.rejects(e.foundation.proposeRule({ type: 'WITHDRAWAL_FEE', params: { fee_bps: 500, basis: 'OTHER' }, reason: 'bad basis' }, SUP), code('BAD_RULE')); await assert.rejects(e.foundation.proposeRule({ type: 'WITHDRAWAL_FEE', params: { fee_bps: 500, basis: 'ADDED_TO_REQUEST' }, reason: 'admin tries' }, ADM), code('FORBIDDEN'));
  await W.transition(first.id, 'process', {}, FIN); await pay(first.id); await W.transition(second.id, 'process', {}, FIN); await pay(second.id); assert.equal(await e.balance('STANDARD'), 5000 + 3333); await ok(e);
});
test('W7. bank details are sealed in the database and visible only to Finance (audited); documents are type- and size-limited; partners see only their own', async () => {
  const { e, W, donate, ask } = await make(); await donate(5000); const w = await ask(); const row = await e.get('SELECT * FROM withdrawal_requests WHERE id=?', w.id);
  for (const c of [row.bank_name_enc, row.holder_name_enc, row.account_enc]) assert.ok(!/Commercial|Foundation|1000123456789/.test(c));
  assert.deepEqual(await W.bankDetails(w.id, FIN), { bankName: 'Commercial Bank', holderName: 'Name A Foundation', accountNumber: '1000123456789' });
  for (const who of [ADM, SUP, NGO, MEM]) await assert.rejects(W.bankDetails(w.id, who), code('FORBIDDEN')); assert.ok((await e.auditPage(ADM)).some(a => a.action === 'WITHDRAWAL_BANK_DETAILS_READ'));
  await assert.rejects(W.addDocument(w.id, { kind: 'SUPPORTING', filename: 'x.exe', contentBase64: Buffer.from('MZ not a pdf').toString('base64') }, NGO), code('FILE_TYPE_NOT_ALLOWED')); await assert.rejects(W.addDocument(w.id, { kind: 'SUPPORTING', contentBase64: '' }, NGO), code('BAD_FILE'));
  await assert.rejects(W.addDocument(w.id, { kind: 'SUPPORTING', contentBase64: PDF }, NGO2), code('FORBIDDEN')); await assert.rejects(W.addDocument(w.id, { kind: 'PAYMENT_EVIDENCE', contentBase64: PNG }, NGO), code('FORBIDDEN'));
  assert.equal((await W.list(NGO)).length, 1); assert.equal((await W.list(NGO2)).length, 0); assert.equal((await W.list(ADM)).length, 1); await assert.rejects(W.list(MEM), code('FORBIDDEN')); await assert.rejects(W.get(w.id, NGO2), code('FORBIDDEN'));
  assert.ok(!JSON.stringify(await W.get(w.id, ADM)).includes('1000123456789'));                      // staff views show only the last 4 digits
});
test('W8. requests are validated and idempotent', async () => {
  const { e, W, donate, ask } = await make(); await donate(5000);
  const a = await ask({ idemKey: 'same-key-123' }), b = await ask({ idemKey: 'same-key-123' }); assert.equal(b.id, a.id); assert.equal(b.duplicate, true); await assert.rejects(ask({ idemKey: 'same-key-123', amountMinor: ETB(5) }), code('IDEMPOTENCY_CONFLICT'));
  for (const [o, c] of [[{ amountMinor: 0 }, 'BAD_AMOUNT'], [{ amountMinor: 10.5 }, 'BAD_AMOUNT'], [{ accountNumber: '12' }, 'BAD_BANK_ACCOUNT'], [{ bankName: '' }, 'BAD_REQUEST'], [{ holderName: 'x' }, 'BAD_REQUEST'], [{ idemKey: 'k' }, 'BAD_REQUEST'], [{ recipientId: 'nobody' }, 'NOT_FOUND']]) await assert.rejects(ask(o), code(c), c);
  await assert.rejects(ask({}, MEM), code('FORBIDDEN')); assert.equal((await e.get('SELECT COUNT(*) c FROM withdrawal_requests')).c, 1);
});
test('W9. HTTP: the withdrawal routes enforce roles end to end', async () => {
  const { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts'), { buildServer } = require('../src/app'), { signToken } = require('../src/auth');
  const { e, W, donate } = await make(); await donate(5000); const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true });
  const srv = buildServer({ engine: e, benefits: b, accounts: a, withdrawals: W, secret: 'sec', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + srv.address().port, tk = (role, sub) => signToken({ role, sub }, 'sec');
  const call = async (m, p, body, tok) => { const x = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: x.status, j: await x.json() }; };
  try {
    const body = { recipientId: 'ben-a', amountMinor: ETB(500), bankName: 'Commercial Bank', holderName: 'Name A', accountNumber: '1000123456', idemKey: 'http-key-0001' };
    assert.equal((await call('POST', '/withdrawals/request', body)).status, 401); assert.equal((await call('POST', '/withdrawals/request', body, tk('MEMBER', 'm1'))).status, 403);
    const r = await call('POST', '/withdrawals/request', body, tk('CHARITY_PARTNER', 'ngo1')); assert.equal(r.status, 200); const id = r.j.id;
    assert.equal((await call('POST', '/withdrawals/transition', { id, action: 'review' }, tk('FINANCE', 'fin1'))).status, 403); assert.equal((await call('POST', '/withdrawals/transition', { id, action: 'review' }, tk('ADMIN', 'adm1'))).j.status, 'UNDER_REVIEW');
    assert.equal((await call('POST', '/withdrawals/transition', { id, action: 'approve', bankDetailsVerified: true, note: 'verified with the bank letter' }, tk('FINANCE', 'fin1'))).status, 422);   // no documents yet
    assert.equal((await call('GET', '/withdrawals/bank-details?id=' + id, null, tk('ADMIN', 'adm1'))).status, 403); assert.equal((await call('GET', '/withdrawals/bank-details?id=' + id, null, tk('FINANCE', 'fin1'))).j.accountNumber, '1000123456');
    assert.equal((await call('GET', '/withdrawals', null, tk('CHARITY_PARTNER', 'ngo2'))).j.length, 0); assert.equal((await call('GET', '/withdrawals/quote?recipient=ben-a&amountMinor=100000', null, tk('CHARITY_PARTNER', 'ngo1'))).j.feeMinor, 5000);
  } finally { srv.close(); }
});
