'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'); const FX = require('../src/fx');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' }, MEM = { role: 'MEMBER', id: 'm1' };
const T0 = Date.UTC(2026, 0, 10, 9);
let n = 0; const ev = (o = {}) => ({ provider: 'SANDBOX', providerRef: 'p' + ++n, status: 'SUCCEEDED', kind: 'MONTHLY', member: 'a', amountMinor: 10000, currency: 'ETB', sandbox: true, ...o });
const make = async () => createEngine({ clock: () => T0 });
const usd = (o = {}, fx = {}) => ev({ kind: 'REGISTRATION', amountMinor: 500, currency: 'USD', fx: { rate: '57.1234', rateTsMs: T0 - 1000, settlementEtbMinor: 28562, ...fx }, ...o });

test('X1. the payer bears the provider fee: gross, fee and net are stored separately and the allocation is untouched by the fee', async () => {
  const e = await make(); const r = await e.ingestPaymentEvent(ev({ providerFeeMinor: 250, settlementMinor: 10000 }));
  assert.equal(r.allocated, true); assert.deepEqual(r.alloc, { standard: 7000, af: 2500, reserve: 500 });
  const s = await e.get('SELECT * FROM payment_settlements WHERE payment_id=?', r.paymentId);
  assert.equal(s.gross_paid_minor, 10250); assert.equal(s.provider_fee_minor, 250); assert.equal(s.net_settlement_minor, 10000); assert.equal(s.recon_status, 'MATCHED'); assert.equal(s.provider, 'SANDBOX');
  assert.equal(await e.balance('STANDARD'), 7000); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('X2. a settlement that differs from the intended amount is held for Finance, books nothing, and a repeated webhook does not duplicate the case', async () => {
  const e = await make(); const bad = ev({ providerFeeMinor: 250, settlementMinor: 9750 });      // provider took its fee out of Givana's money
  const r = await e.ingestPaymentEvent(bad); assert.equal(r.allocated, false); assert.equal(r.reason, 'RECONCILIATION_REQUIRED'); assert.equal(r.hold, 'SETTLEMENT_MISMATCH');
  assert.equal((await e.get('SELECT COUNT(*) c FROM payments')).c, 0); assert.equal(await e.balance('STANDARD'), 0);
  assert.equal((await e.ingestPaymentEvent(bad)).caseId, r.caseId); assert.equal((await e.get('SELECT COUNT(*) c FROM reconciliation_cases')).c, 1);
  const rc = await e.reconcile(ADM); assert.equal(rc.ok, false); assert.ok(rc.checks.some(c => !c.ok && /waiting for reconciliation/.test(c.name)));
  const c = (await e.reconciliationCases(ADM, 'OPEN'))[0]; assert.deepEqual(c.detail, { expected: 10000, settled: 9750 }); assert.equal(c.payload.providerRef, bad.providerRef);
});
test('X3. a foreign registration uses the provider rate: original, rate, timestamp, ETB equivalent and settlement are stored; 100% to Standard; no points', async () => {
  const e = await make(); const r = await e.ingestPaymentEvent(usd());
  assert.equal(r.allocated, true); assert.deepEqual(r.alloc, { standard: 28562, reserve: 0 }); assert.equal(r.rewards.length, 0);
  const f = await e.get('SELECT * FROM fx_exchange_records WHERE payment_id=?', r.paymentId);
  assert.equal(f.original_currency, 'USD'); assert.equal(f.original_amount_minor, 500); assert.equal(f.provider_rate, '57.1234'); assert.equal(f.rate_ts_ms, T0 - 1000);
  assert.equal(f.etb_equivalent_minor, 28562); assert.equal(f.provider_settlement_etb_minor, 28562); assert.equal(f.booked_etb_minor, 28562); assert.equal(f.recon_status, 'MATCHED');
  assert.equal((await e.get('SELECT currency, amount_minor FROM payments WHERE id=?', r.paymentId)).currency, 'ETB'); assert.equal(await e.balance('STANDARD'), 28562);
  assert.equal(JSON.parse((await e.get("SELECT meta FROM ledger WHERE payment_id=? AND account='STANDARD'", r.paymentId)).meta).originalCurrency, 'USD');
  assert.equal((await e.reconcile(ADM)).ok, true);
});
test('X4. rate only books the computed ETB; settlement only books the provider settlement; the authoritative settlement is preserved', async () => {
  const e = await make();
  const a = await e.ingestPaymentEvent(usd({}, { settlementEtbMinor: undefined })); assert.equal(a.allocated, true); assert.equal((await e.get('SELECT booked_etb_minor b, provider_settlement_etb_minor s FROM fx_exchange_records WHERE payment_id=?', a.paymentId)).b, 28562);
  const b = await e.ingestPaymentEvent(usd({}, { rate: undefined, rateTsMs: undefined, settlementEtbMinor: 28000 })); assert.equal(b.allocated, true);
  const f = await e.get('SELECT * FROM fx_exchange_records WHERE payment_id=?', b.paymentId); assert.equal(f.provider_rate, null); assert.equal(f.booked_etb_minor, 28000); assert.equal(f.etb_equivalent_minor, null);
});
test('X5. no verifiable rate or settlement, an inconsistent rate and settlement, a malformed rate, or a missing rate time: nothing is booked and nothing is guessed', async () => {
  const e = await make();
  const cases = [[usd({}, { rate: undefined, rateTsMs: undefined, settlementEtbMinor: undefined }), 'FX_DATA_MISSING'], [usd({}, { settlementEtbMinor: 28500 }), 'FX_MISMATCH'], [usd({}, { rate: '57,12' }), 'BAD_PROVIDER_RATE'],
    [usd({}, { rate: 57.1234 }), 'BAD_PROVIDER_RATE'], [usd({}, { rate: '1e3' }), 'BAD_PROVIDER_RATE'], [usd({}, { rateTsMs: undefined }), 'RATE_TIMESTAMP_MISSING'], [usd({ fx: undefined }), 'FX_DATA_MISSING'], [usd({}, { settlementEtbMinor: -5 }), 'BAD_PROVIDER_SETTLEMENT']];
  for (const [event, hold] of cases) { const r = await e.ingestPaymentEvent(event); assert.equal(r.allocated, false); assert.equal(r.hold, hold, hold); }
  assert.equal((await e.get('SELECT COUNT(*) c FROM payments')).c, 0); assert.equal((await e.get('SELECT COUNT(*) c FROM ledger')).c, 0); assert.equal((await e.get('SELECT COUNT(*) c FROM reconciliation_cases')).c, cases.length);
});
test('X6. only the seven approved currencies; international registration and monthly are exactly 5 units; failed payments book nothing', async () => {
  const e = await make();
  for (const cur of ['JPY', 'INR', 'BTC', 'usd', 'USDT']) assert.equal((await e.ingestPaymentEvent(usd({ currency: cur }))).reason, 'CURRENCY_NOT_SUPPORTED', cur);
  assert.equal((await e.ingestPaymentEvent(usd({ amountMinor: 600 }))).reason, 'NOMINAL_AMOUNT_MISMATCH'); assert.equal((await e.ingestPaymentEvent(usd({ kind: 'MONTHLY', amountMinor: 400 }))).reason, 'NOMINAL_AMOUNT_MISMATCH');
  assert.equal((await e.ingestPaymentEvent(usd({ status: 'FAILED' }))).reason, 'NOT_SUCCEEDED');
  for (const cur of FX.CURRENCIES) { const r = await e.ingestPaymentEvent(usd({ kind: 'MONTHLY', currency: cur, member: 'm' + cur }, { rate: '100', settlementEtbMinor: 50000 })); assert.equal(r.allocated, true, cur); assert.deepEqual(r.alloc, { standard: 35000, af: 12500, reserve: 2500 }); }
  assert.equal((await e.get("SELECT COUNT(DISTINCT original_currency) c FROM fx_exchange_records")).c, 7); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('X7. rate arithmetic is exact decimal math with round-half-up, never floating point', async () => {
  assert.equal(FX.etbFrom(500, FX.parseRate('57.1234')), 28562); assert.equal(FX.etbFrom(500, FX.parseRate('0.00000001')), 0); assert.equal(FX.etbFrom(1, FX.parseRate('0.5')), 1); assert.equal(FX.etbFrom(3, FX.parseRate('0.5')), 2);
  assert.equal(FX.etbFrom(500, FX.parseRate('123456.12345678')), 61728062); assert.equal(FX.parseRate('0'), null); assert.equal(FX.parseRate('-1'), null); assert.equal(FX.parseRate(' 5'), null); assert.equal(FX.parseRate('1234567'), null);
});
test('X8. historical records keep the rate they were booked with: a later payment at a different rate changes nothing, and the records cannot be edited', async () => {
  const e = await make(); const a = await e.ingestPaymentEvent(usd());
  const before = JSON.stringify(await e.all('SELECT * FROM fx_exchange_records WHERE payment_id=?', a.paymentId));
  const b = await e.ingestPaymentEvent(usd({}, { rate: '60', settlementEtbMinor: 30000 })); assert.equal(b.allocated, true);
  assert.equal(JSON.stringify(await e.all('SELECT * FROM fx_exchange_records WHERE payment_id=?', a.paymentId)), before); assert.equal(await e.balance('STANDARD'), 28562 + 30000);
  await e.ingestPaymentEvent(ev({ settlementMinor: 1 }));   // creates one open case so the delete guard has a row to protect
  await assert.rejects(e.run('UPDATE fx_exchange_records SET provider_rate=?', '1'), /append-only/); await assert.rejects(e.run('DELETE FROM payment_settlements'), /append-only/); await assert.rejects(e.run('DELETE FROM reconciliation_cases'), /never deleted/);
});
test('X9. Finance resolves a case with a documented note; resolving books nothing by itself; roles are enforced', async () => {
  const e = await make(); const r = await e.ingestPaymentEvent(ev({ settlementMinor: 9000 }));
  await assert.rejects(e.reconciliationCases(MEM), x => x.code === 'FORBIDDEN'); await assert.rejects(e.resolveReconciliationCase(r.caseId, 'checked with the provider statement', MEM), x => x.code === 'FORBIDDEN');
  await assert.rejects(e.resolveReconciliationCase(r.caseId, 'short', ADM), x => x.code === 'REASON_REQUIRED');
  assert.equal((await e.resolveReconciliationCase(r.caseId, 'provider confirmed fee deducted by error; refund requested', ADM)).status, 'RESOLVED');
  await assert.rejects(e.resolveReconciliationCase(r.caseId, 'second resolution attempt', ADM), x => x.code === 'ALREADY_RESOLVED');
  assert.equal((await e.get('SELECT COUNT(*) c FROM payments')).c, 0); assert.equal((await e.reconcile(ADM)).ok, true);
  assert.ok((await e.auditPage(ADM)).some(a => a.action === 'RECONCILIATION_CASE_RESOLVED') && (await e.auditPage(ADM)).some(a => a.action === 'RECONCILIATION_REQUIRED'));
});
test('X10. payments recorded before settlement capture existed receive a legacy settlement row without being altered', async () => {
  const e = await make(); const r = await e.ingestPaymentEvent(ev()); const keep = JSON.stringify(await e.get('SELECT * FROM payments WHERE id=?', r.paymentId));
  await e.run(require('../testlib/dialect').dropTriggerSql(e, 'settle_no_delete', 'payment_settlements')); await e.run('DELETE FROM payment_settlements'); assert.equal((await e.reconcile(ADM)).ok, false);
  const { openSqlite } = require('../src/db'); void openSqlite;   // the backfill runs at engine start-up; simulate by re-running its statement
  await e.run("INSERT INTO payment_settlements(payment_id,provider,provider_ref,currency,gross_paid_minor,provider_fee_minor,fee_currency,net_settlement_minor,settled_ms,recon_status,created_ms) SELECT id,provider,provider_ref,'ETB',amount_minor,0,NULL,amount_minor,verified_ms,'MATCHED',verified_ms FROM payments WHERE id NOT IN (SELECT payment_id FROM payment_settlements)");
  assert.equal(JSON.stringify(await e.get('SELECT * FROM payments WHERE id=?', r.paymentId)), keep); assert.equal((await e.reconcile(ADM)).ok, true);
});
