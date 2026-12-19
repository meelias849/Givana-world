'use strict';
// Unified wallet (slice 4): one total, every action takes from it, the books stay balanced, nothing is bulk-moved without confirmation.
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet'), { attachPurchases } = require('../src/purchases'), { attachTransfers } = require('../src/transfers'), { attachGiving } = require('../src/giving');
const { attachPointsFlow } = require('../src/pointsflow'), { attachUnifiedWallet } = require('../src/unified');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' }, PW = 'correct horse 7', code = c => e => e.code === c;
async function make({ on = true } = {}) {
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t });
  const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e); attachGiving(e, { hashKey: 'k' });
  const pu = await attachPurchases(e, w), tr = await attachTransfers(e, w, a), uw = await attachUnifiedWallet(e, w), pf = await attachPointsFlow(e, w, a, tr);
  await pu.configure({ enabled: true }, SUP); if (on) await pf.configure({ enabled: true }, SUP);
  let n = 0;
  const signup = async email => { const x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); const m = (await e.get('SELECT member FROM users WHERE email=?', email)).member; return { id: m, actor: { role: 'MEMBER', id: m }, no: (await e.get('SELECT member_no FROM member_numbers WHERE member=?', m)).member_no }; };
  const buy = async (m, amount) => { const i = await pu.createIntent({ member: m.id, amount, idemKey: 'buy-' + ++n + '-000' }); await pu.ingest({ provider: 'SANDBOX', providerRef: 'pr' + n, status: 'SUCCEEDED', currency: 'ETB', amountMinor: i.grossMinor, intentRef: i.ref }); };
  // A real verified monthly payment funds the pools; then points are issued the way the reveal and the referral code do it.
  const fund = async (m, etb) => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'fund' + ++n, status: 'SUCCEEDED', kind: 'MONTHLY', member: m.id, amountMinor: etb * 100, currency: 'ETB', sandbox: true });
  const referral = async (m, pts) => { await w.registerCategory({ code: 'REFERRAL_BONUS', label: 'Referral bonus points', transferable: 1 }); await fund(m, pts * 20); await e.post('rb' + ++n, 'REFERRAL_BONUS', [{ account: 'REWARD_RESERVE', amount: -pts * 100 }, { account: 'OBLIG_REFERRAL', amount: pts * 100 }], { member: m.id, txnType: 'REFERRAL_BONUS' }); await w.credit({ member: m.id, category: 'REFERRAL_BONUS', amount: pts, type: 'REFERRAL_BONUS', ref: 'rb' + n, idemKey: 'rb' + n }); };
  const level = async (m, pts) => { await fund(m, pts * 4); await e.run("INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)", 1, m.id, 'AF', pts, 'AF_REWARD', 'period:t' + ++n, '2026-01', 'af-t' + n); await e.post('afd' + n, 'AF_DISTRIBUTION', [{ account: 'REWARD_AF_POOL', amount: -pts * 100 }, { account: 'OBLIG_AF', amount: pts * 100 }], { member: m.id }); };
  const send = (from, to, points, o = {}) => pf.send({ actor: from.actor, toMemberNo: to.no, points, password: PW, idemKey: 'wsend-' + ++n + '-000', ...o });
  return { e, a, w, pf, uw, tr, signup, buy, referral, level, send, fund, tick: ms => { t += ms; } };
}
const books = async e => { const rc = await e.reconcile(ADM); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(c => !c.ok))); return rc; };
const backed = async (e, c) => e.backedPoints(c);

test('PF1. one total across sources; a send takes from the total with no type choice; the fee (10%) goes once to Edir & Badge; the recipient gets one "received" line; books balance', async () => {
  const { e, w, pf, uw, signup, buy, referral, level, send } = await make(); const a = await signup('a1@x.com'), b = await signup('b1@x.com');
  await buy(a, '100'); await referral(a, 60); await level(a, 40);                                   // 90 purchased + 60 referral + 40 level reward
  const s0 = await pf.summary(a.actor); assert.equal(s0.total, 190); assert.equal(s0.usableNow, 190); assert.deepEqual(s0.bySource.map(x => x.source).sort(), ['LEVEL_REWARD', 'PURCHASED', 'REFERRAL_BONUS']);
  const q = await pf.plan({ actor: a.actor, kind: 'SEND', points: 100 }); assert.deepEqual([q.feePoints, q.receivedPoints, q.enough, q.total], [10, 90, true, 190]);
  const x = await send(a, b, 100); assert.deepEqual([x.kind, x.points, x.feePoints, x.receivedPoints, x.duplicate], ['SEND', 100, 10, 90, false]); assert.equal(x.parts, undefined);   // the member never sees a split
  assert.equal((await pf.summary(a.actor)).total, 90); assert.equal((await pf.summary(b.actor)).total, 90); assert.equal(await w.balance(b.id, 'RECEIVED'), 90);
  assert.equal(await e.balance('TRANSFER_FEE_EDIR'), 1000); assert.equal(await e.balance('OBLIG_UNIFIED'), 9000);
  const w2 = await uw.myWallet(b.actor); assert.deepEqual(w2.sources.find(s => s.source === 'RECEIVED').points, 90); assert.equal(w2.flow.enabled, true); assert.equal(w2.spendableNow, 90); assert.match(w2.note, /one wallet/); assert.match(w2.sources.find(s => s.source === 'TASK').earnedFrom, /Not open yet/); assert.ok(w2.sources.filter(x => x.source !== 'TASK').every(x => x.spendable && x.transferable));   // on: every source can be used, and the note no longer says the total is for information only
  // the rest of a's points include level reward points: they are moved into the wallet when used (nothing deleted)
  await send(a, b, 80);
  assert.equal((await pf.summary(a.actor)).total, 90 - 80); assert.equal(await e.pointsBalance(a.id, 'AF') + await w.balance(a.id, 'LEVEL_REWARD'), (await pf.holdings(a.id)).filter(h => h.category === 'LEVEL_REWARD').reduce((s, h) => s + h.points, 0));
  assert.equal(await e.balance('OBLIG_UNIFIED') / 100, await backed(e, 'RECEIVED') + await backed(e, 'PURCHASED') + await backed(e, 'REFERRAL_BONUS') + await backed(e, 'LEVEL_REWARD'));
  const rc = await books(e); for (const n of [/Unified liability/, /backed in the unified account/, /Fees on sends and gifts/]) assert.ok(rc.checks.some(c => n.test(c.name) && c.ok), String(n));
});
test('PF2. off by default; idempotent; a reused key for a different action is refused; too few points, wrong password, self and unknown IDs are refused; gifts pay 5% rounded up', async () => {
  const off = await make({ on: false }); const o1 = await off.signup('o1@x.com'), o2 = await off.signup('o2@x.com'); await off.buy(o1, '100');
  await assert.rejects(off.send(o1, o2, 30), code('FEATURE_DISABLED')); assert.equal((await off.pf.summary(o1.actor)).enabled, false); assert.equal((await off.pf.plan({ actor: o1.actor, kind: 'SEND', points: 30 })).enabled, false);
  const { e, w, pf, signup, buy, send } = await make(); const a = await signup('a2@x.com'), b = await signup('b2@x.com'); await buy(a, '200');   // 180 points
  const g = await send(a, b, 130, { kind: 'GIFT', idemKey: 'gift-key-0001' }); assert.deepEqual([g.kind, g.feePoints, g.receivedPoints], ['GIFT', 7, 123]); assert.equal(await e.balance('GIFT_FEE_EDIR'), 700);
  const again = await pf.send({ actor: a.actor, toMemberNo: b.no, points: 130, password: PW, idemKey: 'gift-key-0001', kind: 'GIFT' }); assert.equal(again.duplicate, true); assert.equal(again.ref, g.ref); assert.equal((await pf.summary(a.actor)).total, 50);
  await assert.rejects(pf.send({ actor: a.actor, toMemberNo: b.no, points: 30, password: PW, idemKey: 'gift-key-0001', kind: 'GIFT' }), code('IDEM_CONFLICT'));
  await assert.rejects(send(a, b, 51), code('INSUFFICIENT_POINTS')); await assert.rejects(send(a, b, 19), code('BELOW_MINIMUM')); await assert.rejects(send(a, a, 30), code('SELF_TRANSFER'));
  await assert.rejects(send(a, b, 30, { password: 'wrong password 1' })); await assert.rejects(send(a, { no: '12345678' }, 30), code('NOT_FOUND')); await assert.rejects(send(a, b, 30, { kind: 'SHOP' }), code('BAD_REQUEST'));
  assert.equal((await pf.summary(a.actor)).total, 50); await books(e);
  const rs = await Promise.allSettled([send(a, b, 30), send(a, b, 30)]); assert.equal(rs.filter(r => r.status === 'fulfilled').length, 1); assert.ok(await w.balance(a.id, 'PURCHASED') >= 0); await books(e);
});
test('PF3. donating points: 1 point = 1 ETB into the beneficiary\'s restricted ledger (never paid here), the same checks as campaign support; shop orders become a supplier payable and a cancelled order returns the points', async () => {
  const { e, pf, signup, buy, send } = await make(); const a = await signup('a3@x.com'), o = await signup('o3@x.com'); await buy(a, '200');   // 180 points
  const now = Date.now(); await e.run("INSERT INTO member_banks(member,bank_hash,ts_ms) VALUES (?,?,?)", a.id, 'hash-a', now);
  const rec = (id, owner, bank, status = 'APPROVED') => e.run("INSERT INTO giving_recipients(id,kind,source,name,purpose,target_minor,owner_member,bank_hash,status,submitted_by,submitted_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)", id, 'CASE', 'GIVANA', 'Case ' + id, 'help', 10000, owner, bank, status, 'adm1', now);
  await rec('R1', o.id, 'hash-o'); await rec('R2', a.id, 'hash-x'); await rec('R3', o.id, 'hash-a'); await rec('R4', o.id, 'hash-4', 'PENDING_APPROVAL');
  const d = await pf.donate({ actor: a.actor, recipientId: 'R1', points: 60, idemKey: 'donate-0001' }); assert.deepEqual([d.kind, d.points, d.feePoints, d.target], ['DONATE', 60, 0, 'R1']);
  assert.equal((await pf.summary(a.actor)).total, 120); assert.equal(await e.balance('BEN:R1'), 6000); assert.equal((await pf.donate({ actor: a.actor, recipientId: 'R1', points: 60, idemKey: 'donate-0001' })).duplicate, true); assert.equal(await e.balance('BEN:R1'), 6000);
  await assert.rejects(pf.donate({ actor: a.actor, recipientId: 'R2', points: 10, idemKey: 'donate-0002' }), code('SELF_ALLOCATION')); await assert.rejects(pf.donate({ actor: a.actor, recipientId: 'R3', points: 10, idemKey: 'donate-0003' }), code('RELATED_PARTY'));
  await assert.rejects(pf.donate({ actor: a.actor, recipientId: 'R4', points: 10, idemKey: 'donate-0004' }), code('RECIPIENT_NOT_ELIGIBLE')); await assert.rejects(pf.donate({ actor: a.actor, recipientId: 'R1', points: 41, idemKey: 'donate-0005' }), code('TARGET_REACHED'));   // 100 ETB target, 60 already given
  await assert.rejects(pf.donate({ actor: a.actor, recipientId: 'R1', points: 500, idemKey: 'donate-0006' }), code('TARGET_REACHED')); await assert.rejects(pf.donate({ actor: o.actor, recipientId: 'R1', points: 5, idemKey: 'donate-0007' }), code('SELF_ALLOCATION'));
  await e.run("INSERT INTO products(id,name,price_points,stock,fulfiller) VALUES ('P1','Notebook',50,1,'Supplier A')");
  const s = await pf.redeem({ actor: a.actor, productId: 'P1', idemKey: 'shop-key-0001' }); assert.deepEqual([s.kind, s.points], ['SHOP', 50]); assert.equal((await pf.summary(a.actor)).total, 70); assert.equal(await e.balance('SUPPLIER_PAYABLE'), 5000);
  assert.equal((await pf.redeem({ actor: a.actor, productId: 'P1', idemKey: 'shop-key-0001' })).duplicate, true); assert.equal((await e.get("SELECT stock FROM products WHERE id='P1'")).stock, 0); await assert.rejects(pf.redeem({ actor: a.actor, productId: 'P1', idemKey: 'shop-key-0002' }), code('OUT_OF_STOCK'));
  await books(e); await e.cancelRedemption(s.redemptionId, 'customer asked to cancel', ADM);
  assert.equal((await pf.summary(a.actor)).total, 120); assert.equal(await e.balance('SUPPLIER_PAYABLE'), 0); assert.equal((await e.get("SELECT stock FROM products WHERE id='P1'")).stock, 1); await books(e);
});
test('PF4. existing balances are only REPORTED until the Super Admin types the confirmation; a bulk move is balanced, repeatable and leaves every member\'s total unchanged', async () => {
  const { e, w, pf, signup, buy, referral, level } = await make({ on: false }); const a = await signup('a4@x.com'), b = await signup('b4@x.com'); await buy(a, '100'); await referral(b, 30); await level(a, 20);
  const before = [await pf.usable(a.id), await pf.usable(b.id)], r = await pf.report(ADM); assert.equal(r.unifiedLiabilityMinor, 0); assert.deepEqual([r.wallet.find(x => x.category === 'PURCHASED').wouldMove, r.engine.find(x => x.category === 'LEVEL_REWARD').wouldMove], [90, 20]);
  assert.equal(await e.balance('OBLIG_UNIFIED'), 0); await assert.rejects(pf.report({ role: 'MEMBER', id: a.id }), e2 => e2.code === 'FORBIDDEN' || e2.code === 'UNAUTHORIZED');
  await assert.rejects(pf.bulkSweep({ actor: ADM, confirm: 'MOVE-ALL-BALANCES' })); await assert.rejects(pf.bulkSweep({ actor: SUP, confirm: 'yes' }), code('CONFIRM_REQUIRED')); assert.equal(await e.balance('OBLIG_UNIFIED'), 0);
  const m = await pf.bulkSweep({ actor: SUP, confirm: 'MOVE-ALL-BALANCES' }); assert.equal(m.moved, 140); assert.deepEqual([await pf.usable(a.id), await pf.usable(b.id)], before);
  assert.equal(await e.balance('OBLIG_UNIFIED'), 14000); assert.equal(await e.balance('OBLIG_PURCHASED'), 0); assert.equal(await e.balance('OBLIG_AF'), 0); assert.equal(await w.balance(a.id, 'LEVEL_REWARD'), 20); await books(e);
  assert.equal((await pf.bulkSweep({ actor: SUP, confirm: 'MOVE-ALL-BALANCES' })).moved, 0); assert.equal(await e.balance('OBLIG_UNIFIED'), 14000); await books(e);
  await pf.configure({ enabled: true }, SUP); await assert.rejects(pf.configure({ enabled: 'yes' }, SUP), code('BAD_CONFIG')); await assert.rejects(pf.configure({ enabled: false }, ADM));
});
