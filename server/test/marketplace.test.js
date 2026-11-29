'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet'), { attachReferrals } = require('../src/referrals'), { attachMarketplace } = require('../src/marketplace'), { buildServer } = require('../src/app');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' }, PW = 'correct horse 7', code = c => e => e.code === c, JAN = Date.UTC(2026, 0, 10, 9);
let seq = 0;
async function make({ enable = true } = {}) {
  let t = JAN; const e = await createEngine({ clock: () => t }); const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e);
  await attachReferrals(e, w, {}); const mk = await attachMarketplace(e, w); if (enable) await mk.configure({ enabled: true }, SUP);
  const signup = async name => { const email = name + '@example.com', x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); const l = await a.login({ email, password: PW }); return { id: (await e.get('SELECT member FROM users WHERE email=?', email)).member, token: l.token, name }; };
  const refer = (referrer, referred, status = 'QUALIFIED') => e.run("INSERT INTO referrals(referrer,referred,code,registered_ms,status) VALUES (?,?,?,?,?)", referrer.id, referred.id, 'C' + ++seq, t, status);
  const paid = m => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'mp' + ++seq, status: 'SUCCEEDED', kind: 'MONTHLY', member: m.id, amountMinor: 10000, currency: 'ETB', sandbox: true });
  const sale = (buyer, priceEtb, o = {}) => mk.ingestSale({ provider: 'SANDBOX', providerRef: 'sale' + ++seq, status: 'SUCCEEDED', currency: 'ETB', amountMinor: priceEtb * 100, member: buyer.id, sponsor: 'sponsor-1', productRef: 'prod-1', sandbox: true, ...o });
  // buyer <- L1 <- L2 <- L3 (each "<-" is a qualified referral: the right side referred the left side)
  const chain = async () => { const [A, B, C, D] = [await signup('buyer'), await signup('lvl1'), await signup('lvl2'), await signup('lvl3')]; await refer(B, A); await refer(C, B); await refer(D, C); return { A, B, C, D }; };
  return { e, a, b, w, mk, signup, refer, paid, sale, chain, adv: ms => { t += ms; }, now: () => t, F: e.foundation };
}
const books = async e => { const rc = await e.reconcile(ADM); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(c => !c.ok).map(c => [c.name, c.detail || c.info || c]))); return rc; };
const std = async e => await e.balance('STANDARD');

test('N1. a 10,000 ETB product: Givana earns 1,000 ETB (10%); Network Points are 5% / 3% / 1% of THAT commission (50 / 30 / 10 points), not of the price; the rest is Standard income', async () => {
  const { e, w, mk, paid, sale, chain } = await make(); const { A, B, C, D } = await chain(); for (const m of [B, C, D]) await paid(m); const s0 = await std(e);
  const r = await sale(A, 10000); assert.equal(r.recorded, true); assert.equal(r.commissionMinor, 100000); assert.equal(r.networkPoints, 90); assert.deepEqual(r.levels.map(l => [l.level, l.outcome, l.points]), [[1, 'CREDITED', 50], [2, 'CREDITED', 30], [3, 'CREDITED', 10]]);
  assert.deepEqual([await w.balance(B.id, 'NETWORK'), await w.balance(C.id, 'NETWORK'), await w.balance(D.id, 'NETWORK'), await w.balance(A.id, 'NETWORK')], [50, 30, 10, 0]);
  assert.equal(await e.balance('OBLIG_NETWORK'), 9000); assert.equal((await std(e)) - s0, 91000); assert.equal(r.standardMinor, 91000);
  const rc = await books(e); assert.ok(rc.checks.some(c => /OBLIG_NETWORK liability/.test(c.name) && c.ok));
});
test('N2. an upline who has not paid this month, or a missing upline, gets nothing: that share goes to the Standard Account, nobody else gets it', async () => {
  const { e, w, paid, sale, chain, signup, refer } = await make(); const { A, B, C } = await chain(); await paid(C);   // B has NOT paid; C paid; D is not signed up as paying
  const s0 = await std(e); const r = await sale(A, 10000);
  assert.deepEqual(r.levels.map(l => [l.outcome, l.points]), [['NOT_ELIGIBLE', 0], ['CREDITED', 30], ['NOT_ELIGIBLE', 0]]);
  assert.equal(await w.balance(B.id, 'NETWORK'), 0); assert.equal(r.standardMinor, 97000); assert.equal((await std(e)) - s0, 97000);
  const X = await signup('solo'); const Y = await signup('onelevel'); await refer(Y, X); await paid(Y); const r2 = await sale(X, 10000);   // only one level of upline exists
  assert.deepEqual(r2.levels.map(l => [l.outcome, l.points]), [['CREDITED', 50], ['NO_UPLINE', 0], ['NO_UPLINE', 0]]); assert.equal(r2.standardMinor, 95000);
  await refer(await signup('p'), await signup('q'), 'PENDING'); const P = await signup('pend'), Q = await signup('pup'); await refer(Q, P, 'PENDING'); await paid(Q);   // a referral that never qualified is not part of the network
  assert.deepEqual((await sale(P, 10000)).levels.map(l => l.outcome), ['NO_UPLINE', 'NO_UPLINE', 'NO_UPLINE']); await books(e);
});
test('N3. a payment made AFTER the sale, or for another month, does not make an upline eligible; the contribution rule is separate from Edir', async () => {
  const { e, w, paid, sale, chain, adv } = await make(); const { A, B } = await chain(); const early = await sale(A, 10000); assert.equal(early.levels[0].outcome, 'NOT_ELIGIBLE');
  adv(1000); await paid(B); assert.equal(await w.balance(B.id, 'NETWORK'), 0);            // no retroactive reward
  adv(1000); assert.equal((await sale(A, 10000)).levels[0].outcome, 'CREDITED'); adv(32 * 86400e3);   // next month: B has not paid for it
  assert.equal((await sale(A, 10000)).levels[0].outcome, 'NOT_ELIGIBLE'); await books(e);
});
test('N4. only a sold product earns anything: not-sold, wrong currency, bad amount, unknown buyer or missing sponsor are refused and book nothing', async () => {
  const { e, mk, paid, sale, chain, signup } = await make(); const { A, B } = await chain(); await paid(B); const before = (await e.get('SELECT COUNT(*) c FROM ledger')).c;
  for (const [o, why] of [[{ status: 'FAILED' }, 'NOT_SOLD'], [{ status: 'PENDING' }, 'NOT_SOLD'], [{ currency: 'USD' }, 'CURRENCY_NOT_SUPPORTED'], [{ amountMinor: 0 }, 'BAD_AMOUNT'], [{ amountMinor: 12.5 }, 'BAD_AMOUNT'], [{ member: 'nobody' }, 'BUYER_NOT_A_MEMBER'], [{ sponsor: '' }, 'MISSING_SPONSOR_OR_PRODUCT'], [{ productRef: undefined }, 'MISSING_SPONSOR_OR_PRODUCT']]) {
    const r = await sale(A, 100, o); assert.equal(r.recorded, false); assert.equal(r.reason, why, JSON.stringify(o));
  }
  assert.equal((await e.get('SELECT COUNT(*) c FROM ledger')).c, before); assert.equal((await e.get('SELECT COUNT(*) c FROM marketplace_sales')).c, 0);
  await assert.rejects(mk.ingestSale({ provider: 'SANDBOX', status: 'SUCCEEDED' }), code('BAD_EVENT'));
  await assert.rejects(mk.reverseSale(), code('REFUND_RULE_PENDING'));
});
test('N5. a repeated payment event never rewards twice, even when two arrive at the same moment', async () => {
  const { e, w, paid, sale, chain } = await make(); const { A, B } = await chain(); await paid(B); const ev = { providerRef: 'same-sale-1' };
  const rs = await Promise.all([sale(A, 10000, ev), sale(A, 10000, ev), sale(A, 10000, ev)]); assert.equal(rs.filter(r => r.recorded).length, 1); assert.equal(rs.filter(r => r.duplicate).length, 2);
  assert.equal(await w.balance(B.id, 'NETWORK'), 50); assert.equal((await e.get('SELECT COUNT(*) c FROM network_rewards')).c, 3); assert.equal((await e.get("SELECT COUNT(*) c FROM ledger WHERE type='MARKETPLACE_SALE' AND account='EXTERNAL'")).c, 1); await books(e);
});
test('N6. the monthly cap: a member never gets more than the capped points in a calendar month; the excess share goes to Standard; the cap starts again next month', async () => {
  const { e, w, paid, sale, chain, adv, F } = await make(); const { A, B } = await chain(); await paid(B);
  const r = await F.proposeRule({ type: 'NETWORK_REWARD', params: { level1_bps: 500, level2_bps: 300, level3_bps: 100, monthly_cap_points: 60 }, reason: 'test cap of 60' }, SUP); await F.approveRule(r.id, SUP);
  adv(1000); assert.equal((await sale(A, 10000)).levels[0].points, 50); adv(1000); const s2 = await sale(A, 10000); assert.deepEqual([s2.levels[0].outcome, s2.levels[0].points], ['CREDITED', 10]);   // 10 points of room left
  adv(1000); const s3 = await sale(A, 10000); assert.deepEqual([s3.levels[0].outcome, s3.levels[0].points], ['CAP_REACHED', 0]); assert.equal(await w.balance(B.id, 'NETWORK'), 60);
  assert.equal((await e.get('SELECT to_standard_minor s FROM network_rewards WHERE sale_id=3 AND level=1')).s, 5000);   // the whole level-1 share went to Standard
  adv(32 * 86400e3); await paid(B); assert.equal((await sale(A, 10000)).levels[0].points, 50); await books(e);
});
test('N7. shares under one point are not credited as fractions: they stay in Standard', async () => {
  const { e, w, paid, sale, chain } = await make(); const { A, B, C, D } = await chain(); for (const m of [B, C, D]) await paid(m); const s0 = await std(e);
  const r = await sale(A, 100);   // commission 10.00 ETB: level 1 share is 0.50 ETB = 0 points
  assert.deepEqual(r.levels.map(l => [l.outcome, l.points]), [['BELOW_ONE_POINT', 0], ['BELOW_ONE_POINT', 0], ['BELOW_ONE_POINT', 0]]); assert.equal((await std(e)) - s0, 1000); assert.equal(await w.balance(B.id, 'NETWORK'), 0);
  const r2 = await sale(A, 1999); assert.equal(r2.commissionMinor, 19990); assert.deepEqual(r2.levels.map(l => l.points), [9, 5, 1]); assert.equal(r2.standardMinor, 19990 - 1500); await books(e);   // 999.50 -> shares 9.995 / 5.997 / 1.999 ETB, rounded down
});
test('N8. off until a Super Admin enables it; commission and network rates are versioned Super Admin rules, frozen on each sale; nothing is edited afterwards', async () => {
  const { e, mk, paid, sale, chain, F } = await make({ enable: false }); const { A, B } = await chain(); await paid(B);
  await assert.rejects(sale(A, 100), code('FEATURE_DISABLED')); await assert.rejects(mk.configure({ enabled: true }, ADM), code('FORBIDDEN')); await mk.configure({ enabled: true }, SUP);
  const r = await F.proposeRule({ type: 'MARKETPLACE_COMMISSION', params: { commission_bps: 2000 }, reason: 'test rate' }, SUP); await F.approveRule(r.id, SUP);
  const s = await sale(A, 1000); assert.equal(s.commissionMinor, 20000); const row = await e.get('SELECT rule_version, commission_bps FROM marketplace_sales WHERE ref=?', s.saleRef); assert.deepEqual([row.rule_version, row.commission_bps], [2, 2000]);
  await assert.rejects(F.proposeRule({ type: 'NETWORK_REWARD', params: { level1_bps: 6000, level2_bps: 3000, level3_bps: 2000, monthly_cap_points: 5 }, reason: 'too much' }, SUP), code('BAD_RULE'));
  await assert.rejects(e.run('UPDATE marketplace_sales SET commission_minor=1'), /append-only/); await assert.rejects(e.run('DELETE FROM network_rewards'), /append-only/);
  await e.run("UPDATE ledger_balances SET balance_minor = balance_minor + 1 WHERE account='OBLIG_NETWORK'"); assert.equal((await e.reconcile(ADM)).ok, false);   // tampering with the liability is caught by the books
});
test('N9. production refuses sandbox sales; members see only their own rewards over HTTP (never who bought what); transfer, spending and monthly income are all off', async () => {
  const { e, a, b, w, mk, paid, sale, chain } = await make(); const { A, B } = await chain(); await paid(B); await sale(A, 10000);
  const srv = buildServer({ engine: e, benefits: b, accounts: a, marketplace: mk, wallet: w, secret: 'sec', env: 'sandbox', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    const get = async (p, tok) => { const x = await fetch(base + p, { headers: { authorization: 'Bearer ' + tok } }); return { status: x.status, j: await x.json() }; };
    const n = await get('/me/network', B.token); assert.equal(n.status, 200); assert.deepEqual([n.j.earnedThisMonth, n.j.monthlyCapPoints, n.j.remainingThisMonth, n.j.totalPoints], [50, 5000, 4950, 50]);
    assert.deepEqual([n.j.transferable, n.j.withdrawable, n.j.spendable, n.j.monthlyIncomeEnabled], [false, false, false, false]); assert.deepEqual(n.j.recent.map(x => [x.level, x.points]), [[1, 50]]);
    assert.equal(/buyer|sponsor|product|price|MS-/i.test(JSON.stringify(n.j)), false); assert.equal((await get('/me/network', A.token)).j.totalPoints, 0);
    assert.equal((await get('/admin/marketplace/report', B.token)).status, 403);
    const rep = await mk.adminReport(ADM); assert.equal(rep.sales, 1); assert.equal(rep.networkPointsOutstanding, 50); assert.equal(rep.monthlyIncomeEnabled, false);
  } finally { srv.close(); }
  const prod = await createEngine({ env: 'production', clock: () => JAN }); const pw = attachWallet(prod); await attachReferrals(prod, pw, {}); const pm = await attachMarketplace(prod, pw);
  await assert.rejects(pm.ingestSale({ provider: 'SANDBOX', providerRef: 'x', status: 'SUCCEEDED', sandbox: true }), code('SANDBOX_NOT_ALLOWED'));
});
// SQLite-ONLY BY DESIGN: this test opens a database FILE, so it stays on SQLite even in PostgreSQL mode (see testlib/dialect.js, testlib/pgmode.js).
test('N10. an older database (rule table without the newest rule types) upgrades in place: rows and ids kept, references to rules intact, new rules seeded', async () => {
  const os = require('os'), fs = require('fs'), nodePath = require('path'), { attachPurchases } = require('../src/purchases');
  const f = nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'giv-')), 'old.db');
  const e1 = await createEngine({ path: f, clock: () => JAN }); await attachPurchases(e1, attachWallet(e1)); const db = e1.db;
  const before = await e1.all("SELECT id, rule_type, version FROM allocation_rules WHERE rule_type NOT IN ('MARKETPLACE_COMMISSION','NETWORK_REWARD') ORDER BY id");
  const createSql = (await e1.get("SELECT sql FROM sqlite_master WHERE name='allocation_rules'")).sql;
  db.exec('PRAGMA foreign_keys=OFF'); db.exec('PRAGMA legacy_alter_table=ON'); db.exec('DROP TRIGGER IF EXISTS rules_no_update'); db.exec('DROP TRIGGER IF EXISTS rules_no_delete'); db.exec('ALTER TABLE allocation_rules RENAME TO tmp_rules');
  for (const t of await e1.all("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='rule_approvals'")) db.exec('DROP TRIGGER ' + t.name);   // the simulated old database never had approvals for rules it did not have
  db.exec("DELETE FROM rule_approvals WHERE rule_id IN (SELECT id FROM tmp_rules WHERE rule_type IN ('MARKETPLACE_COMMISSION','NETWORK_REWARD'))");
  db.exec(createSql.replace(",'MARKETPLACE_COMMISSION','NETWORK_REWARD'", '')); db.exec("INSERT INTO allocation_rules SELECT * FROM tmp_rules WHERE rule_type NOT IN ('MARKETPLACE_COMMISSION','NETWORK_REWARD')"); db.exec('DROP TABLE tmp_rules'); db.exec('PRAGMA legacy_alter_table=OFF'); db.exec('PRAGMA foreign_keys=ON');
  assert.equal((await e1.get("SELECT sql FROM sqlite_master WHERE name='allocation_rules'")).sql.includes('NETWORK_REWARD'), false); db.close();
  const e2 = await createEngine({ path: f, clock: () => JAN });                                  // must not throw
  assert.deepEqual(await e2.all("SELECT id, rule_type, version FROM allocation_rules WHERE rule_type NOT IN ('MARKETPLACE_COMMISSION','NETWORK_REWARD') ORDER BY id"), before);
  assert.equal((await e2.foundation.activeRule('NETWORK_REWARD')).params.monthly_cap_points, 5000); assert.equal((await e2.foundation.activeRule('MARKETPLACE_COMMISSION')).params.commission_bps, 1000);
  assert.deepEqual(await e2.all('PRAGMA foreign_key_check'), []); assert.equal((await e2.all("SELECT name FROM sqlite_master WHERE sql LIKE '%allocation_rules_old%'")).length, 0);
  assert.equal((await e2.get("SELECT COUNT(*) c FROM sqlite_master WHERE name IN ('rules_no_update','rules_no_delete')")).c, 2);
});
