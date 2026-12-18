'use strict';
// Referral links, attribution and the (disabled-by-default) bonus. Tracking is always on; a bonus is paid ONLY while a policy that an Admin
// proposed and a DIFFERENT Super Admin approved is active. Nothing here invents an amount: with no active policy no bonus can ever be awarded.
const crypto = require('node:crypto');
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/O/1/I/L: easy to read aloud and type
const SCHEMA = `
CREATE TABLE IF NOT EXISTS referral_codes (
  member TEXT PRIMARY KEY REFERENCES members(member), code TEXT NOT NULL UNIQUE, created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS referral_policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL CHECK (status IN ('PROPOSED','ACTIVE','REJECTED','SUPERSEDED')),
  bonus_points INTEGER NOT NULL CHECK (bonus_points > 0),
  required_contributions INTEGER NOT NULL CHECK (required_contributions >= 1),
  max_qualified_per_referrer INTEGER, max_registrations_per_day INTEGER, qualify_within_days INTEGER,
  proposed_by TEXT NOT NULL, decided_by TEXT, created_ms INTEGER NOT NULL, decided_ms INTEGER, note TEXT,
  shortfall_policy TEXT NOT NULL DEFAULT 'HOLD' CHECK (shortfall_policy IN ('HOLD','REJECT'))
);
CREATE TABLE IF NOT EXISTS referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer TEXT NOT NULL REFERENCES members(member),
  referred TEXT NOT NULL UNIQUE REFERENCES members(member),
  code TEXT NOT NULL, registered_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','QUALIFIED','REJECTED','EXPIRED')),
  reason TEXT, qualified_ms INTEGER, policy_id INTEGER REFERENCES referral_policies(id),
  evidence_payment_id INTEGER REFERENCES payments(id),
  CHECK (referrer <> referred)
);
CREATE INDEX IF NOT EXISTS ix_referrals_referrer ON referrals(referrer, status);
CREATE TABLE IF NOT EXISTS referral_bonuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referral_id INTEGER NOT NULL UNIQUE REFERENCES referrals(id),
  referrer TEXT NOT NULL REFERENCES members(member),
  points INTEGER NOT NULL CHECK (points > 0),
  wallet_entry_id INTEGER NOT NULL REFERENCES wallet_ledger(id),
  policy_id INTEGER NOT NULL REFERENCES referral_policies(id), awarded_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS referral_pending_bonuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT, referral_id INTEGER NOT NULL UNIQUE REFERENCES referrals(id), referrer TEXT NOT NULL REFERENCES members(member),
  points INTEGER NOT NULL CHECK (points > 0), policy_id INTEGER NOT NULL REFERENCES referral_policies(id), evidence_payment_id INTEGER REFERENCES payments(id),
  status TEXT NOT NULL CHECK (status IN ('WAITING','PAID')), queued_ms INTEGER NOT NULL, paid_ms INTEGER
);
CREATE TRIGGER IF NOT EXISTS refpending_no_delete BEFORE DELETE ON referral_pending_bonuses BEGIN SELECT RAISE(ABORT,'held referral bonuses are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS refbonus_no_update BEFORE UPDATE ON referral_bonuses BEGIN SELECT RAISE(ABORT,'referral bonuses are append-only'); END;
CREATE TRIGGER IF NOT EXISTS refbonus_no_delete BEFORE DELETE ON referral_bonuses BEGIN SELECT RAISE(ABORT,'referral bonuses are append-only'); END;
`;
const DAY = 86400e3;
const mask = e => { if (!e) return null; const [l, d] = e.split('@'), dom = d.split('.'); return `${l[0]}***@${dom[0][0]}***.${dom.slice(1).join('.')}`; };

async function attachReferrals(engine, wallet, opts = {}) {
  const { db, get, all, run, tx, err, clock, audit, authorize } = engine;
  const { baseUrl = '' } = opts;
    // Dialect-aware setup. SQLite creates its tables here; PostgreSQL already has them from db/postgres/001_schema.sql.
  let isPg = false;
  try { await all('PRAGMA user_version'); } catch (e) { if (/SQLite-only/.test(e && e.message)) isPg = true; else throw e; }
  let policyCols;
  if (isPg) {
    policyCols = await all("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'referral_policies'");
  } else {
    db.exec(SCHEMA);
    policyCols = await all('PRAGMA table_info(referral_policies)');
  }
  if (policyCols.length && !policyCols.some(c => c.name === 'shortfall_policy')) await run("ALTER TABLE referral_policies ADD COLUMN shortfall_policy TEXT NOT NULL DEFAULT 'HOLD' CHECK (shortfall_policy IN ('HOLD','REJECT'))");
  const F = engine.foundation;
  const SYS = { role: 'SYSTEM', id: 'referrals' };
  await wallet.registerCategory({ code: 'REFERRAL_BONUS', label: 'Referral bonus points', transferable: 1, spendable: 0 });   // may be transferred or gifted (owner decision, Dec 2026); spending is not enabled
  // ---------- codes ----------
  async function ensureCode(member) {
    const have = await get('SELECT code FROM referral_codes WHERE member=?', member); if (have) return have.code;
    for (let i = 0; i < 40; i++) {
      const code = Array.from(crypto.randomBytes(8), b => ALPHABET[b % ALPHABET.length]).join('');
      if (await get('SELECT 1 x FROM referral_codes WHERE code=?', code)) continue;
      await run('INSERT INTO referral_codes(member,code,created_ms) VALUES (?,?,?)', member, code, clock()); return code;
    }
    throw err('CODE_EXHAUSTED', 'could not allocate a referral code');
  }
  engine.memberHooks.push(async member => { await ensureCode(member); });

  // ---------- policy (Admin proposes, a different Super Admin approves; no active policy = no bonus) ----------
  const posInt = (v, name, max) => { if (!Number.isInteger(v) || v < 1 || v > max) throw err('BAD_POLICY', `${name} must be a whole number from 1 to ${max}`); return v; };
  const optInt = (v, name, max) => v == null ? null : posInt(v, name, max);
  const activePolicy = async () => await get("SELECT * FROM referral_policies WHERE status='ACTIVE' ORDER BY id DESC LIMIT 1");
  async function proposePolicy(d, actor) {
    authorize(actor, 'ADMIN');
    const bonus = posInt(d.bonusPoints, 'bonusPoints', 1e6), req = posInt(d.requiredContributions == null ? 1 : d.requiredContributions, 'requiredContributions', 12);
    const capQ = optInt(d.maxQualifiedPerReferrer, 'maxQualifiedPerReferrer', 1e6), capD = optInt(d.maxRegistrationsPerReferrerPerDay, 'maxRegistrationsPerReferrerPerDay', 1e4), win = optInt(d.qualifyWithinDays, 'qualifyWithinDays', 3650);
    const sp = d.shortfallPolicy == null ? 'HOLD' : d.shortfallPolicy;
    if (!['HOLD', 'REJECT'].includes(sp)) throw err('BAD_POLICY', 'shortfallPolicy must be HOLD or REJECT');
    return await tx(async () => {
      const r = await run("INSERT INTO referral_policies(status,bonus_points,required_contributions,max_qualified_per_referrer,max_registrations_per_day,qualify_within_days,proposed_by,created_ms,note,shortfall_policy) VALUES ('PROPOSED',?,?,?,?,?,?,?,?,?)", bonus, req, capQ, capD, win, actor.id, clock(), d.note || null, sp);
      const id = Number(r.lastInsertRowid); await audit(actor, 'REFERRAL_POLICY_PROPOSED', String(id), { bonus, req, capQ, capD, win }); return { id, status: 'PROPOSED' };
    });
  }
  async function decide(id, actor, approve) {
    authorize(actor, 'SUPER_ADMIN');
    return await tx(async () => {
      const p = await get('SELECT * FROM referral_policies WHERE id=?', id); if (!p) throw err('NOT_FOUND');
      if (p.status !== 'PROPOSED') throw err('BAD_STATE', 'only a proposed policy can be decided');
      if (approve && p.proposed_by === actor.id) throw err('SELF_APPROVAL', 'the proposer cannot approve their own policy');
      if (approve) await run("UPDATE referral_policies SET status='SUPERSEDED' WHERE status='ACTIVE'");
      await run('UPDATE referral_policies SET status=?, decided_by=?, decided_ms=? WHERE id=?', approve ? 'ACTIVE' : 'REJECTED', actor.id, clock(), id);
      await audit(actor, approve ? 'REFERRAL_POLICY_ACTIVATED' : 'REFERRAL_POLICY_REJECTED', String(id)); return { id, status: approve ? 'ACTIVE' : 'REJECTED' };
    });
  }
  const approvePolicy = (id, actor) => decide(id, actor, true), rejectPolicy = (id, actor) => decide(id, actor, false);
  async function deactivatePolicy(actor) {
    authorize(actor, 'SUPER_ADMIN');
    return await tx(async () => { const n = (await run("UPDATE referral_policies SET status='SUPERSEDED' WHERE status='ACTIVE'")).changes; await audit(actor, 'REFERRAL_BONUSES_DISABLED', null, { policies: n }); return { disabled: n }; });
  }
  async function listPolicies(actor) { authorize(actor, 'ADMIN'); return await all('SELECT * FROM referral_policies ORDER BY id DESC'); }

  // ---------- attribution (only at registration; one referrer per member, ever) ----------
  async function attribute({ member, referralCode }) {
    if (!referralCode) return;
    const code = String(referralCode).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const owner = await get('SELECT member FROM referral_codes WHERE code=?', code); if (!owner) return;   // unknown code: registration proceeds unattributed
    const pol = await activePolicy(); let status = 'PENDING', reason = null;
    if (owner.member === member) { status = 'REJECTED'; reason = 'SELF_REFERRAL'; }
    else if (pol && pol.max_registrations_per_day != null) {
      const n = (await get('SELECT COUNT(*) c FROM referrals WHERE referrer=? AND registered_ms>?', owner.member, clock() - DAY)).c;
      if (n >= pol.max_registrations_per_day) { status = 'REJECTED'; reason = 'DAILY_LIMIT'; }
    }
    if (status === 'REJECTED' && owner.member === member) return;   // the CHECK forbids a self row; nothing to record
    await run('INSERT INTO referrals(referrer,referred,code,registered_ms,status,reason) VALUES (?,?,?,?,?,?)', owner.member, member, code, clock(), status, reason);
    await audit(SYS, 'REFERRAL_RECORDED', member, { referrer: owner.member, status, reason });
  }
  engine.registrationHooks.push(attribute);

  // ---------- qualification and bonus ----------
  // Runs inside the verified-payment transaction and again when an email is verified. Idempotent: a referral is decided once.
  async function evaluate(member, paymentId = null) {
    const r = await get("SELECT * FROM referrals WHERE referred=? AND status='PENDING'", member); if (!r) return null;
    const pol = await activePolicy(); if (!pol) return null;                                   // bonuses disabled: stays pending, nothing awarded
    const u = await get('SELECT email_verified_ms FROM users WHERE member=?', member); if (!u || !u.email_verified_ms) return null;   // registration must be verified
    const fail = async (status, reason) => { await run('UPDATE referrals SET status=?, reason=? WHERE id=? AND status=?', status, reason, r.id, 'PENDING'); await audit(SYS, 'REFERRAL_' + status, String(r.id), { reason }); return { status, reason }; };
    if (pol.qualify_within_days != null && clock() > r.registered_ms + pol.qualify_within_days * DAY) return await fail('EXPIRED', 'QUALIFY_WINDOW_PASSED');
    const refMember = await get('SELECT m.status, u.email_verified_ms v FROM members m LEFT JOIN users u ON u.member=m.member WHERE m.member=?', r.referrer);
    if (!refMember || refMember.status !== 'ACTIVE' || !refMember.v) return await fail('REJECTED', 'REFERRER_INELIGIBLE');
    const pays = await all("SELECT id FROM payments WHERE member=? AND kind='MONTHLY' AND status='VERIFIED' AND verified_ms>=? ORDER BY id", member, pol.decided_ms);   // only contributions made while the policy was active
    if (pays.length < pol.required_contributions) return null;
    if (pol.max_qualified_per_referrer != null && (await get("SELECT COUNT(*) c FROM referrals WHERE referrer=? AND status='QUALIFIED'", r.referrer)).c >= pol.max_qualified_per_referrer) return await fail('REJECTED', 'REFERRER_CAP');
    const evidence = pays[pol.required_contributions - 1].id;
    return await settle(r, pol, evidence);
  }
  // Owner rules: referral bonuses are paid ONLY from the 5% Referral Reserve, every bonus is a ledger entry, and nothing is credited without
  // available funds. A shortfall is held (first in, first out) or refused according to the approved policy. The A-F pool is never touched.
  const cost = async (points) => points * await F.pointValueMinor(clock());
  const entriesFor = async points => { const c = await cost(points); return [{ account: 'REWARD_RESERVE', amount: -c }, { account: 'OBLIG_REFERRAL', amount: c }]; };
  async function pay(referralId, referrer, points, policyId) {
    const w0 = clock();
    await engine.post('refbonus:' + referralId, 'REFERRAL_BONUS', await entriesFor(points), { member: referrer, ts: w0, txnType: 'REFERRAL_BONUS', meta: { referral: referralId, policy: policyId } });
    const w = await wallet.credit({ member: referrer, category: 'REFERRAL_BONUS', amount: points, type: 'REFERRAL_BONUS', ref: 'referral:' + referralId, idemKey: 'referral:' + referralId });
    await run('INSERT INTO referral_bonuses(referral_id,referrer,points,wallet_entry_id,policy_id,awarded_ms) VALUES (?,?,?,?,?,?)', referralId, referrer, points, w.entryId, policyId, clock());
  }
  async function settle(r, pol, evidence) {
    const entries = await entriesFor(pol.bonus_points);
    if (await F.canPost('refbonus:' + r.id, entries)) {
      await run("UPDATE referrals SET status='QUALIFIED', qualified_ms=?, policy_id=?, evidence_payment_id=? WHERE id=? AND status='PENDING'", clock(), pol.id, evidence, r.id);
      await pay(r.id, r.referrer, pol.bonus_points, pol.id);
      await audit(SYS, 'REFERRAL_BONUS_AWARDED', String(r.id), { referrer: r.referrer, points: pol.bonus_points, policy: pol.id, evidencePayment: evidence });
      return { status: 'QUALIFIED', points: pol.bonus_points };
    }
    if (pol.shortfall_policy === 'REJECT') {
      await run("UPDATE referrals SET status='REJECTED', reason='RESERVE_INSUFFICIENT', policy_id=?, evidence_payment_id=? WHERE id=? AND status='PENDING'", pol.id, evidence, r.id);
      await audit(SYS, 'REFERRAL_BONUS_REFUSED_NO_FUNDS', String(r.id), { referrer: r.referrer, points: pol.bonus_points, policy: pol.id });
      return { status: 'REJECTED', reason: 'RESERVE_INSUFFICIENT' };
    }
    await run("UPDATE referrals SET status='QUALIFIED', qualified_ms=?, policy_id=?, evidence_payment_id=? WHERE id=? AND status='PENDING'", clock(), pol.id, evidence, r.id);
    await run("INSERT INTO referral_pending_bonuses(referral_id,referrer,points,policy_id,evidence_payment_id,status,queued_ms) VALUES (?,?,?,?,?,'WAITING',?)", r.id, r.referrer, pol.bonus_points, pol.id, evidence, clock());
    await audit(SYS, 'REFERRAL_BONUS_HELD_NO_FUNDS', String(r.id), { referrer: r.referrer, points: pol.bonus_points, policy: pol.id });
    return { status: 'QUALIFIED', points: 0, held: pol.bonus_points };
  }
  // Strict first in, first out: a later, smaller bonus never jumps ahead of an earlier one.
  async function releaseHeld() {
    let n = 0;
    for (const h of await all("SELECT * FROM referral_pending_bonuses WHERE status='WAITING' ORDER BY id")) {
      if (!(await F.canPost('refbonus:' + h.referral_id, await entriesFor(h.points)))) break;
      await pay(h.referral_id, h.referrer, h.points, h.policy_id);
      await run("UPDATE referral_pending_bonuses SET status='PAID', paid_ms=? WHERE id=?", clock(), h.id);
      await audit(SYS, 'REFERRAL_HELD_BONUS_PAID', String(h.referral_id), { referrer: h.referrer, points: h.points }); n++;
    }
    return n;
  }
  engine.hooks.push(async ev => { if (ev.kind === 'MONTHLY') { if (ev.member) await evaluate(ev.member, ev.paymentId); await releaseHeld(); } });   // monthly payments are what fund the reserve
  engine.verifiedHooks.push(async ({ member }) => { await evaluate(member); });

  // ---------- dashboards ----------
  async function myReferral(member) {
    const code = await ensureCode(member), pol = await activePolicy();
    const rows = await all('SELECT r.id, r.referred, r.status, r.reason, r.registered_ms, r.qualified_ms, u.email FROM referrals r LEFT JOIN users u ON u.member=r.referred WHERE r.referrer=? ORDER BY r.id DESC', member);
    const count = s => rows.filter(r => r.status === s).length;
    const earned = (await get('SELECT COALESCE(SUM(points),0) s FROM referral_bonuses WHERE referrer=?', member)).s;
    const held = (await get("SELECT COALESCE(SUM(points),0) s FROM referral_pending_bonuses WHERE referrer=? AND status='WAITING'", member)).s;
    return { code, link: `${baseUrl}/register?ref=${code}`, bonusesActive: !!pol, heldPoints: held,
      totals: { registrations: rows.length, qualified: count('QUALIFIED'), pending: count('PENDING'), rejected: count('REJECTED') + count('EXPIRED'), earnedPoints: earned },
      referrals: rows.map(r => ({ id: r.id, who: mask(r.email), status: r.status, reason: r.reason, registeredMs: r.registered_ms, qualifiedMs: r.qualified_ms })) };
  }
  async function adminReport(actor) {
    authorize(actor, 'ADMIN');
    const by = await all('SELECT status, COUNT(*) n FROM referrals GROUP BY status ORDER BY status');
    const awarded = await get('SELECT COUNT(*) n, COALESCE(SUM(points),0) s FROM referral_bonuses');
    const walletSum = (await get("SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE category='REFERRAL_BONUS'")).s;
    const top = await all("SELECT referrer, COUNT(*) n FROM referrals GROUP BY referrer ORDER BY n DESC, referrer LIMIT 10");
    const w = await get("SELECT COUNT(*) n, COALESCE(SUM(points),0) s FROM referral_pending_bonuses WHERE status='WAITING'");
    return { activePolicy: await activePolicy(), byStatus: by, bonuses: { count: awarded.n, points: awarded.s }, walletReconciles: walletSum === awarded.s, topReferrers: top,
      funding: { source: 'REWARD_RESERVE', reserveMinor: await engine.balance('REWARD_RESERVE'), obligationMinor: await engine.balance('OBLIG_REFERRAL'), waitingBonuses: w.n, waitingPoints: w.s } };
  }
  const prevChecks = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prevChecks) await prevChecks(chk);
    const pv = await F.pointValueMinor(clock()), points = (await get("SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE category='REFERRAL_BONUS'")).s;
    chk('Referral obligation equals referral bonus points outstanding', (await engine.balance('OBLIG_REFERRAL')) + (engine.backedPoints ? await engine.backedPoints('REFERRAL_BONUS') : 0) * pv === points * pv, { points });
    chk('Referral bonuses are funded only from the Referral Reserve (never the A-F pool)', (await get("SELECT COUNT(*) c FROM ledger WHERE type='REFERRAL_BONUS' AND account NOT IN ('REWARD_RESERVE','OBLIG_REFERRAL')")).c === 0);
    chk('Every referral bonus has a ledger entry', (await get("SELECT COUNT(*) c FROM referral_bonuses b WHERE NOT EXISTS (SELECT 1 FROM finance_transactions t WHERE t.event='refbonus:' || b.referral_id AND t.type='REFERRAL_BONUS')")).c === 0);
  };
  return { ensureCode, releaseHeld, proposePolicy, approvePolicy, rejectPolicy, deactivatePolicy, listPolicies, activePolicy, attribute, evaluate, myReferral, adminReport };
}
module.exports = { attachReferrals, SCHEMA };
