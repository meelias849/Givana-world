'use strict';
// UNIFIED POINTS WALLET (owner decision, 22 Nov 2026): one member-facing wallet with a combined total and a breakdown by point source.
// It is a READ MODEL only. It merges nothing: Level Reward points stay in the engine `points` table (source AF; old source RESERVE rows are kept only as a read-only legacy balance, no new ones can be issued), every other type stays in its own
// wallet category with its own ledger, rules, eligibility and money accounting. Every transaction shown carries its original source. Nothing here makes points transferable,
// withdrawable or interchangeable: each source states what its own approved rules allow, and what has no approved rule is marked PENDING_APPROVAL.
const M = require('./money');
// What each source's own approved rules allow today. `pending` lists actions that have NO approved rule yet.
const ENGINE_SOURCES = [
  { code: 'LEVEL_REWARD', label: 'Level reward points', engineSource: 'AF', earn: 'Monthly Queue result (levels A to F)', spendable: true, transferable: false, pending: ['transfer', 'withdrawal', 'conversion', 'expiry'] }
];
// Reserve Reward is NOT an approved category and cannot be issued. Balances issued before its removal are never erased or moved: they appear here,
// labelled as legacy, only for members who still have such points, until the owner decides how they are treated.
const LEGACY = { code: 'LEGACY_RESERVE', label: 'Earlier reward points (legacy)', engineSource: 'RESERVE', earn: 'Issued before this type was removed; no new ones are issued', spendable: true, transferable: false, pending: ['transfer', 'withdrawal', 'conversion', 'expiry'], store: 'ENGINE' };
const CATEGORY_NOTES = {
  PURCHASED: { earn: 'Points you bought: 90 points for every 100 ETB paid (1 point = 1 ETB); the other 10% goes to the Edir & Badge Account', pending: ['spending', 'withdrawal', 'conversion', 'expiry'] },
  REFERRAL_BONUS: { earn: 'Qualified referrals', pending: ['spending', 'withdrawal', 'conversion', 'expiry'] },
  CAMPAIGN_BONUS: { earn: 'Sponsor challenges and campaigns', pending: ['spending', 'withdrawal', 'conversion', 'expiry'] },
  NETWORK: { earn: 'Givana\'s commission on products sold through the Sponsor Marketplace, up to three levels above the buyer', pending: ['transfer', 'spending', 'withdrawal', 'conversion', 'expiry'] },
  TASK: { earn: 'Verified Task Center activities funded by sponsors (1 Task Point = 1 ETB)', pending: ['earning', 'transfer', 'spending', 'withdrawal', 'conversion', 'expiry'] }
};
const TYPE_LABELS = { AF_REWARD: 'Monthly Queue reward', AF_REWARD_RETAINED: 'Reward kept after giving', CLAWBACK: 'Reversed', REDEMPTION: 'Spent in the shop', WALLET_USE: 'Used from the wallet (sent, gifted, donated or spent)', WALLET_RECEIVE: 'Received from another member', SHOP_REFUND: 'Shop order cancelled: points returned', REDEMPTION_REFUND: 'Shop purchase refunded',
  TRANSFER_OUT: 'Sent to another member', TRANSFER_IN: 'Received from another member', GIFT_OUT: 'Gift sent', GIFT_IN: 'Gift received', NETWORK_REWARD: 'Network reward', POINT_PURCHASE: 'Points bought', HELP_DONATION_REWARD: 'Help-request donation reward' };
const labelOfType = t => TYPE_LABELS[t] || String(t).toLowerCase().replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

async function attachUnifiedWallet(engine, wallet) {
  const { get, all, err } = engine;
  await wallet.registerCategory({ code: 'TASK', label: 'Task points', transferable: 0, spendable: 0 });   // the type exists; no earning rule is approved, so nothing creates these points
  const registry = async (withLegacy, withReceived) => {
    const cats = (await all('SELECT code, label, transferable, spendable FROM point_categories ORDER BY code')).filter(c => c.code !== 'LEVEL_REWARD' && c.code !== 'LEGACY_RESERVE' && (withReceived || c.code !== 'RECEIVED'));   // RECEIVED (points sent or gifted by other members) is listed only for a member who has some   // those two are the engine sources below (their wallet part is added to their balance)
    return [...ENGINE_SOURCES.map(s => ({ ...s, store: 'ENGINE' })), ...(withLegacy ? [LEGACY] : []),
      ...cats.map(c => { const n = c.code === 'RECEIVED' ? { earn: 'Points other members sent or gifted to you', pending: [] } : CATEGORY_NOTES[c.code] || { earn: 'See the rules of this point type', pending: ['spending', 'withdrawal', 'conversion', 'expiry'] };
        return { code: c.code, label: c.label, store: 'WALLET', earn: n.earn, spendable: !!c.spendable, transferable: !!c.transferable, pending: n.pending }; })];
  };
  const balanceOf = async (member, s) => s.store === 'ENGINE' ? (await engine.pointsBalance(member, s.engineSource)) + (await wallet.balance(member, s.code)) : await wallet.balance(member, s.code);   // engine points + the part already moved into the wallet

  async function myWallet(actor, { source, limit } = {}) {
    if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN');
    const legacyRows = (await get("SELECT COUNT(*) c FROM points WHERE member=? AND source='RESERVE'", actor.id)).c > 0, reg = await registry(legacyRows, (await get("SELECT COUNT(*) c FROM wallet_ledger WHERE member=? AND category='RECEIVED'", actor.id)).c > 0), lim = limit === undefined || limit === null || limit === '' ? 50 : Number(limit);
    if (!Number.isInteger(lim) || lim < 1 || lim > 100) throw err('BAD_REQUEST', 'limit must be a whole number from 1 to 100');
    if (source !== undefined && source !== null && source !== '' && !reg.some(s => s.code === source)) throw err('BAD_REQUEST', 'unknown point source');
    const sources = []; let total = 0, spendable = 0;
    for (const s of reg) {
      const points = await balanceOf(actor.id, s); total += points; if (s.spendable) spendable += points;
      sources.push({ source: s.code, label: s.label, points, earnedFrom: s.earn, spendable: s.spendable, transferable: s.transferable, withdrawable: false, pendingApproval: s.pending, rulesStatus: s.code === 'TASK' ? 'PENDING_APPROVAL' : 'ACTIVE' });
    }
    const want = source || null, labelOf = new Map(reg.map(s => [s.code, s.label]));
    const rows = await all(`SELECT ts_ms ts, src, amount, type FROM (
        SELECT ts_ms, CASE source WHEN 'AF' THEN 'LEVEL_REWARD' ELSE 'LEGACY_RESERVE' END src, amount, type FROM points WHERE member=?
        UNION ALL SELECT ts_ms, category src, amount, type FROM wallet_ledger WHERE member=?) u WHERE type NOT IN ('TO_UNIFIED_WALLET','FROM_ENGINE') AND (CAST(? AS TEXT) IS NULL OR src=?) ORDER BY ts DESC, src, type LIMIT ?`, actor.id, actor.id, want, want, lim);
    const recent = rows.map(r => ({ ts: r.ts, source: r.src, sourceLabel: labelOf.get(r.src) || r.src, type: r.type, typeLabel: labelOfType(r.type), points: r.amount }));   // no references: they can name other people or sales
    // `balances` keeps the shape older screens read: wallet categories only.
    const flowOn = !!(engine.walletFlow && await engine.walletFlow.enabled());
    if (!(engine.tasks && await engine.tasks.enabled())) for (const x of sources) if (x.source === 'TASK') x.earnedFrom = 'Not open yet: Task Center activities need approved sponsor funding first (1 Task Point = 1 ETB)';   // do not promise earning before the Task Center is switched on
    if (flowOn) for (const s of sources) { s.spendable = true; s.transferable = true; s.pendingApproval = []; }   // one wallet: every point can be used for the permitted uses (send, gift, donate, shop)
    return { total, spendableNow: flowOn ? total : spendable, flow: { enabled: flowOn }, note: flowOn ? 'All your points are in one wallet. The total is what you can use to send, gift, donate or spend in the shop. The sources below only show where your points came from.' : 'The total is for information. Each source follows its own rules and cannot be assumed to be spendable, transferable or withdrawable.', sources, recent, balances: await wallet.balances(actor.id) };
  }

  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    const reg = await registry(true, true), codes = new Set(reg.map(s => s.code));
    chk('Every point type appears in the unified wallet with its own source label', reg.every(s => s.label) && (await all('SELECT DISTINCT category c FROM wallet_ledger')).every(r => codes.has(r.c)) && codes.has('LEVEL_REWARD'));
    let bySource = 0; for (const x of reg) bySource += x.store === 'ENGINE' ? (await get('SELECT COALESCE(SUM(amount),0) s FROM points WHERE source=?', x.engineSource)).s + await wallet.categoryTotal(x.code) : await wallet.categoryTotal(x.code);
    chk('Unified wallet totals equal the separate ledgers (nothing merged, nothing hidden)', bySource === (await get('SELECT COALESCE(SUM(amount),0) s FROM points')).s + (await get('SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger')).s, { bySource });
  };
  return { myWallet, registry };
}
module.exports = { attachUnifiedWallet };
