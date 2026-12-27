'use strict';
// Givana Live: streams, guest rooms, chat and moderation, point gifts. OFF until a Super Admin turns it on AND LiveKit credentials exist.
// Rules that are never relaxed here:
//  - the browser is never trusted: who may broadcast, watch, guest, moderate, gift or claim is decided on the server from the signed session;
//  - a viewer never receives publishing rights; only the host can approve a guest, and only for the sources the host allows;
//  - every point movement goes through the existing unified wallet (pointsflow.js); nothing here edits a balance;
//  - recording is not offered; nothing is recorded by Givana.
const crypto = require('crypto');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS live_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS live_orgs (member TEXT PRIMARY KEY REFERENCES members(member), name TEXT NOT NULL, official INTEGER NOT NULL DEFAULT 0 CHECK (official IN (0,1)), verified_by TEXT NOT NULL, verified_ms INTEGER NOT NULL, revoked_ms INTEGER);
CREATE TABLE IF NOT EXISTS live_profiles (member TEXT PRIMARY KEY REFERENCES members(member), display_name TEXT NOT NULL, updated_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS live_streams (
  id TEXT PRIMARY KEY, room TEXT NOT NULL UNIQUE, host TEXT NOT NULL REFERENCES members(member), host_kind TEXT NOT NULL CHECK (host_kind IN ('MEMBER','ORGANIZATION')),
  title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL CHECK (visibility IN ('PUBLIC','MEMBERS')),
  status TEXT NOT NULL CHECK (status IN ('DRAFT','SCHEDULED','LIVE','ENDED','CANCELLED')), subject_type TEXT NOT NULL DEFAULT 'NONE' CHECK (subject_type IN ('NONE','PROJECT','MEMBER','GIVANA')), subject_ref TEXT,
  scheduled_ms INTEGER, created_ms INTEGER NOT NULL, started_ms INTEGER, ended_ms INTEGER, end_reason TEXT, peak_viewers INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_live_streams_status ON live_streams(status, started_ms);
CREATE TABLE IF NOT EXISTS live_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL REFERENCES live_streams(id), vid TEXT NOT NULL UNIQUE, identity TEXT NOT NULL, member TEXT REFERENCES members(member),
  role TEXT NOT NULL CHECK (role IN ('HOST','GUEST','VIEWER')), joined_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_live_sessions_stream ON live_sessions(stream_id, last_seen_ms);
CREATE TABLE IF NOT EXISTS live_chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL REFERENCES live_streams(id), member TEXT NOT NULL REFERENCES members(member), name TEXT NOT NULL, text TEXT NOT NULL, ts_ms INTEGER NOT NULL, removed_ms INTEGER, removed_by TEXT
);
CREATE INDEX IF NOT EXISTS ix_live_chat_stream ON live_chat(stream_id, id);
CREATE TABLE IF NOT EXISTS live_moderators (stream_id TEXT NOT NULL REFERENCES live_streams(id), member TEXT NOT NULL REFERENCES members(member), added_by TEXT NOT NULL, ts_ms INTEGER NOT NULL, PRIMARY KEY (stream_id, member));
CREATE TABLE IF NOT EXISTS live_mutes (stream_id TEXT NOT NULL REFERENCES live_streams(id), member TEXT NOT NULL REFERENCES members(member), until_ms INTEGER NOT NULL, by_member TEXT NOT NULL, reason TEXT, PRIMARY KEY (stream_id, member));
CREATE TABLE IF NOT EXISTS live_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL REFERENCES live_streams(id), reporter TEXT NOT NULL REFERENCES members(member), target_type TEXT NOT NULL CHECK (target_type IN ('STREAM','MESSAGE')), target_ref TEXT,
  reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','REVIEWED','DISMISSED')), ts_ms INTEGER NOT NULL, reviewed_by TEXT, reviewed_ms INTEGER
);
CREATE TABLE IF NOT EXISTS live_guests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL REFERENCES live_streams(id), member TEXT NOT NULL REFERENCES members(member),
  state TEXT NOT NULL CHECK (state IN ('INVITED','REQUESTED','ACTIVE','DECLINED','REJECTED','REMOVED','LEFT')),
  can_audio INTEGER NOT NULL DEFAULT 1, can_video INTEGER NOT NULL DEFAULT 1, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, UNIQUE (stream_id, member)
);
CREATE TABLE IF NOT EXISTS live_guest_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL, member TEXT NOT NULL, event TEXT NOT NULL, by_member TEXT NOT NULL, detail TEXT, ts_ms INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS live_guest_events_no_update BEFORE UPDATE ON live_guest_events BEGIN SELECT RAISE(ABORT,'guest history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS live_guest_events_no_delete BEFORE DELETE ON live_guest_events BEGIN SELECT RAISE(ABORT,'guest history is append-only'); END;
CREATE TABLE IF NOT EXISTS live_gift_catalog (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, points INTEGER NOT NULL CHECK (points BETWEEN 1 AND 100000), icon TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 100, active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)), created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS live_gift_sessions (member TEXT PRIMARY KEY REFERENCES members(member), until_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS live_gifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL REFERENCES live_streams(id), sender TEXT NOT NULL REFERENCES members(member), recipient TEXT NOT NULL REFERENCES members(member),
  gift_id INTEGER NOT NULL REFERENCES live_gift_catalog(id), gift_name TEXT NOT NULL, icon TEXT NOT NULL, points INTEGER NOT NULL CHECK (points > 0), fee_points INTEGER NOT NULL CHECK (fee_points >= 0), received_points INTEGER NOT NULL CHECK (received_points > 0),
  wallet_ref TEXT NOT NULL UNIQUE, idem_key TEXT NOT NULL, ts_ms INTEGER NOT NULL, UNIQUE (sender, idem_key)
);
CREATE INDEX IF NOT EXISTS ix_live_gifts_stream ON live_gifts(stream_id, id);
CREATE TABLE IF NOT EXISTS live_provider_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, room TEXT, ts_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS live_likes (stream TEXT NOT NULL REFERENCES live_streams(id), member TEXT NOT NULL REFERENCES members(member), taps INTEGER NOT NULL CHECK (taps > 0), PRIMARY KEY (stream, member));
CREATE TABLE IF NOT EXISTS live_follows (follower TEXT NOT NULL REFERENCES members(member), host TEXT NOT NULL REFERENCES members(member), created_ms INTEGER NOT NULL, PRIMARY KEY (follower, host));
CREATE TABLE IF NOT EXISTS live_holds (stream TEXT PRIMARY KEY REFERENCES live_streams(id), held_ms INTEGER NOT NULL, released_ms INTEGER, decision TEXT);
CREATE TABLE IF NOT EXISTS live_sanctions (member TEXT NOT NULL REFERENCES members(member), stream TEXT NOT NULL REFERENCES live_streams(id), action TEXT NOT NULL, until_ms INTEGER, decided_by TEXT NOT NULL, created_ms INTEGER NOT NULL, PRIMARY KEY (member, stream));
CREATE TABLE IF NOT EXISTS live_recording (stream TEXT PRIMARY KEY REFERENCES live_streams(id));
`;
const DEFAULTS = { enabled: false, maxGuests: 8, giftWaiverBelow: 20, giftSessionMin: 30, reportHoldAt: 5 };
const SEED_GIFTS = [['Rose', 1, '🌹', 10], ['Heart', 5, '💖', 20], ['Star', 10, '⭐', 30], ['Fire', 50, '🔥', 40], ['Lion', 100, '🦁', 50], ['Crown', 1000, '👑', 60], ['Diamond', 10000, '💎', 70], ['Mountain', 100000, '🏔️', 80]];
const HEX = n => crypto.randomBytes(n).toString('hex');
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

async function attachLive(engine, { livekit, pointsFlow, accounts }) {
  const { db, get, all, run, tx, err, clock, audit, authorize } = engine; const api = {};
  await db.exec(SCHEMA);
  const need = (c, code, msg) => { if (!c) throw err(code, msg); };
  for (const [k, v] of Object.entries(DEFAULTS)) await run('INSERT OR IGNORE INTO live_config(key,value) VALUES (?,?)', k, JSON.stringify(v));
  for (const [name, points, icon, sort] of SEED_GIFTS) await run('INSERT OR IGNORE INTO live_gift_catalog(name,points,icon,sort,active,created_ms) VALUES (?,?,?,?,1,?)', name, points, icon, sort, clock());
  const cfg = async k => JSON.parse((await get('SELECT value FROM live_config WHERE key=?', k)).value);
  const isOn = async () => (await cfg('enabled')) === true && livekit.configured();
  const needOn = async () => { need(await cfg('enabled') === true, 'FEATURE_DISABLED', 'Givana Live is not open yet'); need(livekit.configured(), 'LIVE_NOT_CONFIGURED', 'live video is not configured'); };
  const member = actor => { need(actor && actor.role === 'MEMBER', 'FORBIDDEN', 'sign in as a member'); return actor.id; };
  const active = async m => { const r = await get('SELECT status FROM members WHERE member=?', m); need(r && r.status === 'ACTIVE', 'FORBIDDEN', 'your membership is not active'); };
  const nameOf = async m => { const o = await get('SELECT name FROM live_orgs WHERE member=? AND revoked_ms IS NULL', m); if (o) return o.name; const p = await get('SELECT display_name FROM live_profiles WHERE member=?', m); if (p) return p.display_name; const n = await get('SELECT member_no FROM member_numbers WHERE member=?', m); return 'Member ' + (n ? n.member_no : '').slice(-4); };
  const byNo = async no => { const r = await get('SELECT member FROM member_numbers WHERE member_no=?', String(no).replace(/\D/g, '')); need(r, 'NOT_FOUND', 'no member has that Member ID'); return r.member; };
  const stream = async id => { const s = await get('SELECT * FROM live_streams WHERE id=?', String(id)); need(s, 'NOT_FOUND', 'no such stream'); return s; };
  const isMod = async (s, m) => s.host === m || !!(await get('SELECT 1 x FROM live_moderators WHERE stream_id=? AND member=?', s.id, m));
  const needHost = (s, m) => need(s.host === m, 'FORBIDDEN', 'only the broadcaster can do this');
  const needLive = s => need(s.status === 'LIVE', 'NOT_LIVE', 'this stream is not live');
  const SYS = { role: 'SYSTEM', id: 'server' };

  // ---------------- settings, organisations, gift catalogue (Super Admin) ----------------
  async function configure(d, actor) {
    authorize(actor, 'SUPER_ADMIN'); const old = {}; for (const k of Object.keys(DEFAULTS)) old[k] = await cfg(k);
    const ch = {};
    if (d.enabled !== undefined) { need(typeof d.enabled === 'boolean', 'BAD_CONFIG', 'enabled must be true or false'); ch.enabled = d.enabled; }
    if (d.maxGuests !== undefined) { need(Number.isInteger(d.maxGuests) && d.maxGuests >= 0 && d.maxGuests <= 20, 'BAD_CONFIG', 'maxGuests must be 0 to 20'); ch.maxGuests = d.maxGuests; }
    if (d.giftWaiverBelow !== undefined) { need(Number.isInteger(d.giftWaiverBelow) && d.giftWaiverBelow >= 1 && d.giftWaiverBelow <= 1000, 'BAD_CONFIG', 'giftWaiverBelow must be 1 to 1000'); ch.giftWaiverBelow = d.giftWaiverBelow; }
    if (d.giftSessionMin !== undefined) { need(Number.isInteger(d.giftSessionMin) && d.giftSessionMin >= 5 && d.giftSessionMin <= 240, 'BAD_CONFIG', 'giftSessionMin must be 5 to 240'); ch.giftSessionMin = d.giftSessionMin; }
    return await tx(async () => { for (const [k, v] of Object.entries(ch)) await run('UPDATE live_config SET value=? WHERE key=?', JSON.stringify(v), k); await audit(actor, 'LIVE_CONFIG_CHANGED', null, { old, now: ch }); return await settings(actor); });
  }
  async function settings(actor) { authorize(actor, 'ADMIN'); const o = {}; for (const k of Object.keys(DEFAULTS)) o[k] = await cfg(k); return { ...o, livekitConfigured: livekit.configured(), recording: 'off' }; }
  async function setOrganization({ member: m, name, official = false, revoke = false }, actor) {
    authorize(actor, 'SUPER_ADMIN'); need(typeof m === 'string' && (await get('SELECT 1 x FROM members WHERE member=?', m)), 'NOT_FOUND', 'no such member');
    return await tx(async () => {
      if (revoke) { await run('UPDATE live_orgs SET revoked_ms=? WHERE member=? AND revoked_ms IS NULL', clock(), m); await audit(actor, 'LIVE_ORG_REVOKED', m, {}); return { member: m, revoked: true }; }
      const nm = clean(name, 60); need(nm.length >= 2, 'BAD_REQUEST', 'organisation name required');
      await run('DELETE FROM live_orgs WHERE member=?', m); await run('INSERT INTO live_orgs(member,name,official,verified_by,verified_ms) VALUES (?,?,?,?,?)', m, nm, official ? 1 : 0, actor.id, clock());
      await audit(actor, 'LIVE_ORG_VERIFIED', m, { name: nm, official: !!official }); return { member: m, name: nm, official: !!official };
    });
  }
  const listOrganizations = async actor => { authorize(actor, 'ADMIN'); return (await all('SELECT member,name,official,verified_ms,revoked_ms FROM live_orgs ORDER BY verified_ms DESC')).map(r => ({ member: r.member, name: r.name, official: !!r.official, verifiedMs: r.verified_ms, revokedMs: r.revoked_ms })); };
  const giftCatalog = async (all_ = false) => (await all(`SELECT id,name,points,icon,sort,active FROM live_gift_catalog ${all_ ? '' : 'WHERE active=1'} ORDER BY points, sort, id`)).map(r => ({ id: r.id, name: r.name, points: r.points, icon: r.icon, active: !!r.active }));
  async function saveGift(d, actor) {
    authorize(actor, 'SUPER_ADMIN'); const nm = clean(d.name, 30), icon = clean(d.icon, 16);
    need(nm.length >= 2 && icon.length >= 1, 'BAD_REQUEST', 'a name and a picture (emoji) are required'); need(Number.isInteger(d.points) && d.points >= 1 && d.points <= 100000, 'BAD_AMOUNT', 'a gift costs 1 to 100,000 points');
    return await tx(async () => {
      if (d.id !== undefined) { need(await get('SELECT 1 x FROM live_gift_catalog WHERE id=?', d.id), 'NOT_FOUND', 'no such gift'); await run('UPDATE live_gift_catalog SET name=?,points=?,icon=?,active=? WHERE id=?', nm, d.points, icon, d.active === false ? 0 : 1, d.id); await audit(actor, 'LIVE_GIFT_UPDATED', String(d.id), { nm, points: d.points }); return { id: d.id }; }
      need(!(await get('SELECT 1 x FROM live_gift_catalog WHERE name=?', nm)), 'DUPLICATE', 'a gift with that name exists');
      const r = await run('INSERT INTO live_gift_catalog(name,points,icon,sort,active,created_ms) VALUES (?,?,?,?,1,?)', nm, d.points, icon, 100, clock()); await audit(actor, 'LIVE_GIFT_ADDED', nm, { points: d.points }); return { id: Number(r.lastInsertRowid) };
    });
  }
  async function me(actor) { const m = member(actor); const o = await get('SELECT name,official FROM live_orgs WHERE member=? AND revoked_ms IS NULL', m); return { organization: o ? { name: o.name, official: !!o.official } : null, projects: await myProjects(actor), displayName: await nameOf(m) }; }
  async function myProjects(actor) { const m = member(actor); return (await all("SELECT id,name FROM giving_recipients WHERE owner_member=? AND status='APPROVED' ORDER BY id", m)).map(r => ({ id: r.id, name: r.name })); }
  async function setProfile({ displayName }, actor) { const m = member(actor); await active(m); const n = clean(displayName, 30); need(n.length >= 2, 'BAD_REQUEST', 'a display name of 2 to 30 characters is required'); await run('DELETE FROM live_profiles WHERE member=?', m); await run('INSERT INTO live_profiles(member,display_name,updated_ms) VALUES (?,?,?)', m, n, clock()); return { displayName: n }; }

  // ---------------- likes (tap-tap) and follows: only active members count ----------------
  const count = async (sql, ...a) => Number((await get(sql, ...a)).n);
  async function social(id, actor) {
    const m = member(actor), s = await stream(id);
    return { likes: await count("SELECT COALESCE(SUM(l.taps),0) n FROM live_likes l JOIN members x ON x.member=l.member WHERE l.stream=? AND x.status='ACTIVE'", s.id),
      followers: await count("SELECT COUNT(*) n FROM live_follows f JOIN members x ON x.member=f.follower WHERE f.host=? AND x.status='ACTIVE'", s.host),
      following: !!(await get('SELECT 1 x FROM live_follows WHERE follower=? AND host=?', m, s.host)), own: s.host === m, ad: api.adFor ? await api.adFor(s.id) : null, held: await isHeld(s.id), recording: !!(await get('SELECT 1 x FROM live_recording WHERE stream=?', s.id)) };
  }
  async function like(id, { taps }, actor) {
    const m = member(actor); await needOn(); await active(m); const s = await stream(id); need(s.status === 'LIVE', 'BAD_STATE', 'the stream is not live'); await info(s.id, actor);
    const n = Math.max(1, Math.min(20, Math.floor(Number(taps) || 1)));
    await run('INSERT INTO live_likes(stream,member,taps) VALUES (?,?,?) ON CONFLICT(stream,member) DO UPDATE SET taps = CASE WHEN live_likes.taps + excluded.taps > 1000 THEN 1000 ELSE live_likes.taps + excluded.taps END', s.id, m, n);
    return social(id, actor);
  }
  async function follow(id, { on }, actor) {
    const m = member(actor); await active(m); const s = await stream(id); need(s.host !== m, 'BAD_REQUEST', 'you cannot follow yourself');
    if (on === false) await run('DELETE FROM live_follows WHERE follower=? AND host=?', m, s.host);
    else await run('INSERT INTO live_follows(follower,host,created_ms) VALUES (?,?,?) ON CONFLICT(follower,host) DO NOTHING', m, s.host, clock());
    return social(id, actor);
  }

  // ---------------- safety: enough different active members reporting puts a live stream on hold until an Admin decides ----------------
  const isHeld = async id => !!(await get('SELECT 1 x FROM live_holds WHERE stream=? AND released_ms IS NULL', id));
  const notBanned = async m => need(!(await get('SELECT 1 x FROM live_sanctions WHERE member=? AND (until_ms > ? OR (until_ms IS NULL AND action=?))', m, clock(), 'PERMANENT')), 'FORBIDDEN', 'going live is suspended for your account');
  async function holdIfReported(s) {
    if (s.status !== 'LIVE') return;
    const n = Number((await get("SELECT COUNT(DISTINCT r.reporter) n FROM live_reports r JOIN members x ON x.member=r.reporter WHERE r.stream_id=? AND x.status='ACTIVE' AND r.reporter<>?", s.id, s.host)).n);
    if (n < Number(await cfg('reportHoldAt'))) return;
    const r = await run('INSERT INTO live_holds(stream,held_ms) VALUES (?,?) ON CONFLICT(stream) DO NOTHING', s.id, clock());   // one automatic hold per stream: a restored stream is not cut again by the same crowd
    if (r.changes === 1) await livekit.deleteRoom(s.room);
  }
  async function holds(actor) {
    authorize(actor, 'ADMIN');
    const rows = await all('SELECT s.id,s.title,h.held_ms FROM live_holds h JOIN live_streams s ON s.id=h.stream WHERE h.released_ms IS NULL ORDER BY h.held_ms');
    for (const r of rows) r.reasons = (await all('SELECT reason FROM live_reports WHERE stream_id=? ORDER BY id DESC LIMIT 10', r.id)).map(x => x.reason);
    return { holds: rows.map(r => ({ streamId: r.id, title: r.title, heldMs: r.held_ms, reasons: r.reasons })) };
  }
  async function decide(id, { uphold, action }, actor) {
    authorize(actor, 'ADMIN'); const s = await stream(id); need(await isHeld(s.id), 'BAD_STATE', 'this stream is not on hold');
    need(actor.id !== s.host, 'FORBIDDEN', 'you cannot decide about your own stream');
    if (uphold === true) {
      const days = { WARN: 0, DAYS7: 7, DAYS30: 30, PERMANENT: null }; need(Object.prototype.hasOwnProperty.call(days, action), 'BAD_REQUEST', 'action must be WARN, DAYS7, DAYS30 or PERMANENT');
      await run('INSERT INTO live_sanctions(member,stream,action,until_ms,decided_by,created_ms) VALUES (?,?,?,?,?,?)', s.host, s.id, action, days[action] === null ? null : clock() + days[action] * 86400e3, actor.id, clock());
      if (s.status === 'LIVE') await finish(s, 'ADMIN', actor);
    } else if (s.status === 'LIVE') { await livekit.createRoom(s.room, 500); await run("UPDATE live_reports SET status='DISMISSED', reviewed_by=?, reviewed_ms=? WHERE stream_id=? AND status='OPEN'", actor.id, clock(), s.id); }
    await run('UPDATE live_holds SET released_ms=?, decision=? WHERE stream=?', clock(), uphold === true ? 'UPHELD' : 'RESTORED', s.id);
    await audit(actor, 'LIVE_HOLD_DECIDED', s.id, { uphold: uphold === true, action: uphold === true ? action : null });
    return { streamId: s.id, decision: uphold === true ? 'UPHELD' : 'RESTORED' };
  }
  // the host alone decides whether viewers are offered a record button (their own device; the server stores nothing)
  async function setRecording(id, { on }, actor) {
    const m = member(actor), s = await stream(id); needHost(s, m);
    if (on === true) await run('INSERT INTO live_recording(stream) VALUES (?) ON CONFLICT(stream) DO NOTHING', s.id); else await run('DELETE FROM live_recording WHERE stream=?', s.id);
    return social(id, actor);
  }

  // ---------------- streams ----------------
  const pub = async (s, m) => {
    const o = await get('SELECT official FROM live_orgs WHERE member=? AND revoked_ms IS NULL', s.host);
    return { id: s.id, title: s.title, description: s.description, visibility: s.visibility, status: s.status, host: { name: await nameOf(s.host), photo: api.photoOf ? await api.photoOf(s.host) : '', kind: s.host_kind, official: !!(o && o.official), isMe: m === s.host }, subject: { type: s.subject_type, ref: s.subject_ref }, scheduledMs: s.scheduled_ms, startedMs: s.started_ms, endedMs: s.ended_ms, viewers: await audience(s.id) };
  };
  const audience = async id => (await get('SELECT COUNT(*) c FROM live_sessions WHERE stream_id=? AND last_seen_ms>=?', id, clock() - 30000)).c;
  async function create(d, actor) {
    const m = member(actor); await needOn(); await active(m);
    const title = clean(d.title, 80); need(title.length >= 3, 'BAD_REQUEST', 'a title of 3 to 80 characters is required'); const vis = d.visibility === 'MEMBERS' ? 'MEMBERS' : d.visibility === 'PUBLIC' || d.visibility === undefined ? 'PUBLIC' : null; need(vis, 'BAD_REQUEST', 'visibility must be PUBLIC or MEMBERS');
    const org = await get('SELECT * FROM live_orgs WHERE member=? AND revoked_ms IS NULL', m); const asOrg = d.asOrganization === true; need(!asOrg || org, 'FORBIDDEN', 'this account is not a verified organisation');
    const st = d.subjectType === undefined ? 'NONE' : String(d.subjectType).toUpperCase(); need(['NONE', 'PROJECT', 'MEMBER', 'GIVANA'].includes(st), 'BAD_REQUEST', 'subjectType must be NONE, PROJECT, MEMBER or GIVANA');
    let ref = null;
    if (st === 'PROJECT') { ref = clean(d.subjectRef, 80); const r = await get('SELECT id,status,owner_member FROM giving_recipients WHERE id=?', ref); need(r, 'NOT_FOUND', 'no such project'); need(r.status === 'APPROVED', 'NOT_ELIGIBLE', 'only approved projects can go live'); need(r.owner_member === m || (org && asOrg), 'FORBIDDEN', 'only the owner of this project can go live for it'); }
    if (st === 'MEMBER') ref = m;
    if (st === 'GIVANA') { need(org && org.official && asOrg, 'FORBIDDEN', 'only the official Givana account can go live as Givana'); ref = 'GIVANA'; }
    await notBanned(m);
    const sched = d.scheduledMs === undefined || d.scheduledMs === null ? null : Number(d.scheduledMs); need(sched === null || (Number.isSafeInteger(sched) && sched > clock() && sched < clock() + 90 * 86400e3), 'BAD_REQUEST', 'a schedule must be in the future');
    const id = 'LS-' + HEX(5).toUpperCase(), room = 'gv-' + HEX(16);
    await run('INSERT INTO live_streams(id,room,host,host_kind,title,description,visibility,status,subject_type,subject_ref,scheduled_ms,created_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', id, room, m, asOrg ? 'ORGANIZATION' : 'MEMBER', title, clean(d.description, 500), vis, sched ? 'SCHEDULED' : 'DRAFT', st, ref, sched, clock());
    await audit(actor, 'LIVE_STREAM_CREATED', id, { visibility: vis, subject: st }); return await pub(await stream(id), m);
  }
  async function start(id, actor) {
    const m = member(actor); await needOn(); const s = await stream(id); needHost(s, m); await active(m); await notBanned(m); need(['DRAFT', 'SCHEDULED'].includes(s.status), 'BAD_STATE', 'only a draft or scheduled stream can start');
    await livekit.createRoom(s.room, 500);
    const r = await run("UPDATE live_streams SET status='LIVE', started_ms=? WHERE id=? AND status IN ('DRAFT','SCHEDULED')", clock(), s.id); need(r.changes === 1, 'BAD_STATE', 'the stream already started');
    for (const h of hooks.onStart) await h(await stream(s.id));
    await audit(actor, 'LIVE_STREAM_STARTED', s.id, {}); return await pub(await stream(s.id), m);
  }
  const hooks = { onStart: [], onEnd: [] };   // games and gift boxes register here so ending a stream settles them
  async function finish(s, reason, actor) {
    const r = await run("UPDATE live_streams SET status='ENDED', ended_ms=?, end_reason=? WHERE id=? AND status='LIVE'", clock(), reason, s.id); if (r.changes !== 1) return false;
    for (const h of hooks.onEnd) await h(s.id);
    try { await livekit.deleteRoom(s.room); } catch (e) { /* the room may already be gone; the stream is ended either way */ }
    await audit(actor, 'LIVE_STREAM_ENDED', s.id, { reason }); return true;
  }
  async function end(id, actor) {
    const s = await stream(id); if (actor.role === 'MEMBER') needHost(s, actor.id); else authorize(actor, 'ADMIN');
    if (s.status === 'LIVE') { await finish(s, actor.role === 'MEMBER' ? 'HOST' : 'ADMIN', actor); return await pub(await stream(id), actor.id); }
    need(['DRAFT', 'SCHEDULED'].includes(s.status), 'BAD_STATE', 'this stream is already finished');
    await run("UPDATE live_streams SET status='CANCELLED', ended_ms=? WHERE id=?", clock(), s.id); await audit(actor, 'LIVE_STREAM_CANCELLED', s.id, {}); return await pub(await stream(id), actor.id);
  }
  async function list({ subjectType, subjectRef, mine, status } = {}, actor) {
    const m = actor && actor.role === 'MEMBER' ? actor.id : null; const rows = [];
    if (mine) { need(m, 'FORBIDDEN', 'sign in'); rows.push(...await all("SELECT * FROM live_streams WHERE host=? AND status IN ('DRAFT','SCHEDULED','LIVE') ORDER BY created_ms DESC LIMIT 20", m)); }
    else { const st = ['SCHEDULED', 'ENDED'].includes(status) ? status : 'LIVE'; rows.push(...await all(`SELECT * FROM live_streams WHERE status=? ${subjectType ? 'AND subject_type=?' : ''} ${subjectRef ? 'AND subject_ref=?' : ''} ORDER BY COALESCE(started_ms, scheduled_ms) DESC LIMIT 50`, st, ...(subjectType ? [String(subjectType).toUpperCase()] : []), ...(subjectRef ? [String(subjectRef)] : []))); }
    const out = []; for (const s of rows) out.push(await pub(s, m)); return { enabled: await isOn(), streams: out };
  }
  const canWatch = async (s, actor) => { if (s.visibility === 'PUBLIC') return true; if (!actor || actor.role !== 'MEMBER') return false; const r = await get('SELECT status FROM members WHERE member=?', actor.id); return !!r && r.status === 'ACTIVE'; };
  async function info(id, actor) { const s = await stream(id); const m = actor && actor.role === 'MEMBER' ? actor.id : null; const v = await pub(s, m); v.canWatch = await canWatch(s, actor); if (m) { const g = await get('SELECT state,can_audio,can_video FROM live_guests WHERE stream_id=? AND member=?', s.id, m); v.myGuest = g ? { state: g.state, audio: !!g.can_audio, video: !!g.can_video } : null; v.isModerator = await isMod(s, m); } return v; }

  // Token for the watcher's role. Public streams need no sign-in; members-only streams need an ACTIVE member. Host and approved guests get theirs here too, so rights are always re-read from the database.
  async function join(id, actor) {
    await needOn(); const s = await stream(id); needLive(s); need(!(await isHeld(s.id)), 'BAD_STATE', 'this stream is paused while reports are reviewed'); need(await canWatch(s, actor), 'MEMBERS_ONLY', 'sign in as an active member to watch this stream');
    const m = actor && actor.role === 'MEMBER' ? actor.id : null; let role = 'VIEWER', perms = {};
    if (m && s.host === m) role = 'HOST';
    else if (m) { const g = await get('SELECT state,can_audio,can_video FROM live_guests WHERE stream_id=? AND member=?', s.id, m); if (g && g.state === 'ACTIVE') { role = 'GUEST'; perms = { audio: !!g.can_audio, video: !!g.can_video }; } }
    const vid = 'V' + HEX(10), identity = m ? m : 'v-' + HEX(8), name = m ? await nameOf(m) : 'Guest viewer';
    const t = await livekit.token({ identity: role === 'VIEWER' && m ? 'u-' + m + '-' + HEX(2) : identity, name, room: s.room, role, perms });
    await run('INSERT INTO live_sessions(stream_id,vid,identity,member,role,joined_ms,last_seen_ms) VALUES (?,?,?,?,?,?,?)', s.id, vid, t.identity, m, role, clock(), clock());
    const n = await audience(s.id); if (n > s.peak_viewers) await run('UPDATE live_streams SET peak_viewers=? WHERE id=?', n, s.id);
    return { role, vid, url: t.url, token: t.token, expiresInS: t.expiresInS, identity: t.identity, hostIdentity: s.host, permissions: role === 'GUEST' ? perms : undefined };
  }

  // ---------------- guest room ----------------
  const gEvent = async (s, m, event, by, detail) => run('INSERT INTO live_guest_events(stream_id,member,event,by_member,detail,ts_ms) VALUES (?,?,?,?,?,?)', s.id, m, event, by, detail ? JSON.stringify(detail) : null, clock());
  const activeGuests = async s => (await get("SELECT COUNT(*) c FROM live_guests WHERE stream_id=? AND state='ACTIVE'", s.id)).c;
  const setG = async (s, m, state, by, ev, detail) => { await run('UPDATE live_guests SET state=?, updated_ms=? WHERE stream_id=? AND member=?', state, clock(), s.id, m); await gEvent(s, m, ev, by, detail); await audit({ role: 'MEMBER', id: by }, 'LIVE_GUEST_' + ev, s.id, { member: m }); };
  async function inviteGuest(id, { member: target, memberNo, audio = true, video = true }, actor) {
    const m = member(actor); if (memberNo !== undefined) target = await byNo(memberNo); await needOn(); const s = await stream(id); needHost(s, m); need(['LIVE', 'SCHEDULED', 'DRAFT'].includes(s.status), 'BAD_STATE', 'this stream is finished'); need(target !== m, 'BAD_REQUEST', 'you are the broadcaster');
    await active(target); const g = await get('SELECT * FROM live_guests WHERE stream_id=? AND member=?', s.id, target); need(!g || ['DECLINED', 'REJECTED', 'REMOVED', 'LEFT', 'INVITED', 'REQUESTED'].includes(g.state), 'BAD_STATE', 'this member is already a guest');
    return await tx(async () => {
      if (!g) await run("INSERT INTO live_guests(stream_id,member,state,can_audio,can_video,created_ms,updated_ms) VALUES (?,?,'INVITED',?,?,?,?)", s.id, target, audio ? 1 : 0, video ? 1 : 0, clock(), clock());
      else if (g.state === 'REQUESTED') { need(await activeGuests(s) < await cfg('maxGuests'), 'GUEST_LIMIT', 'the guest room is full'); await run('UPDATE live_guests SET can_audio=?,can_video=? WHERE stream_id=? AND member=?', audio ? 1 : 0, video ? 1 : 0, s.id, target); return await decideRequest(id, target, true, actor); }
      else await run("UPDATE live_guests SET state='INVITED', can_audio=?, can_video=?, updated_ms=? WHERE stream_id=? AND member=?", audio ? 1 : 0, video ? 1 : 0, clock(), s.id, target);
      await gEvent(s, target, 'INVITED', m, { audio, video }); await audit(actor, 'LIVE_GUEST_INVITED', s.id, { member: target }); return { member: target, state: 'INVITED' };
    });
  }
  async function requestGuest(id, actor) {
    const m = member(actor); await needOn(); const s = await stream(id); needLive(s); await active(m); need(s.host !== m, 'BAD_REQUEST', 'you are the broadcaster'); need(await canWatch(s, actor), 'MEMBERS_ONLY', 'not allowed');
    const g = await get('SELECT * FROM live_guests WHERE stream_id=? AND member=?', s.id, m); need(!g || ['DECLINED', 'LEFT'].includes(g.state), 'BAD_STATE', g && g.state === 'REMOVED' ? 'the broadcaster removed you from this stream' : g && g.state === 'REJECTED' ? 'your request was declined' : 'you already have a request or invitation');
    return await tx(async () => { if (g) await run("UPDATE live_guests SET state='REQUESTED', updated_ms=? WHERE stream_id=? AND member=?", clock(), s.id, m); else await run("INSERT INTO live_guests(stream_id,member,state,can_audio,can_video,created_ms,updated_ms) VALUES (?,?,'REQUESTED',1,1,?,?)", s.id, m, clock(), clock()); await gEvent(s, m, 'REQUESTED', m); return { state: 'REQUESTED' }; });
  }
  async function decideRequest(id, target, approve, actor) {
    const m = member(actor); const s = await stream(id); needHost(s, m); needLive(s); const g = await get('SELECT * FROM live_guests WHERE stream_id=? AND member=?', s.id, target); need(g && g.state === 'REQUESTED', 'BAD_STATE', 'there is no pending request from this member');
    if (approve) { await active(target); need(await activeGuests(s) < await cfg('maxGuests'), 'GUEST_LIMIT', 'the guest room is full'); }
    await setG(s, target, approve ? 'ACTIVE' : 'REJECTED', m, approve ? 'APPROVED' : 'REJECTED'); return { member: target, state: approve ? 'ACTIVE' : 'REJECTED' };
  }
  async function answerInvite(id, accept, actor) {
    const m = member(actor); const s = await stream(id); const g = await get('SELECT * FROM live_guests WHERE stream_id=? AND member=?', s.id, m); need(g && g.state === 'INVITED', 'BAD_STATE', 'you have no invitation to this stream');
    if (accept) { needLive(s); await active(m); need(await activeGuests(s) < await cfg('maxGuests'), 'GUEST_LIMIT', 'the guest room is full'); }
    await setG(s, m, accept ? 'ACTIVE' : 'DECLINED', m, accept ? 'ACCEPTED' : 'DECLINED'); return { state: accept ? 'ACTIVE' : 'DECLINED' };
  }
  async function removeGuest(id, target, actor) {
    const m = member(actor); const s = await stream(id); needHost(s, m); const g = await get('SELECT * FROM live_guests WHERE stream_id=? AND member=?', s.id, target); need(g && ['ACTIVE', 'INVITED', 'REQUESTED'].includes(g.state), 'BAD_STATE', 'this member is not a guest');
    await setG(s, target, 'REMOVED', m, 'REMOVED');
    if (g.state === 'ACTIVE' && s.status === 'LIVE') { try { for (const r of await all('SELECT DISTINCT identity FROM live_sessions WHERE stream_id=? AND member=?', s.id, target)) await livekit.removeParticipant(s.room, r.identity); } catch (e) { /* already gone */ } }
    return { member: target, state: 'REMOVED' };
  }
  async function setGuestRights(id, target, { audio, video }, actor) {
    const m = member(actor); const s = await stream(id); needHost(s, m); const g = await get('SELECT * FROM live_guests WHERE stream_id=? AND member=?', s.id, target); need(g && g.state === 'ACTIVE', 'BAD_STATE', 'this member is not an active guest');
    const a = audio === undefined ? g.can_audio : audio ? 1 : 0, v = video === undefined ? g.can_video : video ? 1 : 0;
    await run('UPDATE live_guests SET can_audio=?, can_video=?, updated_ms=? WHERE stream_id=? AND member=?', a, v, clock(), s.id, target); await gEvent(s, target, 'RIGHTS_CHANGED', m, { audio: !!a, video: !!v }); await audit(actor, 'LIVE_GUEST_RIGHTS', s.id, { member: target, audio: !!a, video: !!v });
    if (s.status === 'LIVE') { try { for (const r of await all("SELECT DISTINCT identity FROM live_sessions WHERE stream_id=? AND member=? AND role='GUEST'", s.id, target)) await livekit.setPublishing(s.room, r.identity, { audio: !!a, video: !!v }); } catch (e) { /* guest not connected right now: the new rights apply at their next join */ } }
    return { member: target, audio: !!a, video: !!v };
  }
  async function leaveGuest(id, actor) { const m = member(actor); const s = await stream(id); const g = await get('SELECT * FROM live_guests WHERE stream_id=? AND member=?', s.id, m); need(g && ['ACTIVE', 'INVITED', 'REQUESTED'].includes(g.state), 'BAD_STATE', 'you are not a guest'); await setG(s, m, 'LEFT', m, 'LEFT'); return { state: 'LEFT' }; }
  const guestList = async (s, m) => { const out = []; for (const g of await all(`SELECT member,state,can_audio,can_video FROM live_guests WHERE stream_id=? AND state IN (${m === s.host ? "'ACTIVE','REQUESTED','INVITED'" : "'ACTIVE'"}) ORDER BY updated_ms`, s.id)) out.push({ member: g.member, name: await nameOf(g.member), state: g.state, audio: !!g.can_audio, video: !!g.can_video }); return out; };
  const guestHistory = async (id, actor) => { const m = member(actor); const s = await stream(id); needHost(s, m); return (await all('SELECT member,event,by_member,detail,ts_ms FROM live_guest_events WHERE stream_id=? ORDER BY id DESC LIMIT 200', s.id)).map(r => ({ member: r.member, event: r.event, by: r.by_member, detail: r.detail ? JSON.parse(r.detail) : null, tsMs: r.ts_ms })); };

  // ---------------- chat, moderation, reports ----------------
  async function postChat(id, text, actor) {
    const m = member(actor); await needOn(); const s = await stream(id); needLive(s); await active(m);
    const t = clean(text, 300); need(t.length >= 1, 'BAD_REQUEST', 'write a message'); need(await get('SELECT 1 x FROM live_sessions WHERE stream_id=? AND member=?', s.id, m), 'NOT_WATCHING', 'join the stream first');
    const mu = await get('SELECT until_ms FROM live_mutes WHERE stream_id=? AND member=?', s.id, m); need(!mu || mu.until_ms < clock(), 'MUTED', 'the broadcaster paused your chat');
    const last = await get('SELECT ts_ms FROM live_chat WHERE stream_id=? AND member=? ORDER BY id DESC LIMIT 1', s.id, m); need(!last || clock() - last.ts_ms >= 1000, 'RATE_LIMITED', 'slow down');
    const r = await run('INSERT INTO live_chat(stream_id,member,name,text,ts_ms) VALUES (?,?,?,?,?)', s.id, m, await nameOf(m), t, clock()); return { id: Number(r.lastInsertRowid) };
  }
  async function removeChat(id, msgId, actor) { const m = member(actor); const s = await stream(id); need(await isMod(s, m), 'FORBIDDEN', 'only the broadcaster or a moderator can remove messages'); const r = await run('UPDATE live_chat SET removed_ms=?, removed_by=? WHERE id=? AND stream_id=? AND removed_ms IS NULL', clock(), m, Number(msgId), s.id); need(r.changes === 1, 'NOT_FOUND', 'no such message'); await audit(actor, 'LIVE_CHAT_REMOVED', s.id, { msg: Number(msgId) }); return { removed: true }; }
  async function muteMember(id, { member: target, memberNo, minutes = 10, reason }, actor) {
    const m = member(actor); if (memberNo !== undefined) target = await byNo(memberNo); const s = await stream(id); need(await isMod(s, m), 'FORBIDDEN', 'only the broadcaster or a moderator can do this'); need(target !== s.host && target !== m, 'BAD_REQUEST', 'this member cannot be muted'); need(Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440, 'BAD_REQUEST', 'minutes must be 1 to 1440');
    need(!(await isMod(s, target)), 'FORBIDDEN', 'moderators cannot be muted by another moderator'); await run('DELETE FROM live_mutes WHERE stream_id=? AND member=?', s.id, target); await run('INSERT INTO live_mutes(stream_id,member,until_ms,by_member,reason) VALUES (?,?,?,?,?)', s.id, target, clock() + minutes * 60000, m, clean(reason, 120));
    await audit(actor, 'LIVE_CHAT_MUTED', s.id, { member: target, minutes }); return { member: target, minutes };
  }
  async function addModerator(id, target, actor, byMemberNo) { const m = member(actor); if (byMemberNo !== undefined) target = await byNo(byMemberNo); const s = await stream(id); needHost(s, m); await active(target); need(target !== m, 'BAD_REQUEST', 'you are the broadcaster'); await run('INSERT OR IGNORE INTO live_moderators(stream_id,member,added_by,ts_ms) VALUES (?,?,?,?)', s.id, target, m, clock()); await audit(actor, 'LIVE_MODERATOR_ADDED', s.id, { member: target }); return { member: target }; }
  async function report(id, { type, ref, reason }, actor) {
    const m = member(actor); const s = await stream(id); const tt = type === 'MESSAGE' ? 'MESSAGE' : 'STREAM'; const why = clean(reason, 300); need(why.length >= 3, 'BAD_REQUEST', 'tell us what is wrong');
    if (tt === 'MESSAGE') need(await get('SELECT 1 x FROM live_chat WHERE id=? AND stream_id=?', Number(ref), s.id), 'NOT_FOUND', 'no such message');
    need((await get('SELECT COUNT(*) c FROM live_reports WHERE reporter=? AND ts_ms>=?', m, clock() - 3600e3)).c < 10, 'RATE_LIMITED', 'too many reports; try later');
    const r = await run('INSERT INTO live_reports(stream_id,reporter,target_type,target_ref,reason,ts_ms) VALUES (?,?,?,?,?,?)', s.id, m, tt, tt === 'MESSAGE' ? String(Number(ref)) : null, why, clock()); await holdIfReported(s); return { id: Number(r.lastInsertRowid) };
  }
  async function reports(status, actor) { authorize(actor, 'ADMIN'); return (await all('SELECT * FROM live_reports WHERE status=? ORDER BY id DESC LIMIT 200', status === 'REVIEWED' || status === 'DISMISSED' ? status : 'OPEN')).map(r => ({ id: r.id, streamId: r.stream_id, type: r.target_type, ref: r.target_ref, reason: r.reason, status: r.status, tsMs: r.ts_ms })); }
  async function reviewReport(rid, dismiss, actor) { authorize(actor, 'ADMIN'); const r = await run("UPDATE live_reports SET status=?, reviewed_by=?, reviewed_ms=? WHERE id=? AND status='OPEN'", dismiss ? 'DISMISSED' : 'REVIEWED', actor.id, clock(), Number(rid)); need(r.changes === 1, 'NOT_FOUND', 'no open report with this number'); await audit(actor, 'LIVE_REPORT_REVIEWED', String(rid), { dismiss: !!dismiss }); return { id: Number(rid) }; }

  // ---------------- gifts ----------------
  // The password is confirmed once; the server then remembers it for a short session (Super Admin sets the minutes). Nothing else is skipped: balance, fees, limits, duplicates.
  async function startGiftSession({ password }, actor) { const m = member(actor); await needOn(); await active(m); await accounts.confirmPassword(actor, password); const until = clock() + (await cfg('giftSessionMin')) * 60000; await run('DELETE FROM live_gift_sessions WHERE member=?', m); await run('INSERT INTO live_gift_sessions(member,until_ms) VALUES (?,?)', m, until); return { untilMs: until }; }
  const giftSession = async actor => { const m = member(actor); const r = await get('SELECT until_ms FROM live_gift_sessions WHERE member=?', m); return { active: !!r && r.until_ms > clock(), untilMs: r ? r.until_ms : null }; };
  async function sendGift(id, { giftId, idemKey }, actor) {
    const m = member(actor); await needOn(); const s = await stream(id); needLive(s); await active(m); need(s.host !== m, 'SELF_TRANSFER', 'you cannot gift yourself');
    const dupe = await get('SELECT * FROM live_gifts WHERE sender=? AND idem_key=?', m, String(idemKey)); if (dupe) { need(dupe.stream_id === s.id && dupe.gift_id === Number(giftId), 'IDEM_CONFLICT', 'that key was already used for another gift'); return giftView(dupe, true); }
    const g = await get('SELECT * FROM live_gift_catalog WHERE id=? AND active=1', Number(giftId)); need(g, 'NOT_FOUND', 'that gift is not available');
    need(await get('SELECT 1 x FROM live_sessions WHERE stream_id=? AND member=?', s.id, m), 'NOT_WATCHING', 'join the stream first');
    const ses = await get('SELECT until_ms FROM live_gift_sessions WHERE member=?', m); need(ses && ses.until_ms > clock(), 'CONFIRM_PASSWORD', 'confirm your password to start sending gifts');
    return await tx(async () => {
      const w = await pointsFlow.liveGift({ actor, toMember: s.host, points: g.points, idemKey: 'lg-' + String(idemKey), waiverBelow: await cfg('giftWaiverBelow') });
      const r = await run('INSERT INTO live_gifts(stream_id,sender,recipient,gift_id,gift_name,icon,points,fee_points,received_points,wallet_ref,idem_key,ts_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', s.id, m, s.host, g.id, g.name, g.icon, w.points, w.feePoints, w.receivedPoints, w.ref, String(idemKey), clock());
      return giftView(await get('SELECT * FROM live_gifts WHERE id=?', Number(r.lastInsertRowid)), !!w.duplicate);
    });
  }
  const giftView = (r, dup) => ({ id: r.id, gift: r.gift_name, icon: r.icon, points: r.points, feePoints: r.fee_points, receivedPoints: r.received_points, ref: r.wallet_ref, tsMs: r.ts_ms, duplicate: !!dup });

  // ---------------- the one polling call a watcher makes every 2 to 3 seconds ----------------
  async function state(id, { chatSince = 0, giftSince = 0, vid }, actor) {
    const s = await stream(id); need(await canWatch(s, actor), 'MEMBERS_ONLY', 'sign in as an active member to watch this stream'); const m = actor && actor.role === 'MEMBER' ? actor.id : null;
    if (vid) await run('UPDATE live_sessions SET last_seen_ms=? WHERE vid=? AND stream_id=?', clock(), String(vid), s.id);
    const mod = m ? await isMod(s, m) : false, chat = (await all('SELECT id,member,name,text,ts_ms FROM live_chat WHERE stream_id=? AND id>? AND removed_ms IS NULL ORDER BY id LIMIT 100', s.id, Number(chatSince) || 0)).map(r => ({ id: r.id, name: r.name, text: r.text, tsMs: r.ts_ms, mine: r.member === m, ...(mod ? { member: r.member } : {}) }));   // only the broadcaster and moderators see who wrote a message (to mute them)
    const gifts = (await all('SELECT l.id,l.sender,l.gift_name,l.icon,l.points,l.ts_ms FROM live_gifts l WHERE stream_id=? AND id>? ORDER BY id LIMIT 50', s.id, Number(giftSince) || 0)); const gv = []; for (const g of gifts) gv.push({ id: g.id, from: await nameOf(g.sender), gift: g.gift_name, icon: g.icon, points: g.points, tsMs: g.ts_ms });
    const out = { status: s.status, viewers: await audience(s.id), chat, gifts: gv, guests: await guestList(s, m), me: m ? { host: s.host === m, moderator: await isMod(s, m), guest: ((await get('SELECT state,can_audio,can_video FROM live_guests WHERE stream_id=? AND member=?', s.id, m)) || {}).state || null } : null, serverMs: clock() };
    if (hooks.extra) Object.assign(out, await hooks.extra(s, m)); return out;
  }

  // ---------------- provider webhook (signature checked by the SDK on the RAW body; it can only END a stream, never grant anything) ----------------
  async function webhook(rawBody, authHeader) {
    const ev = await livekit.verifyWebhook(rawBody, authHeader); const eid = String(ev.id || ''); need(eid, 'BAD_REQUEST', 'event without an id');
    const r = await run('INSERT OR IGNORE INTO live_provider_events(event_id,kind,room,ts_ms) VALUES (?,?,?,?)', eid, String(ev.event || '?'), ev.room && ev.room.name ? String(ev.room.name) : null, clock()); if (r.changes !== 1) return { duplicate: true };
    if (ev.event === 'room_finished' && ev.room && ev.room.name) { const s = await get("SELECT * FROM live_streams WHERE room=? AND status='LIVE'", ev.room.name); if (s) await finish(s, 'PROVIDER', SYS); }
    return { ok: true };
  }
  // Called by the server's timer: a stream nobody has touched for 15 minutes is ended (the host may have lost the connection for good).
  async function tick() {
    const cut = clock() - 15 * 60000, stale = await all("SELECT s.* FROM live_streams s WHERE s.status='LIVE' AND s.started_ms<? AND COALESCE((SELECT MAX(last_seen_ms) FROM live_sessions x WHERE x.stream_id=s.id),0)<?", cut, cut);
    for (const s of stale) await finish(s, 'IDLE', SYS); return stale.length;
  }
  Object.assign(api, { SCHEMA, holds, decide, setRecording, social, like, follow, me, myProjects, configure, settings, setOrganization, listOrganizations, giftCatalog, saveGift, setProfile, create, start, end, list, info, join, inviteGuest, requestGuest, decideRequest, answerInvite, removeGuest, setGuestRights, leaveGuest, guestHistory, postChat, removeChat, muteMember, addModerator, report, reports, reviewReport, startGiftSession, giftSession, sendGift, state, webhook, tick, isOn,
    internal: { hooks, need, member, active, stream, isMod, needHost, needLive, nameOf, cfg, clean, SYS, finish, canWatch, needOn } });
  return api;
}
module.exports = { attachLive, SCHEMA };
