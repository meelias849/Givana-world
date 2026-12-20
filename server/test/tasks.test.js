'use strict';
// Task Center, step T1: activities of all six categories share one registry and ONE reward engine; only evidence-reviewed activities can go live yet; money comes only from a sponsor's verified prepaid budget.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts'), { attachWallet } = require('../src/wallet');
const { attachPurchases } = require('../src/purchases'), { attachTransfers } = require('../src/transfers'), { attachGiving } = require('../src/giving'), { attachCampaigns } = require('../src/campaigns');
const { attachPointsFlow } = require('../src/pointsflow'), { attachUnifiedWallet } = require('../src/unified'), { attachTasks } = require('../src/tasks');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, SUP2 = { role: 'SUPER_ADMIN', id: 'sup2' }, ADM = { role: 'ADMIN', id: 'adm1' }, SP = { role: 'SPONSOR', id: 'sp1' }, SP2 = { role: 'SPONSOR', id: 'sp2' }, PW = 'correct horse 7';
const code = c => e => e.code === c, ETB = n => n * 100; let seq = 0;
async function make() {
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t }), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-')), b = await attachBenefits(e, { storageDir: dir }), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e); attachGiving(e, { hashKey: 'k' });
  await attachPurchases(e, w); const tr = await attachTransfers(e, w, a), uw = await attachUnifiedWallet(e, w), cp = await attachCampaigns(e, w), tk = await attachTasks(e, w), pf = await attachPointsFlow(e, w, a, tr);
  const signup = async email => { const x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); const m = (await e.get('SELECT member FROM users WHERE email=?', email)).member; return { id: m, actor: { role: 'MEMBER', id: m }, no: (await e.get('SELECT member_no FROM member_numbers WHERE member=?', m)).member_no }; };
  const fund = async (who, etb) => { const i = await cp.createFundingIntent({ amountMinor: ETB(etb), idemKey: 'fund-key-' + ++seq }, who); return cp.ingestFunding({ provider: 'SANDBOX', providerRef: 'cf' + ++seq, status: 'SUCCEEDED', kind: 'CAMPAIGN_BUDGET', currency: 'ETB', amountMinor: ETB(etb), intentRef: i.ref, sandbox: true }); };
  const file = async (m, n, fixed) => b.uploadEvidence({ ownerMember: m.id, kind: 'TASK', bytes: Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(fixed || ('proof ' + n + ' ' + ++seq))]) }, m.actor);
  const draft = (o = {}) => tk.createActivity({ category: 'KINDNESS', title: 'Plant a tree', description: 'Plant and photograph a tree', verification: 'EVIDENCE_REVIEW', difficulty: 'EASY', sponsorId: 'sp1', rewardPoints: 10, perMemberLimit: 1, maxTotalRewards: 5, ...o }, ADM);
  const live = async (o = {}) => { await fund(SP, 100); const a1 = await draft(o); await tk.fundActivity({ activityId: a1.id, points: o.funded || 30, idemKey: 'tfund-' + ++seq + '-aaaa' }, SP); await tk.submitForApproval(a1.id, ADM); await tk.configure({ memberDailyPoints: 100, enabled: true }, SUP); return await tk.approveActivity(a1.id, SUP2); };
  const submit = async (m, aid, extra = {}) => tk.submit({ activityId: aid, evidenceIds: [await file(m, 'p')], note: 'done', idemKey: 'sub-' + ++seq + '-xxxx', ...extra }, m.actor);
  const review = (sub, decision = 'APPROVE', who = ADM, note) => tk.reviewSubmission({ id: sub, decision, note }, who);
  const subId = async ref => (await e.get('SELECT id FROM task_submissions WHERE ref=?', ref)).id;
  return { e, w, tk, pf, uw, cp, signup, fund, file, draft, live, submit, review, subId, tick: ms => { t += ms; } };
}
const books = async e => { const rc = await e.reconcile(ADM); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(c => !c.ok))); return rc; };

test('TK1. end to end: sponsor budget -> funded activity -> second approver -> evidence -> reviewer -> Task Points in the wallet; money only from the verified prepaid budget; books balance', async () => {
  const { e, w, tk, pf, signup, fund, draft, submit, review, subId } = await make(); const a = await draft(); assert.equal(a.status, 'DRAFT');
  await assert.rejects(tk.approveActivity(a.id, SUP), code('INVALID_STATE')); await tk.submitForApproval(a.id, ADM);
  await assert.rejects(tk.approveActivity(a.id, SUP2), code('NOT_FUNDED'));      // no verified funding yet
  await assert.rejects(tk.fundActivity({ activityId: a.id, points: 30, idemKey: 'tfund-0001-aaaa' }, SP), code('INSUFFICIENT_BUDGET'));      // the sponsor has no verified prepaid budget yet
  await fund(SP, 100); const f = await tk.fundActivity({ activityId: a.id, points: 30, idemKey: 'tfund-0001-aaaa' }, SP); assert.equal(f.remainingPoints, 30); assert.equal(await e.balance('SPB:sp1'), ETB(70)); assert.equal(await e.balance('TKB:' + a.id), ETB(30));
  assert.equal((await tk.fundActivity({ activityId: a.id, points: 30, idemKey: 'tfund-0001-aaaa' }, SP)).duplicate, true); assert.equal(await e.balance('TKB:' + a.id), ETB(30));
  await assert.rejects(tk.approveActivity(a.id, SUP2), code('NOT_CONFIGURED'));                                                           // the daily limit per member must be set first
  await tk.configure({ memberDailyPoints: 50 }, SUP); const own = await tk.createActivity({ category: 'KINDNESS', verification: 'EVIDENCE_REVIEW', title: 'Created by a Super Admin', sponsorId: 'sp1', rewardPoints: 5, maxTotalRewards: 2 }, SUP);
  await tk.fundActivity({ activityId: own.id, points: 5, idemKey: 'tfund-own-0001' }, SP); await tk.submitForApproval(own.id, SUP); await assert.rejects(tk.approveActivity(own.id, SUP), code('SEPARATION_OF_DUTIES')); await tk.endActivity(own.id, SUP);   // the creator can never approve their own activity
  const live = await tk.approveActivity(a.id, SUP2); assert.equal(live.status, 'ACTIVE'); const m = await signup('m1@x.com');
  assert.deepEqual(await tk.listActivities(m.actor), { enabled: false, activities: [] });                                               // everything stays hidden until the module is switched on
  await assert.rejects(submit(m, a.id), code('FEATURE_DISABLED')); await tk.configure({ enabled: true }, SUP);
  const list = await tk.listActivities(m.actor, { category: 'KINDNESS' }); assert.equal(list.activities.length, 1); assert.deepEqual([list.activities[0].rewardPoints, list.activities[0].canSubmit, list.activities[0].fundedPoints], [10, true, undefined]);
  const s = await submit(m, a.id); assert.equal(s.status, 'SUBMITTED'); assert.equal((await tk.queue(ADM)).length, 1); assert.equal(await w.balance(m.id, 'TASK'), 0);
  const r = await review(await subId(s.ref)); assert.equal(r.status, 'APPROVED'); assert.match(r.rewardRef, /^TR-/);
  assert.equal(await w.balance(m.id, 'TASK'), 10); assert.equal(await e.balance('OBLIG_TASK'), ETB(10)); assert.equal(await e.balance('TKB:' + a.id), ETB(20)); assert.equal(await e.balance('STANDARD'), 0);
  const h = await tk.history(m.actor); assert.deepEqual([h.earnedPoints, h.rewards[0].category, h.rewards[0].sponsorId, h.walletBalance], [10, 'KINDNESS', 'sp1', 10]); assert.equal((await tk.mySubmissions(m.actor))[0].status, 'APPROVED');
  await assert.rejects(review(await subId(s.ref)), code('INVALID_STATE')); await assert.rejects(e.run('UPDATE task_rewards SET points=99'), /append-only/); await assert.rejects(e.run('DELETE FROM task_budget_log'), /append-only/);
  const rc = await books(e); for (const n of [/Task budgets/, /Task rewards/, /Task Points liability/, /No activity paid more/]) assert.ok(rc.checks.some(c => n.test(c.name) && c.ok), String(n));
  // with the unified wallet on, Task Points are used like every other source (one total; the liability moves to OBLIG_UNIFIED when used)
  await pf.configure({ enabled: true }, SUP); const m2 = await signup('m2@x.com'); assert.equal((await pf.summary(m.actor)).total, 10);
  assert.match((await pf.summary(m.actor)).bySource[0].source, /TASK/); await books(e);
});
test('TK2. refusals: switched off, no evidence, other people\'s or reused files, per-member limit, no places left, wrong roles, wrong sponsor; a rejection pays nothing; a suspended activity cannot be reviewed', async () => {
  const { e, w, tk, signup, live, file, submit, review, subId, fund, draft } = await make(); const a = await live({ maxTotalRewards: 3 }), m1 = await signup('a1@x.com'), m2 = await signup('a2@x.com'), m3 = await signup('a3@x.com'), m4 = await signup('a4@x.com');
  await assert.rejects(tk.submit({ activityId: a.id, evidenceIds: [], idemKey: 'sub-none-0001' }, m1.actor), code('EVIDENCE_REQUIRED'));
  const f1 = await file(m1, 'x'); await assert.rejects(tk.submit({ activityId: a.id, evidenceIds: [f1], idemKey: 'sub-other-001' }, m2.actor), code('BAD_EVIDENCE'));         // someone else's file
  const bad = await e.run("INSERT INTO evidence(id,owner_member,kind,mime,size,sha256,uploaded_by,ts_ms) VALUES ('" + 'a'.repeat(32) + "',?,'PAYMENT','image/png',10,'h1','MEMBER:x',1)", m1.id); assert.ok(bad); await assert.rejects(tk.submit({ activityId: a.id, evidenceIds: ['a'.repeat(32)], idemKey: 'sub-kind-0001' }, m1.actor), code('BAD_EVIDENCE'));   // not Task evidence
  const s1 = await tk.submit({ activityId: a.id, evidenceIds: [f1], idemKey: 'sub-same-0001' }, m1.actor); assert.equal((await tk.submit({ activityId: a.id, evidenceIds: [f1], idemKey: 'sub-same-0001' }, m1.actor)).duplicate, true);
  await assert.rejects(tk.submit({ activityId: a.id, evidenceIds: [f1], idemKey: 'sub-reuse-001' }, m1.actor), code('LIMIT_REACHED'));                                         // once per member
  const dupA = await file(m2, 'd', 'the very same photo'), dupB = await file(m3, 'd', 'the very same photo'); assert.notEqual(dupA, dupB);   // two uploads, identical bytes
  const sub2 = await tk.submit({ activityId: a.id, evidenceIds: [dupA], idemKey: 'sub-dupA-0001' }, m2.actor); await assert.rejects(tk.submit({ activityId: a.id, evidenceIds: [dupB], idemKey: 'sub-dupB-0001' }, m3.actor), code('DUPLICATE_EVIDENCE'));   // the same photo cannot be used twice, even by another member
  await submit(m3, a.id); const sub4 = await submit(m4, a.id).catch(x => x); assert.equal(sub4.code, 'LIMIT_REACHED');                                   // three places only
  for (const who of [m1.actor, { role: 'SPONSOR', id: 'sp1' }, { role: 'FINANCE', id: 'f1' }]) await assert.rejects(tk.reviewSubmission({ id: await subId(s1.ref), decision: 'APPROVE' }, who), code('FORBIDDEN'));
  await assert.rejects(tk.createActivity({}, m1.actor), code('FORBIDDEN')); await assert.rejects(tk.approveActivity(a.id, ADM), code('FORBIDDEN')); await assert.rejects(tk.fundActivity({ activityId: a.id, points: 1, idemKey: 'tfund-wrong-01' }, SP2), code('FORBIDDEN'));
  await assert.rejects(review(await subId(s1.ref), 'REJECT'), code('BAD_REQUEST')); const rj = await review(await subId(s1.ref), 'REJECT', ADM, 'photo does not show the tree'); assert.deepEqual([rj.status, rj.rewardRef], ['REJECTED', null]); assert.equal(await w.balance(m1.id, 'TASK'), 0);
  await tk.suspendActivity(a.id, ADM); await assert.rejects(review(await subId(sub2.ref)), code('INVALID_STATE')); await assert.rejects(tk.submit({ activityId: a.id, evidenceIds: [await file(m3, 'q')], idemKey: 'sub-susp-0001' }, m3.actor), code('NOT_OPEN'));
  await tk.resumeActivity(a.id, SUP2); assert.equal((await review(await subId(sub2.ref))).status, 'APPROVED'); await books(e);
  const ended = await tk.endActivity(a.id, ADM); assert.equal(ended.status, 'ENDED'); assert.equal(await e.balance('TKB:' + a.id), 0); assert.equal(await e.balance('SPB:sp1'), ETB(70) + ETB(20)); await books(e);   // the unspent 20 points went back to the sponsor's prepaid budget
});
test('TK3. limits and concurrency: the member daily limit, an exhausted budget and two reviewers at once can never pay more than once or more than was funded', async () => {
  const { e, w, tk, signup, live, submit, review, subId, tick } = await make(); const a = await live({ rewardPoints: 10, funded: 10, maxTotalRewards: 5 }), m1 = await signup('c1@x.com'), m2 = await signup('c2@x.com');
  const s1 = await submit(m1, a.id), s2 = await submit(m2, a.id);                                                                                           // both fit while one reward is funded
  const rs = await Promise.allSettled([review(await subId(s1.ref)), review(await subId(s1.ref))]); assert.equal(rs.filter(r => r.status === 'fulfilled').length, 1); assert.equal(await w.balance(m1.id, 'TASK'), 10);
  await assert.rejects(review(await subId(s2.ref)), code('BUDGET_EXHAUSTED')); assert.equal(await w.balance(m2.id, 'TASK'), 0); assert.equal(await e.balance('TKB:' + a.id), 0);
  await assert.rejects(tk.submit({ activityId: a.id, evidenceIds: [], idemKey: 'sub-late-0001' }, m1.actor), code('LIMIT_REACHED')); await books(e);
  const b2 = await live({ rewardPoints: 30, funded: 90, maxTotalRewards: 9, title: 'Clean the street' }), n1 = await signup('c3@x.com'); await tk.configure({ memberDailyPoints: 50 }, SUP); const q1 = await submit(n1, b2.id);
  assert.equal((await review(await subId(q1.ref))).status, 'APPROVED'); const b3 = await live({ rewardPoints: 30, funded: 30, title: 'Help a neighbour' }); await tk.configure({ memberDailyPoints: 50 }, SUP); const q2 = await submit(n1, b3.id);
  await assert.rejects(review(await subId(q2.ref)), code('DAILY_LIMIT')); tick(86400000); assert.equal((await review(await subId(q2.ref))).status, 'APPROVED'); assert.equal(await w.balance(n1.id, 'TASK'), 60); await books(e);   // the next day it pays
});
test('TK4. all six categories share the registry; every verification type needs a valid configuration; drafts are the only editable state; translations are stored for the five languages', async () => {
  const { e, tk, fund, draft, signup } = await make(); const base = { sponsorId: 'sp1', rewardPoints: 5, maxTotalRewards: 3 }, mk = (category, verification, extra = {}) => tk.createActivity({ category, verification, title: category + ' task', ...base, ...extra }, ADM);
  const quiz = { questions: [1, 2, 3].map(i => ({ q: 'Question ' + i + '?', options: ['a', 'b'], correct: 0 })) }, made = [await mk('GAME', 'SERVER_GAME', { config: { game: 'MATH', rounds: 5 } }), await mk('AD', 'SPONSOR_AD', { config: { title: 'Sponsor message', minViewSeconds: 10 } }), await mk('KINDNESS', 'EVIDENCE_REVIEW'), await mk('LEARNING', 'SERVER_QUIZ', { config: quiz }), await mk('COMMUNITY', 'COMMUNITY_TARGET', { config: { targetUnits: 3 } }), await mk('SKILL', 'EVIDENCE_REVIEW')];
  assert.deepEqual(made.map(x => x.category), ['GAME', 'AD', 'KINDNESS', 'LEARNING', 'COMMUNITY', 'SKILL']); assert.equal((await tk.adminActivities(ADM)).length, 6);
  await assert.rejects(mk('GAME', 'EVIDENCE_REVIEW'), code('BAD_REQUEST')); await assert.rejects(mk('GAME', 'SERVER_GAME'), code('BAD_REQUEST')); await assert.rejects(mk('LEARNING', 'SERVER_QUIZ', { config: { questions: [] } }), code('BAD_REQUEST')); await assert.rejects(mk('CASINO', 'SERVER_GAME'), code('BAD_REQUEST')); await assert.rejects(tk.createActivity({ category: 'KINDNESS', verification: 'EVIDENCE_REVIEW', title: 'x' }, ADM), code('BAD_REQUEST'));
  await fund(SP, 100); await tk.configure({ memberDailyPoints: 100 }, SUP); const g = made[0]; await tk.fundActivity({ activityId: g.id, points: 10, idemKey: 'tfund-game-0001' }, SP); await tk.submitForApproval(g.id, ADM);
  assert.equal((await tk.approveActivity(g.id, SUP2)).status, 'ACTIVE');                                                                                      // every verification type can go live once it has a valid configuration
  const k = made[2]; await tk.editActivity(k.id, { rewardPoints: 8, i18n: { am: { title: 'ዛፍ ተክል', description: 'ዛፍ ይትከሉ' }, ar: { title: 'ازرع شجرة' } } }, ADM); assert.equal((await tk.adminActivities(ADM)).find(x => x.id === k.id).rewardPoints, 8);
  await assert.rejects(tk.editActivity(k.id, { i18n: { xx: { title: 'abc' } } }, ADM), code('BAD_REQUEST')); await tk.fundActivity({ activityId: k.id, points: 16, idemKey: 'tfund-kind-0001' }, SP); await tk.submitForApproval(k.id, ADM); await tk.approveActivity(k.id, SUP2); await tk.configure({ enabled: true }, SUP);
  await assert.rejects(tk.editActivity(k.id, { rewardPoints: 99 }, ADM), code('INVALID_STATE')); const m = await signup('d1@x.com');
  assert.equal((await tk.listActivities(m.actor, { lang: 'am' })).activities.find(x => x.id === k.id).title, 'ዛፍ ተክል'); assert.equal((await tk.listActivities(m.actor, { lang: 'ar' })).activities.find(x => x.id === k.id).description, null); assert.equal((await tk.listActivities(m.actor, { lang: 'fr' })).activities.find(x => x.id === k.id).title, 'KINDNESS task');   // falls back to the base text
  await assert.rejects(tk.listActivities(m.actor, { category: 'NOPE' }), code('BAD_REQUEST')); await assert.rejects(tk.configure({ enabled: 'yes' }, SUP), code('BAD_CONFIG')); await assert.rejects(tk.configure({ enabled: false }, ADM), code('FORBIDDEN')); await books(e);
});
