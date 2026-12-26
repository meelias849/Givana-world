'use strict';
// Saved streams, weekly ranking, join notices and the member inbox (only between members who follow each other).
const crypto = require('crypto');
const T = `
CREATE TABLE IF NOT EXISTS live_saved (member TEXT NOT NULL REFERENCES members(member), stream TEXT NOT NULL REFERENCES live_streams(id), PRIMARY KEY (member, stream));
CREATE TABLE IF NOT EXISTS dm_messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES members(member), recipient TEXT NOT NULL REFERENCES members(member), body TEXT NOT NULL, created_ms BIGINT NOT NULL, read_ms BIGINT);
CREATE TABLE IF NOT EXISTS dm_blocks (member TEXT NOT NULL REFERENCES members(member), blocked TEXT NOT NULL REFERENCES members(member), PRIMARY KEY (member, blocked));
`;
async function attachSocial(engine, live) {
  const { db, get, all, run, err, clock } = engine, { nameOf, active } = live.internal;
  await db.exec(T.replace(/BIGINT/g, 'INTEGER'));
  const need = (c, code, msg) => { if (!c) throw err(code, msg); };
  const member = a => { need(a && a.role === 'MEMBER', 'FORBIDDEN', 'sign in as a member'); return a.id; };
  const byNo = async no => { const r = await get('SELECT member FROM member_numbers WHERE member_no=?', String(no).replace(/\D/g, '')); need(r, 'NOT_FOUND', 'no member has that Member ID'); return r.member; };
  const noOf = async m => { const r = await get('SELECT member_no FROM member_numbers WHERE member=?', m); return r ? r.member_no : null; };
  const follows = async (a, b) => !!(await get('SELECT 1 x FROM live_follows WHERE follower=? AND host=?', a, b));
  const blocked = async (a, b) => !!(await get('SELECT 1 x FROM dm_blocks WHERE (member=? AND blocked=?) OR (member=? AND blocked=?)', a, b, b, a));
  async function hub(actor) {
    const m = member(actor);
    const top = await all("SELECT s.host, SUM(l.taps) n FROM live_likes l JOIN live_streams s ON s.id=l.stream JOIN members x ON x.member=l.member WHERE s.started_ms > ? AND x.status='ACTIVE' AND l.member<>s.host GROUP BY s.host ORDER BY SUM(l.taps) DESC, s.host LIMIT 10", clock() - 7 * 86400e3);
    const ranking = []; for (const r of top) ranking.push({ name: await nameOf(r.host), likes: Number(r.n) });
    return { ranking,
      saved: (await all('SELECT stream FROM live_saved WHERE member=?', m)).map(x => x.stream),
      following: (await all("SELECT s.id FROM live_streams s JOIN live_follows f ON f.host=s.host WHERE f.follower=? AND s.status IN ('LIVE','SCHEDULED')", m)).map(x => x.id) };
  }
  async function save(stream, { on }, actor) {
    const m = member(actor); need(await get('SELECT 1 x FROM live_streams WHERE id=?', stream), 'NOT_FOUND', 'no such stream');
    if (on === false) await run('DELETE FROM live_saved WHERE member=? AND stream=?', m, stream); else await run('INSERT INTO live_saved(member,stream) VALUES (?,?) ON CONFLICT(member,stream) DO NOTHING', m, stream);
    return hub(actor);
  }
  async function joins(stream, actor) {
    member(actor); const out = [];
    for (const r of await all('SELECT member,joined_ms FROM live_sessions WHERE stream_id=? AND member IS NOT NULL AND joined_ms > ? ORDER BY joined_ms DESC LIMIT 5', stream, clock() - 20000)) out.push({ key: r.member + ':' + r.joined_ms, name: await nameOf(r.member) });
    return { joins: out };
  }
  async function person(m, other) { return { memberNo: await noOf(other), name: await nameOf(other), following: await follows(m, other), followsYou: await follows(other, m), blockedByYou: !!(await get('SELECT 1 x FROM dm_blocks WHERE member=? AND blocked=?', m, other)) }; }
  async function inbox(actor) {
    const m = member(actor), seen = new Map();
    for (const x of await all('SELECT sender,recipient,body,created_ms,read_ms FROM dm_messages WHERE sender=? OR recipient=? ORDER BY created_ms DESC LIMIT 500', m, m)) {
      const o = x.sender === m ? x.recipient : x.sender; if (!seen.has(o)) seen.set(o, { last: x.body, unread: 0 });
      if (x.recipient === m && x.read_ms === null) seen.get(o).unread++;
    }
    const threads = []; for (const [o, v] of seen) threads.push({ ...(await person(m, o)), ...v });
    return { threads };
  }
  async function thread(no, actor) {
    const m = member(actor), o = await byNo(no);
    await run('UPDATE dm_messages SET read_ms=? WHERE recipient=? AND sender=? AND read_ms IS NULL', clock(), m, o);
    const rows = await all('SELECT sender,body,created_ms FROM dm_messages WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?) ORDER BY created_ms DESC LIMIT 100', m, o, o, m);
    return { ...(await person(m, o)), messages: rows.reverse().map(x => ({ mine: x.sender === m, text: x.body, ms: Number(x.created_ms) })) };
  }
  async function send(no, { text }, actor) {
    const m = member(actor), o = await byNo(no), body = String(text || '').trim();
    need(body && body.length <= 500, 'BAD_REQUEST', 'write a message of up to 500 characters'); need(o !== m, 'BAD_REQUEST', 'you cannot message yourself'); await active(m);
    need(!(await blocked(m, o)) && (await follows(m, o)) && (await follows(o, m)), 'FORBIDDEN', 'messages need both members to follow each other');
    await run('INSERT INTO dm_messages(id,sender,recipient,body,created_ms) VALUES (?,?,?,?,?)', crypto.randomUUID(), m, o, body, clock());
    return thread(no, actor);
  }
  async function follow(no, { on }, actor) {
    const m = member(actor), o = await byNo(no); need(o !== m, 'BAD_REQUEST', 'you cannot follow yourself'); await active(m);
    if (on === false) await run('DELETE FROM live_follows WHERE follower=? AND host=?', m, o); else await run('INSERT INTO live_follows(follower,host,created_ms) VALUES (?,?,?) ON CONFLICT(follower,host) DO NOTHING', m, o, clock());
    return thread(no, actor);
  }
  async function block(no, { on }, actor) {
    const m = member(actor), o = await byNo(no);
    if (on === false) await run('DELETE FROM dm_blocks WHERE member=? AND blocked=?', m, o); else await run('INSERT INTO dm_blocks(member,blocked) VALUES (?,?) ON CONFLICT(member,blocked) DO NOTHING', m, o);
    return thread(no, actor);
  }
  return { hub, save, joins, inbox, thread, send, follow, block };
}
module.exports = { attachSocial };
