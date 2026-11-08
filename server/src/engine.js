'use strict';
const { DatabaseSync } = require('node:sqlite');
const { SCHEMA } = require('./schema');
const M = require('./money');
const { err } = M;

const DEFAULTS = {
  reg_reserve_bps: 1000,        // 10% of registration fee -> Participation Reserve (approved)
  monthly_af_bps: 2500,         // 25% of monthly contribution -> A-F pool
  monthly_reserve_bps: 500,     // 5% of monthly contribution -> Participation Reserve
  reg_reward_points: 10,        // one-time registration reward (approved: 10, was 50)
  donation_block_minor: 10000,  // 100 ETB block
  donation_points_per_block: 1, // 1 point per COMPLETED block only
  weights: { A: 6, B: 5, C: 4, D: 3, E: 2, F: 1 },
  policy_approved_by: null,
  // 30% Mandatory Giving rule. Everything is OFF until a SUPER_ADMIN switches it on; legacy A-F behaviour is untouched while off.
  giving_rule_enabled: false,   // when true, NEW reveals create PENDING_DECISION rewards instead of spendable points
  giving_rate_approved_by: null, // 1 point = 1 ETB (owner approved); the name of the person who recorded that approval
  giving_payouts_enabled: false  // real ETB support payments stay blocked until this is true
};
const ROLE_RANK = { MEMBER: 1, SPONSOR: 1, CHARITY_PARTNER: 1, ADMIN: 2, SUPER_ADMIN: 3, SYSTEM: 4 };

function createEngine({ path = ':memory:', clock = Date.now, env = 'sandbox' } = {}) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  const get = (sql, ...p) => db.prepare(sql).get(...p);
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);

  // ---------- transactions (nested calls join the outer one) ----------
  let depth = 0;
  function tx(fn) {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE'); depth++;
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
    finally { depth--; }
  }

  // Extension points used by the giving module (all inert unless attachGiving was called and the rule is enabled).
  const sinks = { afReward: null, pendingAfPoints: () => 0, extraChecks: null };
  const hooks = [];   // modules (benefits) subscribe to verified payments; they run inside the same DB transaction
  // ---------- config ----------
  for (const [k, v] of Object.entries(DEFAULTS)) run('INSERT OR IGNORE INTO config(key,value) VALUES (?,?)', k, JSON.stringify(v));
  const cfg = k => JSON.parse(get('SELECT value FROM config WHERE key=?', k).value);

  // ---------- authorization ----------
  function authorize(actor, minRole) {
    const rank = actor && ROLE_RANK[actor.role];
    if (!rank || rank < ROLE_RANK[minRole]) throw err('FORBIDDEN', 'not permitted');
    return actor;
  }
  const actorId = a => (a ? `${a.role}:${a.id || ''}` : 'SYSTEM:');
  const audit = (actor, action, ref, meta) =>
    run('INSERT INTO audit(ts_ms,actor,action,ref,meta) VALUES (?,?,?,?,?)', clock(), actorId(actor), action, ref == null ? null : String(ref), meta ? JSON.stringify(meta) : null);

  function setConfig(key, value, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (!(key in DEFAULTS)) throw err('UNKNOWN_CONFIG');
    const bad = m => { throw err('BAD_CONFIG', m); };
    if (key.endsWith('_bps') && !(Number.isInteger(value) && value >= 0 && value <= 10000)) bad('bps must be an integer 0..10000');
    if (['reg_reward_points', 'donation_block_minor', 'donation_points_per_block'].includes(key) && !(Number.isInteger(value) && value >= 0)) bad('must be a non-negative integer');
    if (['giving_rule_enabled', 'giving_payouts_enabled'].includes(key) && typeof value !== 'boolean') bad('must be true or false');
    if (key === 'giving_rate_approved_by' && !(value === null || (typeof value === 'string' && value.trim()))) bad('must be a name or null');
    if (key === 'weights') { for (const [l] of M.LEVELS) if (!(Number.isInteger(value[l]) && value[l] >= 0)) bad('weights must be non-negative integers'); }
    const next = { monthly_af_bps: cfg('monthly_af_bps'), monthly_reserve_bps: cfg('monthly_reserve_bps'), [key]: value };
    if (next.monthly_af_bps + next.monthly_reserve_bps > 10000) bad('A-F + reserve share cannot exceed 100%');
    return tx(() => { const old = cfg(key); run('UPDATE config SET value=? WHERE key=?', JSON.stringify(value), key); audit(actor, 'CONFIG_CHANGED', key, { old, value }); return true; });
  }
  const getConfig = actor => { authorize(actor, 'ADMIN'); return Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, cfg(k)])); };
  function approvePolicy(name, actor) { authorize(actor, 'SUPER_ADMIN'); if (!name) throw err('NAME_REQUIRED'); run('UPDATE config SET value=? WHERE key=?', JSON.stringify(name), 'policy_approved_by'); audit(actor, 'POLICY_APPROVED', name); }

  // ---------- ledger ----------
  const balance = (account, period) => period
    ? get('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE account=? AND period<=?', account, period).s
    : get('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE account=?', account).s;
  function post(event, type, entries, ctx = {}) {
    if (entries.reduce((a, e) => a + e.amount, 0) !== 0) throw err('UNBALANCED_EVENT', event);
    for (const e of entries) {
      if (e.amount === 0) continue;
      run('INSERT INTO ledger(ts_ms,event,type,account,amount_minor,member,payment_id,period,actor,meta) VALUES (?,?,?,?,?,?,?,?,?,?)',
        ctx.ts || clock(), event, type, e.account, e.amount, ctx.member || null, ctx.paymentId || null, ctx.period || null, actorId(ctx.actor), ctx.meta ? JSON.stringify(ctx.meta) : null);
    }
  }

  // ---------- points ----------
  const pointsBalance = (member, source) => source
    ? get('SELECT COALESCE(SUM(amount),0) s FROM points WHERE member=? AND source=?', member, source).s
    : get('SELECT COALESCE(SUM(amount),0) s FROM points WHERE member=?', member).s;
  const OBLIG = { AF: 'OBLIG_AF', RESERVE: 'OBLIG_RESERVE' };
  const POOL = { AF: 'REWARD_AF_POOL', RESERVE: 'REWARD_RESERVE' };

  // Funded issuance from the Participation Reserve. Never creates unfunded points.
  function issueFromReserve(member, points, type, key, paymentId, ts) {
    const cost = points * 100;
    post('issue:' + key, 'POINTS_ISSUED', [{ account: POOL.RESERVE, amount: -cost }, { account: OBLIG.RESERVE, amount: cost }], { member, paymentId, period: M.periodOf(ts || clock()) });
    run('INSERT INTO points(ts_ms,member,source,amount,type,payment_id,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', ts || clock(), member, 'RESERVE', points, type, paymentId || null, M.periodOf(ts || clock()), key);
  }
  function processPending() {
    return tx(() => {
      let issued = 0;
      for (const r of all("SELECT * FROM pending_rewards WHERE status='PENDING' ORDER BY id")) {   // strict FIFO
        if (balance(POOL.RESERVE) < r.points * 100) break;
        issueFromReserve(r.member, r.points, r.type, r.idem_key, r.payment_id);
        run("UPDATE pending_rewards SET status='ISSUED', issued_ms=? WHERE id=?", clock(), r.id); issued++;
      }
      return issued;
    });
  }
  // Returns ISSUED | PENDING | DUPLICATE. Idempotent on `key`.
  function requestReward({ member, type, points, key, paymentId }) {
    if (!(Number.isInteger(points) && points > 0)) throw err('BAD_POINTS');
    return tx(() => {
      if (get('SELECT 1 x FROM pending_rewards WHERE idem_key=?', key)) return { status: 'DUPLICATE' };
      run("INSERT INTO pending_rewards(created_ms,member,type,points,payment_id,idem_key,status) VALUES (?,?,?,?,?,?,'PENDING')", clock(), member, type, points, paymentId || null, key);
      processPending();
      const st = get('SELECT status FROM pending_rewards WHERE idem_key=?', key).status;
      return { status: st === 'ISSUED' ? 'ISSUED' : 'PENDING' };
    });
  }

  // ---------- payments ----------
  const rejectEvent = (e, reason) => { run('INSERT INTO payment_events_rejected(ts_ms,provider,provider_ref,status,reason) VALUES (?,?,?,?,?)', clock(), e.provider || null, e.providerRef || null, e.status || null, reason); return { allocated: false, reason }; };
  const hasEvent = e => get('SELECT id FROM payments WHERE provider=? AND provider_ref=?', e.provider, e.providerRef);

  // The ONLY way money enters the books. `status` must come from backend verification (webhook signature / provider API),
  // never from the browser. Anything not SUCCEEDED allocates nothing and issues nothing.
  function ingestPaymentEvent(e) {
    if (!e || !e.provider || !e.providerRef) throw err('BAD_EVENT');
    if (e.status !== 'SUCCEEDED') return rejectEvent(e, 'NOT_SUCCEEDED');
    if (e.currency !== 'ETB') return rejectEvent(e, 'CURRENCY_NOT_SUPPORTED_FOR_ALLOCATION');
    if (!['REGISTRATION', 'MONTHLY', 'SPONSOR', 'SUPPORT', 'HELP_DONATION'].includes(e.kind)) return rejectEvent(e, 'BAD_KIND');
    if (!(Number.isInteger(e.amountMinor) && e.amountMinor > 0)) return rejectEvent(e, 'BAD_AMOUNT');
    if (['REGISTRATION', 'MONTHLY', 'HELP_DONATION'].includes(e.kind) && !e.member) return rejectEvent(e, 'MEMBER_REQUIRED');
    if (env === 'production' && !cfg('policy_approved_by')) throw err('POLICY_NOT_APPROVED', 'an authorized administrator must approve the accounting policy first');
    return tx(() => {
      if (hasEvent(e)) return { allocated: false, duplicate: true, paymentId: hasEvent(e).id };
      const ts = clock(), period = M.periodOf(ts), amt = e.amountMinor;
      const pid = Number(run('INSERT INTO payments(provider,provider_ref,kind,member,case_id,amount_minor,currency,status,sandbox,verified_ms,period) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        e.provider, e.providerRef, e.kind, e.member || null, e.caseId || null, amt, 'ETB', 'VERIFIED', e.sandbox ? 1 : 0, ts, period).lastInsertRowid);
      const ctx = { member: e.member, paymentId: pid, period, ts, meta: { provider: e.provider, ref: e.providerRef, kind: e.kind } };
      let alloc, rewards = [];
      if (e.kind === 'REGISTRATION') {
        alloc = M.allocateRegistration(amt, { reserveBps: cfg('reg_reserve_bps') });
        post('pay:' + pid, 'ALLOCATION', [{ account: 'EXTERNAL', amount: -amt }, { account: 'STANDARD', amount: alloc.standard }, { account: POOL.RESERVE, amount: alloc.reserve }], ctx);
        const pts = cfg('reg_reward_points');
        if (pts > 0 && e.registrationComplete !== false) rewards.push(requestReward({ member: e.member, type: 'REGISTRATION_REWARD', points: pts, key: 'reg:' + e.member, paymentId: pid }));
      } else if (e.kind === 'MONTHLY') {
        alloc = M.allocateMonthly(amt, { afBps: cfg('monthly_af_bps'), reserveBps: cfg('monthly_reserve_bps') });
        post('pay:' + pid, 'ALLOCATION', [{ account: 'EXTERNAL', amount: -amt }, { account: 'STANDARD', amount: alloc.standard }, { account: POOL.AF, amount: alloc.af }, { account: POOL.RESERVE, amount: alloc.reserve }], ctx);
        processPending();
      } else if (e.kind === 'HELP_DONATION') {
        // Donated money is held for the help request. It is NOT Standard income (open decision documented in README).
        alloc = { helpFunds: amt };
        post('pay:' + pid, 'ALLOCATION', [{ account: 'EXTERNAL', amount: -amt }, { account: 'HELP_REQUEST_FUNDS', amount: amt }], ctx);
        const blocks = Math.floor(amt / cfg('donation_block_minor'));
        const pts = blocks * cfg('donation_points_per_block');
        if (pts > 0) rewards.push(requestReward({ member: e.member, type: 'HELP_DONATION_REWARD', points: pts, key: 'hd:' + pid, paymentId: pid }));
      } else { // SPONSOR | SUPPORT -> Standard, never counted as member contribution
        alloc = { standard: amt };
        post('pay:' + pid, 'ALLOCATION', [{ account: 'EXTERNAL', amount: -amt }, { account: 'STANDARD', amount: amt }], ctx);
      }
      for (const h of hooks) h({ paymentId: pid, member: e.member, kind: e.kind, amountMinor: amt, ts, period });
      return { allocated: true, paymentId: pid, alloc, rewards };
    });
  }

  function reversePayment(paymentId, reason, actor) {
    authorize(actor, 'ADMIN');
    if (!reason) throw err('REASON_REQUIRED');
    return tx(() => {
      const p = get('SELECT * FROM payments WHERE id=?', paymentId);
      if (!p) throw err('NOT_FOUND');
      if (p.status !== 'VERIFIED') throw err('ALREADY_REVERSED');
      if (p.kind === 'MONTHLY') throw err('CONTRIBUTION_NON_REFUNDABLE', 'verified monthly contributions are non-refundable; use the audited correction process');
      // 1) claw back points funded by this payment (only what the member still holds); shortfall is audited
      let shortfall = 0;
      for (const r of all('SELECT * FROM points WHERE payment_id=? AND amount>0', paymentId)) {
        const have = pointsBalance(r.member, r.source), take = Math.min(have, r.amount);
        if (take > 0) {
          run('INSERT INTO points(ts_ms,member,source,amount,type,ref,payment_id,period,idem_key) VALUES (?,?,?,?,?,?,?,?,?)', clock(), r.member, r.source, -take, 'CLAWBACK', 'payment:' + paymentId, paymentId, M.periodOf(clock()), 'clawback:' + r.id);
          post('clawback:' + r.id, 'POINTS_CLAWBACK', [{ account: OBLIG[r.source], amount: -take * 100 }, { account: POOL[r.source], amount: take * 100 }], { member: r.member, paymentId, period: M.periodOf(clock()), actor });
        }
        shortfall += r.amount - take;
      }
      run("UPDATE pending_rewards SET status='CANCELLED' WHERE payment_id=? AND status='PENDING'", paymentId);
      // 2) mirror every allocation entry with an explicit reversing entry
      const orig = all("SELECT * FROM ledger WHERE payment_id=? AND type='ALLOCATION'", paymentId);
      post('reverse:' + paymentId, 'REVERSAL', orig.map(o => ({ account: o.account, amount: -o.amount_minor })), { member: p.member, paymentId, period: p.period, actor, meta: { reason } });
      // 3) never let a pool go negative: a refund that would overspend it needs a manual adjustment decision
      for (const a of [POOL.AF, POOL.RESERVE]) if (balance(a) < 0) throw err('REVERSAL_EXCEEDS_BALANCE', a + ' would go negative; resolve with an authorized adjustment');
      run("UPDATE payments SET status='REVERSED' WHERE id=?", paymentId);
      audit(actor, 'PAYMENT_REVERSED', paymentId, { reason, pointsShortfall: shortfall });
      return { reversed: true, pointsShortfall: shortfall };
    });
  }

  // ---------- monthly A-F reveal ----------
  function queueFor(period) {
    // first verified monthly contribution per member, ordered by the SERVER verification time (ms) then id
    return all(`SELECT member, MIN(id) AS pid, verified_ms FROM payments
                WHERE kind='MONTHLY' AND status='VERIFIED' AND period=? GROUP BY member ORDER BY verified_ms, pid`, period)
      .map((r, i) => ({ ...r, pos: i + 1, level: M.levelOf(i + 1) }));
  }
  function revealMonth(period, actor) {
    authorize(actor, 'ADMIN');
    if (!/^\d{4}-\d{2}$/.test(period)) throw err('BAD_PERIOD');
    if (clock() < M.firstOfNextMonthMs(period)) throw err('REVEAL_NOT_AUTHORIZED', 'results stay hidden until the 1st of the next month (UTC)');
    return tx(() => {
      if (get('SELECT 1 x FROM periods WHERE period=?', period)) throw err('ALREADY_REVEALED');
      const budget = balance(POOL.AF, period);               // this month's 25% + any carried-forward remainder
      const q = queueFor(period), weights = cfg('weights'), counts = {};
      q.forEach(m => { counts[m.level] = (counts[m.level] || 0) + 1; });
      const dist = M.computeDistribution(budget, counts, weights);
      if (dist.totalMinor > budget) throw err('INVARIANT_OVER_DISTRIBUTION');
      for (const m of q) {
        const pts = dist.perLevel[m.level];
        run('INSERT INTO period_results(period,member,pos,level,weight,points) VALUES (?,?,?,?,?,?)', period, m.member, m.pos, m.level, weights[m.level], pts);
        if (pts > 0 && sinks.afReward && cfg('giving_rule_enabled')) sinks.afReward({ period, member: m.member, points: pts, ts: clock() });   // PENDING_DECISION, not spendable
        else if (pts > 0) run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', clock(), m.member, 'AF', pts, 'AF_REWARD', 'period:' + period, period, `af:${period}:${m.member}`);
      }
      post('reveal:' + period, 'AF_DISTRIBUTION', [{ account: POOL.AF, amount: -dist.totalMinor }, { account: OBLIG.AF, amount: dist.totalMinor }], { period, actor, meta: { budget, weights, counts } });
      run('INSERT INTO periods(period,revealed_ms,budget_minor,distributed_minor,remainder_minor,members,total_weight) VALUES (?,?,?,?,?,?,?)', period, clock(), budget, dist.totalMinor, dist.remainderMinor, q.length, dist.totalWeight);
      audit(actor, 'MONTH_REVEALED', period, { budget, distributed: dist.totalMinor, remainder: dist.remainderMinor, members: q.length });
      return { period, budget, distributed: dist.totalMinor, remainder: dist.remainderMinor, members: q.length, perLevel: dist.perLevel, counts };
    });
  }
  // Members only ever get their own result, and only after the reveal. Nothing about rank leaks before.
  function memberResult(member, period) {
    if (!get('SELECT 1 x FROM periods WHERE period=?', period)) return { status: 'HIDDEN' };
    const r = get('SELECT pos,level,points FROM period_results WHERE period=? AND member=?', period, member);
    return r ? { status: 'REVEALED', rank: r.pos, level: r.level, points: r.points } : { status: 'REVEALED', level: null, points: 0 };
  }

  // ---------- products & redemption ----------
  function upsertProduct(p, actor) {
    authorize(actor, 'ADMIN');
    run('INSERT INTO products(id,name,price_points,stock,fulfiller) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, price_points=excluded.price_points, stock=excluded.stock, fulfiller=excluded.fulfiller',
      p.id, p.name, p.pricePoints, p.stock, p.fulfiller || 'GIVANA');
    audit(actor, 'PRODUCT_UPSERT', p.id, p);
  }
  function redeem({ member, productId, idemKey }) {
    if (!member || !productId || !idemKey) throw err('BAD_REQUEST');
    return tx(() => {
      const prior = get('SELECT * FROM redemptions WHERE idem_key=?', idemKey);
      if (prior) return { duplicate: true, redemptionId: prior.id, status: prior.status };
      const p = get('SELECT * FROM products WHERE id=?', productId);
      if (!p) throw err('PRODUCT_NOT_FOUND');
      if (pointsBalance(member) < p.price_points) throw err('INSUFFICIENT_POINTS');
      if (run('UPDATE products SET stock=stock-1 WHERE id=? AND stock>0', productId).changes !== 1) throw err('OUT_OF_STOCK');
      const id = Number(run("INSERT INTO redemptions(ts_ms,member,product_id,points,status,fulfillment,idem_key) VALUES (?,?,?,?, 'CONFIRMED','PENDING',?)", clock(), member, productId, p.price_points, idemKey).lastInsertRowid);
      let left = p.price_points;
      for (const src of ['RESERVE', 'AF']) {            // spend Reserve-funded points first, then A-F (documented policy)
        const take = Math.min(left, pointsBalance(member, src)); if (take <= 0) continue;
        run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', clock(), member, src, -take, 'REDEMPTION', 'redemption:' + id, M.periodOf(clock()), `red:${id}:${src}`);
        post(`redeem:${id}:${src}`, 'REDEMPTION', [{ account: OBLIG[src], amount: -take * 100 }, { account: 'REDEEMED_' + src, amount: take * 100 }], { member, period: M.periodOf(clock()), meta: { product: productId, fulfiller: p.fulfiller } });
        left -= take;
      }
      return { redemptionId: id, status: 'CONFIRMED', points: p.price_points };
    });
  }
  function cancelRedemption(id, reason, actor) {
    authorize(actor, 'ADMIN');
    return tx(() => {
      const r = get('SELECT * FROM redemptions WHERE id=?', id);
      if (!r) throw err('NOT_FOUND');
      if (r.status !== 'CONFIRMED') throw err('ALREADY_CANCELLED');
      if (r.fulfillment === 'DELIVERED') throw err('ALREADY_DELIVERED');
      for (const row of all("SELECT * FROM points WHERE ref=? AND amount<0", 'redemption:' + id)) {
        run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', clock(), r.member, row.source, -row.amount, 'REDEMPTION_REFUND', 'redemption:' + id, M.periodOf(clock()), `redrefund:${id}:${row.source}`);
        post(`redeem-refund:${id}:${row.source}`, 'REDEMPTION_REVERSAL', [{ account: 'REDEEMED_' + row.source, amount: row.amount * 100 }, { account: OBLIG[row.source], amount: -row.amount * 100 }], { member: r.member, period: M.periodOf(clock()), actor });
      }
      run('UPDATE products SET stock=stock+1 WHERE id=?', r.product_id);
      run("UPDATE redemptions SET status='CANCELLED' WHERE id=?", id);
      audit(actor, 'REDEMPTION_CANCELLED', id, { reason });
      return { cancelled: true };
    });
  }
  function setFulfillment(id, status, actor) { authorize(actor, 'ADMIN'); if (!['PENDING', 'SHIPPED', 'DELIVERED'].includes(status)) throw err('BAD_STATUS'); run('UPDATE redemptions SET fulfillment=? WHERE id=?', status, id); audit(actor, 'FULFILLMENT', id, { status }); }

  // ---------- admin adjustment: still funded, still audited ----------
  function adminGrant({ member, points, reason, key }, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (!reason || !key) throw err('REASON_AND_KEY_REQUIRED');
    audit(actor, 'ADMIN_GRANT_REQUESTED', member, { points, reason, key });
    return requestReward({ member, type: 'ADMIN_GRANT', points, key: 'grant:' + key });
  }

  // ---------- reporting & reconciliation ----------
  function balances(actor) {
    authorize(actor, 'ADMIN');
    const accts = ['STANDARD', 'REWARD_AF_POOL', 'REWARD_RESERVE', 'OBLIG_AF', 'OBLIG_RESERVE', 'REDEEMED_AF', 'REDEEMED_RESERVE', 'HELP_REQUEST_FUNDS', 'EDIR_DISBURSED', 'GIVING_PAYABLE', 'GIVING_PAID', 'EXTERNAL'];
    const b = Object.fromEntries(accts.map(a => [a, balance(a)]));
    b.REWARD_ACCOUNT_TOTAL = b.REWARD_AF_POOL + b.REWARD_RESERVE + b.OBLIG_AF + b.OBLIG_RESERVE + b.REDEEMED_AF + b.REDEEMED_RESERVE + b.GIVING_PAYABLE + b.GIVING_PAID;
    b.PENDING_REWARD_POINTS = get("SELECT COALESCE(SUM(points),0) s FROM pending_rewards WHERE status='PENDING'").s;
    return b;
  }
  function reconcile(actor) {
    authorize(actor, 'ADMIN');
    const checks = [];
    const chk = (name, ok, detail) => checks.push({ name, ok: !!ok, detail });
    chk('Double entry: all ledger entries sum to zero', get('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger').s === 0);
    const inflow = -balance('EXTERNAL');
    const verified = get("SELECT COALESCE(SUM(amount_minor),0) s FROM payments WHERE status='VERIFIED'").s;
    chk('Money booked equals verified payments', inflow === verified, { inflow, verified });
    for (const s of ['AF', 'RESERVE']) {
      const outstanding = get('SELECT COALESCE(SUM(amount),0) s FROM points WHERE source=?', s).s;
      chk(`Outstanding ${s} points x 100 equals ${OBLIG[s]} balance`, (outstanding + (s === 'AF' ? sinks.pendingAfPoints() : 0)) * 100 === balance(OBLIG[s]), { outstanding, pendingDecision: s === 'AF' ? sinks.pendingAfPoints() : 0 });
    }
    for (const a of [POOL.AF, POOL.RESERVE, 'OBLIG_AF', 'OBLIG_RESERVE']) chk(`${a} is not negative`, balance(a) >= 0);
    chk('No negative member point balances', get('SELECT COUNT(*) c FROM (SELECT member FROM points GROUP BY member HAVING SUM(amount)<0)').c === 0);
    if (sinks.extraChecks) sinks.extraChecks(chk);
    return { ok: checks.every(c => c.ok), checks };
  }
  const ledgerPage = (actor, limit = 100, offset = 0) => { authorize(actor, 'ADMIN'); return all('SELECT * FROM ledger ORDER BY id DESC LIMIT ? OFFSET ?', limit, offset); };
  const pendingRewards = actor => { authorize(actor, 'ADMIN'); return all("SELECT * FROM pending_rewards WHERE status='PENDING' ORDER BY id"); };
  const auditPage = (actor, limit = 100) => { authorize(actor, 'ADMIN'); return all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', limit); };

  return {
    db, env, clock, sinks, tx, cfg, getConfig, setConfig, approvePolicy, authorize,
    ingestPaymentEvent, reversePayment, requestReward, processPending, pointsBalance,
    queueFor, revealMonth, memberResult, upsertProduct, redeem, cancelRedemption, setFulfillment,
    adminGrant, balances, reconcile, ledgerPage, pendingRewards, auditPage, balance,
    hooks, post, audit, get, all, run, err, actorId
  };
}
module.exports = { createEngine, DEFAULTS };
