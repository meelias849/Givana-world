'use strict';
// TASK CENTER, step T1 (owner approval 19 Dec 2026): the server core of Task Points. Six categories (Game rewards, Sponsored ads, Kindness challenges, Knowledge & learning, Community challenges, Skill development)
// share ONE activity registry and ONE reward engine. In T1 only EVIDENCE_REVIEW activities can go live (member submits evidence, an authorised reviewer approves); quizzes, games, ads and group challenges are built in
// later steps and are refused as "not open yet" until then. Everything is OFF until a Super Admin turns the module on, and an activity cannot go live without verified funding and a second approver.
// Money rules (never relaxed here): 1 Task Point = 1 ETB. Task Points are funded ONLY from a sponsor's prepaid budget (SPB:<sponsor>, filled by a verified payment) -> the activity budget TKB:<activity> -> OBLIG_TASK -> the member's
// wallet (category TASK). Never the 25% A-F pool, the 5% Referral Reserve, registration fees or monthly contributions. Unspent budget goes back to the sponsor's prepaid budget when an activity ends.
// The front end can never set a reward amount, a completion status or a funding status: every number is read from the server's own records. Task Points then follow the unified wallet like every other source.
const crypto = require('crypto');
const CATEGORIES = ['GAME', 'AD', 'KINDNESS', 'LEARNING', 'COMMUNITY', 'SKILL'];
const VERIFICATION = { GAME: ['SERVER_GAME'], AD: ['SPONSOR_AD'], KINDNESS: ['EVIDENCE_REVIEW'], LEARNING: ['SERVER_QUIZ', 'EVIDENCE_REVIEW'], COMMUNITY: ['COMMUNITY_TARGET', 'EVIDENCE_REVIEW'], SKILL: ['SERVER_QUIZ', 'EVIDENCE_REVIEW'] };
const C = require('./taskcontent');
const LIVE = ['EVIDENCE_REVIEW', 'SERVER_QUIZ', 'SERVER_GAME', 'SPONSOR_AD', 'COMMUNITY_TARGET'], EVIDENCE_TYPES = ['EVIDENCE_REVIEW', 'COMMUNITY_TARGET'], ATTEMPT_TYPES = ['SERVER_QUIZ', 'SERVER_GAME', 'SPONSOR_AD'];
const LANGS = ['am', 'en', 'fr', 'es', 'ar'];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS task_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task_activities (
  id TEXT PRIMARY KEY, category TEXT NOT NULL CHECK (category IN ('GAME','AD','KINDNESS','LEARNING','COMMUNITY','SKILL')),
  title TEXT NOT NULL, description TEXT, i18n TEXT, difficulty TEXT NOT NULL CHECK (difficulty IN ('EASY','MEDIUM','HARD')),
  verification TEXT NOT NULL CHECK (verification IN ('EVIDENCE_REVIEW','SERVER_QUIZ','SERVER_GAME','SPONSOR_AD','COMMUNITY_TARGET')),
  sponsor_id TEXT NOT NULL, reward_points INTEGER NOT NULL CHECK (reward_points > 0), evidence_required INTEGER NOT NULL CHECK (evidence_required IN (0,1)),
  per_member_limit INTEGER NOT NULL CHECK (per_member_limit >= 1), max_total_rewards INTEGER NOT NULL CHECK (max_total_rewards >= 1), starts_ms INTEGER, ends_ms INTEGER,
  status TEXT NOT NULL CHECK (status IN ('DRAFT','PENDING_APPROVAL','ACTIVE','SUSPENDED','ENDED','REJECTED')),
  funded_points INTEGER NOT NULL DEFAULT 0 CHECK (funded_points >= 0), spent_points INTEGER NOT NULL DEFAULT 0 CHECK (spent_points >= 0),
  created_by TEXT NOT NULL, approved_by TEXT, decided_ms INTEGER, note TEXT, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_task_activities_status ON task_activities(status, category);
CREATE TABLE IF NOT EXISTS task_budget_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, activity_id TEXT NOT NULL REFERENCES task_activities(id), kind TEXT NOT NULL CHECK (kind IN ('FUND','RETURN','REWARD')),
  points INTEGER NOT NULL CHECK (points > 0), ref TEXT, idem_key TEXT NOT NULL UNIQUE
);
CREATE TRIGGER IF NOT EXISTS task_budget_log_no_update BEFORE UPDATE ON task_budget_log BEGIN SELECT RAISE(ABORT,'task budget log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS task_budget_log_no_delete BEFORE DELETE ON task_budget_log BEGIN SELECT RAISE(ABORT,'task budget log is append-only'); END;
CREATE TABLE IF NOT EXISTS task_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, activity_id TEXT NOT NULL REFERENCES task_activities(id), member TEXT NOT NULL REFERENCES members(member),
  status TEXT NOT NULL CHECK (status IN ('SUBMITTED','APPROVED','REJECTED')), note TEXT, idem_key TEXT NOT NULL, created_ms INTEGER NOT NULL,
  reviewed_by TEXT, reviewed_ms INTEGER, review_note TEXT, UNIQUE (member, idem_key)
);
CREATE INDEX IF NOT EXISTS ix_task_submissions_activity ON task_submissions(activity_id, member);
CREATE TABLE IF NOT EXISTS task_submission_evidence (
  submission_id INTEGER NOT NULL REFERENCES task_submissions(id), evidence_id TEXT NOT NULL UNIQUE REFERENCES evidence(id), sha256 TEXT NOT NULL, PRIMARY KEY (submission_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS ix_task_submission_evidence_sha ON task_submission_evidence(sha256);
CREATE TABLE IF NOT EXISTS task_rewards (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, activity_id TEXT NOT NULL REFERENCES task_activities(id), submission_id INTEGER NOT NULL UNIQUE REFERENCES task_submissions(id),
  member TEXT NOT NULL REFERENCES members(member), points INTEGER NOT NULL CHECK (points > 0), created_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_task_rewards_member ON task_rewards(member, created_ms);
CREATE TRIGGER IF NOT EXISTS task_rewards_no_update BEFORE UPDATE ON task_rewards BEGIN SELECT RAISE(ABORT,'task rewards are append-only'); END;
CREATE TRIGGER IF NOT EXISTS task_rewards_no_delete BEFORE DELETE ON task_rewards BEGIN SELECT RAISE(ABORT,'task rewards are append-only'); END;
CREATE TABLE IF NOT EXISTS task_activity_config (activity_id TEXT PRIMARY KEY REFERENCES task_activities(id), config TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, activity_id TEXT NOT NULL REFERENCES task_activities(id), member TEXT NOT NULL REFERENCES members(member),
  kind TEXT NOT NULL CHECK (kind IN ('QUIZ','GAME','AD')), seed BIGINT NOT NULL, started_ms INTEGER NOT NULL, deadline_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('STARTED','PASSED','FAILED','EXPIRED')), score INTEGER, reason TEXT, finished_ms INTEGER, reward_ref TEXT, idem_key TEXT NOT NULL, UNIQUE (member, idem_key)
);
CREATE INDEX IF NOT EXISTS ix_task_attempts_member ON task_attempts(member, activity_id, started_ms);
CREATE TABLE IF NOT EXISTS task_certificates (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, member TEXT NOT NULL REFERENCES members(member), activity_id TEXT NOT NULL REFERENCES task_activities(id),
  title TEXT NOT NULL, score INTEGER NOT NULL, issued_ms INTEGER NOT NULL, UNIQUE (member, activity_id)
);
CREATE TRIGGER IF NOT EXISTS task_certificates_no_update BEFORE UPDATE ON task_certificates BEGIN SELECT RAISE(ABORT,'certificates are append-only'); END;
CREATE TRIGGER IF NOT EXISTS task_certificates_no_delete BEFORE DELETE ON task_certificates BEGIN SELECT RAISE(ABORT,'certificates are append-only'); END;
`;

async function attachTasks(engine, wallet) {
  const { get, all, run, tx, err, clock, audit, actorId, post } = engine, F = engine.foundation, PV = 100;   // 1 point = 1 ETB = 100 minor
  await engine.db.exec(SCHEMA);
  await F.registerAccount({ code: 'OBLIG_TASK', label: 'Task Points liability: sponsor-funded cash set aside for every Task Point issued (never income)', grp: 'REWARD_ACCOUNT', kind: 'OBLIGATION', mayGoNegative: 0 });
  await wallet.registerCategory({ code: 'TASK', label: 'Task points', transferable: 0, spendable: 0 });
  await run("INSERT OR IGNORE INTO task_config(key,value) VALUES ('enabled','false')"); await run("INSERT OR IGNORE INTO task_config(key,value) VALUES ('member_daily_points','null')");
  const SPB = id => 'SPB:' + id, TKB = id => 'TKB:' + id;
  const need = (c, code, msg) => { if (!c) throw err(code, msg); };
  const role = (a, ...r) => need(a && r.includes(a.role), 'FORBIDDEN', 'your role cannot do this');
  const key = k => need(typeof k === 'string' && k.length >= 8 && k.length <= 100, 'BAD_REQUEST', 'idemKey of 8 to 100 characters required');
  const text = (v, min, max, what) => { need(typeof v === 'string' && v.trim().length >= min && v.trim().length <= max, 'BAD_REQUEST', `${what} must be ${min} to ${max} characters`); return v.trim(); };
  const int = (v, min, max, what) => { need(Number.isSafeInteger(v) && v >= min && v <= max, 'BAD_REQUEST', `${what} must be a whole number from ${min} to ${max}`); return v; };
  const cfg = async k => JSON.parse((await get('SELECT value FROM task_config WHERE key=?', k)).value);
  const enabled = async () => (await cfg('enabled')) === true;
  const dayStart = ms => ms - (ms % 86400000), weekStart = ms => dayStart(ms) - ((new Date(ms).getUTCDay() + 6) % 7) * 86400000;
  const getCfg = async id => { const r = await get('SELECT config FROM task_activity_config WHERE activity_id=?', String(id)); return r ? JSON.parse(r.config) : { period: 'ONCE' }; };    // activities made before configurations existed behave as ONCE
  const windowStart = (cfg, now) => cfg.period === 'DAILY' ? dayStart(now) : cfg.period === 'WEEKLY' ? weekStart(now) : 0;
  const load = async id => { const a = await get('SELECT * FROM task_activities WHERE id=?', String(id)); need(a, 'NOT_FOUND', 'activity'); return a; };
  const i18nOk = v => { if (v == null) return null; need(v && typeof v === 'object' && !Array.isArray(v), 'BAD_REQUEST', 'i18n must be an object'); const out = {};
    for (const [l, t] of Object.entries(v)) { need(LANGS.includes(l), 'BAD_REQUEST', 'unsupported language ' + l); out[l] = { title: text(t && t.title, 3, 120, 'translated title'), description: t && t.description ? text(t.description, 1, 2000, 'translated description') : '' }; } return JSON.stringify(out); };
  const view = (a, lang) => { let t = {}; try { t = (a.i18n && JSON.parse(a.i18n)[lang]) || {}; } catch (e) { t = {}; }
    return { id: a.id, category: a.category, title: t.title || a.title, description: t.description || a.description, difficulty: a.difficulty, verification: a.verification, rewardPoints: a.reward_points, evidenceRequired: !!a.evidence_required, perMemberLimit: a.per_member_limit, maxTotalRewards: a.max_total_rewards, startsMs: a.starts_ms, endsMs: a.ends_ms, status: a.status, sponsorId: a.sponsor_id, fundedPoints: a.funded_points, spentPoints: a.spent_points, remainingPoints: a.funded_points - a.spent_points }; };
  const setStatus = async (a, from, to, actor, note) => { const u = await run('UPDATE task_activities SET status=?, updated_ms=?, decided_ms=?, approved_by=CASE WHEN ?=? THEN ? ELSE approved_by END, note=COALESCE(?,note) WHERE id=? AND status IN (' + from.map(() => '?').join(',') + ')', to, clock(), clock(), to, 'ACTIVE', actorId(actor), note || null, a.id, ...from); need(u.changes === 1, 'INVALID_STATE', 'the activity changed while you were working on it'); };

  // ---------- activities ----------
  async function createActivity(d, actor) { return await tx(async () => await createActivityIn(d, actor)); }
  async function createActivityIn(d, actor) {
    role(actor, 'ADMIN', 'SUPER_ADMIN'); const title = text(d.title, 3, 120, 'title');
    need(CATEGORIES.includes(d.category), 'BAD_REQUEST', 'category must be one of ' + CATEGORIES.join(', '));
    need((VERIFICATION[d.category]).includes(d.verification), 'BAD_REQUEST', `verification for ${d.category} must be one of ${VERIFICATION[d.category].join(', ')}`);
    need(['EASY', 'MEDIUM', 'HARD'].includes(d.difficulty || 'EASY'), 'BAD_REQUEST', 'difficulty must be EASY, MEDIUM or HARD'); need(d.sponsorId && typeof d.sponsorId === 'string', 'BAD_REQUEST', 'the funding sponsor is required');
    const pts = int(d.rewardPoints, 1, 1e6, 'rewardPoints'), per = int(d.perMemberLimit == null ? 1 : d.perMemberLimit, 1, 1000, 'perMemberLimit'), tot = int(d.maxTotalRewards, 1, 1e7, 'maxTotalRewards');
    for (const t of [d.startsMs, d.endsMs]) need(t == null || Number.isSafeInteger(t), 'BAD_REQUEST', 'dates must be millisecond timestamps'); need(d.startsMs == null || d.endsMs == null || d.endsMs > d.startsMs, 'BAD_REQUEST', 'the end must be after the start');
    const cfgN = C.validateConfig(d.verification, d.config, err), ev = ATTEMPT_TYPES.includes(d.verification) ? 0 : (d.evidenceRequired === undefined ? 1 : (d.evidenceRequired ? 1 : 0)); if (d.verification === 'EVIDENCE_REVIEW' && d.category !== 'COMMUNITY') need(ev === 1, 'BAD_REQUEST', 'an evidence-reviewed activity must require evidence');
    const i18n = i18nOk(d.i18n), id = 'TA-' + crypto.randomBytes(6).toString('hex').toUpperCase(), now = clock();
    await run("INSERT INTO task_activities(id,category,title,description,i18n,difficulty,verification,sponsor_id,reward_points,evidence_required,per_member_limit,max_total_rewards,starts_ms,ends_ms,status,created_by,created_ms,updated_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'DRAFT',?,?,?)",
      id, d.category, title, d.description ? text(d.description, 1, 2000, 'description') : null, i18n, d.difficulty || 'EASY', d.verification, d.sponsorId, pts, ev, per, tot, d.startsMs || null, d.endsMs || null, actorId(actor), now, now);
    await run('INSERT INTO task_activity_config(activity_id,config) VALUES (?,?)', id, JSON.stringify(cfgN));
    await audit(actor, 'TASK_ACTIVITY_CREATED', id, { category: d.category, rewardPoints: pts, sponsor: d.sponsorId, verification: d.verification }); return view(await load(id));
  }
  async function editActivity(id, d, actor) {      // only while DRAFT; the reward, limits and text are fixed once it is submitted for approval
    role(actor, 'ADMIN', 'SUPER_ADMIN'); return await tx(async () => { const a = await load(id); need(a.status === 'DRAFT', 'INVALID_STATE', 'only a draft can be edited');
      const t = d.title === undefined ? a.title : text(d.title, 3, 120, 'title'), pts = d.rewardPoints === undefined ? a.reward_points : int(d.rewardPoints, 1, 1e6, 'rewardPoints'), per = d.perMemberLimit === undefined ? a.per_member_limit : int(d.perMemberLimit, 1, 1000, 'perMemberLimit'), tot = d.maxTotalRewards === undefined ? a.max_total_rewards : int(d.maxTotalRewards, 1, 1e7, 'maxTotalRewards');
      const desc = d.description === undefined ? a.description : text(d.description, 1, 2000, 'description'), i18n = d.i18n === undefined ? a.i18n : i18nOk(d.i18n), sm = d.startsMs === undefined ? a.starts_ms : d.startsMs, em = d.endsMs === undefined ? a.ends_ms : d.endsMs;
      need((sm == null || Number.isSafeInteger(sm)) && (em == null || Number.isSafeInteger(em)) && (sm == null || em == null || em > sm), 'BAD_REQUEST', 'the end must be after the start');
      if (d.config !== undefined) { const c2 = JSON.stringify(C.validateConfig(a.verification, d.config, err)); if ((await get('SELECT 1 x FROM task_activity_config WHERE activity_id=?', a.id))) await run('UPDATE task_activity_config SET config=? WHERE activity_id=?', c2, a.id); else await run('INSERT INTO task_activity_config(activity_id,config) VALUES (?,?)', a.id, c2); }
      await run('UPDATE task_activities SET title=?, description=?, i18n=?, reward_points=?, per_member_limit=?, max_total_rewards=?, starts_ms=?, ends_ms=?, updated_ms=? WHERE id=? AND status=?', t, desc, i18n, pts, per, tot, sm, em, clock(), a.id, 'DRAFT');
      await audit(actor, 'TASK_ACTIVITY_EDITED', a.id, { rewardPoints: pts }); return view(await load(id)); });
  }
  async function submitForApproval(id, actor) { role(actor, 'ADMIN', 'SUPER_ADMIN'); return await tx(async () => { const a = await load(id); need(a.created_by === actorId(actor) || actor.role === 'SUPER_ADMIN', 'FORBIDDEN', 'only the creator or a Super Admin can submit it'); await setStatus(a, ['DRAFT'], 'PENDING_APPROVAL', actor); await audit(actor, 'TASK_ACTIVITY_SUBMITTED', a.id); return view(await load(id)); }); }
  async function approveActivity(id, actor) {       // a DIFFERENT Super Admin, verified funding, a configured daily limit and a T1-capable verification type
    role(actor, 'SUPER_ADMIN'); return await tx(async () => { const a = await load(id); need(a.status === 'PENDING_APPROVAL', 'INVALID_STATE', 'the activity is not waiting for approval');
      need(a.created_by !== actorId(actor), 'SEPARATION_OF_DUTIES', 'a different Super Admin must approve an activity');
      need(LIVE.includes(a.verification), 'NOT_AVAILABLE_YET', 'this verification type cannot go live');
      need(a.funded_points - a.spent_points >= a.reward_points, 'NOT_FUNDED', 'the sponsor must fund at least one reward from a verified prepaid budget first');
      need((await cfg('member_daily_points')) != null, 'NOT_CONFIGURED', 'set the daily Task Points limit per member first'); need(a.ends_ms == null || a.ends_ms > clock(), 'BAD_REQUEST', 'the activity has already ended');
      await setStatus(a, ['PENDING_APPROVAL'], 'ACTIVE', actor); await audit(actor, 'TASK_ACTIVITY_APPROVED', a.id); return view(await load(id)); });
  }
  async function rejectActivity(id, note, actor) { role(actor, 'SUPER_ADMIN'); return await tx(async () => { const a = await load(id); need(a.status === 'PENDING_APPROVAL', 'INVALID_STATE', 'the activity is not waiting for approval'); await setStatus(a, ['PENDING_APPROVAL'], 'REJECTED', actor, text(note, 3, 500, 'reason')); await audit(actor, 'TASK_ACTIVITY_REJECTED', a.id); return view(await load(id)); }); }
  async function suspendActivity(id, actor) { role(actor, 'ADMIN', 'SUPER_ADMIN'); return await tx(async () => { const a = await load(id); await setStatus(a, ['ACTIVE'], 'SUSPENDED', actor); await audit(actor, 'TASK_ACTIVITY_SUSPENDED', a.id); return view(await load(id)); }); }
  async function resumeActivity(id, actor) { role(actor, 'SUPER_ADMIN'); return await tx(async () => { const a = await load(id); await setStatus(a, ['SUSPENDED'], 'ACTIVE', actor); await audit(actor, 'TASK_ACTIVITY_RESUMED', a.id); return view(await load(id)); }); }
  async function endActivity(id, actor) {           // unspent budget goes back to the sponsor's own prepaid budget (internal; no cash leaves)
    role(actor, 'ADMIN', 'SUPER_ADMIN'); return await tx(async () => { const a = await load(id); await setStatus(a, ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'SUSPENDED', 'REJECTED'], 'ENDED', actor);
      const left = a.funded_points - a.spent_points; if (left > 0) { await post('task-return:' + a.id, 'TASK_BUDGET_RETURNED', [{ account: TKB(a.id), amount: -left * PV }, { account: SPB(a.sponsor_id), amount: left * PV }], { txnType: 'TASK_BUDGET_RETURNED', meta: { activity: a.id } });
        await run("INSERT INTO task_budget_log(ts_ms,activity_id,kind,points,ref,idem_key) VALUES (?,?,?,?,?,?)", clock(), a.id, 'RETURN', left, a.id, 'tb-return:' + a.id); await run('UPDATE task_activities SET funded_points=spent_points WHERE id=?', a.id); }
      await audit(actor, 'TASK_ACTIVITY_ENDED', a.id, { returnedPoints: left }); return view(await load(id)); });
  }
  async function fundActivity({ activityId, points, idemKey }, actor) {   // the sponsor moves points from its own VERIFIED prepaid budget into the activity budget
    role(actor, 'SPONSOR'); key(idemKey); int(points, 1, 1e8, 'points');
    return await tx(async () => { const a = await load(activityId); need(a.sponsor_id === actor.id, 'FORBIDDEN', 'only the funding sponsor can fund this activity'); need(['DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'SUSPENDED'].includes(a.status), 'INVALID_STATE', 'this activity cannot receive funding now');
      const dup = await get('SELECT * FROM task_budget_log WHERE idem_key=?', 'tb-fund:' + a.id + ':' + idemKey); if (dup) { need(dup.points === points, 'IDEMPOTENCY_CONFLICT', 'this key was already used for a different amount'); return { ...view(a), duplicate: true }; }
      await F.registerAccount({ code: TKB(a.id), label: 'Budget allocated to Task activity ' + a.id + ' (a liability, never income)', grp: 'SPONSOR', kind: 'LIABILITY', mayGoNegative: 0 });
      const bal = await get('SELECT balance_minor b FROM ledger_balances WHERE account=?', SPB(actor.id)); need(bal && bal.b >= points * PV, 'INSUFFICIENT_BUDGET', 'your verified prepaid budget is too small');
      await post('task-fund:' + a.id + ':' + idemKey, 'TASK_BUDGET_FUNDED', [{ account: SPB(actor.id), amount: -points * PV }, { account: TKB(a.id), amount: points * PV }], { txnType: 'TASK_BUDGET_FUNDED', meta: { activity: a.id, sponsor: actor.id } });
      await run('INSERT INTO task_budget_log(ts_ms,activity_id,kind,points,ref,idem_key) VALUES (?,?,?,?,?,?)', clock(), a.id, 'FUND', points, idemKey, 'tb-fund:' + a.id + ':' + idemKey); await run('UPDATE task_activities SET funded_points=funded_points+?, updated_ms=? WHERE id=?', points, clock(), a.id);
      await audit(actor, 'TASK_ACTIVITY_FUNDED', a.id, { points }); return { ...view(await load(a.id)), duplicate: false }; });
  }

  // ---------- the member side ----------
  const isOpen = (a, now) => a.status === 'ACTIVE' && (a.starts_ms == null || a.starts_ms <= now) && (a.ends_ms == null || a.ends_ms > now);
  const countMine = async (a, member, since) => (await get("SELECT COUNT(*) c FROM task_submissions WHERE activity_id=? AND member=? AND status IN ('SUBMITTED','APPROVED') AND created_ms>=?", a.id, member, since)).c;
  const countAll = async a => (await get("SELECT COUNT(*) c FROM task_submissions WHERE activity_id=? AND status IN ('SUBMITTED','APPROVED')", a.id)).c;
  async function progress(a, cfg, member) {   // team progress of a community challenge: everything counted from the server's own rows
    const ap = (await get("SELECT COUNT(*) c FROM task_submissions WHERE activity_id=? AND status='APPROVED'", a.id)).c, pend = (await get("SELECT COUNT(*) c FROM task_submissions WHERE activity_id=? AND status='SUBMITTED'", a.id)).c, mine = (await get("SELECT COUNT(*) c FROM task_submissions WHERE activity_id=? AND member=? AND status='APPROVED'", a.id, member)).c;
    const paid = (await get('SELECT COALESCE(SUM(points),0) s FROM task_rewards WHERE activity_id=?', a.id)).s, share = (await get('SELECT COALESCE(SUM(points),0) s FROM task_rewards WHERE activity_id=? AND member=?', a.id, member)).s;
    return { targetUnits: cfg.targetUnits, unitLabel: cfg.unitLabel || '', approvedUnits: ap, pendingUnits: pend, yourUnits: mine, completed: ap >= cfg.targetUnits, poolPoints: a.reward_points, distributedPoints: paid, yourShare: share, contributors: (await get("SELECT COUNT(DISTINCT member) c FROM task_submissions WHERE activity_id=? AND status='APPROVED'", a.id)).c }; }
  async function listActivities(actor, { category, lang } = {}) {
    role(actor, 'MEMBER'); if (!(await enabled())) return { enabled: false, activities: [] }; const now = clock(); need(category == null || CATEGORIES.includes(category), 'BAD_REQUEST', 'unknown category');
    const rows = await all("SELECT * FROM task_activities WHERE status='ACTIVE' AND (CAST(? AS TEXT) IS NULL OR category=?) ORDER BY created_ms DESC", category || null, category || null), out = [], lg = LANGS.includes(lang) ? lang : 'en';
    for (const a of rows) { const community = a.verification === 'COMMUNITY_TARGET'; if (!isOpen(a, now)) continue; const cfg = await getCfg(a.id), prog = community ? await progress(a, cfg, actor.id) : null;
      if (!community && a.funded_points - a.spent_points < a.reward_points) continue; if (community && !prog.completed && a.funded_points - a.spent_points < a.reward_points) continue;
      const mine = await countMine(a, actor.id, windowStart(cfg, now)), total = await countAll(a), room = community ? total < cfg.targetUnits : total < a.max_total_rewards, ok = mine < a.per_member_limit && room && (!community || !prog.completed);
      out.push({ ...view(a, lg), sponsorId: undefined, fundedPoints: undefined, spentPoints: undefined, remainingPoints: undefined, config: C.publicConfig(a.verification, cfg, lg), progress: prog,
        canSubmit: EVIDENCE_TYPES.includes(a.verification) && ok, canStart: ATTEMPT_TYPES.includes(a.verification) && ok, yourSubmissions: mine }); }
    return { enabled: true, activities: out };
  }
  async function submit({ activityId, evidenceIds, note, idemKey }, actor) {
    role(actor, 'MEMBER'); key(idemKey); need(await enabled(), 'FEATURE_DISABLED', 'the Task Center is not open yet');
    const dup = await get('SELECT * FROM task_submissions WHERE member=? AND idem_key=?', actor.id, idemKey); if (dup) { need(dup.activity_id === String(activityId), 'IDEM_CONFLICT', 'that key was already used for a different submission'); return { ref: dup.ref, status: dup.status, duplicate: true }; }
    return await tx(async () => { const a = await load(activityId); need(isOpen(a, clock()), 'NOT_OPEN', 'this activity is not open'); need(EVIDENCE_TYPES.includes(a.verification), 'NOT_AVAILABLE_YET', 'this activity is played in the app; it is not sent as evidence'); const cfg = await getCfg(a.id), community = a.verification === 'COMMUNITY_TARGET';
      const m = await get('SELECT status FROM members WHERE member=?', actor.id); need(m && m.status === 'ACTIVE', 'FORBIDDEN', 'your account cannot take part');
      need((await countMine(a, actor.id, windowStart(cfg, clock()))) < a.per_member_limit, 'LIMIT_REACHED', 'you have already taken part the allowed number of times');
      need((await countAll(a)) < (community ? cfg.targetUnits : a.max_total_rewards), 'LIMIT_REACHED', community ? 'the team target is already covered' : 'this activity has no places left'); need(a.funded_points - a.spent_points >= a.reward_points, 'BUDGET_EXHAUSTED', 'this activity has no budget left');
      const ids = Array.isArray(evidenceIds) ? [...new Set(evidenceIds.map(String))] : []; need(ids.length <= 5, 'BAD_REQUEST', 'at most 5 files'); if (a.evidence_required) need(ids.length >= 1, 'EVIDENCE_REQUIRED', 'evidence (a photo or a PDF) is required'); const files = [];
      for (const eid of ids) { const e = await get('SELECT id, owner_member, kind, sha256 FROM evidence WHERE id=?', eid); need(e && e.kind === 'TASK' && e.owner_member === actor.id, 'BAD_EVIDENCE', 'every file must be your own uploaded Task evidence');
        need(!(await get('SELECT 1 x FROM task_submission_evidence WHERE evidence_id=? OR sha256=?', eid, e.sha256)), 'DUPLICATE_EVIDENCE', 'this file was already used for a submission'); files.push(e); }
      const ref = 'TS-' + crypto.randomBytes(6).toString('hex').toUpperCase(), id = Number((await run("INSERT INTO task_submissions(ref,activity_id,member,status,note,idem_key,created_ms) VALUES (?,?,?,'SUBMITTED',?,?,?)", ref, a.id, actor.id, note ? text(note, 1, 1000, 'note') : null, idemKey, clock())).lastInsertRowid);
      for (const e of files) await run('INSERT INTO task_submission_evidence(submission_id,evidence_id,sha256) VALUES (?,?,?)', id, e.id, e.sha256);
      await audit(actor, 'TASK_SUBMITTED', ref, { activity: a.id, files: files.length }); return { ref, status: 'SUBMITTED', duplicate: false }; });
  }
  async function mySubmissions(actor) { role(actor, 'MEMBER'); return (await all('SELECT s.ref, s.status, s.created_ms, s.review_note, a.id activity_id, a.title, a.category FROM task_submissions s JOIN task_activities a ON a.id=s.activity_id WHERE s.member=? ORDER BY s.id DESC LIMIT 200', actor.id)).map(r => ({ ref: r.ref, status: r.status, createdMs: r.created_ms, reviewNote: r.review_note, activityId: r.activity_id, title: r.title, category: r.category })); }   // column names stay snake_case in SQL (PostgreSQL folds unquoted aliases to lower case) and are mapped here
  async function history(actor) { role(actor, 'MEMBER'); const rows = (await all('SELECT r.ref, r.points, r.created_ms, a.id activity_id, a.title, a.category, a.sponsor_id, s.ref submission_ref FROM task_rewards r JOIN task_activities a ON a.id=r.activity_id JOIN task_submissions s ON s.id=r.submission_id WHERE r.member=? ORDER BY r.id DESC LIMIT 200', actor.id)).map(r => ({ ref: r.ref, points: r.points, createdMs: r.created_ms, activityId: r.activity_id, title: r.title, category: r.category, sponsorId: r.sponsor_id, submissionRef: r.submission_ref }));
    return { earnedPoints: rows.reduce((n, r) => n + r.points, 0), rewards: rows, walletBalance: await wallet.balance(actor.id, 'TASK') }; }

  // ---------- review and the ONE reward engine ----------
  async function reward(sub, a, reviewer, o = {}) {          // runs inside the reviewer's transaction; every figure comes from the server's own rows
    const now = clock(), cap = await cfg('member_daily_points'), amt = o.amount || a.reward_points; need(cap != null, 'NOT_CONFIGURED', 'the daily Task Points limit per member is not set');
    const today = (await get('SELECT COALESCE(SUM(points),0) s FROM task_rewards WHERE member=? AND created_ms>=?', sub.member, dayStart(now))).s; need(o.noDailyCap || today + amt <= cap, 'DAILY_LIMIT', 'this member reached the daily Task Points limit; try again tomorrow');
    need(a.funded_points - a.spent_points >= amt, 'BUDGET_EXHAUSTED', 'the activity budget is used up'); const bal = await get('SELECT balance_minor b FROM ledger_balances WHERE account=?', TKB(a.id)); need(bal && bal.b >= amt * PV, 'NOT_FUNDED', 'the verified budget of this activity is too small');
    const ref = 'TR-' + crypto.randomBytes(6).toString('hex').toUpperCase();
    await post('task-reward:' + ref, 'TASK_REWARD', [{ account: TKB(a.id), amount: -amt * PV }, { account: 'OBLIG_TASK', amount: amt * PV }], { member: sub.member, txnType: 'TASK_REWARD', meta: { ref, activity: a.id, submission: sub.ref } });
    await wallet.credit({ member: sub.member, category: 'TASK', amount: amt, type: 'TASK_REWARD', ref, idemKey: 'task-reward:' + ref });
    await run('INSERT INTO task_rewards(ref,activity_id,submission_id,member,points,created_ms) VALUES (?,?,?,?,?,?)', ref, a.id, sub.id, sub.member, amt, now);
    await run("INSERT INTO task_budget_log(ts_ms,activity_id,kind,points,ref,idem_key) VALUES (?,?,?,?,?,?)", now, a.id, 'REWARD', amt, ref, 'tb-reward:' + ref); await run('UPDATE task_activities SET spent_points=spent_points+?, updated_ms=? WHERE id=?', amt, now, a.id);
    await audit(reviewer, 'TASK_REWARD', ref, { member: sub.member, activity: a.id, points: amt }); return ref;
  }
  // A community challenge pays when the team target is reached: the pool is shared by approved contributions (floor; the small remainder stays in the activity budget and returns to the sponsor when it ends).
  async function distributeIfDone(a, actor) {
    const cfg = await getCfg(a.id), rows = await all("SELECT member, COUNT(*) u, MAX(id) last_id FROM task_submissions WHERE activity_id=? AND status='APPROVED' GROUP BY member ORDER BY member", a.id), total = rows.reduce((n, r) => n + Number(r.u), 0);
    if (total < cfg.targetUnits || (await get('SELECT 1 x FROM task_rewards WHERE activity_id=?', a.id))) return null; let first = null;
    for (const r of rows) { const share = Math.floor(a.reward_points * Number(r.u) / total); if (share < 1) continue; const sub = await get('SELECT * FROM task_submissions WHERE id=?', Number(r.last_id)); const ref = await reward(sub, a, actor, { amount: share, noDailyCap: true }); first = first || ref; }
    await audit(actor, 'TASK_COMMUNITY_COMPLETED', a.id, { units: total, pool: a.reward_points }); return first;
  }
  async function reviewSubmission({ id, decision, note }, actor) {
    role(actor, 'ADMIN', 'SUPER_ADMIN'); need(['APPROVE', 'REJECT'].includes(decision), 'BAD_REQUEST', 'decision must be APPROVE or REJECT'); need(await enabled(), 'FEATURE_DISABLED', 'the Task Center is switched off');
    return await tx(async () => { const s = await get('SELECT * FROM task_submissions WHERE id=?', Number(id)); need(s, 'NOT_FOUND', 'submission'); need(s.status === 'SUBMITTED', 'INVALID_STATE', 'this submission was already reviewed'); need(s.member !== actor.id, 'SEPARATION_OF_DUTIES', 'you cannot review your own submission');
      const a = await load(s.activity_id); need(a.status === 'ACTIVE', 'INVALID_STATE', 'the activity is not active; reopen it before reviewing'); const rn = decision === 'REJECT' ? text(note, 3, 500, 'reason') : (note ? text(note, 1, 500, 'note') : null);
      const u = await run('UPDATE task_submissions SET status=?, reviewed_by=?, reviewed_ms=?, review_note=? WHERE id=? AND status=?', decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', actorId(actor), clock(), rn, s.id, 'SUBMITTED'); need(u.changes === 1, 'INVALID_STATE', 'this submission was already reviewed');
      let rref = null; if (decision === 'APPROVE') rref = a.verification === 'COMMUNITY_TARGET' ? await distributeIfDone(a, actor) : await reward(s, a, actor); await audit(actor, decision === 'APPROVE' ? 'TASK_APPROVED' : 'TASK_REJECTED', s.ref, { activity: a.id }); return { ref: s.ref, status: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', rewardRef: rref }; });
  }
  async function queue(actor, { status } = {}) { role(actor, 'ADMIN', 'SUPER_ADMIN'); const st = status || 'SUBMITTED'; need(['SUBMITTED', 'APPROVED', 'REJECTED'].includes(st), 'BAD_REQUEST', 'unknown status');
    const rows = (await all("SELECT s.id, s.ref, s.status, s.note, s.created_ms, s.member, a.id activity_id, a.title, a.category, a.reward_points FROM task_submissions s JOIN task_activities a ON a.id=s.activity_id WHERE s.status=? ORDER BY s.id LIMIT 200", st)).map(r => ({ id: r.id, ref: r.ref, status: r.status, note: r.note, createdMs: r.created_ms, member: r.member, activityId: r.activity_id, title: r.title, category: r.category, rewardPoints: r.reward_points }));
    for (const r of rows) r.evidenceIds = (await all('SELECT evidence_id FROM task_submission_evidence WHERE submission_id=? ORDER BY evidence_id', r.id)).map(x => x.evidence_id); return rows; }
  async function adminActivities(actor) { role(actor, 'ADMIN', 'SUPER_ADMIN'); const out = []; for (const a of await all('SELECT * FROM task_activities ORDER BY created_ms DESC LIMIT 500')) out.push({ ...view(a), config: await getCfg(a.id) }); return out; }
  async function sponsorActivities(actor) { role(actor, 'SPONSOR'); return (await all('SELECT * FROM task_activities WHERE sponsor_id=? ORDER BY created_ms DESC LIMIT 500', actor.id)).map(a => view(a)); }
  async function report(actor) {
    role(actor, 'ADMIN', 'SUPER_ADMIN'); const cats = (await all('SELECT category, COUNT(*) activities, COALESCE(SUM(funded_points),0) funded_points, COALESCE(SUM(spent_points),0) distributed_points FROM task_activities GROUP BY category')).map(r => ({ category: r.category, activities: Number(r.activities), fundedPoints: Number(r.funded_points), distributedPoints: Number(r.distributed_points) }));
    const rw = await get('SELECT COUNT(*) n, COUNT(DISTINCT member) members, COALESCE(SUM(points),0) pts FROM task_rewards'), pend = (await get("SELECT COUNT(*) c FROM task_submissions WHERE status='SUBMITTED'")).c;
    return { enabled: await enabled(), memberDailyPoints: await cfg('member_daily_points'), categories: cats, rewards: rw.n, membersRewarded: rw.members, pointsDistributed: rw.pts, pendingSubmissions: pend, taskLiabilityMinor: await engine.balance('OBLIG_TASK') };
  }
  async function configure(d, actor) { role(actor, 'SUPER_ADMIN'); const old = { enabled: await enabled(), memberDailyPoints: await cfg('member_daily_points') };
    if (d.enabled !== undefined) need(typeof d.enabled === 'boolean', 'BAD_CONFIG', 'enabled must be true or false'); if (d.memberDailyPoints !== undefined) int(d.memberDailyPoints, 1, 1e6, 'memberDailyPoints');
    return await tx(async () => { if (d.memberDailyPoints !== undefined) await run("UPDATE task_config SET value=? WHERE key='member_daily_points'", JSON.stringify(d.memberDailyPoints));
      if (d.enabled !== undefined) { if (d.enabled) need((d.memberDailyPoints !== undefined ? d.memberDailyPoints : old.memberDailyPoints) != null, 'NOT_CONFIGURED', 'set the daily Task Points limit per member before switching on'); await run("UPDATE task_config SET value=? WHERE key='enabled'", JSON.stringify(d.enabled)); }
      await audit(actor, 'TASK_CONFIG_CHANGED', null, { old, now: d }); return { enabled: await enabled(), memberDailyPoints: await cfg('member_daily_points') }; }); }
  async function settings(actor) { role(actor, 'ADMIN', 'SUPER_ADMIN'); return { enabled: await enabled(), memberDailyPoints: await cfg('member_daily_points') }; }
  engine.tasks = { enabled };

  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    const sum = async k => (await get('SELECT COALESCE(SUM(points),0) s FROM task_budget_log WHERE kind=?', k)).s, held = (await get("SELECT COALESCE(SUM(balance_minor),0) s FROM ledger_balances WHERE account LIKE 'TKB:%'")).s;
    chk('Task budgets: the activity budget accounts hold exactly the points funded, minus the points returned and rewarded', held === (await sum('FUND') - await sum('RETURN') - await sum('REWARD')) * PV);
    const rewards = (await get('SELECT COALESCE(SUM(points),0) s FROM task_rewards')).s, issued = (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE event LIKE 'task-reward:%' AND account='OBLIG_TASK' AND amount_minor>0")).s;
    chk('Task rewards: every point issued is in the money ledger once, and the reward log, the budget log and the activities agree', issued === rewards * PV && rewards === await sum('REWARD') && rewards === (await get('SELECT COALESCE(SUM(spent_points),0) s FROM task_activities')).s);
    const outstanding = (await wallet.categoryTotal('TASK')), backedPts = engine.backedPoints ? await engine.backedPoints('TASK') : 0;
    chk('Task Points liability: OBLIG_TASK plus the Task Points already moved into the unified liability equals the Task Points in wallets', (await engine.balance('OBLIG_TASK')) + backedPts * PV === outstanding * PV);
    chk('No activity paid more than was funded, and every reward has an approved submission', (await get('SELECT COUNT(*) c FROM task_activities WHERE spent_points > funded_points')).c === 0 && (await get("SELECT COUNT(*) c FROM task_rewards r JOIN task_submissions s ON s.id=r.submission_id WHERE s.status<>'APPROVED'")).c === 0);
  };
  const internal = { need, role, key, text, int, load, getCfg, enabled, isOpen, view, reward, windowStart, countMine, countAll, TKB, PV, dayStart, LIVE, ATTEMPT_TYPES, EVIDENCE_TYPES, progress, cfg };
  return { internal, createActivity, editActivity, submitForApproval, approveActivity, rejectActivity, suspendActivity, resumeActivity, endActivity, fundActivity, listActivities, submit, mySubmissions, history, reviewSubmission, queue, adminActivities, sponsorActivities, report, configure, settings, enabled };
}
module.exports = { attachTasks, SCHEMA, CATEGORIES };
