'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet'), { attachReferrals } = require('../src/referrals'), { buildServer } = require('../src/app');
const SUP1 = { role: 'SUPER_ADMIN', id: 'sup1' }, SUP2 = { role: 'SUPER_ADMIN', id: 'sup2' }, ADM = { role: 'ADMIN', id: 'adm1' }, MEM = { role: 'MEMBER', id: 'someone' };
const PW = 'correct horse 7', DAY = 86400e3, code = c => e => e.code === c;
async function make() {
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t });
  const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e), r = await attachReferrals(e, w, { baseUrl: 'https://givana.example' });
  let n = 0;
  const tokens = {};
  const signup = async (email, referralCode, verify = true) => { const x = await a.register({ email, password: PW, referralCode }); tokens[email] = x.devToken; if (verify) await a.verifyEmail(x.devToken); return (await e.get('SELECT member FROM users WHERE email=?', email)).member; };
  const pay = (member, ref = 'p' + ++n) => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: ref, status: 'SUCCEEDED', kind: 'MONTHLY', member, amountMinor: 10000, currency: 'ETB', sandbox: true });
  // Referral bonuses are paid only from the Referral Reserve (5% of monthly contributions), so tests that expect bonuses first fund it.
  const fund = (etb = 4000, ref = 'fund' + ++n) => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: ref, status: 'SUCCEEDED', kind: 'MONTHLY', member: 'funder', amountMinor: etb * 100, currency: 'ETB', sandbox: true });   // 4,000 ETB -> 200 ETB reserve
  const activate = async (d = {}) => { const { unfunded, ...pd } = d; if (!unfunded) await fund(); const p = await r.proposePolicy({ bonusPoints: 50, ...pd }, ADM); await r.approvePolicy(p.id, SUP1); return p.id; };
  return { e, b, a, w, r, signup, tokens, pay, fund, activate, adv: ms => { t += ms; }, now: () => t };
}
const row = (e, m) => e.get('SELECT * FROM referrals WHERE referred=?', m);

test('R1. every member gets a unique readable referral code at creation; it is not the Member ID', async () => {
  const { e, r, a, signup } = await make(); const m1 = await signup('a@example.com'), m2 = await signup('b@example.com');
  const c1 = (await r.myReferral(m1)).code, c2 = (await r.myReferral(m2)).code;
  assert.match(c1, /^[A-HJKMNP-Z2-9]{8}$/); assert.notEqual(c1, c2); assert.equal((await r.myReferral(m1)).code, c1);
  assert.notEqual(c1, await a.memberNoOf(m1)); assert.equal((await e.get('SELECT COUNT(*) c FROM referral_codes')).c, 2);
  assert.equal((await r.myReferral(m1)).link, 'https://givana.example/register?ref=' + c1);
});
test('R2. registering through a link records the referrer once; unknown or malformed codes are ignored; lowercase and spacing are tolerated', async () => {
  const { e, r, signup } = await make(); const ref = await signup('ref@example.com'); const c = (await r.myReferral(ref)).code;
  const m = await signup('new@example.com', ' ' + c.toLowerCase() + ' '); const x = await row(e, m);
  assert.equal(x.referrer, ref); assert.equal(x.status, 'PENDING'); assert.equal(x.code, c);
  await signup('x1@example.com', 'ZZZZZZZZ'); await signup('x2@example.com', '!!!'); await signup('x3@example.com');
  assert.equal((await e.get('SELECT COUNT(*) c FROM referrals')).c, 1);
  await assert.rejects(e.run("INSERT INTO referrals(referrer,referred,code,registered_ms,status) VALUES (?,?,?,?,'PENDING')", 'someone-else', m, c, 1), /UNIQUE/i);   // one referrer per member, in the database
});
test('R3. self-referral is impossible: the database forbids it and an own code never attributes', async () => {
  const { e, r, signup } = await make(); const m = await signup('s@example.com'); const c = (await r.myReferral(m)).code;
  await assert.rejects(e.run("INSERT INTO referrals(referrer,referred,code,registered_ms,status) VALUES (?,?,?,?,'PENDING')", m, m, c, 1), /CHECK/i);
  await r.attribute({ member: m, referralCode: c }); assert.equal((await e.get('SELECT COUNT(*) c FROM referrals')).c, 0);
});
test('R4. with no active policy nothing is awarded: registration, verification and payments leave the referral pending', async () => {
  const { e, w, r, signup, pay } = await make(); const ref = await signup('ref@example.com'); const m = await signup('new@example.com', (await r.myReferral(ref)).code);
  await pay(m); await pay(m);
  assert.equal((await row(e, m)).status, 'PENDING'); assert.equal(await w.balance(ref), 0); assert.equal((await e.get('SELECT COUNT(*) c FROM referral_bonuses')).c, 0);
  const d = await r.myReferral(ref); assert.equal(d.bonusesActive, false); assert.equal(d.totals.pending, 1);
});
test('R5. policy approval: an Admin proposes, a different Super Admin approves; members and the proposer cannot; invalid values are refused', async () => {
  const { r } = await make();
  await assert.rejects(r.proposePolicy({ bonusPoints: 10 }, MEM), code('FORBIDDEN'));
  for (const bad of [{}, { bonusPoints: 0 }, { bonusPoints: 1.5 }, { bonusPoints: -5 }, { bonusPoints: '10' }, { bonusPoints: 10, requiredContributions: 0 }, { bonusPoints: 10, maxQualifiedPerReferrer: 0 }]) await assert.rejects(r.proposePolicy(bad, ADM), code('BAD_POLICY'));
  const p = await r.proposePolicy({ bonusPoints: 10 }, SUP1);
  await assert.rejects(r.approvePolicy(p.id, ADM), code('FORBIDDEN')); await assert.rejects(r.approvePolicy(p.id, SUP1), code('SELF_APPROVAL'));
  assert.equal(await r.activePolicy(), undefined); await r.approvePolicy(p.id, SUP2); assert.equal((await r.activePolicy()).bonus_points, 10);
  await assert.rejects(r.approvePolicy(p.id, SUP2), code('BAD_STATE'));
  const q = await r.proposePolicy({ bonusPoints: 20 }, ADM); await r.approvePolicy(q.id, SUP1);
  assert.equal((await r.listPolicies(ADM)).filter(x => x.status === 'ACTIVE').length, 1); assert.equal((await r.activePolicy()).bonus_points, 20);
  await r.deactivatePolicy(SUP1); assert.equal(await r.activePolicy(), undefined); await assert.rejects(r.deactivatePolicy(ADM), code('FORBIDDEN'));
});
test('R6. the bonus is awarded exactly once after verified registration + one monthly contribution, with evidence, wallet entry and audit', async () => {
  const { e, w, r, signup, pay, activate, adv } = await make(); const ref = await signup('ref@example.com'); const m = await signup('new@example.com', (await r.myReferral(ref)).code);
  const pid = await activate({ bonusPoints: 50 }); adv(1000);
  assert.equal(await w.balance(ref), 0); await pay(m);
  const x = await row(e, m); assert.equal(x.status, 'QUALIFIED'); assert.equal(x.policy_id, pid); assert.ok(x.evidence_payment_id);
  assert.equal(await w.balance(ref, 'REFERRAL_BONUS'), 50);
  const le = await e.get('SELECT * FROM wallet_ledger'); assert.equal(le.member, ref); assert.equal(le.type, 'REFERRAL_BONUS'); assert.equal(le.ref, 'referral:' + x.id);
  await pay(m); await pay(m); assert.equal(await w.balance(ref), 50); assert.equal((await e.get('SELECT COUNT(*) c FROM referral_bonuses')).c, 1);
  assert.ok((await e.all("SELECT * FROM audit WHERE action='REFERRAL_BONUS_AWARDED'")).length === 1);
  await assert.rejects(e.run('UPDATE referral_bonuses SET points=1'), /append-only/); await assert.rejects(e.run('DELETE FROM referral_bonuses'), /append-only/);
  assert.equal((await r.adminReport(ADM)).walletReconciles, true); assert.equal((await e.reconcile(ADM)).ok, true);
  const d = await r.myReferral(ref); assert.deepEqual(d.totals, { registrations: 1, qualified: 1, pending: 0, rejected: 0, earnedPoints: 50 });
});
test('R7. the referred member must have a verified email: a payment before verification waits, verification then completes it', async () => {
  const { e, w, r, a, signup, tokens, pay, activate, adv } = await make(); const ref = await signup('ref@example.com'); await activate(); adv(1000);
  const m = await signup('new@example.com', (await r.myReferral(ref)).code, false); await pay(m);
  assert.equal((await row(e, m)).status, 'PENDING'); assert.equal(await w.balance(ref), 0);
  await a.verifyEmail(tokens['new@example.com']);
  assert.equal((await row(e, m)).status, 'QUALIFIED'); assert.equal(await w.balance(ref), 50);
});
test('R8. contributions made before the policy was active do not count (no retroactive bonus)', async () => {
  const { e, w, r, signup, pay, activate, adv } = await make(); const ref = await signup('ref@example.com'); const m = await signup('new@example.com', (await r.myReferral(ref)).code);
  await pay(m); adv(1000); await activate();
  assert.equal((await row(e, m)).status, 'PENDING'); assert.equal(await w.balance(ref), 0);
  adv(1000); await pay(m); assert.equal((await row(e, m)).status, 'QUALIFIED'); assert.equal(await w.balance(ref), 50);
});
test('R9. required contributions, per-referrer cap, daily registration limit and qualification window are enforced', async () => {
  const { e, w, r, signup, pay, activate, adv } = await make(); const ref = await signup('ref@example.com'); const c = (await r.myReferral(ref)).code;
  await activate({ requiredContributions: 2, maxQualifiedPerReferrer: 1, maxRegistrationsPerReferrerPerDay: 3, qualifyWithinDays: 30 }); adv(1000);
  const m1 = await signup('m1@example.com', c), m2 = await signup('m2@example.com', c), m3 = await signup('m3@example.com', c), m4 = await signup('m4@example.com', c);
  assert.equal((await row(e, m4)).status, 'REJECTED'); assert.equal((await row(e, m4)).reason, 'DAILY_LIMIT');
  await pay(m1); assert.equal((await row(e, m1)).status, 'PENDING'); await pay(m1); assert.equal((await row(e, m1)).status, 'QUALIFIED');
  await pay(m2); await pay(m2); assert.equal((await row(e, m2)).status, 'REJECTED'); assert.equal((await row(e, m2)).reason, 'REFERRER_CAP');
  adv(31 * DAY); await pay(m3); assert.equal((await row(e, m3)).status, 'EXPIRED');
  assert.equal(await w.balance(ref), 50); assert.equal((await e.get('SELECT COUNT(*) c FROM referral_bonuses')).c, 1);
});
test('R10. an inactive or unverified referrer earns nothing', async () => {
  const { e, w, r, signup, pay, activate, adv } = await make(); const ref = await signup('ref@example.com'); const m = await signup('new@example.com', (await r.myReferral(ref)).code);
  await activate(); adv(1000); await e.run("UPDATE members SET status='SUSPENDED' WHERE member=?", ref); await pay(m);
  assert.equal((await row(e, m)).reason, 'REFERRER_INELIGIBLE'); assert.equal(await w.balance(ref), 0);
});
test('R11. many payments arriving at once still produce a single bonus', async () => {
  const { e, w, r, signup, pay, activate, adv } = await make(); const ref = await signup('ref@example.com'); const m = await signup('new@example.com', (await r.myReferral(ref)).code);
  await activate(); adv(1000); await Promise.all(Array.from({ length: 10 }, () => pay(m)));
  assert.equal(await w.balance(ref), 50); assert.equal((await e.get('SELECT COUNT(*) c FROM referral_bonuses')).c, 1); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('R12. disabling bonuses stops new awards and leaves earned ones untouched', async () => {
  const { e, w, r, signup, pay, activate, adv } = await make(); const ref = await signup('ref@example.com'), c = (await r.myReferral(ref)).code;
  await activate(); adv(1000); const m1 = await signup('m1@example.com', c), m2 = await signup('m2@example.com', c);
  await pay(m1); await r.deactivatePolicy(SUP1); await pay(m2);
  assert.equal(await w.balance(ref), 50); assert.equal((await row(e, m2)).status, 'PENDING');
});
test('R13. wallet ledger: categories lock cash redemption off, referral points can be transferred or gifted but not cashed out, entries are append-only and credits idempotent', async () => {
  const { e, w, signup } = await make(); const m = await signup('w@example.com');
  const cat = await e.get("SELECT * FROM point_categories WHERE code='REFERRAL_BONUS'"); assert.deepEqual([cat.transferable, cat.spendable, cat.cash_redeemable], [1, 0, 0]);
  await assert.rejects(e.run("UPDATE point_categories SET cash_redeemable=1 WHERE code='REFERRAL_BONUS'"), /CHECK/i);
  const a = await w.credit({ member: m, category: 'REFERRAL_BONUS', amount: 5, type: 'T', idemKey: 'k1' }), b = await w.credit({ member: m, category: 'REFERRAL_BONUS', amount: 5, type: 'T', idemKey: 'k1' });
  assert.equal(b.duplicate, true); assert.equal(a.entryId, b.entryId); assert.equal(await w.balance(m), 5);
  for (const amount of [0, -1, 1.5]) await assert.rejects(w.credit({ member: m, category: 'REFERRAL_BONUS', amount, type: 'T', idemKey: 'x' + amount }), code('BAD_AMOUNT'));
  await assert.rejects(w.credit({ member: m, category: 'NOPE', amount: 1, type: 'T', idemKey: 'z' }), code('UNKNOWN_CATEGORY'));
  await assert.rejects(e.run('UPDATE wallet_ledger SET amount=99'), /append-only/); await assert.rejects(e.run('DELETE FROM wallet_ledger'), /append-only/);
});
test('R14. dashboards: a member sees only their own referrals with masked identities; admin report needs an Admin', async () => {
  const { r, signup } = await make(); const ref = await signup('ref@example.com'), other = await signup('other@example.com'); const c = (await r.myReferral(ref)).code;
  await signup('friend@mail.example.org', c);
  const d = await r.myReferral(ref); assert.equal(d.referrals.length, 1); assert.equal(d.referrals[0].who, 'f***@m***.example.org'); assert.ok(!JSON.stringify(d).includes('friend'));
  assert.equal((await r.myReferral(other)).referrals.length, 0);
  await assert.rejects(r.adminReport(MEM), code('FORBIDDEN')); assert.equal((await r.adminReport(ADM)).byStatus[0].n, 1);
});
test('H2. HTTP: referral registration, dashboard, admin policy workflow with separation of duties', async () => {
  const { e, b, a, r, w, pay, fund } = await make();
  await a.createStaff({ email: 'adm@example.com', password: PW, role: 'ADMIN' }, SUP1); await a.bootstrapSuperAdmin({ email: 'root@example.com', password: PW });
  const srv = buildServer({ engine: e, benefits: b, accounts: a, referrals: r, secret: 'sec', adapters: {} }); await new Promise(res => srv.listen(0, '127.0.0.1', res)); const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (m, p, body, tok) => { const x = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: x.status, j: await x.json() }; };
  const login = async email => (await call('POST', '/auth/login', { email, password: PW })).j.token;
  try {
    const regRef = await call('POST', '/auth/register', { email: 'ref@example.com', password: PW }); await call('POST', '/auth/verify-email', { token: regRef.j.devToken }); const tRef = await login('ref@example.com');
    const dash = await call('GET', '/me/referral', null, tRef); assert.equal(dash.status, 200); assert.equal(dash.j.bonusesActive, false);
    const reg2 = await call('POST', '/auth/register', { email: 'new@example.com', password: PW, referralCode: dash.j.code }); await call('POST', '/auth/verify-email', { token: reg2.j.devToken });
    assert.equal((await call('GET', '/me/referral', null, tRef)).j.totals.registrations, 1);
    assert.equal((await call('GET', '/me/referral')).status, 401); assert.equal((await call('GET', '/admin/referrals/report', null, tRef)).status, 403);
    const tAdm = await login('adm@example.com'), tSup = await login('root@example.com');
    const pr = await call('POST', '/admin/referrals/policies', { bonusPoints: 40 }, tAdm); assert.equal(pr.status, 200);
    assert.equal((await call('POST', `/admin/referrals/policies/${pr.j.id}/approve`, {}, tAdm)).status, 403);
    assert.equal((await call('POST', '/admin/referrals/policies', { bonusPoints: 0 }, tAdm)).status, 422);
    assert.equal((await call('POST', `/admin/referrals/policies/${pr.j.id}/approve`, {}, tSup)).status, 200);
    const newM = (await e.get("SELECT member FROM users WHERE email='new@example.com'")).member; await fund(); await pay(newM);
    assert.equal(await w.balance((await e.get("SELECT member FROM users WHERE email='ref@example.com'")).member), 40);
    assert.equal((await call('GET', '/admin/referrals/report', null, tAdm)).j.bonuses.points, 40);
    assert.equal((await call('POST', '/admin/referrals/disable', {}, tAdm)).status, 403); assert.equal((await call('POST', '/admin/referrals/disable', {}, tSup)).status, 200);
  } finally { srv.close(); }
});

// ---------- S7: referral bonuses are funded only from the 5% Referral Reserve ----------
const ADMIN_R = ADM;
async function pair(ctx, tag) { const ref = await ctx.signup(tag + 'ref@example.com'), code = await ctx.e.get('SELECT code FROM referral_codes WHERE member=?', ref); const kid = await ctx.signup(tag + 'kid@example.com', code.code); return { ref, kid }; }
test('S7a. a bonus is a ledger entry Reserve -> referral obligation, never the A-F pool, with the wallet credit and a finance header', async () => {
  const c = await make(); await c.activate({ bonusPoints: 50 }); const af0 = await c.e.balance('REWARD_AF_POOL'), rs0 = await c.e.balance('REWARD_RESERVE');
  const { ref, kid } = await pair(c, 'a'); await c.pay(kid);
  assert.equal(await c.w.balance(ref, 'REFERRAL_BONUS'), 50);
  const h = await c.e.get("SELECT * FROM finance_transactions WHERE type='REFERRAL_BONUS'"); assert.equal(h.primary_source, 'REWARD_RESERVE'); assert.equal(h.primary_destination, 'OBLIG_REFERRAL'); assert.equal(h.total_minor, 5000); assert.equal(h.member, ref);
  assert.equal(await c.e.balance('OBLIG_REFERRAL'), 5000); assert.equal(await c.e.balance('REWARD_RESERVE'), rs0 + 500 - 5000);   // the kid's own monthly adds 5 ETB to the reserve, the bonus takes 50
  assert.equal(await c.e.balance('REWARD_AF_POOL'), af0 + 2500);                                                                    // only the kid's own 25% arrived; the bonus took nothing from it
  const rc = await c.e.reconcile(ADM); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(x => !x.ok)));
  assert.ok(rc.checks.some(x => /Referral bonuses are funded only from the Referral Reserve/.test(x.name)));
});
test('S7b. shortfall with the HOLD policy: the bonus waits (qualified, not credited, no ledger entry); a later reserve top-up pays it in first-in-first-out order', async () => {
  const c = await make(); await c.activate({ bonusPoints: 50, unfunded: true, shortfallPolicy: 'HOLD' });
  const p1 = await pair(c, 'a'), p2 = await pair(c, 'b'), p3 = await pair(c, 'c');
  await c.pay(p1.kid); await c.pay(p2.kid); await c.pay(p3.kid);              // each monthly gives the reserve only 5 ETB
  for (const p of [p1, p2, p3]) { assert.equal((await row(c.e, p.kid)).status, 'QUALIFIED'); assert.equal(await c.w.balance(p.ref, 'REFERRAL_BONUS'), 0); }
  assert.equal((await c.e.get("SELECT COUNT(*) c FROM referral_pending_bonuses WHERE status='WAITING'")).c, 3); assert.equal((await c.e.get("SELECT COUNT(*) c FROM finance_transactions WHERE type='REFERRAL_BONUS'")).c, 0);
  assert.equal(await c.e.balance('OBLIG_REFERRAL'), 0); assert.equal((await c.r.myReferral(p1.ref)).heldPoints, 50); assert.equal((await c.r.adminReport(ADM)).funding.waitingBonuses, 3);
  await c.fund(1000);                                                          // +50 ETB -> exactly one 50-point bonus is affordable
  assert.equal(await c.w.balance(p1.ref, 'REFERRAL_BONUS'), 50); assert.equal(await c.w.balance(p2.ref, 'REFERRAL_BONUS'), 0);   // strict FIFO
  await c.fund(2000);                                                          // +100 ETB -> the other two
  assert.equal(await c.w.balance(p2.ref, 'REFERRAL_BONUS'), 50); assert.equal(await c.w.balance(p3.ref, 'REFERRAL_BONUS'), 50);
  assert.equal((await c.e.get("SELECT COUNT(*) c FROM referral_pending_bonuses WHERE status='WAITING'")).c, 0); assert.ok((await c.e.balance('REWARD_RESERVE')) >= 0); assert.equal((await c.e.reconcile(ADM)).ok, true);
});
test('S7c. shortfall with the REJECT policy: the bonus is refused and recorded; nothing is credited, held or taken from the A-F pool', async () => {
  const c = await make(); await c.activate({ bonusPoints: 50, unfunded: true, shortfallPolicy: 'REJECT' });
  const { ref, kid } = await pair(c, 'a'); const af = await c.e.balance('REWARD_AF_POOL'); await c.pay(kid);
  const r = await row(c.e, kid); assert.equal(r.status, 'REJECTED'); assert.equal(r.reason, 'RESERVE_INSUFFICIENT'); assert.equal(await c.w.balance(ref, 'REFERRAL_BONUS'), 0);
  assert.equal((await c.e.get('SELECT COUNT(*) c FROM referral_pending_bonuses')).c, 0); assert.equal(await c.e.balance('REWARD_AF_POOL'), af + 2500); assert.equal(await c.e.balance('OBLIG_REFERRAL'), 0);
  assert.ok((await c.e.auditPage(ADM)).some(a => a.action === 'REFERRAL_BONUS_REFUSED_NO_FUNDS')); await c.fund(4000); assert.equal(await c.w.balance(ref, 'REFERRAL_BONUS'), 0);   // refused stays refused
  assert.equal((await c.e.reconcile(ADM)).ok, true);
});
test('S7d. the shortfall policy is validated; the default is HOLD; a held bonus is never duplicated or lost on repeated evaluation', async () => {
  const c = await make();
  await assert.rejects(c.r.proposePolicy({ bonusPoints: 5, shortfallPolicy: 'TAKE_FROM_AF' }, ADM), code('BAD_POLICY'));
  const p = await c.r.proposePolicy({ bonusPoints: 50 }, ADM); assert.equal((await c.e.get('SELECT shortfall_policy s FROM referral_policies WHERE id=?', p.id)).s, 'HOLD'); await c.r.approvePolicy(p.id, SUP1);
  const { ref, kid } = await pair(c, 'a'); await c.pay(kid); await c.r.evaluate(kid); await c.r.evaluate(kid); await c.r.releaseHeld();
  assert.equal((await c.e.get('SELECT COUNT(*) c FROM referral_pending_bonuses')).c, 1); assert.equal(await c.w.balance(ref, 'REFERRAL_BONUS'), 0);
  await c.fund(4000); await c.r.releaseHeld(); await c.r.releaseHeld(); assert.equal(await c.w.balance(ref, 'REFERRAL_BONUS'), 50); assert.equal((await c.e.get("SELECT COUNT(*) c FROM finance_transactions WHERE type='REFERRAL_BONUS'")).c, 1);
  assert.equal((await c.e.get('SELECT COUNT(*) c FROM referral_bonuses')).c, 1); assert.equal((await c.e.reconcile(ADM)).ok, true);
});
test('S7e. two bonuses racing for the last reserve funds: exactly one is paid, the other waits, the reserve never goes negative', async () => {
  const c = await make(); await c.activate({ bonusPoints: 50, unfunded: true }); await c.fund(1000);   // reserve holds 50 ETB, enough for one bonus
  const p1 = await pair(c, 'a'), p2 = await pair(c, 'b'); const rs = await c.e.balance('REWARD_RESERVE');
  await Promise.all([c.pay(p1.kid), c.pay(p2.kid)]);
  const paid = (await c.w.balance(p1.ref, 'REFERRAL_BONUS')) + (await c.w.balance(p2.ref, 'REFERRAL_BONUS')); assert.ok(paid <= 50 + 0 || paid === 50); assert.equal(paid, 50);
  assert.equal((await c.e.get("SELECT COUNT(*) c FROM referral_pending_bonuses WHERE status='WAITING'")).c, 1); assert.ok((await c.e.balance('REWARD_RESERVE')) >= 0); assert.ok(rs >= 0); assert.equal((await c.e.reconcile(ADM)).ok, true);
});
