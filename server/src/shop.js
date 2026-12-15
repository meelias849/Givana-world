'use strict';
// The member's side of the points shop: what can be bought and what was bought. Spending itself stays in engine.redeem (legacy points from the removed Reserve category first, if a member still has any, then Level reward
// points, one atomic transaction, idempotent on the member's key, stock checked inside it). Only the sources whose own rules allow spending are used; nothing here changes that.
async function attachShop(engine) {
  const { all, err } = engine;
  const member = actor => { if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN'); return actor.id; };
  // In-stock products only; the exact stock and the fulfiller are not shown to members.
  const products = async actor => { member(actor); return (await all('SELECT id, name, price_points, stock FROM products WHERE stock > 0 ORDER BY price_points, name LIMIT 200')).map(r => ({ id: r.id, name: r.name, pricePoints: r.price_points, fewLeft: r.stock <= 3 })); };
  const myRedemptions = async actor => (await all('SELECT r.id, r.ts_ms ts, r.points, r.status, r.fulfillment, COALESCE(p.name, r.product_id) name FROM redemptions r LEFT JOIN products p ON p.id=r.product_id WHERE r.member=? ORDER BY r.id DESC LIMIT 100', member(actor)));
  return { products, myRedemptions };
}
module.exports = { attachShop };
