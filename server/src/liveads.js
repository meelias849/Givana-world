'use strict';
// Live sponsor ads. Amounts are in santim (1 ETB = 100). Earnings are RECORDED only: nothing is moved to wallets or paid out here.
// One stream pays one campaign price. Unused budget stays in the campaign; there is deliberately no refund path.
const crypto = require('crypto');
const T = `
CREATE TABLE IF NOT EXISTS live_ad_campaigns (id TEXT PRIMARY KEY, sponsor TEXT NOT NULL, body TEXT NOT NULL, price_cents BIGINT NOT NULL CHECK (price_cents > 0), budget_cents BIGINT NOT NULL CHECK (budget_cents > 0), min_followers BIGINT NOT NULL, funding_ref TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL, created_ms BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS live_ad_beneficiary (one BIGINT PRIMARY KEY CHECK (one = 1), ref TEXT NOT NULL, set_by TEXT NOT NULL, set_ms BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS live_ad_optin (member TEXT PRIMARY KEY REFERENCES members(member));
CREATE TABLE IF NOT EXISTS live_ad_runs (stream TEXT PRIMARY KEY REFERENCES live_streams(id), campaign TEXT NOT NULL REFERENCES live_ad_campaigns(id), price_cents BIGINT NOT NULL, status TEXT NOT NULL CHECK (status IN ('RESERVED','EARNED','VOID')), created_ms BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS live_ad_earnings (stream TEXT NOT NULL REFERENCES live_streams(id), role TEXT NOT NULL CHECK (role IN ('HOST','GUEST','CHOSEN')), payee TEXT NOT NULL, cents BIGINT NOT NULL CHECK (cents >= 0), PRIMARY KEY (stream, role, payee));
`;
async function attachLiveAds(engine, live, { wallet = null, minFollowers = 100, minLikers = 1000 } = {}) {
  const { db, get, all, run, err, clock, audit, authorize } = engine;
  await db.exec(T.replace(/BIGINT/g, 'INTEGER'));
  await db.exec('CREATE TABLE IF NOT EXISTS live_ad_points (member TEXT PRIMARY KEY REFERENCES members(member), points INTEGER NOT NULL)');
  await engine.foundation.registerAccount({ code: 'LIVE_AD_FUNDS', label: 'Live ad money (sponsor prepaid)', grp: 'SPONSOR', kind: 'RESTRICTED' });
  await engine.foundation.registerAccount({ code: 'LIVE_AD_PAYABLE', label: 'Live ad shares owed', grp: 'SPONSOR', kind: 'OBLIGATION' });
  const book = (ev, from, to, cents, actor) => engine.post(ev, 'CAMPAIGN_BUDGET_FUNDED', [{ account: from, amount: -cents }, { account: to, amount: cents }], { actor, txnType: 'CAMPAIGN_BUDGET_FUNDED' });
  // Hosts and guests are paid in points (1 point = 1 ETB). Santim below 1 ETB stay owed until they add up to a whole point.
  async function payPoints(m) {
    if (!wallet) return;
    const owed = await num("SELECT COALESCE(SUM(cents),0) n FROM live_ad_earnings WHERE payee=? AND role IN ('HOST','GUEST')", m);
    const paid = await num('SELECT COALESCE(SUM(points),0) n FROM live_ad_points WHERE member=?', m), add = Math.floor(owed / 100) - paid;
    if (add <= 0) return;
    // The wallet source appears only once there is something to pay into it.
    await engine.foundation.registerAccount({ code: 'OBLIG_LIVE_AD', label: 'Live ad points owed to hosts and guests', grp: 'REWARD_ACCOUNT', kind: 'OBLIGATION' });
    await wallet.registerCategory({ code: 'LIVE_AD', label: 'Live ad points', transferable: 1, spendable: 1 });
    const key = 'livead:' + m + ':' + (paid + add);
    await book(key, 'LIVE_AD_PAYABLE', 'OBLIG_LIVE_AD', add * 100, null);
    await wallet.credit({ member: m, category: 'LIVE_AD', amount: add, type: 'LIVE_AD_SHARE', ref: key, idemKey: key });
    await run('INSERT INTO live_ad_points(member,points) VALUES (?,?) ON CONFLICT(member) DO UPDATE SET points=excluded.points', m, paid + add);
  }
  const need = (c, code, msg) => { if (!c) throw err(code, msg); };
  const num = async (sql, ...a) => Number((await get(sql, ...a)).n);
  const member = a => { need(a && a.role === 'MEMBER', 'FORBIDDEN', 'sign in as a member'); return a.id; };
  const followers = m => num("SELECT COUNT(*) n FROM live_follows f JOIN members x ON x.member=f.follower WHERE f.host=? AND x.status='ACTIVE'", m);
  const likers = m => num("SELECT COUNT(DISTINCT l.member) n FROM live_likes l JOIN live_streams s ON s.id=l.stream JOIN members x ON x.member=l.member WHERE s.host=? AND l.member<>s.host AND x.status='ACTIVE'", m);
  async function mine(actor) {
    const m = member(actor), f = await followers(m), l = await likers(m);
    return { optedIn: !!(await get('SELECT 1 x FROM live_ad_optin WHERE member=?', m)), followers: f, likers: l, needFollowers: minFollowers, needLikers: minLikers, eligible: f > minFollowers && l > minLikers };
  }
  async function optIn({ on }, actor) {
    const m = member(actor);
    if (on === true) await run('INSERT INTO live_ad_optin(member) VALUES (?) ON CONFLICT(member) DO NOTHING', m); else await run('DELETE FROM live_ad_optin WHERE member=?', m);
    return mine(actor);
  }
  // ---- Super Admin only: the chosen member or project is never shown to anyone else ----
  async function overview(actor) {
    authorize(actor, 'SUPER_ADMIN'); const b = await get('SELECT ref FROM live_ad_beneficiary WHERE one=1');
    return { beneficiary: b ? b.ref : null, campaigns: await all("SELECT c.id,c.sponsor,c.price_cents,c.budget_cents,c.min_followers,(SELECT COALESCE(SUM(price_cents),0) FROM live_ad_runs r WHERE r.campaign=c.id AND r.status<>'VOID') used_cents FROM live_ad_campaigns c ORDER BY c.created_ms DESC LIMIT 50") };
  }
  async function setBeneficiary({ ref }, actor) {
    authorize(actor, 'SUPER_ADMIN'); const v = String(ref || '').trim(); need(v.length >= 3 && v.length <= 80, 'BAD_REQUEST', 'give a member ID or project ID');
    await run('INSERT INTO live_ad_beneficiary(one,ref,set_by,set_ms) VALUES (1,?,?,?) ON CONFLICT(one) DO UPDATE SET ref=excluded.ref, set_by=excluded.set_by, set_ms=excluded.set_ms', v, actor.id, clock());
    await audit(actor, 'LIVE_AD_BENEFICIARY_SET', 'ads', {}); return overview(actor);
  }
  async function createCampaign(d, actor) {
    authorize(actor, 'SUPER_ADMIN');
    const sponsor = String(d.sponsor || '').trim().slice(0, 80), body = String(d.text || '').trim().slice(0, 120), ref = String(d.fundingRef || '').trim().slice(0, 80);
    const price = Math.round(Number(d.price) * 100), budget = Math.round(Number(d.budget) * 100), minF = Math.max(0, Math.floor(Number(d.minFollowers) || 0));
    need(sponsor && body && ref, 'BAD_REQUEST', 'sponsor, ad text and the verified payment reference are required');
    need(price > 0 && budget >= price && budget <= 1e11, 'BAD_REQUEST', 'the budget must cover at least one stream');
    const id = 'AD-' + crypto.randomBytes(6).toString('hex');
    await run('INSERT INTO live_ad_campaigns(id,sponsor,body,price_cents,budget_cents,min_followers,funding_ref,created_by,created_ms) VALUES (?,?,?,?,?,?,?,?,?)', id, sponsor, body, price, budget, minF, ref, actor.id, clock());
    await book('liveadfund:' + id, 'EXTERNAL', 'LIVE_AD_FUNDS', budget, actor);
    await audit(actor, 'LIVE_AD_CAMPAIGN_CREATED', id, { price, budget }); return overview(actor);
  }
  // Sponsor money recorded here enters the books outside the payments table; the reconciliation must count it.
  const prevIn = engine.sinks.extraInflow; engine.sinks.extraInflow = async () => (prevIn ? await prevIn() : 0) + await num('SELECT COALESCE(SUM(budget_cents),0) n FROM live_ad_campaigns');
  // ---- stream hooks ----
  live.internal.hooks.onStart.push(async s => {
    const e = await mine({ role: 'MEMBER', id: s.host });
    if (!e.optedIn || !e.eligible || !(await get('SELECT 1 x FROM live_ad_beneficiary WHERE one=1'))) return;
    for (const c of await all('SELECT id FROM live_ad_campaigns WHERE min_followers < ? ORDER BY price_cents DESC, created_ms', e.followers)) {
      const r = await run("INSERT INTO live_ad_runs(stream,campaign,price_cents,status,created_ms) SELECT ?, c.id, c.price_cents, 'RESERVED', CAST(? AS BIGINT) FROM live_ad_campaigns c WHERE c.id=? AND c.budget_cents >= c.price_cents + (SELECT COALESCE(SUM(price_cents),0) FROM live_ad_runs x WHERE x.campaign=c.id AND x.status<>'VOID')", s.id, clock(), c.id);
      if (r.changes === 1) return;
    }
  });
  live.internal.hooks.onEnd.push(async id => {
    const r = await get("SELECT price_cents FROM live_ad_runs WHERE stream=? AND status='RESERVED'", id); if (!r) return;
    const s = await get('SELECT host,started_ms,ended_ms FROM live_streams WHERE id=?', id);
    const held = await get("SELECT 1 x FROM live_holds WHERE stream=? AND (released_ms IS NULL OR decision='UPHELD')", id);
    const seen = await num("SELECT COUNT(*) n FROM live_sessions WHERE stream_id=? AND (member IS NULL OR member<>?)", id, s.host);
    if (held || !seen) { await run("UPDATE live_ad_runs SET status='VOID' WHERE stream=?", id); return; }
    const length = Number(s.ended_ms) - Number(s.started_ms), time = new Map();
    for (const x of await all("SELECT member,joined_ms,last_seen_ms FROM live_sessions WHERE stream_id=? AND role='GUEST' AND member IS NOT NULL", id)) time.set(x.member, (time.get(x.member) || 0) + Math.max(0, Number(x.last_seen_ms) - Number(x.joined_ms)));
    const guests = [...time].filter(([, t]) => t > length * 0.75).map(([m]) => m);
    const price = Number(r.price_cents), put = (role, payee, cents) => run('INSERT INTO live_ad_earnings(stream,role,payee,cents) VALUES (?,?,?,?)', id, role, payee, cents);
    const host = Math.floor(price * (guests.length ? 25 : 50) / 100), each = guests.length ? Math.floor(Math.floor(price * 25 / 100) / guests.length) : 0;
    const chosen = (await get('SELECT ref FROM live_ad_beneficiary WHERE one=1')).ref;
    await put('HOST', s.host, host); for (const g of guests) await put('GUEST', g, each);
    await put('CHOSEN', chosen, price - host - each * guests.length);   // half, plus any rounding remainder
    await run("UPDATE live_ad_runs SET status='EARNED' WHERE stream=?", id);
    await book('liveadshare:' + id, 'LIVE_AD_FUNDS', 'LIVE_AD_PAYABLE', price, null);
    for (const m of new Set([s.host, ...guests])) await payPoints(m);
  });
  const adFor = async id => { const a = await get("SELECT c.sponsor,c.body FROM live_ad_runs r JOIN live_ad_campaigns c ON c.id=r.campaign WHERE r.stream=? AND r.status='RESERVED'", id); return a ? { sponsor: a.sponsor, text: a.body } : null; };
  async function report(id, actor) {
    const m = member(actor), s = await get('SELECT * FROM live_streams WHERE id=?', String(id)); need(s && s.host === m, 'FORBIDDEN', 'only the host sees this report'); need(s.status === 'ENDED', 'BAD_STATE', 'the report is ready when the stream ends');
    const e = await all('SELECT role,cents FROM live_ad_earnings WHERE stream=?', s.id), sum = role => e.filter(x => x.role === role).reduce((a, x) => a + Number(x.cents), 0);
    return { minutes: Math.round((Number(s.ended_ms) - Number(s.started_ms)) / 60000), peakViewers: Number(s.peak_viewers),
      members: await num('SELECT COUNT(DISTINCT member) n FROM live_sessions WHERE stream_id=? AND member<>?', s.id, m), visitors: await num('SELECT COUNT(*) n FROM live_sessions WHERE stream_id=? AND member IS NULL', s.id),
      likes: await num('SELECT COALESCE(SUM(taps),0) n FROM live_likes WHERE stream=?', s.id), likers: await num('SELECT COUNT(*) n FROM live_likes WHERE stream=?', s.id),
      comments: await num('SELECT COUNT(*) n FROM live_chat WHERE stream_id=?', s.id), followers: await followers(m),
      ad: { hostCents: sum('HOST'), guestCents: sum('GUEST'), chosenCents: sum('CHOSEN') } };
  }
  Object.assign(live, { adFor });
  return { mine, optIn, overview, setBeneficiary, createCampaign, report };
}
module.exports = { attachLiveAds };
