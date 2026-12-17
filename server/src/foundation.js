'use strict';
// Phase A / S2 foundation: account registry, bank accounts, locked-balance rows, transaction headers and versioned (Super Admin) rate rules.
// Nothing here changes an amount the engine posts. It adds: (1) every ledger account must be registered, (2) non-negative accounts can never be
// overdrawn, (3) every posted event gets one immutable header (type, source, destination, amount), (4) rate rules have a version history.
// Three different things are kept apart on purpose: a BANK account (where cash is), a LEDGER account (whose money / what for) and a LIABILITY record.
const M = require('./money');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS bank_accounts (
  code TEXT PRIMARY KEY, label TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('COLLECTION','REWARD','EDIR_BADGE','DONATION_PAYOUT')),
  bank_name TEXT, account_last4 TEXT, active INTEGER NOT NULL DEFAULT 1, created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_accounts (
  code TEXT PRIMARY KEY, label TEXT NOT NULL,
  grp TEXT NOT NULL CHECK (grp IN ('STANDARD','REWARD_ACCOUNT','EDIR_BADGE','RESTRICTED','SPONSOR','COUNTER')),
  kind TEXT NOT NULL CHECK (kind IN ('INCOME','POOL','OBLIGATION','LIABILITY','RESTRICTED','PAID_OUT','COUNTER')),
  home_bank TEXT REFERENCES bank_accounts(code), may_go_negative INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_balances (account TEXT PRIMARY KEY REFERENCES ledger_accounts(code), balance_minor INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS finance_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
  primary_source TEXT, primary_destination TEXT, total_minor INTEGER NOT NULL, line_count INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'ETB', member TEXT, period TEXT, actor TEXT, reverses_event TEXT, ts_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ledger_event ON ledger(event);
CREATE TABLE IF NOT EXISTS allocation_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_type TEXT NOT NULL CHECK (rule_type IN ('REGISTRATION','MONTHLY','POINT_COMMISSION','REFERRAL','CAMPAIGN_FEE','POINT_VALUE','WITHDRAWAL_FEE','TRANSFER_FEE','MARKETPLACE_COMMISSION','NETWORK_REWARD')),
  version INTEGER NOT NULL, params TEXT NOT NULL, effective_from_ms INTEGER NOT NULL,
  proposed_by TEXT NOT NULL, reason TEXT, created_ms INTEGER NOT NULL, legacy INTEGER NOT NULL DEFAULT 0,
  UNIQUE (rule_type, version)
);
CREATE TABLE IF NOT EXISTS rule_approvals (
  rule_id INTEGER PRIMARY KEY REFERENCES allocation_rules(id), approved_by TEXT NOT NULL, approved_ms INTEGER NOT NULL,
  effective_ms INTEGER NOT NULL, self_approved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS rate_change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, rule_type TEXT NOT NULL, rule_id INTEGER NOT NULL REFERENCES allocation_rules(id),
  old_params TEXT, new_params TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT, effective_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS release_gates (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, approved_by TEXT NOT NULL, approved_ms INTEGER NOT NULL, checklist TEXT NOT NULL, note TEXT
);
CREATE TRIGGER IF NOT EXISTS gates_no_update BEFORE UPDATE ON release_gates BEGIN SELECT RAISE(ABORT,'release gate approvals are append-only'); END;
CREATE TRIGGER IF NOT EXISTS gates_no_delete BEFORE DELETE ON release_gates BEGIN SELECT RAISE(ABORT,'release gate approvals are append-only'); END;
CREATE INDEX IF NOT EXISTS ix_rules_type ON allocation_rules(rule_type, id);
CREATE TRIGGER IF NOT EXISTS fintx_no_update BEFORE UPDATE ON finance_transactions BEGIN SELECT RAISE(ABORT,'finance transactions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS fintx_no_delete BEFORE DELETE ON finance_transactions BEGIN SELECT RAISE(ABORT,'finance transactions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS rules_no_update BEFORE UPDATE ON allocation_rules BEGIN SELECT RAISE(ABORT,'rule versions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS rules_no_delete BEFORE DELETE ON allocation_rules BEGIN SELECT RAISE(ABORT,'rule versions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS approvals_no_update BEFORE UPDATE ON rule_approvals BEGIN SELECT RAISE(ABORT,'rule approvals are append-only'); END;
CREATE TRIGGER IF NOT EXISTS approvals_no_delete BEFORE DELETE ON rule_approvals BEGIN SELECT RAISE(ABORT,'rule approvals are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ratelog_no_update BEFORE UPDATE ON rate_change_log BEGIN SELECT RAISE(ABORT,'rate change log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ratelog_no_delete BEFORE DELETE ON rate_change_log BEGIN SELECT RAISE(ABORT,'rate change log is append-only'); END;
`;
// code, label, group, kind, mayGoNegative
const SEED_ACCOUNTS = [
  ['STANDARD', 'Standard Account: Givana operating revenue', 'STANDARD', 'INCOME', 0],
  ['EXTERNAL', 'Counter-account for money entering the books', 'COUNTER', 'COUNTER', 1],
  ['REWARD_AF_POOL', 'A-F Monthly Reward Pool', 'REWARD_ACCOUNT', 'POOL', 0],
  ['REWARD_RESERVE', 'Referral Reserve Fund (the 5%; legacy name Participation Reserve)', 'REWARD_ACCOUNT', 'POOL', 0],
  ['OBLIG_AF', 'A-F reward obligation to members', 'REWARD_ACCOUNT', 'OBLIGATION', 0],
  ['OBLIG_RESERVE', 'Legacy obligation: points issued under the removed Reserve category (no new ones)', 'REWARD_ACCOUNT', 'OBLIGATION', 0],
  ['REDEEMED_AF', 'A-F points redeemed', 'REWARD_ACCOUNT', 'PAID_OUT', 0],
  ['REDEEMED_RESERVE', 'Legacy: removed-Reserve points redeemed', 'REWARD_ACCOUNT', 'PAID_OUT', 0],
  ['GIVING_PAYABLE', 'Mandatory Giving payable to beneficiaries (ETB)', 'REWARD_ACCOUNT', 'OBLIGATION', 0],
  ['GIVING_PAID', 'Mandatory Giving paid to beneficiaries', 'REWARD_ACCOUNT', 'PAID_OUT', 0],
  ['HELP_REQUEST_FUNDS', 'Help-request donations (restricted, aggregate; per-beneficiary split comes in S8)', 'RESTRICTED', 'RESTRICTED', 0],
  ['EDIR_DISBURSED', 'Edir claims paid (funding source still to be confirmed)', 'EDIR_BADGE', 'PAID_OUT', 0],
  ['OBLIG_REFERRAL', 'Referral bonus obligation to members (funded only from the Referral Reserve)', 'REWARD_ACCOUNT', 'OBLIGATION', 0],
  ['WITHDRAWAL_PAYABLE', 'Approved withdrawals reserved for payout (beneficiary money, never income)', 'RESTRICTED', 'OBLIGATION', 0],
  ['WITHDRAWAL_PAID', 'Withdrawals paid out to beneficiaries', 'RESTRICTED', 'PAID_OUT', 0],
  ['OBLIG_CAMPAIGN_BONUS', 'Campaign bonuses earned and not yet directed (sponsor-funded obligation)', 'SPONSOR', 'OBLIGATION', 0],
  ['OBLIG_CAMPAIGN_WALLET', 'Campaign bonus points held in participant wallets (sponsor-funded obligation)', 'SPONSOR', 'OBLIGATION', 0],
  ['SPONSOR_REFUND_PAYABLE', 'Sponsor budget refunds reserved for payment', 'SPONSOR', 'OBLIGATION', 0],
  ['SPONSOR_REFUNDED', 'Sponsor budget refunds paid', 'SPONSOR', 'PAID_OUT', 0],
  ['OBLIG_PURCHASED', 'Purchased-points liability (never income)', 'REWARD_ACCOUNT', 'LIABILITY', 0],
  ['OBLIG_NETWORK', 'Network Points liability: cash set aside from the commission for points held by members (never income)', 'REWARD_ACCOUNT', 'LIABILITY', 0],
  ['PURCHASE_COMMISSION_REWARD', 'Point-purchase commission, Reward Account share: LEGACY, only for rows written under the cancelled 50/50 split; nothing new is posted here (90/10 decision, December 2026)', 'REWARD_ACCOUNT', 'INCOME', 0],
  ['TRANSFER_FEE_EDIR', 'Transfer fee: 10% of every point transfer, 100% to the Edir & Badge Account (owner decision, December 2026)', 'EDIR_BADGE', 'INCOME', 0],
  ['GIFT_FEE_EDIR', 'Gift fee: 5% of every point gift, 100% to the Edir & Badge Account (owner decision, December 2026)', 'EDIR_BADGE', 'INCOME', 0],
  ['PURCHASE_COMMISSION_EDIR', 'Point-purchase commission: 100% to the Edir & Badge Account (90/10 decision, December 2026; rows before it were 50%)', 'EDIR_BADGE', 'INCOME', 0]
];
// Owner-approved business invariants that a rule version may not violate.
const RULE_TYPES = {
  REGISTRATION: p => { sumBps(p, ['standard_bps', 'reserve_bps']); },
  MONTHLY: p => { sumBps(p, ['standard_bps', 'af_bps', 'reserve_bps']); },
  POINT_COMMISSION: p => {
    // Owner decision (December 2026): a point purchase is exactly 90% points / 10% Edir & Badge Account. The earlier 50/50 Reward / Edir split and any other rate are cancelled.
    if (p.commission_bps !== 1000) throw M.err('BAD_RULE', 'the approved point purchase allocation is 90% points / 10% Edir & Badge (commission_bps must be 1000)');
    if (p.reward_share_bps !== 0 || p.edir_badge_share_bps !== 10000) throw M.err('BAD_RULE', 'the whole commission goes to the Edir & Badge Account (reward_share_bps 0, edir_badge_share_bps 10000)');
  },
  REFERRAL: p => {
    if (!['FIXED_POINTS', 'RATE_BPS'].includes(p.mode)) throw M.err('BAD_RULE', 'mode must be FIXED_POINTS or RATE_BPS');
    intIn(p, 'value', 0, p.mode === 'RATE_BPS' ? 10000 : 1e9);
    if (!['HOLD', 'REJECT'].includes(p.shortfall_policy)) throw M.err('BAD_RULE', 'shortfall_policy must be HOLD or REJECT');
  },
  CAMPAIGN_FEE: p => { intIn(p, 'fee_bps', 0, 10000); },   // a service fee, always separate from the prepaid budget
  MARKETPLACE_COMMISSION: p => { intIn(p, 'commission_bps', 0, 10000); },   // Givana's commission on a product sold through the Sponsor Marketplace (owner: 10%, only when the product is sold)
  NETWORK_REWARD: p => { intIn(p, 'level1_bps', 0, 10000); intIn(p, 'level2_bps', 0, 10000); intIn(p, 'level3_bps', 0, 10000); intIn(p, 'monthly_cap_points', 0, 1e9);
    if (p.level1_bps + p.level2_bps + p.level3_bps > 10000) throw M.err('BAD_RULE', 'the three levels together cannot exceed 100% of the commission'); },   // rates apply to Givana's eligible commission, never to the product price
  TRANSFER_FEE: p => { intIn(p, 'fee_bps', 0, 9999); intIn(p, 'min_points', 1, 1000000); },   // fee is rounded UP to a whole point and taken from what the recipient receives
  WITHDRAWAL_FEE: p => { intIn(p, 'fee_bps', 0, 9999); if (!['DEDUCTED_FROM_REQUEST', 'ADDED_TO_REQUEST'].includes(p.basis)) throw M.err('BAD_RULE', 'basis must be DEDUCTED_FROM_REQUEST or ADDED_TO_REQUEST'); },
  POINT_VALUE: p => { if (p.minor_per_point !== 100) throw M.err('BAD_RULE', '1 point = 1 ETB (100 minor units) is the approved conversion'); }
};
function intIn(p, k, lo, hi) { if (!(Number.isInteger(p[k]) && p[k] >= lo && p[k] <= hi)) throw M.err('BAD_RULE', `${k} must be a whole number from ${lo} to ${hi}`); }
function sumBps(p, keys) {
  for (const k of keys) intIn(p, k, 0, 10000);
  if (keys.reduce((a, k) => a + p[k], 0) !== 10000) throw M.err('BAD_RULE', 'shares must add up to exactly 100%');
}
function validateRule(type, params, { legacy = false } = {}) {
  if (!RULE_TYPES[type]) throw M.err('BAD_RULE', 'unknown rule type');
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw M.err('BAD_RULE', 'params must be an object');
  RULE_TYPES[type](params);
  if (type === 'REGISTRATION' && !legacy) {   // owner decision 14 Nov: registration is 100% Standard and gives no points
    if (params.standard_bps !== 10000 || params.reserve_bps !== 0 || params.reward_points !== 0) throw M.err('BAD_RULE', 'registration must be 100% Standard with no reward points');
  }
}
// Release gates: a feature that moves real money may not be switched on in production until its checklist is approved in writing.
const GATES = {
  PURCHASED_POINTS: ['accounting_design_approved_by_owner', 'liability_and_commission_reconciliation_verified', 'payment_provider_verified', 'tests_passed_on_postgresql', 'legal_and_operational_review_done'],
  REFERRAL_BONUS: ['funding_source_confirmed', 'shortfall_policy_approved', 'reconciliation_verified', 'tests_passed_on_postgresql'],
  GIVING_PAYOUTS: ['payout_bank_account_verified', 'payout_process_approved', 'reconciliation_verified', 'tests_passed_on_postgresql'],
  CAMPAIGNS: ['sponsor_budget_accounting_approved', 'payout_bank_account_verified', 'verification_method_approved', 'tests_passed_on_postgresql']
};
const SEED_RULES = [
  ['MONTHLY', { standard_bps: 7000, af_bps: 2500, reserve_bps: 500 }, 'approved monthly split 70 / 25 / 5', 0],
  ['REGISTRATION', { standard_bps: 9000, reserve_bps: 1000, reward_points: 10 }, 'LEGACY rule used before the 14 Nov owner decision; kept so earlier payments stay explainable', 1],
  ['POINT_VALUE', { minor_per_point: 100 }, '1 point = 1 ETB (owner approved 15 Nov)', 0],
  ['POINT_COMMISSION', { commission_bps: 1000, reward_share_bps: 0, edir_badge_share_bps: 10000 }, 'approved 90/10 purchase allocation: 90% points, 10% entirely to Edir & Badge (owner decision, December 2026; replaces the 50/50 split of 14-15 Nov)', 0],
  ['WITHDRAWAL_FEE', { fee_bps: 500, basis: 'DEDUCTED_FROM_REQUEST' }, 'initial 5% withdrawal service fee (owner); the calculation basis is configurable and DEDUCTED_FROM_REQUEST is the development default pending owner confirmation', 0],
  ['MARKETPLACE_COMMISSION', { commission_bps: 1000 }, 'owner confirmed 20 Nov: Givana earns 10% commission on products sold through the Sponsor Marketplace, only when the product is sold', 0],
  ['NETWORK_REWARD', { level1_bps: 500, level2_bps: 300, level3_bps: 100, monthly_cap_points: 5000 }, 'owner confirmed 20 Nov: 5% / 3% / 1% of Givana\'s eligible commission (9% in total), previously approved monthly cap of 5,000 points', 0],
  ['TRANSFER_FEE', { fee_bps: 1000, min_points: 20 }, 'owner approved: 10% transfer fee rounded up, minimum 20 points; deducted from the recipient and paid 100% to the Edir & Badge Account (owner decision 16 Dec 2026; 5% to NPMI before)', 0]
];

async function makeFoundation({ get, all, run, tx, err, clock, audit, authorize, actorId, cfg, db }) {
  // Older databases created the rule table before NETWORK_REWARD existed; rebuild it once, keeping every row and id (SQLite cannot alter a CHECK).
  const old = db.dialect === 'postgres' ? null : await get("SELECT sql FROM sqlite_master WHERE type='table' AND name='allocation_rules'");
  if (old && !old.sql.includes('NETWORK_REWARD')) {
    // One transaction, so a failure leaves the old table untouched. legacy_alter_table keeps other tables' references pointing at the NAME allocation_rules
    // (without it SQLite rewrites them to allocation_rules_old, which is then dropped and breaks every table that references a rule).
    db.exec('PRAGMA foreign_keys=OFF'); db.exec('PRAGMA legacy_alter_table=ON');
    try {
      db.exec('BEGIN'); db.exec('DROP TRIGGER IF EXISTS rules_no_update'); db.exec('DROP TRIGGER IF EXISTS rules_no_delete'); db.exec('ALTER TABLE allocation_rules RENAME TO allocation_rules_old');
      db.exec(SCHEMA.match(/CREATE TABLE IF NOT EXISTS allocation_rules \([\s\S]*?\n\);/)[0]); db.exec('INSERT INTO allocation_rules SELECT * FROM allocation_rules_old'); db.exec('DROP TABLE allocation_rules_old');
      for (const t of ['rules_no_update', 'rules_no_delete']) db.exec(SCHEMA.match(new RegExp('CREATE TRIGGER IF NOT EXISTS ' + t + '[^\\n]*'))[0]);   // the rebuild drops them; they must come back or rule versions would stop being append-only
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
    finally { db.exec('PRAGMA legacy_alter_table=OFF'); db.exec('PRAGMA foreign_keys=ON'); }
  }
  const now = () => clock();
  // ---------- registry and balances ----------
  async function registerAccount({ code, label, grp, kind, mayGoNegative = 0, homeBank = null }) {
    await run('INSERT OR IGNORE INTO ledger_accounts(code,label,grp,kind,home_bank,may_go_negative,created_ms) VALUES (?,?,?,?,?,?,?)', code, label, grp, kind, homeBank, mayGoNegative ? 1 : 0, now());
    await run('INSERT OR IGNORE INTO ledger_balances(account,balance_minor) VALUES (?,0)', code);
  }
  for (const [code, label, grp, kind, neg] of SEED_ACCOUNTS) await registerAccount({ code, label, grp, kind, mayGoNegative: neg });

  // plan(): validate every line BEFORE anything is written, so a refused posting leaves no partial rows.
  async function plan(event, entries) {
    const delta = new Map();
    for (const e of entries) { if (e.amount === 0) continue; delta.set(e.account, (delta.get(e.account) || 0) + e.amount); }
    for (const [account, d] of delta) {
      const a = await get('SELECT may_go_negative FROM ledger_accounts WHERE code=?', account);
      if (!a) throw err('UNKNOWN_ACCOUNT', account);
      if (!a.may_go_negative) {
        const b = (await get('SELECT balance_minor FROM ledger_balances WHERE account=?', account)) || { balance_minor: 0 };
        if (b.balance_minor + d < 0) throw err('INSUFFICIENT_FUNDS', `${account} would go negative (event ${event})`);
      }
    }
    return delta;
  }
  // Non-throwing funds check for callers that must choose between paying now and holding or refusing. It writes nothing.
  async function canPost(event, entries) {
    try { await plan(event, entries); return true; } catch (e) { if (e.code === 'INSUFFICIENT_FUNDS') return false; throw e; }
  }
  async function commit(delta, event, type, entries, ctx, ts, actor) {
    for (const [account, d] of delta) {
      await run('INSERT INTO ledger_balances(account,balance_minor) VALUES (?,?) ON CONFLICT(account) DO UPDATE SET balance_minor = ledger_balances.balance_minor + excluded.balance_minor', account, d);
    }
    const lines = entries.filter(e => e.amount !== 0), neg = lines.filter(e => e.amount < 0), pos = lines.filter(e => e.amount > 0);
    const top = arr => arr.slice().sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))[0];
    await run('INSERT INTO finance_transactions(event,type,primary_source,primary_destination,total_minor,line_count,member,period,actor,reverses_event,ts_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      event, ctx.txnType || type, neg.length ? top(neg).account : null, pos.length ? top(pos).account : null, pos.reduce((a, e) => a + e.amount, 0), lines.length,
      ctx.member || null, ctx.period || null, actor, ctx.reverses || null, ts);
  }
  // One-time catch-up for ledger rows written before the foundation existed (posted rows are never touched).
  async function backfill() {
    for (const r of await all('SELECT account, SUM(amount_minor) s FROM ledger GROUP BY account')) {
      if (!(await get('SELECT 1 x FROM ledger_accounts WHERE code=?', r.account))) continue;   // reconcile will flag unregistered accounts
      await run('INSERT OR IGNORE INTO ledger_balances(account,balance_minor) VALUES (?,?)', r.account, r.s);
    }
    for (const ev of await all('SELECT DISTINCT event FROM ledger WHERE event NOT IN (SELECT event FROM finance_transactions)')) {
      const lines = await all('SELECT * FROM ledger WHERE event=? ORDER BY id', ev.event);
      const neg = lines.filter(l => l.amount_minor < 0), pos = lines.filter(l => l.amount_minor > 0);
      const top = arr => arr.slice().sort((a, b) => Math.abs(b.amount_minor) - Math.abs(a.amount_minor))[0];
      await run('INSERT INTO finance_transactions(event,type,primary_source,primary_destination,total_minor,line_count,member,period,actor,ts_ms) VALUES (?,?,?,?,?,?,?,?,?,?)',
        ev.event, lines[0].type, neg.length ? top(neg).account : null, pos.length ? top(pos).account : null, pos.reduce((a, l) => a + l.amount_minor, 0), lines.length, lines[0].member, lines[0].period, lines[0].actor, lines[0].ts_ms);
    }
  }
  async function accountsOverview(actor) {
    authorize(actor, 'ADMIN');
    const rows = await all('SELECT a.code, a.label, a.grp, a.kind, a.home_bank, a.may_go_negative, COALESCE(b.balance_minor,0) balance_minor FROM ledger_accounts a LEFT JOIN ledger_balances b ON b.account=a.code ORDER BY a.grp, a.code');
    // A liability or obligation is never available money; only POOL and INCOME balances can be "available".
    return rows.map(r => ({ ...r, balance: M.fmt(r.balance_minor), availableMinor: ['POOL', 'INCOME'].includes(r.kind) ? r.balance_minor : 0 }));
  }

  // ---------- bank accounts (cash location). Only the last 4 digits are stored; full numbers never enter this database. ----------
  async function createBankAccount({ code, label, type, bankName, last4 }, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (!/^[A-Z][A-Z0-9_]{2,40}$/.test(code || '') || !label) throw err('BAD_REQUEST', 'code (A-Z, 0-9, _) and label required');
    if (last4 != null && !/^\d{4}$/.test(String(last4))) throw err('BAD_REQUEST', 'last4 must be exactly 4 digits');
    return await tx(async () => {
      try { await run('INSERT INTO bank_accounts(code,label,type,bank_name,account_last4,created_ms) VALUES (?,?,?,?,?,?)', code, label, type, bankName || null, last4 == null ? null : String(last4), now()); }
      catch (e) { if (/UNIQUE|CHECK/i.test(String(e.message))) throw err('BAD_REQUEST', 'duplicate code or invalid type'); throw e; }
      await audit(actor, 'BANK_ACCOUNT_CREATED', code, { type, bankName }); return { code };
    });
  }
  async function setAccountHome(accountCode, bankCode, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (!(await get('SELECT 1 x FROM ledger_accounts WHERE code=?', accountCode))) throw err('NOT_FOUND', 'ledger account');
    if (bankCode && !(await get('SELECT 1 x FROM bank_accounts WHERE code=? AND active=1', bankCode))) throw err('NOT_FOUND', 'bank account');
    await tx(async () => { await run('UPDATE ledger_accounts SET home_bank=? WHERE code=?', bankCode || null, accountCode); await audit(actor, 'ACCOUNT_HOME_BANK_SET', accountCode, { bankCode }); });
    return true;
  }
  const bankAccounts = async actor => { authorize(actor, 'ADMIN'); return await all('SELECT * FROM bank_accounts ORDER BY code'); };

  // ---------- versioned rules ----------
  const parse = r => r && ({ id: r.id, type: r.rule_type, version: r.version, params: JSON.parse(r.params), effectiveMs: r.effective_ms, legacy: !!r.legacy });
  async function activeRule(type, ts = now()) {
    return parse(await get('SELECT r.*, a.effective_ms FROM allocation_rules r JOIN rule_approvals a ON a.rule_id=r.id WHERE r.rule_type=? AND a.effective_ms<=? ORDER BY a.effective_ms DESC, r.id DESC LIMIT 1', type, ts));
  }
  async function proposeRule({ type, params, effectiveFromMs, reason }, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (!reason || String(reason).trim().length < 5) throw err('REASON_REQUIRED', 'a reason of at least 5 characters is required');
    validateRule(type, params);
    const t0 = now(), eff = effectiveFromMs == null ? t0 : effectiveFromMs;   // one clock reading, so a default of "now" can never be judged "in the past" a millisecond later
    if (!Number.isSafeInteger(eff) || eff < t0) throw err('BAD_RULE', 'a rule cannot take effect in the past');
    return await tx(async () => {
      const v = ((await get('SELECT COALESCE(MAX(version),0) v FROM allocation_rules WHERE rule_type=?', type)).v) + 1;
      const r = await run('INSERT INTO allocation_rules(rule_type,version,params,effective_from_ms,proposed_by,reason,created_ms) VALUES (?,?,?,?,?,?,?)', type, v, JSON.stringify(params), eff, actorId(actor), reason, now());
      await audit(actor, 'RULE_PROPOSED', `${type}#${v}`, { params, effectiveFromMs: eff }); return { id: Number(r.lastInsertRowid), type, version: v };
    });
  }
  async function approveRule(ruleId, actor) {
    authorize(actor, 'SUPER_ADMIN');
    return await tx(async () => {
      const r = await get('SELECT * FROM allocation_rules WHERE id=?', ruleId);
      if (!r) throw err('NOT_FOUND', 'rule');
      if (await get('SELECT 1 x FROM rule_approvals WHERE rule_id=?', ruleId)) throw err('ALREADY_APPROVED');
      const self = r.proposed_by === actorId(actor);
      if (self && (await cfg('rule_second_approver_required'))) throw err('SECOND_APPROVER_REQUIRED', 'a different Super Admin must approve this rule');
      const eff = Math.max(r.effective_from_ms, now()), prev = await activeRule(r.rule_type, eff);
      await run('INSERT INTO rule_approvals(rule_id,approved_by,approved_ms,effective_ms,self_approved) VALUES (?,?,?,?,?)', ruleId, actorId(actor), now(), eff, self ? 1 : 0);
      await run('INSERT INTO rate_change_log(ts_ms,rule_type,rule_id,old_params,new_params,actor,reason,effective_ms) VALUES (?,?,?,?,?,?,?,?)', now(), r.rule_type, ruleId, prev ? JSON.stringify(prev.params) : null, r.params, actorId(actor), r.reason, eff);
      await audit(actor, 'RULE_APPROVED', `${r.rule_type}#${r.version}`, { effectiveMs: eff, selfApproved: self });
      return { id: ruleId, type: r.rule_type, version: r.version, effectiveMs: eff };
    });
  }
  async function rulesHistory(actor, type) {
    authorize(actor, 'ADMIN');
    return await all('SELECT r.id, r.rule_type, r.version, r.params, r.effective_from_ms, r.proposed_by, r.reason, r.legacy, a.approved_by, a.approved_ms, a.effective_ms, a.self_approved FROM allocation_rules r LEFT JOIN rule_approvals a ON a.rule_id=r.id' + (type ? ' WHERE r.rule_type=?' : '') + ' ORDER BY r.rule_type, r.version', ...(type ? [type] : []));
  }
  for (const [type, params, reason, legacy] of SEED_RULES) {
    if (await get('SELECT 1 x FROM allocation_rules WHERE rule_type=?', type)) continue;
    validateRule(type, params, { legacy: !!legacy });
    const r = await run('INSERT INTO allocation_rules(rule_type,version,params,effective_from_ms,proposed_by,reason,created_ms,legacy) VALUES (?,?,?,?,?,?,?,?)', type, 1, JSON.stringify(params), 0, 'SYSTEM:', reason, now(), legacy);
    await run('INSERT INTO rule_approvals(rule_id,approved_by,approved_ms,effective_ms,self_approved) VALUES (?,?,?,?,0)', Number(r.lastInsertRowid), 'SYSTEM:', now(), 0);
  }
  // Owner decision 14 Nov 2026: registration is 100% Standard and gives no points. Recorded as version 2; any earlier registration payment
  // (older databases) stays explained by legacy version 1 because version 2 only takes effect after the last one.
  if ((await get("SELECT COUNT(*) c FROM allocation_rules WHERE rule_type='REGISTRATION'")).c === 1) {
    const last = (await get("SELECT COALESCE(MAX(verified_ms),0) m FROM payments WHERE kind='REGISTRATION'")).m, eff = last ? last + 1 : 1;
    const v1 = await get("SELECT * FROM allocation_rules WHERE rule_type='REGISTRATION' AND version=1"), p2 = { standard_bps: 10000, reserve_bps: 0, reward_points: 0 };
    validateRule('REGISTRATION', p2);
    const r = await run('INSERT INTO allocation_rules(rule_type,version,params,effective_from_ms,proposed_by,reason,created_ms) VALUES (?,?,?,?,?,?,?)', 'REGISTRATION', 2, JSON.stringify(p2), eff, 'SYSTEM:', 'Owner decision 14 Nov 2026: registration fee is 100% Standard and generates no points', now());
    await run('INSERT INTO rule_approvals(rule_id,approved_by,approved_ms,effective_ms,self_approved) VALUES (?,?,?,?,0)', Number(r.lastInsertRowid), 'OWNER:decision-2026-11-14', now(), eff);
    await run('INSERT INTO rate_change_log(ts_ms,rule_type,rule_id,old_params,new_params,actor,reason,effective_ms) VALUES (?,?,?,?,?,?,?,?)', now(), 'REGISTRATION', Number(r.lastInsertRowid), v1.params, JSON.stringify(p2), 'OWNER:decision-2026-11-14', 'registration 100% Standard, no points', eff);
  }
  async function approveReleaseGate(name, checklist, note, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (!GATES[name]) throw err('BAD_REQUEST', 'unknown release gate');
    for (const k of GATES[name]) if (!checklist || checklist[k] !== true) throw err('CHECKLIST_INCOMPLETE', `${k} must be confirmed true`);
    return await tx(async () => {
      if (await get('SELECT 1 x FROM release_gates WHERE name=?', name)) throw err('ALREADY_APPROVED');
      await run('INSERT INTO release_gates(name,approved_by,approved_ms,checklist,note) VALUES (?,?,?,?,?)', name, actorId(actor), now(), JSON.stringify(checklist), note || null);
      await audit(actor, 'RELEASE_GATE_APPROVED', name, { checklist }); return { name, approved: true };
    });
  }
  const isReleased = async name => !!(await get('SELECT 1 x FROM release_gates WHERE name=?', name));
  const releaseGates = async actor => { authorize(actor, 'ADMIN'); return Object.fromEntries(await Promise.all(Object.keys(GATES).map(async n => [n, { required: GATES[n], approved: await isReleased(n) }]))); };
  // In production an unapproved gate blocks enabling; elsewhere (sandbox, tests) it never blocks, so features stay testable.
  async function requireGate(name, env) { if (env === 'production' && !(await isReleased(name))) throw err('RELEASE_GATE_NOT_APPROVED', `${name} has not passed its release checklist`); }
  const pointValueMinor = async ts => (await activeRule('POINT_VALUE', ts)).params.minor_per_point;

  async function reconcileChecks(chk) {
    const drift = await all('SELECT l.account, SUM(l.amount_minor) s, COALESCE(b.balance_minor,0) b FROM ledger l LEFT JOIN ledger_balances b ON b.account=l.account GROUP BY l.account, b.balance_minor HAVING SUM(l.amount_minor) <> COALESCE(b.balance_minor,0)');
    chk('Locked balance rows equal the sum of ledger lines for every account', drift.length === 0 && (await get('SELECT COUNT(*) c FROM ledger_balances WHERE balance_minor <> 0 AND account NOT IN (SELECT account FROM ledger)')).c === 0, drift.slice(0, 5));
    chk('Every ledger event has a finance transaction header', (await get('SELECT COUNT(*) c FROM (SELECT DISTINCT event FROM ledger WHERE event NOT IN (SELECT event FROM finance_transactions)) d')).c === 0);
    chk('Header totals equal the ledger lines of their event', (await get('SELECT COUNT(*) c FROM finance_transactions t WHERE t.total_minor <> (SELECT COALESCE(SUM(amount_minor),0) FROM ledger l WHERE l.event=t.event AND l.amount_minor>0)')).c === 0);
    chk('Every ledger account is registered', (await get('SELECT COUNT(DISTINCT account) c FROM ledger WHERE account NOT IN (SELECT code FROM ledger_accounts)')).c === 0);
    chk('No non-negative account is overdrawn', (await get('SELECT COUNT(*) c FROM ledger_balances b JOIN ledger_accounts a ON a.code=b.account WHERE a.may_go_negative=0 AND b.balance_minor<0')).c === 0);
  }
  await backfill();
  return { registerAccount, plan, canPost, commit, backfill, accountsOverview, createBankAccount, setAccountHome, bankAccounts, activeRule, proposeRule, approveRule, rulesHistory, pointValueMinor, reconcileChecks, validateRule, approveReleaseGate, isReleased, releaseGates, requireGate };
}
module.exports = { makeFoundation, SCHEMA, SEED_ACCOUNTS, GATES };
