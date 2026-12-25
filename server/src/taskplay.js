'use strict';
// Task Center steps T2 to T4: quizzes and skill assessments, games and sponsored ads. A member STARTS an attempt (the server draws a seed and starts its own clock), plays, and FINISHES it; the server grades from its own seed.
// A pass creates an approved submission and pays through the same ONE reward engine as every other activity (sponsor budget -> OBLIG_TASK -> wallet). A failed, expired or abandoned attempt costs the member nothing.
// Certificates are "certificates of completion issued by Givana"; they are never presented as an official qualification.
const crypto = require('crypto'), C = require('./taskcontent');
const KIND = { SERVER_QUIZ: 'QUIZ', SERVER_GAME: 'GAME', SPONSOR_AD: 'AD' };
async function attachTaskPlay(engine, wallet, tasks) {
  const { get, all, run, tx, err, clock, audit } = engine, I = tasks.internal, { need, role, key, load, getCfg, enabled, isOpen, view, reward, windowStart, countMine, countAll, dayStart } = I;
  const SYS = { role: 'SYSTEM', id: 'server' }, LG = l => C.LANGS.includes(l) ? l : 'en';
  const payload = async (att, a, cfg, lang) => {
    const base = { ref: att.ref, activityId: a.id, kind: att.kind, title: view(a, lang).title, startedMs: att.started_ms, deadlineMs: att.deadline_ms, rewardPoints: a.reward_points };
    if (att.kind === 'QUIZ') return { ...base, quiz: C.quizPublic(cfg, att.seed, lang) };
    if (att.kind === 'GAME') return { ...base, game: C.gamePublic(cfg, att.seed, a.difficulty), passScore: cfg.passScore };
    return { ...base, ad: { title: cfg.title, body: cfg.body, url: cfg.url || null, minViewSeconds: cfg.minViewSeconds } };
  };
  async function start({ activityId, idemKey, lang }, actor) {
    role(actor, 'MEMBER'); key(idemKey); need(await enabled(), 'FEATURE_DISABLED', 'the Task Center is not open yet'); const lg = LG(lang);
    return await tx(async () => {
      const a = await load(activityId); need(I.ATTEMPT_TYPES.includes(a.verification), 'NOT_AVAILABLE_YET', 'this activity is not played in the app'); const dup = await get('SELECT * FROM task_attempts WHERE member=? AND idem_key=?', actor.id, idemKey);
      if (dup) { need(dup.activity_id === a.id, 'IDEM_CONFLICT', 'that key was already used for another activity'); return { ...(await payload(dup, a, await getCfg(a.id), lg)), status: dup.status, duplicate: true }; }
      const now = clock(); need(isOpen(a, now), 'NOT_OPEN', 'this activity is not open'); const m = await get('SELECT status FROM members WHERE member=?', actor.id); need(m && m.status === 'ACTIVE', 'FORBIDDEN', 'your account cannot take part'); const cfg = await getCfg(a.id);
      await run("UPDATE task_attempts SET status='EXPIRED', finished_ms=? WHERE member=? AND activity_id=? AND status='STARTED' AND deadline_ms<?", now, actor.id, a.id, now);
      const open = await get("SELECT * FROM task_attempts WHERE member=? AND activity_id=? AND status='STARTED' ORDER BY id DESC LIMIT 1", actor.id, a.id); if (open) return { ...(await payload(open, a, cfg, lg)), status: 'STARTED', duplicate: true };   // resume the running attempt
      need((await countMine(a, actor.id, windowStart(cfg, now))) < a.per_member_limit, 'LIMIT_REACHED', 'you have already completed this the allowed number of times'); need((await countAll(a)) < a.max_total_rewards, 'LIMIT_REACHED', 'this activity has no places left');
      need(a.funded_points - a.spent_points >= a.reward_points, 'BUDGET_EXHAUSTED', 'this activity has no budget left'); const cap = await I.cfg('member_daily_points'); need(cap != null, 'NOT_CONFIGURED', 'the daily limit is not set');
      const today = (await get('SELECT COALESCE(SUM(points),0) s FROM task_rewards WHERE member=? AND created_ms>=?', actor.id, dayStart(now))).s; need(today + a.reward_points <= cap, 'DAILY_LIMIT', 'you reached the daily Task Points limit; try again tomorrow');
      need((await get('SELECT COUNT(*) c FROM task_attempts WHERE member=? AND activity_id=? AND started_ms>=?', actor.id, a.id, dayStart(now))).c < (cfg.maxAttemptsPerDay || 5), 'ATTEMPT_LIMIT', 'you used all your attempts for today; try again tomorrow');
      const seed = crypto.randomInt(1, 2147483647), limitS = a.verification === 'SERVER_QUIZ' ? (cfg.timeLimitS || 3600) : a.verification === 'SERVER_GAME' ? cfg.maxSeconds : 600, ref = 'AT-' + crypto.randomBytes(6).toString('hex').toUpperCase();
      await run("INSERT INTO task_attempts(ref,activity_id,member,kind,seed,started_ms,deadline_ms,status,idem_key) VALUES (?,?,?,?,?,?,?,'STARTED',?)", ref, a.id, actor.id, KIND[a.verification], seed, now, now + limitS * 1000 + 5000, idemKey);
      const att = await get('SELECT * FROM task_attempts WHERE ref=?', ref); await audit(actor, 'TASK_ATTEMPT_STARTED', ref, { activity: a.id }); return { ...(await payload(att, a, cfg, lg)), status: 'STARTED', duplicate: false };
    });
  }
  async function finish({ ref, answers, moves, score, passed }, actor) {
    role(actor, 'MEMBER'); need(await enabled(), 'FEATURE_DISABLED', 'the Task Center is not open yet');
    return await tx(async () => {
      const att = await get('SELECT * FROM task_attempts WHERE ref=? AND member=?', String(ref), actor.id); need(att, 'NOT_FOUND', 'attempt');
      if (att.status !== 'STARTED') return { status: att.status, score: att.score, reason: att.reason, rewardRef: att.reward_ref, duplicate: true };       // sending the same finish twice never pays twice
      const a = await load(att.activity_id), cfg = await getCfg(a.id), now = clock();
      if (now > att.deadline_ms) { await run("UPDATE task_attempts SET status='EXPIRED', finished_ms=? WHERE id=? AND status='STARTED'", now, att.id); return { status: 'EXPIRED', duplicate: false }; }
      const elapsed = (now - att.started_ms) / 1000; let res;
      if (att.kind === 'QUIZ') res = elapsed < (cfg.minSeconds || 0) ? { passed: false, score: 0, reason: 'TOO_FAST' } : C.quizGrade(cfg, att.seed, answers);
      else if (att.kind === 'GAME') res = C.gameGrade(cfg, att.seed, a.difficulty, { answers, moves, score, passed }, elapsed);
      else res = elapsed >= cfg.minViewSeconds ? { passed: true, score: 100, reason: null } : { passed: false, score: 0, reason: 'TOO_FAST' };
      if (!res.passed) { await run("UPDATE task_attempts SET status='FAILED', score=?, reason=?, finished_ms=? WHERE id=? AND status='STARTED'", res.score, res.reason, now, att.id); return { status: 'FAILED', score: res.score, reason: res.reason, duplicate: false }; }
      need(a.status === 'ACTIVE' && isOpen(a, now), 'INVALID_STATE', 'the activity is no longer open'); need((await countMine(a, actor.id, windowStart(cfg, now))) < a.per_member_limit, 'LIMIT_REACHED', 'you have already completed this the allowed number of times'); need((await countAll(a)) < a.max_total_rewards, 'LIMIT_REACHED', 'this activity has no places left');
      const sref = 'TS-' + crypto.randomBytes(6).toString('hex').toUpperCase(), sid = Number((await run("INSERT INTO task_submissions(ref,activity_id,member,status,note,idem_key,created_ms,reviewed_by,reviewed_ms) VALUES (?,?,?,'APPROVED',?,?,?,?,?)", sref, a.id, actor.id, 'attempt ' + att.ref, 'attempt:' + att.ref, now, 'SYSTEM:server', now)).lastInsertRowid);
      const rref = await reward({ id: sid, ref: sref, member: actor.id }, a, SYS);                                                                   // budget, daily limit and the ledger are checked here; a refusal rolls this whole step back and the attempt stays open
      await run("UPDATE task_attempts SET status='PASSED', score=?, finished_ms=?, reward_ref=? WHERE id=? AND status='STARTED'", res.score, now, rref, att.id);
      if (att.kind === 'QUIZ' && ['LEARNING', 'SKILL'].includes(a.category) && !(await get('SELECT 1 x FROM task_certificates WHERE member=? AND activity_id=?', actor.id, a.id))) await run('INSERT INTO task_certificates(ref,member,activity_id,title,score,issued_ms) VALUES (?,?,?,?,?,?)', 'CE-' + crypto.randomBytes(6).toString('hex').toUpperCase(), actor.id, a.id, a.title, res.score, now);
      await audit(actor, 'TASK_ATTEMPT_PASSED', att.ref, { activity: a.id, score: res.score }); return { status: 'PASSED', score: res.score, rewardRef: rref, points: a.reward_points, duplicate: false };
    });
  }
  const ACH = [['FIRST_GAME', 'GAME', 1], ['GAMES_10', 'GAME', 10], ['FIRST_QUIZ', 'LEARNING', 1], ['FIRST_SKILL', 'SKILL', 1], ['FIRST_KINDNESS', 'KINDNESS', 1], ['FIRST_COMMUNITY', 'COMMUNITY', 1], ['FIRST_AD', 'AD', 1]];
  async function myProgress(actor) {
    role(actor, 'MEMBER'); const by = {}; for (const r of await all("SELECT a.category, COUNT(*) c FROM task_submissions s JOIN task_activities a ON a.id=s.activity_id WHERE s.member=? AND s.status='APPROVED' GROUP BY a.category", actor.id)) by[r.category] = Number(r.c);
    const games = by.GAME || 0, certs = (await all('SELECT ref, title, score, issued_ms FROM task_certificates WHERE member=? ORDER BY id DESC LIMIT 100', actor.id)).map(c => ({ ref: c.ref, title: c.title, score: c.score, issuedMs: c.issued_ms }));
    const ach = ACH.filter(([, cat, n]) => (by[cat] || 0) >= n).map(x => x[0]); if (certs.length) ach.push('FIRST_CERTIFICATE'); if ((by.LEARNING || 0) + (by.SKILL || 0) >= 5) ach.push('LEARNER_5');
    return { level: 1 + Math.floor(games / 5), completed: by, achievements: ach, certificates: certs, certificateNote: 'A certificate of completion is issued by Givana. It is not an official qualification or accreditation.' };
  }
  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    const passed = (await get("SELECT COUNT(*) c FROM task_attempts WHERE status='PASSED'")).c, subs = (await get("SELECT COUNT(*) c FROM task_submissions WHERE idem_key LIKE 'attempt:%' AND status='APPROVED'")).c, paid = (await get("SELECT COUNT(*) c FROM task_attempts a JOIN task_rewards r ON r.ref=a.reward_ref WHERE a.status='PASSED'")).c;
    chk('Task attempts: every passed attempt has exactly one approved submission and one reward; nothing else was paid for playing', passed === subs && passed === paid);
    chk('Task certificates were issued only for passed learning or skill quizzes', (await get("SELECT COUNT(*) c FROM task_certificates c WHERE NOT EXISTS (SELECT 1 FROM task_attempts a WHERE a.member=c.member AND a.activity_id=c.activity_id AND a.kind='QUIZ' AND a.status='PASSED')")).c === 0);
  };
  return { start, finish, myProgress };
}
module.exports = { attachTaskPlay };
