'use strict';
// Sponsorship plans, the daily USD->ETB rate, sponsor games (no points) and the help-request withdrawal fee switch.
const crypto = require('crypto');
const PLANS = [['Bronze', 20, 5], ['Silver', 50, 15], ['Gold', 120, 40], ['Platinum', 300, 100], ['Diamond', 1000, 0]].map(([id, usd, products]) => ({ id, usd, products }));
async function attachSponsorHub(engine, opts = {}) {
  const { all, run, err, authorize, audit, clock = Date.now } = engine, fetcher = opts.fetch || globalThis.fetch;
  const rows = async kind => (await all('SELECT id, body FROM site_content WHERE kind=? ORDER BY created_ms DESC LIMIT 200', kind)).map(r => ({ id: r.id, ...JSON.parse(r.body) }));
  const one = async id => { const r = (await all('SELECT body FROM site_content WHERE id=?', id))[0]; return r ? JSON.parse(r.body) : null; };
  const put = (id, kind, v) => run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,?,'-',?,'',?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", id, kind, JSON.stringify(v), Date.now());
  const who = (a, roles) => { if (!a || !roles.includes(a.role)) throw err('FORBIDDEN', 'not allowed for your role'); };
  engine.withdrawalFeeOff = async () => !((await one('wdfee')) || {}).charge;   // no fee for help recipients until the Super Admin turns it on

  // What the person said they are when registering. It gives no rights: sponsors still need an approved plan, partners an account from the Super Admin.
  if (engine.registrationHooks) engine.registrationHooks.push(async ({ member, accountType, orgName }) => {
    if (!['SPONSOR', 'PARTNER'].includes(accountType)) return;
    await put('acctype:' + member, 'ACCTYPE', { member, type: accountType, org: String(orgName || '').trim().slice(0, 120) });
  });
  const myType = async actor => (actor ? ((await one('acctype:' + actor.id)) || {}).type || null : null);

  let trying = 0;
  async function rate() {
    const saved = await one('fxusd'), manual = saved && saved.manual;
    if (!manual && (!saved || clock() - saved.at > 864e5) && clock() - trying > 36e5 && fetcher && process.env.NODE_TEST_CONTEXT === undefined) {
      trying = clock();
      try {
        const j = await (await fetcher('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(5000) })).json(), etb = j && j.rates && j.rates.ETB;
        if (etb > 1 && etb < 100000) { const v = { etb, at: clock(), manual: false }; await put('fxusd', 'FX', v); return v; }
      } catch (e) { console.error('rate update failed', e && e.message); }
    }
    return saved || { etb: null, at: null, manual: false };
  }
  async function setRate(d, actor) {
    authorize(actor, 'SUPER_ADMIN'); const etb = Number(d && d.etb);
    if (d && d.auto) { await put('fxusd', 'FX', { etb: (await rate()).etb, at: 0, manual: false }); trying = 0; }
    else { if (!(etb > 1 && etb < 100000)) throw err('BAD_REQUEST', 'give the birr value of 1 USD'); await put('fxusd', 'FX', { etb, at: clock(), manual: true }); }
    await audit(actor, 'FX_RATE_SET', 'usd', { etb, auto: !!(d && d.auto) }); return rate();
  }
  async function setFee(d, actor) { authorize(actor, 'SUPER_ADMIN'); await put('wdfee', 'CFG', { charge: !!(d && d.charge) }); await audit(actor, 'WITHDRAWAL_FEE_SWITCH', 'help', { charge: !!(d && d.charge) }); return { charge: !!(d && d.charge) }; }

  // The built-in plans, overridden or extended by what Management saved.
  async function plans(includeHidden) {
    const map = new Map(PLANS.map(p => [p.id, { ...p, benefits: '', active: true }]));
    for (const r of await rows('SPPLAN')) map.set(r.name, { id: r.name, usd: r.usd, products: r.products, benefits: r.benefits, active: r.active });
    return [...map.values()].filter(p => includeHidden || p.active).sort((a, b) => a.usd - b.usd);
  }

  async function overview(actor) {
    const r = await rate(), mine = actor ? (await rows('SPSUB')).find(s => s.owner === actor.id) : null;
    const current = await plans();
    return { myType: await myType(actor), partners: actor && ['ADMIN', 'SUPER_ADMIN'].includes(actor.role) ? (await rows('ACCTYPE')).filter(x => x.type === 'PARTNER').map(x => x.org) : undefined, plans: current.map(p => ({ ...p, etb: r.etb ? Math.round(p.usd * r.etb) : null })), rate: r, mine: mine || null, chargeFee: !(await engine.withdrawalFeeOff()) };
  }
  async function apply(d, actor) {
    who(actor, ['SPONSOR', 'MEMBER']);
    const plan = (await plans()).find(p => p.id === (d && d.plan)), company = String((d && d.company) || '').trim().slice(0, 120), reference = String((d && d.reference) || '').trim().slice(0, 80), currency = d && d.currency;
    if (!plan || !company || !reference || !['USD', 'ETB'].includes(currency)) throw err('BAD_REQUEST', 'choose a plan and currency, and give the company name and payment reference');
    const r = await rate(); if (currency === 'ETB' && !r.etb) throw err('BAD_REQUEST', 'the birr rate is not available yet');
    if ((await rows('SPSUB')).some(s => s.owner === actor.id && s.status === 'PENDING')) throw err('DUPLICATE', 'you already have a request waiting');
    const id = 'spsub:' + crypto.randomUUID();
    await put(id, 'SPSUB', { owner: actor.id, plan: plan.id, company, reference, currency, amount: currency === 'USD' ? plan.usd : Math.round(plan.usd * r.etb), status: 'PENDING' });
    await audit(actor, 'SPONSOR_PLAN_REQUEST', id, { plan: plan.id }); return { id };
  }
  async function list(actor) { who(actor, ['ADMIN', 'SUPER_ADMIN', 'FINANCE']); return { items: await rows('SPSUB') }; }
  // The Admin's decision, including a sponsor who cannot or will not supply the products.
  async function decide(d, actor) {
    authorize(actor, 'ADMIN'); const s = await one(String((d && d.id) || '')), status = d && d.status, note = String((d && d.note) || '').trim().slice(0, 300);
    if (!s || !String(d.id).startsWith('spsub:')) throw err('NOT_FOUND', 'no such sponsorship');
    if (!['ACTIVE', 'SUSPENDED', 'REJECTED', 'ENDED'].includes(status)) throw err('BAD_REQUEST', 'unknown decision');
    if (status !== 'ACTIVE' && !note) throw err('BAD_REQUEST', 'write the reason for the decision');
    if (status === 'ACTIVE' && !s.paid) throw err('PAYMENT_NOT_VERIFIED', 'verify the payment first');
    await put(d.id, 'SPSUB', { ...s, status, note, until: status === 'ACTIVE' ? (s.until || clock() + 365 * 864e5) : s.until });
    await audit(actor, 'SPONSOR_DECISION', d.id, { status, note }); return { id: d.id, status };
  }
  const live = async owner => (await rows('SPSUB')).some(s => s.owner === owner && s.status === 'ACTIVE' && s.until > clock());
  async function games(actor) {
    const out = [];
    for (const g of await rows('SPGAME')) if (g.admin || await live(g.owner)) out.push({ id: g.id, title: g.title, url: g.url, mine: !!actor && g.owner === actor.id });
    return { items: out };
  }
  async function saveGame(d, actor) {
    const admin = !!actor && ['ADMIN', 'SUPER_ADMIN'].includes(actor.role);
    if (!admin && !(actor && await live(actor.id))) throw err('FORBIDDEN', 'an active sponsorship is needed to add a game');
    const old = d && d.id ? await one(String(d.id)) : null;
    if (d && d.id && (!old || !String(d.id).startsWith('spgame:') || (!admin && old.owner !== actor.id))) throw err('FORBIDDEN', 'you can change only your own game');
    if (d && d.remove && old) { await run('DELETE FROM site_content WHERE id=?', d.id); await audit(actor, 'GAME_REMOVED', d.id); return { removed: true }; }
    const title = String((d && d.title) || '').trim().slice(0, 100), url = String((d && d.url) || '').trim();
    if (!title || !/^https:\/\/[^\s"'<>]{3,400}$/.test(url)) throw err('BAD_REQUEST', 'give a title and an https:// game link');
    const id = old ? d.id : 'spgame:' + crypto.randomUUID();
    await put(id, 'SPGAME', { owner: old ? old.owner : actor.id, admin: old ? old.admin : admin, title, url }); await audit(actor, 'GAME_SAVED', id); return { id };
  }
  return { plans, overview, setRate, setFee, apply, list, decide, games, saveGame };
}
module.exports = { attachSponsorHub, PLANS };
