'use strict';
const { openSqlite } = require('./db');
const { SCHEMA } = require('./schema');
const { makeFoundation, SCHEMA: FOUNDATION_SCHEMA } = require('./foundation');
const FX = require('./fx');
const M = require('./money');
const { mapA, filterA } = require('./aseq');
const { err } = M;

// Registration, monthly split, commission, referral and point value are versioned rules in foundation.js (allocation_rules), not config keys.
const DEFAULTS = {
  donation_block_minor: 10000,  // 100 ETB block
  donation_points_per_block: 1, // 1 point per COMPLETED block only
  weights: { A: 6, B: 5, C: 4, D: 3, E: 2, F: 1 },
  policy_approved_by: null,
  rule_second_approver_required: false,   // when true a different Super Admin must approve every rate rule
  // 30% Mandatory Giving rule. Everything is OFF until a SUPER_ADMIN switches it on; legacy A-F behaviour is untouched while off.
  giving_rule_enabled: false,   // when true, NEW reveals create PENDING_DECISION rewards instead of spendable points
  giving_rate_approved_by: null, // 1 point = 1 ETB (owner approved); the name of the person who recorded that approval
  giving_payouts_enabled: false,  // real ETB support payments stay blocked until this is true
  auto_reveal_enabled: true      // owner confirmed 23 Nov: a month's queue result is revealed automatically on the 1st of the next month (UTC); a Super Admin can switch it off
};
const ROLE_RANK = { MEMBER: 1, SPONSOR: 1, CHARITY_PARTNER: 1, ADMIN: 2, SUPER_ADMIN: 3, SYSTEM: 4 };

async function createEngine({ path = ':memory:', clock = Date.now, env = 'sandbox', handle } = {}) {
  const { db, get, all, run, tx } = handle || openSqlite(path);   // handle: an already opened adapter (db-postgres.js); otherwise SQLite
  db.exec(SCHEMA);

  // Extension points used by the giving module (all inert unless attachGiving was called and the rule is enabled).
  const sinks = { afReward: null, pendingAfPoints: () => 0, extraChecks: null, extraInflow: null, donationAccount: null, extraRaised: null };   // extraInflow: verified money that enters the books outside the payments table (point purchases)
  const registrationHooks = [], verifiedHooks = [];   // account events: { member, referralCode } at registration; { member } when an email is verified
  const memberHooks = [];   // run when a NEW member row is created (e.g. Member ID assignment)
  const hooks = [];   // modules (benefits) subscribe to verified payments; they run inside the same DB transaction
  // ---------- config ----------
  for (const [k, v] of Object.entries(DEFAULTS)) await run('INSERT OR IGNORE INTO config(key,value) VALUES (?,?)', k, JSON.stringify(v));
  const cfg = async k => JSON.parse((await get('SELECT value FROM config WHERE key=?', k)).value);

  // ---------- authorization ----------
  function authorize(actor, minRole) {
    const rank = actor && ROLE_RANK[actor.role];
    if (!rank || rank < ROLE_RANK[minRole]) throw err('FORBIDDEN', 'not permitted');
    return actor;
  }
  const actorId = a => (a ? `${a.role}:${a.id || ''}` : 'SYSTEM:');
  const audit = async (actor, action, ref, meta) =>
    await run('INSERT INTO audit(ts_ms,actor,action,ref,meta) VALUES (?,?,?,?,?)', clock(), actorId(actor), action, ref == null ? null : String(ref), meta ? JSON.stringify(meta) : null);

  db.exec(FOUNDATION_SCHEMA);
  db.exec(FX.SCHEMA);
  // Payments recorded before settlement capture existed get a legacy settlement row (fee unknown = 0); posted payments are never touched.
  await run("INSERT INTO payment_settlements(payment_id,provider,provider_ref,currency,gross_paid_minor,provider_fee_minor,fee_currency,net_settlement_minor,settled_ms,recon_status,created_ms) SELECT id,provider,provider_ref,'ETB',amount_minor,0,NULL,amount_minor,verified_ms,'MATCHED',verified_ms FROM payments WHERE id NOT IN (SELECT payment_id FROM payment_settlements)");
  const F = await makeFoundation({ get, all, run, tx, err, clock, audit, authorize, actorId, cfg, db });

  async function setConfig(key, value, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (!(key in DEFAULTS)) throw err('UNKNOWN_CONFIG');
    const bad = m => { throw err('BAD_CONFIG', m); };
    if (['donation_block_minor', 'donation_points_per_block'].includes(key) && !(Number.isInteger(value) && value >= 0)) bad('must be a non-negative integer');
    if (['giving_rule_enabled', 'giving_payouts_enabled', 'rule_second_approver_required', 'auto_reveal_enabled'].includes(key) && typeof value !== 'boolean') bad('must be true or false');
    if (key === 'giving_rate_approved_by' && !(value === null || (typeof value === 'string' && value.trim()))) bad('must be a name or null');
    if (key === 'weights') { for (const [l] of M.LEVELS) if (!(Number.isInteger(value[l]) && value[l] >= 0)) bad('weights must be non-negative integers'); }
    if (key === 'giving_payouts_enabled' && value === true) await F.requireGate('GIVING_PAYOUTS', env);
    return await tx(async () => { const old = await cfg(key); await run('UPDATE config SET value=? WHERE key=?', JSON.stringify(value), key); await audit(actor, 'CONFIG_CHANGED', key, { old, value }); return true; });
  }
  const getConfig = async actor => { authorize(actor, 'ADMIN'); return Object.fromEntries(await mapA(Object.keys(DEFAULTS), async k => [k, await cfg(k)])); };
  async function approvePolicy(name, actor) { authorize(actor, 'SUPER_ADMIN'); if (!name) throw err('NAME_REQUIRED'); await run('UPDATE config SET value=? WHERE key=?', JSON.stringify(name), 'policy_approved_by'); await audit(actor, 'POLICY_APPROVED', name); }

  // ---------- ledger ----------
  const balance = async (account, period) => period
    ? (await get('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE account=? AND period<=?', account, period)).s
    : (await get('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE account=?', account)).s;
  async function post(event, type, entries, ctx = {}) {
    if (entries.reduce((a, e) => a + e.amount, 0) !== 0) throw err('UNBALANCED_EVENT', event);
    const ts = ctx.ts || clock(), actor = actorId(ctx.actor);
    return await tx(async () => {
      const delta = await F.plan(event, entries);   // refuses unknown accounts and overdrafts before any row is written
      for (const e of entries) {
        if (e.amount === 0) continue;
        await run('INSERT INTO ledger(ts_ms,event,type,account,amount_minor,member,payment_id,period,actor,meta) VALUES (?,?,?,?,?,?,?,?,?,?)',
          ts, event, type, e.account, e.amount, ctx.member || null, ctx.paymentId || null, ctx.period || null, actor, ctx.meta ? JSON.stringify(ctx.meta) : null);
      }
      await F.commit(delta, event, type, entries, ctx, ts, actor);
    });
  }

  // ---------- points ----------
  const pointsBalance = async (member, source) => source
    ? (await get('SELECT COALESCE(SUM(amount),0) s FROM points WHERE member=? AND source=?', member, source)).s
    : (await get('SELECT COALESCE(SUM(amount),0) s FROM points WHERE member=?', member)).s;
  const OBLIG = { AF: 'OBLIG_AF', RESERVE: 'OBLIG_RESERVE' };
  const POOL = { AF: 'REWARD_AF_POOL', RESERVE: 'REWARD_RESERVE' };

  // Funded issuance from the Participation Reserve. Never creates unfunded points.
  async function issueFromReserve(member, points, type, key, paymentId, ts) {
    const cost = points * 100;
    await post('issue:' + key, 'POINTS_ISSUED', [{ account: POOL.RESERVE, amount: -cost }, { account: OBLIG.RESERVE, amount: cost }], { member, paymentId, period: await M.periodOf(ts || clock()) });
    await run('INSERT INTO points(ts_ms,member,source,amount,type,payment_id,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', ts || clock(), member, 'RESERVE', points, type, paymentId || null, await M.periodOf(ts || clock()), key);
  }
  async function processPending() {
    return await tx(async () => {
      let issued = 0;
      for (const r of (await all("SELECT * FROM pending_rewards WHERE status='PENDING' ORDER BY id"))) {   // strict FIFO
        if ((await balance(POOL.RESERVE)) < r.points * 100) break;
        await issueFromReserve(r.member, r.points, r.type, r.idem_key, r.payment_id);
        await run("UPDATE pending_rewards SET status='ISSUED', issued_ms=? WHERE id=?", clock(), r.id); issued++;
      }
      return issued;
    });
  }
  // Returns ISSUED | PENDING | DUPLICATE. Idempotent on `key`.
  async function requestReward({ member, type, points, key, paymentId }) {
    if (!(Number.isInteger(points) && points > 0)) throw err('BAD_POINTS');
    return await tx(async () => {
      if ((await get('SELECT 1 x FROM pending_rewards WHERE idem_key=?', key))) return { status: 'DUPLICATE' };
      await run("INSERT INTO pending_rewards(created_ms,member,type,points,payment_id,idem_key,status) VALUES (?,?,?,?,?,?,'PENDING')", clock(), member, type, points, paymentId || null, key);
      await processPending();
      const st = (await get('SELECT status FROM pending_rewards WHERE idem_key=?', key)).status;
      return { status: st === 'ISSUED' ? 'ISSUED' : 'PENDING' };
    });
  }

  // ---------- payments ----------
  const rejectEvent = async (e, reason) => { await run('INSERT INTO payment_events_rejected(ts_ms,provider,provider_ref,status,reason) VALUES (?,?,?,?,?)', clock(), e.provider || null, e.providerRef || null, e.status || null, reason); return { allocated: false, reason }; };
  const hasEvent = async e => await get('SELECT id FROM payments WHERE provider=? AND provider_ref=?', e.provider, e.providerRef);

  // The ONLY way money enters the books. `status` must come from backend verification (webhook signature / provider API),
  // never from the browser. Anything not SUCCEEDED allocates nothing and issues nothing.
  async function ingestPaymentEvent(e) {
    if (e && e.sandbox && env === 'production') throw err('SANDBOX_NOT_ALLOWED', 'sandbox payments are refused in production');
    if (!e || !e.provider || !e.providerRef) throw err('BAD_EVENT');
    if (e.status !== 'SUCCEEDED') return await rejectEvent(e, 'NOT_SUCCEEDED');
    if (!['REGISTRATION', 'MONTHLY', 'SPONSOR', 'SUPPORT', 'HELP_DONATION'].includes(e.kind)) return await rejectEvent(e, 'BAD_KIND');
    if (!(Number.isInteger(e.amountMinor) && e.amountMinor > 0)) return await rejectEvent(e, 'BAD_AMOUNT');
    if (['REGISTRATION', 'MONTHLY', 'HELP_DONATION'].includes(e.kind) && !e.member) return await rejectEvent(e, 'MEMBER_REQUIRED');
    const res = FX.resolve(e);   // approved currencies only; the booked ETB amount comes from the provider's own rate or settlement, never from an assumption
    if (res.reject) return await rejectEvent(e, res.reject);
    if (env === 'production' && !await cfg('policy_approved_by')) throw err('POLICY_NOT_APPROVED', 'an authorized administrator must approve the accounting policy first');
    return await tx(async () => {
      if ((await hasEvent(e))) return { allocated: false, duplicate: true, paymentId: (await hasEvent(e)).id };
      if (res.hold) {   // missing or inconsistent provider data: book nothing, keep the evidence, and ask Finance
        await run('INSERT OR IGNORE INTO reconciliation_cases(provider,provider_ref,reason,detail,payload,status,created_ms) VALUES (?,?,?,?,?,?,?)', e.provider, e.providerRef, res.hold, res.detail ? JSON.stringify(res.detail) : null, JSON.stringify(e), 'OPEN', clock());
        await audit(null, 'RECONCILIATION_REQUIRED', e.providerRef, { provider: e.provider, reason: res.hold });
        return { allocated: false, reason: 'RECONCILIATION_REQUIRED', hold: res.hold, caseId: (await get('SELECT id FROM reconciliation_cases WHERE provider=? AND provider_ref=?', e.provider, e.providerRef)).id };
      }
      const ts = clock(), period = await M.periodOf(ts), amt = res.bookedMinor;
      const pid = Number((await run('INSERT INTO payments(provider,provider_ref,kind,member,case_id,amount_minor,currency,status,sandbox,verified_ms,period) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        e.provider, e.providerRef, e.kind, e.member || null, e.caseId || null, amt, 'ETB', 'VERIFIED', e.sandbox ? 1 : 0, ts, period)).lastInsertRowid);
      const TXN = { REGISTRATION: 'REGISTRATION_FEE', MONTHLY: 'MONTHLY_CONTRIBUTION', SPONSOR: 'SPONSOR_FEE', SUPPORT: 'SUPPORT_PAYMENT', HELP_DONATION: 'HELP_DONATION' };   // separate transaction types in the finance headers
      await run('INSERT INTO payment_settlements(payment_id,provider,provider_ref,currency,gross_paid_minor,provider_fee_minor,fee_currency,net_settlement_minor,settled_ms,recon_status,created_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        pid, e.provider, e.providerRef, e.currency, res.grossPaid, res.fee, res.feeCurrency, res.settlement, ts, 'MATCHED', ts);
      if (res.fx) await run('INSERT INTO fx_exchange_records(payment_id,provider,provider_ref,original_currency,original_amount_minor,provider_rate,rate_ts_ms,etb_equivalent_minor,provider_settlement_etb_minor,booked_etb_minor,provider_fee_minor,fee_currency,tx_ts_ms,recon_status,created_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        pid, e.provider, e.providerRef, res.fx.currency, res.fx.original, res.fx.rate, res.fx.rateTsMs, res.fx.computed, res.fx.settlementEtb, amt, res.fee, res.feeCurrency, ts, 'MATCHED', ts);
      const ctx = { member: e.member, paymentId: pid, period, ts, txnType: TXN[e.kind], meta: { provider: e.provider, ref: e.providerRef, kind: e.kind, ...(res.fx ? { originalCurrency: res.fx.currency, originalMinor: res.fx.original } : {}) } };
      let alloc, rewards = [];
      if (e.kind === 'REGISTRATION') {
        const rr = (await F.activeRule('REGISTRATION', ts)).params;   // versioned rule in force at the verification time (owner: 100% Standard, no points)
        alloc = M.allocateRegistration(amt, { reserveBps: rr.reserve_bps });
        await post('pay:' + pid, 'ALLOCATION', [{ account: 'EXTERNAL', amount: -amt }, { account: 'STANDARD', amount: alloc.standard }, { account: POOL.RESERVE, amount: alloc.reserve }], ctx);
        const pts = rr.reward_points;
        if (pts > 0 && e.registrationComplete !== false) rewards.push(await requestReward({ member: e.member, type: 'REGISTRATION_REWARD', points: pts, key: 'reg:' + e.member, paymentId: pid }));
      } else if (e.kind === 'MONTHLY') {
        const mr = (await F.activeRule('MONTHLY', ts)).params;
        alloc = M.allocateMonthly(amt, { afBps: mr.af_bps, reserveBps: mr.reserve_bps });
        await post('pay:' + pid, 'ALLOCATION', [{ account: 'EXTERNAL', amount: -amt }, { account: 'STANDARD', amount: alloc.standard }, { account: POOL.AF, amount: alloc.af }, { account: POOL.RESERVE, amount: alloc.reserve }], ctx);
        await processPending();
      } else if (e.kind === 'HELP_DONATION') {
        // Donated money is held for the help request. It is NOT Standard income (open decision documented in README).
        const dest = sinks.donationAccount ? await sinks.donationAccount(e.caseId) : 'HELP_REQUEST_FUNDS';   // per-beneficiary restricted ledger when the beneficiary is approved
        alloc = { helpFunds: amt, account: dest };
        await post('pay:' + pid, 'ALLOCATION', [{ account: 'EXTERNAL', amount: -amt }, { account: dest, amount: amt }], ctx);
        const blocks = Math.floor(amt / (await cfg('donation_block_minor')));
        const pts = blocks * (await cfg('donation_points_per_block'));
        if (pts > 0) rewards.push(await requestReward({ member: e.member, type: 'HELP_DONATION_REWARD', points: pts, key: 'hd:' + pid, paymentId: pid }));
      } else { // SPONSOR | SUPPORT -> Standard, never counted as member contribution
        alloc = { standard: amt };
        await post('pay:' + pid, 'ALLOCATION', [{ account: 'EXTERNAL', amount: -amt }, { account: 'STANDARD', amount: amt }], ctx);
      }
      for (const h of hooks) await h({ paymentId: pid, member: e.member, kind: e.kind, amountMinor: amt, ts, period });
      return { allocated: true, paymentId: pid, alloc, rewards };
    });
  }

  async function reversePayment(paymentId, reason, actor) {
    authorize(actor, 'ADMIN');
    if (!reason) throw err('REASON_REQUIRED');
    return await tx(async () => {
      const p = await get('SELECT * FROM payments WHERE id=?', paymentId);
      if (!p) throw err('NOT_FOUND');
      if (p.status !== 'VERIFIED') throw err('ALREADY_REVERSED');
      if (p.kind === 'MONTHLY') throw err('CONTRIBUTION_NON_REFUNDABLE', 'verified monthly contributions are non-refundable; use the audited correction process');
      // 1) claw back points funded by this payment (only what the member still holds); shortfall is audited
      let shortfall = 0;
      for (const r of (await all('SELECT * FROM points WHERE payment_id=? AND amount>0', paymentId))) {
        const have = await pointsBalance(r.member, r.source), take = Math.min(have, r.amount);
        if (take > 0) {
          await run('INSERT INTO points(ts_ms,member,source,amount,type,ref,payment_id,period,idem_key) VALUES (?,?,?,?,?,?,?,?,?)', clock(), r.member, r.source, -take, 'CLAWBACK', 'payment:' + paymentId, paymentId, await M.periodOf(clock()), 'clawback:' + r.id);
          await post('clawback:' + r.id, 'POINTS_CLAWBACK', [{ account: OBLIG[r.source], amount: -take * 100 }, { account: POOL[r.source], amount: take * 100 }], { member: r.member, paymentId, period: await M.periodOf(clock()), actor });
        }
        shortfall += r.amount - take;
      }
      await run("UPDATE pending_rewards SET status='CANCELLED' WHERE payment_id=? AND status='PENDING'", paymentId);
      // 2) mirror every allocation entry with an explicit reversing entry
      const orig = await all("SELECT * FROM ledger WHERE payment_id=? AND type='ALLOCATION'", paymentId);
      try { await post('reverse:' + paymentId, 'REVERSAL', orig.map(o => ({ account: o.account, amount: -o.amount_minor })), { member: p.member, paymentId, period: p.period, actor, reverses: 'pay:' + paymentId, meta: { reason } }); }
      catch (e) { if (e.code === 'INSUFFICIENT_FUNDS') throw err('REVERSAL_EXCEEDS_BALANCE', e.message + '; resolve with an authorized adjustment'); throw e; }
      // 3) never let a pool go negative: a refund that would overspend it needs a manual adjustment decision
      for (const a of [POOL.AF, POOL.RESERVE]) if ((await balance(a)) < 0) throw err('REVERSAL_EXCEEDS_BALANCE', a + ' would go negative; resolve with an authorized adjustment');
      await run("UPDATE payments SET status='REVERSED' WHERE id=?", paymentId);
      await audit(actor, 'PAYMENT_REVERSED', paymentId, { reason, pointsShortfall: shortfall });
      return { reversed: true, pointsShortfall: shortfall };
    });
  }

  // ---------- monthly A-F reveal ----------
  async function queueFor(period) {
    // first verified monthly contribution per member, ordered by the SERVER verification time (ms) then id
    return (await all(`SELECT p.member AS member, p.id AS pid, p.verified_ms AS verified_ms FROM payments p
                WHERE p.kind='MONTHLY' AND p.status='VERIFIED' AND p.period=?
                  AND p.id=(SELECT MIN(q.id) FROM payments q WHERE q.kind='MONTHLY' AND q.status='VERIFIED' AND q.period=? AND q.member=p.member)
                ORDER BY p.verified_ms, p.id`, period, period))
      .map((r, i) => ({ ...r, pos: i + 1, level: M.levelOf(i + 1) }));
  }
  async function revealMonth(period, actor) {
    authorize(actor, 'ADMIN');
    return await revealCore(period, actor);
  }
  async function revealCore(period, actor) {
    if (typeof period !== 'string' || !/^\d{4}-\d{2}$/.test(period)) throw err('BAD_PERIOD');
    if (clock() < M.firstOfNextMonthMs(period)) throw err('REVEAL_NOT_AUTHORIZED', 'results stay hidden until the 1st of the next month (UTC)');
    return await tx(async () => {
      if ((await get('SELECT 1 x FROM periods WHERE period=?', period))) throw err('ALREADY_REVEALED');
      const budget = await balance(POOL.AF, period);               // this month's 25% + any carried-forward remainder
      const q = await queueFor(period), weights = await cfg('weights'), counts = {};
      q.forEach(m => { counts[m.level] = (counts[m.level] || 0) + 1; });
      const dist = M.computeDistribution(budget, counts, weights);
      if (dist.totalMinor > budget) throw err('INVARIANT_OVER_DISTRIBUTION');
      for (const m of q) {
        const pts = dist.perLevel[m.level];
        await run('INSERT INTO period_results(period,member,pos,level,weight,points) VALUES (?,?,?,?,?,?)', period, m.member, m.pos, m.level, weights[m.level], pts);
        if (pts > 0 && sinks.afReward && (await cfg('giving_rule_enabled'))) await sinks.afReward({ period, member: m.member, points: pts, ts: clock() });   // PENDING_DECISION, not spendable
        else if (pts > 0) await run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', clock(), m.member, 'AF', pts, 'AF_REWARD', 'period:' + period, period, `af:${period}:${m.member}`);
      }
      await post('reveal:' + period, 'AF_DISTRIBUTION', [{ account: POOL.AF, amount: -dist.totalMinor }, { account: OBLIG.AF, amount: dist.totalMinor }], { period, actor, meta: { budget, weights, counts } });
      await run('INSERT INTO periods(period,revealed_ms,budget_minor,distributed_minor,remainder_minor,members,total_weight) VALUES (?,?,?,?,?,?,?)', period, clock(), budget, dist.totalMinor, dist.remainderMinor, q.length, dist.totalWeight);
      await audit(actor, 'MONTH_REVEALED', period, { budget, distributed: dist.totalMinor, remainder: dist.remainderMinor, members: q.length });
      return { period, budget, distributed: dist.totalMinor, remainder: dist.remainderMinor, members: q.length, perLevel: dist.perLevel, counts };
    });
  }
  // Automatic reveal (owner confirmed 23 Nov): every month that has verified monthly payments and whose 1st-of-next-month (UTC) has passed is revealed by the system, oldest first.
  // Safe to run any number of times: a month already revealed is skipped, and each reveal is one transaction with the same ledger and audit as a manual reveal.
  async function autoReveal() {
    if (!(await cfg('auto_reveal_enabled'))) return { enabled: false, revealed: [], skipped: [] };
    const due = (await all("SELECT DISTINCT period FROM payments WHERE kind='MONTHLY' AND status='VERIFIED' AND period NOT IN (SELECT period FROM periods) ORDER BY period")).map(r => r.period).filter(p => /^\d{4}-\d{2}$/.test(p) && clock() >= M.firstOfNextMonthMs(p));
    const revealed = [], skipped = [], sys = { role: 'SYSTEM', id: 'auto-reveal' };
    for (const period of due) {
      try { await revealCore(period, sys); revealed.push(period); }
      catch (e) { if (e && e.code === 'ALREADY_REVEALED') skipped.push(period); else throw e; }
    }
    return { enabled: true, revealed, skipped };
  }
  // Members only ever get their own result, and only after the reveal. Nothing about rank leaks before.
  async function memberResult(member, period) {
    if (!await get('SELECT 1 x FROM periods WHERE period=?', period)) {
      // the member's own entry is waiting for the reveal on the 1st of the next month (UTC); nothing about rank or level is shown before
      const mine = typeof period === 'string' && /^\d{4}-\d{2}$/.test(period) && await get("SELECT 1 x FROM payments WHERE kind='MONTHLY' AND status='VERIFIED' AND period=? AND member=?", period, member);
      return mine ? { status: 'PENDING_REVEAL', revealsOn: new Date(M.firstOfNextMonthMs(period)).toISOString().slice(0, 10), automatic: !!(await cfg('auto_reveal_enabled')) } : { status: 'HIDDEN' };
    }
    const r = await get('SELECT pos,level,points FROM period_results WHERE period=? AND member=?', period, member);
    return r ? { status: 'REVEALED', rank: r.pos, level: r.level, points: r.points } : { status: 'REVEALED', level: null, points: 0 };
  }

  // ---------- products & redemption ----------
  async function upsertProduct(p, actor) {
    authorize(actor, 'ADMIN');
    await run('INSERT INTO products(id,name,price_points,stock,fulfiller) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, price_points=excluded.price_points, stock=excluded.stock, fulfiller=excluded.fulfiller',
      p.id, p.name, p.pricePoints, p.stock, p.fulfiller || 'GIVANA');
    await audit(actor, 'PRODUCT_UPSERT', p.id, p);
  }
  async function redeem({ member, productId, idemKey }) {
    if (!member || !productId || !idemKey) throw err('BAD_REQUEST');
    return await tx(async () => {
      const prior = await get('SELECT * FROM redemptions WHERE idem_key=?', idemKey);
      if (prior) return { duplicate: true, redemptionId: prior.id, status: prior.status };
      const p = await get('SELECT * FROM products WHERE id=?', productId);
      if (!p) throw err('PRODUCT_NOT_FOUND');
      if ((await pointsBalance(member)) < p.price_points) throw err('INSUFFICIENT_POINTS');
      if ((await run('UPDATE products SET stock=stock-1 WHERE id=? AND stock>0', productId)).changes !== 1) throw err('OUT_OF_STOCK');
      const id = Number((await run("INSERT INTO redemptions(ts_ms,member,product_id,points,status,fulfillment,idem_key) VALUES (?,?,?,?, 'CONFIRMED','PENDING',?)", clock(), member, productId, p.price_points, idemKey)).lastInsertRowid);
      let left = p.price_points;
      for (const src of ['RESERVE', 'AF']) {            // spend Reserve-funded points first, then A-F (documented policy)
        const take = Math.min(left, await pointsBalance(member, src)); if (take <= 0) continue;
        await run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', clock(), member, src, -take, 'REDEMPTION', 'redemption:' + id, await M.periodOf(clock()), `red:${id}:${src}`);
        await post(`redeem:${id}:${src}`, 'REDEMPTION', [{ account: OBLIG[src], amount: -take * 100 }, { account: 'REDEEMED_' + src, amount: take * 100 }], { member, period: await M.periodOf(clock()), meta: { product: productId, fulfiller: p.fulfiller } });
        left -= take;
      }
      return { redemptionId: id, status: 'CONFIRMED', points: p.price_points };
    });
  }
  async function cancelRedemption(id, reason, actor) {
    authorize(actor, 'ADMIN');
    if (!Number.isSafeInteger(id) || id < 1) throw err('BAD_REQUEST', 'order id must be a positive whole number');
    if (typeof reason !== 'string' || reason.trim().length < 5 || reason.length > 500) throw err('REASON_REQUIRED', 'a reason of 5 to 500 characters is required');
    return await tx(async () => {
      const r = await get('SELECT * FROM redemptions WHERE id=?', id);
      if (!r) throw err('NOT_FOUND');
      if (r.status !== 'CONFIRMED') throw err('ALREADY_CANCELLED');
      if (r.fulfillment === 'DELIVERED') throw err('ALREADY_DELIVERED');
      for (const row of (await all("SELECT * FROM points WHERE ref=? AND amount<0", 'redemption:' + id))) {
        await run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', clock(), r.member, row.source, -row.amount, 'REDEMPTION_REFUND', 'redemption:' + id, await M.periodOf(clock()), `redrefund:${id}:${row.source}`);
        await post(`redeem-refund:${id}:${row.source}`, 'REDEMPTION_REVERSAL', [{ account: 'REDEEMED_' + row.source, amount: row.amount * 100 }, { account: OBLIG[row.source], amount: -row.amount * 100 }], { member: r.member, period: await M.periodOf(clock()), actor });
      }
      await run('UPDATE products SET stock=stock+1 WHERE id=?', r.product_id);
      await run("UPDATE redemptions SET status='CANCELLED' WHERE id=?", id);
      await audit(actor, 'REDEMPTION_CANCELLED', id, { reason });
      return { cancelled: true };
    });
  }
  async function listProducts(actor) { authorize(actor, 'ADMIN'); return await all('SELECT id, name, price_points, stock, fulfiller FROM products ORDER BY id'); }
  async function listOrders(actor, status) {   // admin list of point-shop orders (redemptions), newest first
    authorize(actor, 'ADMIN');
    if (status !== undefined && !['CONFIRMED', 'CANCELLED'].includes(status)) throw err('BAD_STATUS');
    return await all('SELECT r.id, r.ts_ms, r.member, r.product_id, p.name AS product_name, r.points, r.status, r.fulfillment FROM redemptions r LEFT JOIN products p ON p.id=r.product_id' + (status ? ' WHERE r.status=?' : '') + ' ORDER BY r.id DESC LIMIT 200', ...(status ? [status] : []));
  }
  async function setFulfillment(id, status, actor) { authorize(actor, 'ADMIN'); if (!Number.isSafeInteger(id) || id < 1) throw err('BAD_REQUEST', 'order id must be a positive whole number'); if (!(await get('SELECT 1 x FROM redemptions WHERE id=?', id))) throw err('NOT_FOUND'); if (!['PENDING', 'SHIPPED', 'DELIVERED'].includes(status)) throw err('BAD_STATUS'); await run('UPDATE redemptions SET fulfillment=? WHERE id=?', status, id); await audit(actor, 'FULFILLMENT', id, { status }); }

  // ---------- admin adjustment: still funded, still audited ----------
  async function adminGrant({ member, points, reason, key }, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (!reason || !key) throw err('REASON_AND_KEY_REQUIRED');
    await audit(actor, 'ADMIN_GRANT_REQUESTED', member, { points, reason, key });
    return await requestReward({ member, type: 'ADMIN_GRANT', points, key: 'grant:' + key });
  }

  // ---------- reporting & reconciliation ----------
  async function balances(actor) {
    authorize(actor, 'ADMIN');
    const accts = ['STANDARD', 'REWARD_AF_POOL', 'REWARD_RESERVE', 'OBLIG_AF', 'OBLIG_RESERVE', 'REDEEMED_AF', 'REDEEMED_RESERVE', 'HELP_REQUEST_FUNDS', 'EDIR_DISBURSED', 'GIVING_PAYABLE', 'GIVING_PAID', 'EXTERNAL'];
    const b = Object.fromEntries(await mapA(accts, async a => [a, await balance(a)]));
    b.REWARD_ACCOUNT_TOTAL = b.REWARD_AF_POOL + b.REWARD_RESERVE + b.OBLIG_AF + b.OBLIG_RESERVE + b.REDEEMED_AF + b.REDEEMED_RESERVE + b.GIVING_PAYABLE + b.GIVING_PAID;
    b.PENDING_REWARD_POINTS = (await get("SELECT COALESCE(SUM(points),0) s FROM pending_rewards WHERE status='PENDING'")).s;
    return b;
  }
  async function reconcile(actor) {
    authorize(actor, 'ADMIN');
    const checks = [];
    const chk = (name, ok, detail) => checks.push({ name, ok: !!ok, detail });
    chk('Double entry: all ledger entries sum to zero', (await get('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger')).s === 0);
    const inflow = -await balance('EXTERNAL');
    const verified = (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM payments WHERE status='VERIFIED'")).s + (sinks.extraInflow ? await sinks.extraInflow() : 0);
    chk('Money booked equals verified payments', inflow === verified, { inflow, verified });
    for (const s of ['AF', 'RESERVE']) {
      const outstanding = (await get('SELECT COALESCE(SUM(amount),0) s FROM points WHERE source=?', s)).s;
      chk(`Outstanding ${s} points x 100 equals ${OBLIG[s]} balance`, (outstanding + (s === 'AF' ? (await sinks.pendingAfPoints()) : 0)) * 100 === (await balance(OBLIG[s])), { outstanding, pendingDecision: s === 'AF' ? (await sinks.pendingAfPoints()) : 0 });
    }
    for (const a of [POOL.AF, POOL.RESERVE, 'OBLIG_AF', 'OBLIG_RESERVE']) chk(`${a} is not negative`, (await balance(a)) >= 0);
    chk('No negative member point balances', (await get('SELECT COUNT(*) c FROM (SELECT member FROM points GROUP BY member HAVING SUM(amount)<0) neg')).c === 0);
    await F.reconcileChecks(chk);
    chk('Every verified payment has a settlement record', (await get('SELECT COUNT(*) c FROM payments WHERE id NOT IN (SELECT payment_id FROM payment_settlements)')).c === 0);
    chk('Booked amount equals the provider settlement for every payment', (await get('SELECT COUNT(*) c FROM payments p JOIN payment_settlements s ON s.payment_id=p.id WHERE s.net_settlement_minor <> p.amount_minor')).c === 0);
    chk('No payment is waiting for reconciliation', (await get("SELECT COUNT(*) c FROM reconciliation_cases WHERE status='OPEN'")).c === 0, { open: (await get("SELECT COUNT(*) c FROM reconciliation_cases WHERE status='OPEN'")).c });
    if (sinks.extraChecks) await sinks.extraChecks(chk);
    return { ok: checks.every(c => c.ok), checks };
  }
  const reconciliationCases = async (actor, status) => { authorize(actor, 'ADMIN'); return (await all('SELECT * FROM reconciliation_cases' + (status ? ' WHERE status=?' : '') + ' ORDER BY id DESC LIMIT 200', ...(status ? [status] : []))).map(c => ({ ...c, payload: JSON.parse(c.payload), detail: c.detail ? JSON.parse(c.detail) : null })); };
  const fxRecords = async actor => { authorize(actor, 'ADMIN'); return await all('SELECT * FROM fx_exchange_records ORDER BY id DESC LIMIT 200'); };
  const paymentSettlements = async actor => { authorize(actor, 'ADMIN'); return await all('SELECT * FROM payment_settlements ORDER BY id DESC LIMIT 200'); };
  // Resolving a case only records Finance's documented decision. Booking the money is a separate, explicit step (corrected event or adjustment), never automatic.
  async function resolveReconciliationCase(id, note, actor) {
    authorize(actor, 'ADMIN'); if (!note || String(note).trim().length < 10) throw err('REASON_REQUIRED', 'a documented resolution of at least 10 characters is required');
    return await tx(async () => {
      const c = await get('SELECT * FROM reconciliation_cases WHERE id=?', id); if (!c) throw err('NOT_FOUND'); if (c.status !== 'OPEN') throw err('ALREADY_RESOLVED');
      await run("UPDATE reconciliation_cases SET status='RESOLVED', resolved_by=?, resolved_ms=?, resolution_note=? WHERE id=?", actorId(actor), clock(), note, id);
      await audit(actor, 'RECONCILIATION_CASE_RESOLVED', id, { note }); return { id, status: 'RESOLVED' };
    });
  }
  const ledgerPage = async (actor, limit = 100, offset = 0) => { authorize(actor, 'ADMIN'); return await all('SELECT * FROM ledger ORDER BY id DESC LIMIT ? OFFSET ?', limit, offset); };
  const pendingRewards = async actor => { authorize(actor, 'ADMIN'); return await all("SELECT * FROM pending_rewards WHERE status='PENDING' ORDER BY id"); };
  const auditPage = async (actor, limit = 100) => { authorize(actor, 'ADMIN'); return await all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', limit); };

  return {
    db, env, clock, sinks, tx, cfg, getConfig, setConfig, approvePolicy, authorize,
    ingestPaymentEvent, reversePayment, requestReward, processPending, pointsBalance,
    queueFor, revealMonth, autoReveal, memberResult, upsertProduct, redeem, cancelRedemption, setFulfillment, listOrders, listProducts,
    adminGrant, balances, reconcile, ledgerPage, pendingRewards, auditPage, balance,
    hooks, memberHooks, registrationHooks, verifiedHooks, post, audit, get, all, run, err, actorId, foundation: F, reconciliationCases, fxRecords, paymentSettlements, resolveReconciliationCase
  };
}
module.exports = { createEngine, DEFAULTS };
