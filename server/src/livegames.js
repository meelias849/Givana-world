'use strict';
// Givana Live Games: short question rounds shown during a stream. The SERVER owns the clock, the answers and the ranking:
// each question has an opening and a closing time computed from the game's start; an answer outside its window, a second answer, or an answer by the broadcaster is refused;
// the correct answer is never sent to a watcher before that question closes. No entry fee, no stake, no betting, and NO points are issued (a reward needs a verified sponsor budget through the Task Center; none is wired here).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS live_games (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL REFERENCES live_streams(id), kind TEXT NOT NULL CHECK (kind IN ('QUIZ','KNOWLEDGE','EDUCATION','WORD','COMMUNITY','SKILL')), title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('DRAFT','ACTIVE','CLOSED')), created_by TEXT NOT NULL, created_ms INTEGER NOT NULL, started_ms INTEGER, closed_ms INTEGER
);
CREATE INDEX IF NOT EXISTS ix_live_games_stream ON live_games(stream_id, status);
CREATE TABLE IF NOT EXISTS live_game_questions (game_id INTEGER NOT NULL REFERENCES live_games(id), idx INTEGER NOT NULL, text TEXT NOT NULL, options TEXT NOT NULL, correct INTEGER NOT NULL, time_s INTEGER NOT NULL CHECK (time_s BETWEEN 5 AND 60), PRIMARY KEY (game_id, idx));
CREATE TABLE IF NOT EXISTS live_game_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, game_id INTEGER NOT NULL REFERENCES live_games(id), idx INTEGER NOT NULL, member TEXT NOT NULL REFERENCES members(member), choice INTEGER NOT NULL, ts_ms INTEGER NOT NULL, correct INTEGER NOT NULL CHECK (correct IN (0,1)), taken_ms INTEGER NOT NULL,
  UNIQUE (game_id, idx, member)
);
CREATE TABLE IF NOT EXISTS live_game_results (game_id INTEGER NOT NULL REFERENCES live_games(id), member TEXT NOT NULL REFERENCES members(member), correct_count INTEGER NOT NULL, total_ms INTEGER NOT NULL, rank INTEGER NOT NULL, PRIMARY KEY (game_id, member));
`;
const GAP_S = 3;   // a short pause after each question, in which the right answer is shown
async function attachLiveGames(engine, live) {
  const { db, get, all, run, tx, err, clock, audit } = engine, L = live.internal, need = L.need;
  await db.exec(SCHEMA);
  const windows = (qs, started) => { let t = started; return qs.map(q => { const o = { idx: q.idx, opens: t, closes: t + q.time_s * 1000 }; t = o.closes + GAP_S * 1000; return o; }); };
  const qsOf = gid => all('SELECT idx,text,options,correct,time_s FROM live_game_questions WHERE game_id=? ORDER BY idx', gid);
  const endOf = async g => { const w = windows(await qsOf(g.id), g.started_ms); return w.length ? w[w.length - 1].closes + 1000 : g.started_ms; };
  async function create(sid, d, actor) {
    const m = L.member(actor); await L.needOn(); const s = await L.stream(sid); L.needLive(s); need(await L.isMod(s, m), 'FORBIDDEN', 'only the broadcaster or a moderator can start a game');
    const kind = String(d.kind || 'QUIZ').toUpperCase(); need(['QUIZ', 'KNOWLEDGE', 'EDUCATION', 'WORD', 'COMMUNITY', 'SKILL'].includes(kind), 'BAD_REQUEST', 'unknown game type');
    const title = L.clean(d.title, 80); need(title.length >= 3, 'BAD_REQUEST', 'a title is required'); const qs = d.questions; need(Array.isArray(qs) && qs.length >= 1 && qs.length <= 20, 'BAD_REQUEST', 'a game has 1 to 20 questions');
    const rows = qs.map((q, i) => { const text = L.clean(q.text, 200), opts = Array.isArray(q.options) ? q.options.map(o => L.clean(o, 80)) : [], t = q.timeS === undefined ? 20 : q.timeS;
      need(text.length >= 3 && opts.length >= 2 && opts.length <= 4 && opts.every(o => o.length) && new Set(opts).size === opts.length, 'BAD_REQUEST', `question ${i + 1}: write the question and 2 to 4 different answers`);
      need(Number.isInteger(q.correct) && q.correct >= 0 && q.correct < opts.length, 'BAD_REQUEST', `question ${i + 1}: choose the correct answer`); need(Number.isInteger(t) && t >= 5 && t <= 60, 'BAD_REQUEST', `question ${i + 1}: time must be 5 to 60 seconds`); return { text, opts, correct: q.correct, t }; });
    return await tx(async () => {
      const r = await run("INSERT INTO live_games(stream_id,kind,title,status,created_by,created_ms) VALUES (?,?,?,'DRAFT',?,?)", s.id, kind, title, m, clock()); const gid = Number(r.lastInsertRowid);
      for (let i = 0; i < rows.length; i++) await run('INSERT INTO live_game_questions(game_id,idx,text,options,correct,time_s) VALUES (?,?,?,?,?,?)', gid, i, rows[i].text, JSON.stringify(rows[i].opts), rows[i].correct, rows[i].t);
      await audit(actor, 'LIVE_GAME_CREATED', String(gid), { stream: s.id, kind }); return { id: gid, status: 'DRAFT', questions: rows.length };
    });
  }
  async function start(sid, gid, actor) {
    const m = L.member(actor); const s = await L.stream(sid); L.needLive(s); need(await L.isMod(s, m), 'FORBIDDEN', 'only the broadcaster or a moderator can do this');
    return await tx(async () => {
      need(!(await get("SELECT 1 x FROM live_games WHERE stream_id=? AND status='ACTIVE'", s.id)), 'GAME_RUNNING', 'another game is running');
      const r = await run("UPDATE live_games SET status='ACTIVE', started_ms=? WHERE id=? AND stream_id=? AND status='DRAFT'", clock() + 3000, Number(gid), s.id); need(r.changes === 1, 'BAD_STATE', 'this game cannot start'); await audit(actor, 'LIVE_GAME_STARTED', String(gid), {}); return { id: Number(gid), status: 'ACTIVE' };
    });
  }
  // Closing computes the ranking once. It is safe to run twice: only the run that flips ACTIVE to CLOSED writes results.
  async function close(g) {
    return await tx(async () => {
      const r = await run("UPDATE live_games SET status='CLOSED', closed_ms=? WHERE id=? AND status='ACTIVE'", clock(), g.id); if (r.changes !== 1) return false;
      const rows = await all('SELECT member, SUM(correct) c, SUM(CASE WHEN correct=1 THEN taken_ms ELSE 0 END) t FROM live_game_answers WHERE game_id=? GROUP BY member ORDER BY c DESC, t ASC, member ASC', g.id);
      let rank = 0, prev = null; for (let i = 0; i < rows.length; i++) { const k = rows[i].c + ':' + rows[i].t; if (k !== prev) { rank = i + 1; prev = k; } await run('INSERT INTO live_game_results(game_id,member,correct_count,total_ms,rank) VALUES (?,?,?,?,?)', g.id, rows[i].member, rows[i].c, rows[i].t, rank); }
      return true;
    });
  }
  async function endNow(sid, gid, actor) { const m = L.member(actor); const s = await L.stream(sid); need(await L.isMod(s, m), 'FORBIDDEN', 'only the broadcaster or a moderator can do this'); const g = await get('SELECT * FROM live_games WHERE id=? AND stream_id=?', Number(gid), s.id); need(g, 'NOT_FOUND', 'no such game'); need(g.status === 'ACTIVE', 'BAD_STATE', 'the game is not running'); await close(g); await audit(actor, 'LIVE_GAME_ENDED', String(gid), {}); return { id: g.id, status: 'CLOSED' }; }
  async function settle(sid) { for (const g of await all("SELECT * FROM live_games WHERE stream_id=? AND status='ACTIVE'", sid)) if (clock() >= await endOf(g)) await close(g); }
  async function answer(sid, gid, { idx, choice }, actor) {
    const m = L.member(actor); await L.needOn(); const s = await L.stream(sid); L.needLive(s); await L.active(m); need(s.host !== m, 'FORBIDDEN', 'the broadcaster does not play');
    need(await get('SELECT 1 x FROM live_sessions WHERE stream_id=? AND member=?', s.id, m), 'NOT_WATCHING', 'join the stream first');
    const g = await get('SELECT * FROM live_games WHERE id=? AND stream_id=?', Number(gid), s.id); need(g, 'NOT_FOUND', 'no such game'); need(g.status === 'ACTIVE', 'GAME_CLOSED', 'this game is not running');
    const qs = await qsOf(g.id), q = qs.find(x => x.idx === idx); need(Number.isInteger(idx) && q, 'BAD_REQUEST', 'unknown question'); const opts = JSON.parse(q.options); need(Number.isInteger(choice) && choice >= 0 && choice < opts.length, 'BAD_REQUEST', 'unknown answer');
    const w = windows(qs, g.started_ms).find(x => x.idx === idx), now = clock(); need(now >= w.opens && now <= w.closes, 'OUT_OF_TIME', now < w.opens ? 'this question has not opened yet' : 'time is up for this question');
    try { await run('INSERT INTO live_game_answers(game_id,idx,member,choice,ts_ms,correct,taken_ms) VALUES (?,?,?,?,?,?,?)', g.id, idx, m, choice, now, choice === q.correct ? 1 : 0, now - w.opens); } catch (e) { if (/unique|constraint|duplicate/i.test(String(e.message))) throw err('DUPLICATE_ANSWER', 'you already answered this question'); throw e; }
    return { received: true, idx };   // the result of the answer is shown only after the question closes
  }
  async function view(g, m) {
    const qs = await qsOf(g.id), now = clock(), o = { id: g.id, kind: g.kind, title: g.title, status: g.status, total: qs.length, phase: 'WAITING' };
    if (g.status === 'ACTIVE') {
      const w = windows(qs, g.started_ms), cur = w.find(x => now >= x.opens && now <= x.closes);
      if (cur) { const q = qs.find(x => x.idx === cur.idx); o.phase = 'QUESTION'; o.question = { idx: q.idx, text: q.text, options: JSON.parse(q.options), opensMs: cur.opens, closesMs: cur.closes }; if (m) o.answered = !!(await get('SELECT 1 x FROM live_game_answers WHERE game_id=? AND idx=? AND member=?', g.id, q.idx, m)); }
      else { const done = w.filter(x => now > x.closes), last = done[done.length - 1]; if (last) { const q = qs.find(x => x.idx === last.idx), a = m ? await get('SELECT choice,correct FROM live_game_answers WHERE game_id=? AND idx=? AND member=?', g.id, q.idx, m) : null; o.phase = 'REVEAL'; o.reveal = { idx: q.idx, correct: q.correct, text: q.text, options: JSON.parse(q.options), mine: a ? { choice: a.choice, correct: !!a.correct } : null }; } else o.startsMs = g.started_ms; }
    }
    return o;
  }
  async function results(sid, gid, actor) {
    const s = await L.stream(sid); need(await L.canWatch(s, actor), 'MEMBERS_ONLY', 'sign in as an active member to see this'); const g = await get('SELECT * FROM live_games WHERE id=? AND stream_id=?', Number(gid), s.id); need(g, 'NOT_FOUND', 'no such game'); await settle(s.id);
    const cur = await get('SELECT status FROM live_games WHERE id=?', g.id); need(cur.status === 'CLOSED', 'NOT_FINISHED', 'results appear when the game ends'); const m = actor && actor.role === 'MEMBER' ? actor.id : null;
    const rows = await all('SELECT member,correct_count,total_ms,rank FROM live_game_results WHERE game_id=? ORDER BY rank, member LIMIT 50', g.id), out = []; for (const r of rows) out.push({ rank: r.rank, name: await L.nameOf(r.member), correct: r.correct_count, totalMs: r.total_ms, mine: r.member === m });
    const mine = m ? await get('SELECT correct_count,rank FROM live_game_results WHERE game_id=? AND member=?', g.id, m) : null;
    return { id: g.id, title: g.title, questions: (await qsOf(g.id)).length, players: (await get('SELECT COUNT(*) c FROM live_game_results WHERE game_id=?', g.id)).c, leaderboard: out, mine: mine ? { rank: mine.rank, correct: mine.correct_count } : null, reward: 'none' };
  }
  const prevExtra = L.hooks.extra;
  L.hooks.extra = async (s, m) => { const base = prevExtra ? await prevExtra(s, m) : {}; await settle(s.id); const g = await get("SELECT * FROM live_games WHERE stream_id=? AND status='ACTIVE' ORDER BY id DESC LIMIT 1", s.id) || await get("SELECT * FROM live_games WHERE stream_id=? AND status='CLOSED' AND closed_ms>=? ORDER BY id DESC LIMIT 1", s.id, clock() - 60000); return { ...base, game: g ? await view(g, m) : null }; };
  L.hooks.onEnd.push(async sid => { for (const g of await all("SELECT * FROM live_games WHERE stream_id=? AND status='ACTIVE'", sid)) await close(g); });
  return { create, start, endNow, answer, results, settle, SCHEMA };
}
module.exports = { attachLiveGames, SCHEMA };
