'use strict';
// Point transfers and GIFTS between members by 8-digit Member ID (S12). Any category flagged transferable can move (owner decision Dec 2026: Purchased, Referral bonus, Campaign bonus and Network points).
// A GIFT is a transfer with its own record type (ref GF-..., rule_id NULL, wallet types GIFT_OUT/GIFT_IN). Owner decision (Dec 2026): 5% of every gift (rounded up to a whole point, taken from what the
// recipient gets) goes 100% to the Edir & Badge Account. Those points leave the wallets and the backing liability of their type is released into the money ledger (GIFT_FEE: OBLIG_x -> GIFT_FEE_EDIR, 1 point = 1 ETB).
// Only types whose backing liability is certain can be gifted: Purchased, Referral bonus and Network points. Campaign bonus points are sponsor-funded: gifting them waits for an owner decision.
// A TRANSFER keeps the versioned TRANSFER_FEE rule (owner decision 16 Dec 2026: 10%, minimum 20 points) and, like a gift fee, its fee goes 100% to the Edir & Badge Account
// (TRANSFER_FEE_EDIR) by releasing the backing liability, the same way. Transfers made before that decision keep their fee held as points in Network Point Monthly Income (legacy rows).
// Owner decisions: the sender re-confirms their password; minimum 20 points; fee 5% (versioned TRANSFER_FEE rule) rounded UP to a whole point and
// DEDUCTED FROM THE RECIPIENT (master spec 13 Nov); the fee is held by the platform in the separate Network Point Monthly Income account (no payouts yet).
// Transfers move wallet points only: they never touch the money ledger (the purchased-points liability keeps backing members' points AND the held fees).
// Off until a Super Admin enables it. Every transfer is atomic, idempotent on the sender's key, append-only, and audited.
const crypto = require('crypto'), M = require('./money');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS transfer_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS member_point_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE,
  sender TEXT NOT NULL REFERENCES members(member), recipient TEXT NOT NULL REFERENCES members(member),
  recipient_member_no TEXT NOT NULL CHECK (length(recipient_member_no) = 8),
  category TEXT NOT NULL REFERENCES point_categories(code), idem_key TEXT NOT NULL,
  points INTEGER NOT NULL CHECK (points > 0), fee_points INTEGER NOT NULL CHECK (fee_points >= 0), received_points INTEGER NOT NULL CHECK (received_points > 0),
  fee_bps INTEGER NOT NULL, rule_id INTEGER REFERENCES allocation_rules(id), rule_version INTEGER,
  status TEXT NOT NULL CHECK (status = 'COMPLETED'), created_ms INTEGER NOT NULL,
  UNIQUE (sender, idem_key), CHECK (sender <> recipient), CHECK (points = fee_points + received_points)
);
CREATE INDEX IF NOT EXISTS ix_member_transfers_sender ON member_point_transfers(sender, id);
CREATE INDEX IF NOT EXISTS ix_member_transfers_recipient ON member_point_transfers(recipient, id);
CREATE TRIGGER IF NOT EXISTS member_transfers_no_update BEFORE UPDATE ON member_point_transfers BEGIN SELECT RAISE(ABORT,'point transfers are append-only'); END;
CREATE TRIGGER IF NOT EXISTS member_transfers_no_delete BEFORE DELETE ON member_point_transfers BEGIN SELECT RAISE(ABORT,'point transfers are append-only'); END;
`;
const HOLDER = 'NETWORK_POINT_MONTHLY_INCOME', DEFAULT_CATEGORY = 'PURCHASED';
const TRANSFER_FEE_BPS = 1000, TRANSFER_FEE_ACCOUNT = 'TRANSFER_FEE_EDIR', GIFT_FEE_BPS = 500, GIFT_FEE_ACCOUNT = 'GIFT_FEE_EDIR', GIFT_BACKING = { PURCHASED: 'OBLIG_PURCHASED', REFERRAL_BONUS: 'OBLIG_REFERRAL', NETWORK: 'OBLIG_NETWORK' };

async function attachTransfers(engine, wallet, accounts) {
  const { db, get, all, run, tx, err, clock, audit, authorize } = engine;
  db.exec(SCHEMA);
  await run("INSERT OR IGNORE INTO transfer_config(key,value) VALUES ('enabled','false')");
  const enabled = async () => JSON.parse((await get("SELECT value FROM transfer_config WHERE key='enabled'")).value);
  // Owner decision 16 Dec 2026: the transfer fee is 10% and goes to Edir & Badge. A database created before that has the old 5% rule: bring it to 10% with a recorded,
  // audited rule version (proposed and approved under the owner's decision), so the rule history shows exactly when and why it changed. Nothing changes if it is already 10%.
  {
    const cur = await engine.foundation.activeRule('TRANSFER_FEE');
    if (cur && cur.params.fee_bps !== TRANSFER_FEE_BPS) {
      const reason = 'Owner decision 16 December 2026: transfer fee 10% (was 5%), paid 100% to the Edir & Badge Account';
      const pr = await engine.foundation.proposeRule({ type: 'TRANSFER_FEE', params: { ...cur.params, fee_bps: TRANSFER_FEE_BPS }, reason }, { role: 'SUPER_ADMIN', id: 'owner-decision-2026-12-16' });
      await engine.foundation.approveRule(pr.id, { role: 'SUPER_ADMIN', id: 'owner-decision-2026-12-16-approval' });
    }
  }
  const rule = async () => { const r = await engine.foundation.activeRule('TRANSFER_FEE'); if (!r) throw err('NO_TRANSFER_RULE', 'no approved transfer fee rule'); return r; };

  // Fee rounds UP, so a transfer can never be free by splitting it into tiny pieces and the platform never rounds in the sender's favour.
  function price(points, r) {
    if (!Number.isSafeInteger(points) || points <= 0 || points > 1e9) throw err('BAD_AMOUNT', 'points must be a positive whole number of at most 1,000,000,000');   // also keeps the fee arithmetic exact
    if (points < r.params.min_points) throw err('BELOW_MINIMUM', `the minimum transfer is ${r.params.min_points} points`);
    const fee = Math.ceil(points * r.params.fee_bps / 10000), received = points - fee;
    if (received < 1) throw err('BAD_AMOUNT', 'amount is too small to leave at least 1 point after the fee');
    return { points, feePoints: fee, receivedPoints: received, feeBps: r.params.fee_bps };
  }
  const KINDS = ['TRANSFER', 'GIFT'];
  const kindOf = k => { const v = k === undefined || k === null ? 'TRANSFER' : String(k).toUpperCase(); if (!KINDS.includes(v)) throw err('BAD_REQUEST', 'kind must be TRANSFER or GIFT'); return v; };
  // A gift keeps the same minimum and rounding rules but charges nothing: the recipient gets every point sent.
  function priceFor(kind, points, r) { return kind === 'GIFT' ? price(points, { ...r, params: { ...r.params, fee_bps: GIFT_FEE_BPS } }) : price(points, r); }
  async function quote(points, kind) { const r = await rule(), k = kindOf(kind); return { kind: k, ...priceFor(k, Number(points), r), ruleVersion: r.version, enabled: await enabled() }; }
  async function configure(d, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (typeof d.enabled !== 'boolean') throw err('BAD_CONFIG', 'enabled must be true or false');
    return await tx(async () => { const old = { enabled: await enabled() }; await run("UPDATE transfer_config SET value=? WHERE key='enabled'", JSON.stringify(d.enabled)); await audit(actor, 'TRANSFER_CONFIG_CHANGED', null, { old, now: { enabled: d.enabled } }); return { enabled: d.enabled }; });
  }
  async function settings(actor) { authorize(actor, 'ADMIN'); const r = await rule(); return { enabled: await enabled(), feeBps: r.params.fee_bps, minPoints: r.params.min_points, ruleVersion: r.version }; }

  async function transfer({ actor, toMemberNo, points, password, idemKey, category, kind }) {
    if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN');
    if (!(await enabled())) throw err('FEATURE_DISABLED', 'transfers are not available yet');
    if (typeof idemKey !== 'string' || idemKey.length < 8 || idemKey.length > 80) throw err('BAD_REQUEST', 'idemKey of 8 to 80 characters required');
    if (!/^\d{8}$/.test(String(toMemberNo))) throw err('BAD_MEMBER_NO', 'Member ID must be exactly 8 digits');
    const r = await rule(), k = kindOf(kind), p = priceFor(k, points, r), CATEGORY = category === undefined || category === null ? DEFAULT_CATEGORY : String(category);
    if (!/^[A-Z_]{3,40}$/.test(CATEGORY)) throw err('BAD_REQUEST', 'unknown point type');
    const again = await get('SELECT * FROM member_point_transfers WHERE sender=? AND idem_key=?', actor.id, idemKey);
    if (again) { if (again.recipient_member_no !== String(toMemberNo) || again.points !== points || again.category !== CATEGORY || kindFromRef(again.ref) !== k) throw err('IDEM_CONFLICT', 'that key was already used for a different transfer'); return { ...view(again), duplicate: true }; }
    await accounts.confirmPassword(actor, password);                                 // wrong password counts toward lockout; checked before anything moves
    return await tx(async () => {
      const dup = await get('SELECT * FROM member_point_transfers WHERE sender=? AND idem_key=?', actor.id, idemKey); if (dup) return { ...view(dup), duplicate: true };
      const s = await get('SELECT status FROM members WHERE member=?', actor.id); if (!s || s.status !== 'ACTIVE') throw err('FORBIDDEN', 'your account cannot transfer points');
      const to = await get('SELECT n.member, m.status FROM member_numbers n JOIN members m ON m.member=n.member WHERE n.member_no=?', String(toMemberNo));
      if (!to || to.status !== 'ACTIVE') throw err('NOT_FOUND', 'no active member has that ID');
      if (to.member === actor.id) throw err('SELF_TRANSFER', 'you cannot transfer points to yourself');
      const cat = await get('SELECT transferable FROM point_categories WHERE code=?', CATEGORY); if (!cat || !cat.transferable) throw err('NOT_TRANSFERABLE', 'these points cannot be transferred');
      if (!GIFT_BACKING[CATEGORY]) throw err('NOT_TRANSFERABLE', 'these points cannot be sent or gifted yet');   // the fee is released from the backing liability of the type: only types with a certain backing can move
      const ref = (k === 'GIFT' ? 'GF-' : 'PT-') + crypto.randomBytes(6).toString('hex').toUpperCase(), OUT = k === 'GIFT' ? 'GIFT_OUT' : 'TRANSFER_OUT', IN = k === 'GIFT' ? 'GIFT_IN' : 'TRANSFER_IN';
      const out = await wallet.debit({ member: actor.id, category: CATEGORY, amount: p.points, type: OUT, ref, idemKey: 'transfer-out:' + ref });
      await wallet.credit({ member: to.member, category: CATEGORY, amount: p.receivedPoints, type: IN, ref, idemKey: 'transfer-in:' + ref });
      if (p.feePoints > 0) await engine.post((k === 'GIFT' ? 'giftfee:' : 'transferfee:') + ref, k === 'GIFT' ? 'GIFT_FEE' : 'TRANSFER_FEE', [{ account: GIFT_BACKING[CATEGORY], amount: -p.feePoints * 100 }, { account: k === 'GIFT' ? GIFT_FEE_ACCOUNT : TRANSFER_FEE_ACCOUNT, amount: p.feePoints * 100 }], { member: actor.id, txnType: k === 'GIFT' ? 'GIFT_FEE' : 'TRANSFER_FEE', meta: { ref, category: CATEGORY } });   // 1 point = 1 ETB = 100 minor; the whole fee goes to Edir & Badge
      const id = Number((await run('INSERT INTO member_point_transfers(ref,sender,recipient,recipient_member_no,category,idem_key,points,fee_points,received_points,fee_bps,rule_id,rule_version,status,created_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        ref, actor.id, to.member, String(toMemberNo), CATEGORY, idemKey, p.points, p.feePoints, p.receivedPoints, p.feeBps, k === 'GIFT' ? null : r.id, k === 'GIFT' ? null : r.version, 'COMPLETED', clock())).lastInsertRowid);
      await audit(actor, k === 'GIFT' ? 'POINT_GIFT' : 'POINT_TRANSFER', ref, { to: to.member, category: CATEGORY, points: p.points, fee: p.feePoints, received: p.receivedPoints });
      return { ...view(await get('SELECT * FROM member_point_transfers WHERE id=?', id)), duplicate: false };
    });
  }
  // What a member sees: their own side only. The sender sees the recipient's Member ID; the recipient sees the sender's, never emails.
  const kindFromRef = ref => String(ref).startsWith('GF-') ? 'GIFT' : 'TRANSFER';
  const view = r => ({ kind: kindFromRef(r.ref), category: r.category, ref: r.ref, status: r.status, points: r.points, feePoints: r.fee_points, receivedPoints: r.received_points, recipientMemberNo: r.recipient_member_no, createdMs: r.created_ms });
  async function myTransfers(actor) {
    if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN');
    const rows = await all('SELECT t.*, n.member_no sender_no FROM member_point_transfers t JOIN member_numbers n ON n.member=t.sender WHERE t.sender=? OR t.recipient=? ORDER BY t.id DESC LIMIT 200', actor.id, actor.id);
    return rows.map(r => r.sender === actor.id ? { direction: 'SENT', ...view(r) } : { direction: 'RECEIVED', kind: kindFromRef(r.ref), category: r.category, ref: r.ref, status: r.status, points: r.received_points, senderMemberNo: r.sender_no, createdMs: r.created_ms });
  }
  const heldFees = async () => { let n = 0; for (const c of await all('SELECT code FROM point_categories')) n += await wallet.holdingTotal(c.code, HOLDER); return n; };
  async function adminReport(actor) {
    authorize(actor, 'ADMIN'); const t = await get('SELECT COUNT(*) n, COALESCE(SUM(points),0) pts, COALESCE(SUM(fee_points),0) fee FROM member_point_transfers');
    return { enabled: await enabled(), transfers: t.n, pointsMoved: t.pts, feePoints: t.fee, networkPointMonthlyIncome: await heldFees(), gifts: (await get("SELECT COUNT(*) n, COALESCE(SUM(points),0) pts, COALESCE(SUM(fee_points),0) feePoints FROM member_point_transfers WHERE ref LIKE 'GF-%'")), giftFeesToEdirBadgeMinor: (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE account=?", GIFT_FEE_ACCOUNT)).s, payoutsEnabled: false };
  }

  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    const t = await get("SELECT COALESCE(SUM(fee_points),0) fee, COALESCE(SUM(points),0) pts, COALESCE(SUM(received_points),0) rec FROM member_point_transfers WHERE ref NOT LIKE 'GF-%'");
    const tl = await get("SELECT COALESCE(SUM(fee_points),0) fee FROM member_point_transfers x WHERE ref NOT LIKE 'GF-%' AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.event = 'transferfee:' || x.ref)");   // legacy: fee held as points (before the Edir decision)
    const te = await get("SELECT COALESCE(SUM(fee_points),0) fee FROM member_point_transfers x WHERE ref NOT LIKE 'GF-%' AND EXISTS (SELECT 1 FROM ledger l WHERE l.event = 'transferfee:' || x.ref AND l.account = ?)", TRANSFER_FEE_ACCOUNT);
    const g = await get("SELECT COALESCE(SUM(fee_points),0) fee, COALESCE(SUM(points),0) pts, COALESCE(SUM(received_points),0) rec FROM member_point_transfers WHERE ref LIKE 'GF-%'");
    chk('Legacy transfer fees held as points equal the fees charged on those transfers', (await heldFees()) === tl.fee, { held: tl.fee });
    chk('Transfer fees since the Edir decision are in the money ledger, 100% in the Edir & Badge transfer-fee account', (await get('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE account=?', TRANSFER_FEE_ACCOUNT)).s === te.fee * 100);
    chk('Every transfer balances: sent = received + fee (no points created or lost)', t.pts === t.rec + t.fee && (await get("SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE type IN ('TRANSFER_OUT','TRANSFER_IN')")).s + t.fee === 0);
    chk('Every gift balances: sent = received + 5% fee, and the wallets lose exactly the fee', g.pts === g.rec + g.fee && (await get("SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE type IN ('GIFT_OUT','GIFT_IN')")).s + g.fee === 0);
    chk('Gift fees are 5% rounded up, carry no fee rule, and the money ledger holds exactly 100% of them in the Edir & Badge gift-fee account', (await get(`SELECT COUNT(*) c FROM member_point_transfers WHERE ref LIKE 'GF-%' AND (rule_id IS NOT NULL OR fee_bps <> ${GIFT_FEE_BPS} OR fee_points * 10000 < points * ${GIFT_FEE_BPS} OR (fee_points - 1) * 10000 >= points * ${GIFT_FEE_BPS})`)).c === 0 && (await get('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE account=?', GIFT_FEE_ACCOUNT)).s === g.fee * 100);
    chk('Transfers move points only: the money ledger sees nothing but the fee entry', (await get("SELECT COUNT(*) c FROM ledger WHERE type LIKE '%TRANSFER%' AND type <> 'TRANSFER_FEE'")).c === 0);
  };
  return { configure, settings, quote, transfer, myTransfers, adminReport, HOLDER };
}
module.exports = { attachTransfers, SCHEMA };
