'use strict';
// Point purchases. A member starts an INTENT on the server; points are credited ONLY when a backend-verified payment event arrives for that intent
// (webhook / provider API), never from the browser. Approved rule: a 10% fee goes to the Standard Account, the rest becomes PURCHASED points that are
// tracked separately as a liability (OBLIG_PURCHASED). 1 point = 1 ETB. Purchased points are the only transferable category (transfers come later).
// Everything here is OFF until a Super Admin enables it. Rounding: points are whole numbers; any sub-1-ETB remainder of the net amount stays in Standard.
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
  fee_bps INTEGER NOT NULL CHECK (fee_bps >= 0 AND fee_bps < 10000),
  points INTEGER NOT NULL CHECK (points > 0),
  liability_minor INTEGER NOT NULL CHECK (liability_minor > 0),
  standard_minor INTEGER NOT NULL CHECK (standard_minor >= 0),
  status TEXT NOT NULL CHECK (status IN ('PENDING','VERIFIED')),
  created_ms INTEGER NOT NULL, verified_ms INTEGER,
  provider TEXT, provider_ref TEXT, wallet_entry_id INTEGER REFERENCES wallet_ledger(id),
  UNIQUE (member, idem_key), UNIQUE (provider, provider_ref),
  CHECK (liability_minor = points * 100), CHECK (liability_minor + standard_minor = gross_minor)
);
CREATE INDEX IF NOT EXISTS ix_purchases_member ON point_purchases(member, status);
CREATE TRIGGER IF NOT EXISTS purchases_no_delete BEFORE DELETE ON point_purchases BEGIN SELECT RAISE(ABORT,'point purchases are never deleted'); END;
`;
const CATEGORY = 'PURCHASED', ACCOUNT = 'OBLIG_PURCHASED';
const DEFAULTS = { enabled: false, fee_bps: 1000 };

async function attachPurchases(engine, wallet) {
  const { db, get, all, run, tx, err, clock, audit, authorize, post } = engine;
  db.exec(SCHEMA);
  for (const [k, v] of Object.entries(DEFAULTS)) await run('INSERT OR IGNORE INTO purchase_config(key,value) VALUES (?,?)', k, JSON.stringify(v));
  const cfg = async k => JSON.parse((await get('SELECT value FROM purchase_config WHERE key=?', k)).value);
  await wallet.registerCategory({ code: CATEGORY, label: 'Purchased points', transferable: 1, spendable: 0 });
  const SYS = { role: 'SYSTEM', id: 'purchases' };

  // ---- settings (Super Admin only; every change is audited) ----
  async function configure(d, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (d.enabled === true) await engine.foundation.requireGate('PURCHASED_POINTS', engine.env);   // production: only after the written release checklist
    if (d.enabled !== undefined && typeof d.enabled !== 'boolean') throw err('BAD_CONFIG', 'enabled must be true or false');
    if (d.feeBps !== undefined && !(Number.isInteger(d.feeBps) && d.feeBps >= 0 && d.feeBps < 10000)) throw err('BAD_CONFIG', 'feeBps must be a whole number from 0 to 9999');
    return await tx(async () => {
      const old = { enabled: await cfg('enabled'), feeBps: await cfg('fee_bps') };
      if (d.enabled !== undefined) await run('UPDATE purchase_config SET value=? WHERE key=?', JSON.stringify(d.enabled), 'enabled');
      if (d.feeBps !== undefined) await run('UPDATE purchase_config SET value=? WHERE key=?', JSON.stringify(d.feeBps), 'fee_bps');
      const now = { enabled: await cfg('enabled'), feeBps: await cfg('fee_bps') };
      await audit(actor, 'PURCHASE_CONFIG_CHANGED', null, { old, now }); return now;
    });
  }
  const settings = async actor => { authorize(actor, 'ADMIN'); return { enabled: await cfg('enabled'), feeBps: await cfg('fee_bps') }; };

  // ---- pricing: whole points only; the fee and any sub-1-ETB remainder stay in Standard ----
  function price(grossMinor, feeBps) {
    if (!Number.isSafeInteger(grossMinor) || grossMinor <= 0) throw err('BAD_AMOUNT', 'amount must be a positive amount of ETB');
    const points = M.mulDivFloor(grossMinor, 10000 - feeBps, 10000 * 100);
    if (points < 1) throw err('BAD_AMOUNT', 'amount is too small to buy at least 1 point after the fee');
    return { grossMinor, feeBps, points, liabilityMinor: points * 100, standardMinor: grossMinor - points * 100 };
  }
  async function quote(amount) { const p = price(M.toMinor(amount), await cfg('fee_bps')); return { ...p, enabled: await cfg('enabled') }; }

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
      const p = price(gross, await cfg('fee_bps')), ref = 'PP-' + crypto.randomBytes(9).toString('hex').toUpperCase();
      const r = await run("INSERT INTO point_purchases(ref,member,idem_key,gross_minor,fee_bps,points,liability_minor,standard_minor,status,created_ms) VALUES (?,?,?,?,?,?,?,?,'PENDING',?)",
        ref, member, idemKey, p.grossMinor, p.feeBps, p.points, p.liabilityMinor, p.standardMinor, clock());
      await audit({ role: 'MEMBER', id: member }, 'PURCHASE_INTENT_CREATED', ref, { gross: gross, points: p.points });
      return view(await get('SELECT * FROM point_purchases WHERE id=?', Number(r.lastInsertRowid)), false);
    });
  }
  const view = (r, duplicate) => ({ id: r.id, ref: r.ref, status: r.status, amount: M.fmt(r.gross_minor), grossMinor: r.gross_minor, feePercent: r.fee_bps / 100, points: r.points, ...(duplicate ? { duplicate: true } : {}) });

  // ---- verified payment (called ONLY from the signature-checked webhook / sandbox route) ----
  const reject = async (e, reason) => {
    await run('INSERT INTO payment_events_rejected(ts_ms,provider,provider_ref,status,reason) VALUES (?,?,?,?,?)', clock(), e.provider || null, e.providerRef || null, e.status || null, 'POINT_PURCHASE:' + reason);
    await audit(SYS, 'PURCHASE_EVENT_REJECTED', e.intentRef || null, { reason, provider: e.provider, providerRef: e.providerRef }); return { credited: false, reason };
  };
  async function ingest(e) {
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
      await post('purchase:' + p.id, 'POINT_PURCHASE', [{ account: 'EXTERNAL', amount: -p.gross_minor }, { account: 'STANDARD', amount: p.standard_minor }, { account: ACCOUNT, amount: p.liability_minor }],
        { member: p.member, period, ts, meta: { provider: e.provider, ref: e.providerRef, intent: p.ref, feeBps: p.fee_bps } });
      const w = await wallet.credit({ member: p.member, category: CATEGORY, amount: p.points, type: 'POINT_PURCHASE', ref: p.ref, idemKey: 'purchase:' + p.id });
      await run("UPDATE point_purchases SET status='VERIFIED', verified_ms=?, provider=?, provider_ref=?, wallet_entry_id=? WHERE id=? AND status='PENDING'", ts, e.provider, e.providerRef, w.entryId, p.id);
      await audit(SYS, 'POINTS_PURCHASED', p.ref, { member: p.member, points: p.points, gross: p.gross_minor });
      return { credited: true, purchaseId: p.id, points: p.points, standardMinor: p.standard_minor };
    });
  }

  // ---- reads ----
  const myPurchases = async member => (await all('SELECT * FROM point_purchases WHERE member=? ORDER BY id DESC LIMIT 200', member)).map(r => ({ ...view(r), verifiedMs: r.verified_ms }));
  async function adminReport(actor) {
    authorize(actor, 'ADMIN');
    const t = await get("SELECT COUNT(*) n, COALESCE(SUM(gross_minor),0) gross, COALESCE(SUM(standard_minor),0) std, COALESCE(SUM(points),0) pts FROM point_purchases WHERE status='VERIFIED'");
    const pend = await get("SELECT COUNT(*) n FROM point_purchases WHERE status='PENDING'");
    return { enabled: await cfg('enabled'), feeBps: await cfg('fee_bps'), verified: t.n, pendingIntents: pend.n, grossMinor: t.gross, standardIncomeMinor: t.std, pointsSold: t.pts, liabilityMinor: await engine.balance(ACCOUNT), outstandingPoints: await wallet.categoryTotal(CATEGORY) };
  }

  // ---- reconciliation: chained, so other modules' checks keep running ----
  const prevIn = engine.sinks.extraInflow; engine.sinks.extraInflow = async () => (prevIn ? await prevIn() : 0) + (await get("SELECT COALESCE(SUM(gross_minor),0) s FROM point_purchases WHERE status='VERIFIED'")).s;   // chained: other modules add their own verified inflow
  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    chk('Purchased points x 100 equals OBLIG_PURCHASED balance', (await wallet.categoryTotal(CATEGORY)) * 100 === (await engine.balance(ACCOUNT)), { points: await wallet.categoryTotal(CATEGORY) });
    chk('OBLIG_PURCHASED is not negative', (await engine.balance(ACCOUNT)) >= 0);
    chk('No negative purchased-point balances', (await get('SELECT COUNT(*) c FROM (SELECT member FROM wallet_ledger WHERE category=? GROUP BY member HAVING SUM(amount)<0)', CATEGORY)).c === 0);
  };
  return { configure, settings, quote, createIntent, ingest, myPurchases, adminReport, CATEGORY, ACCOUNT };
}
module.exports = { attachPurchases, SCHEMA };
