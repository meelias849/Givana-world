'use strict';
const { mapA, filterA } = require('../src/aseq');
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os'), fs = require('node:fs'), path = require('node:path');
const { createEngine } = require('../src/engine');
const { attachBenefits } = require('../src/benefits');
const { buildServer } = require('../src/app');
const { signToken } = require('../src/auth');

const MS = (y, mo, d, h = 12, mi = 0, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s);   // UTC; Addis Ababa local time is UTC+3
const ETB = n => n * 100;
const SYS = { role: 'SYSTEM', id: 'sys' }, OFF = { role: 'EDIR_OFFICER', id: 'off1' }, OFF2 = { role: 'EDIR_OFFICER', id: 'off2' }, ADM = { role: 'ADMIN', id: 'adm1' }, ADM2 = { role: 'ADMIN', id: 'adm2' },
  SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, SUP2 = { role: 'SUPER_ADMIN', id: 'sup2' }, FIN = { role: 'FINANCE', id: 'fin1' }, HON = { role: 'HONOR_REVIEWER', id: 'hon1' }, SPN = { role: 'SPONSOR', id: 'sp1' };
const mem = id => ({ role: 'MEMBER', id });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(24, 7)]), PDF = Buffer.from('%PDF-1.4 sample');
const rejects = async (fn, code) => await assert.rejects(async () => fn(), e => e.code === code, 'expected ' + code);
let n = 0;
async function make(startMs = MS(2026, 1, 5)) {
  let t = startMs; const e = await createEngine({ clock: () => t++ });
  const b = await attachBenefits(e, { storageDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gv-')) });
  e.set = ms => { t = ms; }; return { e, b };
}
const pay = async (e, member, ms, kind = 'MONTHLY', amt = 100, status = 'SUCCEEDED', ref) => { e.set(ms); return await e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: ref || 'p' + (++n), status, kind, member, amountMinor: ETB(amt), currency: 'ETB', sandbox: true }); };
const payMonths = async (e, member, y, m, count, day = 12) => { for (let i = 0; i < count; i++) { const d = new Date(Date.UTC(y, m - 1 + i, 1)); await pay(e, member, MS(d.getUTCFullYear(), d.getUTCMonth() + 1, day)); } };
const counter = async (b, id) => (await b.continuitySummary(id, ADM)).counter;
const status = async (b, id, p) => (await b.continuitySummary(id, ADM)).history.filter(h => !p || h.period === p);

// ================= Contribution continuity =================
test('C1. the first verified contribution starts the counter at 1, once', async () => {
  const { e, b } = await make(); const r = await pay(e, 'a', MS(2026, 1, 15));
  assert.equal(await counter(b, 'a'), 1); assert.equal((await b.continuitySummary('a', ADM)).firstPeriod, '2026-01');
  assert.equal((await e.get('SELECT counted FROM contribution_payments WHERE payment_id=?', r.paymentId)).counted, 1);
});
test('C2. duplicate payment events and a second payment in the same period never count twice', async () => {
  const { e, b } = await make(); e.set(MS(2026, 1, 15));
  const ev = { provider: 'CHAPA', providerRef: 'DUP1', status: 'SUCCEEDED', kind: 'MONTHLY', member: 'a', amountMinor: ETB(100), currency: 'ETB' };
  await e.ingestPaymentEvent(ev); assert.equal((await e.ingestPaymentEvent(ev)).duplicate, true); assert.equal(await counter(b, 'a'), 1);
  const r2 = await pay(e, 'a', MS(2026, 1, 20));                                    // genuine second payment in January
  assert.equal(r2.allocated, true); assert.equal(await counter(b, 'a'), 1);         // recorded in the ledger, not counted again
  assert.equal((await e.get('SELECT reason FROM contribution_payments WHERE payment_id=?', r2.paymentId)).reason, 'PERIOD_ALREADY_DECIDED');
});
test('C3. a missed month lowers a positive counter by one; the next payment raises it again (3 -> 2 -> 3)', async () => {
  const { e, b } = await make(); await payMonths(e, 'a', 2026, 1, 3);                     // Jan, Feb, Mar -> 3
  assert.equal(await counter(b, 'a'), 3);
  e.set(MS(2026, 5, 12)); await b.closeAllDue(SYS);                                // April deadline (May 10) has passed
  assert.equal(await counter(b, 'a'), 2); assert.equal((await status(b, 'a', '2026-04'))[0].event, 'MISSED');
  await pay(e, 'a', MS(2026, 5, 13)); assert.equal(await counter(b, 'a'), 3);            // May counts
});
test('C4. the counter never becomes negative and several missed months fall one period at a time', async () => {
  const { e, b } = await make(); await pay(e, 'a', MS(2026, 1, 12)); await payMonths(e, 'a', 2026, 2, 1);   // counter 2
  e.set(MS(2026, 9, 1)); await b.closeAllDue(SYS);                                  // Mar..Jul missed (Aug deadline Sep 10 not yet)
  const h = (await status(b, 'a')).filter(x => x.event === 'MISSED'); assert.equal(h.length, 5);
  assert.deepEqual(h.map(x => [x.prev, x.new]), [[2, 1], [1, 0], [0, 0], [0, 0], [0, 0]]);
  assert.equal(await counter(b, 'a'), 0);
  await pay(e, 'a', MS(2026, 9, 20)); assert.equal(await counter(b, 'a'), 1);             // zero -> one
});
test('C5. closing periods is idempotent', async () => {
  const { e, b } = await make(); await payMonths(e, 'a', 2026, 1, 2); e.set(MS(2026, 6, 1));
  const first = await b.closeAllDue(SYS), second = await b.closeAllDue(SYS); await assert.ok(first > 0); assert.equal(second, 0);
  assert.equal((await b.continuitySummary('a', ADM)).missedPeriods, first);
});
test('C6. a payment in the first 10 days of the next month counts for the previous month (February), exactly at the boundary', async () => {
  const { e, b } = await make(); await pay(e, 'a', MS(2026, 1, 12));
  const r = await pay(e, 'a', Date.UTC(2026, 2, 10, 20, 59, 59));                   // 10 March 23:59:59 local = last second of the window
  assert.equal(await counter(b, 'a'), 2); assert.equal((await e.get('SELECT period FROM contribution_payments WHERE payment_id=?', r.paymentId)).period, '2026-02');
  const { e: e2, b: b2 } = await make(); await pay(e2, 'a', MS(2026, 1, 12));
  const r2 = await pay(e2, 'a', Date.UTC(2026, 2, 10, 21, 0, 0));                   // 11 March 00:00:00 local = too late for February
  assert.equal((await e2.get('SELECT period FROM contribution_payments WHERE payment_id=?', r2.paymentId)).period, '2026-03');
  assert.equal((await b2.continuitySummary('a', ADM)).history.find(h => h.period === '2026-02').event, 'MISSED');
});
test('C7. a payment after the window never satisfies the missed month; it is still recorded in the ledger', async () => {
  const { e, b } = await make(); await pay(e, 'a', MS(2026, 1, 12));                       // counter 1, February is missed
  const late = await pay(e, 'a', MS(2026, 3, 15));
  const rows = (await e.all('SELECT period, status FROM contribution_periods WHERE member=? ORDER BY period', 'a'));
  assert.deepEqual(rows.map(r => ({ ...r })), [{ period: '2026-01', status: 'COUNTED' }, { period: '2026-02', status: 'MISSED' }, { period: '2026-03', status: 'COUNTED' }]);
  assert.equal(await counter(b, 'a'), 1);                                            // 1 -> 0 (Feb missed) -> 1 (March)
  assert.equal((await e.get('SELECT status FROM payments WHERE id=?', late.paymentId)).status, 'VERIFIED');
  await assert.ok((await e.get("SELECT COUNT(*) c FROM ledger WHERE payment_id=? AND type='ALLOCATION'", late.paymentId)).c > 0);
});
test('C8. an early payment inside the window counts for March when February is already counted', async () => {
  const { e, b } = await make(); await payMonths(e, 'a', 2026, 1, 2);                      // Jan, Feb counted
  const r = await pay(e, 'a', MS(2026, 3, 4)); assert.equal((await e.get('SELECT period FROM contribution_payments WHERE payment_id=?', r.paymentId)).period, '2026-03'); assert.equal(await counter(b, 'a'), 3);
});
test('C9. failed, pending and unverified payments never count', async () => {
  const { e, b } = await make(); for (const st of ['FAILED', 'PENDING', 'CANCELLED', 'UNVERIFIED']) await pay(e, 'a', MS(2026, 1, 12), 'MONTHLY', 100, st);
  assert.equal((await b.continuitySummary('a', ADM)).counter, 0); assert.equal((await e.get('SELECT COUNT(*) c FROM continuity')).c, 0);
});
test('C10. verified contributions are non-refundable; corrections need two different people and are audited', async () => {
  const { e, b } = await make(); const r = await pay(e, 'a', MS(2026, 1, 12)); await payMonths(e, 'a', 2026, 2, 1);
  await rejects(async () => await e.reversePayment(r.paymentId, 'please refund', ADM), 'CONTRIBUTION_NON_REFUNDABLE');
  const id = await b.proposeContinuityCorrection({ member: 'a', period: '2026-02', toStatus: 'MISSED', reason: 'payment processor error confirmed' }, ADM);
  await rejects(async () => await b.approveContinuityCorrection(id, ADM), 'FORBIDDEN');
  await rejects(async () => await b.proposeContinuityCorrection({ member: 'a', period: '2026-02', toStatus: 'MISSED', reason: 'x' }, mem('a')), 'FORBIDDEN');
  await b.approveContinuityCorrection(id, SUP); assert.equal(await counter(b, 'a'), 1);
  await assert.ok((await b.continuitySummary('a', ADM)).history.some(h => h.event === 'CORRECTION')); await assert.ok((await e.auditPage(ADM)).some(x => x.action === 'CONTINUITY_CORRECTION_APPROVED'));
  await assert.rejects(async () => e.run('UPDATE continuity_history SET new=99'), /append-only/);
});
test('C11. membership age is not continuity', async () => {
  const { e, b } = await make(MS(2028, 1, 5)); await b.registerMember({ member: 'old', registeredMs: MS(2026, 1, 1) }, SYS);
  const s = await b.continuitySummary('old', ADM); assert.equal(s.counter, 0); assert.equal(s.membershipStart, MS(2026, 1, 1));
  const el = await b.edirEligibility('old'); assert.equal(el.eligible, false); assert.equal(el.checks.membershipMonthsOk, true); await assert.ok(el.reasons.some(r => /continuity counter is 0/.test(r)));
  assert.equal(s.lifetimeVerifiedContributions.n, 0);
});

// ================= Edir =================
async function eligibleMember(ctx, id, { reg = MS(2026, 1, 1), people } = {}) {
  const { e, b } = ctx; await b.registerMember({ member: id, registeredMs: reg }, SYS); await payMonths(e, id, 2026, 1, 6);
  e.set(MS(2026, 7, 2));
  const ids = await b.submitFamilyRegistry({ member: id, records: people || [{ fullName: 'Almaz Bekele', relationship: 'MOTHER', dob: '1950-02-03' }, { fullName: 'Kebede Alemu', relationship: 'FATHER' }, { fullName: 'Sara Tadesse', relationship: 'SPOUSE', linkedMember: id + '_spouse' }, { fullName: 'Dawit Alemu', relationship: 'BROTHER' }] }, mem(id));
  await mapA(ids, async i => await b.verifyFamilyRecord(i, 'VERIFIED', null, OFF)); e.set(MS(2026, 7, 15)); return ids;
}
async function familyClaim(ctx, id, fid, { key = 'k' + (++n), verify = true } = {}) {
  const { b } = ctx; const ev = await b.uploadEvidence({ ownerMember: id, kind: 'DEATH', bytes: PDF }, mem(id));
  const d = await b.reportDeath({ subjectType: 'FAMILY', member: id, familyId: fid, dateOfDeathMs: MS(2026, 7, 10), evidenceIds: [ev] }, mem(id));
  if (verify) await b.verifyDeath(d, 'VERIFIED', null, OFF);
  const c = await b.submitClaim({ member: id, subjectType: 'FAMILY', familyId: fid, deathReportId: d, idemKey: key }, mem(id)); return { d, ...c };
}
const fund = async (e, etb = 50000) => await pay(e, null, MS(2026, 7, 16), 'SPONSOR', etb);
const payEv = async (b, id) => await b.uploadEvidence({ ownerMember: id, kind: 'PAYMENT', bytes: PDF }, FIN);

test('E1. less than six months of membership blocks the claim workflow (age and counter are separate checks)', async () => {
  const ctx = await make(); const { b, e } = ctx; await b.registerMember({ member: 'young', registeredMs: MS(2026, 6, 1) }, SYS); await payMonths(e, 'young', 2026, 6, 6); e.set(MS(2026, 11, 20));
  const ids = await b.submitFamilyRegistry({ member: 'young', records: [{ fullName: 'Mother', relationship: 'MOTHER' }] }, mem('young')); await b.verifyFamilyRecord(ids[0], 'VERIFIED', null, OFF);
  const ev = await b.uploadEvidence({ ownerMember: 'young', kind: 'DEATH', bytes: PDF }, mem('young'));
  const d = await b.reportDeath({ subjectType: 'FAMILY', member: 'young', familyId: ids[0], dateOfDeathMs: MS(2026, 11, 10), evidenceIds: [ev] }, mem('young'));
  assert.equal((await b.edirEligibility('young')).checks.continuityCounter, 6);
  await assert.rejects(async () => await b.submitClaim({ member: 'young', subjectType: 'FAMILY', familyId: ids[0], deathReportId: d, idemKey: 'y1' }, mem('young')), e2 => e2.code === 'NOT_ELIGIBLE' && e2.reasons.some(r => /less than 6 months/.test(r)));
});
test('E2. six months of age is not enough without a continuity counter of six', async () => {
  const ctx = await make(); const { b, e } = ctx; await b.registerMember({ member: 'low', registeredMs: MS(2026, 1, 1) }, SYS); await payMonths(e, 'low', 2026, 1, 3); e.set(MS(2026, 7, 15));
  const el = await b.edirEligibility('low'); assert.equal(el.checks.membershipMonthsOk, true); assert.equal(el.eligible, false); await assert.ok(el.reasons.some(r => /counter is/.test(r)));
});
test('E3. without a verified family registry nobody can claim', async () => {
  const ctx = await make(); const { b, e } = ctx; await b.registerMember({ member: 'nf', registeredMs: MS(2026, 1, 1) }, SYS); await payMonths(e, 'nf', 2026, 1, 6); e.set(MS(2026, 7, 15));
  await assert.ok((await b.edirEligibility('nf')).reasons.some(r => /Family information required/.test(r)));
  assert.equal((await b.overview('nf', mem('nf'))).edir.status, 'FAMILY_INFORMATION_REQUIRED');
  const ids = await b.submitFamilyRegistry({ member: 'nf', records: [{ fullName: 'M', relationship: 'MOTHER' }] }, mem('nf')); assert.equal((await b.overview('nf', mem('nf'))).edir.status, 'AWAITING_VERIFICATION');
  await b.verifyFamilyRecord(ids[0], 'VERIFIED', null, OFF); assert.equal((await b.overview('nf', mem('nf'))).edir.status, 'ELIGIBLE_TO_APPLY');
});
test('E4. only approved family members qualify', async () => {
  const ctx = await make(); const { b } = ctx; const ids = await eligibleMember(ctx, 'm1');
  const extra = await b.requestFamilyAddition({ member: 'm1', person: { fullName: 'Pending Person', relationship: 'SISTER' }, reason: 'My sister was reunited with the family recently and needs to be covered.' }, mem('m1'));
  const fid = await b.decideFamilyAddition(extra, true, 'documents seen', ADM);                       // approved but still unverified by an Edir Officer
  const ev = await b.uploadEvidence({ ownerMember: 'm1', kind: 'DEATH', bytes: PDF }, mem('m1'));
  const d = await b.reportDeath({ subjectType: 'FAMILY', member: 'm1', familyId: fid, dateOfDeathMs: MS(2026, 7, 10), evidenceIds: [ev] }, mem('m1'));
  await assert.rejects(async () => await b.submitClaim({ member: 'm1', subjectType: 'FAMILY', familyId: fid, deathReportId: d, idemKey: 'q1' }, mem('m1')), e => e.code === 'NOT_ELIGIBLE' && e.reasons.some(r => /not approved and verified/.test(r)));
});
test('E5. the family-size limit (5) is enforced on the server; pending requests count; the Super Admin can change it', async () => {
  const { b, e } = await make(); await b.registerMember({ member: 'big', registeredMs: MS(2026, 1, 1) }, SYS); const six = [...Array(6)].map((_, i) => ({ fullName: 'P' + i, relationship: 'CHILD' }));
  await rejects(async () => await b.submitFamilyRegistry({ member: 'big', records: six }, mem('big')), 'FAMILY_LIMIT_REACHED');
  const ids = await b.submitFamilyRegistry({ member: 'big', records: six.slice(0, 5) }, mem('big')); await mapA(ids, async i => await b.verifyFamilyRecord(i, 'VERIFIED', null, OFF));
  await rejects(async () => await b.requestFamilyAddition({ member: 'big', person: { fullName: 'X', relationship: 'CHILD' }, reason: 'A very convincing reason that is long enough to pass.' }, mem('big')), 'FAMILY_LIMIT_REACHED');
  await rejects(async () => await b.setPolicy('FAMILY', { max: 6, extraRelationships: [], countsPendingAgainstLimit: true }, null, 'raise', ADM), 'FORBIDDEN');
  await b.setPolicy('FAMILY', { max: 6, extraRelationships: [], countsPendingAgainstLimit: true }, e.clock(), 'organization decision', SUP);
  const a1 = await b.requestFamilyAddition({ member: 'big', person: { fullName: 'X', relationship: 'CHILD' }, reason: 'A very convincing reason that is long enough to pass.' }, mem('big'));
  await rejects(async () => await b.requestFamilyAddition({ member: 'big', person: { fullName: 'Y', relationship: 'CHILD' }, reason: 'A very convincing reason that is long enough to pass.' }, mem('big')), 'FAMILY_LIMIT_REACHED');   // the pending request holds the 6th slot
  await b.grantFamilyException({ member: 'big', extra: 1, reason: 'twins' }, SUP); await assert.ok((await b.requestFamilyAddition({ member: 'big', person: { fullName: 'Y', relationship: 'CHILD' }, reason: 'A very convincing reason that is long enough to pass.' }, mem('big'))) > a1);
  await rejects(async () => await b.grantFamilyException({ member: 'big', extra: 1, reason: 'x' }, ADM), 'FORBIDDEN');
});
test('E6. family additions: reason required, a different Admin decides, the new record still needs verification', async () => {
  const ctx = await make(); const { b } = ctx; await eligibleMember(ctx, 'm2', { people: [{ fullName: 'Mom', relationship: 'MOTHER' }] });
  await rejects(async () => await b.requestFamilyAddition({ member: 'm2', person: { fullName: 'Kid', relationship: 'CHILD' }, reason: 'short' }, mem('m2')), 'REASON_REQUIRED');
  const id = await b.requestFamilyAddition({ member: 'm2', person: { fullName: 'Kid', relationship: 'CHILD' }, reason: 'Our daughter was born last month and must be added to the registry.' }, mem('m2'));
  await rejects(async () => await b.decideFamilyAddition(id, true, 'ok', mem('m2')), 'FORBIDDEN');
  await rejects(async () => await b.decideFamilyAddition(id, true, 'ok', { role: 'ADMIN', id: 'm2' }), 'SEPARATION_OF_DUTIES');
  const fid = await b.decideFamilyAddition(id, true, 'birth certificate checked', ADM);
  assert.equal((await b.getFamily('m2', ADM)).records.find(r => r.id === fid).status, 'PENDING'); await b.verifyFamilyRecord(fid, 'VERIFIED', null, OFF); assert.equal((await b.getFamily('m2', ADM)).records.find(r => r.id === fid).status, 'VERIFIED');
  await assert.ok((await b.getFamily('m2', mem('m2'))).additions.length === 1);
});
test('E7. an unverified death report cannot move a claim forward or trigger payment', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'm3'); await fund(e);
  const c = await familyClaim(ctx, 'm3', ids[0], { verify: false });
  await rejects(async () => await b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF), 'DEATH_NOT_VERIFIED'); await rejects(async () => await b.approveClaim(c.claimId, { reason: 'ok' }, ADM), 'BAD_STATE');
  await rejects(async () => await b.confirmPayment(c.claimId, { method: 'BANK', reference: 'R', evidenceId: await payEv(b, 'm3') }, FIN), 'BAD_STATE');
  await rejects(async () => await b.verifyDeath(c.d, 'VERIFIED', null, { role: 'EDIR_OFFICER', id: 'm3' }), 'SEPARATION_OF_DUTIES');
});
test('E8. a verified death locks the family record (no edits, never deleted); the original is preserved', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'm4'); await familyClaim(ctx, 'm4', ids[0]);
  const rec = (await b.getFamily('m4', mem('m4'))).records.find(r => r.id === ids[0]); assert.equal(rec.lifeStatus, 'DECEASED'); assert.equal(rec.fullName, 'Almaz Bekele');
  await rejects(async () => await b.updateFamilyRecord(ids[0], { fullName: 'Someone Else' }, mem('m4')), 'RECORD_LOCKED');
  await assert.rejects(async () => e.run('DELETE FROM family_records'), /never deleted/);
  await assert.ok((await e.get("SELECT COUNT(*) c FROM family_history WHERE family_id=? AND event='DECEASED_VERIFIED'", ids[0])).c === 1);
});
test('E9. full workflow: submit -> verify -> approve -> payment pending -> paid -> closed, with amount and policy version recorded', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'm5'); await fund(e);
  const c = await familyClaim(ctx, 'm5', ids[0]); assert.equal((await b.getClaim(c.claimId, mem('m5'))).status, 'SUBMITTED');
  await b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF); assert.equal((await b.getClaim(c.claimId, ADM)).status, 'UNDER_REVIEW');
  const ap = await b.approveClaim(c.claimId, { reason: 'documents complete' }, ADM); assert.equal(ap.amountMinor, ETB(6000));       // mother: ETB 6,000
  const cl = await b.getClaim(c.claimId, ADM); assert.equal(cl.status, 'PAYMENT_PENDING'); assert.equal(cl.policyVersionId, ap.policyVersionId);
  assert.deepEqual(cl.history.map(h => h.to_status), ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'PAYMENT_PENDING']);
  const before = (await e.balances(ADM)).STANDARD;
  const paid = await b.confirmPayment(c.claimId, { method: 'BANK', reference: 'CBE-123', evidenceId: await payEv(b, 'm5'), payee: 'm5' }, FIN); assert.equal(paid.status, 'PAID');
  assert.equal((await e.balances(ADM)).STANDARD, before - ETB(6000)); assert.equal((await e.balances(ADM)).EDIR_DISBURSED, ETB(6000)); assert.equal((await e.reconcile(ADM)).ok, true);
  assert.equal((await b.getClaim(c.claimId, ADM)).missionStatus, 'IN_PROGRESS');                    // paid is not the same as mission accomplished
  await b.closeClaim(c.claimId, ADM); const fin = await b.getClaim(c.claimId, ADM); assert.equal(fin.status, 'CLOSED'); assert.equal(fin.missionStatus, 'MISSION_ACCOMPLISHED');
});
test('E10. support amounts are configurable and versioned; approved claims keep their amount', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'm6'); await fund(e);
  const c1 = await familyClaim(ctx, 'm6', ids[0]); await b.verifyClaim(c1.claimId, { relationshipVerified: true }, OFF); const a1 = await b.approveClaim(c1.claimId, { reason: 'ok' }, ADM);
  const pol = JSON.parse(JSON.stringify(await b.policy('EDIR'))); pol.amounts.BROTHER = ETB(3500); pol.amounts.FATHER = ETB(7000); await b.setPolicy('EDIR', pol, e.clock(), 'annual review', SUP);
  assert.equal((await b.getClaim(c1.claimId, ADM)).amountMinor, ETB(6000));                         // unchanged
  const c2 = await familyClaim(ctx, 'm6', ids[3]); await b.verifyClaim(c2.claimId, { relationshipVerified: true }, OFF); const a2 = await b.approveClaim(c2.claimId, { reason: 'ok' }, ADM);
  assert.equal(a2.amountMinor, ETB(3500)); await assert.ok(a2.policyVersionId > a1.policyVersionId);
  await rejects(async () => await b.setPolicy('EDIR', pol, null, 'x', ADM), 'FORBIDDEN'); await assert.rejects(async () => e.run('UPDATE policy_versions SET data=1'), /immutable/);
  assert.deepEqual(await mapA(['MEMBER', 'MOTHER', 'SISTER'], async k => (await b.policy('EDIR')).amounts[k]), [ETB(10000), ETB(6000), ETB(3000)]);
});
test('E11. duplicate claims and duplicate disbursements are impossible', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'm7'); await fund(e);
  const ev = await b.uploadEvidence({ ownerMember: 'm7', kind: 'DEATH', bytes: PDF }, mem('m7')); const d = await b.reportDeath({ subjectType: 'FAMILY', member: 'm7', familyId: ids[0], dateOfDeathMs: MS(2026, 7, 10), evidenceIds: [ev] }, mem('m7')); await b.verifyDeath(d, 'VERIFIED', null, OFF);
  const c = await b.submitClaim({ member: 'm7', subjectType: 'FAMILY', familyId: ids[0], deathReportId: d, idemKey: 'same' }, mem('m7'));
  assert.equal((await b.submitClaim({ member: 'm7', subjectType: 'FAMILY', familyId: ids[0], deathReportId: d, idemKey: 'same' }, mem('m7'))).duplicate, true);        // replayed request
  await rejects(async () => await b.submitClaim({ member: 'm7', subjectType: 'FAMILY', familyId: ids[0], deathReportId: d, idemKey: 'other' }, mem('m7')), 'DUPLICATE_CLAIM');       // new request, same event
  await b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF); await b.approveClaim(c.claimId, { reason: 'ok' }, ADM);
  const args = { method: 'BANK', reference: 'R1', evidenceId: await payEv(b, 'm7') }; await b.confirmPayment(c.claimId, args, FIN); assert.equal((await b.confirmPayment(c.claimId, args, FIN)).duplicate, true);
  assert.equal((await e.get('SELECT COUNT(*) c FROM edir_disbursements')).c, 1); assert.equal((await e.get("SELECT COUNT(*) c FROM ledger WHERE type='EDIR_DISBURSEMENT' AND account='EDIR_DISBURSED'")).c, 1);
});
test('E12. insufficient Standard Account funds: the claim stays PAYMENT_PENDING and nothing is recorded as paid', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'm8');           // Standard holds only 6 x 70 ETB
  const c = await familyClaim(ctx, 'm8', ids[0]); await b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF); await b.approveClaim(c.claimId, { reason: 'ok' }, ADM);
  const fs1 = await b.fundingStatus(c.claimId, FIN); assert.equal(fs1.sufficient, false);
  await rejects(async () => await b.confirmPayment(c.claimId, { method: 'CASH', reference: 'R', evidenceId: await payEv(b, 'm8') }, FIN), 'INSUFFICIENT_FUNDS');
  assert.equal((await b.getClaim(c.claimId, ADM)).status, 'PAYMENT_PENDING'); assert.equal((await e.get('SELECT COUNT(*) c FROM edir_disbursements')).c, 0); assert.equal((await e.balances(ADM)).EDIR_DISBURSED, 0);
  await fund(e, 10000); assert.equal((await b.fundingStatus(c.claimId, FIN)).sufficient, true); assert.equal((await b.confirmPayment(c.claimId, { method: 'CASH', reference: 'R', evidenceId: await payEv(b, 'm8') }, FIN)).status, 'PAID');
  assert.equal((await e.balances(ADM)).REWARD_RESERVE >= 0 && (await e.balances(ADM)).REWARD_AF_POOL >= 0, true);          // Reward Account and Reserve were never touched by Edir
});
test('E13. payment confirmation needs a reference, evidence and a supported method; wallet transfer is not enabled', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'm9'); await fund(e); const c = await familyClaim(ctx, 'm9', ids[0]); await b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF); await b.approveClaim(c.claimId, { reason: 'ok' }, ADM);
  const ev = await payEv(b, 'm9');
  await rejects(async () => await b.confirmPayment(c.claimId, { method: 'BANK', reference: '', evidenceId: ev }, FIN), 'REFERENCE_REQUIRED'); await rejects(async () => await b.confirmPayment(c.claimId, { method: 'BANK', reference: 'R' }, FIN), 'EVIDENCE_REQUIRED');
  await rejects(async () => await b.confirmPayment(c.claimId, { method: 'BITCOIN', reference: 'R', evidenceId: ev }, FIN), 'BAD_METHOD'); await rejects(async () => await b.confirmPayment(c.claimId, { method: 'WALLET_TRANSFER', reference: 'R', evidenceId: ev }, FIN), 'NOT_SUPPORTED');
  assert.equal((await b.getClaim(c.claimId, ADM)).status, 'PAYMENT_PENDING');
});
test('E14. separation of duties: nobody approves, verifies or pays their own claim or two steps of the same claim', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'm10'); await fund(e); const c = await familyClaim(ctx, 'm10', ids[0]);
  await rejects(async () => await b.verifyClaim(c.claimId, { relationshipVerified: true }, mem('m10')), 'FORBIDDEN');
  await rejects(async () => await b.verifyClaim(c.claimId, { relationshipVerified: true }, { role: 'EDIR_OFFICER', id: 'm10' }), 'SEPARATION_OF_DUTIES');
  await b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF);
  await rejects(async () => await b.approveClaim(c.claimId, { reason: 'ok' }, mem('m10')), 'FORBIDDEN'); await rejects(async () => await b.approveClaim(c.claimId, { reason: 'ok' }, OFF), 'FORBIDDEN');
  await rejects(async () => await b.approveClaim(c.claimId, { reason: 'ok' }, { role: 'ADMIN', id: 'm10' }), 'SEPARATION_OF_DUTIES'); await rejects(async () => await b.approveClaim(c.claimId, { reason: 'ok' }, { role: 'ADMIN', id: 'off1' }), 'SEPARATION_OF_DUTIES');
  await b.approveClaim(c.claimId, { reason: 'ok' }, ADM); const ev = await payEv(b, 'm10'); const args = { method: 'BANK', reference: 'R', evidenceId: ev };
  await rejects(async () => await b.confirmPayment(c.claimId, args, SUP), 'FORBIDDEN'); await rejects(async () => await b.confirmPayment(c.claimId, args, ADM), 'FORBIDDEN'); await rejects(async () => await b.confirmPayment(c.claimId, args, mem('m10')), 'FORBIDDEN');
  await rejects(async () => await b.confirmPayment(c.claimId, args, { role: 'FINANCE', id: 'adm1' }), 'SEPARATION_OF_DUTIES'); assert.equal((await b.confirmPayment(c.claimId, args, FIN)).status, 'PAID');
});
test('E15. rejecting a claim records the reason; a rejected claim can be resubmitted; relationship failure rejects it', async () => {
  const ctx = await make(); const { b } = ctx; const ids = await eligibleMember(ctx, 'm11'); const c = await familyClaim(ctx, 'm11', ids[0]);
  await b.verifyClaim(c.claimId, { relationshipVerified: false, note: 'documents do not match' }, OFF); assert.equal((await b.getClaim(c.claimId, ADM)).status, 'REJECTED'); assert.equal((await b.getClaim(c.claimId, ADM)).decisionReason, 'documents do not match');
  await assert.ok((await b.submitClaim({ member: 'm11', subjectType: 'FAMILY', familyId: ids[0], deathReportId: c.d, idemKey: 'again' }, mem('m11'))).claimId > c.claimId);
});

// ----- member death, beneficiary and account deactivation -----
async function memberDeath(ctx, id, { designate = true } = {}) {
  const { b } = ctx; const ids = await eligibleMember(ctx, id);
  if (designate) await b.designateBeneficiary({ member: id, familyId: ids[2] }, mem(id));          // the spouse, who is a Givana member (id_spouse)
  const heir = id + '_spouse', ev = designate ? (await b.uploadEvidence({ ownerMember: id, kind: 'DEATH', bytes: PDF }, mem(heir))) : (await b.uploadEvidence({ ownerMember: id, kind: 'DEATH', bytes: PDF }, OFF));
  const d = await b.reportDeath({ subjectType: 'MEMBER', member: id, dateOfDeathMs: MS(2026, 7, 12), evidenceIds: [ev] }, designate ? mem(heir) : ADM); await b.verifyDeath(d, 'VERIFIED', null, OFF);
  return { ids, heir, d };
}
test('M1. member death: designated beneficiary, ETB 10,000, account deactivated, claim still completes, data preserved', async () => {
  const ctx = await make(); const { e, b } = ctx; const { heir, d } = await memberDeath(ctx, 'dead1'); await fund(e);
  const cl = await b.submitClaim({ member: 'dead1', subjectType: 'MEMBER', deathReportId: d, idemKey: 'md1' }, mem(heir));
  await b.verifyClaim(cl.claimId, { relationshipVerified: true }, OFF);
  await rejects(async () => await b.deactivateDeceasedMember('dead1', d, mem('x')), 'FORBIDDEN'); await b.deactivateDeceasedMember('dead1', d, ADM);
  assert.equal((await b.getMember('dead1')).status, 'DEACTIVATED_DECEASED');
  await rejects(async () => await b.submitFamilyRegistry({ member: 'dead1', records: [{ fullName: 'x', relationship: 'CHILD' }] }, mem('dead1')), 'ACCOUNT_NOT_ACTIVE');
  await rejects(async () => await b.requestFamilyAddition({ member: 'dead1', person: { fullName: 'x', relationship: 'CHILD' }, reason: 'a long enough reason for the addition request' }, mem('dead1')), 'ACCOUNT_NOT_ACTIVE');
  const ap = await b.approveClaim(cl.claimId, { reason: 'verified' }, ADM); assert.equal(ap.amountMinor, ETB(10000));
  assert.equal((await b.getClaim(cl.claimId, ADM)).beneficiary.relationship, 'SPOUSE'); assert.equal((await b.getClaim(cl.claimId, ADM)).beneficiary.name, 'Sara Tadesse');
  await b.confirmPayment(cl.claimId, { method: 'BANK', reference: 'B1', evidenceId: await payEv(b, 'dead1'), payee: 'Sara Tadesse' }, FIN); await b.closeClaim(cl.claimId, ADM);
  assert.equal((await b.getClaim(cl.claimId, ADM)).status, 'CLOSED'); await assert.ok((await e.get('SELECT COUNT(*) c FROM payments WHERE member=?', 'dead1')).c >= 6); await assert.ok((await b.getFamily('dead1', ADM)).records.length === 4);
  await rejects(async () => await b.reactivateMember('dead1', 'mistake', ADM), 'CANNOT_REACTIVATE');
});
test('M2. a payment after the death is recorded in the ledger but never counted; the counter at the date of death is preserved', async () => {
  const ctx = await make(); const { e, b } = ctx; const { d } = await memberDeath(ctx, 'dead2'); await b.deactivateDeceasedMember('dead2', d, ADM);
  const r = await pay(e, 'dead2', MS(2026, 8, 3)); assert.equal(r.allocated, true); assert.equal((await e.get('SELECT reason FROM contribution_payments WHERE payment_id=?', r.paymentId)).reason, 'ACCOUNT_NOT_ACTIVE');
  e.set(MS(2027, 3, 1)); await b.closeAllDue(SYS); assert.equal(await b.counterAt('dead2', MS(2026, 7, 12)), 6);
});
test('M3. without a designated beneficiary nothing is invented: staff submit for administrative review and approval is blocked', async () => {
  const ctx = await make(); const { e, b } = ctx; const { d } = await memberDeath(ctx, 'dead3', { designate: false }); await fund(e);
  await rejects(async () => await b.submitClaim({ member: 'dead3', subjectType: 'MEMBER', deathReportId: d, idemKey: 'md3' }, SPN), 'FORBIDDEN');
  const cl = await b.submitClaim({ member: 'dead3', subjectType: 'MEMBER', deathReportId: d, idemKey: 'md3' }, ADM); await b.verifyClaim(cl.claimId, { relationshipVerified: true }, OFF);
  await rejects(async () => await b.approveClaim(cl.claimId, { reason: 'ok' }, ADM2), 'BENEFICIARY_REVIEW_REQUIRED'); assert.equal((await b.getClaim(cl.claimId, ADM)).status, 'UNDER_REVIEW');
});
test('M4. a Super Admin records the beneficiary decision; a deceased designated beneficiary is not accepted', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'dead4'); await fund(e);
  await b.designateBeneficiary({ member: 'dead4', familyId: ids[2] }, mem('dead4'));
  const ev = await b.uploadEvidence({ ownerMember: 'dead4', kind: 'DEATH', bytes: PDF }, mem('dead4')); const ds = await b.reportDeath({ subjectType: 'FAMILY', member: 'dead4', familyId: ids[2], dateOfDeathMs: MS(2026, 7, 11), evidenceIds: [ev] }, mem('dead4')); await b.verifyDeath(ds, 'VERIFIED', null, OFF);
  const ev2 = await b.uploadEvidence({ ownerMember: 'dead4', kind: 'DEATH', bytes: PDF }, OFF); const dm = await b.reportDeath({ subjectType: 'MEMBER', member: 'dead4', dateOfDeathMs: MS(2026, 7, 13), evidenceIds: [ev2] }, ADM); await b.verifyDeath(dm, 'VERIFIED', null, OFF);
  const cl = await b.submitClaim({ member: 'dead4', subjectType: 'MEMBER', deathReportId: dm, idemKey: 'md4' }, ADM); await b.verifyClaim(cl.claimId, { relationshipVerified: true }, OFF);
  await rejects(async () => await b.approveClaim(cl.claimId, { reason: 'ok' }, ADM2), 'BENEFICIARY_REVIEW_REQUIRED');
  await rejects(async () => await b.setBeneficiaryException(cl.claimId, { name: 'Heir', relationship: 'BROTHER', reason: 'court order' }, ADM2), 'FORBIDDEN');
  await b.setBeneficiaryException(cl.claimId, { name: 'Dawit Alemu', relationship: 'BROTHER', reason: 'family committee letter' }, SUP);
  assert.equal((await b.approveClaim(cl.claimId, { reason: 'ok' }, ADM2)).amountMinor, ETB(10000)); assert.equal((await b.getClaim(cl.claimId, ADM)).beneficiary.name, 'Dawit Alemu');
  await rejects(async () => await b.designateBeneficiary({ member: 'dead4', familyId: ids[2] }, mem('dead4')), 'BENEFICIARY_NOT_ELIGIBLE');
});

// ----- inactivity -----
test('I1. a zero counter alone never deactivates; three years of inactivity does, only by an Admin, and reactivation is Admin-only and audited', async () => {
  const { e, b } = await make(); await pay(e, 'idle', MS(2026, 1, 12)); e.set(MS(2026, 4, 1)); await b.closeAllDue(SYS);        // Feb, Mar missed -> counter 0 around 11 Mar 2026
  assert.equal(await counter(b, 'idle'), 0); assert.deepEqual(await b.inactivityCandidates(ADM), []);
  await rejects(async () => await b.deactivateInactive('idle', 'inactive', ADM), 'INACTIVITY_PERIOD_NOT_REACHED');
  e.set(MS(2029, 5, 1)); await b.closeAllDue(SYS); assert.deepEqual((await b.inactivityCandidates(ADM)).map(x => x.member), ['idle']);
  await rejects(async () => await b.deactivateInactive('idle', 'inactive 3 years', mem('idle')), 'FORBIDDEN'); await b.deactivateInactive('idle', 'inactive 3 years', ADM); assert.equal((await b.getMember('idle')).status, 'DEACTIVATED_INACTIVE');
  await rejects(async () => await b.reactivateMember('idle', 'returned', mem('idle')), 'FORBIDDEN'); await rejects(async () => await b.reactivateMember('idle', '', ADM), 'REASON_REQUIRED');
  await b.reactivateMember('idle', 'member returned and paid arrears', ADM); assert.equal((await b.getMember('idle')).status, 'ACTIVE');
  await assert.ok((await e.get("SELECT COUNT(*) c FROM payments WHERE member='idle'")).c === 1); await assert.ok((await e.auditPage(ADM)).some(a => a.action === 'MEMBER_REACTIVATED'));
  assert.deepEqual(await b.inactivityCandidates(ADM), []);                                       // the inactivity clock restarted
});
test('I2. an open Edir claim blocks inactivity deactivation; death and inactivity are different statuses', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'idle2'); const c = await familyClaim(ctx, 'idle2', ids[0]);
  e.set(MS(2031, 1, 1)); await b.closeAllDue(SYS); await rejects(async () => await b.deactivateInactive('idle2', 'x', ADM), 'OPEN_CLAIM'); await assert.ok(c.claimId);
});

// ================= Honor badges =================
async function achievement(b, member, type, dateMs, ev) { const id = await b.submitAchievement({ member, type, dateMs, description: 'verified', evidenceIds: [ev] }, mem(member)); await b.reviewAchievement(id, 'VERIFIED', null, HON); return id; }
const bev = async (b, m) => await b.uploadEvidence({ ownerMember: m, kind: 'BADGE', bytes: PNG }, mem(m));
test('H1. White: 12 months continuity AND an achievement; contribution alone is not enough; no automatic award', async () => {
  const { e, b } = await make(MS(2025, 1, 1)); await b.registerMember({ member: 'w1', registeredMs: MS(2025, 1, 1) }, SYS); await payMonths(e, 'w1', 2025, 1, 12); e.set(MS(2026, 1, 5));
  assert.equal((await b.badgeEligibility('w1', 'WHITE')).status, 'NOT_ELIGIBLE'); await assert.rejects(async () => await b.applyForBadge({ member: 'w1', level: 'WHITE', achievementIds: [] }, mem('w1')), x => x.code === 'NOT_ELIGIBLE');
  const ev = await bev(b, 'w1'); const ids = await mapA([MS(2025, 6, 1), MS(2025, 8, 1), MS(2025, 10, 1)], async d => await achievement(b, 'w1', 'BLOOD_DONATION', d, ev));
  const el = await b.badgeEligibility('w1', 'WHITE'); assert.equal(el.status, 'ELIGIBLE'); assert.equal(el.contribution.counter, 12);
  const app = await b.applyForBadge({ member: 'w1', level: 'WHITE', achievementIds: ids }, mem('w1')); assert.equal(app.status, 'SUBMITTED');
  assert.equal((await b.myBadges(mem('w1'))).awards.length, 0);                                    // eligible is not awarded
  const ledgerBefore = (await e.get('SELECT COUNT(*) c FROM ledger')).c, pointsBefore = (await e.get('SELECT COUNT(*) c FROM points')).c;
  await rejects(async () => await b.decideBadge(app.applicationId, true, 'ok', mem('w1')), 'FORBIDDEN'); await rejects(async () => await b.decideBadge(app.applicationId, true, 'ok', { role: 'HONOR_REVIEWER', id: 'w1' }), 'SEPARATION_OF_DUTIES');
  await b.decideBadge(app.applicationId, true, 'evidence reviewed', HON);
  assert.equal((await b.myBadges(mem('w1'))).awards[0].level, 'WHITE'); await assert.ok((await e.auditPage(ADM)).some(a => a.action === 'BADGE_AWARDED'));
  assert.equal((await e.get('SELECT COUNT(*) c FROM ledger')).c, ledgerBefore); assert.equal((await e.get('SELECT COUNT(*) c FROM points')).c, pointsBefore);   // no money, wallet credit or points
  await rejects(async () => await b.applyForBadge({ member: 'w1', level: 'WHITE', achievementIds: [] }, mem('w1')), 'ALREADY_AWARDED');
});
test('H2. an achievement needs evidence from the member and a reviewer other than the member; one criterion is enough, lifetime count', async () => {
  const { e, b } = await make(MS(2025, 1, 1)); await b.registerMember({ member: 'w2', registeredMs: MS(2025, 1, 1) }, SYS); await payMonths(e, 'w2', 2025, 1, 12); e.set(MS(2026, 1, 5));
  await rejects(async () => await b.submitAchievement({ member: 'w2', type: 'BLOOD_DONATION', dateMs: MS(2025, 6, 1), evidenceIds: [] }, mem('w2')), 'EVIDENCE_REQUIRED');
  const other = await bev(b, 'someone'); await rejects(async () => await b.submitAchievement({ member: 'w2', type: 'BLOOD_DONATION', dateMs: MS(2025, 6, 1), evidenceIds: [other] }, mem('w2')), 'BAD_EVIDENCE');
  const ev = await bev(b, 'w2'); const a = await b.submitAchievement({ member: 'w2', type: 'BLOOD_DONATION', dateMs: MS(2025, 6, 1), evidenceIds: [ev] }, mem('w2'));
  await rejects(async () => await b.reviewAchievement(a, 'VERIFIED', null, mem('w2')), 'FORBIDDEN'); await rejects(async () => await b.reviewAchievement(a, 'VERIFIED', null, { role: 'HONOR_REVIEWER', id: 'w2' }), 'SEPARATION_OF_DUTIES'); await b.reviewAchievement(a, 'VERIFIED', null, HON);
  assert.equal((await b.badgeEligibility('w2', 'WHITE')).status, 'ELIGIBLE'); await achievement(b, 'w2', 'EMPLOYEE_OF_YEAR', MS(2025, 12, 1), ev);
});
test('H3. approval re-checks eligibility: an application whose contribution requirement no longer holds cannot be approved', async () => {
  const { e, b } = await make(MS(2025, 1, 1)); await b.registerMember({ member: 'w3', registeredMs: MS(2025, 1, 1) }, SYS); await payMonths(e, 'w3', 2025, 1, 12); e.set(MS(2026, 1, 5));
  const ev = await bev(b, 'w3'); const a = await achievement(b, 'w3', 'BLOOD_DONATION', MS(2025, 12, 1), ev); const app = await b.applyForBadge({ member: 'w3', level: 'WHITE', achievementIds: [a] }, mem('w3'));
  e.set(MS(2026, 3, 20));                                                                    // January and February were missed -> counter 10
  await assert.rejects(async () => await b.decideBadge(app.applicationId, true, 'ok', HON), x => x.code === 'NOT_ELIGIBLE' && /12 months required/.test(x.message));
  assert.equal((await b.myBadges(mem('w3'))).awards.length, 0); await b.decideBadge(app.applicationId, false, 'requirements not met', HON); assert.equal((await b.myBadges(mem('w3'))).applications[0].status, 'REJECTED');
});
test('H4. Red and Yellow need months AND one of their criteria', async () => {
  const { e, b } = await make(MS(2020, 1, 1)); await b.registerMember({ member: 'r1', registeredMs: MS(2020, 1, 1) }, SYS); await payMonths(e, 'r1', 2020, 1, 36); e.set(MS(2023, 2, 5));
  assert.equal((await b.badgeEligibility('r1', 'RED')).status, 'NOT_ELIGIBLE'); const ev = await bev(b, 'r1'); await achievement(b, 'r1', 'EMPLOYEE_OF_YEAR', MS(2022, 5, 1), ev); assert.equal((await b.badgeEligibility('r1', 'RED')).status, 'ELIGIBLE');
  const ctx = await make(MS(2015, 1, 1)); await ctx.b.registerMember({ member: 'y1', registeredMs: MS(2015, 1, 1) }, SYS); await payMonths(ctx.e, 'y1', 2015, 1, 96); ctx.e.set(MS(2023, 1, 5));
  assert.equal((await ctx.b.badgeEligibility('y1', 'YELLOW')).status, 'NOT_ELIGIBLE'); await achievement(ctx.b, 'y1', 'RESEARCH_PROPOSAL', MS(2022, 1, 1), await bev(ctx.b, 'y1')); assert.equal((await ctx.b.badgeEligibility('y1', 'YELLOW')).status, 'ELIGIBLE');
  assert.equal((await ctx.b.badgeEligibility('y1', 'YELLOW')).contribution.required, 96);
});
test('H5. Green needs BOTH 180 months and a criterion (28 donations)', async () => {
  const c1 = await make(MS(2010, 1, 1)); await c1.b.registerMember({ member: 'g1', registeredMs: MS(2010, 1, 1) }, SYS); await payMonths(c1.e, 'g1', 2010, 1, 180); c1.e.set(MS(2025, 1, 5));
  assert.equal((await c1.b.badgeEligibility('g1', 'GREEN')).status, 'NOT_ELIGIBLE'); const ev = await bev(c1.b, 'g1'); for (let i = 0; i < 27; i++) await achievement(c1.b, 'g1', 'BLOOD_DONATION', MS(2024, 1, 1) + i * 864e5, ev);
  assert.equal((await c1.b.badgeEligibility('g1', 'GREEN')).status, 'NOT_ELIGIBLE'); await achievement(c1.b, 'g1', 'BLOOD_DONATION', MS(2024, 6, 1), ev); assert.equal((await c1.b.badgeEligibility('g1', 'GREEN')).status, 'ELIGIBLE');
});
test('H6. Golden stays REQUIRES_POLICY_CONFIRMATION: evidence can be prepared, but it can never be awarded until the Super Admin confirms the policy', async () => {
  const { e, b } = await make(MS(2000, 1, 1)); await b.registerMember({ member: 'gold', registeredMs: MS(2000, 1, 1) }, SYS); await payMonths(e, 'gold', 2000, 1, 300); e.set(MS(2025, 2, 5));
  const el = await b.badgeEligibility('gold', 'GOLDEN'); assert.equal(el.status, 'REQUIRES_POLICY_CONFIRMATION'); assert.equal((await b.overview('gold', mem('gold'))).badges.GOLDEN.status, 'REQUIRES_POLICY_CONFIRMATION');
  const ev = await bev(b, 'gold'); const org = await b.submitAchievement({ member: 'gold', type: 'ORGAN_DONATION', dateMs: MS(2020, 1, 1), evidenceIds: [ev] }, mem('gold')); await b.reviewAchievement(org, 'VERIFIED', null, HON);
  const app = await b.applyForBadge({ member: 'gold', level: 'GOLDEN', achievementIds: [org] }, mem('gold')); assert.equal(app.status, 'REQUIRES_POLICY_CONFIRMATION');
  await rejects(async () => await b.decideBadge(app.applicationId, true, 'long service', HON), 'POLICY_NOT_CONFIRMED'); await rejects(async () => await b.decideBadge(app.applicationId, true, 'long service', SUP), 'POLICY_NOT_CONFIRMED');
  await rejects(async () => await b.confirmGoldenPolicy({ months: 300, combine: 'AND', achievements: [{ type: 'ORGAN_DONATION', count: 1 }] }, 'x', ADM), 'FORBIDDEN');
  await b.confirmGoldenPolicy({ months: 300, combine: 'AND', achievements: [{ type: 'ORGAN_DONATION', count: 1 }, { type: 'MISSION_INJURY', count: 1 }] }, 'Board resolution 12', SUP);   // supplied by the organization, not invented
  assert.equal((await b.badgeEligibility('gold', 'GOLDEN')).status, 'ELIGIBLE');                       // evaluated from the organization's confirmed rule, never an assumed one
  assert.equal((await b.myBadges(mem('gold'))).awards.length, 0);                                       // still no automatic award
  assert.equal((await b.decideBadge(app.applicationId, true, 'committee decision', HON)).status, 'APPROVED'); const aw = (await b.myBadges(mem('gold'))).awards[0]; assert.equal(aw.level, 'GOLDEN'); await assert.ok(aw.policy_version_id > 0);
});

// ================= Security, privacy, permissions =================
test('S1. members cannot read other members\' family records; sponsors cannot read private records; staff reads are audited', async () => {
  const ctx = await make(); const { e, b } = ctx; await eligibleMember(ctx, 'p1'); await eligibleMember(ctx, 'p2');
  await rejects(async () => await b.getFamily('p2', mem('p1')), 'FORBIDDEN'); await rejects(async () => await b.getFamily('p1', SPN), 'FORBIDDEN'); await rejects(async () => await b.getFamily('p1', HON), 'FORBIDDEN'); await rejects(async () => await b.getFamily('p1', FIN), 'FORBIDDEN');
  assert.equal((await b.getFamily('p1', mem('p1'))).records.length, 4); assert.equal((await b.getFamily('p1', OFF)).records[0].fullName.length > 0, true); await assert.ok((await e.auditPage(ADM)).some(a => a.action === 'FAMILY_VIEWED'));
});
test('S2. family data is encrypted at rest', async () => {
  const ctx = await make(); const { e } = ctx; await eligibleMember(ctx, 'p3');
  const raw = JSON.stringify((await e.all('SELECT full_name, dob, contact FROM family_records'))); await assert.ok(!/Almaz|Bekele|1950/.test(raw)); await assert.ok(/v1:/.test(raw));
});
test('S3. uploads: only PDF/JPEG/PNG up to 5 MB; evidence is encrypted in the database and only authorized people can read it', async () => {
  const ctx = await make(); const { b } = ctx; 
  await rejects(async () => await b.uploadEvidence({ ownerMember: 'u1', kind: 'FAMILY', bytes: Buffer.from('<script>alert(1)</script>') }, mem('u1')), 'FILE_TYPE_NOT_ALLOWED'); await rejects(async () => await b.uploadEvidence({ ownerMember: 'u1', kind: 'FAMILY', bytes: Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)]) }, mem('u1')), 'FILE_TOO_LARGE');
  await rejects(async () => await b.uploadEvidence({ ownerMember: 'u2', kind: 'FAMILY', bytes: PDF }, mem('u1')), 'FORBIDDEN'); await rejects(async () => await b.uploadEvidence({ ownerMember: 'u1', kind: 'FAMILY', bytes: PDF }, SPN), 'FORBIDDEN');
  const id = await b.uploadEvidence({ ownerMember: 'u1', kind: 'FAMILY', bytes: PDF }, mem('u1'));
  assert.ok(!(await b.readEvidence(id, mem('u1'))).bytes.equals(Buffer.alloc(0))); const sealed = (await ctx.e.get('SELECT data FROM evidence_blobs WHERE id=?', id)).data; assert.ok(sealed.startsWith('v1:') && !sealed.includes(PDF.toString('base64')));
  assert.deepEqual((await b.readEvidence(id, mem('u1'))).bytes, PDF); assert.deepEqual((await b.readEvidence(id, OFF)).bytes, PDF);
  for (const bad of [mem('u2'), SPN, FIN, HON, undefined, { role: 'MEMBER', id: 'u1x' }]) await rejects(async () => await b.readEvidence(id, bad), 'FORBIDDEN');
  const bid = await bev(b, 'u1'); await rejects(async () => await b.readEvidence(bid, OFF), 'FORBIDDEN'); assert.deepEqual((await b.readEvidence(bid, HON)).bytes, PNG);
});
test('S4. members and ordinary staff cannot change policy, approve their own records or use finance powers', async () => {
  const { b, e } = await make();
  for (const bad of [mem('a'), SPN, OFF, ADM, FIN, HON, undefined]) await rejects(async () => await b.setPolicy('EDIR', await b.policy('EDIR'), null, 'x', bad), 'FORBIDDEN');
  for (const bad of [mem('a'), SPN, OFF, FIN]) { await rejects(async () => await b.approveClaim(1, { reason: 'x' }, bad), 'FORBIDDEN'); await rejects(async () => await b.decideBadge(1, true, 'x', bad), 'FORBIDDEN'); }
  for (const bad of [mem('a'), ADM, SUP, OFF, HON, SPN]) await rejects(async () => await b.confirmPayment(1, { method: 'BANK', reference: 'x', evidenceId: 'x' }, bad), 'FORBIDDEN');
  await rejects(async () => await b.registerMember({ member: 'x' }, mem('x')), 'FORBIDDEN'); await rejects(async () => await b.closeAllDue(ADM), 'FORBIDDEN'); await rejects(async () => await b.verifyFamilyRecord(1, 'VERIFIED', null, mem('a')), 'FORBIDDEN');
  assert.equal((await e.get('SELECT COUNT(*) c FROM edir_disbursements')).c, 0);
});
test('S5. no policy change is silent: every version is stored with who, when and why', async () => {
  const { b, e } = await make(); const id = await b.setPolicy('FAMILY', { max: 7, extraRelationships: ['GRANDPARENT'], countsPendingAgainstLimit: true }, e.clock(), 'board decision', SUP);
  await assert.ok(id > 0); assert.equal((await e.get('SELECT created_by, reason FROM policy_versions WHERE id=?', id)).created_by, 'SUPER_ADMIN:sup1'); await assert.ok((await e.auditPage(ADM)).some(a => a.action === 'POLICY_VERSION_CREATED'));
  const ctx = await b.getPolicies(SUP); assert.equal(ctx.FAMILY.max, 7); await rejects(async () => await b.getPolicies(mem('a')), 'FORBIDDEN');
});

// ---------- direct HTTP requests cannot bypass role checks ----------
test('S6. HTTP: tokens decide authority; spoofed bodies, wrong roles and deactivated accounts are refused', async () => {
  const ctx = await make(); const { e, b } = ctx; const ids = await eligibleMember(ctx, 'h1'); await eligibleMember(ctx, 'h2');
  const srv = buildServer({ engine: e, benefits: b, secret: 'sec', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + srv.address().port;
  const T = (role, sub) => ({ authorization: 'Bearer ' + signToken({ role, sub }, 'sec'), 'content-type': 'application/json' });
  const call = async (m, p, who, body) => { const r = await fetch(base + p, { method: m, headers: who ? T(...who) : { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const ct = r.headers.get('content-type') || ''; return { s: r.status, j: ct.includes('json') ? await r.json() : null, buf: ct.includes('json') ? null : Buffer.from(await r.arrayBuffer()) }; };
  try {
    assert.equal((await call('GET', '/me/family', null)).s, 401);
    assert.equal((await call('GET', '/edir/family/h2', ['MEMBER', 'h1'])).s, 403);
    assert.equal((await call('GET', '/edir/family/h2', ['SPONSOR', 'sp1'])).s, 403); assert.equal((await call('GET', '/edir/family/h2', ['EDIR_OFFICER', 'off1'])).s, 200);
    assert.equal((await call('POST', '/admin/policies', ['ADMIN', 'adm1'], { kind: 'FAMILY', data: { max: 99 }, reason: 'x' })).s, 403); assert.equal((await call('POST', '/admin/policies', ['MEMBER', 'h1'], { kind: 'FAMILY', data: { max: 99 }, reason: 'x' })).s, 403);
    assert.equal((await call('POST', '/admin/policies', ['SUPER_ADMIN', 'sup1'], { kind: 'FAMILY', data: { max: 6, extraRelationships: [], countsPendingAgainstLimit: true }, reason: 'ok' })).s, 200);
    assert.equal((await call('POST', '/edir/claims/1/approve', ['MEMBER', 'h1'], { reason: 'self' })).s, 403); assert.equal((await call('POST', '/edir/claims/1/pay', ['SUPER_ADMIN', 'sup1'], {})).s, 403);
    assert.equal((await call('POST', '/me/badges/apply', ['MEMBER', 'h1'], { member: 'h2', level: 'WHITE' })).s === 422, true);        // the body member is ignored; h1's own eligibility is judged
    const up = await call('POST', '/evidence', ['MEMBER', 'h1'], { kind: 'FAMILY', base64: PDF.toString('base64') }); assert.equal(up.s, 200);
    assert.equal((await call('POST', '/evidence', ['MEMBER', 'h1'], { kind: 'FAMILY', base64: Buffer.from('plain text').toString('base64') })).s, 415);
    assert.equal((await call('GET', '/evidence/' + up.j.id, ['MEMBER', 'h2'])).s, 403); assert.equal((await call('GET', '/evidence/' + up.j.id, ['SPONSOR', 'sp1'])).s, 403);
    const got = await call('GET', '/evidence/' + up.j.id, ['MEMBER', 'h1']); assert.equal(got.s, 200); assert.deepEqual(got.buf, PDF);
    // deactivated account cannot use ordinary member endpoints
    const ev = await b.uploadEvidence({ ownerMember: 'h1', kind: 'DEATH', bytes: PDF }, mem('h1')); const d = await b.reportDeath({ subjectType: 'MEMBER', member: 'h1', dateOfDeathMs: MS(2026, 7, 12), evidenceIds: [ev] }, ADM); await b.verifyDeath(d, 'VERIFIED', null, OFF); await b.deactivateDeceasedMember('h1', d, ADM);
    assert.equal((await call('GET', '/me/family', ['MEMBER', 'h1'])).s, 403); assert.equal((await call('GET', '/me/claims', ['MEMBER', 'h1'])).s, 200);
  } finally { srv.close(); }
});
test('S7. HTTP: the continuity counter is read from the server for the signed-in member only', async () => {
  const ctx = await make(); const { e, b } = ctx; await payMonths(e, 'c1', 2026, 1, 3); e.set(MS(2026, 4, 20));
  const srv = buildServer({ engine: e, benefits: b, secret: 'sec', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + srv.address().port;
  try { const r = await fetch(base + '/me/continuity', { headers: { authorization: 'Bearer ' + signToken({ role: 'MEMBER', sub: 'c1' }, 'sec') } }); const j = await r.json(); assert.equal(j.counter, 3); assert.equal(j.member, 'c1');
    const r2 = await fetch(base + '/me/benefits/overview', { headers: { authorization: 'Bearer ' + signToken({ role: 'MEMBER', sub: 'nobody' }, 'sec') } }); await assert.ok([200, 404].includes(r2.status)); }
  finally { srv.close(); }
});
test('R1. finance rules after the owner decisions: registration 100% Standard, monthly 70/25/5, reconciliation and refunds of registration payments', async () => {
  const { e } = await make(); const r = await pay(e, 'z', MS(2026, 1, 12), 'REGISTRATION', 100); assert.deepEqual(r.alloc, { standard: ETB(100), reserve: 0 });
  const m = await pay(e, 'z', MS(2026, 1, 13), 'MONTHLY', 100); assert.deepEqual(m.alloc, { standard: ETB(70), af: ETB(25), reserve: ETB(5) }); assert.equal((await e.reconcile(ADM)).ok, true);
  assert.equal((await e.reversePayment(r.paymentId, 'registration error', ADM)).reversed, true);
});

test('Q1. staff queues and the public policy summary: only the right roles see private queues; the summary exposes no personal data', async () => {
  const ctx = await make(); const { b } = ctx; await eligibleMember(ctx, 'q1');
  await b.submitAchievement({ member: 'q1', type: 'SHORT_COURSE', dateMs: MS(2026, 3, 1), description: 'course 1', evidenceIds: [await bev(b, 'q1')] }, mem('q1'));
  for (const bad of [mem('q1'), SPN, FIN, HON, undefined]) await rejects(async () => await b.listEdirQueues(bad), 'FORBIDDEN');
  for (const bad of [mem('q1'), SPN, OFF, FIN, undefined]) await rejects(async () => await b.listHonorQueues(bad), 'FORBIDDEN');
  assert.equal((await b.listEdirQueues(OFF)).deaths.length, 0); assert.equal((await b.listHonorQueues(HON)).achievements[0].description, 'course 1');
  const pub = await b.publicPolicy(); assert.equal(pub.edir.amounts.MEMBER, ETB(10000)); assert.equal(pub.family.max, 5); assert.equal(pub.badges.GOLDEN.confirmed, false); await assert.ok(!/Almaz|q1/.test(JSON.stringify(pub)));
  assert.equal((await b.myAchievements(mem('q1'))).length, 1); await rejects(async () => await b.myAchievements(SPN), 'FORBIDDEN');
});
test('H9. rev 2: trees are summed by quantity; Golden stays closed', async () => {
  const { b } = await make(MS(2026, 1, 5)); await b.registerMember({ member: 't1', registeredMs: MS(2025, 1, 1) }, SYS);
  const id = await b.submitAchievement({ member: 't1', type: 'TREE_PLANTING', quantity: 50, dateMs: MS(2025, 5, 1), evidenceIds: [await bev(b, 't1')] }, mem('t1')); await b.reviewAchievement(id, 'VERIFIED', null, HON);
  assert.equal((await b.badgeEligibility('t1', 'WHITE')).achievements.find(x => x.type === 'TREE_PLANTING').have, 50);
  const g = (await b.policy('BADGE')).levels.GOLDEN; assert.equal(g.confirmed, false);
});
test('H10. draft, needs-more-information, resubmit, approve; evidence kept in the database', async () => {
  const { e, b } = await make(MS(2025, 1, 1)); await b.registerMember({ member: 'd1', registeredMs: MS(2025, 1, 1) }, SYS); await payMonths(e, 'd1', 2025, 1, 12); e.set(MS(2026, 1, 5));
  const ev = await bev(b, 'd1'); assert.ok((await b.readEvidence(ev, mem('d1'))).bytes.equals(PNG));
  const { applicationId: id } = await b.applyForBadge({ member: 'd1', level: 'WHITE', draft: true }, mem('d1'));
  await rejects(async () => await b.decideBadge(id, true, 'x', HON), 'NOT_PENDING'); assert.equal((await b.listBadgeApplications(HON)).length, 0);
  await rejects(async () => await b.submitDraft(id, {}, mem('d1')), 'NOT_ELIGIBLE'); await achievement(b, 'd1', 'BLOOD_DONATION', MS(2025, 6, 1), ev);
  await b.submitDraft(id, {}, mem('d1')); await rejects(async () => await b.stageBadge(id, 'NEEDS_MORE_INFORMATION', '', HON), 'REASON_REQUIRED');
  await b.stageBadge(id, 'NEEDS_MORE_INFORMATION', 'certificate number', HON); assert.equal((await b.myBadges(mem('d1'))).applications[0].status, 'NEEDS_MORE_INFORMATION');
  await b.submitDraft(id, { note: 'added' }, mem('d1')); await b.stageBadge(id, 'UNDER_REVIEW', null, HON); await b.decideBadge(id, true, 'verified', HON);
  assert.equal((await b.myBadges(mem('d1'))).awards[0].level, 'WHITE'); assert.ok((await b.badgeDetail(id, HON)).history.length >= 4);
  await rejects(async () => await b.checkAchievement({ type: 'BLOOD_DONATION', details: { center: 'x' }, evidenceIds: [ev] }, 'd1'), 'DUPLICATE_EVIDENCE');
});
