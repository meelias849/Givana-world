'use strict';
// Sponsor Marketplace sales and Network Points (S14, owner decisions 20 Nov 2026).
// A sale is recorded ONLY from a backend-verified, SUCCEEDED payment event for a product that was actually sold. Givana's commission is the versioned
// MARKETPLACE_COMMISSION rule (10%). Network Points come ONLY from that commission, never from the product price, registration fees or membership fees:
// level 1 / 2 / 3 = the buyer's referrer chain (qualified referrals only), 5% / 3% / 1% of the commission (NETWORK_REWARD rule), whole points (1 point = 1 ETB, rounded down).
// A level's share goes to Givana's Standard Account instead (owner decision) when there is no upline, the upline has not paid this month's contribution (server-verified,
// at or before the sale), the member's monthly cap (5,000 points) is used up, or the share is under 1 point. Credited points are backed by cash set aside from the commission in
// OBLIG_NETWORK, so Network Points never create an unfunded liability. They may be transferred or gifted (owner decision, Dec 2026) but are not spendable or withdrawable until separate rules are approved
// (PENDING_APPROVAL). Network Point Monthly Income stays disabled. Refunds and reversals of marketplace sales are PENDING_APPROVAL and refused. Duplicate events never reward twice.
const crypto = require('crypto'), M = require('./money');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS marketplace_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS marketplace_sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, provider TEXT NOT NULL, provider_ref TEXT NOT NULL,
  sponsor TEXT NOT NULL, product_ref TEXT NOT NULL, buyer TEXT NOT NULL REFERENCES members(member),
  price_minor INTEGER NOT NULL CHECK (price_minor > 0), commission_bps INTEGER NOT NULL, commission_minor INTEGER NOT NULL CHECK (commission_minor >= 0),
  rule_id INTEGER REFERENCES allocation_rules(id), rule_version INTEGER, network_rule_id INTEGER REFERENCES allocation_rules(id), network_rule_version INTEGER,
  network_liability_minor INTEGER NOT NULL CHECK (network_liability_minor >= 0), standard_minor INTEGER NOT NULL CHECK (standard_minor >= 0),
  status TEXT NOT NULL CHECK (status = 'SOLD'), period TEXT NOT NULL, sold_ms INTEGER NOT NULL,
  UNIQUE (provider, provider_ref), CHECK (commission_minor = network_liability_minor + standard_minor)
);
CREATE INDEX IF NOT EXISTS ix_marketplace_sales_buyer ON marketplace_sales(buyer);
CREATE TABLE IF NOT EXISTS network_rewards (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sale_id INTEGER NOT NULL REFERENCES marketplace_sales(id), level INTEGER NOT NULL CHECK (level IN (1,2,3)),
  recipient TEXT REFERENCES members(member), bps INTEGER NOT NULL, share_minor INTEGER NOT NULL CHECK (share_minor >= 0), cap_points INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('CREDITED','NO_UPLINE','NOT_ELIGIBLE','CAP_REACHED','BELOW_ONE_POINT')),
  points INTEGER NOT NULL CHECK (points >= 0), liability_minor INTEGER NOT NULL CHECK (liability_minor = points * 100), to_standard_minor INTEGER NOT NULL CHECK (to_standard_minor >= 0),
  wallet_entry_id INTEGER REFERENCES wallet_ledger(id), created_ms INTEGER NOT NULL,
  UNIQUE (sale_id, level), CHECK (share_minor = liability_minor + to_standard_minor),
  CHECK ((outcome = 'CREDITED') = (points > 0)), CHECK ((points > 0) = (wallet_entry_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ix_network_rewards_recipient ON network_rewards(recipient, created_ms);
CREATE TRIGGER IF NOT EXISTS sales_no_update BEFORE UPDATE ON marketplace_sales BEGIN SELECT RAISE(ABORT,'marketplace sales are append-only'); END;
CREATE TRIGGER IF NOT EXISTS sales_no_delete BEFORE DELETE ON marketplace_sales BEGIN SELECT RAISE(ABORT,'marketplace sales are append-only'); END;
CREATE TRIGGER IF NOT EXISTS netrew_no_update BEFORE UPDATE ON network_rewards BEGIN SELECT RAISE(ABORT,'network rewards are append-only'); END;
CREATE TRIGGER IF NOT EXISTS netrew_no_delete BEFORE DELETE ON network_rewards BEGIN SELECT RAISE(ABORT,'network rewards are append-only'); END;
`;
const CATEGORY = 'NETWORK', ACCOUNT = 'OBLIG_NETWORK', SYS = { role: 'SYSTEM', id: 'marketplace' };
const monthStart = period => { const [y, m] = period.split('-').map(Number); return Date.UTC(y, m - 1, 1); };

async function attachMarketplace(engine, wallet) {
  const { db, get, all, run, tx, err, clock, audit, authorize, post } = engine;
  db.exec(SCHEMA);
  await run("INSERT OR IGNORE INTO marketplace_config(key,value) VALUES ('enabled','false')");
  await wallet.registerCategory({ code: CATEGORY, label: 'Network points', transferable: 1, spendable: 0 });   // may be transferred or gifted (owner decision, Dec 2026); withdrawal, conversion and spending: PENDING_APPROVAL
  const enabled = async () => JSON.parse((await get("SELECT value FROM marketplace_config WHERE key='enabled'")).value);
  const rule = async type => { const r = await engine.foundation.activeRule(type); if (!r) throw err('NO_RULE', 'no approved ' + type + ' rule'); return r; };

  async function configure(d, actor) {
    authorize(actor, 'SUPER_ADMIN'); if (typeof d.enabled !== 'boolean') throw err('BAD_CONFIG', 'enabled must be true or false');
    return await tx(async () => { const old = { enabled: await enabled() }; await run("UPDATE marketplace_config SET value=? WHERE key='enabled'", JSON.stringify(d.enabled)); await audit(actor, 'MARKETPLACE_CONFIG_CHANGED', null, { old, now: { enabled: d.enabled } }); return { enabled: d.enabled }; });
  }
  async function reject(e, reason) { await audit(SYS, 'MARKETPLACE_EVENT_REJECTED', String(e.providerRef || ''), { reason, provider: e.provider }); return { recorded: false, reason }; }
  // The upline of a member: their qualified referrer, up to `levels` steps. A member can never appear twice (guards against a loop in bad data).
  async function upline(member, levels) {
    const out = [], seen = new Set([member]); let cur = member;
    for (let i = 0; i < levels; i++) {
      const r = await get("SELECT referrer FROM referrals WHERE referred=? AND status='QUALIFIED'", cur);
      if (!r || seen.has(r.referrer)) { out.push(null); cur = null; break; }
      out.push(r.referrer); seen.add(r.referrer); cur = r.referrer;
    }
    while (out.length < levels) out.push(null);
    return out;
  }
  const paidThisMonth = async (member, period, ts) => !!(await get("SELECT 1 x FROM payments WHERE member=? AND kind='MONTHLY' AND status='VERIFIED' AND period=? AND verified_ms<=? LIMIT 1", member, period, ts));
  const earnedInMonth = async (member, period) => (await get("SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE member=? AND category=? AND type='NETWORK_REWARD' AND ts_ms>=? AND ts_ms<?", member, CATEGORY, monthStart(period), M.firstOfNextMonthMs(period))).s;

  async function ingestSale(e) {
    if (e && e.sandbox && engine.env === 'production') throw err('SANDBOX_NOT_ALLOWED', 'sandbox payments are refused in production');
    if (!e || !e.provider || !e.providerRef) throw err('BAD_EVENT');
    if (!(await enabled())) throw err('FEATURE_DISABLED', 'the Sponsor Marketplace is not enabled');
    if (e.status !== 'SUCCEEDED') return await reject(e, 'NOT_SOLD');                          // commission is earned only when the product is actually sold
    if (e.currency !== 'ETB') return await reject(e, 'CURRENCY_NOT_SUPPORTED');
    if (!Number.isSafeInteger(e.amountMinor) || e.amountMinor <= 0) return await reject(e, 'BAD_AMOUNT');
    const sponsor = String(e.sponsor || '').trim(), product = String(e.productRef || '').trim();
    if (!sponsor || sponsor.length > 80 || !product || product.length > 80) return await reject(e, 'MISSING_SPONSOR_OR_PRODUCT');
    if (engine.env === 'production' && !(await engine.cfg('policy_approved_by'))) throw err('POLICY_NOT_APPROVED', 'an authorized administrator must approve the accounting policy first');
    return await tx(async () => {
      const seen = await get('SELECT id, ref FROM marketplace_sales WHERE provider=? AND provider_ref=?', e.provider, e.providerRef);
      if (seen) return { recorded: false, duplicate: true, saleRef: seen.ref };
      if (!e.member || !(await get('SELECT 1 x FROM members WHERE member=?', e.member))) return await reject(e, 'BUYER_NOT_A_MEMBER');
      const comm = await rule('MARKETPLACE_COMMISSION'), net = await rule('NETWORK_REWARD'), ts = clock(), period = M.periodOf(ts);
      const commission = M.mulDivFloor(e.amountMinor, comm.params.commission_bps, 10000), ref = 'MS-' + crypto.randomBytes(6).toString('hex').toUpperCase();
      const bpsOf = [net.params.level1_bps, net.params.level2_bps, net.params.level3_bps], chain = await upline(e.member, 3), cap = net.params.monthly_cap_points, rows = [];
      const grantedNow = new Map();                                                                      // a member can appear at two levels in one sale only if the data is odd; never exceed the cap
      let liability = 0;
      for (let i = 0; i < 3; i++) {
        const share = M.mulDivFloor(commission, bpsOf[i], 10000), who = chain[i]; let outcome, points = 0;
        if (!who) outcome = 'NO_UPLINE';
        else if (!(await paidThisMonth(who, period, ts))) outcome = 'NOT_ELIGIBLE';                      // monthly contribution is required; kept apart from the Edir six-month rule
        else {
          const want = Math.floor(share / 100), room = Math.max(0, cap - (await earnedInMonth(who, period)) - (grantedNow.get(who) || 0));
          points = Math.min(want, room); outcome = points > 0 ? 'CREDITED' : (want > 0 ? 'CAP_REACHED' : 'BELOW_ONE_POINT');
        }
        if (points > 0) grantedNow.set(who, (grantedNow.get(who) || 0) + points);
        rows.push({ level: i + 1, recipient: who || null, bps: bpsOf[i], share, outcome, points });
        liability += points * 100;
      }
      const standard = commission - liability;
      const saleId = Number((await run('INSERT INTO marketplace_sales(ref,provider,provider_ref,sponsor,product_ref,buyer,price_minor,commission_bps,commission_minor,rule_id,rule_version,network_rule_id,network_rule_version,network_liability_minor,standard_minor,status,period,sold_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ref, e.provider, e.providerRef, sponsor, product, e.member, e.amountMinor, comm.params.commission_bps, commission, comm.id, comm.version, net.id, net.version, liability, standard, 'SOLD', period, ts)).lastInsertRowid);
      if (commission > 0) await post('sale:' + saleId, 'MARKETPLACE_SALE', [{ account: 'EXTERNAL', amount: -commission }, { account: ACCOUNT, amount: liability }, { account: 'STANDARD', amount: standard }].filter(x => x.amount !== 0),
        { member: e.member, period, ts, meta: { provider: e.provider, ref: e.providerRef, sale: ref, commissionBps: comm.params.commission_bps, ruleVersion: comm.version, networkRuleVersion: net.version } });
      for (const r of rows) {
        let walletId = null;
        if (r.points > 0) walletId = (await wallet.credit({ member: r.recipient, category: CATEGORY, amount: r.points, type: 'NETWORK_REWARD', ref, idemKey: `netreward:${saleId}:L${r.level}` })).entryId;
        await run('INSERT INTO network_rewards(sale_id,level,recipient,bps,share_minor,cap_points,outcome,points,liability_minor,to_standard_minor,wallet_entry_id,created_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          saleId, r.level, r.recipient, r.bps, r.share, cap, r.outcome, r.points, r.points * 100, r.share - r.points * 100, walletId, ts);
      }
      await audit(SYS, 'MARKETPLACE_SALE_RECORDED', ref, { buyer: e.member, price: e.amountMinor, commission, networkPoints: liability / 100 });
      return { recorded: true, duplicate: false, saleRef: ref, commissionMinor: commission, networkPoints: liability / 100, standardMinor: standard, levels: rows.map(r => ({ level: r.level, outcome: r.outcome, points: r.points })) };
    });
  }
  // Refunds, returns and cancellations of a sold product are not approved yet: refused, never guessed.
  const reverseSale = async () => { throw err('REFUND_RULE_PENDING', 'reversing a marketplace sale is PENDING_APPROVAL'); };

  async function myNetwork(actor) {
    if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN');
    const net = await rule('NETWORK_REWARD'), period = M.periodOf(clock()), earned = await earnedInMonth(actor.id, period);
    const recent = await all("SELECT created_ms \"createdMs\", level, points FROM network_rewards WHERE recipient=? AND points>0 ORDER BY id DESC LIMIT 50", actor.id);   // only what the member earned: never who bought what
    return { period, monthlyCapPoints: net.params.monthly_cap_points, earnedThisMonth: earned, remainingThisMonth: Math.max(0, net.params.monthly_cap_points - earned), totalPoints: await wallet.balance(actor.id, CATEGORY), recent, transferable: true, withdrawable: false, spendable: false, monthlyIncomeEnabled: false };
  }
  async function adminReport(actor) {
    authorize(actor, 'ADMIN');
    const s = await get('SELECT COUNT(*) n, COALESCE(SUM(price_minor),0) price, COALESCE(SUM(commission_minor),0) com, COALESCE(SUM(network_liability_minor),0) liab, COALESCE(SUM(standard_minor),0) std FROM marketplace_sales');
    const o = await all('SELECT outcome, COUNT(*) n, COALESCE(SUM(to_standard_minor),0) std FROM network_rewards GROUP BY outcome ORDER BY outcome');
    return { enabled: await enabled(), sales: s.n, priceMinor: s.price, commissionMinor: s.com, networkLiabilityMinor: s.liab, standardMinor: s.std, networkPointsOutstanding: await wallet.categoryTotal(CATEGORY), outcomes: o, monthlyIncomeEnabled: false };
  }

  const prevIn = engine.sinks.extraInflow; engine.sinks.extraInflow = async () => (prevIn ? await prevIn() : 0) + (await get('SELECT COALESCE(SUM(commission_minor),0) s FROM marketplace_sales')).s;   // only Givana's commission enters the books, never the product price
  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    const out = await wallet.categoryTotal(CATEGORY), liab = await engine.balance(ACCOUNT);
    chk('Network Points x 100 equal the OBLIG_NETWORK liability (no unfunded points)', out * 100 === liab + (engine.backedPoints ? await engine.backedPoints('NETWORK') : 0) * 100, { points: out, liabilityMinor: liab });
    chk('Every marketplace sale adds up (commission = network liability + Standard; rewards equal the sale)', (await get('SELECT COUNT(*) c FROM marketplace_sales s WHERE s.network_liability_minor <> COALESCE((SELECT SUM(liability_minor) FROM network_rewards WHERE sale_id=s.id),0) OR (SELECT COUNT(*) FROM network_rewards WHERE sale_id=s.id) <> 3')).c === 0);
    chk('Network rewards never exceed the monthly cap stored with them', await (async () => { const tot = new Map(); for (const r of await all('SELECT recipient, created_ms, points, cap_points FROM network_rewards WHERE points>0')) { const k = r.recipient + '|' + new Date(r.created_ms).toISOString().slice(0, 7), c = tot.get(k) || { p: 0, cap: 0 }; c.p += r.points; c.cap = Math.max(c.cap, r.cap_points); tot.set(k, c); } return [...tot.values()].filter(c => c.p > c.cap).length === 0; })());
    chk('Network Points are never spendable (rule PENDING_APPROVAL); transfer and gift follow the shared transfer rules', (await get("SELECT COUNT(*) c FROM point_categories WHERE code=? AND spendable<>0", CATEGORY)).c === 0);
    chk('Every sale with a commission is in the ledger exactly once', (await get("SELECT COUNT(*) c FROM marketplace_sales s WHERE s.commission_minor > 0 AND (SELECT COUNT(*) FROM ledger WHERE event='sale:'||s.id AND account='EXTERNAL') <> 1")).c === 0);
  };
  return { configure, ingestSale, reverseSale, myNetwork, adminReport, CATEGORY, ACCOUNT };
}
module.exports = { attachMarketplace, SCHEMA };
