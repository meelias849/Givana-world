'use strict';
// 30% Mandatory Giving: calculation, pending, recipients, allocation, atomicity, payments, adjustments, security, reconciliation.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEngine } = require('../src/engine');
const { attachGiving, givingOf } = require('../src/giving');

const SUPER = { role: 'SUPER_ADMIN', id: 'sup1' }, SUPER2 = { role: 'SUPER_ADMIN', id: 'sup2' }, ADMIN = { role: 'ADMIN', id: 'adm' };
const FIN = { role: 'FINANCE', id: 'fin1' }, NGO = { role: 'CHARITY_PARTNER', id: 'ngo1' };
const M = id => ({ role: 'MEMBER', id });
const ETB = n => n * 100;
let seq = 0;
const pay = (e, kind, member, amountEtb, extra = {}) => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'g' + (++seq), status: 'SUCCEEDED', kind, member, amountMinor: ETB(amountEtb), currency: 'ETB', sandbox: true, ...extra });
const rejects = (fn, code) => assert.throws(fn, x => x.code === code, 'expected ' + code);
const ok = e => { const r = e.reconcile(ADMIN); assert.equal(r.ok, true, JSON.stringify(r.checks.filter(c => !c.ok))); };

// Scenario: member "a" has 8,000 accumulated points from an earlier (legacy) month, then earns `reward` points in 2026-01 (rule ON).
function scenario(rewardPoints = 2000, { legacy = 8000, enable = true } = {}) {
  let t = Date.UTC(2025, 11, 10); const e = createEngine({ clock: () => t++ }); e.set = ms => { t = ms; };
  const G = attachGiving(e, { hashKey: 'test-key' });
  if (legacy) { pay(e, 'MONTHLY', 'a', legacy * 4); e.set(Date.UTC(2026, 0, 1)); e.revealMonth('2025-12', ADMIN); }   // rule still OFF: legacy behaviour
  if (enable) { e.setConfig('giving_rule_enabled', true, SUPER); G.approveRate('Owner (test)', SUPER); e.setConfig('giving_payouts_enabled', true, SUPER); }
  e.set(Date.UTC(2026, 0, 10)); pay(e, 'MONTHLY', 'a', rewardPoints * 4);
  e.set(Date.UTC(2026, 1, 1)); e.revealMonth('2026-01', ADMIN);
  G.registerBank('a', 'ET-BANK-MEMBER-A', M('a'));
  const d = G.myDecisions('a')[0];
  return { e, G, d };
}
let rid = 0;
function recipient(G, { id = 'r' + (++rid), target = 5000, owner = null, bank = 'ET-BANK-' + id, kind = 'CASE', source = 'GIVANA', approve = true, by = NGO } = {}) {
  G.submitRecipient({ id, kind, source, name: 'Name ' + id, purpose: 'Purpose ' + id, targetMinor: ETB(target), ownerMember: owner, bankAccount: bank }, by);
  if (approve) G.decideRecipient(id, 'approve', { note: 'reviewed', bankReviewNote: 'checked' }, ADMIN);
  return id;
}
let ik = 0; const key = () => 'idem-key-' + (++ik);

test('1. rule OFF by default: legacy behaviour, spendable points, no decisions', () => {
  const { e, G } = scenario(2000, { enable: false });
  assert.equal(e.pointsBalance('a'), 10000); assert.deepEqual(G.myDecisions('a'), []); ok(e);
});
test('2. rule ON: monthly A-F reward becomes PENDING_DECISION and is not spendable', () => {
  const { e, G, d } = scenario();
  assert.equal(d.status, 'PENDING_DECISION'); assert.equal(d.rewardPoints, 2000); assert.equal(e.pointsBalance('a'), 8000); ok(e);
  e.upsertProduct({ id: 'p', name: 'x', pricePoints: 9000, stock: 1 }, ADMIN);
  rejects(() => e.redeem({ member: 'a', productId: 'p', idemKey: 'r1' }), 'INSUFFICIENT_POINTS');
});
test('3. owner example: 2,000 new + 8,000 previous -> 600 giving, 1,400 retained, balance 9,400', () => {
  const { e, G, d } = scenario(); recipient(G);
  const pv = G.preview('a', d.id);
  assert.equal(pv.givingPoints, 600); assert.equal(pv.retainedPoints, 1400); assert.equal(pv.previousAccumulatedPoints, 8000); assert.equal(pv.newBalanceAfterConfirm, 9400);
  const r = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: 'r' + rid, points: 600 }], idemKey: key() });
  assert.equal(r.status, 'CONFIRMED'); assert.equal(e.pointsBalance('a'), 9400); assert.equal(e.balance('GIVING_PAYABLE'), ETB(600)); ok(e);
});
test('4. rounding: floor, and giving + retained always equals the reward', () => {
  assert.equal(givingOf(1001), 300);
  for (const r of [1, 2, 3, 4, 7, 9, 10, 99, 100, 101, 999, 1001, 2000, 12345, 999999]) { const g = givingOf(r); assert.equal(g, Math.floor(r * 0.30)); assert.equal(g + (r - g), r); }
  const { G, d } = scenario(1001); assert.equal(d.givingPoints, 300); assert.equal(d.retainedPoints, 701);
});
test('5. only eligible, verified, approved recipients are listed', () => {
  const { G, d } = scenario();
  const good = recipient(G); recipient(G, { approve: false });
  const rej = recipient(G, { approve: false }); G.decideRecipient(rej, 'reject', { note: 'bad' }, ADMIN);
  const sus = recipient(G); G.decideRecipient(sus, 'suspend', { note: 'x' }, ADMIN);
  const clo = recipient(G); G.decideRecipient(clo, 'close', { note: 'x' }, ADMIN);
  assert.deepEqual(G.preview('a', d.id).eligibleRecipients.map(r => r.id), [good]);
  for (const bad of [rej, sus, clo, 'nope']) rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: bad, points: 600 }], idemKey: key() }), 'RECIPIENT_NOT_ELIGIBLE');
});
test('6. no recipient, no finalize: nothing is deducted or released', () => {
  const { e, G, d } = scenario(); recipient(G);
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [], idemKey: key() }), 'RECIPIENT_REQUIRED');
  assert.equal(e.pointsBalance('a'), 8000); assert.equal(G.myDecisions('a')[0].status, 'PENDING_DECISION'); assert.equal(e.balance('GIVING_PAYABLE'), 0); ok(e);
});
test('7. repeated requests never deduct twice (same key replay, new key on a finished decision)', () => {
  const { e, G, d } = scenario(); const r = recipient(G);
  const k = key(), a = [{ recipientId: r, points: 600 }];
  const first = G.confirm({ member: 'a', decisionId: d.id, allocations: a, idemKey: k });
  const again = G.confirm({ member: 'a', decisionId: d.id, allocations: a, idemKey: k });
  assert.equal(again.duplicate, true); assert.equal(again.allocations[0].ref, first.allocations[0].ref);
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: a, idemKey: key() }), 'ALREADY_CONFIRMED');
  assert.equal(e.balance('GIVING_PAYABLE'), ETB(600)); assert.equal(e.pointsBalance('a'), 9400); ok(e);
});
test('8. split across recipients totals exactly 30%; unique transaction reference per allocation', () => {
  const { e, G, d } = scenario(); const r1 = recipient(G), r2 = recipient(G);
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r1, points: 300 }, { recipientId: r2, points: 200 }], idemKey: key() }), 'ALLOCATION_TOTAL_MISMATCH');
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r1, points: 300 }, { recipientId: r2, points: 400 }], idemKey: key() }), 'OVER_ALLOCATION');
  const r = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r1, points: 250 }, { recipientId: r2, points: 350 }], idemKey: key() });
  assert.equal(r.allocations.reduce((s, x) => s + x.points, 0), 600); assert.notEqual(r.allocations[0].ref, r.allocations[1].ref); ok(e);
});
test('9. member may leave part pending: 70% stays locked until the whole 30% is assigned, then released once', () => {
  const { e, G, d } = scenario(); const r1 = recipient(G), r2 = recipient(G);
  const p = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r1, points: 200 }], allowPartial: true, idemKey: key() });
  assert.equal(p.status, 'PARTIAL'); assert.equal(p.unassignedGivingPoints, 400); assert.equal(p.retainedReleased, false); assert.equal(e.pointsBalance('a'), 8000); ok(e);
  const f = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r2, points: 400 }], idemKey: key() });
  assert.equal(f.status, 'CONFIRMED'); assert.equal(e.pointsBalance('a'), 9400); ok(e);
  assert.equal(e.all("SELECT * FROM points WHERE type='AF_REWARD_RETAINED'").length, 1);
});
test('10. target nearly reached: only the remaining amount is allocated, the rest stays for another recipient', () => {
  const { e, G, d } = scenario(); const small = recipient(G, { target: 200 }), big = recipient(G);
  const p = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: small, points: 600 }], allowPartial: true, idemKey: key() });
  assert.equal(p.allocations[0].points, 200); assert.equal(p.cappedAtRemainingTarget, true); assert.equal(p.needsAnotherRecipient, true); assert.equal(p.unassignedGivingPoints, 400);
  assert.equal(e.get('SELECT status FROM giving_recipients WHERE id=?', small).status, 'CLOSED');   // never exceeds the verified target
  const f = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: big, points: 400 }], idemKey: key() });
  assert.equal(f.status, 'CONFIRMED'); ok(e);
});
test('11. a recipient already at its target is refused, atomically (nothing is written)', () => {
  const { e, G, d } = scenario(); const full = recipient(G, { id: 'full', target: 100 }), r2 = recipient(G);
  pay(e, 'HELP_DONATION', 'donor', 100, { caseId: 'full' });                   // verified donations already filled it
  const before = e.all('SELECT COUNT(*) c FROM ledger')[0].c;
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r2, points: 300 }, { recipientId: full, points: 300 }], idemKey: key() }), 'TARGET_REACHED');
  assert.equal(e.all('SELECT COUNT(*) c FROM ledger')[0].c, before); assert.equal(e.all('SELECT COUNT(*) c FROM giving_allocations')[0].c, 0);
  assert.equal(G.myDecisions('a')[0].status, 'PENDING_DECISION'); assert.equal(e.pointsBalance('a'), 8000); ok(e);
});
test('12. verified help donations count toward the target (remaining target is exact)', () => {
  const { e, G, d } = scenario(); recipient(G, { id: 'c1', target: 1000 }); pay(e, 'HELP_DONATION', 'donor', 900, { caseId: 'c1' });
  assert.equal(G.preview('a', d.id).eligibleRecipients.find(r => r.id === 'c1').remainingPoints, 100);
});
test('13. self-allocation is blocked on the server (owner, same bank, owner sharing a bank)', () => {
  const { e, G, d } = scenario();
  const own = recipient(G, { owner: 'a', by: M('a'), approve: false }); G.decideRecipient(own, 'approve', { note: 'ok' }, ADMIN);
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: own, points: 600 }], idemKey: key() }), 'SELF_ALLOCATION');
  const sameBank = recipient(G, { bank: 'ET-BANK-MEMBER-A', approve: false }); G.decideRecipient(sameBank, 'approve', { note: 'ok', bankReviewNote: 'reviewed' }, ADMIN);
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: sameBank, points: 600 }], idemKey: key() }), 'RELATED_PARTY');
  G.registerBank('friend', 'ET-BANK-MEMBER-A', M('friend'));                  // an owner who shares the member's bank account
  const viaOwner = recipient(G, { owner: 'friend', approve: false }); G.decideRecipient(viaOwner, 'approve', { note: 'ok', bankReviewNote: 'reviewed' }, ADMIN);
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: viaOwner, points: 600 }], idemKey: key() }), 'RELATED_PARTY');
  assert.deepEqual(G.preview('a', d.id).eligibleRecipients, []); assert.equal(e.pointsBalance('a'), 8000);
});
test('14. a member without a registered bank account cannot finalize (related-party check needs it)', () => {
  const { e, G, d } = scenario(); const r = recipient(G); e.run('DELETE FROM member_banks');
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r, points: 600 }], idemKey: key() }), 'BANK_REQUIRED');
});
test('15. matching bank details are flagged; approval needs a documented review and a different person', () => {
  const { G } = scenario(); G.registerBank('x', 'ET-BANK-SHARED-1', M('x'));
  const s = G.submitRecipient({ id: 'f1', kind: 'CAMPAIGN', source: 'NGO', name: 'n', purpose: 'p', targetMinor: ETB(100), bankAccount: 'ET-BANK-SHARED-1' }, NGO);
  assert.equal(s.flagged, true);
  rejects(() => G.decideRecipient('f1', 'approve', {}, ADMIN), 'BANK_REVIEW_REQUIRED');
  rejects(() => G.decideRecipient('f1', 'approve', { bankReviewNote: 'x' }, { role: 'ADMIN', id: 'ngo1' }), 'SEPARATION_OF_DUTIES');
  assert.equal(G.decideRecipient('f1', 'approve', { bankReviewNote: 'verified with bank letter' }, ADMIN).status, 'APPROVED');
});
test('16. rule disabled or rate not approved: nothing can be finalized', () => {
  const a = scenario(2000, { enable: false });
  rejects(() => a.G.preview('a', 1), 'FEATURE_DISABLED');
  const b = scenario(); b.e.run("UPDATE config SET value='null' WHERE key='giving_rate_approved_by'");
  rejects(() => b.G.confirm({ member: 'a', decisionId: b.d.id, allocations: [{ recipientId: 'x', points: 1 }], idemKey: key() }), 'RATE_NOT_APPROVED');
});
test('17. pending rewards never expire or auto-release', () => {
  const { e, G, d } = scenario(); const r = recipient(G);
  e.set(Date.UTC(2031, 5, 1)); e.processPending();
  assert.equal(G.myDecisions('a')[0].status, 'PENDING_DECISION'); assert.equal(e.pointsBalance('a'), 8000);
  assert.equal(G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r, points: 600 }], idemKey: key() }).status, 'CONFIRMED');
});
test('18. a member can only see and decide their own reward', () => {
  const { G, d } = scenario(); const r = recipient(G); G.registerBank('b', 'ET-BANK-B-0001', M('b'));
  rejects(() => G.preview('b', d.id), 'NOT_FOUND');
  rejects(() => G.confirm({ member: 'b', decisionId: d.id, allocations: [{ recipientId: r, points: 600 }], idemKey: key() }), 'NOT_FOUND');
});
test('19. atomic: a failure on the second allocation rolls back the first', () => {
  const { e, G, d } = scenario(); const r1 = recipient(G);
  const before = [e.all('SELECT COUNT(*) c FROM ledger')[0].c, e.pointsBalance('a')];
  rejects(() => G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r1, points: 300 }, { recipientId: 'missing', points: 300 }], idemKey: key() }), 'RECIPIENT_NOT_ELIGIBLE');
  assert.deepEqual([e.all('SELECT COUNT(*) c FROM ledger')[0].c, e.pointsBalance('a')], before); assert.equal(e.all('SELECT COUNT(*) c FROM giving_allocations')[0].c, 0); ok(e);
});
test('20. support is PAID only through a verified payment record; amounts, roles and duplicates are enforced', () => {
  const { e, G, d } = scenario(); const r = recipient(G);
  const c = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r, points: 600 }], idemKey: key() }); const id = c.allocations[0].allocationId;
  const args = { method: 'BANK', reference: 'BK-1', evidence: 'statement 5', paidOn: '2026-01-31', amountMinor: ETB(600) };
  rejects(() => G.recordSupportPayment(id, args, SUPER), 'FORBIDDEN');
  rejects(() => G.recordSupportPayment(id, args, M('a')), 'FORBIDDEN');
  rejects(() => G.recordSupportPayment(id, { ...args, amountMinor: ETB(500) }, FIN), 'AMOUNT_MISMATCH');
  rejects(() => G.recordSupportPayment(id, { ...args, reference: ' ' }, FIN), 'REFERENCE_REQUIRED');
  rejects(() => G.recordSupportPayment(id, { ...args, paidOn: '2099-01-01' }, FIN), 'BAD_DATE');
  rejects(() => G.recordSupportPayment(id, args, ADMIN), 'SEPARATION_OF_DUTIES');   // ADMIN approved the recipient
  assert.equal(e.get('SELECT status FROM giving_allocations WHERE id=?', id).status, 'OBLIGATED');
  assert.equal(G.recordSupportPayment(id, args, FIN).status, 'PAID');
  assert.equal(G.recordSupportPayment(id, args, FIN).duplicate, true);
  assert.equal(e.balance('GIVING_PAYABLE'), 0); assert.equal(e.balance('GIVING_PAID'), ETB(600)); ok(e);
});
test('21. payouts stay blocked until explicitly enabled', () => {
  const { e, G, d } = scenario(); const r = recipient(G);
  const c = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r, points: 600 }], idemKey: key() });
  e.setConfig('giving_payouts_enabled', false, SUPER);
  rejects(() => G.recordSupportPayment(c.allocations[0].allocationId, { method: 'BANK', reference: 'B', evidence: 'e', paidOn: '2026-01-31', amountMinor: ETB(600) }, FIN), 'PAYOUTS_DISABLED');
});
test('22. adjustment: separate, linked, two-person, no history edited or deleted', () => {
  const { e, G, d } = scenario(); const r = recipient(G);
  const c = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r, points: 600 }], idemKey: key() }); const aid = c.allocations[0].allocationId;
  const j = G.proposeAdjustment({ allocationId: aid, contributionPaymentId: 2, resolution: 'RETURN_TO_POOL', reason: 'contribution reversed after review' }, ADMIN);
  rejects(() => G.proposeAdjustment({ allocationId: aid, resolution: 'RETURN_TO_POOL', reason: 'x' }, M('a')), 'FORBIDDEN');
  rejects(() => G.decideAdjustment(j.id, true, ADMIN), 'FORBIDDEN');
  const mine = { role: 'SUPER_ADMIN', id: 'adm' }; rejects(() => G.decideAdjustment(j.id, true, mine), 'SEPARATION_OF_DUTIES');
  assert.equal(G.decideAdjustment(j.id, true, SUPER2).status, 'APPROVED');
  assert.equal(e.get('SELECT status,points FROM giving_allocations WHERE id=?', aid).points, 600);        // original row is kept
  assert.equal(e.get('SELECT status FROM giving_allocations WHERE id=?', aid).status, 'ADJUSTED');
  assert.equal(e.balance('GIVING_PAYABLE'), 0); assert.ok(e.get("SELECT 1 x FROM ledger WHERE type='GIVING_SURRENDER'")); assert.ok(e.get("SELECT 1 x FROM ledger WHERE type='GIVING_ADJUSTMENT'")); ok(e);
});
test('23. a paid allocation cannot be silently reversed', () => {
  const { e, G, d } = scenario(); const r = recipient(G);
  const aid = G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r, points: 600 }], idemKey: key() }).allocations[0].allocationId;
  G.recordSupportPayment(aid, { method: 'BANK', reference: 'B9', evidence: 'e', paidOn: '2026-01-31', amountMinor: ETB(600) }, FIN);
  const j = G.proposeAdjustment({ allocationId: aid, resolution: 'RETURN_TO_POOL', reason: 'r' }, ADMIN);
  rejects(() => G.decideAdjustment(j.id, true, SUPER), 'ALLOCATION_ALREADY_PAID'); ok(e);
});
test('24. history is append-only: allocations, decisions and adjustments cannot be edited or deleted', () => {
  const { e, G, d } = scenario(); const r = recipient(G);
  G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r, points: 600 }], idemKey: key() });
  assert.throws(() => e.run('UPDATE giving_allocations SET points=1'), /immutable/); assert.throws(() => e.run('DELETE FROM giving_allocations'), /append-only/);
  assert.throws(() => e.run('UPDATE giving_decisions SET reward_points=1'), /immutable/); assert.throws(() => e.run('DELETE FROM giving_decisions'), /append-only/);
  assert.throws(() => e.run('DELETE FROM ledger'), /append-only/);
});
test('25. past months are untouched when the rule is switched on later', () => {
  const { e } = scenario(); assert.equal(e.all("SELECT * FROM points WHERE type='AF_REWARD'").length, 1);   // 2025-12 stayed a normal spendable reward
  assert.equal(e.get("SELECT COUNT(*) c FROM giving_decisions").c, 1);
});
test('26. a reward too small to give (1-3 points) carries forward with nothing to allocate', () => {
  const { e, G, d } = scenario(3); assert.equal(d.givingPoints, 0); assert.equal(d.retainedPoints, 3);
  const r = G.confirm({ member: 'a', decisionId: d.id, allocations: [], idemKey: key() });
  assert.equal(r.status, 'CONFIRMED'); assert.equal(e.pointsBalance('a'), 8003); ok(e);
});
test('27. only the monthly A-F reward is used: other point sources and the previous balance are never reduced', () => {
  const { e, G, d } = scenario(); const r = recipient(G);
  const before = e.pointsBalance('a', 'AF'); G.confirm({ member: 'a', decisionId: d.id, allocations: [{ recipientId: r, points: 600 }], idemKey: key() });
  assert.equal(e.pointsBalance('a', 'AF') - before, 1400); assert.equal(e.all("SELECT SUM(amount) s FROM points WHERE type='AF_REWARD'")[0].s, 8000); ok(e);
});
test('28. bank accounts are stored only as keyed hashes', () => {
  const { e, G } = scenario(); recipient(G, { bank: 'ET-PLAIN-12345' });
  const dump = JSON.stringify([e.all('SELECT * FROM member_banks'), e.all('SELECT * FROM giving_recipients')]);
  assert.ok(!dump.includes('ET-PLAIN-12345') && !dump.includes('MEMBER-A'));
});

// ---------- HTTP layer: authority comes only from the signed token ----------
const { buildServer } = require('../src/app');
const { signToken } = require('../src/auth');
async function http(scn, fn) {
  const SECRET = 's3cret-for-tests';
  const srv = buildServer({ engine: scn.e, giving: scn.G, benefits: { getMember: () => null, publicPolicy: () => ({}) }, secret: SECRET, env: 'sandbox', adapters: {} });
  await new Promise(r => srv.listen(0, r)); const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (method, path, who, body) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: 'Bearer ' + signToken({ role: who[0], sub: who[1] }, SECRET) } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  try { await fn(call); } finally { srv.close(); }
}
test('29. HTTP: unauthenticated is refused; member sees only their own pending reward; forged body ids are ignored', async () => {
  const s = scenario(); const r = recipient(s.G);
  await http(s, async call => {
    assert.equal((await call('GET', '/me/giving/pending', null)).status, 401);
    const mine = await call('GET', '/me/giving/pending', ['MEMBER', 'a']); assert.equal(mine.body[0].status, 'PENDING_DECISION');
    assert.deepEqual((await call('GET', '/me/giving/pending', ['MEMBER', 'someone-else'])).body, []);
    const pv = await call('GET', `/me/giving/${s.d.id}/preview`, ['MEMBER', 'a']); assert.equal(pv.body.givingPoints, 600); assert.equal(pv.body.eligibleRecipients.length, 1);
    assert.equal((await call('GET', `/me/giving/${s.d.id}/preview`, ['MEMBER', 'someone-else'])).status, 404);
    const forged = await call('POST', `/me/giving/${s.d.id}/confirm`, ['MEMBER', 'mallory'], { member: 'a', allocations: [{ recipientId: r, points: 600 }], idemKey: 'forged-key-1' });
    assert.equal(forged.status, 404);
    const good = await call('POST', `/me/giving/${s.d.id}/confirm`, ['MEMBER', 'a'], { allocations: [{ recipientId: r, points: 600 }], idemKey: 'http-key-0001' });
    assert.equal(good.status, 200); assert.equal(good.body.newBalance, 9400);
    assert.equal((await call('POST', '/admin/giving/allocations/1/pay', ['MEMBER', 'a'], {})).status, 403);
    assert.equal((await call('POST', '/admin/giving/allocations/1/pay', ['SUPER_ADMIN', 'sup1'], {})).status, 403);
  });
});
test('30. HTTP: self-allocation is rejected with 403 and a clear reason', async () => {
  const s = scenario(); const own = recipient(s.G, { owner: 'a', by: M('a'), approve: false }); s.G.decideRecipient(own, 'approve', { note: 'ok' }, ADMIN);
  await http(s, async call => {
    const res = await call('POST', `/me/giving/${s.d.id}/confirm`, ['MEMBER', 'a'], { allocations: [{ recipientId: own, points: 600 }], idemKey: 'http-key-0002' });
    assert.equal(res.status, 403); assert.equal(res.body.error, 'SELF_ALLOCATION'); assert.match(res.body.message, /own Help Me/);
  });
});
