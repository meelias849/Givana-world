'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBankRecon } = require('../src/bankrecon');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' }, ADM2 = { role: 'ADMIN', id: 'adm2' }, FIN = { role: 'FINANCE', id: 'fin1' }, FIN2 = { role: 'FINANCE', id: 'fin2' };
const code = c => e => e.code === c, JAN = Date.UTC(2026, 0, 10);
let seq = 0;
async function make() {
  let t = JAN; const e = await createEngine({ clock: () => t }); const br = await attachBankRecon(e), F = e.foundation;
  await F.createBankAccount({ code: 'COLLECTION_1', label: 'Collection', type: 'COLLECTION', bankName: 'Bank A', last4: '1111' }, SUP);
  await F.createBankAccount({ code: 'PAYOUT_1', label: 'Donation payout', type: 'DONATION_PAYOUT', bankName: 'Bank B', last4: '2222' }, SUP);
  const pay = (amt, kind = 'MONTHLY') => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'r' + ++seq, status: 'SUCCEEDED', kind, member: 'a' + seq, amountMinor: amt * 100, currency: 'ETB', sandbox: true });
  return { e, br, F, pay, adv: ms => { t += ms; }, now: () => t };
}
const stm = (a, b, extra = {}) => ({ asOf: extra.asOf, statements: [{ bank: 'COLLECTION_1', balance: a, reference: 'STMT-A-1' }, { bank: 'PAYOUT_1', balance: b, reference: 'STMT-B-1' }], idemKey: 'recon-' + ++seq + '-0000', ...extra });

test('B1. statements that add up to the ledger match; the report stays green', async () => {
  const { e, br, pay, adv, now } = await make(); await pay(100); adv(1000);
  const r = await br.recordReconciliation(stm('100.00', '0', { asOf: now() }), FIN); assert.equal(r.status, 'MATCHED'); assert.equal(r.expected_total_minor, 10000); assert.equal(r.difference_minor, 0);
  assert.equal((await e.reconcile(ADM)).ok, true, JSON.stringify((await e.reconcile(ADM)).checks.filter(c => !c.ok)));
});
test('B2. a difference opens a case, turns the report red, and only a different Admin can resolve it with a real note', async () => {
  const { e, br, pay, adv, now } = await make(); await pay(100); adv(1000);
  const r = await br.recordReconciliation(stm('90.00', '0', { asOf: now() }), FIN); assert.equal(r.status, 'OPEN'); assert.equal(r.difference_minor, -1000);
  const rc = await e.reconcile(ADM); assert.equal(rc.ok, false); assert.ok(rc.checks.some(c => /No bank reconciliation difference is open/.test(c.name) && !c.ok));
  await assert.rejects(br.resolveReconciliation(r.id, 'too short', ADM), code('BAD_REQUEST')); await assert.rejects(br.resolveReconciliation(r.id, 'a note that is long enough', FIN), code('FORBIDDEN'));
  const ok = await br.resolveReconciliation(r.id, 'Bank charge of 10.00 on 9 Jan; statement scan filed under STMT-A-1', ADM); assert.equal(ok.status, 'RESOLVED'); assert.equal(ok.resolved_by, 'adm1');
  await assert.rejects(br.resolveReconciliation(r.id, 'a note that is long enough', ADM2), code('ALREADY_RESOLVED')); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('B3. the person who entered the statements cannot resolve the difference; an Admin cannot enter statements', async () => {
  const { br, pay, adv, now } = await make(); await pay(100); adv(1000);
  await assert.rejects(br.recordReconciliation(stm('100', '0', { asOf: now() }), ADM), code('FORBIDDEN'));
  const sup = { role: 'SUPER_ADMIN', id: 'fin1' };   // same user id as the Finance clerk
  const r = await br.recordReconciliation(stm('50', '0', { asOf: now() }), FIN); await assert.rejects(br.resolveReconciliation(r.id, 'a note that is long enough', sup), code('SELF_APPROVAL'));
});
test('B4. every active bank needs exactly one statement; bad balances, unknown banks and future times are refused; a repeated key is one record', async () => {
  const { e, br, pay, adv, now } = await make(); await pay(100); adv(1000); const t = now();
  await assert.rejects(br.recordReconciliation({ asOf: t, statements: [{ bank: 'COLLECTION_1', balance: '100', reference: 'STMT-1' }], idemKey: 'recon-x-00001' }, FIN), code('MISSING_STATEMENTS'));
  await assert.rejects(br.recordReconciliation(stm('100', '0', { asOf: t, statements: [{ bank: 'COLLECTION_1', balance: '100', reference: 'S-1' }, { bank: 'COLLECTION_1', balance: '1', reference: 'S-2' }, { bank: 'PAYOUT_1', balance: '0', reference: 'S-3' }] }), FIN), code('BAD_REQUEST'));
  await assert.rejects(br.recordReconciliation(stm('-5', '0', { asOf: t }), FIN), code('BAD_AMOUNT')); await assert.rejects(br.recordReconciliation(stm('1.234', '0', { asOf: t }), FIN), /./);
  await assert.rejects(br.recordReconciliation({ asOf: t, statements: [{ bank: 'NOPE', balance: '1', reference: 'STMT-1' }], idemKey: 'recon-y-00001' }, FIN), code('BAD_REQUEST'));
  await assert.rejects(br.recordReconciliation(stm('100', '0', { asOf: t + 10 ** 9 }), FIN), code('BAD_REQUEST'));
  const a = await br.recordReconciliation(stm('100', '0', { asOf: t, idemKey: 'same-key-00001' }), FIN), b = await br.recordReconciliation(stm('999', '0', { asOf: t, idemKey: 'same-key-00001' }), FIN);
  assert.equal(b.duplicate, true); assert.equal(a.ref, b.ref); assert.equal((await e.get('SELECT COUNT(*) c FROM bank_reconciliations')).c, 1);
});
test('B5. the statement is compared with the ledger AT its time; payments after it do not cause a false difference', async () => {
  const { br, pay, adv, now } = await make(); await pay(100); adv(1000); const t = now(); adv(1000); await pay(50);
  assert.equal((await br.recordReconciliation(stm('100', '0', { asOf: t }), FIN)).status, 'MATCHED');
  assert.equal((await br.recordReconciliation(stm('150', '0', { asOf: now() }), FIN)).status, 'MATCHED');
});
test('B6. home banks give a settlement worklist: what each bank should hold versus what the statement and confirmed movements say; unhomed money is reported', async () => {
  const { e, br, F, pay, adv, now } = await make(); await pay(100); adv(1000);
  let r = await br.recordReconciliation(stm('100', '0', { asOf: now() }), FIN); let pos = await br.position(FIN); assert.equal(pos.unassignedEntitlementMinor, 10000);   // no ledger account has a home bank yet
  assert.ok(r.status === 'MATCHED' && (await br.reconciliations(ADM))[0].lines.some(l => l.bank_code === null && l.entitlement_minor === 10000));
  await F.setAccountHome('REWARD_AF_POOL', 'PAYOUT_1', SUP); await F.setAccountHome('STANDARD', 'COLLECTION_1', SUP); adv(1000);
  r = await br.recordReconciliation(stm('100', '0', { asOf: now() }), FIN); const lines = (await br.reconciliations(ADM))[0].lines;
  const pay1 = lines.find(l => l.bank_code === 'PAYOUT_1'), col = lines.find(l => l.bank_code === 'COLLECTION_1');
  assert.equal(pay1.entitlement_minor, 2500); assert.equal(pay1.due_minor, 2500); assert.equal(col.entitlement_minor, 7000); assert.equal(col.due_minor, -3000);   // 25.00 belongs in the payout bank and is not there yet
  adv(1000); const m = await br.recordMovement({ fromBank: 'COLLECTION_1', toBank: 'PAYOUT_1', amount: '25.00', bankReference: 'TRF-0001', idemKey: 'move-00000001' }, FIN);
  assert.equal((await br.position(FIN)).banks.find(b => b.bank === 'PAYOUT_1').dueMinor, 2500);   // an unconfirmed movement changes nothing
  adv(1000); await br.confirmMovement(m.id, 'seen on both statements', ADM); const p2 = (await br.position(FIN)).banks.find(b => b.bank === 'PAYOUT_1'); assert.equal(p2.movementsSinceMinor, 2500); assert.equal(p2.dueMinor, 0);
  assert.equal((await e.reconcile(ADM)).ok, true);
});
test('B7. a bank movement: Finance records, a different Admin confirms or rejects once; same two accounts, bad amounts and duplicate bank references are refused; nothing posts to the ledger', async () => {
  const { e, br } = await make(); const before = (await e.get('SELECT COUNT(*) c FROM ledger')).c;
  const mv = o => br.recordMovement({ fromBank: 'COLLECTION_1', toBank: 'PAYOUT_1', amount: '10', bankReference: 'TRF-0001', idemKey: 'move-' + ++seq + '-0000', ...o }, FIN);
  await assert.rejects(mv({ toBank: 'COLLECTION_1' }), code('BAD_REQUEST')); await assert.rejects(mv({ amount: '0' }), code('BAD_AMOUNT')); await assert.rejects(mv({ toBank: 'NOPE' }), code('NOT_FOUND'));
  await assert.rejects(br.recordMovement({ fromBank: 'COLLECTION_1', toBank: 'PAYOUT_1', amount: '10', bankReference: 'TRF-0009', idemKey: 'move-zzzzzzzz' }, ADM), code('FORBIDDEN'));
  const m = await mv({}); await assert.rejects(mv({}), code('DUPLICATE_BANK_REFERENCE'));
  await assert.rejects(br.confirmMovement(m.id, 'looks right to me', { role: 'ADMIN', id: 'fin1' }), code('SELF_APPROVAL')); await assert.rejects(br.confirmMovement(m.id, 'looks right to me', FIN2), code('FORBIDDEN'));
  const ok = await br.confirmMovement(m.id, 'seen on both statements', ADM); assert.equal(ok.status, 'CONFIRMED'); await assert.rejects(br.rejectMovement(m.id, 'changed my mind', ADM2), code('ALREADY_DECIDED'));
  assert.equal((await e.get('SELECT COUNT(*) c FROM ledger')).c, before); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('B8. statements, lines and movements cannot be edited or deleted', async () => {
  const { e, br, pay, adv, now } = await make(); await pay(100); adv(1000); const r = await br.recordReconciliation(stm('100', '0', { asOf: now() }), FIN);
  await assert.rejects(e.run('UPDATE bank_reconciliations SET statements_total_minor = 1'), /never edited/); await assert.rejects(e.run('UPDATE bank_reconciliations SET status=?', 'RESOLVED'), /never edited/);   // a MATCHED record cannot be turned into anything else
  await assert.rejects(e.run('DELETE FROM bank_reconciliations'), /never deleted|FOREIGN KEY|foreign key/); await assert.rejects(e.run('UPDATE bank_recon_lines SET statement_minor = 1'), /append-only/); await assert.rejects(e.run('DELETE FROM bank_recon_lines'), /append-only/);
  const m = await br.recordMovement({ fromBank: 'COLLECTION_1', toBank: 'PAYOUT_1', amount: '5', bankReference: 'TRF-0042', idemKey: 'move-edit-0001' }, FIN);
  await assert.rejects(e.run('UPDATE bank_movements SET amount_minor = 999999 WHERE id=?', m.id), /never edited/); await assert.rejects(e.run('DELETE FROM bank_movements'), /never deleted/);
  assert.ok(r.ref);
});
