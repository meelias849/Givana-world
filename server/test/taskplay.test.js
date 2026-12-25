'use strict';
// Task Center steps T2 to T5: quizzes and skill assessments, games, sponsored ads and community challenges. The server grades from its own seed and clock; a failed attempt costs nothing; one reward per pass.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts'), { attachWallet } = require('../src/wallet');
const { attachPurchases } = require('../src/purchases'), { attachTransfers } = require('../src/transfers'), { attachGiving } = require('../src/giving'), { attachCampaigns } = require('../src/campaigns');
const { attachPointsFlow } = require('../src/pointsflow'), { attachUnifiedWallet } = require('../src/unified'), { attachTasks } = require('../src/tasks'), { attachTaskPlay } = require('../src/taskplay'), C = require('../src/taskcontent');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, SUP2 = { role: 'SUPER_ADMIN', id: 'sup2' }, ADM = { role: 'ADMIN', id: 'adm1' }, SP = { role: 'SPONSOR', id: 'sp1' }, PW = 'correct horse 7';
const code = c => e => e.code === c, ETB = n => n * 100; let seq = 0;
async function make() {
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t }), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-')), b = await attachBenefits(e, { storageDir: dir }), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e); attachGiving(e, { hashKey: 'k' });
  await attachPurchases(e, w); const tr = await attachTransfers(e, w, a); await attachUnifiedWallet(e, w); const cp = await attachCampaigns(e, w), tk = await attachTasks(e, w), tp = await attachTaskPlay(e, w, tk), pf = await attachPointsFlow(e, w, a, tr);
  const signup = async email => { const x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); const m = (await e.get('SELECT member FROM users WHERE email=?', email)).member; return { id: m, actor: { role: 'MEMBER', id: m } }; };
  const fund = async etb => { const i = await cp.createFundingIntent({ amountMinor: ETB(etb), idemKey: 'fund-key-' + ++seq }, SP); return cp.ingestFunding({ provider: 'SANDBOX', providerRef: 'cf' + ++seq, status: 'SUCCEEDED', kind: 'CAMPAIGN_BUDGET', currency: 'ETB', amountMinor: ETB(etb), intentRef: i.ref, sandbox: true }); };
  const file = async (m, n) => b.uploadEvidence({ ownerMember: m.id, kind: 'TASK', bytes: Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('proof ' + n + ' ' + ++seq)]) }, m.actor);
  let budget = false; const live = async (category, verification, config, o = {}) => { if (!budget) { await fund(500); budget = true; } await tk.configure({ memberDailyPoints: 100, enabled: true }, SUP);
    const x = await tk.createActivity({ category, verification, title: category + ' ' + verification, sponsorId: 'sp1', rewardPoints: 10, perMemberLimit: 1, maxTotalRewards: 20, difficulty: 'EASY', config, ...o }, ADM); await tk.fundActivity({ activityId: x.id, points: o.funded || 60, idemKey: 'tfund-' + ++seq + '-aaaa' }, SP); await tk.submitForApproval(x.id, ADM); return await tk.approveActivity(x.id, SUP2); };
  const start = (m, id, extra = {}) => tp.start({ activityId: id, idemKey: 'att-' + ++seq + '-xxxxx', lang: 'en', ...extra }, m.actor);
  return { e, w, tk, tp, pf, signup, live, start, file, tick: ms => { t += ms; } };
}
const books = async e => { const rc = await e.reconcile(ADM); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(c => !c.ok))); return rc; };
const QUIZ = { questions: [['Capital of Ethiopia?', 'Addis Ababa', 'Nairobi', 'Cairo'], ['2 + 2 = ?', '4', '5'], ['Which is a tree?', 'Acacia', 'Granite', 'Water'], ['A seedling needs?', 'Water and light', 'Only sand']].map(([q, ok, ...bad]) => ({ q, options: [bad[0], ok, ...bad.slice(1)], correct: 1 })), passScore: 75, minSeconds: 0, lessons: [{ title: 'Trees', body: 'Trees give shade and clean the air.' }] };
const quizAnswers = (pub, right) => pub.questions.map(q => q.options.findIndex(o => right.includes(o.text)));
const RIGHT = ['Addis Ababa', '4', 'Acacia', 'Water and light'];

test('TP1. quiz and skill assessment: the member never sees the answers; the server grades; a pass pays once and issues a certificate of completion; a fail, a rush or a late answer pays nothing', async () => {
  const { e, w, tk, tp, signup, live, start, tick } = await make(), m = await signup('q1@x.com'), a = await live('LEARNING', 'SERVER_QUIZ', QUIZ, { rewardPoints: 10 });
  const list = await tk.listActivities(m.actor); const item = list.activities[0]; assert.deepEqual([item.canStart, item.canSubmit, item.config.questions, item.config.passScore, item.config.hasLessons], [true, false, 4, 75, true]); assert.equal(JSON.stringify(item).includes('Nairobi'), false, 'questions are not in the list');
  const s = await start(m, a.id); assert.equal(s.status, 'STARTED'); assert.equal(s.quiz.questions.length, 4); assert.equal(s.quiz.lessons[0].title, 'Trees'); assert.equal(JSON.stringify(s).includes('correct'), false, 'the correct answers never leave the server'); assert.equal((await w.balance(m.id, 'TASK')), 0);
  const again = await tp.start({ activityId: a.id, idemKey: 'att-resume-0001', lang: 'en' }, m.actor); assert.equal(again.ref, s.ref); assert.equal(again.duplicate, true);                          // a running attempt is resumed, not duplicated
  assert.equal((await tp.finish({ ref: s.ref, answers: [0, 0] }, m.actor)).reason, 'BAD_ANSWERS'); assert.equal((await w.balance(m.id, 'TASK')), 0);                                              // a failed attempt closes it and costs nothing
  const s2 = await start(m, a.id); const wrong = await tp.finish({ ref: s2.ref, answers: s2.quiz.questions.map(() => 99) }, m.actor); assert.deepEqual([wrong.status, wrong.score, wrong.reason], ['FAILED', 0, 'LOW_SCORE']);
  const s3 = await start(m, a.id), ok = await tp.finish({ ref: s3.ref, answers: quizAnswers(s3.quiz, RIGHT) }, m.actor); assert.deepEqual([ok.status, ok.score, ok.points], ['PASSED', 100, 10]); assert.equal(await w.balance(m.id, 'TASK'), 10);
  assert.deepEqual(await tp.finish({ ref: s3.ref, answers: quizAnswers(s3.quiz, RIGHT) }, m.actor).then(r => [r.status, r.duplicate]), ['PASSED', true]); assert.equal(await w.balance(m.id, 'TASK'), 10);                    // finishing twice never pays twice
  await assert.rejects(start(m, a.id), code('LIMIT_REACHED'));                                                                                                                                      // once per member
  const pr = await tp.myProgress(m.actor); assert.equal(pr.certificates.length, 1); assert.match(pr.certificates[0].title, /LEARNING/); assert.ok(pr.achievements.includes('FIRST_QUIZ') && pr.achievements.includes('FIRST_CERTIFICATE')); assert.match(pr.certificateNote, /not an official/);
  await assert.rejects(e.run('DELETE FROM task_certificates'), /append-only/);
  const m2 = await signup('q2@x.com'), slow = await live('SKILL', 'SERVER_QUIZ', { ...QUIZ, minSeconds: 30, timeLimitS: 120 }, { rewardPoints: 5 }), r1 = await start(m2, slow.id), early = await tp.finish({ ref: r1.ref, answers: quizAnswers(r1.quiz, RIGHT) }, m2.actor);
  assert.deepEqual([early.status, early.reason], ['FAILED', 'TOO_FAST']); const r2 = await start(m2, slow.id); tick(31000); assert.equal((await tp.finish({ ref: r2.ref, answers: quizAnswers(r2.quiz, RIGHT) }, m2.actor)).status, 'PASSED');
  const m3 = await signup('q3@x.com'), r3 = await start(m3, slow.id); tick(130000); assert.equal((await tp.finish({ ref: r3.ref, answers: quizAnswers(r3.quiz, RIGHT) }, m3.actor)).status, 'EXPIRED'); assert.equal(await w.balance(m3.id, 'TASK'), 0);
  await assert.rejects(tp.finish({ ref: s3.ref, answers: [] }, m3.actor), code('NOT_FOUND'));                                                                                                       // someone else's attempt
  const rc = await books(e); for (const n of [/Task attempts/, /Task certificates/]) assert.ok(rc.checks.some(c => n.test(c.name) && c.ok));
});
test('TP2. games: server-generated puzzles for MATH, WORD and MEMORY are checked by replay; too fast, wrong or too many attempts pay nothing; daily challenges can be repeated tomorrow', async () => {
  const { e, w, tp, signup, live, start, tick } = await make(), m = await signup('g1@x.com');
  const math = await live('GAME', 'SERVER_GAME', { game: 'MATH', rounds: 6, minSeconds: 6, passScore: 80, maxAttemptsPerDay: 3, period: 'DAILY' }, { rewardPoints: 5 });
  const solve = txt => { const [a, op, b] = txt.split(' '); return String(op === '+' ? +a + +b : op === '-' ? a - b : a * b); };
  let s = await start(m, math.id); assert.equal(JSON.stringify(s).includes('answer'), false); const ans = s.game.problems.map(p => solve(p.text));
  const rush = await tp.finish({ ref: s.ref, answers: ans }, m.actor); assert.deepEqual([rush.status, rush.reason], ['FAILED', 'TOO_FAST']); assert.equal(await w.balance(m.id, 'TASK'), 0);                    // a bot answering instantly earns nothing
  s = await start(m, math.id); tick(7000); assert.equal((await tp.finish({ ref: s.ref, answers: s.game.problems.map(() => '-999') }, m.actor)).reason, 'LOW_SCORE');
  s = await start(m, math.id); tick(7000); const win = await tp.finish({ ref: s.ref, answers: s.game.problems.map(p => solve(p.text)) }, m.actor); assert.deepEqual([win.status, win.score, win.points], ['PASSED', 100, 5]); assert.equal(await w.balance(m.id, 'TASK'), 5);
  await assert.rejects(start(m, math.id), code('LIMIT_REACHED')); tick(86400000); s = await start(m, math.id); tick(7000); assert.equal((await tp.finish({ ref: s.ref, answers: s.game.problems.map(p => solve(p.text)) }, m.actor)).status, 'PASSED'); assert.equal(await w.balance(m.id, 'TASK'), 10);   // a daily challenge, tomorrow
  const words = ['river', 'forest', 'garden', 'planet', 'rain', 'seed'].map(x => x + 'xx'), word = await live('GAME', 'SERVER_GAME', { game: 'WORD', rounds: 4, words, minSeconds: 4 }, { rewardPoints: 5 }), m2 = await signup('g2@x.com');
  s = await start(m2, word.id); assert.equal(s.game.rounds.length, 4); tick(5000); const key = r => words.find(w2 => w2.length === r.length && [...w2].sort().join('') === [...r.scrambled].sort().join('')); assert.equal((await tp.finish({ ref: s.ref, answers: s.game.rounds.map(key) }, m2.actor)).status, 'PASSED');
  const mem = await live('GAME', 'SERVER_GAME', { game: 'MEMORY', pairs: 4, minSeconds: 6 }, { rewardPoints: 5 }), m3 = await signup('g3@x.com'); s = await start(m3, mem.id); assert.equal(s.game.layout.length, 8); const moves = [], seen = {};
  s.game.layout.forEach((sym, i) => { if (seen[sym] === undefined) seen[sym] = i; else moves.push([seen[sym], i]); }); tick(7000); assert.deepEqual(await tp.finish({ ref: s.ref, moves }, m3.actor).then(r => [r.status, r.score]), ['PASSED', 100]);
  const m4 = await signup('g4@x.com'); s = await start(m4, mem.id); tick(7000); assert.equal((await tp.finish({ ref: s.ref, moves: [[0, 0]] }, m4.actor)).reason, 'BAD_ANSWERS'); assert.equal(await w.balance(m4.id, 'TASK'), 0);
  const lim = await live('GAME', 'SERVER_GAME', { game: 'MATH', rounds: 3, minSeconds: 1, maxAttemptsPerDay: 2, passScore: 100 }, { rewardPoints: 5 }), m5 = await signup('g5@x.com');
  for (let i = 0; i < 2; i++) { const x = await start(m5, lim.id); tick(2000); await tp.finish({ ref: x.ref, answers: ['x', 'x', 'x'] }, m5.actor); } await assert.rejects(start(m5, lim.id), code('ATTEMPT_LIMIT'));
  await books(e);
});
test('TP3. sponsored ads: optional; a reward is paid only after the server-timed view and only from a funded budget; an impression alone is never payment', async () => {
  const { e, w, tp, signup, live, start, tick } = await make(), m = await signup('a1@x.com'), ad = await live('AD', 'SPONSOR_AD', { title: 'Clean water for all', body: 'Learn how sponsors help.', url: 'https://example.org/water', minViewSeconds: 15, maxAttemptsPerDay: 2 }, { rewardPoints: 3, funded: 3 });
  await assert.rejects(live('AD', 'SPONSOR_AD', { title: 'Bad link', url: 'http://insecure.example', minViewSeconds: 15 }), code('BAD_REQUEST'));
  let s = await start(m, ad.id); assert.deepEqual([s.ad.title, s.ad.url, s.ad.minViewSeconds], ['Clean water for all', 'https://example.org/water', 15]); assert.equal(await w.balance(m.id, 'TASK'), 0, 'showing an ad pays nothing');
  tick(5000); assert.deepEqual(await tp.finish({ ref: s.ref }, m.actor).then(r => [r.status, r.reason]), ['FAILED', 'TOO_FAST']); s = await start(m, ad.id); tick(16000); const r = await tp.finish({ ref: s.ref }, m.actor); assert.deepEqual([r.status, r.points], ['PASSED', 3]); assert.equal(await w.balance(m.id, 'TASK'), 3);
  const m2 = await signup('a2@x.com'); await assert.rejects(start(m2, ad.id), code('BUDGET_EXHAUSTED'));                                                                                           // the budget held exactly one reward
  await assert.rejects(tp.start({ activityId: ad.id, idemKey: 'att-role-0001' }, { role: 'SPONSOR', id: 'sp1' }), code('FORBIDDEN')); await books(e);
});
test('TP4. community challenge: contributions are reviewed one by one; nothing is paid until the team target is reached; then the pool is shared by approved contributions and the remainder returns to the sponsor', async () => {
  const { e, w, tk, signup, live, file, tick } = await make(), m1 = await signup('c1@x.com'), m2 = await signup('c2@x.com'), m3 = await signup('c3@x.com');
  const a = await live('COMMUNITY', 'COMMUNITY_TARGET', { targetUnits: 3, unitLabel: 'trees' }, { rewardPoints: 10, perMemberLimit: 3, maxTotalRewards: 3, funded: 10 });
  const sub = async (m, n) => tk.submit({ activityId: a.id, evidenceIds: [await file(m, n)], idemKey: 'sub-' + ++seq + '-cccc' }, m.actor), id = async r => (await e.get('SELECT id FROM task_submissions WHERE ref=?', r.ref)).id;
  let p = (await tk.listActivities(m1.actor)).activities[0]; assert.deepEqual([p.progress.targetUnits, p.progress.approvedUnits, p.progress.completed, p.progress.poolPoints, p.canSubmit], [3, 0, false, 10, true]);
  const s1 = await sub(m1, 'a'), s2 = await sub(m1, 'b'), s3 = await sub(m2, 'c'); await assert.rejects(sub(m3, 'd'), code('LIMIT_REACHED'));                                                    // the team target is already covered by pending contributions
  assert.equal((await tk.reviewSubmission({ id: await id(s1), decision: 'APPROVE' }, ADM)).rewardRef, null); assert.equal((await tk.reviewSubmission({ id: await id(s3), decision: 'APPROVE' }, ADM)).rewardRef, null); assert.equal(await w.balance(m1.id, 'TASK'), 0);   // nothing yet
  p = (await tk.listActivities(m1.actor)).activities[0]; assert.deepEqual([p.progress.approvedUnits, p.progress.pendingUnits, p.progress.yourUnits, p.progress.contributors], [2, 1, 1, 2]);
  const done = await tk.reviewSubmission({ id: await id(s2), decision: 'APPROVE' }, ADM); assert.match(done.rewardRef, /^TR-/);
  assert.equal(await w.balance(m1.id, 'TASK'), 6); assert.equal(await w.balance(m2.id, 'TASK'), 3);                                                                                              // floor(10*2/3) and floor(10*1/3); one point is the remainder
  p = (await tk.listActivities(m1.actor)).activities[0]; assert.deepEqual([p.progress.completed, p.progress.distributedPoints, p.progress.yourShare, p.canSubmit], [true, 9, 6, false]); await assert.rejects(sub(m3, 'e'), code('LIMIT_REACHED'));
  await books(e); const ended = await tk.endActivity(a.id, ADM); assert.equal(ended.status, 'ENDED'); assert.equal(await e.balance('TKB:' + a.id), 0); assert.equal(await e.balance('SPB:sp1'), ETB(491)); await books(e);   // 500 funded - 10 given to the activity + the 1 unspent point returned
});
test('TP5. configuration rules: bad quizzes, games, ads and targets are refused; the member list never carries questions, words or answers; the old evidence activities still work with a daily period', async () => {
  const err = (c, m) => Object.assign(new Error(m), { code: c }), bad = (v, cfg) => assert.throws(() => C.validateConfig(v, cfg, err), e => e.code === 'BAD_REQUEST');
  bad('SERVER_QUIZ', { questions: [{ q: 'ok?', options: ['a', 'b'], correct: 5 }, { q: 'ok2?', options: ['a', 'b'], correct: 0 }, { q: 'ok3?', options: ['a', 'b'], correct: 0 }] }); bad('SERVER_QUIZ', { questions: QUIZ.questions, passScore: 0 }); bad('SERVER_GAME', { game: 'POKER' }); bad('SERVER_GAME', { game: 'WORD', rounds: 5, words: ['one'] });
  bad('SPONSOR_AD', { title: 'x' }); bad('COMMUNITY_TARGET', { targetUnits: 1 }); bad('SERVER_QUIZ', { questions: QUIZ.questions, period: 'HOURLY' }); assert.equal(C.validateConfig('EVIDENCE_REVIEW', {}, err).period, 'ONCE');
  const pub = C.publicConfig('SERVER_GAME', C.validateConfig('SERVER_GAME', { game: 'WORD', rounds: 3, words: ['alpha', 'bravo', 'delta'] }, err), 'en'); assert.equal(JSON.stringify(pub).includes('alpha'), false);
  const { e, w, tk, signup, live, file, tick } = await make(), m = await signup('p1@x.com'), a = await live('KINDNESS', 'EVIDENCE_REVIEW', { period: 'DAILY' }, { rewardPoints: 4, perMemberLimit: 1, maxTotalRewards: 10 });
  const go = async () => { const s = await tk.submit({ activityId: a.id, evidenceIds: [await file(m, 'x')], idemKey: 'sub-' + ++seq + '-pppp' }, m.actor); return tk.reviewSubmission({ id: (await e.get('SELECT id FROM task_submissions WHERE ref=?', s.ref)).id, decision: 'APPROVE' }, ADM); };
  await go(); await assert.rejects(go(), code('LIMIT_REACHED')); tick(86400000); await go(); assert.equal(await w.balance(m.id, 'TASK'), 8); await books(e);
});
test('TP6. over HTTP: staff create, fund, approve and switch on; a member plays a quiz, earns Task Points, sees progress and a certificate; wrong roles and the old per-type endpoints stay closed', async () => {
  const { buildServer } = require('../src/app'), { signToken } = require('../src/auth'), { createEngine: ce } = require('../src/engine'); let t = Date.UTC(2026, 0, 10, 9);
  const e = await ce({ clock: () => t }), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpx-')), b = await attachBenefits(e, { storageDir: dir }), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e); attachGiving(e, { hashKey: 'k' });
  await attachPurchases(e, w); const cp = await attachCampaigns(e, w), tk = await attachTasks(e, w), tp = await attachTaskPlay(e, w, tk);
  const srv = buildServer({ engine: e, benefits: b, accounts: a, wallet: w, campaigns: cp, tasks: tk, taskPlay: tp, secret: 'sec', env: 'sandbox', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const url = 'http://127.0.0.1:' + srv.address().port;
  const tok = (role, sub) => signToken({ role, sub }, 'sec'), call = async (m, p, token, body) => { const r = await fetch(url + p, { method: m, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch (x) { /* empty body */ } return { s: r.status, j }; };
  try {
    const x = await a.register({ email: 'h1@x.com', password: PW }); await a.verifyEmail(x.devToken); const l = await a.login({ email: 'h1@x.com', password: PW }), M = l.token, adm = tok('ADMIN', 'adm1'), sup = tok('SUPER_ADMIN', 'sup1'), sup2 = tok('SUPER_ADMIN', 'sup2'), sp = tok('SPONSOR', 'sp1');
    const i = await cp.createFundingIntent({ amountMinor: ETB(100), idemKey: 'fund-http-0001' }, SP); await cp.ingestFunding({ provider: 'SANDBOX', providerRef: 'cfh', status: 'SUCCEEDED', kind: 'CAMPAIGN_BUDGET', currency: 'ETB', amountMinor: ETB(100), intentRef: i.ref, sandbox: true });
    assert.equal((await call('POST', '/admin/tasks/activities', M, {})).s, 403); assert.equal((await call('GET', '/me/tasks/activities')).s, 401);
    const c = await call('POST', '/admin/tasks/activities', adm, { category: 'LEARNING', verification: 'SERVER_QUIZ', title: 'Financial basics', sponsorId: 'sp1', rewardPoints: 10, maxTotalRewards: 5, config: QUIZ }); assert.equal(c.s, 200, JSON.stringify(c.j)); const id = c.j.id;
    assert.equal((await call('POST', `/sponsor/tasks/activities/${id}/fund`, sp, { points: 30, idemKey: 'tfund-http-0001' })).j.remainingPoints, 30); assert.equal((await call('POST', `/admin/tasks/activities/${id}/submit`, adm)).j.status, 'PENDING_APPROVAL');
    assert.equal((await call('POST', '/admin/tasks/settings', sup, { memberDailyPoints: 50, enabled: true })).j.enabled, true); assert.equal((await call('POST', `/admin/tasks/activities/${id}/approve`, adm)).s, 403); assert.equal((await call('POST', `/admin/tasks/activities/${id}/approve`, sup2)).j.status, 'ACTIVE');   // an Admin cannot approve; a Super Admin other than the creator can
    assert.equal((await call('GET', '/me/tasks/activities?lang=en', M)).j.activities[0].canStart, true); const st = await call('POST', '/me/tasks/attempts', M, { activityId: id, idemKey: 'att-http-00001', lang: 'en' }); assert.equal(st.s, 200); assert.equal(JSON.stringify(st.j).includes('"correct"'), false);
    const ans = quizAnswers(st.j.quiz, RIGHT), fin = await call('POST', `/me/tasks/attempts/${st.j.ref}/finish`, M, { answers: ans }); assert.deepEqual([fin.j.status, fin.j.points], ['PASSED', 10]);
    assert.equal((await call('POST', `/me/tasks/attempts/${st.j.ref}/finish`, M, { answers: ans })).j.duplicate, true); const hist = await call('GET', '/me/tasks/history', M); assert.equal(hist.j.walletBalance, 10);
    const pr = await call('GET', '/me/tasks/progress', M); assert.equal(pr.j.certificates.length, 1); assert.equal((await call('POST', `/me/tasks/attempts/${st.j.ref}/finish`, tok('ADMIN', 'adm1'), { answers: ans })).s, 403);
    assert.equal((await call('GET', '/admin/tasks/report', adm)).j.pointsDistributed, 10); await books(e);
  } finally { srv.close(); }
});

test('TP6. external games: gameUrl is validated and returned; the reported score must reach passScore after minSeconds; a pass pays exactly once', async () => {
  const { w, tp, signup, live, start, tick } = await make(), m = await signup('x1@x.com'), cfg = { game: 'external', gameUrl: '/ecobloom-game.html', minSeconds: 20, passScore: 70, maxAttemptsPerDay: 5 };
  for (const gameUrl of [undefined, '//evil.example/x', 'javascript:alert(1)', 'http://plain.example/g', '/a b', '/\\evil.example'])
    await assert.rejects(live('GAME', 'SERVER_GAME', { ...cfg, gameUrl }), x => /gameUrl/.test(x.message));
  const a = await live('GAME', 'SERVER_GAME', cfg);
  let s = await start(m, a.id); assert.equal(s.game.gameUrl, '/ecobloom-game.html');
  assert.equal((await tp.finish({ ref: s.ref, score: 100, passed: true }, m.actor)).reason, 'TOO_FAST');
  s = await start(m, a.id); tick(21000); assert.equal((await tp.finish({ ref: s.ref, score: 10, passed: true }, m.actor)).reason, 'LOW_SCORE');
  s = await start(m, a.id); tick(21000); const win = await tp.finish({ ref: s.ref, score: 900, passed: true, coinsEarned: 999999 }, m.actor);
  assert.deepEqual([win.status, win.points], ['PASSED', 10]); assert.equal(await w.balance(m.id, 'TASK'), 10);
  assert.equal((await tp.finish({ ref: s.ref, score: 900, passed: true }, m.actor)).duplicate, true); assert.equal(await w.balance(m.id, 'TASK'), 10);
});
