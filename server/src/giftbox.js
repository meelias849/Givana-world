'use strict';
// Givana Live Gift Box: a broadcaster sets aside points from their OWN total for the viewers who join in time.
//  - The points are reserved at once through the existing wallet ledger (escrow liability OBLIG_GIFTBOX); if the reservation fails nothing is created.
//  - The server owns the clock: it opens at opens_ms, stops taking people at closes_ms and pays from the reserved points only. A closed browser or a dropped broadcaster changes nothing.
//  - Viewers pay nothing and stake nothing. The way the points are shared is fixed at creation and shown before anyone joins. No chance, no lottery.
//  - Whatever is not paid goes back to the broadcaster. Paid + refunded never exceeds reserved (also enforced by the database). Running settle twice pays nothing twice.
//  - If the stream ends: a box that has not opened yet is cancelled and fully refunded; a box that is open is closed on the spot and paid to those who already joined.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS live_gift_boxes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL REFERENCES live_streams(id), host TEXT NOT NULL REFERENCES members(member), title TEXT NOT NULL,
  total_points INTEGER NOT NULL CHECK (total_points > 0), recipients INTEGER NOT NULL CHECK (recipients BETWEEN 1 AND 1000), method TEXT NOT NULL CHECK (method IN ('EQUAL','FIXED','SCHEDULE')), amounts TEXT NOT NULL,
  open_after_min INTEGER NOT NULL CHECK (open_after_min BETWEEN 0 AND 1440), duration_s INTEGER NOT NULL CHECK (duration_s BETWEEN 10 AND 3600), opens_ms INTEGER NOT NULL, closes_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RESERVED','DONE','CANCELLED')), reserve_ref TEXT NOT NULL UNIQUE, idem_key TEXT NOT NULL,
  paid_points INTEGER NOT NULL DEFAULT 0, refunded_points INTEGER NOT NULL DEFAULT 0, final_note TEXT, created_ms INTEGER NOT NULL, settled_ms INTEGER,
  UNIQUE (host, idem_key), CHECK (paid_points >= 0 AND refunded_points >= 0 AND paid_points + refunded_points <= total_points)
);
CREATE INDEX IF NOT EXISTS ix_live_gift_boxes_stream ON live_gift_boxes(stream_id, status);
CREATE TABLE IF NOT EXISTS live_gift_box_participants (id INTEGER PRIMARY KEY AUTOINCREMENT, box_id INTEGER NOT NULL REFERENCES live_gift_boxes(id), member TEXT NOT NULL REFERENCES members(member), ts_ms INTEGER NOT NULL, UNIQUE (box_id, member));
CREATE TABLE IF NOT EXISTS live_gift_box_payouts (box_id INTEGER NOT NULL REFERENCES live_gift_boxes(id), member TEXT NOT NULL REFERENCES members(member), rank INTEGER NOT NULL, points INTEGER NOT NULL CHECK (points > 0), ts_ms INTEGER NOT NULL, PRIMARY KEY (box_id, member));
`;
const PV = 100, ACCOUNT = 'OBLIG_GIFTBOX';
async function attachGiftBox(engine, live, pointsFlow) {
  const { db, get, all, run, tx, err, clock, audit } = engine, L = live.internal, need = L.need, F = engine.foundation;
  await db.exec(SCHEMA);
  await F.registerAccount({ code: ACCOUNT, label: 'Live Gift Box escrow: points set aside by a broadcaster until the box pays out or refunds (never income)', grp: 'REWARD_ACCOUNT', kind: 'OBLIGATION', mayGoNegative: 0 });
  // How the reserved points are shared. Returns the amount for each place (1st joiner, 2nd joiner, ...).
  function shares({ method, totalPoints, recipients, fixedPoints, schedule }) {
    need(Number.isSafeInteger(totalPoints) && totalPoints >= 1 && totalPoints <= 1e9, 'BAD_AMOUNT', 'the total must be a whole number of points'); need(Number.isInteger(recipients) && recipients >= 1 && recipients <= 1000, 'BAD_REQUEST', 'recipients must be 1 to 1000');
    if (method === 'EQUAL') { const x = Math.floor(totalPoints / recipients); need(x >= 1, 'BAD_AMOUNT', 'too many recipients for this total: each must get at least 1 point'); return Array(recipients).fill(x); }
    if (method === 'FIXED') { need(Number.isSafeInteger(fixedPoints) && fixedPoints >= 1, 'BAD_AMOUNT', 'the fixed reward must be at least 1 point'); need(fixedPoints * recipients <= totalPoints, 'BAD_AMOUNT', 'the total is too small for that reward and number of recipients'); return Array(recipients).fill(fixedPoints); }
    if (method === 'SCHEDULE') { need(Array.isArray(schedule) && schedule.length === recipients && schedule.every(v => Number.isSafeInteger(v) && v >= 1), 'BAD_AMOUNT', 'the schedule needs one whole amount (at least 1) for every recipient'); need(schedule.reduce((a, b) => a + b, 0) <= totalPoints, 'BAD_AMOUNT', 'the schedule is more than the total'); return schedule.slice(); }
    throw err('BAD_REQUEST', 'method must be EQUAL, FIXED or SCHEDULE');
  }
  const norm = d => { const method = String(d.method || 'EQUAL').toUpperCase(), a = shares({ method, totalPoints: d.totalPoints, recipients: d.recipients, fixedPoints: d.fixedPoints, schedule: d.schedule }), now = clock();
    const after = d.openAfterMin === undefined ? 0 : d.openAfterMin, dur = d.durationSec === undefined ? 120 : d.durationSec; need(Number.isInteger(after) && after >= 0 && after <= 1440, 'BAD_REQUEST', 'the delay is 0 to 1440 minutes'); need(Number.isInteger(dur) && dur >= 10 && dur <= 3600, 'BAD_REQUEST', 'the box stays open 10 to 3600 seconds');
    const title = L.clean(d.title, 60); need(title.length >= 2, 'BAD_REQUEST', 'give the gift box a title');
    return { title, method, totalPoints: d.totalPoints, recipients: d.recipients, amounts: a, willPay: a.reduce((x, y) => x + y, 0), openAfterMin: after, durationSec: dur, opensMs: now + after * 60000, closesMs: now + after * 60000 + dur * 1000 }; };
  const summary = n => ({ title: n.title, reservePoints: n.totalPoints, maxPaidOut: n.willPay, returnedToYouIfNotPaid: n.totalPoints - n.willPay, recipients: n.recipients, method: n.method, amounts: n.method === 'SCHEDULE' ? n.amounts : n.amounts[0], opensMs: n.opensMs, closesMs: n.closesMs, eligibility: 'Active members watching this stream who join before it closes, first come first served', ifStreamEnds: 'Not opened yet: cancelled and everything returned. Already open: closed at once and paid to those who joined.', fee: 'none' });
  async function preview(sid, d, actor) { const m = L.member(actor); const s = await L.stream(sid); L.needHost(s, m); L.needLive(s); return summary(norm(d)); }
  async function create(sid, d, idemKey, actor) {
    const m = L.member(actor); await L.needOn(); const s = await L.stream(sid); L.needHost(s, m); L.needLive(s); await L.active(m); need(typeof idemKey === 'string' && idemKey.length >= 8 && idemKey.length <= 80, 'BAD_REQUEST', 'idemKey of 8 to 80 characters required');
    const dup = await get('SELECT * FROM live_gift_boxes WHERE host=? AND idem_key=?', m, idemKey); if (dup) { need(dup.stream_id === s.id && dup.total_points === d.totalPoints, 'IDEM_CONFLICT', 'that key was already used for another box'); return { ...(await view(dup, m)), duplicate: true }; }
    const n = norm(d); need((await get("SELECT COUNT(*) c FROM live_gift_boxes WHERE stream_id=? AND status='RESERVED'", s.id)).c < 3, 'TOO_MANY_OPEN', 'finish the current gift boxes first');
    return await tx(async () => {
      const ref = 'GB-' + require('crypto').randomBytes(6).toString('hex').toUpperCase();
      await pointsFlow.escrowIn({ member: m, points: n.totalPoints, ref, account: ACCOUNT });   // refuses with INSUFFICIENT_POINTS; then nothing below runs
      const r = await run("INSERT INTO live_gift_boxes(stream_id,host,title,total_points,recipients,method,amounts,open_after_min,duration_s,opens_ms,closes_ms,status,reserve_ref,idem_key,created_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,'RESERVED',?,?,?)",
        s.id, m, n.title, n.totalPoints, n.recipients, n.method, JSON.stringify(n.amounts), n.openAfterMin, n.durationSec, n.opensMs, n.closesMs, ref, idemKey, clock());
      await audit(actor, 'LIVE_GIFTBOX_CREATED', ref, { stream: s.id, total: n.totalPoints, recipients: n.recipients, method: n.method }); return { ...(await view(await get('SELECT * FROM live_gift_boxes WHERE id=?', Number(r.lastInsertRowid)), m)), duplicate: false };
    });
  }
  async function view(b, m) {
    const now = clock(), amounts = JSON.parse(b.amounts), joined = (await get('SELECT COUNT(*) c FROM live_gift_box_participants WHERE box_id=?', b.id)).c;
    const phase = b.status !== 'RESERVED' ? b.status : now < b.opens_ms ? 'WAITING' : now <= b.closes_ms ? 'OPEN' : 'CLOSING';
    const o = { id: b.id, title: b.title, host: await L.nameOf(b.host), method: b.method, recipients: b.recipients, amounts: b.method === 'SCHEDULE' ? amounts : amounts[0], totalPoints: b.total_points, phase, opensMs: b.opens_ms, closesMs: b.closes_ms, joined, full: joined >= b.recipients };
    if (m) { o.joinedByMe = !!(await get('SELECT 1 x FROM live_gift_box_participants WHERE box_id=? AND member=?', b.id, m)); const p = await get('SELECT points,rank FROM live_gift_box_payouts WHERE box_id=? AND member=?', b.id, m); if (p) o.myReward = { points: p.points, rank: p.rank }; if (b.host === m) { o.paidPoints = b.paid_points; o.refundedPoints = b.refunded_points; o.reserveRef = b.reserve_ref; } }
    if (b.status !== 'RESERVED') { o.paidPoints = o.paidPoints ?? b.paid_points; o.winners = (await all('SELECT member,rank,points FROM live_gift_box_payouts WHERE box_id=? ORDER BY rank LIMIT 50', b.id)).length; }
    return o;
  }
  async function join(sid, bid, actor) {
    const m = L.member(actor); await L.needOn(); const s = await L.stream(sid); L.needLive(s); await L.active(m); need(s.host !== m, 'FORBIDDEN', 'the broadcaster cannot join their own box');
    need(await get('SELECT 1 x FROM live_sessions WHERE stream_id=? AND member=? AND last_seen_ms>=?', s.id, m, clock() - 60000), 'NOT_WATCHING', 'you must be watching the stream');
    return await tx(async () => {
      const b = await get('SELECT * FROM live_gift_boxes WHERE id=? AND stream_id=?', Number(bid), s.id); need(b, 'NOT_FOUND', 'no such gift box'); need(b.status === 'RESERVED', 'BOX_CLOSED', 'this gift box is closed'); const now = clock();
      need(now >= b.opens_ms, 'NOT_OPEN_YET', 'this gift box has not opened yet'); need(now <= b.closes_ms, 'BOX_CLOSED', 'this gift box is closed');
      const have = await get('SELECT 1 x FROM live_gift_box_participants WHERE box_id=? AND member=?', b.id, m); if (have) return { joined: true, duplicate: true };
      need((await get('SELECT COUNT(*) c FROM live_gift_box_participants WHERE box_id=?', b.id)).c < b.recipients, 'BOX_FULL', 'all places are taken');
      await run('INSERT INTO live_gift_box_participants(box_id,member,ts_ms) VALUES (?,?,?)', b.id, m, now); return { joined: true, duplicate: false };
    });
  }
  // Pays from the reserve and returns the rest. Idempotent: only the call that flips RESERVED -> DONE/CANCELLED does any work, and the whole thing is one transaction.
  async function settle(bid, { cancel = false } = {}) {
    return await tx(async () => {
      const b0 = await get('SELECT * FROM live_gift_boxes WHERE id=?', Number(bid)); if (!b0 || b0.status !== 'RESERVED') return null;
      const r = await run("UPDATE live_gift_boxes SET status=?, settled_ms=? WHERE id=? AND status='RESERVED'", cancel ? 'CANCELLED' : 'DONE', clock(), b0.id); if (r.changes !== 1) return null;
      const amounts = JSON.parse(b0.amounts); let paid = 0;
      if (!cancel) { const ps = await all('SELECT member FROM live_gift_box_participants WHERE box_id=? ORDER BY id LIMIT ?', b0.id, b0.recipients);
        for (let i = 0; i < ps.length; i++) { const pts = amounts[i]; await pointsFlow.escrowOut({ member: ps[i].member, points: pts, ref: b0.reserve_ref, account: ACCOUNT, idem: `gb:${b0.id}:${ps[i].member}` }); await run('INSERT INTO live_gift_box_payouts(box_id,member,rank,points,ts_ms) VALUES (?,?,?,?,?)', b0.id, ps[i].member, i + 1, pts, clock()); paid += pts; } }
      const back = b0.total_points - paid; if (back > 0) await pointsFlow.escrowOut({ member: b0.host, points: back, ref: b0.reserve_ref, account: ACCOUNT, idem: `gb:${b0.id}:refund` });
      await run('UPDATE live_gift_boxes SET paid_points=?, refunded_points=?, final_note=? WHERE id=?', paid, back, cancel ? 'cancelled: everything returned' : `paid ${paid}, returned ${back}`, b0.id);
      await audit(L.SYS, cancel ? 'LIVE_GIFTBOX_CANCELLED' : 'LIVE_GIFTBOX_SETTLED', b0.reserve_ref, { paid, refunded: back }); return { id: b0.id, paid, refunded: back };
    });
  }
  async function tick() { const due = await all("SELECT id FROM live_gift_boxes WHERE status='RESERVED' AND closes_ms<=? ORDER BY id LIMIT 50", clock()); let n = 0; for (const d of due) if (await settle(d.id)) n++; return n; }
  async function list(sid, actor) { const s = await L.stream(sid); need(await L.canWatch(s, actor), 'MEMBERS_ONLY', 'sign in as an active member to watch this stream'); await tick(); const m = actor && actor.role === 'MEMBER' ? actor.id : null; const out = []; for (const b of await all('SELECT * FROM live_gift_boxes WHERE stream_id=? ORDER BY id DESC LIMIT 20', s.id)) out.push(await view(b, m)); return { boxes: out }; }
  async function status(sid, bid, actor) { const s = await L.stream(sid); need(await L.canWatch(s, actor), 'MEMBERS_ONLY', 'sign in as an active member to watch this stream'); await tick(); const b = await get('SELECT * FROM live_gift_boxes WHERE id=? AND stream_id=?', Number(bid), s.id); need(b, 'NOT_FOUND', 'no such gift box'); return await view(b, actor && actor.role === 'MEMBER' ? actor.id : null); }
  async function myHistory(actor) { const m = L.member(actor); return { created: (await all('SELECT id,title,total_points,paid_points,refunded_points,status,created_ms FROM live_gift_boxes WHERE host=? ORDER BY id DESC LIMIT 50', m)).map(r => ({ id: r.id, title: r.title, total: r.total_points, paid: r.paid_points, refunded: r.refunded_points, status: r.status, createdMs: r.created_ms })),
    received: (await all('SELECT p.box_id, p.points, p.rank, p.ts_ms, b.title FROM live_gift_box_payouts p JOIN live_gift_boxes b ON b.id=p.box_id WHERE p.member=? ORDER BY p.ts_ms DESC LIMIT 50', m)).map(r => ({ boxId: r.box_id, title: r.title, points: r.points, rank: r.rank, tsMs: r.ts_ms })) }; }
  const prevExtra = L.hooks.extra;
  L.hooks.extra = async (s, m) => { const base = prevExtra ? await prevExtra(s, m) : {}; await tick(); const rows = await all("SELECT * FROM live_gift_boxes WHERE stream_id=? AND (status='RESERVED' OR (status='DONE' AND settled_ms>=?)) ORDER BY id DESC LIMIT 5", s.id, clock() - 5 * 60000); const out = []; for (const b of rows) out.push(await view(b, m)); return { ...base, giftBoxes: out }; };
  L.hooks.onEnd.push(async sid => { for (const b of await all("SELECT id, opens_ms FROM live_gift_boxes WHERE stream_id=? AND status='RESERVED'", sid)) await settle(b.id, { cancel: clock() < b.opens_ms }); });
  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    const open = (await get("SELECT COALESCE(SUM(total_points),0) s FROM live_gift_boxes WHERE status='RESERVED'")).s, bad = (await get('SELECT COUNT(*) c FROM live_gift_boxes WHERE status<>\'RESERVED\' AND paid_points + refunded_points <> total_points')).c;
    chk('Gift Box escrow: OBLIG_GIFTBOX equals the points still reserved in open boxes', (await engine.balance(ACCOUNT)) === open * PV, { openReservedPoints: open });
    chk('Every finished Gift Box paid and refunded exactly what it reserved, never more', bad === 0);
  };
  return { preview, create, join, list, status, settle, tick, myHistory, ACCOUNT, SCHEMA };
}
module.exports = { attachGiftBox, SCHEMA, ACCOUNT };
