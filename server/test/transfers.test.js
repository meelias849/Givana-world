'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet'), { attachPurchases } = require('../src/purchases'), { attachTransfers } = require('../src/transfers'), { attachGiving } = require('../src/giving');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' };
const PW = 'correct horse 7', code = c => e => e.code === c;
async function make({ enable = true } = {}) {
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t });
  const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e); attachGiving(e, { hashKey: 'k' });
  const pu = await attachPurchases(e, w), tr = await attachTransfers(e, w, a); await pu.configure({ enabled: true }, SUP); if (enable) await tr.configure({ enabled: true }, SUP);
  const signup = async email => { const x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); const m = (await e.get('SELECT member FROM users WHERE email=?', email)).member; return { id: m, actor: { role: 'MEMBER', id: m }, no: await a.memberNoOf(m) }; };
  let n = 0;
  const buy = async (m, amount) => { const i = await pu.createIntent({ member: m.id, amount, idemKey: 'buy-' + ++n + '-000' }); await pu.ingest({ provider: 'SANDBOX', providerRef: 'pr' + n, status: 'SUCCEEDED', currency: 'ETB', amountMinor: i.grossMinor, intentRef: i.ref }); };
  const send = (from, to, points, o = {}) => tr.transfer({ actor: from.actor, toMemberNo: to.no, points, password: PW, idemKey: 'xfer-' + ++n + '-000', ...o });
  return { e, a, w, pu, tr, signup, buy, send };
}
const books = async e => { const rc = await e.reconcile(ADM); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(c => !c.ok))); return rc; };

test('T1. 50 purchased points: fee 5% rounded UP is 3, taken from the recipient (47 received), fee held in Network Point Monthly Income, books balance', async () => {
  const { e, w, tr, signup, buy, send } = await make(); const a = await signup('a@example.com'), b = await signup('b@example.com'); await buy(a, '100');   // 90 points
  const r = await send(a, b, 50); assert.equal(r.feePoints, 3); assert.equal(r.receivedPoints, 47); assert.equal(r.recipientMemberNo, b.no);
  assert.equal(await w.balance(a.id, 'PURCHASED'), 40); assert.equal(await w.balance(b.id, 'PURCHASED'), 47); assert.equal(await w.holdingTotal('PURCHASED', tr.HOLDER), 3);
  assert.equal(await e.balance('OBLIG_PURCHASED'), 9000);                              // no money moves: the liability still backs 40 + 47 + 3 points
  const rc = await books(e); for (const n of [/Transfer fees held/, /Every transfer balances/, /never post to the money ledger/]) assert.ok(rc.checks.some(c => n.test(c.name) && c.ok), String(n));
  assert.equal((await tr.adminReport(ADM)).networkPointMonthlyIncome, 3); assert.equal((await tr.adminReport(ADM)).payoutsEnabled, false);
});
test('T2. the fee always rounds up and the minimum is 20 points', async () => {
  const { tr, signup, buy, send } = await make(); const a = await signup('a@example.com'), b = await signup('b@example.com'); await buy(a, '200');   // 180 points
  assert.equal((await tr.quote(20)).feePoints, 1); assert.equal((await tr.quote(21)).feePoints, 2); assert.equal((await tr.quote(100)).feePoints, 5); assert.equal((await tr.quote(101)).feePoints, 6);
  await assert.rejects(send(a, b, 19), code('BELOW_MINIMUM')); await send(a, b, 20);
  await assert.rejects(send(a, b, 20.5), code('BAD_AMOUNT')); await assert.rejects(send(a, b, -20), code('BAD_AMOUNT')); await assert.rejects(send(a, b, '50'), code('BAD_AMOUNT'));
});
test('T3. the sender must re-confirm the password; a wrong one moves nothing and counts toward lockout', async () => {
  const { e, w, signup, buy, send } = await make(); const a = await signup('a@example.com'), b = await signup('b@example.com'); await buy(a, '100');
  await assert.rejects(send(a, b, 30, { password: 'wrong password 1' }), code('PASSWORD_INVALID')); await assert.rejects(send(a, b, 30, { password: undefined }), code('PASSWORD_INVALID'));
  assert.equal(await w.balance(a.id, 'PURCHASED'), 90); assert.equal((await e.get('SELECT COUNT(*) c FROM member_point_transfers')).c, 0);
  for (let i = 0; i < 6; i++) await send(a, b, 30, { password: 'wrong password ' + i }).catch(() => {});
  await assert.rejects(send(a, b, 30), code('TOO_MANY_ATTEMPTS'));                         // even the right password is refused while locked
});
test('T4. cannot overspend, cannot send to yourself, unknown, malformed or inactive IDs; only transferable (purchased) points move', async () => {
  const { e, w, signup, buy, send, tr } = await make(); const a = await signup('a@example.com'), b = await signup('b@example.com'); await buy(a, '100');
  await assert.rejects(send(a, b, 91), code('INSUFFICIENT_POINTS')); await assert.rejects(send(a, a, 30), code('SELF_TRANSFER'));
  await assert.rejects(send(a, { no: '00000000' }, 30), code('NOT_FOUND')); await assert.rejects(send(a, { no: '1234' }, 30), code('BAD_MEMBER_NO')); await assert.rejects(send(a, { no: '12345678; DROP' }, 30), code('BAD_MEMBER_NO'));
  await e.run("UPDATE members SET status='SUSPENDED' WHERE member=?", b.id); await assert.rejects(send(a, b, 30), code('NOT_FOUND'));
  await e.run("UPDATE members SET status='ACTIVE' WHERE member=?", b.id);
  await w.registerCategory({ code: 'BONUS', label: 'Bonus', transferable: 0 }); await w.credit({ member: a.id, category: 'BONUS', amount: 500, type: 'T', idemKey: 'bonus-1' });   // non-transferable points are never drawn on
  await assert.rejects(send(a, b, 91), code('INSUFFICIENT_POINTS')); assert.equal(await w.balance(a.id, 'PURCHASED'), 90); assert.equal(await w.balance(a.id, 'BONUS'), 500);
  await assert.rejects(tr.transfer({ actor: { role: 'ADMIN', id: 'adm1' }, toMemberNo: b.no, points: 30, password: PW, idemKey: 'adm-xfer-0001' }), code('FORBIDDEN'));
  await books(e);
});
test('T5. a repeated request (same key) is one transfer; the same key for a different transfer is refused', async () => {
  const { e, w, signup, buy, send } = await make(); const a = await signup('a@example.com'), b = await signup('b@example.com'), c = await signup('c@example.com'); await buy(a, '100');
  const x = await send(a, b, 30, { idemKey: 'same-key-0001' }), y = await send(a, b, 30, { idemKey: 'same-key-0001' });
  assert.equal(x.ref, y.ref); assert.equal(y.duplicate, true); assert.equal(await w.balance(a.id, 'PURCHASED'), 60); assert.equal((await e.get('SELECT COUNT(*) c FROM member_point_transfers')).c, 1);
  await assert.rejects(send(a, c, 30, { idemKey: 'same-key-0001' }), code('IDEM_CONFLICT')); await assert.rejects(send(a, b, 40, { idemKey: 'same-key-0001' }), code('IDEM_CONFLICT'));
});
test('T6. concurrent transfers can never overspend', async () => {
  const { e, w, signup, buy, send } = await make(); const a = await signup('a@example.com'), b = await signup('b@example.com'); await buy(a, '100');   // 90 points
  const rs = await Promise.allSettled([send(a, b, 50), send(a, b, 50), send(a, b, 50)]);
  assert.equal(rs.filter(r => r.status === 'fulfilled').length, 1); assert.ok(await w.balance(a.id, 'PURCHASED') >= 0); assert.equal(await w.balance(a.id, 'PURCHASED'), 40); await books(e);
});
test('T7. off until a Super Admin enables it; the fee comes from a versioned Super Admin rule; each side sees only its own view', async () => {
  const { e, tr, signup, buy, send } = await make({ enable: false }); const a = await signup('a@example.com'), b = await signup('b@example.com'); await buy(a, '100');
  await assert.rejects(send(a, b, 30), code('FEATURE_DISABLED')); await assert.rejects(tr.configure({ enabled: true }, ADM), code('FORBIDDEN')); await tr.configure({ enabled: true }, SUP);
  const F = e.foundation, r = await F.proposeRule({ type: 'TRANSFER_FEE', params: { fee_bps: 1000, min_points: 10 }, reason: 'test rate' }, SUP); await F.approveRule(r.id, SUP);
  assert.equal((await tr.settings(ADM)).feeBps, 1000); const x = await send(a, b, 30); assert.equal(x.feePoints, 3); assert.equal(x.receivedPoints, 27);
  const sent = (await tr.myTransfers(a.actor))[0], got = (await tr.myTransfers(b.actor))[0];
  assert.equal(sent.direction, 'SENT'); assert.equal(sent.recipientMemberNo, b.no); assert.equal(got.direction, 'RECEIVED'); assert.equal(got.points, 27); assert.equal(got.senderMemberNo, a.no); assert.equal(got.feePoints, undefined);
  assert.equal(JSON.stringify([sent, got]).includes('@'), false);
  await assert.rejects(F.proposeRule({ type: 'TRANSFER_FEE', params: { fee_bps: 10000, min_points: 20 }, reason: 'rate too high' }, SUP), code('BAD_RULE')); await books(e);
});
test('T8. the transfer record and wallet rows are append-only; reconciliation catches tampering', async () => {
  const { e, signup, buy, send } = await make(); const a = await signup('a@example.com'), b = await signup('b@example.com'); await buy(a, '100'); await send(a, b, 50);
  await assert.rejects(e.run('UPDATE member_point_transfers SET points=1'), /append-only/); await assert.rejects(e.run('DELETE FROM member_point_transfers'), /append-only/);
  await assert.rejects(e.run('DELETE FROM platform_point_holdings'), /append-only/);
  await e.run(require('../testlib/dialect').dropTriggerSql(e, 'holdings_no_update', 'platform_point_holdings')); await e.run('UPDATE platform_point_holdings SET amount = amount + 1');
  assert.equal((await e.reconcile(ADM)).ok, false);
});

test('T9. a gift moves points with no fee and its own record type; the same safeguards apply (minimum, password, idempotency, atomic, books balance)', async () => {
  const { e, w, tr, signup, buy, send } = await make(); const a = await signup('ga@x.com'), b = await signup('gb@x.com'); await buy(a, '100');   // 90 purchased points
  const q = await tr.quote(50, 'GIFT'); assert.deepEqual([q.kind, q.points, q.feePoints, q.receivedPoints, q.feeBps], ['GIFT', 50, 0, 50, 0]);
  const g = await send(a, b, 50, { kind: 'GIFT' }); assert.equal(g.kind, 'GIFT'); assert.match(g.ref, /^GF-/); assert.deepEqual([g.points, g.feePoints, g.receivedPoints], [50, 0, 50]);
  assert.equal(await w.balance(a.id, 'PURCHASED'), 40); assert.equal(await w.balance(b.id, 'PURCHASED'), 50);   // the recipient gets every point
  const row = await e.get('SELECT * FROM member_point_transfers WHERE ref=?', g.ref); assert.equal(row.rule_id, null); assert.equal(row.fee_points, 0);
  assert.deepEqual((await e.all("SELECT type FROM wallet_ledger WHERE ref=? ORDER BY id", g.ref)).map(r => r.type), ['GIFT_OUT', 'GIFT_IN']);
  assert.equal((await e.get("SELECT COUNT(*) c FROM platform_point_holdings")).c, 0);                      // no fee was held
  const mine = await tr.myTransfers(b.actor); assert.deepEqual([mine[0].direction, mine[0].kind, mine[0].points], ['RECEIVED', 'GIFT', 50]);
  await assert.rejects(send(a, b, 10, { kind: 'GIFT' }), code('BELOW_MINIMUM'));                         // the approved minimum still applies
  await assert.rejects(send(a, b, 20, { kind: 'GIFT', password: 'wrong password 1' }), code('PASSWORD_INVALID'));
  await assert.rejects(send(a, b, 20, { kind: 'PRESENT' }), code('BAD_REQUEST'));
  const again = await tr.transfer({ actor: a.actor, toMemberNo: b.no, points: 30, password: PW, idemKey: 'gift-key-0001', kind: 'GIFT' });
  const dup = await tr.transfer({ actor: a.actor, toMemberNo: b.no, points: 30, password: PW, idemKey: 'gift-key-0001', kind: 'GIFT' }); assert.equal(dup.duplicate, true); assert.equal(dup.ref, again.ref);
  await assert.rejects(tr.transfer({ actor: a.actor, toMemberNo: b.no, points: 30, password: PW, idemKey: 'gift-key-0001', kind: 'TRANSFER' }), code('IDEM_CONFLICT'));   // same key, different kind
  assert.equal(await w.balance(a.id, 'PURCHASED'), 10); assert.equal((await e.reconcile({ role: 'ADMIN', id: 'x' })).ok, true);
});
test('T10. any category flagged transferable can be sent or gifted; others cannot; the fee is held in the category that was sent', async () => {
  const { e, w, tr, signup, send } = await make(); const a = await signup('ta@x.com'), b = await signup('tb@x.com');
  await w.registerCategory({ code: 'REFERRAL_BONUS', label: 'Referral bonus points', transferable: 1 }); await w.registerCategory({ code: 'TASK', label: 'Task points', transferable: 0 });
  await w.credit({ member: a.id, category: 'REFERRAL_BONUS', amount: 100, type: 'REFERRAL_BONUS', ref: 'R1', idemKey: 'rb-1' }); await w.credit({ member: a.id, category: 'TASK', amount: 100, type: 'T', idemKey: 'task-1' });
  const t = await send(a, b, 40, { category: 'REFERRAL_BONUS' }); assert.deepEqual([t.points, t.feePoints, t.receivedPoints, t.category], [40, 2, 38, 'REFERRAL_BONUS']);
  assert.equal(await w.balance(a.id, 'REFERRAL_BONUS'), 60); assert.equal(await w.balance(b.id, 'REFERRAL_BONUS'), 38); assert.equal(await w.holdingTotal('REFERRAL_BONUS', tr.HOLDER), 2);
  const g = await send(a, b, 30, { category: 'REFERRAL_BONUS', kind: 'GIFT' }); assert.equal(g.category, 'REFERRAL_BONUS'); assert.equal(await w.balance(b.id, 'REFERRAL_BONUS'), 68);
  await assert.rejects(send(a, b, 20, { category: 'TASK' }), code('NOT_TRANSFERABLE'));                    // not flagged transferable
  await assert.rejects(send(a, b, 20, { category: 'NO_SUCH_TYPE' }), code('NOT_TRANSFERABLE'));
  await assert.rejects(send(a, b, 20, { category: 'purchased; drop' }), code('BAD_REQUEST'));
  await assert.rejects(send(a, b, 90, { category: 'REFERRAL_BONUS' }), e2 => e2.code === 'INSUFFICIENT_POINTS' || /enough|insufficient/i.test(e2.message));   // only the sent category counts
  assert.equal((await e.reconcile({ role: 'ADMIN', id: 'x' })).ok, true);
});
