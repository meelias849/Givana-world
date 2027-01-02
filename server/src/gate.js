'use strict';
// Country, profile and the new-member payment gate. A row is made at registration, so only members who register from now on are gated.
const T = `
CREATE TABLE IF NOT EXISTS member_profile (member TEXT PRIMARY KEY REFERENCES members(member), country TEXT NOT NULL, full_name TEXT, phone TEXT, city TEXT, photo TEXT, skipped_ms BIGINT, gated BIGINT NOT NULL);
`;
const CC = /^[A-Z]{2}$/;
async function attachGate(engine, manualPay) {
  const { db, get, all, run, err, clock } = engine;
  await db.exec(T.replace(/BIGINT/g, 'INTEGER'));
  engine.registrationHooks.push(async ({ member, country }) => {
    await run('INSERT INTO member_profile(member,country,gated) VALUES (?,?,1) ON CONFLICT(member) DO NOTHING', member, CC.test(country || '') ? country : '');
  });
  const row = m => get('SELECT * FROM member_profile WHERE member=?', m);
  async function status(actor) {
    const m = actor.id, p = await row(m), pays = await all("SELECT kind,status FROM manual_payments WHERE member=? AND kind IN ('REGISTRATION','MONTHLY')", m);
    const has = (k, s) => pays.some(x => x.kind === k && s.includes(x.status));
    const registration = has('REGISTRATION', ['APPROVED']), monthly = has('MONTHLY', ['APPROVED']);
    const waiting = ['REGISTRATION', 'MONTHLY'].every(k => has(k, ['APPROVED', 'SUBMITTED', 'VERIFIED'])) && !(registration && monthly);
    // Only Ethiopian members can be gated today: there is no foreign-currency payment channel yet.
    const open = !!(await manualPay.settings()).enabled;
    const due = !!(p && Number(p.gated) && p.country === 'ET' && open && !(registration && monthly));
    // The one skip lasts for the sign-in it was used in: any newer sign-in locks again.
    const skipped = p && p.skipped_ms !== null ? Number(p.skipped_ms) : null;
    const last = due && skipped !== null ? Number((await get('SELECT MAX(s.created_ms) n FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.member=?', m)).n || 0) : 0;
    const locked = due && (skipped === null || last > skipped);
    // Has this month's contribution been reported or paid? Used for the reminder; it blocks nothing.
    const now = new Date(clock()), first = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1), period = now.toISOString().slice(0, 7);
    const paid = (await get("SELECT COUNT(*) c FROM manual_payments WHERE member=? AND kind='MONTHLY' AND status IN ('SUBMITTED','VERIFIED','APPROVED') AND created_ms>=?", m, first)).c
      + (await get("SELECT COUNT(*) c FROM payments WHERE member=? AND kind='MONTHLY' AND status='VERIFIED' AND (period=? OR verified_ms>=?)", m, period, first)).c;
    const monthlyDue = open && !due && (!p || p.country === 'ET' || !p.country) && Number(paid) === 0;
    return { country: p ? p.country : '', fullName: (p && p.full_name) || '', phone: (p && p.phone) || '', city: (p && p.city) || '', photo: (p && p.photo) || '',
      registration, monthly, waiting, monthlyDue, registrationSent: has('REGISTRATION', ['SUBMITTED', 'VERIFIED', 'APPROVED']), monthlySent: has('MONTHLY', ['SUBMITTED', 'VERIFIED', 'APPROVED']), mustPay: due, canSkip: due && skipped === null, locked, skipEndsMs: null };
  }
  // Order of payments for a new member: registration fee first, then the monthly contribution, then everything else after approval.
  async function order(actor, kind) {
    const s = await status(actor), p = await row(actor.id);
    if (!p || !Number(p.gated) || p.country !== 'ET' || kind === 'REGISTRATION' || s.registration || (kind === 'MONTHLY' && s.registrationSent)) return;
    throw err('REGISTRATION_FIRST', 'pay the registration fee first');
  }
  async function skip(actor) {
    await run('UPDATE member_profile SET skipped_ms=? WHERE member=? AND skipped_ms IS NULL', clock(), actor.id);   // once only
    return status(actor);
  }
  async function save(d, actor) {
    const m = actor.id, clean = (v, n) => String(v || '').trim().slice(0, n);
    await run('INSERT INTO member_profile(member,country,gated) VALUES (?,?,0) ON CONFLICT(member) DO NOTHING', m, '');
    const p = await row(m), country = p.country || (CC.test(d.country || '') ? d.country : '');   // once set, a member cannot change the country
    if (!country) throw err('BAD_REQUEST', 'choose your country');
    const photo = d.photo === undefined ? p.photo : String(d.photo);
    if (photo && (photo.length > 60000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo))) throw err('BAD_REQUEST', 'the photo must be a small JPG, PNG or WebP image');
    await run('UPDATE member_profile SET country=?, full_name=?, phone=?, city=?, photo=? WHERE member=?', country, clean(d.fullName, 80), clean(d.phone, 30), clean(d.city, 60), photo || null, m);
    return status(actor);
  }
  const country = async m => { const p = await row(m); return p ? p.country : ''; };
  const photo = async m => { const p = await row(m); return (p && p.photo) || ''; };   // the one picture: account and Live use it
  return { status, order, skip, save, country, photo };
}
module.exports = { attachGate };
