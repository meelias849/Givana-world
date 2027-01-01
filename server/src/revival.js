'use strict';
// Givana Revival: the month's A-F reward waits until the member decides. "Save" is the existing 30% giving rule; "Choose" buys one listed reward.
const crypto = require('crypto');
async function attachRevival(engine, pointsFlow, giving) {
  const { get, all, run, err, authorize, audit, cfg, clock = Date.now } = engine;
  const rows = async kind => (await all('SELECT id, body FROM site_content WHERE kind=? ORDER BY created_ms DESC LIMIT 500', kind)).map(r => ({ id: r.id, ...JSON.parse(r.body) }));
  const pending = member => get("SELECT * FROM giving_decisions WHERE member=? AND status<>'CONFIRMED' ORDER BY period LIMIT 1", member);
  // Givana's own products (no commission) and the products of sponsors with an active plan (price + 10%).
  async function catalogue() {
    const subs = (await rows('SPSUB')).filter(s => s.status === 'ACTIVE' && s.until > clock()), out = [];
    for (const i of await rows('SPITEM')) {
      if ((i.status || 'APPROVED') !== 'APPROVED') continue;
      if (i.uid === 0) { out.push({ id: i.id, title: i.title, by: 'Givana', uid: 0, price: i.price, total: i.price, category: i.category || 'GOODS', region: i.region || 'LOCAL' }); continue; }
      const u = await get('SELECT id, member FROM users WHERE id=?', i.uid), s = u && subs.find(x => [u.member, 'u' + u.id, String(u.id)].includes(String(x.owner)));
      if (s) out.push({ id: i.id, title: i.title, by: s.company, uid: u.id, member: u.member, price: i.price, total: i.price + Math.ceil(i.price / 10), category: 'GOODS', region: 'LOCAL' });
    }
    return out;
  }
  async function status(actor) {
    if (!actor || actor.role !== 'MEMBER') return { pending: null };
    const d = await pending(actor.id); if (!d) return { pending: null };
    const left = d.giving_points - d.allocated_points, recipients = await giving.eligibleFor(actor.id), items = (await catalogue()).filter(i => i.member !== actor.id);
    const canSave = left === 0 || recipients.length > 0, total = await pointsFlow.usable(actor.id), affordable = items.filter(i => i.total <= total + d.reward_points), canChoose = d.status === 'PENDING_DECISION' && affordable.length > 0 && await pointsFlow.enabled();
    return { pending: { id: d.id, period: d.period, reward: d.reward_points, giving: d.giving_points, retained: d.retained_points, left, previous: total, newTotal: total + d.reward_points }, recipients,
      items: items.map(i => ({ id: i.id, title: i.title, by: i.by, total: i.total, can: canChoose && i.total <= total + d.reward_points })),
      bank: !!await get('SELECT 1 x FROM member_banks WHERE member=?', actor.id), required: canSave || canChoose };   // never locks a member out when neither choice is possible
  }
  const choose = async (d, actor) => {
    const item = (await catalogue()).find(i => i.id === (d && d.itemId));
    if (!item) throw err('NOT_FOUND', 'that reward is not offered');
    if (!actor || item.member === actor.id) throw err('SELF_TRANSFER', 'choose another reward');
    return pointsFlow.rewardBuy({ actor, decisionId: Number(d.decisionId), item });
  };
  // The Rewards page: what is on offer and the member's own numbers.
  async function shop(actor) {
    if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN', 'members only');
    const last = await get("SELECT reward_points r FROM giving_decisions WHERE member=? ORDER BY period DESC LIMIT 1", actor.id);
    return { points: await pointsFlow.usable(actor.id), lastRevival: last ? last.r : 0, items: (await catalogue()).filter(i => i.member !== actor.id).map(i => ({ id: i.id, title: i.title, by: i.by, total: i.total, category: i.category, region: i.region })) };
  }
  async function redeem(d, actor) {
    const item = (await catalogue()).find(i => i.id === (d && d.itemId));
    if (!item || !actor) throw err('NOT_FOUND', 'that reward is not offered');
    if (Number(d.total) !== item.total) throw err('PRICE_CHANGED', 'the price changed; check it again');
    const r = await pointsFlow.payShop({ actor, shop: { uid: item.uid, member: item.member }, price: item.price, password: d.password, idemKey: d.idemKey, noFee: item.uid === 0 });
    if (!r.duplicate) await run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,'RVORDER','-',?,'',?)", 'rvorder:' + r.ref, JSON.stringify({ member: actor.id, uid: item.uid, title: item.title, points: r.points, ref: r.ref }), Date.now());
    return { ref: r.ref, item: item.title, spent: r.points };
  }
  async function settings(actor) { authorize(actor, 'SUPER_ADMIN'); return { on: (await cfg('giving_rule_enabled')) === true, items: (await catalogue()).filter(i => i.uid === 0), orders: await rows('RVORDER') }; }
  async function configure(d, actor) {
    authorize(actor, 'SUPER_ADMIN');
    if (typeof d.on === 'boolean') {
      await run("UPDATE config SET value=? WHERE key='giving_rule_enabled'", JSON.stringify(d.on));
      if (d.on) await run("UPDATE config SET value=? WHERE key='giving_rate_approved_by'", JSON.stringify(String(actor.id)));
    } else if (d.remove) await run("DELETE FROM site_content WHERE id=? AND kind='SPITEM'", String(d.remove));
    else {
      const title = String(d.title || '').trim().slice(0, 100), price = Number(d.price);
      if (!title || !Number.isSafeInteger(price) || price < 1) throw err('BAD_REQUEST', 'give a product name and a whole-number price');
      await run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,'SPITEM','-',?,'',?)", 'spitem:' + crypto.randomUUID(), JSON.stringify({ uid: 0, title, price, category: ['GOODS', 'SERVICE', 'VISIT', 'VEHICLE'].includes(d.category) ? d.category : 'GOODS', region: d.region === 'INTL' ? 'INTL' : 'LOCAL' }), Date.now());
    }
    await audit(actor, 'REVIVAL_SETTINGS', 'revival', d); return settings(actor);
  }
  return { shop, redeem, status, choose, settings, configure };
}
module.exports = { attachRevival };
