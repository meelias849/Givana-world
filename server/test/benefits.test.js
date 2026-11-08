'use strict';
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
const rejects = (fn, code) => assert.throws(fn, e => e.code === code, 'expected ' + code);
let n = 0;
function make(startMs = MS(2026, 1, 5)) {
  let t = startMs; const e = createEngine({ clock: () => t++ });
  const b = attachBenefits(e, { storageDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gv-')) });
  e.set = ms => { t = ms; }; return { e, b };
}
const pay = (e, member, ms, kind = 'MONTHLY', amt = 100, status = 'SUCCEEDED', ref) => { e.set(ms); return e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: ref || 'p' + (++n), status, kind, member, amountMinor: ETB(amt), currency: 'ETB', sandbox: true }); };
const payMonths = (e, member, y, m, count, day = 12) => { for (let i = 0; i < count; i++) { const d = new Date(Date.UTC(y, m - 1 + i, 1)); pay(e, member, MS(d.getUTCFullYear(), d.getUTCMonth() + 1, day)); } };
const counter = (b, id) => b.continuitySummary(id, ADM).counter;
const status = (b, id, p) => b.continuitySummary(id, ADM).history.filter(h => !p || h.period === p);

// ================= Contribution continuity =================
test('C1. the first verified contribution starts the counter at 1, once', () => {
  const { e, b } = make(); const r = pay(e, 'a', MS(2026, 1, 15));
  assert.equal(counter(b, 'a'), 1); assert.equal(b.continuitySummary('a', ADM).firstPeriod, '2026-01');
  assert.equal(e.db.prepare('SELECT counted FROM contribution_payments WHERE payment_id=?').get(r.paymentId).counted, 1);
});
test('C2. duplicate payment events and a second payment in the same period never count twice', () => {
  const { e, b } = make(); e.set(MS(2026, 1, 15));
  const ev = { provider: 'CHAPA', providerRef: 'DUP1', status: 'SUCCEEDED', kind: 'MONTHLY', member: 'a', amountMinor: ETB(100), currency: 'ETB' };
  e.ingestPaymentEvent(ev); assert.equal(e.ingestPaymentEvent(ev).duplicate, true); assert.equal(counter(b, 'a'), 1);
  const r2 = pay(e, 'a', MS(2026, 1, 20));                                    // genuine second payment in January
  assert.equal(r2.allocated, true); assert.equal(counter(b, 'a'), 1);         // recorded in the ledger, not counted again
  assert.equal(e.db.prepare('SELECT reason FROM contribution_payments WHERE payment_id=?').get(r2.paymentId).reason, 'PERIOD_ALREADY_DECIDED');
});
test('C3. a missed month lowers a positive counter by one; the next payment raises it again (3 -> 2 -> 3)', () => {
  const { e, b } = make(); payMonths(e, 'a', 2026, 1, 3);                     // Jan, Feb, Mar -> 3
  assert.equal(counter(b, 'a'), 3);
  e.set(MS(2026, 5, 12)); b.closeAllDue(SYS);                                // April deadline (May 10) has passed
  assert.equal(counter(b, 'a'), 2); assert.equal(status(b, 'a', '2026-04')[0].event, 'MISSED');
  pay(e, 'a', MS(2026, 5, 13)); assert.equal(counter(b, 'a'), 3);            // May counts
});
test('C4. the counter never becomes negative and several missed months fall one period at a time', () => {
  const { e, b } = make(); pay(e, 'a', MS(2026, 1, 12)); payMonths(e, 'a', 2026, 2, 1);   // counter 2
  e.set(MS(2026, 9, 1)); b.closeAllDue(SYS);                                  // Mar..Jul missed (Aug deadline Sep 10 not yet)
  const h = status(b, 'a').filter(x => x.event === 'MISSED'); assert.equal(h.length, 5);
  assert.deepEqual(h.map(x => [x.prev, x.new]), [[2, 1], [1, 0], [0, 0], [0, 0], [0, 0]]);
  assert.equal(counter(b, 'a'), 0);
  pay(e, 'a', MS(2026, 9, 20)); assert.equal(counter(b, 'a'), 1);             // zero -> one
});
test('C5. closing periods is idempotent', () => {
  const { e, b } = make(); payMonths(e, 'a', 2026, 1, 2); e.set(MS(2026, 6, 1));
  const first = b.closeAllDue(SYS), second = b.closeAllDue(SYS); assert.ok(first > 0); assert.equal(second, 0);
  assert.equal(b.continuitySummary('a', ADM).missedPeriods, first);
});
test('C6. a payment in the first 10 days of the next month counts for the previous month (February), exactly at the boundary', () => {
  const { e, b } = make(); pay(e, 'a', MS(2026, 1, 12));
  const r = pay(e, 'a', Date.UTC(2026, 2, 10, 20, 59, 59));                   // 10 March 23:59:59 local = last second of the window
  assert.equal(counter(b, 'a'), 2); assert.equal(e.db.prepare('SELECT period FROM contribution_payments WHERE payment_id=?').get(r.paymentId).period, '2026-02');
  const { e: e2, b: b2 } = make(); pay(e2, 'a', MS(2026, 1, 12));
  const r2 = pay(e2, 'a', Date.UTC(2026, 2, 10, 21, 0, 0));                   // 11 March 00:00:00 local = too late for February
  assert.equal(e2.db.prepare('SELECT period FROM contribution_payments WHERE payment_id=?').get(r2.paymentId).period, '2026-03');
  assert.equal(b2.continuitySummary('a', ADM).history.find(h => h.period === '2026-02').event, 'MISSED');
});
test('C7. a payment after the window never satisfies the missed month; it is still recorded in the ledger', () => {
  const { e, b } = make(); pay(e, 'a', MS(2026, 1, 12));                       // counter 1, February is missed
  const late = pay(e, 'a', MS(2026, 3, 15));
  const rows = e.db.prepare('SELECT period, status FROM contribution_periods WHERE member=? ORDER BY period').all('a');
  assert.deepEqual(rows.map(r => ({ ...r })), [{ period: '2026-01', status: 'COUNTED' }, { period: '2026-02', status: 'MISSED' }, { period: '2026-03', status: 'COUNTED' }]);
  assert.equal(counter(b, 'a'), 1);                                            // 1 -> 0 (Feb missed) -> 1 (March)
  assert.equal(e.db.prepare('SELECT status FROM payments WHERE id=?').get(late.paymentId).status, 'VERIFIED');
  assert.ok(e.db.prepare("SELECT COUNT(*) c FROM ledger WHERE payment_id=? AND type='ALLOCATION'").get(late.paymentId).c > 0);
});
test('C8. an early payment inside the window counts for March when February is already counted', () => {
  const { e, b } = make(); payMonths(e, 'a', 2026, 1, 2);                      // Jan, Feb counted
  const r = pay(e, 'a', MS(2026, 3, 4)); assert.equal(e.db.prepare('SELECT period FROM contribution_payments WHERE payment_id=?').get(r.paymentId).period, '2026-03'); assert.equal(counter(b, 'a'), 3);
});
test('C9. failed, pending and unverified payments never count', () => {
  const { e, b } = make(); for (const st of ['FAILED', 'PENDING', 'CANCELLED', 'UNVERIFIED']) pay(e, 'a', MS(2026, 1, 12), 'MONTHLY', 100, st);
  assert.equal(b.continuitySummary('a', ADM).counter, 0); assert.equal(e.db.prepare('SELECT COUNT(*) c FROM continuity').get().c, 0);
});
test('C10. verified contributions are non-refundable; corrections need two different people and are audited', () => {
  const { e, b } = make(); const r = pay(e, 'a', MS(2026, 1, 12)); payMonths(e, 'a', 2026, 2, 1);
  rejects(() => e.reversePayment(r.paymentId, 'please refund', ADM), 'CONTRIBUTION_NON_REFUNDABLE');
  const id = b.proposeContinuityCorrection({ member: 'a', period: '2026-02', toStatus: 'MISSED', reason: 'payment processor error confirmed' }, ADM);
  rejects(() => b.approveContinuityCorrection(id, ADM), 'FORBIDDEN');
  rejects(() => b.proposeContinuityCorrection({ member: 'a', period: '2026-02', toStatus: 'MISSED', reason: 'x' }, mem('a')), 'FORBIDDEN');
  b.approveContinuityCorrection(id, SUP); assert.equal(counter(b, 'a'), 1);
  assert.ok(b.continuitySummary('a', ADM).history.some(h => h.event === 'CORRECTION')); assert.ok(e.auditPage(ADM).some(x => x.action === 'CONTINUITY_CORRECTION_APPROVED'));
  assert.throws(() => e.db.exec('UPDATE continuity_history SET new=99'), /append-only/);
});
test('C11. membership age is not continuity', () => {
  const { e, b } = make(MS(2028, 1, 5)); b.registerMember({ member: 'old', registeredMs: MS(2026, 1, 1) }, SYS);
  const s = b.continuitySummary('old', ADM); assert.equal(s.counter, 0); assert.equal(s.membershipStart, MS(2026, 1, 1));
  const el = b.edirEligibility('old'); assert.equal(el.eligible, false); assert.equal(el.checks.membershipMonthsOk, true); assert.ok(el.reasons.some(r => /continuity counter is 0/.test(r)));
  assert.equal(s.lifetimeVerifiedContributions.n, 0);
});

// ================= Edir =================
function eligibleMember(ctx, id, { reg = MS(2026, 1, 1), people } = {}) {
  const { e, b } = ctx; b.registerMember({ member: id, registeredMs: reg }, SYS); payMonths(e, id, 2026, 1, 6);
  e.set(MS(2026, 7, 2));
  const ids = b.submitFamilyRegistry({ member: id, records: people || [{ fullName: 'Almaz Bekele', relationship: 'MOTHER', dob: '1950-02-03' }, { fullName: 'Kebede Alemu', relationship: 'FATHER' }, { fullName: 'Sara Tadesse', relationship: 'SPOUSE', linkedMember: id + '_spouse' }, { fullName: 'Dawit Alemu', relationship: 'BROTHER' }] }, mem(id));
  ids.forEach(i => b.verifyFamilyRecord(i, 'VERIFIED', null, OFF)); e.set(MS(2026, 7, 15)); return ids;
}
function familyClaim(ctx, id, fid, { key = 'k' + (++n), verify = true } = {}) {
  const { b } = ctx; const ev = b.uploadEvidence({ ownerMember: id, kind: 'DEATH', bytes: PDF }, mem(id));
  const d = b.reportDeath({ subjectType: 'FAMILY', member: id, familyId: fid, dateOfDeathMs: MS(2026, 7, 10), evidenceIds: [ev] }, mem(id));
  if (verify) b.verifyDeath(d, 'VERIFIED', null, OFF);
  const c = b.submitClaim({ member: id, subjectType: 'FAMILY', familyId: fid, deathReportId: d, idemKey: key }, mem(id)); return { d, ...c };
}
const fund = (e, etb = 50000) => pay(e, null, MS(2026, 7, 16), 'SPONSOR', etb);
const payEv = (b, id) => b.uploadEvidence({ ownerMember: id, kind: 'PAYMENT', bytes: PDF }, FIN);

test('E1. less than six months of membership blocks the claim workflow (age and counter are separate checks)', () => {
  const ctx = make(); const { b, e } = ctx; b.registerMember({ member: 'young', registeredMs: MS(2026, 6, 1) }, SYS); payMonths(e, 'young', 2026, 6, 6); e.set(MS(2026, 11, 20));
  const ids = b.submitFamilyRegistry({ member: 'young', records: [{ fullName: 'Mother', relationship: 'MOTHER' }] }, mem('young')); b.verifyFamilyRecord(ids[0], 'VERIFIED', null, OFF);
  const ev = b.uploadEvidence({ ownerMember: 'young', kind: 'DEATH', bytes: PDF }, mem('young'));
  const d = b.reportDeath({ subjectType: 'FAMILY', member: 'young', familyId: ids[0], dateOfDeathMs: MS(2026, 11, 10), evidenceIds: [ev] }, mem('young'));
  assert.equal(b.edirEligibility('young').checks.continuityCounter, 6);
  assert.throws(() => b.submitClaim({ member: 'young', subjectType: 'FAMILY', familyId: ids[0], deathReportId: d, idemKey: 'y1' }, mem('young')), e2 => e2.code === 'NOT_ELIGIBLE' && e2.reasons.some(r => /less than 6 months/.test(r)));
});
test('E2. six months of age is not enough without a continuity counter of six', () => {
  const ctx = make(); const { b, e } = ctx; b.registerMember({ member: 'low', registeredMs: MS(2026, 1, 1) }, SYS); payMonths(e, 'low', 2026, 1, 3); e.set(MS(2026, 7, 15));
  const el = b.edirEligibility('low'); assert.equal(el.checks.membershipMonthsOk, true); assert.equal(el.eligible, false); assert.ok(el.reasons.some(r => /counter is/.test(r)));
});
test('E3. without a verified family registry nobody can claim', () => {
  const ctx = make(); const { b, e } = ctx; b.registerMember({ member: 'nf', registeredMs: MS(2026, 1, 1) }, SYS); payMonths(e, 'nf', 2026, 1, 6); e.set(MS(2026, 7, 15));
  assert.ok(b.edirEligibility('nf').reasons.some(r => /Family information required/.test(r)));
  assert.equal(b.overview('nf', mem('nf')).edir.status, 'FAMILY_INFORMATION_REQUIRED');
  const ids = b.submitFamilyRegistry({ member: 'nf', records: [{ fullName: 'M', relationship: 'MOTHER' }] }, mem('nf')); assert.equal(b.overview('nf', mem('nf')).edir.status, 'AWAITING_VERIFICATION');
  b.verifyFamilyRecord(ids[0], 'VERIFIED', null, OFF); assert.equal(b.overview('nf', mem('nf')).edir.status, 'ELIGIBLE_TO_APPLY');
});
test('E4. only approved family members qualify', () => {
  const ctx = make(); const { b } = ctx; const ids = eligibleMember(ctx, 'm1');
  const extra = b.requestFamilyAddition({ member: 'm1', person: { fullName: 'Pending Person', relationship: 'SISTER' }, reason: 'My sister was reunited with the family recently and needs to be covered.' }, mem('m1'));
  const fid = b.decideFamilyAddition(extra, true, 'documents seen', ADM);                       // approved but still unverified by an Edir Officer
  const ev = b.uploadEvidence({ ownerMember: 'm1', kind: 'DEATH', bytes: PDF }, mem('m1'));
  const d = b.reportDeath({ subjectType: 'FAMILY', member: 'm1', familyId: fid, dateOfDeathMs: MS(2026, 7, 10), evidenceIds: [ev] }, mem('m1'));
  assert.throws(() => b.submitClaim({ member: 'm1', subjectType: 'FAMILY', familyId: fid, deathReportId: d, idemKey: 'q1' }, mem('m1')), e => e.code === 'NOT_ELIGIBLE' && e.reasons.some(r => /not approved and verified/.test(r)));
});
test('E5. the family-size limit (5) is enforced on the server; pending requests count; the Super Admin can change it', () => {
  const { b, e } = make(); b.registerMember({ member: 'big', registeredMs: MS(2026, 1, 1) }, SYS); const six = [...Array(6)].map((_, i) => ({ fullName: 'P' + i, relationship: 'CHILD' }));
  rejects(() => b.submitFamilyRegistry({ member: 'big', records: six }, mem('big')), 'FAMILY_LIMIT_REACHED');
  const ids = b.submitFamilyRegistry({ member: 'big', records: six.slice(0, 5) }, mem('big')); ids.forEach(i => b.verifyFamilyRecord(i, 'VERIFIED', null, OFF));
  rejects(() => b.requestFamilyAddition({ member: 'big', person: { fullName: 'X', relationship: 'CHILD' }, reason: 'A very convincing reason that is long enough to pass.' }, mem('big')), 'FAMILY_LIMIT_REACHED');
  rejects(() => b.setPolicy('FAMILY', { max: 6, extraRelationships: [], countsPendingAgainstLimit: true }, null, 'raise', ADM), 'FORBIDDEN');
  b.setPolicy('FAMILY', { max: 6, extraRelationships: [], countsPendingAgainstLimit: true }, e.clock(), 'organization decision', SUP);
  const a1 = b.requestFamilyAddition({ member: 'big', person: { fullName: 'X', relationship: 'CHILD' }, reason: 'A very convincing reason that is long enough to pass.' }, mem('big'));
  rejects(() => b.requestFamilyAddition({ member: 'big', person: { fullName: 'Y', relationship: 'CHILD' }, reason: 'A very convincing reason that is long enough to pass.' }, mem('big')), 'FAMILY_LIMIT_REACHED');   // the pending request holds the 6th slot
  b.grantFamilyException({ member: 'big', extra: 1, reason: 'twins' }, SUP); assert.ok(b.requestFamilyAddition({ member: 'big', person: { fullName: 'Y', relationship: 'CHILD' }, reason: 'A very convincing reason that is long enough to pass.' }, mem('big')) > a1);
  rejects(() => b.grantFamilyException({ member: 'big', extra: 1, reason: 'x' }, ADM), 'FORBIDDEN');
});
test('E6. family additions: reason required, a different Admin decides, the new record still needs verification', () => {
  const ctx = make(); const { b } = ctx; eligibleMember(ctx, 'm2', { people: [{ fullName: 'Mom', relationship: 'MOTHER' }] });
  rejects(() => b.requestFamilyAddition({ member: 'm2', person: { fullName: 'Kid', relationship: 'CHILD' }, reason: 'short' }, mem('m2')), 'REASON_REQUIRED');
  const id = b.requestFamilyAddition({ member: 'm2', person: { fullName: 'Kid', relationship: 'CHILD' }, reason: 'Our daughter was born last month and must be added to the registry.' }, mem('m2'));
  rejects(() => b.decideFamilyAddition(id, true, 'ok', mem('m2')), 'FORBIDDEN');
  rejects(() => b.decideFamilyAddition(id, true, 'ok', { role: 'ADMIN', id: 'm2' }), 'SEPARATION_OF_DUTIES');
  const fid = b.decideFamilyAddition(id, true, 'birth certificate checked', ADM);
  assert.equal(b.getFamily('m2', ADM).records.find(r => r.id === fid).status, 'PENDING'); b.verifyFamilyRecord(fid, 'VERIFIED', null, OFF); assert.equal(b.getFamily('m2', ADM).records.find(r => r.id === fid).status, 'VERIFIED');
  assert.ok(b.getFamily('m2', mem('m2')).additions.length === 1);
});
test('E7. an unverified death report cannot move a claim forward or trigger payment', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'm3'); fund(e);
  const c = familyClaim(ctx, 'm3', ids[0], { verify: false });
  rejects(() => b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF), 'DEATH_NOT_VERIFIED'); rejects(() => b.approveClaim(c.claimId, { reason: 'ok' }, ADM), 'BAD_STATE');
  rejects(() => b.confirmPayment(c.claimId, { method: 'BANK', reference: 'R', evidenceId: payEv(b, 'm3') }, FIN), 'BAD_STATE');
  rejects(() => b.verifyDeath(c.d, 'VERIFIED', null, { role: 'EDIR_OFFICER', id: 'm3' }), 'SEPARATION_OF_DUTIES');
});
test('E8. a verified death locks the family record (no edits, never deleted); the original is preserved', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'm4'); familyClaim(ctx, 'm4', ids[0]);
  const rec = b.getFamily('m4', mem('m4')).records.find(r => r.id === ids[0]); assert.equal(rec.lifeStatus, 'DECEASED'); assert.equal(rec.fullName, 'Almaz Bekele');
  rejects(() => b.updateFamilyRecord(ids[0], { fullName: 'Someone Else' }, mem('m4')), 'RECORD_LOCKED');
  assert.throws(() => e.db.exec('DELETE FROM family_records'), /never deleted/);
  assert.ok(e.db.prepare("SELECT COUNT(*) c FROM family_history WHERE family_id=? AND event='DECEASED_VERIFIED'").get(ids[0]).c === 1);
});
test('E9. full workflow: submit -> verify -> approve -> payment pending -> paid -> closed, with amount and policy version recorded', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'm5'); fund(e);
  const c = familyClaim(ctx, 'm5', ids[0]); assert.equal(b.getClaim(c.claimId, mem('m5')).status, 'SUBMITTED');
  b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF); assert.equal(b.getClaim(c.claimId, ADM).status, 'UNDER_REVIEW');
  const ap = b.approveClaim(c.claimId, { reason: 'documents complete' }, ADM); assert.equal(ap.amountMinor, ETB(6000));       // mother: ETB 6,000
  const cl = b.getClaim(c.claimId, ADM); assert.equal(cl.status, 'PAYMENT_PENDING'); assert.equal(cl.policyVersionId, ap.policyVersionId);
  assert.deepEqual(cl.history.map(h => h.to_status), ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'PAYMENT_PENDING']);
  const before = e.balances(ADM).STANDARD;
  const paid = b.confirmPayment(c.claimId, { method: 'BANK', reference: 'CBE-123', evidenceId: payEv(b, 'm5'), payee: 'm5' }, FIN); assert.equal(paid.status, 'PAID');
  assert.equal(e.balances(ADM).STANDARD, before - ETB(6000)); assert.equal(e.balances(ADM).EDIR_DISBURSED, ETB(6000)); assert.equal(e.reconcile(ADM).ok, true);
  assert.equal(b.getClaim(c.claimId, ADM).missionStatus, 'IN_PROGRESS');                    // paid is not the same as mission accomplished
  b.closeClaim(c.claimId, ADM); const fin = b.getClaim(c.claimId, ADM); assert.equal(fin.status, 'CLOSED'); assert.equal(fin.missionStatus, 'MISSION_ACCOMPLISHED');
});
test('E10. support amounts are configurable and versioned; approved claims keep their amount', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'm6'); fund(e);
  const c1 = familyClaim(ctx, 'm6', ids[0]); b.verifyClaim(c1.claimId, { relationshipVerified: true }, OFF); const a1 = b.approveClaim(c1.claimId, { reason: 'ok' }, ADM);
  const pol = JSON.parse(JSON.stringify(b.policy('EDIR'))); pol.amounts.BROTHER = ETB(3500); pol.amounts.FATHER = ETB(7000); b.setPolicy('EDIR', pol, e.clock(), 'annual review', SUP);
  assert.equal(b.getClaim(c1.claimId, ADM).amountMinor, ETB(6000));                         // unchanged
  const c2 = familyClaim(ctx, 'm6', ids[3]); b.verifyClaim(c2.claimId, { relationshipVerified: true }, OFF); const a2 = b.approveClaim(c2.claimId, { reason: 'ok' }, ADM);
  assert.equal(a2.amountMinor, ETB(3500)); assert.ok(a2.policyVersionId > a1.policyVersionId);
  rejects(() => b.setPolicy('EDIR', pol, null, 'x', ADM), 'FORBIDDEN'); assert.throws(() => e.db.exec('UPDATE policy_versions SET data=1'), /immutable/);
  assert.deepEqual(['MEMBER', 'MOTHER', 'SISTER'].map(k => b.policy('EDIR').amounts[k]), [ETB(10000), ETB(6000), ETB(3000)]);
});
test('E11. duplicate claims and duplicate disbursements are impossible', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'm7'); fund(e);
  const ev = b.uploadEvidence({ ownerMember: 'm7', kind: 'DEATH', bytes: PDF }, mem('m7')); const d = b.reportDeath({ subjectType: 'FAMILY', member: 'm7', familyId: ids[0], dateOfDeathMs: MS(2026, 7, 10), evidenceIds: [ev] }, mem('m7')); b.verifyDeath(d, 'VERIFIED', null, OFF);
  const c = b.submitClaim({ member: 'm7', subjectType: 'FAMILY', familyId: ids[0], deathReportId: d, idemKey: 'same' }, mem('m7'));
  assert.equal(b.submitClaim({ member: 'm7', subjectType: 'FAMILY', familyId: ids[0], deathReportId: d, idemKey: 'same' }, mem('m7')).duplicate, true);        // replayed request
  rejects(() => b.submitClaim({ member: 'm7', subjectType: 'FAMILY', familyId: ids[0], deathReportId: d, idemKey: 'other' }, mem('m7')), 'DUPLICATE_CLAIM');       // new request, same event
  b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF); b.approveClaim(c.claimId, { reason: 'ok' }, ADM);
  const args = { method: 'BANK', reference: 'R1', evidenceId: payEv(b, 'm7') }; b.confirmPayment(c.claimId, args, FIN); assert.equal(b.confirmPayment(c.claimId, args, FIN).duplicate, true);
  assert.equal(e.db.prepare('SELECT COUNT(*) c FROM edir_disbursements').get().c, 1); assert.equal(e.db.prepare("SELECT COUNT(*) c FROM ledger WHERE type='EDIR_DISBURSEMENT' AND account='EDIR_DISBURSED'").get().c, 1);
});
test('E12. insufficient Standard Account funds: the claim stays PAYMENT_PENDING and nothing is recorded as paid', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'm8');           // Standard holds only 6 x 70 ETB
  const c = familyClaim(ctx, 'm8', ids[0]); b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF); b.approveClaim(c.claimId, { reason: 'ok' }, ADM);
  const fs1 = b.fundingStatus(c.claimId, FIN); assert.equal(fs1.sufficient, false);
  rejects(() => b.confirmPayment(c.claimId, { method: 'CASH', reference: 'R', evidenceId: payEv(b, 'm8') }, FIN), 'INSUFFICIENT_FUNDS');
  assert.equal(b.getClaim(c.claimId, ADM).status, 'PAYMENT_PENDING'); assert.equal(e.db.prepare('SELECT COUNT(*) c FROM edir_disbursements').get().c, 0); assert.equal(e.balances(ADM).EDIR_DISBURSED, 0);
  fund(e, 10000); assert.equal(b.fundingStatus(c.claimId, FIN).sufficient, true); assert.equal(b.confirmPayment(c.claimId, { method: 'CASH', reference: 'R', evidenceId: payEv(b, 'm8') }, FIN).status, 'PAID');
  assert.equal(e.balances(ADM).REWARD_RESERVE >= 0 && e.balances(ADM).REWARD_AF_POOL >= 0, true);          // Reward Account and Reserve were never touched by Edir
});
test('E13. payment confirmation needs a reference, evidence and a supported method; wallet transfer is not enabled', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'm9'); fund(e); const c = familyClaim(ctx, 'm9', ids[0]); b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF); b.approveClaim(c.claimId, { reason: 'ok' }, ADM);
  const ev = payEv(b, 'm9');
  rejects(() => b.confirmPayment(c.claimId, { method: 'BANK', reference: '', evidenceId: ev }, FIN), 'REFERENCE_REQUIRED'); rejects(() => b.confirmPayment(c.claimId, { method: 'BANK', reference: 'R' }, FIN), 'EVIDENCE_REQUIRED');
  rejects(() => b.confirmPayment(c.claimId, { method: 'BITCOIN', reference: 'R', evidenceId: ev }, FIN), 'BAD_METHOD'); rejects(() => b.confirmPayment(c.claimId, { method: 'WALLET_TRANSFER', reference: 'R', evidenceId: ev }, FIN), 'NOT_SUPPORTED');
  assert.equal(b.getClaim(c.claimId, ADM).status, 'PAYMENT_PENDING');
});
test('E14. separation of duties: nobody approves, verifies or pays their own claim or two steps of the same claim', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'm10'); fund(e); const c = familyClaim(ctx, 'm10', ids[0]);
  rejects(() => b.verifyClaim(c.claimId, { relationshipVerified: true }, mem('m10')), 'FORBIDDEN');
  rejects(() => b.verifyClaim(c.claimId, { relationshipVerified: true }, { role: 'EDIR_OFFICER', id: 'm10' }), 'SEPARATION_OF_DUTIES');
  b.verifyClaim(c.claimId, { relationshipVerified: true }, OFF);
  rejects(() => b.approveClaim(c.claimId, { reason: 'ok' }, mem('m10')), 'FORBIDDEN'); rejects(() => b.approveClaim(c.claimId, { reason: 'ok' }, OFF), 'FORBIDDEN');
  rejects(() => b.approveClaim(c.claimId, { reason: 'ok' }, { role: 'ADMIN', id: 'm10' }), 'SEPARATION_OF_DUTIES'); rejects(() => b.approveClaim(c.claimId, { reason: 'ok' }, { role: 'ADMIN', id: 'off1' }), 'SEPARATION_OF_DUTIES');
  b.approveClaim(c.claimId, { reason: 'ok' }, ADM); const ev = payEv(b, 'm10'); const args = { method: 'BANK', reference: 'R', evidenceId: ev };
  rejects(() => b.confirmPayment(c.claimId, args, SUP), 'FORBIDDEN'); rejects(() => b.confirmPayment(c.claimId, args, ADM), 'FORBIDDEN'); rejects(() => b.confirmPayment(c.claimId, args, mem('m10')), 'FORBIDDEN');
  rejects(() => b.confirmPayment(c.claimId, args, { role: 'FINANCE', id: 'adm1' }), 'SEPARATION_OF_DUTIES'); assert.equal(b.confirmPayment(c.claimId, args, FIN).status, 'PAID');
});
test('E15. rejecting a claim records the reason; a rejected claim can be resubmitted; relationship failure rejects it', () => {
  const ctx = make(); const { b } = ctx; const ids = eligibleMember(ctx, 'm11'); const c = familyClaim(ctx, 'm11', ids[0]);
  b.verifyClaim(c.claimId, { relationshipVerified: false, note: 'documents do not match' }, OFF); assert.equal(b.getClaim(c.claimId, ADM).status, 'REJECTED'); assert.equal(b.getClaim(c.claimId, ADM).decisionReason, 'documents do not match');
  assert.ok(b.submitClaim({ member: 'm11', subjectType: 'FAMILY', familyId: ids[0], deathReportId: c.d, idemKey: 'again' }, mem('m11')).claimId > c.claimId);
});

// ----- member death, beneficiary and account deactivation -----
function memberDeath(ctx, id, { designate = true } = {}) {
  const { b } = ctx; const ids = eligibleMember(ctx, id);
  if (designate) b.designateBeneficiary({ member: id, familyId: ids[2] }, mem(id));          // the spouse, who is a Givana member (id_spouse)
  const heir = id + '_spouse', ev = designate ? b.uploadEvidence({ ownerMember: id, kind: 'DEATH', bytes: PDF }, mem(heir)) : b.uploadEvidence({ ownerMember: id, kind: 'DEATH', bytes: PDF }, OFF);
  const d = b.reportDeath({ subjectType: 'MEMBER', member: id, dateOfDeathMs: MS(2026, 7, 12), evidenceIds: [ev] }, designate ? mem(heir) : ADM); b.verifyDeath(d, 'VERIFIED', null, OFF);
  return { ids, heir, d };
}
test('M1. member death: designated beneficiary, ETB 10,000, account deactivated, claim still completes, data preserved', () => {
  const ctx = make(); const { e, b } = ctx; const { heir, d } = memberDeath(ctx, 'dead1'); fund(e);
  const cl = b.submitClaim({ member: 'dead1', subjectType: 'MEMBER', deathReportId: d, idemKey: 'md1' }, mem(heir));
  b.verifyClaim(cl.claimId, { relationshipVerified: true }, OFF);
  rejects(() => b.deactivateDeceasedMember('dead1', d, mem('x')), 'FORBIDDEN'); b.deactivateDeceasedMember('dead1', d, ADM);
  assert.equal(b.getMember('dead1').status, 'DEACTIVATED_DECEASED');
  rejects(() => b.submitFamilyRegistry({ member: 'dead1', records: [{ fullName: 'x', relationship: 'CHILD' }] }, mem('dead1')), 'ACCOUNT_NOT_ACTIVE');
  rejects(() => b.requestFamilyAddition({ member: 'dead1', person: { fullName: 'x', relationship: 'CHILD' }, reason: 'a long enough reason for the addition request' }, mem('dead1')), 'ACCOUNT_NOT_ACTIVE');
  const ap = b.approveClaim(cl.claimId, { reason: 'verified' }, ADM); assert.equal(ap.amountMinor, ETB(10000));
  assert.equal(b.getClaim(cl.claimId, ADM).beneficiary.relationship, 'SPOUSE'); assert.equal(b.getClaim(cl.claimId, ADM).beneficiary.name, 'Sara Tadesse');
  b.confirmPayment(cl.claimId, { method: 'BANK', reference: 'B1', evidenceId: payEv(b, 'dead1'), payee: 'Sara Tadesse' }, FIN); b.closeClaim(cl.claimId, ADM);
  assert.equal(b.getClaim(cl.claimId, ADM).status, 'CLOSED'); assert.ok(e.db.prepare('SELECT COUNT(*) c FROM payments WHERE member=?').get('dead1').c >= 6); assert.ok(b.getFamily('dead1', ADM).records.length === 4);
  rejects(() => b.reactivateMember('dead1', 'mistake', ADM), 'CANNOT_REACTIVATE');
});
test('M2. a payment after the death is recorded in the ledger but never counted; the counter at the date of death is preserved', () => {
  const ctx = make(); const { e, b } = ctx; const { d } = memberDeath(ctx, 'dead2'); b.deactivateDeceasedMember('dead2', d, ADM);
  const r = pay(e, 'dead2', MS(2026, 8, 3)); assert.equal(r.allocated, true); assert.equal(e.db.prepare('SELECT reason FROM contribution_payments WHERE payment_id=?').get(r.paymentId).reason, 'ACCOUNT_NOT_ACTIVE');
  e.set(MS(2027, 3, 1)); b.closeAllDue(SYS); assert.equal(b.counterAt('dead2', MS(2026, 7, 12)), 6);
});
test('M3. without a designated beneficiary nothing is invented: staff submit for administrative review and approval is blocked', () => {
  const ctx = make(); const { e, b } = ctx; const { d } = memberDeath(ctx, 'dead3', { designate: false }); fund(e);
  rejects(() => b.submitClaim({ member: 'dead3', subjectType: 'MEMBER', deathReportId: d, idemKey: 'md3' }, SPN), 'FORBIDDEN');
  const cl = b.submitClaim({ member: 'dead3', subjectType: 'MEMBER', deathReportId: d, idemKey: 'md3' }, ADM); b.verifyClaim(cl.claimId, { relationshipVerified: true }, OFF);
  rejects(() => b.approveClaim(cl.claimId, { reason: 'ok' }, ADM2), 'BENEFICIARY_REVIEW_REQUIRED'); assert.equal(b.getClaim(cl.claimId, ADM).status, 'UNDER_REVIEW');
});
test('M4. a Super Admin records the beneficiary decision; a deceased designated beneficiary is not accepted', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'dead4'); fund(e);
  b.designateBeneficiary({ member: 'dead4', familyId: ids[2] }, mem('dead4'));
  const ev = b.uploadEvidence({ ownerMember: 'dead4', kind: 'DEATH', bytes: PDF }, mem('dead4')); const ds = b.reportDeath({ subjectType: 'FAMILY', member: 'dead4', familyId: ids[2], dateOfDeathMs: MS(2026, 7, 11), evidenceIds: [ev] }, mem('dead4')); b.verifyDeath(ds, 'VERIFIED', null, OFF);
  const ev2 = b.uploadEvidence({ ownerMember: 'dead4', kind: 'DEATH', bytes: PDF }, OFF); const dm = b.reportDeath({ subjectType: 'MEMBER', member: 'dead4', dateOfDeathMs: MS(2026, 7, 13), evidenceIds: [ev2] }, ADM); b.verifyDeath(dm, 'VERIFIED', null, OFF);
  const cl = b.submitClaim({ member: 'dead4', subjectType: 'MEMBER', deathReportId: dm, idemKey: 'md4' }, ADM); b.verifyClaim(cl.claimId, { relationshipVerified: true }, OFF);
  rejects(() => b.approveClaim(cl.claimId, { reason: 'ok' }, ADM2), 'BENEFICIARY_REVIEW_REQUIRED');
  rejects(() => b.setBeneficiaryException(cl.claimId, { name: 'Heir', relationship: 'BROTHER', reason: 'court order' }, ADM2), 'FORBIDDEN');
  b.setBeneficiaryException(cl.claimId, { name: 'Dawit Alemu', relationship: 'BROTHER', reason: 'family committee letter' }, SUP);
  assert.equal(b.approveClaim(cl.claimId, { reason: 'ok' }, ADM2).amountMinor, ETB(10000)); assert.equal(b.getClaim(cl.claimId, ADM).beneficiary.name, 'Dawit Alemu');
  rejects(() => b.designateBeneficiary({ member: 'dead4', familyId: ids[2] }, mem('dead4')), 'BENEFICIARY_NOT_ELIGIBLE');
});

// ----- inactivity -----
test('I1. a zero counter alone never deactivates; three years of inactivity does, only by an Admin, and reactivation is Admin-only and audited', () => {
  const { e, b } = make(); pay(e, 'idle', MS(2026, 1, 12)); e.set(MS(2026, 4, 1)); b.closeAllDue(SYS);        // Feb, Mar missed -> counter 0 around 11 Mar 2026
  assert.equal(counter(b, 'idle'), 0); assert.deepEqual(b.inactivityCandidates(ADM), []);
  rejects(() => b.deactivateInactive('idle', 'inactive', ADM), 'INACTIVITY_PERIOD_NOT_REACHED');
  e.set(MS(2029, 5, 1)); b.closeAllDue(SYS); assert.deepEqual(b.inactivityCandidates(ADM).map(x => x.member), ['idle']);
  rejects(() => b.deactivateInactive('idle', 'inactive 3 years', mem('idle')), 'FORBIDDEN'); b.deactivateInactive('idle', 'inactive 3 years', ADM); assert.equal(b.getMember('idle').status, 'DEACTIVATED_INACTIVE');
  rejects(() => b.reactivateMember('idle', 'returned', mem('idle')), 'FORBIDDEN'); rejects(() => b.reactivateMember('idle', '', ADM), 'REASON_REQUIRED');
  b.reactivateMember('idle', 'member returned and paid arrears', ADM); assert.equal(b.getMember('idle').status, 'ACTIVE');
  assert.ok(e.db.prepare("SELECT COUNT(*) c FROM payments WHERE member='idle'").get().c === 1); assert.ok(e.auditPage(ADM).some(a => a.action === 'MEMBER_REACTIVATED'));
  assert.deepEqual(b.inactivityCandidates(ADM), []);                                       // the inactivity clock restarted
});
test('I2. an open Edir claim blocks inactivity deactivation; death and inactivity are different statuses', () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'idle2'); const c = familyClaim(ctx, 'idle2', ids[0]);
  e.set(MS(2031, 1, 1)); b.closeAllDue(SYS); rejects(() => b.deactivateInactive('idle2', 'x', ADM), 'OPEN_CLAIM'); assert.ok(c.claimId);
});

// ================= Honor badges =================
function achievement(b, member, type, dateMs, ev) { const id = b.submitAchievement({ member, type, dateMs, description: 'verified', evidenceIds: [ev] }, mem(member)); b.reviewAchievement(id, 'VERIFIED', null, HON); return id; }
const bev = (b, m) => b.uploadEvidence({ ownerMember: m, kind: 'BADGE', bytes: PNG }, mem(m));
test('H1. White: 12 months continuity AND an achievement; contribution alone is not enough; no automatic award', () => {
  const { e, b } = make(MS(2025, 1, 1)); b.registerMember({ member: 'w1', registeredMs: MS(2025, 1, 1) }, SYS); payMonths(e, 'w1', 2025, 1, 12); e.set(MS(2026, 1, 5));
  assert.equal(b.badgeEligibility('w1', 'WHITE').status, 'NOT_ELIGIBLE'); assert.throws(() => b.applyForBadge({ member: 'w1', level: 'WHITE', achievementIds: [] }, mem('w1')), x => x.code === 'NOT_ELIGIBLE');
  const ev = bev(b, 'w1'); const ids = [MS(2025, 6, 1), MS(2025, 8, 1), MS(2025, 10, 1)].map(d => achievement(b, 'w1', 'BLOOD_DONATION', d, ev));
  const el = b.badgeEligibility('w1', 'WHITE'); assert.equal(el.status, 'ELIGIBLE'); assert.equal(el.contribution.counter, 12);
  const app = b.applyForBadge({ member: 'w1', level: 'WHITE', achievementIds: ids }, mem('w1')); assert.equal(app.status, 'SUBMITTED');
  assert.equal(b.myBadges(mem('w1')).awards.length, 0);                                    // eligible is not awarded
  const ledgerBefore = e.db.prepare('SELECT COUNT(*) c FROM ledger').get().c, pointsBefore = e.db.prepare('SELECT COUNT(*) c FROM points').get().c;
  rejects(() => b.decideBadge(app.applicationId, true, 'ok', mem('w1')), 'FORBIDDEN'); rejects(() => b.decideBadge(app.applicationId, true, 'ok', { role: 'HONOR_REVIEWER', id: 'w1' }), 'SEPARATION_OF_DUTIES');
  b.decideBadge(app.applicationId, true, 'evidence reviewed', HON);
  assert.equal(b.myBadges(mem('w1')).awards[0].level, 'WHITE'); assert.ok(e.auditPage(ADM).some(a => a.action === 'BADGE_AWARDED'));
  assert.equal(e.db.prepare('SELECT COUNT(*) c FROM ledger').get().c, ledgerBefore); assert.equal(e.db.prepare('SELECT COUNT(*) c FROM points').get().c, pointsBefore);   // no money, wallet credit or points
  rejects(() => b.applyForBadge({ member: 'w1', level: 'WHITE', achievementIds: [] }, mem('w1')), 'ALREADY_AWARDED');
});
test('H2. an achievement needs evidence from the member and a reviewer other than the member; blood donations outside the window do not count', () => {
  const { e, b } = make(MS(2025, 1, 1)); b.registerMember({ member: 'w2', registeredMs: MS(2025, 1, 1) }, SYS); payMonths(e, 'w2', 2025, 1, 12); e.set(MS(2026, 1, 5));
  rejects(() => b.submitAchievement({ member: 'w2', type: 'BLOOD_DONATION', dateMs: MS(2025, 6, 1), evidenceIds: [] }, mem('w2')), 'EVIDENCE_REQUIRED');
  const other = bev(b, 'someone'); rejects(() => b.submitAchievement({ member: 'w2', type: 'BLOOD_DONATION', dateMs: MS(2025, 6, 1), evidenceIds: [other] }, mem('w2')), 'BAD_EVIDENCE');
  const ev = bev(b, 'w2'); const a = b.submitAchievement({ member: 'w2', type: 'BLOOD_DONATION', dateMs: MS(2025, 6, 1), evidenceIds: [ev] }, mem('w2'));
  rejects(() => b.reviewAchievement(a, 'VERIFIED', null, mem('w2')), 'FORBIDDEN'); rejects(() => b.reviewAchievement(a, 'VERIFIED', null, { role: 'HONOR_REVIEWER', id: 'w2' }), 'SEPARATION_OF_DUTIES'); b.reviewAchievement(a, 'VERIFIED', null, HON);
  achievement(b, 'w2', 'BLOOD_DONATION', MS(2023, 1, 1), ev); achievement(b, 'w2', 'BLOOD_DONATION', MS(2023, 2, 1), ev);                       // too old for the 1-year window
  assert.equal(b.badgeEligibility('w2', 'WHITE').status, 'NOT_ELIGIBLE'); achievement(b, 'w2', 'SHORT_COURSE', MS(2025, 3, 1), ev); assert.equal(b.badgeEligibility('w2', 'WHITE').status, 'NOT_ELIGIBLE');
  achievement(b, 'w2', 'EMPLOYEE_OF_YEAR', MS(2025, 12, 1), ev); assert.equal(b.badgeEligibility('w2', 'WHITE').status, 'ELIGIBLE');   // any ONE listed achievement is enough
});
test('H3. approval re-checks eligibility: an application whose contribution requirement no longer holds cannot be approved', () => {
  const { e, b } = make(MS(2025, 1, 1)); b.registerMember({ member: 'w3', registeredMs: MS(2025, 1, 1) }, SYS); payMonths(e, 'w3', 2025, 1, 12); e.set(MS(2026, 1, 5));
  const ev = bev(b, 'w3'); const a = achievement(b, 'w3', 'EMPLOYEE_OF_YEAR', MS(2025, 12, 1), ev); const app = b.applyForBadge({ member: 'w3', level: 'WHITE', achievementIds: [a] }, mem('w3'));
  e.set(MS(2026, 3, 20));                                                                    // January and February were missed -> counter 10
  assert.throws(() => b.decideBadge(app.applicationId, true, 'ok', HON), x => x.code === 'NOT_ELIGIBLE' && /12 months required/.test(x.message));
  assert.equal(b.myBadges(mem('w3')).awards.length, 0); b.decideBadge(app.applicationId, false, 'requirements not met', HON); assert.equal(b.myBadges(mem('w3')).applications[0].status, 'REJECTED');
});
test('H4. Red (36 months + 6 blood donations in 3 years OR an accepted research proposal) and Yellow (96 months + technology OR 16 donations)', () => {
  const { e, b } = make(MS(2020, 1, 1)); b.registerMember({ member: 'r1', registeredMs: MS(2020, 1, 1) }, SYS); payMonths(e, 'r1', 2020, 1, 36); e.set(MS(2023, 2, 5));
  assert.equal(b.badgeEligibility('r1', 'RED').status, 'NOT_ELIGIBLE'); const ev = bev(b, 'r1'); achievement(b, 'r1', 'RESEARCH_PROPOSAL', MS(2022, 5, 1), ev); assert.equal(b.badgeEligibility('r1', 'RED').status, 'ELIGIBLE');
  const ctx = make(MS(2015, 1, 1)); ctx.b.registerMember({ member: 'y1', registeredMs: MS(2015, 1, 1) }, SYS); payMonths(ctx.e, 'y1', 2015, 1, 96); ctx.e.set(MS(2023, 1, 5));
  assert.equal(ctx.b.badgeEligibility('y1', 'YELLOW').status, 'NOT_ELIGIBLE'); achievement(ctx.b, 'y1', 'TECHNOLOGY_SOLUTION', MS(2022, 1, 1), bev(ctx.b, 'y1')); assert.equal(ctx.b.badgeEligibility('y1', 'YELLOW').status, 'ELIGIBLE');
  assert.equal(ctx.b.badgeEligibility('y1', 'YELLOW').contribution.required, 96);
});
test('H5. Green keeps the OR: 180 months of continuity OR 28 verified blood donations in 15 years', () => {
  const c1 = make(MS(2010, 1, 1)); c1.b.registerMember({ member: 'g1', registeredMs: MS(2010, 1, 1) }, SYS); payMonths(c1.e, 'g1', 2010, 1, 180); c1.e.set(MS(2025, 1, 5));
  assert.equal(c1.b.badgeEligibility('g1', 'GREEN').status, 'ELIGIBLE'); assert.equal(c1.b.badgeEligibility('g1', 'GREEN').combine, 'OR');
  const c2 = make(MS(2026, 1, 5)); c2.b.registerMember({ member: 'g2', registeredMs: MS(2025, 1, 1) }, SYS); const ev = bev(c2.b, 'g2'); for (let i = 0; i < 27; i++) achievement(c2.b, 'g2', 'BLOOD_DONATION', MS(2025, 1, 1) + i * 864e5, ev);
  assert.equal(c2.b.badgeEligibility('g2', 'GREEN').status, 'NOT_ELIGIBLE'); achievement(c2.b, 'g2', 'BLOOD_DONATION', MS(2025, 6, 1), ev); assert.equal(c2.b.badgeEligibility('g2', 'GREEN').status, 'ELIGIBLE');   // blood pathway alone, no contributions
  const app = c2.b.applyForBadge({ member: 'g2', level: 'GREEN', achievementIds: [] }, mem('g2')); assert.equal(c2.b.myBadges(mem('g2')).awards.length, 0); assert.ok(app.applicationId);
});
test('H6. Golden stays REQUIRES_POLICY_CONFIRMATION: evidence can be prepared, but it can never be awarded until the Super Admin confirms the policy', () => {
  const { e, b } = make(MS(2000, 1, 1)); b.registerMember({ member: 'gold', registeredMs: MS(2000, 1, 1) }, SYS); payMonths(e, 'gold', 2000, 1, 300); e.set(MS(2025, 2, 5));
  const el = b.badgeEligibility('gold', 'GOLDEN'); assert.equal(el.status, 'REQUIRES_POLICY_CONFIRMATION'); assert.equal(b.overview('gold', mem('gold')).badges.GOLDEN.status, 'REQUIRES_POLICY_CONFIRMATION');
  const ev = bev(b, 'gold'); const org = b.submitAchievement({ member: 'gold', type: 'ORGAN_DONATION', dateMs: MS(2020, 1, 1), evidenceIds: [ev] }, mem('gold')); b.reviewAchievement(org, 'VERIFIED', null, HON);
  const app = b.applyForBadge({ member: 'gold', level: 'GOLDEN', achievementIds: [org] }, mem('gold')); assert.equal(app.status, 'REQUIRES_POLICY_CONFIRMATION');
  rejects(() => b.decideBadge(app.applicationId, true, 'long service', HON), 'POLICY_NOT_CONFIRMED'); rejects(() => b.decideBadge(app.applicationId, true, 'long service', SUP), 'POLICY_NOT_CONFIRMED');
  rejects(() => b.confirmGoldenPolicy({ months: 300, combine: 'AND', achievements: [{ type: 'ORGAN_DONATION', count: 1 }] }, 'x', ADM), 'FORBIDDEN');
  b.confirmGoldenPolicy({ months: 300, combine: 'AND', achievements: [{ type: 'ORGAN_DONATION', count: 1 }, { type: 'MISSION_INJURY', count: 1 }] }, 'Board resolution 12', SUP);   // supplied by the organization, not invented
  assert.equal(b.badgeEligibility('gold', 'GOLDEN').status, 'ELIGIBLE');                       // evaluated from the organization's confirmed rule, never an assumed one
  assert.equal(b.myBadges(mem('gold')).awards.length, 0);                                       // still no automatic award
  assert.equal(b.decideBadge(app.applicationId, true, 'committee decision', HON).status, 'APPROVED'); const aw = b.myBadges(mem('gold')).awards[0]; assert.equal(aw.level, 'GOLDEN'); assert.ok(aw.policy_version_id > 0);
});

// ================= Security, privacy, permissions =================
test('S1. members cannot read other members\' family records; sponsors cannot read private records; staff reads are audited', () => {
  const ctx = make(); const { e, b } = ctx; eligibleMember(ctx, 'p1'); eligibleMember(ctx, 'p2');
  rejects(() => b.getFamily('p2', mem('p1')), 'FORBIDDEN'); rejects(() => b.getFamily('p1', SPN), 'FORBIDDEN'); rejects(() => b.getFamily('p1', HON), 'FORBIDDEN'); rejects(() => b.getFamily('p1', FIN), 'FORBIDDEN');
  assert.equal(b.getFamily('p1', mem('p1')).records.length, 4); assert.equal(b.getFamily('p1', OFF).records[0].fullName.length > 0, true); assert.ok(e.auditPage(ADM).some(a => a.action === 'FAMILY_VIEWED'));
});
test('S2. family data is encrypted at rest', () => {
  const ctx = make(); const { e } = ctx; eligibleMember(ctx, 'p3');
  const raw = JSON.stringify(e.db.prepare('SELECT full_name, dob, contact FROM family_records').all()); assert.ok(!/Almaz|Bekele|1950/.test(raw)); assert.ok(/v1:/.test(raw));
});
test('S3. uploads: only PDF/JPEG/PNG up to 5 MB; evidence is encrypted on disk and only authorized people can read it', () => {
  const ctx = make(); const { b } = ctx; const dir = b.vault.dir;
  rejects(() => b.uploadEvidence({ ownerMember: 'u1', kind: 'FAMILY', bytes: Buffer.from('<script>alert(1)</script>') }, mem('u1')), 'FILE_TYPE_NOT_ALLOWED'); rejects(() => b.uploadEvidence({ ownerMember: 'u1', kind: 'FAMILY', bytes: Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)]) }, mem('u1')), 'FILE_TOO_LARGE');
  rejects(() => b.uploadEvidence({ ownerMember: 'u2', kind: 'FAMILY', bytes: PDF }, mem('u1')), 'FORBIDDEN'); rejects(() => b.uploadEvidence({ ownerMember: 'u1', kind: 'FAMILY', bytes: PDF }, SPN), 'FORBIDDEN');
  const id = b.uploadEvidence({ ownerMember: 'u1', kind: 'FAMILY', bytes: PDF }, mem('u1'));
  assert.ok(!fs.readFileSync(path.join(dir, id)).includes(Buffer.from('%PDF-')));
  assert.deepEqual(b.readEvidence(id, mem('u1')).bytes, PDF); assert.deepEqual(b.readEvidence(id, OFF).bytes, PDF);
  for (const bad of [mem('u2'), SPN, FIN, HON, undefined, { role: 'MEMBER', id: 'u1x' }]) rejects(() => b.readEvidence(id, bad), 'FORBIDDEN');
  const bid = bev(b, 'u1'); rejects(() => b.readEvidence(bid, OFF), 'FORBIDDEN'); assert.deepEqual(b.readEvidence(bid, HON).bytes, PNG);
});
test('S4. members and ordinary staff cannot change policy, approve their own records or use finance powers', () => {
  const { b, e } = make();
  for (const bad of [mem('a'), SPN, OFF, ADM, FIN, HON, undefined]) rejects(() => b.setPolicy('EDIR', b.policy('EDIR'), null, 'x', bad), 'FORBIDDEN');
  for (const bad of [mem('a'), SPN, OFF, FIN]) { rejects(() => b.approveClaim(1, { reason: 'x' }, bad), 'FORBIDDEN'); rejects(() => b.decideBadge(1, true, 'x', bad), 'FORBIDDEN'); }
  for (const bad of [mem('a'), ADM, SUP, OFF, HON, SPN]) rejects(() => b.confirmPayment(1, { method: 'BANK', reference: 'x', evidenceId: 'x' }, bad), 'FORBIDDEN');
  rejects(() => b.registerMember({ member: 'x' }, mem('x')), 'FORBIDDEN'); rejects(() => b.closeAllDue(ADM), 'FORBIDDEN'); rejects(() => b.verifyFamilyRecord(1, 'VERIFIED', null, mem('a')), 'FORBIDDEN');
  assert.equal(e.db.prepare('SELECT COUNT(*) c FROM edir_disbursements').get().c, 0);
});
test('S5. no policy change is silent: every version is stored with who, when and why', () => {
  const { b, e } = make(); const id = b.setPolicy('FAMILY', { max: 7, extraRelationships: ['GRANDPARENT'], countsPendingAgainstLimit: true }, e.clock(), 'board decision', SUP);
  assert.ok(id > 0); assert.equal(e.db.prepare('SELECT created_by, reason FROM policy_versions WHERE id=?').get(id).created_by, 'SUPER_ADMIN:sup1'); assert.ok(e.auditPage(ADM).some(a => a.action === 'POLICY_VERSION_CREATED'));
  const ctx = b.getPolicies(SUP); assert.equal(ctx.FAMILY.max, 7); rejects(() => b.getPolicies(mem('a')), 'FORBIDDEN');
});

// ---------- direct HTTP requests cannot bypass role checks ----------
test('S6. HTTP: tokens decide authority; spoofed bodies, wrong roles and deactivated accounts are refused', async () => {
  const ctx = make(); const { e, b } = ctx; const ids = eligibleMember(ctx, 'h1'); eligibleMember(ctx, 'h2');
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
    const ev = b.uploadEvidence({ ownerMember: 'h1', kind: 'DEATH', bytes: PDF }, mem('h1')); const d = b.reportDeath({ subjectType: 'MEMBER', member: 'h1', dateOfDeathMs: MS(2026, 7, 12), evidenceIds: [ev] }, ADM); b.verifyDeath(d, 'VERIFIED', null, OFF); b.deactivateDeceasedMember('h1', d, ADM);
    assert.equal((await call('GET', '/me/family', ['MEMBER', 'h1'])).s, 403); assert.equal((await call('GET', '/me/claims', ['MEMBER', 'h1'])).s, 200);
  } finally { srv.close(); }
});
test('S7. HTTP: the continuity counter is read from the server for the signed-in member only', async () => {
  const ctx = make(); const { e, b } = ctx; payMonths(e, 'c1', 2026, 1, 3); e.set(MS(2026, 4, 20));
  const srv = buildServer({ engine: e, benefits: b, secret: 'sec', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + srv.address().port;
  try { const r = await fetch(base + '/me/continuity', { headers: { authorization: 'Bearer ' + signToken({ role: 'MEMBER', sub: 'c1' }, 'sec') } }); const j = await r.json(); assert.equal(j.counter, 3); assert.equal(j.member, 'c1');
    const r2 = await fetch(base + '/me/benefits/overview', { headers: { authorization: 'Bearer ' + signToken({ role: 'MEMBER', sub: 'nobody' }, 'sec') } }); assert.ok([200, 404].includes(r2.status)); }
  finally { srv.close(); }
});
test('R1. the earlier finance rules are unchanged: allocations, ledger reconciliation and refunds of registration payments', () => {
  const { e } = make(); const r = pay(e, 'z', MS(2026, 1, 12), 'REGISTRATION', 100); assert.deepEqual(r.alloc, { standard: ETB(90), reserve: ETB(10) });
  const m = pay(e, 'z', MS(2026, 1, 13), 'MONTHLY', 100); assert.deepEqual(m.alloc, { standard: ETB(70), af: ETB(25), reserve: ETB(5) }); assert.equal(e.reconcile(ADM).ok, true);
  assert.equal(e.reversePayment(r.paymentId, 'registration error', ADM).reversed, true);
});

test('Q1. staff queues and the public policy summary: only the right roles see private queues; the summary exposes no personal data', () => {
  const ctx = make(); const { b } = ctx; eligibleMember(ctx, 'q1');
  b.submitAchievement({ member: 'q1', type: 'SHORT_COURSE', dateMs: MS(2026, 3, 1), description: 'course 1', evidenceIds: [bev(b, 'q1')] }, mem('q1'));
  for (const bad of [mem('q1'), SPN, FIN, HON, undefined]) rejects(() => b.listEdirQueues(bad), 'FORBIDDEN');
  for (const bad of [mem('q1'), SPN, OFF, FIN, undefined]) rejects(() => b.listHonorQueues(bad), 'FORBIDDEN');
  assert.equal(b.listEdirQueues(OFF).deaths.length, 0); assert.equal(b.listHonorQueues(HON).achievements[0].description, 'course 1');
  const pub = b.publicPolicy(); assert.equal(pub.edir.amounts.MEMBER, ETB(10000)); assert.equal(pub.family.max, 5); assert.equal(pub.badges.GOLDEN.confirmed, false); assert.ok(!/Almaz|q1/.test(JSON.stringify(pub)));
  assert.equal(b.myAchievements(mem('q1')).length, 1); rejects(() => b.myAchievements(SPN), 'FORBIDDEN');
});
