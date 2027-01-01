'use strict';
// UNIFIED POINTS WALLET, slice 4 (owner decision 16 Dec 2026, plan approved 18 Dec 2026): a member has ONE spendable total. Sending, gifting, donating and buying in the shop all take points from that one total;
// the member never chooses a point type and never sees an order. Each action keeps its own conditions and fees (transfer 10%, gift 5%, minimum 20 points for both, both fees 100% to Edir & Badge).
// How it works inside (internal accounting only):
//  * Every point sits in wallet_ledger under its SOURCE (Purchased, Referral bonus, Network, Campaign bonus, Level reward, Earlier reward (legacy), Received). The source is information ("what I earned from where"); nothing is merged away.
//  * Level reward and legacy points live in the engine `points` table. When they are used they are first MOVED into the wallet (points row -x, OBLIG_AF or OBLIG_RESERVE -> OBLIG_UNIFIED, wallet +x). Nothing is deleted.
//  * The cash behind each point is a liability. Using points first moves the liability of the points used into the one OBLIG_UNIFIED account (a "sweep", logged in unified_backing), then the action pays out of OBLIG_UNIFIED:
//    fee -> Edir & Badge; donation -> the beneficiary's restricted ledger (ETB payable, 1 point = 1 ETB); shop -> SUPPLIER_PAYABLE (never "paid" before a verified bank confirmation).
//  * Campaign bonus points follow the campaign settings exactly as they are today (no extra limit is added here). Task Points stay off: no rule, no fund.
//  * Everything is atomic, idempotent on the member's key, append-only and audited; OFF until a Super Admin turns it on. Existing balances are NOT bulk-moved: report() shows what would move; bulkSweep() needs the Super Admin's explicit confirmation.
const crypto = require('crypto'), M = require('./money');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS wallet_flow_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS unified_backing (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, member TEXT NOT NULL REFERENCES members(member),
  category TEXT NOT NULL REFERENCES point_categories(code), points INTEGER NOT NULL CHECK (points <> 0), kind TEXT NOT NULL, ref TEXT, idem_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS ix_unified_backing_member ON unified_backing(member, category);
CREATE TRIGGER IF NOT EXISTS unified_backing_no_update BEFORE UPDATE ON unified_backing BEGIN SELECT RAISE(ABORT,'unified backing log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS unified_backing_no_delete BEFORE DELETE ON unified_backing BEGIN SELECT RAISE(ABORT,'unified backing log is append-only'); END;
CREATE TABLE IF NOT EXISTS wallet_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, member TEXT NOT NULL REFERENCES members(member),
  kind TEXT NOT NULL CHECK (kind IN ('SEND','GIFT','DONATE','SHOP')), idem_key TEXT NOT NULL,
  points INTEGER NOT NULL CHECK (points > 0), fee_points INTEGER NOT NULL CHECK (fee_points >= 0), net_points INTEGER NOT NULL CHECK (net_points >= 0),
  target TEXT, status TEXT NOT NULL CHECK (status = 'COMPLETED'), created_ms INTEGER NOT NULL, UNIQUE (member, idem_key), CHECK (points = fee_points + net_points)
);
CREATE INDEX IF NOT EXISTS ix_wallet_actions_member ON wallet_actions(member, id);
CREATE TRIGGER IF NOT EXISTS wallet_actions_no_update BEFORE UPDATE ON wallet_actions BEGIN SELECT RAISE(ABORT,'wallet actions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS wallet_actions_no_delete BEFORE DELETE ON wallet_actions BEGIN SELECT RAISE(ABORT,'wallet actions are append-only'); END;
`;
// The liability that stands behind each source before its points are swept into OBLIG_UNIFIED. RECEIVED points are always already in OBLIG_UNIFIED.
const LIAB = { PURCHASED: 'OBLIG_PURCHASED', REFERRAL_BONUS: 'OBLIG_REFERRAL', NETWORK: 'OBLIG_NETWORK', LIVE_AD: 'OBLIG_LIVE_AD', CAMPAIGN_BONUS: 'OBLIG_CAMPAIGN_WALLET', LEVEL_REWARD: 'OBLIG_AF', LEGACY_RESERVE: 'OBLIG_RESERVE', TASK: 'OBLIG_TASK' };
const ENGINE_SRC = { LEVEL_REWARD: 'AF', LEGACY_RESERVE: 'RESERVE' };
const ORDER = ['RECEIVED', 'LEGACY_RESERVE', 'PURCHASED', 'REFERRAL_BONUS', 'NETWORK', 'LIVE_AD', 'CAMPAIGN_BONUS', 'TASK', 'LEVEL_REWARD'];   // internal only; every point is worth the same
const LABELS = { RECEIVED: 'Points received from members', LEVEL_REWARD: 'Level reward points', LEGACY_RESERVE: 'Earlier reward points (legacy)' };
const KINDS = { SEND: 'TRANSFER', GIFT: 'GIFT' };

async function attachPointsFlow(engine, wallet, accounts, transfers) {
  const { db, get, all, run, tx, err, clock, audit, authorize, post } = engine;
  await db.exec(SCHEMA);
  const F = engine.foundation;
  await F.registerAccount({ code: 'OBLIG_UNIFIED', label: 'Unified points liability: cash set aside for every point in the one wallet (never income)', grp: 'REWARD_ACCOUNT', kind: 'OBLIGATION', mayGoNegative: 0 });
  await F.registerAccount({ code: 'SUPPLIER_PAYABLE', label: 'Payable to product suppliers for shop orders paid with points (paid only after verified bank confirmation)', grp: 'SPONSOR', kind: 'OBLIGATION', mayGoNegative: 0 });
  for (const [code, label] of Object.entries(LABELS)) await wallet.registerCategory({ code, label, transferable: 0, spendable: 0 });   // flags 0: the older per-type paths never touch these; only this module does
  await run("INSERT OR IGNORE INTO wallet_flow_config(key,value) VALUES ('enabled','false')");
  const enabled = async () => JSON.parse((await get("SELECT value FROM wallet_flow_config WHERE key='enabled'")).value);
  const PV = 100;                                                                      // 1 point = 1 ETB = 100 minor (owner decision)
  const backed = async (member, cat) => (await get('SELECT COALESCE(SUM(points),0) s FROM unified_backing WHERE member=? AND category=?', member, cat)).s;
  const logBacking = async (member, cat, points, kind, ref, key) => { await run('INSERT INTO unified_backing(ts_ms,member,category,points,kind,ref,idem_key) VALUES (?,?,?,?,?,?,?)', clock(), member, cat, points, kind, ref, key); };
  engine.backedPoints = async cat => (await get('SELECT COALESCE(SUM(points),0) s FROM unified_backing WHERE category=?', cat)).s;   // read by the older per-source reconciliation checks
  engine.walletFlow = { enabled };
  engine.walletFees = async kind => (await get('SELECT COALESCE(SUM(fee_points),0) s FROM wallet_actions WHERE kind=?', kind)).s;   // read by the older transfer / gift fee checks

  async function engineToWallet(member, cat, x, ref) {      // Level reward / legacy points: engine `points` table -> wallet, liability OBLIG_AF / OBLIG_RESERVE -> OBLIG_UNIFIED
    const src = ENGINE_SRC[cat], period = await M.periodOf(clock());
    await run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', clock(), member, src, -x, 'TO_UNIFIED_WALLET', ref, period, `tou:${ref}:${src}`);
    await post(`tou:${ref}:${src}`, 'TO_UNIFIED_WALLET', [{ account: LIAB[cat], amount: -x * PV }, { account: 'OBLIG_UNIFIED', amount: x * PV }], { member, period, txnType: 'TO_UNIFIED_WALLET', meta: { ref, source: src } });
    await wallet.credit({ member, category: cat, amount: x, type: 'FROM_ENGINE', ref, idemKey: `tou-w:${ref}:${src}` });
    await logBacking(member, cat, x, 'MOVE_IN', ref, `bk-move:${ref}:${src}`);
  }
  // What the member has in total, by source (wallet part + the part still in the engine table).
  async function holdings(member) {
    const out = [];
    for (const cat of ORDER) { const w = await wallet.balance(member, cat), e = ENGINE_SRC[cat] ? await engine.pointsBalance(member, ENGINE_SRC[cat]) : 0; if (w + e > 0) out.push({ category: cat, wallet: w, engine: e, points: w + e }); }
    return out;
  }
  const usable = async member => (await holdings(member)).reduce((a, x) => a + x.points, 0);
  // Take `need` points out of the member's wallet (internal order, never shown). Runs inside the caller's transaction. Each part's liability is first swept into OBLIG_UNIFIED, then the points are debited.
  async function draw(member, need, ref) {
    let left = need; const parts = [];
    for (const cat of ORDER) {
      if (left <= 0) break;
      let bal = await wallet.balance(member, cat);
      if (ENGINE_SRC[cat] && bal < left) { const m = Math.min(await engine.pointsBalance(member, ENGINE_SRC[cat]), left - bal); if (m > 0) { await engineToWallet(member, cat, m, ref); bal += m; } }
      const take = Math.min(bal, left); if (take <= 0) continue;
      const s = Math.max(0, take - await backed(member, cat));
      if (s > 0) { if (!LIAB[cat]) throw err('INTERNAL', 'unbacked points of a type without a liability'); await post(`sweep:${ref}:${cat}`, 'UNIFIED_SWEEP', [{ account: LIAB[cat], amount: -s * PV }, { account: 'OBLIG_UNIFIED', amount: s * PV }], { member, txnType: 'UNIFIED_SWEEP', meta: { ref, category: cat } }); await logBacking(member, cat, s, 'SWEEP', ref, `bk-sweep:${ref}:${cat}`); }
      await wallet.debit({ member, category: cat, amount: take, type: 'WALLET_USE', ref, idemKey: `use:${ref}:${cat}` });
      await logBacking(member, cat, -take, 'USE', ref, `bk-use:${ref}:${cat}`);
      parts.push({ category: cat, points: take }); left -= take;
    }
    if (left > 0) throw err('INSUFFICIENT_POINTS', 'not enough points');
    return parts;
  }
  const keyOk = k => { if (typeof k !== 'string' || k.length < 8 || k.length > 80) throw err('BAD_REQUEST', 'idemKey of 8 to 80 characters required'); };
  const needMember = actor => { if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN'); return actor.id; };
  const needOn = async () => { if (!(await enabled())) throw err('FEATURE_DISABLED', 'using points from the wallet is not available yet'); };
  const record = async (ref, member, kind, idemKey, points, fee, target) => { await run('INSERT INTO wallet_actions(ref,member,kind,idem_key,points,fee_points,net_points,target,status,created_ms) VALUES (?,?,?,?,?,?,?,?,?,?)', ref, member, kind, idemKey, points, fee, points - fee, target, 'COMPLETED', clock()); };
  const view = r => ({ kind: r.kind, ref: r.ref, status: r.status, points: r.points, feePoints: r.fee_points, receivedPoints: r.net_points, target: r.target, createdMs: r.created_ms });
  const replay = async (member, idemKey, want) => {
    const r = await get('SELECT * FROM wallet_actions WHERE member=? AND idem_key=?', member, idemKey); if (!r) return null;
    if (r.kind !== want.kind || r.points !== want.points || String(r.target) !== String(want.target)) throw err('IDEM_CONFLICT', 'that key was already used for a different action');
    return { ...view(r), duplicate: true };
  };
  const newRef = p => p + crypto.randomBytes(6).toString('hex').toUpperCase();

  // ---- what the member sees: ONE total, the sources only as information ----
  async function summary(actor) {
    const m = needMember(actor), h = await holdings(m), total = h.reduce((a, x) => a + x.points, 0);
    return { enabled: await enabled(), total, usableNow: total, bySource: h.map(x => ({ source: x.category, points: x.points })) };
  }
  // A quote: fee and what arrives, and whether the one total is enough. Moves nothing.
  async function plan({ actor, kind, points, productId }) {
    const m = needMember(actor), k = String(kind || 'SEND').toUpperCase(); if (!['SEND', 'GIFT', 'DONATE', 'SHOP'].includes(k)) throw err('BAD_REQUEST', 'kind must be SEND, GIFT, DONATE or SHOP');
    let pts = Number(points), fee = 0;
    if (k === 'SHOP') { const p = await get('SELECT price_points FROM products WHERE id=?', String(productId)); if (!p) throw err('PRODUCT_NOT_FOUND'); pts = p.price_points; }
    else if (k === 'SEND' || k === 'GIFT') fee = (await transfers.pricing(KINDS[k], pts)).p.feePoints;
    else if (!Number.isSafeInteger(pts) || pts < 1 || pts > 1e9) throw err('BAD_AMOUNT', 'points must be a positive whole number');
    const total = await usable(m);
    return { kind: k, points: pts, feePoints: fee, receivedPoints: pts - fee, total, enough: total >= pts, enabled: await enabled() };
  }
  async function send({ actor, toMemberNo, points, password, idemKey, kind }) {
    const m = needMember(actor); await needOn(); keyOk(idemKey);
    const k = String(kind || 'SEND').toUpperCase(); if (k !== 'SEND' && k !== 'GIFT') throw err('BAD_REQUEST', 'kind must be SEND or GIFT');
    if (!/^\d{8}$/.test(String(toMemberNo))) throw err('BAD_MEMBER_NO', 'Member ID must be exactly 8 digits');
    const { p } = await transfers.pricing(KINDS[k], points), want = { kind: k, points: p.points, target: String(toMemberNo) };
    { const again = await replay(m, idemKey, want); if (again) return again; }
    await accounts.confirmPassword(actor, password);
    return await tx(async () => {
      { const again = await replay(m, idemKey, want); if (again) return again; }
      const s = await get('SELECT status FROM members WHERE member=?', m); if (!s || s.status !== 'ACTIVE') throw err('FORBIDDEN', 'your account cannot send points');
      const to = await get('SELECT n.member, mm.status FROM member_numbers n JOIN members mm ON mm.member=n.member WHERE n.member_no=?', String(toMemberNo));
      if (!to || to.status !== 'ACTIVE') throw err('NOT_FOUND', 'no active member has that ID'); if (to.member === m) throw err('SELF_TRANSFER', 'you cannot send points to yourself');
      const ref = newRef(k === 'GIFT' ? 'WG-' : 'WS-'); await draw(m, p.points, ref);
      if (p.feePoints > 0) await post('wflow-fee:' + ref, k === 'GIFT' ? 'GIFT_FEE' : 'TRANSFER_FEE', [{ account: 'OBLIG_UNIFIED', amount: -p.feePoints * PV }, { account: k === 'GIFT' ? transfers.FEE_ACCOUNTS.GIFT : transfers.FEE_ACCOUNTS.TRANSFER, amount: p.feePoints * PV }], { member: m, txnType: k === 'GIFT' ? 'GIFT_FEE' : 'TRANSFER_FEE', meta: { ref } });
      await wallet.credit({ member: to.member, category: 'RECEIVED', amount: p.receivedPoints, type: 'WALLET_RECEIVE', ref, idemKey: 'wf-in:' + ref }); await logBacking(to.member, 'RECEIVED', p.receivedPoints, 'RECEIVE', ref, 'bk-in:' + ref);
      await record(ref, m, k, idemKey, p.points, p.feePoints, String(toMemberNo)); await audit(actor, k === 'GIFT' ? 'WALLET_GIFT' : 'WALLET_SEND', ref, { to: to.member, points: p.points, fee: p.feePoints });
      return { ...view(await get('SELECT * FROM wallet_actions WHERE ref=?', ref)), duplicate: false };
    });
  }
  const RATE = 100, BEN = id => 'BEN:' + id;
  async function raised(recId) {      // same sources the giving module uses, plus point donations made here
    return (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM payments WHERE kind='HELP_DONATION' AND status='VERIFIED' AND case_id=?", recId)).s
      + (await get("SELECT COALESCE(SUM(etb_minor),0) s FROM giving_allocations WHERE recipient_id=? AND status IN ('OBLIGATED','PAID')", recId)).s
      + (engine.sinks.extraRaised ? await engine.sinks.extraRaised(recId) : 0);
  }
  async function donate({ actor, recipientId, points, idemKey }) {
    const m = needMember(actor); await needOn(); keyOk(idemKey);
    if (!Number.isSafeInteger(points) || points < 1 || points > 1e9) throw err('BAD_AMOUNT', 'points must be a positive whole number'); if (!recipientId) throw err('BAD_REQUEST', 'recipientId is required');
    const want = { kind: 'DONATE', points, target: String(recipientId) };
    { const again = await replay(m, idemKey, want); if (again) return again; }
    return await tx(async () => {
      { const again = await replay(m, idemKey, want); if (again) return again; }
      const r = await get('SELECT * FROM giving_recipients WHERE id=?', String(recipientId)); if (!r) throw err('NOT_FOUND', 'beneficiary'); if (r.status !== 'APPROVED') throw err('RECIPIENT_NOT_ELIGIBLE', 'this beneficiary is not approved to receive support');
      if (r.owner_member && r.owner_member === m) throw err('SELF_ALLOCATION', 'you cannot donate to your own request');
      const mb = await get('SELECT bank_hash FROM member_banks WHERE member=?', m); if (!mb) throw err('BANK_REQUIRED', 'register your bank account first so related-party checks can run');
      const ob = r.owner_member && (await get('SELECT bank_hash FROM member_banks WHERE member=?', r.owner_member));
      if (r.bank_hash === mb.bank_hash || (ob && ob.bank_hash === mb.bank_hash)) throw err('RELATED_PARTY', 'a related party cannot receive this donation');
      const cost = points * PV; if (r.target_minor && (await raised(r.id)) + cost > r.target_minor) throw err('TARGET_REACHED', "this beneficiary's remaining target is smaller than this donation; donate less or choose another one");
      const ref = newRef('WD-'); await draw(m, points, ref); await F.registerAccount({ code: BEN(r.id), label: 'Restricted donations held for beneficiary ' + r.id, grp: 'RESTRICTED', kind: 'RESTRICTED', mayGoNegative: 0 });
      await post('wflow-donate:' + ref, 'POINT_DONATION', [{ account: 'OBLIG_UNIFIED', amount: -cost }, { account: BEN(r.id), amount: cost }], { member: m, txnType: 'POINT_DONATION', meta: { ref, recipient: r.id } });
      await record(ref, m, 'DONATE', idemKey, points, 0, String(r.id)); await audit(actor, 'WALLET_DONATE', ref, { recipient: r.id, points, etbMinor: cost });
      return { ...view(await get('SELECT * FROM wallet_actions WHERE ref=?', ref)), duplicate: false };
    });
  }
  const prevRaised = engine.sinks.extraRaised;
  engine.sinks.extraRaised = async rid => (prevRaised ? await prevRaised(rid) : 0) + (await get("SELECT COALESCE(SUM(points),0) s FROM wallet_actions WHERE kind='DONATE' AND target=?", String(rid))).s * PV;   // a point donation counts toward the beneficiary's target
  async function redeem({ actor, productId, idemKey }) {
    const m = needMember(actor); await needOn(); keyOk(idemKey); if (!productId) throw err('BAD_REQUEST', 'productId is required');
    const rkey = 'wf:' + m + ':' + idemKey, want = (p) => ({ kind: 'SHOP', points: p, target: String(productId) });
    const pre = await get('SELECT * FROM wallet_actions WHERE member=? AND idem_key=?', m, idemKey); if (pre) { const again = await replay(m, idemKey, want(pre.points)); if (again) return again; }
    return await tx(async () => {
      { const x = await get('SELECT * FROM wallet_actions WHERE member=? AND idem_key=?', m, idemKey); if (x) return await replay(m, idemKey, want(x.points)); }
      const p = await get('SELECT * FROM products WHERE id=?', String(productId)); if (!p) throw err('PRODUCT_NOT_FOUND');
      if ((await usable(m)) < p.price_points) throw err('INSUFFICIENT_POINTS', 'not enough points');
      if ((await run('UPDATE products SET stock=stock-1 WHERE id=? AND stock>0', p.id)).changes !== 1) throw err('OUT_OF_STOCK');
      const ref = newRef('WH-'); await draw(m, p.price_points, ref);
      const rid = Number((await run("INSERT INTO redemptions(ts_ms,member,product_id,points,status,fulfillment,idem_key) VALUES (?,?,?,?, 'CONFIRMED','PENDING',?)", clock(), m, p.id, p.price_points, rkey)).lastInsertRowid);
      await post('wflow-shop:' + ref, 'SHOP_PURCHASE', [{ account: 'OBLIG_UNIFIED', amount: -p.price_points * PV }, { account: 'SUPPLIER_PAYABLE', amount: p.price_points * PV }], { member: m, txnType: 'SHOP_PURCHASE', meta: { ref, product: p.id, redemption: rid } });
      await record(ref, m, 'SHOP', idemKey, p.price_points, 0, String(p.id)); await audit(actor, 'WALLET_SHOP', ref, { product: p.id, points: p.price_points, redemption: rid });
      return { ...view(await get('SELECT * FROM wallet_actions WHERE ref=?', ref)), redemptionId: rid, duplicate: false };
    });
  }
  // Paying an approved sponsor (a cafe): the member pays the price plus 10% Givana commission, rounded up; the sponsor is owed the price.
  async function payShop({ actor, shop, price, password, idemKey, noFee }) {
    const m = needMember(actor); await needOn(); keyOk(idemKey);
    if (!Number.isSafeInteger(price) || price < 1 || price > 1e7) throw err('BAD_AMOUNT', 'the price must be a whole number of birr');
    const commission = noFee ? 0 : Math.ceil(price / 10), total = price + commission, want = { kind: 'SHOP', points: total, target: 'CAFE:' + shop.uid };
    { const again = await replay(m, idemKey, want); if (again) return { ...again, commission }; }
    if (shop.member === m) throw err('SELF_TRANSFER', 'you cannot pay your own business');
    await accounts.confirmPassword(actor, password);
    return await tx(async () => {
      { const again = await replay(m, idemKey, want); if (again) return { ...again, commission }; }
      if ((await usable(m)) < total) throw err('INSUFFICIENT_POINTS', 'not enough points');
      await F.registerAccount({ code: 'SPW:' + shop.uid, label: 'Owed to sponsor ' + shop.uid, grp: 'RESTRICTED', kind: 'RESTRICTED', mayGoNegative: 0 });
      await F.registerAccount({ code: 'SPCOM', label: 'Givana commission on sponsor sales', grp: 'RESTRICTED', kind: 'RESTRICTED', mayGoNegative: 0 });
      const ref = newRef('WC-'); await draw(m, total, ref);
      await post('wflow-cafe:' + ref, 'SHOP_PURCHASE', [{ account: 'OBLIG_UNIFIED', amount: -total * PV }, { account: 'SPW:' + shop.uid, amount: price * PV }, ...(commission ? [{ account: 'SPCOM', amount: commission * PV }] : [])], { member: m, txnType: 'SHOP_PURCHASE', meta: { ref, shop: shop.uid } });
      await record(ref, m, 'SHOP', idemKey, total, 0, 'CAFE:' + shop.uid); await audit(actor, 'CAFE_PAY', ref, { shop: shop.uid, price, commission });
      return { ref, points: total, price, commission, duplicate: false };
    });
  }
  // Revival "Choose Reward": the month's reward is released in full (as before the giving rule) and the chosen item's price is taken from it, in one transaction.
  async function rewardBuy({ actor, decisionId, item }) {
    const m = needMember(actor); await needOn();
    return await tx(async () => {
      const d = await get('SELECT * FROM giving_decisions WHERE id=? AND member=?', decisionId, m);
      if (!d || d.status !== 'PENDING_DECISION' || d.allocated_points !== 0) throw err('ALREADY_CONFIRMED', 'this reward has already been decided');
      if (item.total > (await usable(m)) + d.reward_points) throw err('INSUFFICIENT_POINTS', 'that reward costs more than your total points');
      await run("UPDATE giving_decisions SET status='CONFIRMED', confirmed_ms=? WHERE id=?", Date.now(), d.id);   // the record stays; a chosen reward has no giving share
      await run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', Date.now(), m, 'AF', d.reward_points, 'AF_REWARD', d.reward_ref, d.period, `af:${d.period}:${m}`);
      const code = 'SPW:' + item.uid, ref = newRef('WC-');
      await F.registerAccount({ code, label: 'Owed to sponsor ' + item.uid, grp: 'RESTRICTED', kind: 'RESTRICTED', mayGoNegative: 0 });
      await F.registerAccount({ code: 'SPCOM', label: 'Givana commission on sponsor sales', grp: 'RESTRICTED', kind: 'RESTRICTED', mayGoNegative: 0 });
      await draw(m, item.total, ref);
      const lines = [{ account: 'OBLIG_UNIFIED', amount: -item.total * PV }, { account: code, amount: item.price * PV }]; if (item.total > item.price) lines.push({ account: 'SPCOM', amount: (item.total - item.price) * PV });
      await post('wflow-cafe:' + ref, 'SHOP_PURCHASE', lines, { member: m, txnType: 'SHOP_PURCHASE', meta: { ref, reward: d.reward_ref } });
      await record(ref, m, 'SHOP', 'revival:' + d.reward_ref, item.total, 0, 'CAFE:' + item.uid);
      await run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,'RVORDER','-',?,'',?)", 'rvorder:' + ref, JSON.stringify({ member: m, uid: item.uid, title: item.title, points: item.total, ref, period: d.period }), Date.now());
      await audit(actor, 'REVIVAL_REWARD', ref, { item: item.title, points: item.total, reward: d.reward_points });
      return { ref, item: item.title, spent: item.total, toWallet: d.reward_points - item.total };
    });
  }
  // An order paid from the wallet that an Admin cancels: the payable is reversed and the points come back as one line "refunded" in the wallet. Called by engine.cancelRedemption.
  engine.sinks.walletRefund = async (r, actor) => {
    if (!String(r.idem_key).startsWith('wf:')) return false;
    const a = await get("SELECT * FROM wallet_actions WHERE kind='SHOP' AND member=? AND target=? AND idem_key=? ", r.member, String(r.product_id), String(r.idem_key).split(':').slice(2).join(':')); if (!a) return false;
    await post('wflow-shop-refund:' + a.ref, 'SHOP_REFUND', [{ account: 'SUPPLIER_PAYABLE', amount: -a.points * PV }, { account: 'OBLIG_UNIFIED', amount: a.points * PV }], { member: r.member, txnType: 'SHOP_REFUND', actor, meta: { ref: a.ref } });
    await wallet.credit({ member: r.member, category: 'RECEIVED', amount: a.points, type: 'SHOP_REFUND', ref: a.ref, idemKey: 'wf-refund:' + a.ref }); await logBacking(r.member, 'RECEIVED', a.points, 'REFUND', a.ref, 'bk-refund:' + a.ref);
    return true;
  };
  // ---- the migration of existing balances: a REPORT first (nothing moves) ----
  async function report(actor) {
    authorize(actor, 'ADMIN'); const out = { enabled: await enabled(), wallet: [], engine: [], members: 0 };
    for (const cat of Object.keys(LIAB)) {
      const total = await wallet.categoryTotal(cat), b = await engine.backedPoints(cat);
      out.wallet.push({ category: cat, memberPoints: total, alreadyInUnified: b, wouldMove: total - b, liabilityAccount: LIAB[cat], liabilityMinor: await engine.balance(LIAB[cat]) });
    }
    for (const [cat, src] of Object.entries(ENGINE_SRC)) { const n = (await get('SELECT COALESCE(SUM(amount),0) s FROM points WHERE source=?', src)).s; out.engine.push({ category: cat, enginePoints: n, wouldMove: n, liabilityAccount: LIAB[cat] }); }
    out.members = (await get("SELECT COUNT(DISTINCT member) c FROM (SELECT member FROM wallet_ledger UNION SELECT member FROM points) u")).c;
    out.unifiedLiabilityMinor = await engine.balance('OBLIG_UNIFIED'); out.note = 'Nothing has been moved. Using points moves only the points used. A bulk move needs the Super Admin confirmation text.'; return out;
  }
  async function bulkSweep({ actor, confirm }) {
    authorize(actor, 'SUPER_ADMIN'); if (confirm !== 'MOVE-ALL-BALANCES') throw err('CONFIRM_REQUIRED', 'type MOVE-ALL-BALANCES to confirm');
    const members = (await all('SELECT DISTINCT member FROM (SELECT member FROM wallet_ledger UNION SELECT member FROM points) u ORDER BY member')).map(r => r.member); let moved = 0;
    for (const m of members) await tx(async () => {
      for (const cat of Object.keys(LIAB)) {
        const ref = 'BULK:' + cat;   // one bulk move per member and source; running it again moves nothing more
        if (ENGINE_SRC[cat]) { const e = await engine.pointsBalance(m, ENGINE_SRC[cat]); if (e > 0) { await engineToWallet(m, cat, e, `${ref}:${e}:${m}`); moved += e; } }
        const s = (await wallet.balance(m, cat)) - await backed(m, cat); if (s > 0) { await post(`sweep:${ref}:${m}:${s}`, 'UNIFIED_SWEEP', [{ account: LIAB[cat], amount: -s * PV }, { account: 'OBLIG_UNIFIED', amount: s * PV }], { member: m, txnType: 'UNIFIED_SWEEP', meta: { bulk: true, category: cat } }); await logBacking(m, cat, s, 'SWEEP', ref, `bk-sweep:${ref}:${m}:${s}`); moved += s; }
      }
    });
    await audit(actor, 'WALLET_BULK_SWEEP', null, { moved }); return { moved };
  }
  async function configure(d, actor) {
    authorize(actor, 'SUPER_ADMIN'); if (typeof d.enabled !== 'boolean') throw err('BAD_CONFIG', 'enabled must be true or false');
    return await tx(async () => { const old = await enabled(); await run("UPDATE wallet_flow_config SET value=? WHERE key='enabled'", JSON.stringify(d.enabled)); await audit(actor, 'WALLET_FLOW_CONFIG_CHANGED', null, { old, now: d.enabled }); return { enabled: d.enabled }; });
  }
  async function settings(actor) { authorize(actor, 'ADMIN'); return { enabled: await enabled() }; }

  // ---- Givana Live (live.js / giftbox.js): the SAME one total and the SAME ledger path as any other gift, nothing separate ----
  // A live gift: the caller already confirmed the password for a live session. Minimum 1 point; below `waiverBelow` points no fee is taken (Super Admin setting), otherwise the normal gift fee applies.
  async function liveGift({ actor, toMember, points, idemKey, waiverBelow }) {
    const m = needMember(actor); await needOn(); keyOk(idemKey);
    if (!Number.isSafeInteger(points) || points < 1 || points > 1e9) throw err('BAD_AMOUNT', 'points must be a positive whole number');
    const p = points < waiverBelow ? { points, feePoints: 0, receivedPoints: points } : (await transfers.pricing('GIFT', points)).p;
    const toNo = await get('SELECT n.member_no FROM member_numbers n WHERE n.member=?', toMember); if (!toNo) throw err('NOT_FOUND', 'the broadcaster has no Member ID yet');
    const want = { kind: 'GIFT', points: p.points, target: String(toNo.member_no) };
    { const again = await replay(m, idemKey, want); if (again) return again; }
    return await tx(async () => {
      { const again = await replay(m, idemKey, want); if (again) return again; }
      const s = await get('SELECT status FROM members WHERE member=?', m); if (!s || s.status !== 'ACTIVE') throw err('FORBIDDEN', 'your account cannot send points');
      const to = await get('SELECT status FROM members WHERE member=?', toMember); if (!to || to.status !== 'ACTIVE') throw err('NOT_FOUND', 'the broadcaster cannot receive points'); if (toMember === m) throw err('SELF_TRANSFER', 'you cannot gift yourself');
      const ref = newRef('WG-'); await draw(m, p.points, ref);
      if (p.feePoints > 0) await post('wflow-fee:' + ref, 'GIFT_FEE', [{ account: 'OBLIG_UNIFIED', amount: -p.feePoints * PV }, { account: transfers.FEE_ACCOUNTS.GIFT, amount: p.feePoints * PV }], { member: m, txnType: 'GIFT_FEE', meta: { ref, live: true } });
      await wallet.credit({ member: toMember, category: 'RECEIVED', amount: p.receivedPoints, type: 'WALLET_RECEIVE', ref, idemKey: 'wf-in:' + ref }); await logBacking(toMember, 'RECEIVED', p.receivedPoints, 'RECEIVE', ref, 'bk-in:' + ref);
      await record(ref, m, 'GIFT', idemKey, p.points, p.feePoints, String(toNo.member_no)); await audit(actor, 'WALLET_GIFT', ref, { to: toMember, points: p.points, fee: p.feePoints, live: true });
      return { ...view(await get('SELECT * FROM wallet_actions WHERE ref=?', ref)), duplicate: false };
    });
  }
  // Escrow for Gift Boxes. Both run INSIDE the caller's transaction. In: the points leave the member's one total and the cash set aside for them moves from OBLIG_UNIFIED to the escrow liability.
  // Out: the points (a payout or the refund of what was not paid) go back into a member's total and the cash moves back from the escrow liability to OBLIG_UNIFIED. Nothing is created or lost.
  async function escrowIn({ member, points, ref, account }) {
    if (!Number.isSafeInteger(points) || points < 1) throw err('BAD_AMOUNT', 'points must be a positive whole number');
    const parts = await draw(member, points, ref);
    await post('escrow-in:' + ref, 'GIFTBOX_RESERVE', [{ account: 'OBLIG_UNIFIED', amount: -points * PV }, { account, amount: points * PV }], { member, txnType: 'GIFTBOX_RESERVE', meta: { ref } });
    return parts;
  }
  async function escrowOut({ member, points, ref, account, idem }) {
    if (!Number.isSafeInteger(points) || points < 1) throw err('BAD_AMOUNT', 'points must be a positive whole number');
    await post('escrow-out:' + idem, 'GIFTBOX_PAYOUT', [{ account, amount: -points * PV }, { account: 'OBLIG_UNIFIED', amount: points * PV }], { member, txnType: 'GIFTBOX_PAYOUT', meta: { ref } });
    await wallet.credit({ member, category: 'RECEIVED', amount: points, type: 'WALLET_RECEIVE', ref, idemKey: 'wf-in:' + idem }); await logBacking(member, 'RECEIVED', points, 'RECEIVE', ref, 'bk-in:' + idem);
  }

  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    const bk = (await get('SELECT COALESCE(SUM(points),0) s FROM unified_backing')).s;
    chk('Unified liability: OBLIG_UNIFIED x 1 point = 100 minor equals the points that have moved into it', (await engine.balance('OBLIG_UNIFIED')) === bk * PV, { backedPoints: bk });
    chk('No member has more points backed in the unified account than they hold in the wallet', (await get('SELECT COUNT(*) c FROM (SELECT b.member, b.category, SUM(b.points) bp FROM unified_backing b GROUP BY b.member, b.category) x WHERE x.bp < 0 OR x.bp > (SELECT COALESCE(SUM(w.amount),0) FROM wallet_ledger w WHERE w.member=x.member AND w.category=x.category)')).c === 0);
    const fees = await get("SELECT COALESCE(SUM(fee_points),0) s FROM wallet_actions WHERE kind IN ('SEND','GIFT')"), paid = await get("SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE event LIKE 'wflow-fee:%' AND amount_minor > 0");
    chk('Fees on sends and gifts from the wallet equal what reached the Edir & Badge fee accounts', paid.s === fees.s * PV);
    const sh = await get("SELECT COALESCE(SUM(points),0) s FROM wallet_actions WHERE kind='SHOP' AND target NOT LIKE 'CAFE:%'"), rf = await get("SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE event LIKE 'wflow-shop-refund:%' AND account='OBLIG_UNIFIED'");
    chk('Shop orders paid with points equal the supplier payable (less refunds); nothing is marked paid by this module', (await engine.balance('SUPPLIER_PAYABLE')) === sh.s * PV - rf.s);
    const cs = await get("SELECT COALESCE(SUM(points),0) s FROM wallet_actions WHERE kind='SHOP' AND target LIKE 'CAFE:%'"), cl = await get("SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE event LIKE 'wflow-cafe:%' AND account<>'OBLIG_UNIFIED'");
    chk('Cafe payments equal what is owed to sponsors plus the Givana commission', Number(cl.s) === Number(cs.s) * PV);
  };
  return { enabled, configure, settings, summary, plan, send, donate, redeem, payShop, rewardBuy, usable, report, bulkSweep, holdings, draw, liveGift, escrowIn, escrowOut };
}
module.exports = { attachPointsFlow, SCHEMA, LIAB, ORDER };
