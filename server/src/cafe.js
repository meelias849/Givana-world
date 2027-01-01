'use strict';
// Sponsor (cafe) wallet: finding the sponsor by Givana ID, and payouts that Finance records after sending the bank transfer.
const crypto = require('crypto');
const { makeVault } = require('./privacy');
const { PLANS } = require('./sponsorhub');
const withFee = price => price + Math.ceil(price / 10);
async function attachCafe(engine, pointsFlow) {
  const { get, all, run, tx, err, audit, post, clock = Date.now } = engine, F = engine.foundation, vault = makeVault({ env: engine.env });
  const rows = async kind => (await all('SELECT id, body FROM site_content WHERE kind=? ORDER BY created_ms DESC LIMIT 500', kind)).map(r => ({ id: r.id, ...JSON.parse(r.body) }));
  const save = (id, v) => run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,'SPPAYOUT','-',?,'',?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", id, JSON.stringify(v), Date.now());
  const active = async () => (await rows('SPSUB')).filter(s => s.status === 'ACTIVE' && s.until > clock());
  // The sponsor behind a signed-in account or a typed Givana ID: its user row id and the name on the approved sponsorship.
  async function shopOf(user) {
    if (!user) return null;
    const owners = [user.member, 'u' + user.id, String(user.id)].filter(Boolean), sub = (await active()).find(s => owners.includes(String(s.owner)));
    return sub ? { plan: sub.plan, uid: user.id, member: user.member || null, name: sub.company, id: user.member ? String((await get('SELECT member_no FROM member_numbers WHERE member=?', user.member) || {}).member_no || '') : 'GV-SP-' + String(user.id).padStart(4, '0') } : null;
  }
  async function find(code, actor) {
    if (!actor) throw err('FORBIDDEN', 'sign in');
    const no = String(code || '').replace(/\s+/g, '').toUpperCase(), staff = /^GV-SP-(\d+)$/.exec(no);
    const u = staff ? await get('SELECT id, member FROM users WHERE id=? AND member IS NULL', Number(staff[1])) : await get('SELECT u.id AS id, u.member AS member FROM users u JOIN member_numbers m ON m.member=u.member WHERE m.member_no=?', no);
    const s = await shopOf(u); if (!s) throw err('NOT_FOUND', 'no approved sponsor has that Givana ID');
    return { name: s.name, id: s.id, uid: s.uid, items: (await itemsOf(s.uid)).filter(approved).slice(0, await limitOf(s.plan)).map(i => ({ itemId: i.id, title: i.title, total: withFee(i.price) })) };
  }
  // What a sponsor sells. Only the sponsor writes the price; how many items depends on the approved plan.
  const itemsOf = async uid => (await rows('SPITEM')).filter(i => i.uid === uid).reverse();
  const limitOf = async plan => ((await rows('SPPLAN')).find(p => p.name === plan) || PLANS.find(p => p.id === plan) || { products: 1 }).products || 100000;
  const approved = i => (i.status || 'APPROVED') === 'APPROVED';   // products listed before reviews existed stay on sale
  async function saveItem(d, actor) {
    const s = await me(actor), id = String((d && d.itemId) || '');
    return await tx(async () => {
      const mine = await itemsOf(s.uid), old = id ? mine.find(i => i.id === id) : null;
      if (id && !old) throw err('NOT_FOUND', 'no such product of yours');
      if (d.remove && old) { await run('DELETE FROM site_content WHERE id=?', id); await audit(actor, 'SPONSOR_ITEM_REMOVED', id); return { removed: true }; }
      const title = String(d.title || '').trim().slice(0, 100), price = Number(d.price);
      if (!title || !Number.isSafeInteger(price) || price < 1 || price > 1e7) throw err('BAD_REQUEST', 'give a product name and a price in whole birr');
      const cap = await limitOf(s.plan); if (!old && mine.length >= cap) throw err('PLAN_LIMIT', `your plan allows ${cap} products`);
      const picture = d.image === undefined ? (old && old.image) || '' : String(d.image || '');
      if (picture && (!/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(picture) || picture.length > 300000)) throw err('BAD_REQUEST', 'the picture is too large or not a picture');
      const key = old ? id : 'spitem:' + crypto.randomUUID();
      await run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,'SPITEM','-',?,'',?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", key, JSON.stringify({ uid: s.uid, title, price, image: picture, category: d.category === 'SERVICE' ? 'SERVICE' : 'GOODS', status: 'PENDING' }), Date.now());
      await audit(actor, 'SPONSOR_ITEM_SAVED', key, { price }); return { itemId: key };
    });
  }
  async function pay(d, actor) {
    const f = await find(d && d.id, actor), u = await get('SELECT id, member FROM users WHERE id=?', f.uid);
    // the price is read here from the sponsor's own list; nothing the member sends can change it
    const item = (await itemsOf(u.id)).find(i => i.id === (d && d.itemId) && f.items.some(x => x.itemId === i.id)), qty = Number((d && d.qty) || 1);
    if (!item) throw err('NOT_FOUND', 'that product is not sold here');
    if (!Number.isSafeInteger(qty) || qty < 1 || qty > 99) throw err('BAD_AMOUNT', 'quantity 1 to 99');
    if (Number(d.total) !== withFee(item.price * qty)) throw err('PRICE_CHANGED', 'the price changed; check it again');
    const r = await pointsFlow.payShop({ actor, shop: { uid: u.id, member: u.member }, price: item.price * qty, password: d.password, idemKey: d.idemKey });
    return { ...r, shop: f.name, item: item.title, qty };
  }
  async function me(actor) {
    if (!actor) throw err('FORBIDDEN', 'sign in');
    const u = actor.role === 'MEMBER' ? await get('SELECT id, member FROM users WHERE member=?', actor.id) : await get('SELECT id, member FROM users WHERE id=?', Number(String(actor.id).replace(/^\D+/, '')));
    const s = await shopOf(u); if (!s) throw err('FORBIDDEN', 'only an approved sponsor has a sales wallet');
    return s;
  }
  const balance = async code => Number(((await get('SELECT balance_minor FROM ledger_balances WHERE account=?', code)) || {}).balance_minor || 0);
  const account = (code, label) => F.registerAccount({ code, label, grp: 'RESTRICTED', kind: 'RESTRICTED', mayGoNegative: 0 });
  async function wallet(actor) {
    const s = await me(actor);
    return { items: (await itemsOf(s.uid)).map(i => ({ itemId: i.id, title: i.title, price: i.price, image: i.image || '', category: i.category || 'GOODS', status: i.status || 'APPROVED', note: i.note || '' })), limit: await limitOf(s.plan), name: s.name, id: s.id, balance: (await balance('SPW:' + s.uid)) / 100, payouts: (await rows('SPPAYOUT')).filter(p => p.uid === s.uid).map(p => ({ amount: p.amount, status: p.status, bankRef: p.bankRef, note: p.note })) };
  }
  async function request(d, actor) {
    const s = await me(actor), amount = Number(d && d.amount), t = k => String((d && d[k]) || '').trim().slice(0, 100), key = t('idemKey');
    if (!Number.isSafeInteger(amount) || amount < 1) throw err('BAD_AMOUNT', 'give a whole number of birr');
    if (!t('bank') || !t('holder') || t('account').length < 6 || key.length < 8) throw err('BAD_REQUEST', 'give the bank, account holder and account number');
    return await tx(async () => {
      const id = 'sppay:' + s.uid + ':' + key; if ((await rows('SPPAYOUT')).some(p => p.id === id)) return { id, duplicate: true };
      if ((await balance('SPW:' + s.uid)) < amount * 100) throw err('INSUFFICIENT_FUNDS', 'the wallet does not hold that much');
      await account('SPH:' + s.uid, 'Sponsor payout in progress ' + s.uid);
      // the money leaves the wallet now, so it cannot be asked for twice
      await post('sp-hold:' + id, 'SHOP_PURCHASE', [{ account: 'SPW:' + s.uid, amount: -amount * 100 }, { account: 'SPH:' + s.uid, amount: amount * 100 }], { txnType: 'SPONSOR_PAYOUT', meta: { id } });
      await save(id, { uid: s.uid, name: s.name, amount, bank: t('bank'), holder: t('holder'), account: vault.seal(t('account')), status: 'REQUESTED' });
      await audit(actor, 'SPONSOR_PAYOUT_REQUEST', id, { amount }); return { id, duplicate: false };
    });
  }
  async function payouts(actor) {
    if (!actor || !['FINANCE', 'SUPER_ADMIN'].includes(actor.role)) throw err('FORBIDDEN', 'Finance only');
    return { items: (await rows('SPPAYOUT')).map(p => ({ ...p, account: String(vault.open(p.account)) })) };
  }
  async function decide(d, actor) {
    if (!actor || actor.role !== 'FINANCE') throw err('FORBIDDEN', 'only Finance records payouts');
    const action = d && d.action, text = String((d && d.text) || '').trim().slice(0, 100);
    return await tx(async () => {
      const p = (await rows('SPPAYOUT')).find(x => x.id === (d && d.id)); if (!p) throw err('NOT_FOUND', 'no such request');
      const { id, ...v } = p, open = ['REQUESTED', 'APPROVED'].includes(v.status), move = to => post('sp-' + action + ':' + id, 'SHOP_PURCHASE', [{ account: 'SPH:' + v.uid, amount: -v.amount * 100 }, { account: to, amount: v.amount * 100 }], { txnType: 'SPONSOR_PAYOUT', meta: { id } });
      if (action === 'APPROVE' && v.status === 'REQUESTED') v.status = 'APPROVED';
      else if (action === 'PAID' && v.status === 'APPROVED') { if (text.length < 4) throw err('BAD_REQUEST', 'write the bank transaction reference'); await account('SPPAID', 'Paid out to sponsors'); await move('SPPAID'); v.status = 'PAID'; v.bankRef = text; }
      else if (action === 'REJECT' && open) { if (!text) throw err('BAD_REQUEST', 'write the reason'); await move('SPW:' + v.uid); v.status = 'REJECTED'; v.note = text; }
      else throw err('INVALID_STATE', 'that step is not possible now');
      await save(id, v); await audit(actor, 'SPONSOR_PAYOUT_' + v.status, id); return { id, status: v.status };
    });
  }
  return { find, pay, saveItem, wallet, request, payouts, decide };
}
module.exports = { attachCafe };
