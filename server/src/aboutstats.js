'use strict';
// Public "About Us" numbers. Only totals leave the server; a group of fewer than 5 people is shown as "<5", never exactly.
async function attachAbout(engine) {
  const { get, all, run, err, clock = Date.now } = engine;
  const year = () => new Date(clock()).getUTCFullYear();
  const clean = d => {
    const by = Number(d && d.birthYear), region = String((d && d.region) || '').trim().replace(/\s+/g, ' ').slice(0, 40), country = String((d && d.country) || '').trim().toUpperCase().slice(0, 2);
    return { birthYear: Number.isInteger(by) && by >= 1900 && by < year() ? by : null, region, country: /^[A-Z]{2}$/.test(country) ? country : '' };
  };
  const put = (member, v) => run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,'DEMOG','-',?,'',?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", 'demog:' + member, JSON.stringify(v), Date.now());
  const mine = async member => { const r = (await all('SELECT body FROM site_content WHERE id=?', 'demog:' + member))[0]; return r ? JSON.parse(r.body) : { birthYear: null, region: '', country: '' }; };
  if (engine.registrationHooks) engine.registrationHooks.push(async d => { if (d.member) await put(d.member, clean(d)); });
  async function info(d, actor) {
    if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN', 'members only');
    if (d) { const old = await mine(actor.id), v = clean(d); await put(actor.id, { birthYear: v.birthYear || old.birthYear, region: v.region || old.region, country: v.country || old.country }); }
    return mine(actor.id);
  }
  const show = n => (n < 5 ? '<5' : n);
  async function stats() {
    const members = (await get("SELECT COUNT(*) n FROM users WHERE member IS NOT NULL")).n;
    const profiles = new Map((await all('SELECT member, country FROM member_profile')).map(p => [p.member, p.country]));
    const demog = new Map((await all("SELECT id, body FROM site_content WHERE kind='DEMOG'")).map(r => [r.id.slice(6), JSON.parse(r.body)]));
    const countries = {}, ages = { '<18': 0, '18–24': 0, '25–34': 0, '35–44': 0, '45–54': 0, '55+': 0 };
    for (const u of await all('SELECT member FROM users WHERE member IS NOT NULL')) {
      const d = demog.get(u.member) || {}, code = String(profiles.get(u.member) || d.country || '').toUpperCase();
      if (/^[A-Z]{2}$/.test(code)) { const c = countries[code] || (countries[code] = { n: 0, regions: {} }); c.n++; if (d.region) c.regions[d.region] = (c.regions[d.region] || 0) + 1; }
      if (d.birthYear) { const a = year() - d.birthYear; ages[a < 18 ? '<18' : a < 25 ? '18–24' : a < 35 ? '25–34' : a < 45 ? '35–44' : a < 55 ? '45–54' : '55+']++; }
    }
    const aged = Object.values(ages).reduce((a, b) => a + b, 0), top = o => Object.entries(o).sort((a, b) => b[1] - a[1]);
    return { members: Number(members), countryCount: Object.keys(countries).length,
      countries: top(Object.fromEntries(Object.entries(countries).map(([k, v]) => [k, v.n]))).map(([code, n]) => ({ code, n: show(n), size: n < 5 ? 1 : n, regions: top(countries[code].regions).map(([name, m]) => ({ name, n: show(m), size: m < 5 ? 1 : m })) })),
      ages: Object.entries(ages).map(([group, n]) => ({ group, pct: aged >= 5 ? Math.round(n * 100 / aged) : 0 })), ageKnown: aged >= 5 };
  }
  return { info, stats };
}
module.exports = { attachAbout };
