'use strict';
const { mapA, filterA } = require('../src/aseq');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEngine } = require('../src/engine');
const M = require('../src/money');
const { signToken, verifyToken, verifyWebhook } = require('../src/auth');

const SUPER = { role: 'SUPER_ADMIN', id: 'root' }, ADMIN = { role: 'ADMIN', id: 'adm' }, MEMBER = { role: 'MEMBER', id: 'm1' };
const ETB = n => n * 100;
const JAN = Date.UTC(2026, 0, 10);
// Deterministic server clock: every call advances 1 ms so verification order is exact.
async function make(start = JAN, opts = {}) {
  let t = start; const e = await createEngine({ clock: () => t++, ...opts });
  e.set = ms => { t = ms; };
  return e;
}
let seq = 0, fseq = 0;
// Registration gives no points (owner decision 14 Nov), so tests that need a member with spendable points fund the reserve through a monthly
// payment (5% of it goes to the reserve) and make a funded admin grant.
const seedPoints = async (e, member, pts) => { await pay(e, 'MONTHLY', 'funder' + (++fseq), pts * 4);   // 25% of the payment funds the A-F pool by exactly pts ETB
  const c = pts * 100, n = ++seq;   // a funded Level Reward credit (source AF): pool -> obligation, plus the points row; the same two writes the monthly reveal makes
  await e.tx(async () => { await e.post('seed:' + n, 'POINTS_ISSUED', [{ account: 'REWARD_AF_POOL', amount: -c }, { account: 'OBLIG_AF', amount: c }], { member });
    await e.run('INSERT INTO points(ts_ms,member,source,amount,type,period,idem_key) VALUES (?,?,?,?,?,?,?)', Date.now(), member, 'AF', pts, 'AF_REWARD', '2026-01', 'seed' + n); }); };
const pay = async (e, kind, member, amountEtb, extra = {}) => await e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'r' + (++seq), status: 'SUCCEEDED', kind, member, amountMinor: ETB(amountEtb), currency: 'ETB', sandbox: true, ...extra });
const rejectsWith = async (fn, code) => await assert.rejects(async () => fn(), e => e.code === code, 'expected ' + code);

// ---------- 1, 2, 3: allocation ----------
test('1. registration 100 ETB -> 100% Standard, no points, no reserve share (owner decision 14 Nov)', async () => {
  const e = await make(); const r = await pay(e, 'REGISTRATION', 'a', 100);
  assert.deepEqual(r.alloc, { standard: ETB(100), reserve: 0 }); assert.equal(r.rewards.length, 0);
  const b = await e.balances(ADMIN); assert.equal(b.STANDARD, ETB(100)); assert.equal(b.REWARD_RESERVE, 0); assert.equal(await e.pointsBalance('a'), 0);
});

test('2. monthly 100 ETB -> 70 Standard / 25 A-F / 5 Reserve (percent of the original amount)', async () => {
  const e = await make(); const r = await pay(e, 'MONTHLY', 'a', 100);
  assert.deepEqual(r.alloc, { standard: ETB(70), af: ETB(25), reserve: ETB(5) });
  const b = await e.balances(ADMIN); assert.equal(b.REWARD_AF_POOL, ETB(25)); assert.equal(b.REWARD_RESERVE, ETB(5));
});
test('3. every allocation reconciles to the original amount (incl. odd cents)', async () => {
  for (const a of [1, 3, 7, 99, 101, 12345, 99999, 1000001]) {
    const r = M.allocateRegistration(a, { reserveBps: 1000 }); assert.equal(r.standard + r.reserve, a);
    const m = M.allocateMonthly(a, { afBps: 2500, reserveBps: 500 }); assert.equal(m.standard + m.af + m.reserve, a);
  }
  assert.equal(M.toMinor('100.5'), 10050); await rejectsWith(() => M.toMinor('1e3'), 'BAD_AMOUNT'); await rejectsWith(() => M.toMinor(1.5), 'BAD_AMOUNT');
});

// ---------- 4, 5, 6: verification & duplicates ----------
test('4. a repeated webhook does not allocate twice', async () => {
  const e = await make(); const ev = { provider: 'CHAPA', providerRef: 'X1', status: 'SUCCEEDED', kind: 'MONTHLY', member: 'a', amountMinor: ETB(100), currency: 'ETB' };
  assert.equal((await e.ingestPaymentEvent(ev)).allocated, true);
  assert.equal((await e.ingestPaymentEvent(ev)).duplicate, true); assert.equal((await e.ingestPaymentEvent(ev)).duplicate, true);
  assert.equal((await e.balances(ADMIN)).STANDARD, ETB(70));
});
test('5. failed or unverified payments allocate nothing and issue no points', async () => {
  const e = await make();
  for (const status of ['FAILED', 'PENDING', 'CANCELLED', 'REVERSED', undefined]) {
    const r = await e.ingestPaymentEvent({ provider: 'P', providerRef: 'f' + status, status, kind: 'REGISTRATION', member: 'a', amountMinor: ETB(100), currency: 'ETB' });
    assert.equal(r.allocated, false);
  }
  const b = await e.balances(ADMIN); assert.equal(b.STANDARD, 0); assert.equal(b.REWARD_RESERVE, 0); assert.equal(await e.pointsBalance('a'), 0);
  assert.equal((await e.ingestPaymentEvent({ provider: 'P', providerRef: 'jpy', status: 'SUCCEEDED', kind: 'MONTHLY', member: 'a', amountMinor: 100, currency: 'JPY' })).reason, 'CURRENCY_NOT_SUPPORTED');   // only the seven approved currencies
});
test('6. registration never issues points, even with repeat payments or webhooks, and points can never be issued unfunded', async () => {
  const e = await make(); await pay(e, 'REGISTRATION', 'a', 100); await pay(e, 'REGISTRATION', 'a', 100);
  assert.equal(await e.pointsBalance('a'), 0); assert.equal((await e.pendingRewards(ADMIN)).length, 0);
  assert.equal((await pay(e, 'REGISTRATION', 'b', 100, { registrationComplete: false })).rewards.length, 0);
  await rejectsWith(async () => await e.requestReward({ member: 'a', type: 'REGISTRATION_REWARD', points: 10, key: 'reg:a' }), 'RESERVE_REWARD_REMOVED');   // Reserve Reward is not a category: nothing can request it
  assert.equal(await e.pointsBalance('a'), 0);
});

// ---------- 7: reserve is never overspent ----------
test('7. Reserve Reward is removed: no path issues Reserve-funded points, and the Referral Reserve itself is untouched', async () => {
  const e = await make(); await pay(e, 'MONTHLY', 'f1', 1000);                       // 5% of 1,000 ETB = 50 ETB in the Referral Reserve
  for (let i = 1; i <= 4; i++) await rejectsWith(async () => await e.adminGrant({ member: 'u' + i, points: 30, reason: 'test', key: 'k' + i }, SUPER), 'RESERVE_REWARD_REMOVED');
  for (let i = 1; i <= 4; i++) assert.equal(await e.pointsBalance('u' + i), 0);
  assert.equal((await e.balances(ADMIN)).REWARD_RESERVE, ETB(50));                    // the 5% Referral Reserve keeps every cent: it only funds referral bonuses
  assert.equal((await e.balances(ADMIN)).OBLIG_RESERVE, 0); assert.equal((await e.pendingRewards(ADMIN)).length, 0);
  assert.equal(await e.processPending(), 0); assert.equal((await e.get("SELECT COUNT(*) c FROM points WHERE source='RESERVE'")).c, 0);
  assert.equal((await e.reconcile(ADMIN)).ok, true);
});

// ---------- 8, 9, 10: A-F ----------
test('8. A-F rewards can never exceed the pool', async () => {
  const e = await make(); for (let i = 0; i < 37; i++) await pay(e, 'MONTHLY', 'm' + i, 100 + (i % 7));
  const pool = await e.balance('REWARD_AF_POOL'); e.set(Date.UTC(2026, 1, 1));
  const r = await e.revealMonth('2026-01', ADMIN);
  await assert.ok(r.distributed <= pool); assert.equal(r.distributed + r.remainder, pool);
  await assert.ok((await e.balance('REWARD_AF_POOL')) >= 0 && (await e.balance('REWARD_AF_POOL')) === r.remainder);
});
test('9. Level A gets exactly six times Level F before rounding', () => {
  const B = 2500000, counts = { A: 10, B: 100, C: 890, D: 3, E: 2, F: 5 }, w = { A: 6, B: 5, C: 4, D: 3, E: 2, F: 1 };
  let W = 0; for (const l of 'ABCDEF') W += counts[l] * w[l];
  const a = M.weightedShare(B, W, w.A), f = M.weightedShare(B, W, w.F);
  assert.equal(a.num * f.den, 6n * f.num * a.den);
});
test('10. queue boundaries', () => {
  const at = { 1: 'A', 10: 'A', 11: 'B', 110: 'B', 111: 'C', 1110: 'C', 1111: 'D', 11110: 'D', 11111: 'E', 111110: 'E', 111111: 'F', 5000000: 'F' };
  for (const [pos, lvl] of Object.entries(at)) assert.equal(M.levelOf(+pos), lvl, 'position ' + pos);
});
test('10b. queue order is by server verification time and levels follow it', async () => {
  const e = await make(); for (let i = 1; i <= 12; i++) await pay(e, 'MONTHLY', 'm' + i, 100);
  const q = await e.queueFor('2026-01'); assert.equal(q[0].member, 'm1'); assert.equal(q[9].level, 'A'); assert.equal(q[10].level, 'B'); assert.equal(q[11].member, 'm12');
});
test('spec example: 25,000 ETB with 10 A / 100 B / 890 C (total weight 4,120)', async () => {
  const d = M.computeDistribution(ETB(25000), { A: 10, B: 100, C: 890 }, { A: 6, B: 5, C: 4, D: 3, E: 2, F: 1 });
  assert.equal(d.totalWeight, 4120);
  assert.deepEqual([d.perLevel.A, d.perLevel.B, d.perLevel.C], [36, 30, 24]);   // floor(25000/4120 x weight)
  assert.equal(d.totalMinor, ETB(10 * 36 + 100 * 30 + 890 * 24)); await assert.ok(d.totalMinor <= ETB(25000));
  assert.equal(d.remainderMinor, ETB(25000) - d.totalMinor);
});

// ---------- 11: hidden until reveal ----------
test('11. results stay hidden until the authorized reveal', async () => {
  const e = await make(); await pay(e, 'MONTHLY', 'a', 100);
  assert.deepEqual(await e.memberResult('a', '2026-01'), { status: 'PENDING_REVEAL', revealsOn: '2026-02-01', automatic: true });   // the member's own entry waits; no rank or level is shown
  assert.deepEqual(await e.memberResult('zzz', '2026-01'), { status: 'HIDDEN' });   // no entry that month
  await rejectsWith(async () => await e.revealMonth('2026-01', ADMIN), 'REVEAL_NOT_AUTHORIZED');       // still January
  assert.deepEqual(await e.memberResult('a', '2026-01'), { status: 'PENDING_REVEAL', revealsOn: '2026-02-01', automatic: true });
  e.set(Date.UTC(2026, 1, 1)); await e.revealMonth('2026-01', ADMIN);
  const r = await e.memberResult('a', '2026-01'); assert.equal(r.status, 'REVEALED'); assert.equal(r.level, 'A'); assert.equal(r.rank, 1);
  await rejectsWith(async () => await e.revealMonth('2026-01', ADMIN), 'ALREADY_REVEALED');
  await rejectsWith(async () => await e.revealMonth('2026-01', MEMBER), 'FORBIDDEN');
});

// ---------- 12, 13 & decision 5: rounding / empty / carry-forward ----------
test('12 + decision 5. rounding remainder stays in the A-F pool and carries to the next month', async () => {
  const e = await make(); for (let i = 1; i <= 3; i++) await pay(e, 'MONTHLY', 'm' + i, 100.33 > 0 ? 100 : 0);
  await pay(e, 'MONTHLY', 'm4', 33);                                         // odd split
  e.set(Date.UTC(2026, 1, 1)); const jan = await e.revealMonth('2026-01', ADMIN);
  await assert.ok(jan.remainder >= 0 && jan.remainder < jan.budget);
  assert.equal(await e.balance('REWARD_AF_POOL'), jan.remainder);
  e.set(Date.UTC(2026, 1, 5)); await pay(e, 'MONTHLY', 'm1', 100);
  e.set(Date.UTC(2026, 2, 1)); const feb = await e.revealMonth('2026-02', ADMIN);
  assert.equal(feb.budget, jan.remainder + ETB(25));                  // carried forward, not discarded, not moved to Reserve
  assert.equal((await e.balance('REWARD_RESERVE')) > 0, true);
  assert.equal((await e.reconcile(ADMIN)).ok, true);
});
test('13. no eligible members -> no invented recipients; the pool carries forward', async () => {
  const e = await make(); await pay(e, 'REGISTRATION', 'a', 100); await pay(e, 'SPONSOR', null, 500);   // no monthly payers
  e.set(Date.UTC(2026, 1, 1)); const r = await e.revealMonth('2026-01', ADMIN);
  assert.equal(r.members, 0); assert.equal(r.distributed, 0);
  assert.equal((await e.get("SELECT COUNT(*) c FROM points WHERE type='AF_REWARD'")).c, 0);
  e.set(Date.UTC(2026, 1, 3)); await pay(e, 'MONTHLY', 'z', 100);
  e.set(Date.UTC(2026, 2, 1)); assert.equal((await e.revealMonth('2026-02', ADMIN)).budget, ETB(25));
});

// ---------- 14, 15: redemption ----------
test('14. points cannot be redeemed twice', async () => {
  const e = await make(); await seedPoints(e, 'a', 10); await e.upsertProduct({ id: 'p1', name: 'Pen', pricePoints: 10, stock: 5 }, ADMIN);
  const r1 = await e.redeem({ member: 'a', productId: 'p1', idemKey: 'k1' }); assert.equal(r1.status, 'CONFIRMED');
  assert.equal((await e.redeem({ member: 'a', productId: 'p1', idemKey: 'k1' })).duplicate, true);   // same request replayed
  assert.equal(await e.pointsBalance('a'), 0);
  await rejectsWith(async () => await e.redeem({ member: 'a', productId: 'p1', idemKey: 'k2' }), 'INSUFFICIENT_POINTS');
  assert.equal((await e.get('SELECT stock s FROM products WHERE id=?', 'p1')).s, 4);
  assert.equal((await e.reconcile(ADMIN)).ok, true); assert.equal((await e.balances(ADMIN)).REDEEMED_AF, ETB(10));
});
test('15. inventory cannot be oversold', async () => {
  const e = await make(); await seedPoints(e, 'a', 10); await seedPoints(e, 'b', 10); await e.upsertProduct({ id: 'p', name: 'Last one', pricePoints: 10, stock: 1 }, ADMIN);
  await e.redeem({ member: 'a', productId: 'p', idemKey: 'a1' });
  await rejectsWith(async () => await e.redeem({ member: 'b', productId: 'p', idemKey: 'b1' }), 'OUT_OF_STOCK');
  assert.equal(await e.pointsBalance('b'), 10);                              // failed redemption took nothing
  const c = await e.cancelRedemption(1, 'test cancellation', ADMIN); assert.equal(c.cancelled, true);     // cancel returns points + stock
  assert.equal(await e.pointsBalance('a'), 10); assert.equal((await e.get("SELECT stock s FROM products WHERE id='p'")).s, 1);
  assert.equal((await e.reconcile(ADMIN)).ok, true);
});

// ---------- 16: reversals ----------
test('16. refunds produce traceable reversing entries and claw back funded points', async () => {
  const e = await make(); await pay(e, 'MONTHLY', 'f', 400);                        // reserve holds 20 ETB
  const r = await pay(e, 'HELP_DONATION', 'a', 1000, { caseId: 'c1' }); assert.equal(await e.pointsBalance('a'), 0);   // donations never become member points
  const before = (await e.get('SELECT COUNT(*) c FROM ledger')).c;
  const out = await e.reversePayment(r.paymentId, 'customer refund', ADMIN);
  assert.equal(out.reversed, true); assert.equal(out.pointsShortfall, 0); assert.equal(await e.pointsBalance('a'), 0);
  await assert.ok((await e.get('SELECT COUNT(*) c FROM ledger')).c > before);                      // new rows, nothing edited
  await assert.ok((await e.get("SELECT COUNT(*) c FROM ledger WHERE type='REVERSAL' AND payment_id=?", r.paymentId)).c >= 2);
  const b = await e.balances(ADMIN); assert.equal(b.HELP_REQUEST_FUNDS, 0); assert.equal(b.REWARD_RESERVE, ETB(20)); assert.equal((await e.reconcile(ADMIN)).ok, true);
  await rejectsWith(async () => await e.reversePayment(r.paymentId, 'again', ADMIN), 'ALREADY_REVERSED');
  await assert.ok((await e.auditPage(ADMIN)).some(a => a.action === 'PAYMENT_REVERSED'));
  // a refund that would overdraw Standard (money already moved elsewhere) is refused and fully rolled back ...
  const r2 = await pay(e, 'REGISTRATION', 'b', 100); const sb = await e.balance('STANDARD');
  await e.post('drain:1', 'TEST', [{ account: 'STANDARD', amount: -sb }, { account: 'HELP_REQUEST_FUNDS', amount: sb }]);
  const snap = (await e.get('SELECT COUNT(*) c FROM ledger')).c;
  await rejectsWith(async () => await e.reversePayment(r2.paymentId, 'refund after spend', ADMIN), 'REVERSAL_EXCEEDS_BALANCE');
  assert.equal((await e.get('SELECT COUNT(*) c FROM ledger')).c, snap); assert.equal((await e.get('SELECT status FROM payments WHERE id=?', r2.paymentId)).status, 'VERIFIED');
  // ... but once Standard has funds again the refund goes through
  await pay(e, 'SPONSOR', null, 100); assert.equal((await e.reversePayment(r2.paymentId, 'refund after spend', ADMIN)).reversed, true);
  // points already spent cannot be clawed back: the refund still goes through and the unrecoverable points are recorded as a shortfall (not hidden)
  const r3 = await pay(e, 'HELP_DONATION', 'c', 1000, { caseId: 'c2' }); await seedPoints(e, 'c', 10); await e.upsertProduct({ id: 'g', name: 'Gift', pricePoints: 10, stock: 1 }, ADMIN); await e.redeem({ member: 'c', productId: 'g', idemKey: 'g1' });
  assert.equal((await e.reversePayment(r3.paymentId, 'refund after spend', ADMIN)).pointsShortfall, 0);   // the spent points came from a Level Reward credit, not from the donation, so the refund claws nothing back
  assert.equal((await e.reconcile(ADMIN)).ok, true);
});

test('ledger, points and audit are append-only at the database level', async () => {
  const e = await make(); await pay(e, 'MONTHLY', 'a', 100); await seedPoints(e, 'b', 10); await e.audit(SUPER, 'TEST_ROW', 'b', {});   // the tables must hold a row, or a row-level trigger has nothing to refuse
  for (const sql of ['UPDATE ledger SET amount_minor=1', 'DELETE FROM ledger', 'UPDATE points SET amount=1', 'DELETE FROM audit']) await assert.rejects(async () => e.run(sql), /append-only/);
});

// ---------- 17: authorization ----------
test('17. unauthorized users cannot change balances, policies, or grant themselves points', async () => {
  const e = await make(); await pay(e, 'MONTHLY', 'a', 100);
  for (const bad of [MEMBER, { role: 'SPONSOR', id: 's' }, ADMIN, undefined]) {
    await rejectsWith(async () => await e.setConfig('donation_block_minor', 5000, bad), 'FORBIDDEN');
    await rejectsWith(async () => await e.adminGrant({ member: 'm1', points: 100, reason: 'x', key: 'k' }, bad), 'FORBIDDEN');
    await rejectsWith(async () => await e.approvePolicy('me', bad), 'FORBIDDEN');
  }
  for (const bad of [MEMBER, undefined]) { await rejectsWith(async () => await e.balances(bad), 'FORBIDDEN'); await rejectsWith(async () => await e.ledgerPage(bad), 'FORBIDDEN'); await rejectsWith(async () => await e.reversePayment(1, 'x', bad), 'FORBIDDEN'); await rejectsWith(async () => await e.revealMonth('2026-01', bad), 'FORBIDDEN'); await rejectsWith(async () => await e.upsertProduct({ id: 'x', name: 'x', pricePoints: 1, stock: 1 }, bad), 'FORBIDDEN'); }
  await rejectsWith(async () => await e.setConfig('donation_block_minor', -5, SUPER), 'BAD_CONFIG');
  await rejectsWith(async () => await e.setConfig('monthly_af_bps', 9000, SUPER), 'UNKNOWN_CONFIG');                 // the split is a versioned rule now, not a config key
  assert.equal(await e.pointsBalance('m1'), 0);
  // even a SUPER_ADMIN cannot create points: arbitrary grants are removed (every credit needs an approved source and verified funding)
  await rejectsWith(async () => await e.adminGrant({ member: 'm1', points: 1000, reason: 'goodwill', key: 'g1' }, SUPER), 'RESERVE_REWARD_REMOVED'); assert.equal(await e.pointsBalance('m1'), 0);
});
test('tokens and webhook signatures', () => {
  const tok = signToken({ role: 'MEMBER', sub: 'm1' }, 's3cret'); assert.deepEqual(verifyToken(tok, 's3cret'), { role: 'MEMBER', id: 'm1' });
  assert.equal(verifyToken(tok, 'wrong'), null); assert.equal(verifyToken(tok.replace('.', 'x.'), 's3cret'), null);
  assert.equal(verifyToken(signToken({ role: 'MEMBER', sub: 'm1', ttlSec: -5 }, 's3cret'), 's3cret'), null);
  const crypto = require('node:crypto'), body = '{"a":1}', env = { GIVANA_WEBHOOK_SECRET_SANDBOX: 'wh' };
  const sig = crypto.createHmac('sha256', 'wh').update(body).digest('hex');
  assert.equal(verifyWebhook('sandbox', body, sig, env), true); assert.equal(verifyWebhook('sandbox', body + ' ', sig, env), false); assert.equal(verifyWebhook('chapa', body, sig, env), false);
});
test('production refuses to allocate until the accounting policy is approved', async () => {
  const e = await make(JAN, { env: 'production' });
  const real = { provider: 'CHAPA', sandbox: false };   // a real provider's event: sandbox payments are refused outright in production
  await rejectsWith(async () => await pay(e, 'MONTHLY', 'a', 100, real), 'POLICY_NOT_APPROVED');
  await rejectsWith(async () => await pay(e, 'MONTHLY', 'a', 100), 'SANDBOX_NOT_ALLOWED');
  await e.approvePolicy('Finance Director', SUPER); assert.equal((await pay(e, 'MONTHLY', 'a', 100, real)).allocated, true);
});

// ---------- help-request donations ----------
test('help-request donations: held for the case, verified only, and never turned into member points', async () => {
  const e = await make(); await pay(e, 'MONTHLY', 'seed1', 1000); await pay(e, 'MONTHLY', 'seed2', 1000);                    // the Referral Reserve holds 100 ETB
  const cases = [100, 200, 250, 300, 99];
  await mapA(cases, async (etb, i) => { const m = 'd' + i; await pay(e, 'HELP_DONATION', m, etb, { caseId: 'c1' }); assert.equal(await e.pointsBalance(m), 0, etb + ' ETB'); });
  await e.ingestPaymentEvent({ provider: 'P', providerRef: 'fd', status: 'FAILED', kind: 'HELP_DONATION', member: 'dz', amountMinor: ETB(500), currency: 'ETB' });
  assert.equal(await e.pointsBalance('dz'), 0);
  assert.equal((await e.balances(ADMIN)).HELP_REQUEST_FUNDS, ETB(100 + 200 + 250 + 300 + 99));           // donated money is held for the case, not Standard income
  assert.equal((await e.balances(ADMIN)).REWARD_RESERVE, ETB(100)); assert.equal((await e.pendingRewards(ADMIN)).length, 0);   // the Referral Reserve is not touched by donations
  assert.equal((await e.reconcile(ADMIN)).ok, true);
});
test('sponsor income and support go to Standard and are not member contributions', async () => {
  const e = await make(); await pay(e, 'SPONSOR', null, 5000); await pay(e, 'SUPPORT', null, 700);
  const b = await e.balances(ADMIN); assert.equal(b.STANDARD, ETB(5700)); assert.equal(b.REWARD_AF_POOL, 0); assert.equal((await e.queueFor('2026-01')).length, 0);
});

// ---------- spec section 13 example ----------
test('13. example: 1,000 members x (100 ETB registration + 100 ETB monthly)', async () => {
  const e = await make();
  for (let i = 1; i <= 1000; i++) await pay(e, 'REGISTRATION', 'u' + i, 100);
  for (let i = 1; i <= 1000; i++) await pay(e, 'MONTHLY', 'u' + i, 100);
  const a = (await e.all("SELECT account, SUM(amount_minor) s FROM ledger WHERE type='ALLOCATION' AND account<>'EXTERNAL' GROUP BY account")).reduce((o, r) => (o[r.account] = r.s, o), {});
  assert.equal(a.STANDARD, ETB(170000));                    // 100,000 registration (100%) + 70,000 monthly (70%)
  assert.equal(a.REWARD_AF_POOL, ETB(25000)); assert.equal(a.REWARD_RESERVE, ETB(5000));
  assert.equal(a.REWARD_AF_POOL + a.REWARD_RESERVE, ETB(30000)); assert.equal(a.STANDARD + a.REWARD_AF_POOL + a.REWARD_RESERVE, ETB(200000));
  assert.equal((await e.pendingRewards(ADMIN)).length, 0); assert.equal((await e.balances(ADMIN)).OBLIG_RESERVE, 0);   // registration creates no reward liability
  assert.equal((await e.reconcile(ADMIN)).ok, true);
});

// ---------- automatic reveal on the 1st (owner confirmed 23 Nov) ----------
test('R1-1. automatic reveal: nothing before the 1st, once on the 1st, never twice, oldest month first, off switch respected', async () => {
  const e = await make(); await pay(e, 'MONTHLY', 'a', 100); await pay(e, 'MONTHLY', 'b', 100);
  let r = await e.autoReveal(); assert.deepEqual(r, { enabled: true, revealed: [], skipped: [] });                 // still January: nothing happens
  assert.equal((await e.memberResult('a', '2026-01')).status, 'PENDING_REVEAL');
  e.set(Date.UTC(2026, 1, 1, 0, 0, 0)); r = await e.autoReveal(); assert.deepEqual(r.revealed, ['2026-01']);        // exactly on the 1st (UTC)
  const a1 = await e.memberResult('a', '2026-01'); assert.equal(a1.status, 'REVEALED'); assert.equal(a1.rank, 1);
  const cnt = async () => [(await e.get("SELECT COUNT(*) c FROM ledger WHERE event LIKE 'reveal:%'")).c, (await e.get('SELECT COUNT(*) c FROM points')).c, (await e.get("SELECT COUNT(*) c FROM audit WHERE action='MONTH_REVEALED'")).c], before = await cnt();
  r = await e.autoReveal(); assert.deepEqual(r, { enabled: true, revealed: [], skipped: [] });                         // second run: nothing new
  assert.deepEqual(await cnt(), before);
  await rejectsWith(async () => await e.revealMonth('2026-01', ADMIN), 'ALREADY_REVEALED');                          // a manual reveal after the automatic one is refused
  assert.equal((await e.get("SELECT actor FROM audit WHERE action='MONTH_REVEALED'")).actor, 'SYSTEM:auto-reveal');
  e.set(Date.UTC(2026, 1, 10)); await pay(e, 'MONTHLY', 'c', 100); await e.setConfig('auto_reveal_enabled', false, SUPER); e.set(Date.UTC(2026, 2, 1));
  r = await e.autoReveal(); assert.deepEqual(r, { enabled: false, revealed: [], skipped: [] });
  await rejectsWith(async () => await e.setConfig('auto_reveal_enabled', 'yes', SUPER), 'BAD_CONFIG');
});

// ---------- R1: admin order list, fulfilment and cancellation over the existing engine functions ----------
test('R1-3a. admin orders: list, set fulfilment, cancel with a reason; members and bad input are refused', async () => {
  const e = await make(); await seedPoints(e, 'a', 50);
  await e.upsertProduct({ id: 'p1', name: 'Mug', pricePoints: 10, stock: 3 }, ADMIN);
  const r = await e.redeem({ member: 'a', productId: 'p1', idemKey: 'k-ord-1' }); assert.equal(r.status, 'CONFIRMED');
  assert.equal((await e.listProducts(ADMIN))[0].name, 'Mug'); await rejectsWith(async () => await e.listProducts(MEMBER), 'FORBIDDEN');
  const list = await e.listOrders(ADMIN); assert.equal(list.length, 1); assert.equal(list[0].product_name, 'Mug'); assert.equal(list[0].fulfillment, 'PENDING');
  await rejectsWith(async () => await e.listOrders(MEMBER), 'FORBIDDEN'); await rejectsWith(async () => await e.listOrders(ADMIN, 'NOPE'), 'BAD_STATUS');
  await rejectsWith(async () => await e.setFulfillment(list[0].id, 'LOST', ADMIN), 'BAD_STATUS'); await rejectsWith(async () => await e.setFulfillment(999, 'SHIPPED', ADMIN), 'NOT_FOUND');
  await rejectsWith(async () => await e.setFulfillment('1; DROP', 'SHIPPED', ADMIN), 'BAD_REQUEST'); await rejectsWith(async () => await e.setFulfillment(list[0].id, 'SHIPPED', MEMBER), 'FORBIDDEN');
  await e.setFulfillment(list[0].id, 'SHIPPED', ADMIN); assert.equal((await e.listOrders(ADMIN))[0].fulfillment, 'SHIPPED');
  await rejectsWith(async () => await e.cancelRedemption(list[0].id, '', ADMIN), 'REASON_REQUIRED'); await rejectsWith(async () => await e.cancelRedemption(list[0].id, 'customer asked', MEMBER), 'FORBIDDEN');
  const before = await e.pointsBalance('a'); assert.deepEqual(await e.cancelRedemption(list[0].id, 'customer asked to cancel', ADMIN), { cancelled: true });
  assert.equal(await e.pointsBalance('a'), before + 10); assert.equal((await e.listOrders(ADMIN, 'CANCELLED')).length, 1);
  await rejectsWith(async () => await e.cancelRedemption(list[0].id, 'customer asked to cancel', ADMIN), 'ALREADY_CANCELLED');
});

// ---------- queue order is "first pay, first list" and does not depend on database-specific GROUP BY behaviour ----------
test('R2-1. queue: ordered by each member\'s FIRST verified monthly payment (server time, then id); later payments by the same member never move them', async () => {
  const e = await make(); await pay(e, 'MONTHLY', 'late', 100); await pay(e, 'MONTHLY', 'early2', 100); await pay(e, 'MONTHLY', 'late', 100, { providerRef: 'again-1' }); await pay(e, 'MONTHLY', 'third', 100);
  const q = await e.queueFor('2026-01'); assert.deepEqual(q.map(r => r.member), ['late', 'early2', 'third']); assert.deepEqual(q.map(r => r.pos), [1, 2, 3]);
  const firstOfLate = (await e.get("SELECT MIN(id) m FROM payments WHERE member='late'")).m; assert.equal(q[0].pid, firstOfLate);
});
