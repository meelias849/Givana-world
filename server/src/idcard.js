'use strict';
// Givana ID cards. The card is built from live account data; its QR carries only the account number and a signature.
const crypto = require('crypto');
async function attachIdCard(engine, secret) {
  const { get, all, run, err, authorize, audit } = engine;
  const blocked = async uid => (await all('SELECT id FROM site_content WHERE id=?', 'cardoff:' + uid)).length > 0;
  const sign = id => crypto.createHmac('sha256', String(secret)).update('idcard:' + id).digest('base64url').slice(0, 16);
  async function read(uid) {
    const u = await get('SELECT id, member, role, email_verified_ms FROM users WHERE id=?', uid); if (!u) return null;
    let name = '', photo = '', number;
    if (u.member) {
      const p = await get('SELECT full_name, photo FROM member_profile WHERE member=?', u.member), m = await get('SELECT member_no FROM member_numbers WHERE member=?', u.member);
      name = (p && p.full_name) || ''; photo = (p && p.photo) || ''; number = (m && String(m.member_no)) || '';
    } else {
      const r = (await all('SELECT body FROM site_content WHERE id=?', 'card:' + u.id))[0]; if (r) ({ name, photo } = JSON.parse(r.body));
      number = (u.role === 'SPONSOR' ? 'GV-SP-' : 'GV-ST-') + String(u.id).padStart(4, '0');
    }
    return { uid: u.id, role: u.role, name, photo, number, verified: !!u.email_verified_ms || !u.member };
  }
  const uidOf = actor => { const n = Number(String((actor && actor.id) || '').replace(/^\D+/, '')); if (actor && actor.role === 'MEMBER') return get('SELECT id FROM users WHERE member=?', actor.id).then(r => r && r.id); if (!n) throw err('FORBIDDEN', 'sign in'); return Promise.resolve(n); };
  async function mine(actor) {
    if (!actor) throw err('FORBIDDEN', 'sign in');
    const c = await read(await uidOf(actor)); if (!c) throw err('NOT_FOUND', 'no account');
    const complete = !!(c.name && c.photo && c.number);
    const off = await blocked(c.uid);
    return { ...c, complete, blocked: off, code: complete && !off ? c.uid + '.' + sign(c.uid) : null };
  }
  // Staff and sponsors have no member profile, so they give their card name and photo here. Members use My Profile.
  async function save(d, actor) {
    if (!actor || actor.role === 'MEMBER') throw err('FORBIDDEN', 'members change these in My Profile');
    const name = String((d && d.name) || '').trim().slice(0, 80), photo = String((d && d.photo) || '');
    if (!name || !/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(photo) || photo.length > 400000) throw err('BAD_REQUEST', 'give your full name and a small photo');
    await run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,'CARD','-',?,'',?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", 'card:' + (await uidOf(actor)), JSON.stringify({ name, photo }), Date.now());
    return mine(actor);
  }
  // Public: what a scan shows. No email or phone.
  async function check(code) {
    const [id, sig] = String(code || '').split('.');
    if (!/^\d+$/.test(id || '') || !sig) throw err('BAD_REQUEST', 'no card code');
    const good = sig.length === 16 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(id)).subarray(0, 16)), c = good ? await read(Number(id)) : null;
    if (c && await blocked(c.uid)) return { valid: false, blocked: true, number: c.number };
    return c && c.name ? { valid: true, name: c.name, photo: c.photo, number: c.number, role: c.role } : { valid: false };
  }
  // Super Admin stops or restores a card by the ID number printed on it (lost card, staff member who left).
  async function block(d, actor) {
    authorize(actor, 'SUPER_ADMIN');
    const no = String((d && d.number) || '').replace(/\s+/g, '').toUpperCase(), off = !!(d && d.blocked), staff = /^GV-(ST|SP)-(\d+)$/.exec(no);
    const u = staff ? await get('SELECT id FROM users WHERE id=? AND member IS NULL', Number(staff[2]))
      : await get('SELECT u.id AS id FROM users u JOIN member_numbers m ON m.member=u.member WHERE m.member_no=?', no);
    const c = u && await read(u.id);
    if (!c || c.number !== no) throw err('NOT_FOUND', 'no card with that ID number');
    if (off) await run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES (?,'CARDOFF',?,'-','',?) ON CONFLICT(id) DO NOTHING", 'cardoff:' + u.id, no, Date.now());
    else await run('DELETE FROM site_content WHERE id=?', 'cardoff:' + u.id);
    await audit(actor, off ? 'ID_CARD_BLOCKED' : 'ID_CARD_RESTORED', no); return { number: no, blocked: off };
  }
  async function blockedList(actor) { authorize(actor, 'SUPER_ADMIN'); return { numbers: (await all("SELECT title FROM site_content WHERE kind='CARDOFF' ORDER BY created_ms DESC")).map(r => r.title) }; }
  return { mine, save, check, block, blockedList };
}
module.exports = { attachIdCard };
