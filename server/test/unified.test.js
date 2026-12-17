'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { assemble } = require('../src/assemble'), { signToken } = require('../src/auth');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' }, PW = 'correct horse 7';
async function boot() {
  let t = Date.UTC(2026, 0, 10, 9); const a = await assemble({ env: 'sandbox', secret: 'sec', scryptN: 1024, clock: () => t }); await new Promise(r => a.server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + a.server.address().port;
  const signup = async name => { const email = name + '@example.com', x = await a.accounts.register({ email, password: PW }); await a.accounts.verifyEmail(x.devToken); const l = await a.accounts.login({ email, password: PW }); return { id: (await a.engine.get('SELECT member FROM users WHERE email=?', email)).member, token: l.token }; };
  const get = async (p, tok) => { const x = await fetch(base + p, { headers: { authorization: 'Bearer ' + tok } }); return { status: x.status, j: await x.json() }; };
  return { ...a, signup, get, adv: ms => { t += ms; }, now: () => t };
}
const code = c => e => e.code === c;

test('U1. one wallet shows a combined total and a breakdown by source; every source keeps its own ledger and balance', async () => {
  const t = await boot();
  try {
    const m = await t.signup('a'), e = t.engine; let n = 0;
    const af = (amount, type) => e.run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', t.now(), m.id, 'AF', amount, type, 'period:2026-01', '2026-01', 'u' + ++n);
    const rs = (amount, type) => e.run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', t.now(), m.id, 'RESERVE', amount, type, null, '2026-01', 'u' + ++n);
    const wc = (category, amount, type, ref) => t.wallet.credit({ member: m.id, category, amount, type, ref, idemKey: 'w' + ++n });
    await af(120, 'AF_REWARD'); t.adv(1000); await rs(30, 'HELP_DONATION_REWARD'); t.adv(1000); await wc('PURCHASED', 90, 'POINT_PURCHASE', 'PP-X'); t.adv(1000); await wc('REFERRAL_BONUS', 20, 'REFERRAL_BONUS', 'R1'); t.adv(1000);
    await wc('CAMPAIGN_BONUS', 5, 'CAMPAIGN_BONUS', 'C1'); t.adv(1000); await wc('NETWORK', 50, 'NETWORK_REWARD', 'MS-SECRET');
    const r = await t.get('/me/wallet', m.token); assert.equal(r.status, 200); const w = r.j;
    assert.equal(w.total, 120 + 30 + 90 + 20 + 5 + 50); const by = Object.fromEntries(w.sources.map(s => [s.source, s]));
    assert.deepEqual(Object.fromEntries(w.sources.map(s => [s.source, s.points])), { LEVEL_REWARD: 120, LEGACY_RESERVE: 30, CAMPAIGN_BONUS: 5, NETWORK: 50, PURCHASED: 90, REFERRAL_BONUS: 20, TASK: 0 });
    // the separate accounting is untouched: the engine still holds only Level reward and Reserve points, each wallet category its own balance
    assert.equal(await e.pointsBalance(m.id), 150); assert.equal(await e.pointsBalance(m.id, 'AF'), 120); assert.equal(await t.wallet.balance(m.id, 'NETWORK'), 50); assert.equal(await t.wallet.balance(m.id, 'PURCHASED'), 90);
    assert.equal(w.spendableNow, 150);                                                              // only sources whose own rules allow spending
    assert.deepEqual([by.PURCHASED.transferable, by.NETWORK.transferable, by.REFERRAL_BONUS.transferable, by.LEVEL_REWARD.transferable], [true, true, true, false]);
    assert.ok(w.sources.every(s => s.withdrawable === false)); assert.ok(by.NETWORK.pendingApproval.includes('transfer') && by.NETWORK.pendingApproval.includes('withdrawal'));
    assert.equal(by.TASK.rulesStatus, 'PENDING_APPROVAL'); assert.ok(by.TASK.pendingApproval.includes('earning')); assert.match(w.note, /own rules/);
    assert.ok(w.sources.every(s => s.label && s.earnedFrom));
    // every transaction names its original source; newest first; no references (they can name sales or people)
    assert.deepEqual(w.recent.map(x => [x.source, x.points]), [['NETWORK', 50], ['CAMPAIGN_BONUS', 5], ['REFERRAL_BONUS', 20], ['PURCHASED', 90], ['LEGACY_RESERVE', 30], ['LEVEL_REWARD', 120]]);
    assert.ok(w.recent.every(x => x.sourceLabel && x.typeLabel)); assert.equal(JSON.stringify(w).includes('MS-SECRET'), false); assert.equal(JSON.stringify(w).includes('PP-X'), false);
    assert.equal(w.recent[0].typeLabel, 'Network reward'); assert.equal(w.recent[5].typeLabel, 'Monthly Queue reward');
    const f = await t.get('/me/wallet?source=NETWORK', m.token); assert.deepEqual(f.j.recent.map(x => x.source), ['NETWORK']); assert.equal(f.j.total, 315);   // the filter narrows the history, never the balances
    assert.equal((await t.get('/me/wallet?limit=2', m.token)).j.recent.length, 2);
    assert.equal((await t.get('/me/wallet?source=NOPE', m.token)).status, 400); assert.equal((await t.get('/me/wallet?limit=0', m.token)).status, 400); assert.equal((await t.get('/me/wallet?limit=101', m.token)).status, 400);
    assert.deepEqual(w.balances.map(b => b.category).sort(), ['CAMPAIGN_BONUS', 'NETWORK', 'PURCHASED', 'REFERRAL_BONUS']);   // the older response shape is still there
    const rc = await e.reconcile(ADM); /* the engine points above were inserted without their money entries, so only the unified-wallet checks are asserted here; U3 reconciles real flows */ for (const re of [/Every point type appears in the unified wallet/, /Unified wallet totals equal the separate ledgers/]) assert.ok(rc.checks.some(c => re.test(c.name) && c.ok));
  } finally { t.server.close(); }
});
test('U4. Reserve Reward is not a category: a normal wallet lists exactly the six approved sources, and no code path can issue the old kind', async () => {
  const t = await boot();
  try {
    const m = await t.signup('a'); const r = await t.get('/me/wallet', m.token); assert.equal(r.status, 200);
    assert.deepEqual(r.j.sources.map(s => s.source).sort(), ['CAMPAIGN_BONUS', 'LEVEL_REWARD', 'NETWORK', 'PURCHASED', 'REFERRAL_BONUS', 'TASK']);
    assert.ok(!JSON.stringify(r.j).includes('RESERVE'));
    await assert.rejects(async () => t.engine.requestReward({ member: m.id, type: 'ANY', points: 1, key: 'x' }), /not an approved point category/);
  } finally { t.server.close(); }
});
test('U2. a member sees only their own points; only members have a wallet; nothing becomes transferable by being in the same wallet', async () => {
  const t = await boot();
  try {
    const a = await t.signup('a'), b = await t.signup('b'); await t.wallet.credit({ member: a.id, category: 'REFERRAL_BONUS', amount: 40, type: 'REFERRAL_BONUS', idemKey: 'x1' }); await t.wallet.credit({ member: a.id, category: 'NETWORK', amount: 60, type: 'NETWORK_REWARD', idemKey: 'x2' });
    assert.equal((await t.get('/me/wallet', a.token)).j.total, 100); const wb = (await t.get('/me/wallet', b.token)).j; assert.equal(wb.total, 0); assert.deepEqual(wb.recent, []);
    assert.equal((await t.get('/me/wallet', signToken({ role: 'ADMIN', sub: 'adm1' }, 'sec'))).status, 403); assert.equal((await t.get('/me/wallet', 'garbage')).status, 401);
    await t.transfers.configure({ enabled: true }, SUP); await assert.rejects(t.transfers.transfer({ actor: { role: 'MEMBER', id: a.id }, toMemberNo: await t.accounts.memberNoOf(b.id), points: 50, password: PW, idemKey: 'xfer-0000001' }), code('INSUFFICIENT_POINTS'));   // 100 points in the wallet, none of them transferable
    assert.equal((await t.get('/me/wallet', b.token)).j.total, 0);
  } finally { t.server.close(); }
});
test('U3. real flows show up with the right source: a purchase, a transfer sent and received, and the Network Points of a sale', async () => {
  const t = await boot();
  try {
    const A = await t.signup('a'), B = await t.signup('b'); await t.purchases.configure({ enabled: true }, SUP); await t.transfers.configure({ enabled: true }, SUP);
    const i = await t.purchases.createIntent({ member: A.id, amount: '100', idemKey: 'fund-0000001' }); await t.purchases.ingest({ provider: 'SANDBOX', providerRef: 'p1', status: 'SUCCEEDED', currency: 'ETB', amountMinor: i.grossMinor, intentRef: i.ref, sandbox: true });
    t.adv(1000); await t.transfers.transfer({ actor: { role: 'MEMBER', id: A.id }, toMemberNo: await t.accounts.memberNoOf(B.id), points: 50, password: PW, idemKey: 'xfer-0000002' });
    const wa = (await t.get('/me/wallet', A.token)).j, wb = (await t.get('/me/wallet', B.token)).j;
    assert.equal(wa.total, 40); assert.equal(wb.total, 45); assert.deepEqual(wa.recent.map(x => [x.source, x.type, x.points]).slice(0, 2), [['PURCHASED', 'TRANSFER_OUT', -50], ['PURCHASED', wa.recent[1].type, 90]]);
    assert.deepEqual(wb.recent.map(x => [x.source, x.type, x.typeLabel, x.points]), [['PURCHASED', 'TRANSFER_IN', 'Received from another member', 45]]); assert.equal(wa.recent[0].typeLabel, 'Sent to another member');
    assert.equal((await t.engine.reconcile(ADM)).ok, true);
  } finally { t.server.close(); }
});
