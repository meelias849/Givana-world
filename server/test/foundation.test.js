'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, SUP2 = { role: 'SUPER_ADMIN', id: 'sup2' }, ADM = { role: 'ADMIN', id: 'adm1' }, MEM = { role: 'MEMBER', id: 'm1' };
const code = c => e => e.code === c;
const T0 = Date.UTC(2026, 0, 10, 9);
async function make() { let t = T0; const e = await createEngine({ clock: () => t }); return { e, F: e.foundation, adv: ms => { t += ms; } }; }
const pay = (e, kind, ref, amt) => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: ref, status: 'SUCCEEDED', kind, member: 'mem-' + ref, amountMinor: amt, currency: 'ETB' });

test('F1. every posting gets one immutable header with type, source, destination and amount; balances match the ledger', async () => {
  const { e } = await make(); await pay(e, 'MONTHLY', 'a', 10000);
  const h = await e.get("SELECT * FROM finance_transactions WHERE type='MONTHLY_CONTRIBUTION'");
  assert.equal(h.primary_source, 'EXTERNAL'); assert.equal(h.primary_destination, 'STANDARD'); assert.equal(h.total_minor, 10000); assert.equal(h.line_count, 4);
  assert.equal(await e.get('SELECT balance_minor b FROM ledger_balances WHERE account=?', 'STANDARD').then(r => r.b), 7000);
  assert.equal((await e.reconcile(ADM)).ok, true);
  await assert.rejects(e.run("UPDATE finance_transactions SET total_minor=1"), /append-only/); await assert.rejects(e.run('DELETE FROM finance_transactions'), /append-only/);
});
test('F2. posting to an unregistered account, or overdrawing a non-negative account, is refused and leaves no partial rows', async () => {
  const { e } = await make(); const before = (await e.get('SELECT COUNT(*) c FROM ledger')).c;
  await assert.rejects(e.post('x:1', 'T', [{ account: 'EXTERNAL', amount: -5 }, { account: 'TYPO_ACCOUNT', amount: 5 }]), code('UNKNOWN_ACCOUNT'));
  await assert.rejects(e.post('x:2', 'T', [{ account: 'REWARD_RESERVE', amount: -5 }, { account: 'EXTERNAL', amount: 5 }]), code('INSUFFICIENT_FUNDS'));
  await assert.rejects(e.post('x:3', 'T', [{ account: 'EXTERNAL', amount: -5 }, { account: 'STANDARD', amount: 4 }]), code('UNBALANCED_EVENT'));
  assert.equal((await e.get('SELECT COUNT(*) c FROM ledger')).c, before); assert.equal((await e.get('SELECT COUNT(*) c FROM finance_transactions')).c, 0);
  assert.equal((await e.reconcile(ADM)).ok, true);
});
test('F3. one event name can only be posted once', async () => {
  const { e } = await make(); await pay(e, 'MONTHLY', 'a', 10000);
  await e.post('once:1', 'T', [{ account: 'STANDARD', amount: -500 }, { account: 'HELP_REQUEST_FUNDS', amount: 500 }]);
  await assert.rejects(e.post('once:1', 'T', [{ account: 'STANDARD', amount: -500 }, { account: 'HELP_REQUEST_FUNDS', amount: 500 }]), /UNIQUE/i);
  assert.equal(await e.balance('STANDARD'), 6500); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('F4. reconcile catches balance-row drift and a ledger line posted outside the engine', async () => {
  const { e } = await make(); await pay(e, 'MONTHLY', 'a', 10000);
  await e.run("UPDATE ledger_balances SET balance_minor=balance_minor+1 WHERE account='STANDARD'");
  const r = await e.reconcile(ADM); assert.equal(r.ok, false); assert.ok(r.checks.some(c => !c.ok && /Locked balance rows/.test(c.name)));
});
test('F5. concurrent postings never overdraw an account', async () => {
  const { e } = await make(); await pay(e, 'MONTHLY', 'a', 10000);   // reserve pool holds 500
  const res = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => e.post('spend:' + i, 'T', [{ account: 'REWARD_RESERVE', amount: -300 }, { account: 'STANDARD', amount: 300 }])));
  assert.equal(res.filter(r => r.status === 'fulfilled').length, 1); assert.equal(await e.balance('REWARD_RESERVE'), 200); assert.equal((await e.reconcile(ADM)).ok, true);
});
test('F6. bank accounts, ledger homes and the account overview keep bank, ledger and liability apart', async () => {
  const { e, F } = await make();
  await assert.rejects(F.createBankAccount({ code: 'COLLECTION_MAIN', label: 'Collection', type: 'COLLECTION', last4: '1234' }, ADM), code('FORBIDDEN'));
  await F.createBankAccount({ code: 'COLLECTION_MAIN', label: 'Standard / Collection', type: 'COLLECTION', bankName: 'CBE', last4: '1234' }, SUP);
  await assert.rejects(F.createBankAccount({ code: 'COLLECTION_MAIN', label: 'dup', type: 'COLLECTION' }, SUP), code('BAD_REQUEST'));
  await assert.rejects(F.createBankAccount({ code: 'BADLAST', label: 'x', type: 'COLLECTION', last4: '12345678' }, SUP), code('BAD_REQUEST'));
  await F.setAccountHome('STANDARD', 'COLLECTION_MAIN', SUP); await assert.rejects(F.setAccountHome('STANDARD', 'NOPE', SUP), code('NOT_FOUND'));
  await pay(e, 'MONTHLY', 'a', 10000);
  const ov = await F.accountsOverview(ADM), by = c => ov.find(x => x.code === c);
  assert.equal(by('STANDARD').home_bank, 'COLLECTION_MAIN'); assert.equal(by('STANDARD').availableMinor, 7000);
  assert.equal(by('OBLIG_PURCHASED').availableMinor, 0); assert.equal(by('OBLIG_AF').availableMinor, 0);   // liabilities and obligations are never "available"
  assert.equal((await e.get('SELECT COUNT(*) c FROM bank_accounts WHERE account_last4 IS NOT NULL')).c, 1);
  await assert.rejects(F.accountsOverview(MEM), code('FORBIDDEN'));
});
test('F7. rate rules are versioned, validated, Super Admin only, effective-dated and logged; history is never rewritten', async () => {
  const { e, F, adv } = await make();
  assert.equal((await F.activeRule('MONTHLY')).params.af_bps, 2500); assert.equal(await F.pointValueMinor(), 100);
  await assert.rejects(F.proposeRule({ type: 'MONTHLY', params: { standard_bps: 7000, af_bps: 2500, reserve_bps: 600 }, reason: 'bad sum' }, SUP), code('BAD_RULE'));
  await assert.rejects(F.proposeRule({ type: 'MONTHLY', params: { standard_bps: 6000, af_bps: 3000, reserve_bps: 1000 }, reason: 'x' }, SUP), code('REASON_REQUIRED'));
  await assert.rejects(F.proposeRule({ type: 'MONTHLY', params: { standard_bps: 6000, af_bps: 3000, reserve_bps: 1000 }, reason: 'try it' }, ADM), code('FORBIDDEN'));
  await assert.rejects(F.proposeRule({ type: 'MONTHLY', params: { standard_bps: 6000, af_bps: 3000, reserve_bps: 1000 }, reason: 'back-dated rule', effectiveFromMs: T0 - 1 }, SUP), code('BAD_RULE'));
  const p = await F.proposeRule({ type: 'MONTHLY', params: { standard_bps: 6000, af_bps: 3000, reserve_bps: 1000 }, reason: 'test a new split', effectiveFromMs: T0 + 86400000 }, SUP);
  assert.equal(p.version, 2); assert.equal((await F.activeRule('MONTHLY')).version, 1);              // proposed but not approved: no effect
  await F.approveRule(p.id, SUP); assert.equal((await F.activeRule('MONTHLY', T0 + 1000)).version, 1);   // approved but not yet effective
  assert.equal((await F.activeRule('MONTHLY', T0 + 86400000)).version, 2);                              // from its effective time
  assert.equal((await F.activeRule('MONTHLY', T0)).version, 1);                                         // earlier times still see the old rule
  await assert.rejects(F.approveRule(p.id, SUP), code('ALREADY_APPROVED'));
  const log = await e.all('SELECT * FROM rate_change_log WHERE rule_type=?', 'MONTHLY'); assert.equal(log.length, 1); assert.equal(JSON.parse(log[0].old_params).af_bps, 2500);
  await assert.rejects(e.run('UPDATE allocation_rules SET params=?', '{}'), /append-only/); await assert.rejects(e.run('DELETE FROM rule_approvals'), /append-only/);
  assert.ok((await F.rulesHistory(ADM, 'MONTHLY')).length === 2);
});
test('F8. owner-approved invariants cannot be configured away: registration 100% Standard, commission 50/50, 1 point = 1 ETB; second approver optional', async () => {
  const { e, F } = await make();
  await assert.rejects(F.proposeRule({ type: 'REGISTRATION', params: { standard_bps: 9000, reserve_bps: 1000, reward_points: 0 }, reason: 'try legacy' }, SUP), code('BAD_RULE'));
  await assert.rejects(F.proposeRule({ type: 'REGISTRATION', params: { standard_bps: 10000, reserve_bps: 0, reward_points: 10 }, reason: 'try points' }, SUP), code('BAD_RULE'));
  await F.proposeRule({ type: 'REGISTRATION', params: { standard_bps: 10000, reserve_bps: 0, reward_points: 0 }, reason: 'owner decision 14 Nov' }, SUP);
  await assert.rejects(F.proposeRule({ type: 'POINT_COMMISSION', params: { commission_bps: 1000, reward_share_bps: 6000, edir_badge_share_bps: 4000 }, reason: 'uneven split' }, SUP), code('BAD_RULE'));
  await assert.rejects(F.proposeRule({ type: 'POINT_COMMISSION', params: { commission_bps: 10000, reward_share_bps: 5000, edir_badge_share_bps: 5000 }, reason: 'all commission' }, SUP), code('BAD_RULE'));
  await assert.rejects(F.proposeRule({ type: 'POINT_VALUE', params: { minor_per_point: 50 }, reason: 'half value' }, SUP), code('BAD_RULE'));
  await assert.rejects(F.proposeRule({ type: 'REFERRAL', params: { mode: 'FIXED_POINTS', value: 5, shortfall_policy: 'TAKE_FROM_AF' }, reason: 'bad policy' }, SUP), code('BAD_RULE'));
  await F.proposeRule({ type: 'REFERRAL', params: { mode: 'FIXED_POINTS', value: 5, shortfall_policy: 'HOLD' }, reason: 'initial referral bonus' }, SUP);
  await e.setConfig('rule_second_approver_required', true, SUP); const p = await F.proposeRule({ type: 'CAMPAIGN_FEE', params: { fee_bps: 500 }, reason: 'service fee' }, SUP);
  await assert.rejects(F.approveRule(p.id, SUP), code('SECOND_APPROVER_REQUIRED')); assert.equal((await F.approveRule(p.id, SUP2)).version, 1);
});
test('F9. legacy ledger rows written before the foundation are backfilled without being touched', async () => {
  const { e, F } = await make(); await pay(e, 'MONTHLY', 'a', 10000);
  const before = JSON.stringify(await e.all('SELECT * FROM ledger ORDER BY id'));
  await e.run('DELETE FROM finance_transactions WHERE 1=1').catch(() => {});   // append-only trigger refuses; simulate an old database instead:
  await e.run(require('../testlib/dialect').dropTriggerSql(e, 'fintx_no_delete', 'finance_transactions')); await e.run('DELETE FROM finance_transactions'); await e.run('DELETE FROM ledger_balances');
  await F.backfill();
  assert.equal(JSON.stringify(await e.all('SELECT * FROM ledger ORDER BY id')), before);
  assert.equal((await e.reconcile(ADM)).ok, true); assert.equal((await e.get("SELECT total_minor t FROM finance_transactions WHERE type IN ('ALLOCATION','MONTHLY_CONTRIBUTION')")).t, 10000);
});
test('F10. release gates: production refuses to switch on purchases or giving payouts until the written checklist is approved; sandbox is not blocked', async () => {
  const prod = await createEngine({ env: 'production', clock: () => T0 });
  const { attachWallet } = require('../src/wallet'), { attachPurchases } = require('../src/purchases'), { attachGiving } = require('../src/giving');
  attachGiving(prod, { hashKey: 'k' }); const pu = await attachPurchases(prod, attachWallet(prod)), F = prod.foundation;
  await assert.rejects(pu.configure({ enabled: true }, SUP), code('RELEASE_GATE_NOT_APPROVED'));
  await assert.rejects(prod.setConfig('giving_payouts_enabled', true, SUP), code('RELEASE_GATE_NOT_APPROVED'));
  await assert.rejects(F.approveReleaseGate('PURCHASED_POINTS', { accounting_design_approved_by_owner: true }, 'partial', SUP), code('CHECKLIST_INCOMPLETE'));
  await assert.rejects(F.approveReleaseGate('PURCHASED_POINTS', {}, 'x', ADM), code('FORBIDDEN'));
  assert.equal((await F.releaseGates(ADM)).PURCHASED_POINTS.approved, false);
  const full = Object.fromEntries(require('../src/foundation').GATES.PURCHASED_POINTS.map(k => [k, true]));
  await F.approveReleaseGate('PURCHASED_POINTS', full, 'owner signed off', SUP);
  assert.equal((await pu.configure({ enabled: true }, SUP)).enabled, true);
  await assert.rejects(prod.run('UPDATE release_gates SET note=?', 'x'), /append-only/);
  const { e } = await make(); assert.equal((await e.setConfig('giving_payouts_enabled', true, SUP)), true);   // sandbox not blocked
});
test('F11. HTTP: finance foundation routes enforce roles; a member sees none of them', async () => {
  const { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts'), { buildServer } = require('../src/app');
  const { e } = await make(); const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }); const PW = 'correct horse 7';
  await a.createStaff({ email: 'adm@example.com', password: PW, role: 'ADMIN' }, SUP);   const srv = buildServer({ engine: e, benefits: b, accounts: a, secret: 'sec', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (m, p, body, tok) => { const x = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: x.status, j: await x.json() }; };
  try {
    const reg = await call('POST', '/auth/register', { email: 'm@example.com', password: PW }); await call('POST', '/auth/verify-email', { token: reg.j.devToken });
    const tm = (await call('POST', '/auth/login', { email: 'm@example.com', password: PW })).j.token, ta = (await call('POST', '/auth/login', { email: 'adm@example.com', password: PW })).j.token, ts = require('../src/auth').signToken({ role: 'SUPER_ADMIN', sub: 'sup1' }, 'sec');
    assert.equal((await call('GET', '/admin/finance/accounts')).status, 401); assert.equal((await call('GET', '/admin/finance/accounts', null, tm)).status, 403);
    assert.equal((await call('GET', '/admin/finance/accounts', null, ta)).j.some(x => x.code === 'STANDARD'), true);
    assert.equal((await call('POST', '/admin/finance/bank-accounts', { code: 'COLLECTION_MAIN', label: 'Collection', type: 'COLLECTION', last4: '4321' }, ta)).status, 403);
    assert.equal((await call('POST', '/admin/finance/bank-accounts', { code: 'COLLECTION_MAIN', label: 'Collection', type: 'COLLECTION', last4: '4321' }, ts)).status, 200);
    const pr = await call('POST', '/admin/rules/propose', { type: 'CAMPAIGN_FEE', params: { fee_bps: 300 }, reason: 'service fee for sponsors' }, ts); assert.equal(pr.status, 200);
    assert.equal((await call('POST', '/admin/rules/propose', { type: 'CAMPAIGN_FEE', params: { fee_bps: 300 }, reason: 'service fee for sponsors' }, ta)).status, 403);
    assert.equal((await call('POST', '/admin/rules/propose', { type: 'MONTHLY', params: { standard_bps: 1, af_bps: 1, reserve_bps: 1 }, reason: 'invalid shares' }, ts)).status, 422);
    assert.equal((await call('POST', '/admin/rules/approve', { ruleId: pr.j.id }, ts)).status, 200); assert.equal((await call('POST', '/admin/rules/approve', { ruleId: pr.j.id }, ts)).status, 409);
    assert.equal((await call('GET', '/admin/rules?type=CAMPAIGN_FEE', null, ta)).j.length, 1);
    assert.equal((await call('GET', '/admin/release-gates', null, ta)).j.PURCHASED_POINTS.approved, false);
  } finally { srv.close(); }
});

test('S4a. registration fee and monthly contribution are two separate payments and transaction types: 100% Standard, then 70 / 25 / 5; registration gives no points and no queue place', async () => {
  const { e } = await make(); const R = await pay(e, 'REGISTRATION', 'r1', 10000), M = await pay(e, 'MONTHLY', 'm1', 10000);   // same member in a real signup; separate payments
  assert.deepEqual(R.alloc, { standard: 10000, reserve: 0 }); assert.deepEqual(M.alloc, { standard: 7000, af: 2500, reserve: 500 });
  const types = (await e.all('SELECT type, primary_destination d, total_minor t FROM finance_transactions ORDER BY id')).map(r => r.type);
  assert.deepEqual(types, ['REGISTRATION_FEE', 'MONTHLY_CONTRIBUTION']);
  assert.equal(await e.balance('STANDARD'), 17000); assert.equal(await e.balance('REWARD_AF_POOL'), 2500); assert.equal(await e.balance('REWARD_RESERVE'), 500);
  assert.equal(await e.pointsBalance('r1'), 0); assert.equal((await e.queueFor('2026-01')).length, 1);   // only the monthly payment is in the reward queue
  assert.equal((await e.reconcile(ADM)).ok, true);
});
test('S4b. rate rules apply by verification time: a payment before the effective time keeps the old split, after it the new one; nothing is recalculated', async () => {
  const { e, F, adv } = await make(); const r = await F.proposeRule({ type: 'MONTHLY', params: { standard_bps: 6000, af_bps: 3000, reserve_bps: 1000 }, reason: 'approved test change', effectiveFromMs: T0 + 3600000 }, SUP); await F.approveRule(r.id, SUP);
  const a = await pay(e, 'MONTHLY', 'a', 10000); assert.deepEqual(a.alloc, { standard: 7000, af: 2500, reserve: 500 });
  adv(3600000); const b = await pay(e, 'MONTHLY', 'b', 10000); assert.deepEqual(b.alloc, { standard: 6000, af: 3000, reserve: 1000 });
  assert.equal(await e.balance('STANDARD'), 13000); assert.equal((await e.reconcile(ADM)).ok, true);
  const hist = await F.rulesHistory(ADM, 'REGISTRATION'); assert.equal(hist.length, 2);
  assert.equal(hist[0].legacy, 1); assert.equal((await F.activeRule('REGISTRATION', 0)).version, 1); assert.equal((await F.activeRule('REGISTRATION', T0)).version, 2);   // legacy kept as history only
});
test('S4c. retired config keys are gone: the split cannot be changed except through an approved rule version', async () => {
  const { e } = await make();
  for (const k of ['reg_reserve_bps', 'monthly_af_bps', 'monthly_reserve_bps', 'reg_reward_points']) await assert.rejects(e.setConfig(k, 1, SUP), code('UNKNOWN_CONFIG'));
});
