'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachGiving } = require('../src/giving'), { attachBeneficiaries } = require('../src/beneficiaries');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' }, NGO = { role: 'CHARITY_PARTNER', id: 'ngo1' }, MEM = { role: 'MEMBER', id: 'm1' };
const code = c => e => e.code === c, ETB = n => n * 100; let n = 0, rid = 0;
async function make() {
  const e = await createEngine({ clock: () => Date.UTC(2026, 0, 10, 9) + (n++) }); const G = attachGiving(e, { hashKey: 'k' }), B = await attachBeneficiaries(e);
  const rec = async (id = 'r' + ++rid, o = {}) => { await G.submitRecipient({ id, kind: 'CASE', source: 'GIVANA', name: 'Name ' + id, purpose: 'Purpose', targetMinor: ETB(100000), bankAccount: 'ET-BANK-' + id, ...o }, NGO); if (o.approve !== false) await G.decideRecipient(id, 'approve', { note: 'reviewed', bankReviewNote: 'checked' }, ADM); return id; };
  const donate = (caseId, etb, member = 'd' + ++n) => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'don' + ++n, status: 'SUCCEEDED', kind: 'HELP_DONATION', member, caseId, amountMinor: ETB(etb), currency: 'ETB', sandbox: true });
  return { e, G, B, rec, donate, fund: () => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'f' + ++n, status: 'SUCCEEDED', kind: 'MONTHLY', member: 'funder', amountMinor: ETB(4000), currency: 'ETB', sandbox: true }) };
}
const ok = async e => { const r = await e.reconcile(ADM); assert.equal(r.ok, true, JSON.stringify(r.checks.filter(c => !c.ok))); };

test('B1. a donation to an approved beneficiary goes to that beneficiary\'s own restricted ledger; others stay separate', async () => {
  const { e, B, rec, donate, fund } = await make(); await fund(); const a = await rec('ben-a'), b = await rec('ben-b');
  await donate(a, 300); await donate(b, 120); await donate(a, 50);
  assert.equal(await e.balance('BEN:ben-a'), ETB(350)); assert.equal(await e.balance('BEN:ben-b'), ETB(120)); assert.equal(await e.balance('HELP_REQUEST_FUNDS'), 0);
  const r = await B.balances(ADM); assert.equal(r.beneficiaries.find(x => x.id === a).balanceMinor, ETB(350)); assert.equal(r.beneficiaries.find(x => x.id === b).donatedMinor, ETB(120));
  const h = await e.get("SELECT * FROM finance_transactions WHERE type='HELP_DONATION' ORDER BY id LIMIT 1"); assert.equal(h.primary_source, 'EXTERNAL'); assert.equal(h.primary_destination, 'BEN:ben-a');
  assert.equal(await e.balance('STANDARD'), ETB(2800)); await ok(e);                              // donations never touched Standard income
});
test('B2. a donation with no case, an unknown or an unapproved beneficiary waits in the unassigned pool for an Admin decision', async () => {
  const { e, B, rec, donate, fund } = await make(); await fund(); const pend = await rec('ben-p', { approve: false });
  await donate(null, 10); await donate('no-such', 20); await donate(pend, 30);
  assert.equal(await e.balance('HELP_REQUEST_FUNDS'), ETB(60)); assert.equal((await B.balances(ADM)).unassignedMinor, ETB(60)); await ok(e);
});
test('B3. Admin assigns unassigned funds to an approved beneficiary: reason, idempotency key, audit and header; cannot exceed the pool or go to an unapproved recipient', async () => {
  const { e, B, rec, donate, fund } = await make(); await fund(); const a = await rec('ben-a'), pend = await rec('ben-p', { approve: false }); await donate('no-such', 100);
  const call = (o, who = ADM) => B.assignUnallocated({ recipientId: a, amountMinor: ETB(60), reason: 'confirmed with the case owner', idemKey: 'assign-key-1', ...o }, who);
  await assert.rejects(call({}, MEM), code('FORBIDDEN')); await assert.rejects(call({ reason: 'x' }), code('REASON_REQUIRED')); await assert.rejects(call({ idemKey: 'k' }), code('BAD_REQUEST'));
  await assert.rejects(call({ amountMinor: 0 }), code('BAD_AMOUNT')); await assert.rejects(call({ recipientId: pend }), code('RECIPIENT_NOT_ELIGIBLE')); await assert.rejects(call({ recipientId: 'nobody' }), code('NOT_FOUND'));
  await assert.rejects(call({ amountMinor: ETB(500), idemKey: 'assign-key-2' }), code('INSUFFICIENT_FUNDS'));   // more than the pool holds
  assert.equal((await call({})).assigned, true); assert.equal((await call({})).duplicate, true);                // replay is a no-op
  assert.equal(await e.balance('BEN:ben-a'), ETB(60)); assert.equal(await e.balance('HELP_REQUEST_FUNDS'), ETB(40));
  const h = await e.get("SELECT * FROM finance_transactions WHERE type='DONATION_ASSIGNMENT'"); assert.equal(h.primary_source, 'HELP_REQUEST_FUNDS'); assert.equal(h.actor, 'ADMIN:adm1');
  assert.ok((await e.auditPage(ADM)).some(x => x.action === 'DONATION_FUNDS_ASSIGNED')); await ok(e);
});
test('B4. one beneficiary\'s funds cannot be used for another without a Super Admin and a written authorization reference', async () => {
  const { e, B, rec, donate, fund } = await make(); await fund(); const a = await rec('ben-a'), b = await rec('ben-b'); await donate(a, 100);
  const call = (o, who = SUP) => B.reassign({ fromId: a, toId: b, amountMinor: ETB(40), reason: 'owner asked to redirect the surplus', authorizationRef: 'AUTH-2026-001', idemKey: 'reassign-1', ...o }, who);
  await assert.rejects(call({}, ADM), code('FORBIDDEN')); await assert.rejects(call({ authorizationRef: '' }), code('REASON_REQUIRED')); await assert.rejects(call({ toId: a }), code('BAD_REQUEST'));
  await assert.rejects(call({ amountMinor: ETB(500), idemKey: 'reassign-2' }), code('INSUFFICIENT_FUNDS'));      // cannot move more than the source holds
  assert.equal((await call({})).reassigned, true); assert.equal((await call({})).duplicate, true);
  assert.equal(await e.balance('BEN:ben-a'), ETB(60)); assert.equal(await e.balance('BEN:ben-b'), ETB(40));
  assert.ok((await e.auditPage(ADM)).some(x => x.action === 'BENEFICIARY_FUNDS_REASSIGNED')); await ok(e);
});
test('B5. refund of a donation reduces only that beneficiary and is refused if the money is no longer there', async () => {
  const { e, rec, donate, fund, B } = await make(); await fund(); const a = await rec('ben-a'), b = await rec('ben-b'); const d1 = await donate(a, 100); await donate(b, 70);
  assert.equal((await e.reversePayment(d1.paymentId, 'donor refund request', ADM)).reversed, true); assert.equal(await e.balance('BEN:ben-a'), 0); assert.equal(await e.balance('BEN:ben-b'), ETB(70));
  const d2 = await donate(a, 50); await B.reassign({ fromId: a, toId: b, amountMinor: ETB(50), reason: 'authorized redirect of funds', authorizationRef: 'AUTH-77777', idemKey: 'reassign-9' }, SUP);
  await assert.rejects(e.reversePayment(d2.paymentId, 'refund after redirect', ADM), code('REVERSAL_EXCEEDS_BALANCE')); assert.equal(await e.balance('BEN:ben-b'), ETB(120)); await ok(e);
});
test('B6. beneficiary ledgers cannot be overdrawn and the account registry marks them restricted, never available', async () => {
  const { e, rec, donate, fund } = await make(); await fund(); const a = await rec('ben-a'); await donate(a, 10);
  await assert.rejects(e.post('x:1', 'TEST', [{ account: 'BEN:ben-a', amount: -ETB(11) }, { account: 'STANDARD', amount: ETB(11) }]), code('INSUFFICIENT_FUNDS'));
  const ov = await e.foundation.accountsOverview(ADM), acc = ov.find(x => x.code === 'BEN:ben-a'); assert.equal(acc.kind, 'RESTRICTED'); assert.equal(acc.availableMinor, 0); assert.equal(acc.grp, 'RESTRICTED');
});
test('B7. concurrent donations and assignments keep the books exact', async () => {
  const { e, B, rec, donate, fund } = await make(); await fund(); const a = await rec('ben-a'); await donate('no-such', 100);
  await Promise.all([...Array.from({ length: 5 }, () => donate(a, 10)), B.assignUnallocated({ recipientId: a, amountMinor: ETB(100), reason: 'confirmed beneficiary', idemKey: 'conc-key-01' }, ADM), B.assignUnallocated({ recipientId: a, amountMinor: ETB(100), reason: 'confirmed beneficiary', idemKey: 'conc-key-01' }, ADM)]);
  assert.equal(await e.balance('BEN:ben-a'), ETB(150)); assert.equal(await e.balance('HELP_REQUEST_FUNDS'), 0); await ok(e);
});
