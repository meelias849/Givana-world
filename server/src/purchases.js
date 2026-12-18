'use strict';
// Point purchases (S11 rebuild, owner decisions 14-15 Nov 2026; allocation replaced by the 90/10 decision of December 2026). A member starts an INTENT on the
// server; points are credited ONLY when a backend-verified payment event arrives for that intent (webhook / provider API), never from the browser. 1 point = 1 ETB.
// Money: the buyer's payment is booked in full (EXTERNAL -> ...). 90% becomes whole purchased points: that amount is a LIABILITY (OBLIG_PURCHASED, Reward Account
// group, never income). The other 10% (the COMMISSION) goes 100% to the Edir & Badge Account. Nothing from a purchase is booked to Standard or to the Reward
// Account. A sub-1-ETB remainder that cannot buy a whole point stays with the Edir & Badge share (deterministic: points are rounded down to whole ETB).
// The earlier 50% Reward / 50% Edir split is CANCELLED. Rows written under it are kept as they are (history); new rows have reward_commission_minor = 0.
// Three things stay apart: the BANK account where cash lands (Collection), the LEDGER accounts (commission income vs liability), and the purchase record.
// Everything here is OFF until a Super Admin enables it, and production also needs the PURCHASED_POINTS release gate.
const crypto = require('node:crypto');
const M = require('./money');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS purchase_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS point_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  member TEXT NOT NULL REFERENCES members(member),
  idem_key TEXT NOT NULL,
  gross_minor INTEGER NOT NULL CHECK (gross_minor > 0),
  commission_bps INTEGER NOT NULL CHECK (commission_bps >= 0 AND commission_bps < 10000),
  rule_id INTEGER REFERENCES allocation_rules(id), rule_version INTEGER,
  points INTEGER NOT NULL CHECK (points > 0),
  liability_minor INTEGER NOT NULL CHECK (liability_minor > 0),
  commission_minor INTEGER NOT NULL CHECK (commission_minor >= 0),
  reward_commission_minor INTEGER NOT NULL CHECK (reward_commission_minor >= 0),
  edir_commission_minor INTEGER NOT NULL CHECK (edir_commission_minor >= 0),
  status TEXT NOT NULL CHECK (status IN ('PENDING','VERIFIED')),
  created_ms INTEGER NOT NULL, verified_ms INTEGER,
  provider TEXT, provider_ref TEXT, wallet_entry_id INTEGER REFERENCES wallet_ledger(id),
  UNIQUE (member, idem_key), UNIQUE (provider, provider_ref),
  CHECK (liability_minor = points * 100), CHECK (liability_minor + commission_minor = gross_minor),
  CHECK (reward_commission_minor + edir_commission_minor = commission_minor),
  CHECK (reward_commission_minor = 0 OR reward_commission_minor - edir_commission_minor IN (0, 1))   -- 0 under the 90/10 decision; the 0/1 difference only describes rows written under the cancelled 50/50 split
);
CREATE INDEX IF NOT EXISTS ix_purchases_member ON point_purchases(member, status);
CREATE TRIGGER IF NOT EXISTS purchases_no_delete BEFORE DELETE ON point_purchases BEGIN SELECT RAISE(ABORT,'point purchases are never deleted'); END;
`;
const CATEGORY = 'PURCHASED', ACCOUNT = 'OBLIG_PURCHASED';
const DEFAULTS = { enabled: false };
const REWARD_ACC = 'PURCHASE_COMMISSION_REWARD', EDIR_ACC = 'PURCHASE_COMMISSION_EDIR', COMMISSION_BPS = 1000;   // REWARD_ACC is only read for the history of the cancelled 50/50 split

async function attachPurchases(engine, wallet) {
  const { db, get, all, run, tx, err, clock, audit, authorize, post } = engine;
  // The pre-S11 table kept a single fee for Standard. It never held real money (the feature has been off), so an empty one is rebuilt; a used one is refused.
  const oldT = db.dialect === 'postgres' ? null : await get("SELECT sql FROM sqlite_master WHERE type='table' AND name='point_purchases'");
  const legacyCheck = !!oldT && !oldT.sql.includes('fee_bps') && /reward_commission_minor - edir_commission_minor IN \(0, 1\)\s*\)/.test(oldT.sql) && !/reward_commission_minor = 0 OR/.test(oldT.sql);
  if (legacyCheck) {      // development databases only (production runs on PostgreSQL, migration 003): an empty table is rebuilt with the 90/10 constraint, a used one is refused
    if ((await get('SELECT COUNT(*) c FROM point_purchases')).c > 0) throw err('MIGRATION_REQUIRED', 'point_purchases holds rows with the old 50/50 constraint; an explicit, approved migration is needed');
    db.exec('DROP TRIGGER IF EXISTS purchases_no_delete'); db.exec('DROP TABLE point_purchases');
  }
  if (oldT && oldT.sql.includes('fee_bps')) {
    if ((await get('SELECT COUNT(*) c FROM point_purchases')).c > 0) throw err('MIGRATION_REQUIRED', 'point_purchases holds rows in the pre-S11 layout; an explicit, approved migration is needed');
    db.exec('DROP TRIGGER IF EXISTS purchases_no_delete'); db.exec('DROP TABLE point_purchases');
  }
  db.exec(SCHEMA);
  for (const [k, v] of Object.entries(DEFAULTS)) await run('INSERT OR IGNORE INTO purchase_config(key,value) VALUES (?,?)', k, JSON.stringify(v));
  const cfg = async k => JSON.parse((await get('SELECT value FROM purchase_config WHERE key=?', k)).value);
  await wallet.registerCategory({ code: CATEGORY, label: 'Purchased points', transferable: 1, spendable: 0 });
  const SYS = { role: 'SYSTEM', id: 'purchases' };

  // ---- settings (Super Admin only; every change is audited). The commission is NOT set here: it is the versioned POINT_COMMISSION rule. ----
  async function configure(d, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (d.feeBps !== undefined || d.commissionBps !== undefined) throw err('BAD_CONFIG', 'the commission is a versioned rule: propose and approve a POINT_COMMISSION rule instead');
    if (d.enabled !== undefined && typeof d.enabled !== 'boolean') throw err('BAD_CONFIG', 'enabled must be true or false');
    if (d.enabled === true) await engine.foundation.requireGate('PURCHASED_POINTS', engine.env);   // production: only after the written release checklist
    return await tx(async () => {
      const old = { enabled: await cfg('enabled') };
      if (d.enabled !== undefined) await run('UPDATE purchase_config SET value=? WHERE key=?', JSON.stringify(d.enabled), 'enabled');
      const now = { enabled: await cfg('enabled') };
      await audit(actor, 'PURCHASE_CONFIG_CHANGED', null, { old, now }); return now;
    });
  }
  // The approved allocation is exactly 90% points / 10% Edir & Badge. A rule with any other rate is refused here too, so an old rule row can never change the split.
  const commissionRule = async () => { const r = await engine.foundation.activeRule('POINT_COMMISSION'); if (!r) throw err('NO_COMMISSION_RULE', 'no approved point commission rule'); if (r.params.commission_bps !== COMMISSION_BPS) throw err('COMMISSION_RULE_NOT_90_10', 'the active point commission rule is not the approved 10%; a Super Admin must approve a rule with commission_bps 1000'); return r; };
  const settings = async actor => { authorize(actor, 'ADMIN'); const r = await commissionRule(); return { enabled: await cfg('enabled'), commissionBps: r.params.commission_bps, ruleVersion: r.version, rewardShareBps: 0, edirBadgeShareBps: 10000, pointsShareBps: 10000 - COMMISSION_BPS }; };

  // ---- pricing: whole points only. Points = 90% of the payment, rounded down to whole ETB; everything else is the commission and goes 100% to Edir & Badge. ----
  function price(grossMinor, bps) {
    if (!Number.isSafeInteger(grossMinor) || grossMinor <= 0) throw err('BAD_AMOUNT', 'amount must be a positive amount of ETB');
    const points = Math.floor(M.mulDivFloor(grossMinor, 10000 - bps, 10000) / 100);
    if (points < 1) throw err('BAD_AMOUNT', 'amount is too small to buy at least 1 point after the commission');
    const liabilityMinor = points * 100, commissionMinor = grossMinor - liabilityMinor;
    return { grossMinor, commissionBps: bps, points, liabilityMinor, commissionMinor, rewardCommissionMinor: 0, edirCommissionMinor: commissionMinor };
  }
  async function quote(amount) { const r = await commissionRule(), p = price(M.toMinor(amount), r.params.commission_bps); return { ...p, ruleVersion: r.version, enabled: await cfg('enabled') }; }

  // ---- intent (member side; the member id always comes from the token) ----
  async function createIntent({ member, amount, idemKey }) {
    if (!(await cfg('enabled'))) throw err('FEATURE_DISABLED', 'point purchases are not enabled yet');
    if (typeof idemKey !== 'string' || idemKey.length < 8 || idemKey.length > 100) throw err('BAD_REQUEST', 'idemKey of 8 to 100 characters required');
    const gross = M.toMinor(amount);
    return await tx(async () => {
      const m = await get('SELECT status FROM members WHERE member=?', member);
      if (!m) throw err('NOT_FOUND', 'member not found');
      if (m.status !== 'ACTIVE') throw err('ACCOUNT_NOT_ACTIVE', 'only active members can buy points');
      const dup = await get('SELECT * FROM point_purchases WHERE member=? AND idem_key=?', member, idemKey);
      if (dup) { if (dup.gross_minor !== gross) throw err('IDEMPOTENCY_CONFLICT', 'this key was already used for a different amount'); return view(dup, true); }
      const rule = await commissionRule(), p = price(gross, rule.params.commission_bps), ref = 'PP-' + crypto.randomBytes(9).toString('hex').toUpperCase();
      const r = await run("INSERT INTO point_purchases(ref,member,idem_key,gross_minor,commission_bps,rule_id,rule_version,points,liability_minor,commission_minor,reward_commission_minor,edir_commission_minor,status,created_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'PENDING',?)",
        ref, member, idemKey, p.grossMinor, p.commissionBps, rule.id, rule.version, p.points, p.liabilityMinor, p.commissionMinor, p.rewardCommissionMinor, p.edirCommissionMinor, clock());
      await audit({ role: 'MEMBER', id: member }, 'PURCHASE_INTENT_CREATED', ref, { gross: gross, points: p.points });
      return view(await get('SELECT * FROM point_purchases WHERE id=?', Number(r.lastInsertRowid)), false);
    });
  }
  const view = (r, duplicate) => ({ id: r.id, ref: r.ref, status: r.status, amount: M.fmt(r.gross_minor), grossMinor: r.gross_minor, commissionPercent: r.commission_bps / 100, points: r.points, commission: M.fmt(r.commission_minor), edirBadge: M.fmt(r.edir_commission_minor), edirBadgeMinor: r.edir_commission_minor, ...(duplicate ? { duplicate: true } : {}) });

  // ---- verified payment (called ONLY from the signature-checked webhook / sandbox route) ----
  const reject = async (e, reason) => {
    await run('INSERT INTO payment_events_rejected(ts_ms,provider,provider_ref,status,reason) VALUES (?,?,?,?,?)', clock(), e.provider || null, e.providerRef || null, e.status || null, 'POINT_PURCHASE:' + reason);
    await audit(SYS, 'PURCHASE_EVENT_REJECTED', e.intentRef || null, { reason, provider: e.provider, providerRef: e.providerRef }); return { credited: false, reason };
  };
  async function ingest(e) {
    if (e && e.sandbox && engine.env === 'production') throw err('SANDBOX_NOT_ALLOWED', 'sandbox payments are refused in production');
    if (!e || !e.provider || !e.providerRef) throw err('BAD_EVENT');
    if (e.status !== 'SUCCEEDED') return await reject(e, 'NOT_SUCCEEDED');
    if (e.currency !== 'ETB') return await reject(e, 'CURRENCY_NOT_SUPPORTED');
    if (engine.env === 'production' && !(await engine.cfg('policy_approved_by'))) throw err('POLICY_NOT_APPROVED', 'an authorized administrator must approve the accounting policy first');
    return await tx(async () => {
      const seen = await get('SELECT * FROM point_purchases WHERE provider=? AND provider_ref=?', e.provider, e.providerRef);
      if (seen) return { credited: false, duplicate: true, purchaseId: seen.id };
      const p = e.intentRef ? await get('SELECT * FROM point_purchases WHERE ref=?', String(e.intentRef)) : null;
      if (!p) return await reject(e, 'UNKNOWN_INTENT');
      if (p.status !== 'PENDING') return await reject(e, 'INTENT_ALREADY_PAID');
      if (e.amountMinor !== p.gross_minor) return await reject(e, 'AMOUNT_MISMATCH');
      const ts = clock(), period = M.periodOf(ts);
      await post('purchase:' + p.id, 'POINT_PURCHASE', [{ account: 'EXTERNAL', amount: -p.gross_minor }, ...(p.reward_commission_minor ? [{ account: REWARD_ACC, amount: p.reward_commission_minor }] : []), { account: EDIR_ACC, amount: p.edir_commission_minor }, { account: ACCOUNT, amount: p.liability_minor }],
        { member: p.member, period, ts, meta: { provider: e.provider, ref: e.providerRef, intent: p.ref, commissionBps: p.commission_bps, ruleVersion: p.rule_version, pointsMinor: p.liability_minor, edirBadgeMinor: p.edir_commission_minor } });
      const w = await wallet.credit({ member: p.member, category: CATEGORY, amount: p.points, type: 'POINT_PURCHASE', ref: p.ref, idemKey: 'purchase:' + p.id });
      await run("UPDATE point_purchases SET status='VERIFIED', verified_ms=?, provider=?, provider_ref=?, wallet_entry_id=? WHERE id=? AND status='PENDING'", ts, e.provider, e.providerRef, w.entryId, p.id);
      await audit(SYS, 'POINTS_PURCHASED', p.ref, { member: p.member, points: p.points, gross: p.gross_minor });
      return { credited: true, purchaseId: p.id, points: p.points, commissionMinor: p.commission_minor, edirBadgeMinor: p.edir_commission_minor };
    });
  }

  // ---- reads ----
  const myPurchases = async member => (await all('SELECT * FROM point_purchases WHERE member=? ORDER BY id DESC LIMIT 200', member)).map(r => ({ ...view(r), verifiedMs: r.verified_ms }));
  async function adminReport(actor) {
    authorize(actor, 'ADMIN');
    const t = await get("SELECT COUNT(*) n, COALESCE(SUM(gross_minor),0) gross, COALESCE(SUM(commission_minor),0) com, COALESCE(SUM(reward_commission_minor),0) rcom, COALESCE(SUM(edir_commission_minor),0) ecom, COALESCE(SUM(points),0) pts FROM point_purchases WHERE status='VERIFIED'");
    const pend = await get("SELECT COUNT(*) n FROM point_purchases WHERE status='PENDING'"), r = await commissionRule();
    return { enabled: await cfg('enabled'), commissionBps: r.params.commission_bps, ruleVersion: r.version, verified: t.n, pendingIntents: pend.n, grossMinor: t.gross, commissionMinor: t.com, rewardCommissionMinor: t.rcom, edirCommissionMinor: t.ecom, pointsSold: t.pts, liabilityMinor: await engine.balance(ACCOUNT), outstandingPoints: await wallet.categoryTotal(CATEGORY) };
  }

  // ---- reconciliation: chained, so other modules' checks keep running ----
  const prevIn = engine.sinks.extraInflow; engine.sinks.extraInflow = async () => (prevIn ? await prevIn() : 0) + (await get("SELECT COALESCE(SUM(gross_minor),0) s FROM point_purchases WHERE status='VERIFIED'")).s;   // chained: other modules add their own verified inflow
  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    chk('Purchased points (members + platform-held fees) x 100 equals OBLIG_PURCHASED balance', ((await wallet.categoryTotal(CATEGORY)) + (await wallet.holdingTotal(CATEGORY))) * 100 === (await engine.balance(ACCOUNT)) + (engine.backedPoints ? await engine.backedPoints('PURCHASED') : 0) * 100, { points: await wallet.categoryTotal(CATEGORY), held: await wallet.holdingTotal(CATEGORY) });
    chk('OBLIG_PURCHASED is not negative', (await engine.balance(ACCOUNT)) >= 0);
    const sums = await get("SELECT COALESCE(SUM(reward_commission_minor),0) r, COALESCE(SUM(edir_commission_minor),0) e FROM point_purchases WHERE status='VERIFIED'");
    chk('Purchase commission accounts equal the commissions of verified purchases', (await engine.balance(REWARD_ACC)) === sums.r && (await engine.balance(EDIR_ACC)) === sums.e, sums);
    chk('Every verified purchase gave 90% as points and the whole commission to Edir & Badge (rows from the cancelled 50/50 split are kept as history)', (await get("SELECT COUNT(*) c FROM point_purchases WHERE status='VERIFIED' AND (reward_commission_minor + edir_commission_minor <> commission_minor OR (reward_commission_minor <> 0 AND reward_commission_minor - edir_commission_minor NOT IN (0,1)))")).c === 0);
    chk('Purchases made at 10% give exactly the whole-ETB share of 90% as points', (await get("SELECT COUNT(*) c FROM point_purchases WHERE status='VERIFIED' AND commission_bps=1000 AND reward_commission_minor=0 AND points <> (gross_minor * 9000 / 10000) / 100")).c === 0);
    chk('Point purchases never post to Standard', (await get("SELECT COUNT(*) c FROM ledger WHERE type='POINT_PURCHASE' AND account='STANDARD'")).c === 0);
    chk('No negative purchased-point balances', (await get('SELECT COUNT(*) c FROM (SELECT member FROM wallet_ledger WHERE category=? GROUP BY member HAVING SUM(amount)<0) neg', CATEGORY)).c === 0);
  };
  return { configure, settings, quote, createIntent, ingest, myPurchases, adminReport, CATEGORY, ACCOUNT };
}
module.exports = { attachPurchases, SCHEMA };
