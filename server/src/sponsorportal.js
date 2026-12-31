'use strict';
// Sponsorship: the Sponsor Portal (own data only) and the Management Portal (ADMIN or the sponsorship:manage permission).
const crypto = require('crypto');
async function attachSponsorPortal(engine, hub) {
  const { all, run, err, authorize, audit, clock = Date.now } = engine;
  const rows = async kind => (await all('SELECT id, body, created_ms FROM site_content WHERE kind=? ORDER BY created_ms DESC LIMIT 500', kind)).map(r => ({ at: Number(r.created_ms), ...JSON.parse(r.body), id: r.id }));
  const one = async id => { const r = (await all('SELECT body FROM site_content WHERE id=?', id))[0]; return r ? JSON.parse(r.body) : null; };
  const put = (id, kind, v) => run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,?,'-',?,'',?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", id, kind, JSON.stringify(v), Date.now());
  const text = (v, n) => String(v || '').trim().slice(0, n);
  const own = a => { if (!a || !['MEMBER', 'SPONSOR'].includes(a.role)) throw err('FORBIDDEN', 'sign in as a member or sponsor'); return a.id; };
  async function register(d, actor) {
    const owner = own(actor), company = text(d && d.company, 120), phone = text(d && d.phone, 30), about = text(d && d.about, 500);
    if (!company || phone.length < 7) throw err('BAD_REQUEST', 'give the company name and a phone number');
    const old = await one('spprof:' + owner);
    await put('spprof:' + owner, 'SPPROF', { owner, company, phone, about, status: old && old.status === 'APPROVED' && old.company === company ? 'APPROVED' : 'PENDING' });
    await audit(actor, 'SPONSOR_REGISTRATION', owner); return portal(actor);
  }
  const mineSubs = async owner => (await rows('SPSUB')).filter(s => s.owner === owner);
  async function portal(actor) {
    const owner = own(actor);
    return { profile: await one('spprof:' + owner), subscriptions: await mineSubs(owner) };
  }
  async function manage(actor) {
    authorize(actor, 'ADMIN');
    const items = await rows('SPITEM'), subs = await rows('SPSUB'), profiles = await rows('SPPROF');
    return { plans: await hub.plans(true), profiles, subscriptions: subs, items: items.filter(i => i.uid !== 0),
      report: { sponsors: profiles.filter(p => p.status === 'APPROVED').length, active: subs.filter(s => s.status === 'ACTIVE' && s.until > clock()).length, items: items.filter(i => i.uid !== 0 && (i.status || 'APPROVED') === 'APPROVED').length, waiting: profiles.filter(p => p.status === 'PENDING').length + subs.filter(s => s.status === 'PENDING').length + items.filter(i => i.status === 'PENDING').length,
        sales: (await rows('RVORDER')).filter(o => o.uid !== 0).reduce((n, o) => n + o.points, 0) } };
  }
  async function savePlan(d, actor) {
    authorize(actor, 'ADMIN');
    const id = text(d && d.id, 30), usd = Number(d && d.usd), products = Number(d && d.products), benefits = text(d && d.benefits, 300);
    if (!/^[A-Za-z][A-Za-z0-9 ]{1,29}$/.test(id) || !Number.isSafeInteger(usd) || usd < 1 || usd > 1e6 || !Number.isSafeInteger(products) || products < 0) throw err('BAD_REQUEST', 'give a plan name, a yearly price in USD and a product limit (0 = unlimited)');
    await put('spplan:' + id, 'SPPLAN', { name: id, usd, products, benefits, active: d.active !== false }); await audit(actor, 'SPONSOR_PLAN_SAVED', id, { usd, products }); return { id };
  }
  async function review(d, actor) {
    authorize(actor, 'ADMIN');
    const id = text(d && d.id, 200), status = d && d.status, note = text(d && d.note, 300);
    const kind = id.startsWith('spprof:') ? 'SPPROF' : id.startsWith('spitem:') ? 'SPITEM' : null, v = kind && await one(id);
    if (!v || !['APPROVED', 'REJECTED'].includes(status)) throw err('NOT_FOUND', 'nothing to review');
    if (status === 'REJECTED' && !note) throw err('BAD_REQUEST', 'write the reason');
    await put(id, kind, { ...v, status, note }); await audit(actor, kind + '_' + status, id, { note }); return { id, status };
  }
  // Finance or an Admin records that the plan payment really arrived; only then can the plan be approved.
  async function verifyPayment(d, actor) {
    if (!actor || !['ADMIN', 'SUPER_ADMIN', 'FINANCE'].includes(actor.role)) throw err('FORBIDDEN', 'Finance or Admin only');
    const id = text(d && d.id, 200), s = id.startsWith('spsub:') && await one(id);
    if (!s || s.status !== 'PENDING') throw err('NOT_FOUND', 'no payment waiting');
    await put(id, 'SPSUB', { ...s, paid: true }); await audit(actor, 'SPONSOR_PAYMENT_VERIFIED', id, { amount: s.amount, currency: s.currency }); return { id, paid: true };
  }
  return { register, portal, manage, savePlan, review, verifyPayment };
}
module.exports = { attachSponsorPortal };
