'use strict';
// Givana Live: tokens and rights, stream rules, guest room, chat, gifts, games, Gift Boxes, webhook and HTTP. LiveKit itself is replaced by a recording stand-in for the room-service calls;
// tokens and webhook signatures are made and checked by the REAL SDK, so what a viewer, guest and host may do is tested on the actual signed token.
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('crypto');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts'), { attachWallet } = require('../src/wallet');
const { attachPurchases } = require('../src/purchases'), { attachTransfers } = require('../src/transfers'), { attachGiving } = require('../src/giving'), { attachPointsFlow } = require('../src/pointsflow'), { attachUnifiedWallet } = require('../src/unified');
const { createLiveKit } = require('../src/livekit'), { attachLive } = require('../src/live'), { attachLiveGames } = require('../src/livegames'), { attachGiftBox } = require('../src/giftbox');
const { AccessToken } = require('livekit-server-sdk'), { assemble } = require('../src/assemble'), { signToken } = require('../src/auth');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' }, PW = 'correct horse 7', code = c => e => e.code === c;
const ENV = { LIVEKIT_URL: 'wss://givana-test.livekit.cloud', LIVEKIT_API_KEY: 'APIkeyForTests', LIVEKIT_API_SECRET: 'secret-for-tests-only-0123456789abcdef0123456789' };
const claims = jwt => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
async function make({ on = true, env = ENV } = {}) {
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t }), calls = [];
  const client = { createRoom: async o => calls.push(['createRoom', o.name]), deleteRoom: async r => calls.push(['deleteRoom', r]), removeParticipant: async (r, i) => calls.push(['remove', r, i]), updateParticipant: async (r, i, md, p) => calls.push(['update', r, i, p]) };
  const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e); attachGiving(e, { hashKey: 'k' });
  const pu = await attachPurchases(e, w), tr = await attachTransfers(e, w, a); await attachUnifiedWallet(e, w); const pf = await attachPointsFlow(e, w, a, tr);
  await pu.configure({ enabled: true }, SUP); await pf.configure({ enabled: true }, SUP);
  const lk = createLiveKit({ env, client }), lv = await attachLive(e, { livekit: lk, pointsFlow: pf, accounts: a }), lg = await attachLiveGames(e, lv), gb = await attachGiftBox(e, lv, pf);
  if (on) await lv.configure({ enabled: true }, SUP);
  let n = 0;
  const signup = async email => { const x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); const m = (await e.get('SELECT member FROM users WHERE email=?', email)).member; return { id: m, actor: { role: 'MEMBER', id: m } }; };
  const give = async (m, etb) => { const i = await pu.createIntent({ member: m.id, amount: String(etb), idemKey: 'buy-' + ++n + '-000' }); await pu.ingest({ provider: 'SANDBOX', providerRef: 'pr' + n, status: 'SUCCEEDED', currency: 'ETB', amountMinor: i.grossMinor, intentRef: i.ref }); };   // ETB 100 buys 90 points
  const total = async m => (await pf.summary(m.actor)).total;
  const live = async (host, o = {}) => { const s = await lv.create({ title: 'Evening live', visibility: 'PUBLIC', ...o }, host.actor); await lv.start(s.id, host.actor); return s.id; };
  const watch = async (m, id) => { const j = await lv.join(id, m.actor); return j; };
  const key = () => 'k-' + ++n + '-abcdef';
  return { w, e, a, pf, lv, lg, gb, lk, calls, signup, give, total, live, watch, key, tick: ms => { t += ms; }, books: async () => { const rc = await e.reconcile(ADM); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(c => !c.ok))); return rc; } };
}

test('LV1. Live stays closed until a Super Admin opens it AND credentials exist; no secret is ever returned or placed in a token', async () => {
  const t = await make({ on: false }); const h = await t.signup('h1@x.com'); await assert.rejects(t.lv.create({ title: 'Hello there' }, h.actor), code('FEATURE_DISABLED'));
  await assert.rejects(t.lv.configure({ enabled: true }, ADM), code('FORBIDDEN')); await t.lv.configure({ enabled: true }, SUP);
  const none = await make({ env: {} }); await none.lv.configure({ enabled: true }, SUP); const h2 = await none.signup('h2@x.com'); await assert.rejects(none.lv.create({ title: 'Hello there' }, h2.actor), code('LIVE_NOT_CONFIGURED'));
  const st = await t.lv.settings(ADM); assert.equal(st.livekitConfigured, true); assert.equal(st.recording, 'off'); assert.ok(!JSON.stringify(st).includes(ENV.LIVEKIT_API_SECRET));
  const id = await t.live(h), j = await t.watch(await t.signup('v1@x.com'), id); assert.ok(!j.token.includes(ENV.LIVEKIT_API_SECRET) && !JSON.stringify(j).includes(ENV.LIVEKIT_API_SECRET));
});
test('LV2. tokens carry the least right each role needs: viewer subscribe only, approved guest only the allowed sources, host manages the room; all expire', async () => {
  const t = await make(), h = await t.signup('h@x.com'), g = await t.signup('g@x.com'), v = await t.signup('v@x.com'), id = await t.live(h);
  const vj = await t.watch(v, id), vc = claims(vj.token).video; assert.deepEqual([vj.role, vc.canPublish, vc.canPublishData, vc.canSubscribe, vc.roomJoin], ['VIEWER', false, false, true, true]); assert.ok(!vc.roomAdmin);
  const hj = await t.watch(h, id), hc = claims(hj.token).video; assert.deepEqual([hj.role, hc.canPublish, hc.roomAdmin], ['HOST', true, true]);
  await t.lv.inviteGuest(id, { member: g.id, audio: true, video: false }, h.actor); await t.lv.answerInvite(id, true, g.actor);
  const gj = await t.watch(g, id), gc = claims(gj.token).video; assert.equal(gj.role, 'GUEST'); assert.equal(gc.canPublish, true); assert.deepEqual(gc.canPublishSources, ['microphone']); assert.equal(gc.canPublishData, false);   // 2 = microphone only
  for (const x of [vj, hj, gj]) { const c = claims(x.token); assert.ok(c.exp - c.nbf <= 4 * 3600 + 5); assert.ok(x.url.startsWith('wss://')); }
  assert.notEqual(claims(vj.token).sub, h.id);
});
test('LV3. who may broadcast and watch: active members only; an organisation needs the Super Admin flag; members-only streams refuse the public; states cannot be skipped', async () => {
  const t = await make(), h = await t.signup('h@x.com'), v = await t.signup('v@x.com'); await assert.rejects(t.lv.create({ title: 'Org live', asOrganization: true }, h.actor), code('FORBIDDEN'));
  await assert.rejects(t.lv.create({ title: 'Hi' }, h.actor), code('BAD_REQUEST')); await assert.rejects(t.lv.create({ title: 'Hello there' }, { role: 'ADMIN', id: 'adm1' }), code('FORBIDDEN'));
  await t.lv.setOrganization({ member: h.id, name: 'Green Hands', official: false }, SUP); await assert.rejects(t.lv.setOrganization({ member: h.id, name: 'X' }, ADM), code('FORBIDDEN'));
  const o = await t.lv.create({ title: 'Org live', asOrganization: true }, h.actor); assert.equal(o.host.kind, 'ORGANIZATION'); assert.equal(o.host.name, 'Green Hands'); await assert.rejects(t.lv.create({ title: 'As Givana', asOrganization: true, subjectType: 'GIVANA' }, h.actor), code('FORBIDDEN'));
  await assert.rejects(t.lv.join(o.id, null), code('NOT_LIVE')); await assert.rejects(t.lv.start(o.id, v.actor), code('FORBIDDEN')); await t.lv.start(o.id, h.actor); await assert.rejects(t.lv.start(o.id, h.actor), code('BAD_STATE'));
  const pubJoin = await t.lv.join(o.id, null); assert.equal(pubJoin.role, 'VIEWER');   // public: no sign-in needed
  const m = await t.live(h, { visibility: 'MEMBERS', title: 'Members only' }); await assert.rejects(t.lv.join(m, null), code('MEMBERS_ONLY')); assert.equal((await t.lv.join(m, v.actor)).role, 'VIEWER');
  await t.e.run("UPDATE members SET status='SUSPENDED' WHERE member=?", v.id); await assert.rejects(t.lv.join(m, v.actor), code('MEMBERS_ONLY'));
  const ended = await t.lv.end(o.id, h.actor); assert.equal(ended.status, 'ENDED'); await assert.rejects(t.lv.end(o.id, h.actor), code('BAD_STATE')); await assert.rejects(t.lv.start(o.id, h.actor), code('BAD_STATE')); assert.ok(t.calls.some(c => c[0] === 'deleteRoom'));
});
test('LV4. guest room: the host decides; a viewer never publishes; removal and rights changes reach LiveKit; the room has a limit; every step is kept', async () => {
  const t = await make(), h = await t.signup('h@x.com'), a = await t.signup('a@x.com'), b = await t.signup('b@x.com'), c = await t.signup('c@x.com'), id = await t.live(h); await t.lv.configure({ maxGuests: 2 }, SUP);
  await assert.rejects(t.lv.decideRequest(id, a.id, true, h.actor), code('BAD_STATE')); await t.lv.requestGuest(id, a.actor); await assert.rejects(t.lv.requestGuest(id, a.actor), code('BAD_STATE'));
  await assert.rejects(t.lv.decideRequest(id, a.id, true, b.actor), code('FORBIDDEN')); assert.equal((await t.watch(a, id)).role, 'VIEWER');   // asking is not being approved
  await t.lv.decideRequest(id, a.id, true, h.actor); const gj = await t.watch(a, id); assert.equal(gj.role, 'GUEST'); assert.deepEqual(gj.permissions, { audio: true, video: true });
  await assert.rejects(t.lv.inviteGuest(id, { member: b.id }, a.actor), code('FORBIDDEN'));   // a guest cannot invite
  await t.lv.inviteGuest(id, { member: b.id, audio: true, video: true }, h.actor); await t.lv.answerInvite(id, true, b.actor); await t.lv.inviteGuest(id, { member: c.id }, h.actor); await assert.rejects(t.lv.answerInvite(id, true, c.actor), code('GUEST_LIMIT'));
  await t.lv.setGuestRights(id, a.id, { video: false }, h.actor); assert.ok(t.calls.some(x => x[0] === 'update' && x[2] === gj.identity && x[3].canPublish === true && x[3].canPublishSources.length === 1)); assert.deepEqual((await t.watch(a, id)).permissions, { audio: true, video: false });
  await t.lv.setGuestRights(id, a.id, { audio: false }, h.actor); assert.ok(t.calls.some(x => x[0] === 'update' && x[3].canPublish === false));
  await t.lv.removeGuest(id, a.id, h.actor); assert.ok(t.calls.some(x => x[0] === 'remove' && x[2] === gj.identity)); assert.equal((await t.watch(a, id)).role, 'VIEWER'); await assert.rejects(t.lv.requestGuest(id, a.actor), code('BAD_STATE'));
  await t.lv.leaveGuest(id, b.actor); assert.equal((await t.lv.info(id, h.actor)).status, 'LIVE'); assert.deepEqual((await t.lv.guestHistory(id, h.actor)).map(x => x.event).reverse().slice(0, 4), ['REQUESTED', 'APPROVED', 'INVITED', 'ACCEPTED']);
  await assert.rejects(t.e.run("UPDATE live_guest_events SET event='X'"), /append-only/);
});
test('LV5. chat: only members who joined, text cleaned and limited, muted and removed by the host or a moderator, reports kept for the admin', async () => {
  const t = await make(), h = await t.signup('h@x.com'), v = await t.signup('v@x.com'), w = await t.signup('w@x.com'), id = await t.live(h);
  await assert.rejects(t.lv.postChat(id, 'hi', v.actor), code('NOT_WATCHING')); await t.watch(v, id); await t.watch(w, id); await assert.rejects(t.lv.postChat(id, 'hi', null), code('FORBIDDEN'));
  const m1 = await t.lv.postChat(id, '  hello\u202e   <b>all</b>\u0000  ', v.actor); const st = await t.lv.state(id, { chatSince: 0 }, null); assert.equal(st.chat[0].text, 'hello <b>all</b>'); assert.equal(st.chat[0].name.startsWith('Member'), true);
  await assert.rejects(t.lv.postChat(id, 'again', v.actor), code('RATE_LIMITED')); t.tick(1500); assert.equal((await t.lv.postChat(id, 'x'.repeat(900), v.actor)).id > m1.id, true); assert.equal((await t.lv.state(id, { chatSince: m1.id }, null)).chat[0].text.length, 300);
  await assert.rejects(t.lv.removeChat(id, m1.id, w.actor), code('FORBIDDEN')); await t.lv.addModerator(id, w.id, h.actor); await t.lv.removeChat(id, m1.id, w.actor); assert.equal((await t.lv.state(id, { chatSince: 0 }, null)).chat.some(c => c.id === m1.id), false);
  await assert.rejects(t.lv.muteMember(id, { member: h.id }, w.actor), code('BAD_REQUEST')); await t.lv.muteMember(id, { member: v.id, minutes: 5 }, h.actor); t.tick(1500); await assert.rejects(t.lv.postChat(id, 'hello', v.actor), code('MUTED')); t.tick(6 * 60000); await t.lv.postChat(id, 'back again', v.actor);
  const r = await t.lv.report(id, { type: 'STREAM', reason: 'misleading title' }, v.actor); assert.ok(r.id); assert.equal((await t.lv.reports('OPEN', ADM)).length, 1); await t.lv.reviewReport(r.id, false, ADM); assert.equal((await t.lv.reports('OPEN', ADM)).length, 0);
  await assert.rejects(t.lv.reports('OPEN', v.actor), code('FORBIDDEN'));
});
test('LV6. gifts: password confirmed once for a session; the cost comes from the one total; fee 5% to Edir from 20 points, none below; no double charge; books balance', async () => {
  const t = await make(), h = await t.signup('h@x.com'), v = await t.signup('v@x.com'), id = await t.live(h); await t.give(v, 223); await t.watch(v, id); assert.equal(await t.total(v), 200);   // 223 ETB buys 200 points
  const cat = await t.lv.giftCatalog(); assert.equal(cat.find(x => x.name === 'Rose').points, 1); assert.equal(Math.max(...cat.map(x => x.points)), 100000); const rose = cat.find(x => x.name === 'Rose').id, lion = cat.find(x => x.name === 'Lion').id;
  await assert.rejects(t.lv.sendGift(id, { giftId: rose, idemKey: t.key() }, v.actor), code('CONFIRM_PASSWORD')); await assert.rejects(t.lv.startGiftSession({ password: 'wrong password 1' }, v.actor)); await t.lv.startGiftSession({ password: PW }, v.actor);
  const g1 = await t.lv.sendGift(id, { giftId: rose, idemKey: 'rose-1-aaaa' }, v.actor); assert.deepEqual([g1.points, g1.feePoints, g1.receivedPoints], [1, 0, 1]); assert.equal(await t.total(v), 199); assert.equal(await t.total(h), 1);
  const dup = await t.lv.sendGift(id, { giftId: rose, idemKey: 'rose-1-aaaa' }, v.actor); assert.equal(dup.duplicate, true); assert.equal(await t.total(v), 199);
  const g2 = await t.lv.sendGift(id, { giftId: lion, idemKey: 'lion-1-aaaa' }, v.actor); assert.deepEqual([g2.points, g2.feePoints, g2.receivedPoints], [100, 5, 95]); assert.equal(await t.total(v), 99); assert.equal(await t.total(h), 96);
  await assert.rejects(t.lv.sendGift(id, { giftId: lion, idemKey: 'lion-2-aaaa' }, v.actor), code('INSUFFICIENT_POINTS')); assert.equal(await t.total(v), 99);
  await assert.rejects(t.lv.sendGift(id, { giftId: rose, idemKey: 'self-1-aaaa' }, h.actor), code('SELF_TRANSFER')); await assert.rejects(t.lv.sendGift(id, { giftId: 999, idemKey: 'none-1-aaaa' }, v.actor), code('NOT_FOUND'));
  t.tick(31 * 60000); await assert.rejects(t.lv.sendGift(id, { giftId: rose, idemKey: 'late-1-aaaa' }, v.actor), code('CONFIRM_PASSWORD'));
  const feed = await t.lv.state(id, { giftSince: 0 }, null); assert.equal(feed.gifts.length, 2); assert.equal(feed.gifts[1].icon.length > 0, true);
  const wa = await t.e.get("SELECT COUNT(*) c FROM wallet_actions WHERE kind='GIFT'"); assert.equal(wa.c, 2); await t.books();
  await assert.rejects(t.lv.saveGift({ name: 'Moon', points: 100001, icon: '🌙' }, SUP), code('BAD_AMOUNT')); await t.lv.saveGift({ name: 'Moon', points: 100000, icon: '🌙' }, SUP); await assert.rejects(t.lv.saveGift({ name: 'Sun', points: 5, icon: '☀️' }, ADM), code('FORBIDDEN'));
});
test('LV7. games: the server clock decides; one answer per question; the broadcaster cannot play; the right answer is hidden until the question closes; ranking is fair; no points are issued', async () => {
  const t = await make(), h = await t.signup('h@x.com'), a = await t.signup('a@x.com'), b = await t.signup('b@x.com'), id = await t.live(h); await t.watch(a, id); await t.watch(b, id);
  const g = await t.lg.create(id, { kind: 'QUIZ', title: 'Quick quiz', questions: [{ text: 'Capital of Ethiopia?', options: ['Addis Ababa', 'Nairobi'], correct: 0, timeS: 10 }, { text: '2 + 2 = ?', options: ['3', '4', '5'], correct: 1, timeS: 10 }] }, h.actor);
  await assert.rejects(t.lg.create(id, { title: 'x', questions: [] }, a.actor), code('FORBIDDEN')); await assert.rejects(t.lg.create(id, { title: 'Bad one', questions: [{ text: 'Question?', options: ['a', 'a'], correct: 0 }] }, h.actor), code('BAD_REQUEST'));
  await assert.rejects(t.lg.answer(id, g.id, { idx: 0, choice: 0 }, a.actor), code('GAME_CLOSED')); await t.lg.start(id, g.id, h.actor); await assert.rejects(t.lg.answer(id, g.id, { idx: 0, choice: 0 }, a.actor), code('OUT_OF_TIME'));   // starts in 3 s
  t.tick(3500); let s = await t.lv.state(id, {}, a.actor); assert.equal(s.game.phase, 'QUESTION'); assert.ok(!JSON.stringify(s.game).includes('correct')); await assert.rejects(t.lg.answer(id, g.id, { idx: 0, choice: 0 }, h.actor), code('FORBIDDEN'));
  await t.lg.answer(id, g.id, { idx: 0, choice: 0 }, a.actor); await assert.rejects(t.lg.answer(id, g.id, { idx: 0, choice: 1 }, a.actor), code('DUPLICATE_ANSWER')); t.tick(1000); await t.lg.answer(id, g.id, { idx: 0, choice: 1 }, b.actor);
  await assert.rejects(t.lg.answer(id, g.id, { idx: 1, choice: 1 }, a.actor), code('OUT_OF_TIME'));   // question 2 has not opened
  t.tick(9500); s = await t.lv.state(id, {}, a.actor); assert.equal(s.game.phase, 'REVEAL'); assert.equal(s.game.reveal.correct, 0); assert.deepEqual(s.game.reveal.mine, { choice: 0, correct: true });
  await assert.rejects(t.lg.answer(id, g.id, { idx: 0, choice: 0 }, b.actor), code('OUT_OF_TIME')); t.tick(3000); await t.lg.answer(id, g.id, { idx: 1, choice: 1 }, a.actor); t.tick(500); await t.lg.answer(id, g.id, { idx: 1, choice: 1 }, b.actor);
  await assert.rejects(t.lg.results(id, g.id, null), code('NOT_FINISHED')); t.tick(12000); const r = await t.lg.results(id, g.id, a.actor); assert.equal(r.reward, 'none'); assert.deepEqual(r.leaderboard.map(x => [x.rank, x.correct]), [[1, 2], [2, 1]]); assert.equal(r.leaderboard[0].mine, true); assert.deepEqual(r.mine, { rank: 1, correct: 2 });
  const again = await t.lg.results(id, g.id, null); assert.equal(again.players, 2); assert.equal(await t.total(a), 0); assert.equal((await t.e.get('SELECT COUNT(*) c FROM live_game_results WHERE game_id=?', g.id)).c, 2); await t.books();
});
test('LV8. Gift Box: points are reserved first, the timer pays only from the reserve, the rest returns, a second run pays nothing twice, and the books always balance', async () => {
  const t = await make(), h = await t.signup('h@x.com'), a = await t.signup('a@x.com'), b = await t.signup('b@x.com'), c = await t.signup('c@x.com'), id = await t.live(h); await t.give(h, 1112); for (const m of [a, b, c]) await t.watch(m, id); assert.equal(await t.total(h), 1000);
  const d = { title: 'Thank you box', totalPoints: 300, recipients: 2, method: 'EQUAL', openAfterMin: 1, durationSec: 60 }; const sum = await t.gb.preview(id, d, h.actor); assert.deepEqual([sum.reservePoints, sum.maxPaidOut, sum.returnedToYouIfNotPaid, sum.amounts, sum.fee], [300, 300, 0, 150, 'none']); assert.equal(await t.total(h), 1000);   // a preview reserves nothing
  await assert.rejects(t.gb.create(id, { ...d, totalPoints: 5000 }, t.key(), h.actor), code('INSUFFICIENT_POINTS')); assert.equal((await t.e.get('SELECT COUNT(*) c FROM live_gift_boxes')).c, 0); assert.equal(await t.total(h), 1000);
  await assert.rejects(t.gb.create(id, d, t.key(), a.actor), code('FORBIDDEN')); const box = await t.gb.create(id, d, 'box-key-0001', h.actor); assert.equal(await t.total(h), 700); assert.equal(box.phase, 'WAITING'); assert.equal((await t.gb.create(id, d, 'box-key-0001', h.actor)).duplicate, true); assert.equal(await t.total(h), 700); await t.books();
  await assert.rejects(t.gb.join(id, box.id, a.actor), code('NOT_OPEN_YET')); t.tick(61000); for (const m of [a, b, c]) await t.lv.state(id, { vid: (await t.e.get('SELECT vid FROM live_sessions WHERE member=? ORDER BY id DESC', m.id)).vid }, m.actor);
  await assert.rejects(t.gb.join(id, box.id, h.actor), code('FORBIDDEN')); assert.equal((await t.gb.join(id, box.id, a.actor)).duplicate, false); assert.equal((await t.gb.join(id, box.id, a.actor)).duplicate, true); await t.gb.join(id, box.id, b.actor); await assert.rejects(t.gb.join(id, box.id, c.actor), code('BOX_FULL'));
  assert.equal(await t.gb.tick(), 0); t.tick(61000);   // the host's phone is not needed: the server timer closes it
  assert.equal(await t.gb.tick(), 1); assert.equal(await t.gb.tick(), 0); assert.equal(await t.gb.settle(box.id), null); assert.equal(await t.total(a), 150); assert.equal(await t.total(b), 150); assert.equal(await t.total(c), 0); assert.equal(await t.total(h), 700); await t.books();
  const fin = await t.gb.status(id, box.id, h.actor); assert.deepEqual([fin.phase, fin.paidPoints, fin.refundedPoints], ['DONE', 300, 0]); assert.equal((await t.gb.myHistory(a.actor)).received[0].points, 150);
  // fixed reward, only one person joins: the rest comes back to the host
  const f = await t.gb.create(id, { title: 'Fixed', totalPoints: 100, recipients: 5, method: 'FIXED', fixedPoints: 10, openAfterMin: 0, durationSec: 30 }, t.key(), h.actor); assert.equal(await t.total(h), 600); await t.lv.state(id, { vid: (await t.e.get('SELECT vid FROM live_sessions WHERE member=? ORDER BY id DESC', c.id)).vid }, c.actor); await t.gb.join(id, f.id, c.actor); t.tick(31000); await t.gb.tick();
  assert.equal(await t.total(c), 10); assert.equal(await t.total(h), 690); await t.books();
  for (const bad of [{ method: 'EQUAL', totalPoints: 3, recipients: 5 }, { method: 'FIXED', totalPoints: 10, recipients: 3, fixedPoints: 4 }, { method: 'SCHEDULE', totalPoints: 10, recipients: 2, schedule: [8, 5] }, { method: 'SCHEDULE', totalPoints: 10, recipients: 2, schedule: [5] }, { method: 'LOTTERY', totalPoints: 10, recipients: 2 }]) await assert.rejects(t.gb.preview(id, { title: 'Bad box', ...bad }, h.actor));
});
test('LV9. when the stream ends: a box that has not opened is cancelled and fully returned; an open box is closed and paid to those who joined; nothing is lost', async () => {
  const t = await make(), h = await t.signup('h@x.com'), a = await t.signup('a@x.com'), id = await t.live(h); await t.give(h, 1112); await t.watch(a, id);
  const w = await t.gb.create(id, { title: 'Later box', totalPoints: 200, recipients: 2, method: 'EQUAL', openAfterMin: 30, durationSec: 60 }, t.key(), h.actor); const o = await t.gb.create(id, { title: 'Open now', totalPoints: 100, recipients: 4, method: 'FIXED', fixedPoints: 25, openAfterMin: 0, durationSec: 600 }, t.key(), h.actor); assert.equal(await t.total(h), 700);
  await t.lv.state(id, { vid: (await t.e.get('SELECT vid FROM live_sessions WHERE member=?', a.id)).vid }, a.actor); await t.gb.join(id, o.id, a.actor); await t.lv.end(id, h.actor);
  assert.equal(await t.total(a), 25); assert.equal(await t.total(h), 975); const ws = await t.e.get('SELECT status,refunded_points,paid_points FROM live_gift_boxes WHERE id=?', w.id); assert.deepEqual([ws.status, ws.refunded_points, ws.paid_points], ['CANCELLED', 200, 0]); await t.books();
  const idle = await t.live(h), x = await t.e.get('SELECT room FROM live_streams WHERE id=?', idle); await t.watch(a, idle); t.tick(16 * 60000); assert.equal(await t.lv.tick(), 1); assert.equal((await t.lv.info(idle, null)).status, 'ENDED'); assert.ok(x.room.startsWith('gv-') && x.room.length === 35);
});
test('LV10. LiveKit webhook: an unsigned or forged call is refused; a signed room_finished ends the stream once; repeats change nothing', async () => {
  const t = await make(), h = await t.signup('h@x.com'), id = await t.live(h), room = (await t.e.get('SELECT room FROM live_streams WHERE id=?', id)).room;
  const sign = async body => { const at = new AccessToken(ENV.LIVEKIT_API_KEY, ENV.LIVEKIT_API_SECRET); at.sha256 = crypto.createHash('sha256').update(body).digest('base64'); return await at.toJwt(); };
  const body = JSON.stringify({ event: 'room_finished', id: 'EV_1', createdAt: 1, room: { name: room } });
  await assert.rejects(t.lv.webhook(body, ''), Error); await assert.rejects(t.lv.webhook(body, await sign(body + ' ')), Error); assert.equal((await t.lv.info(id, null)).status, 'LIVE');
  const bad = new AccessToken('someone-else', ENV.LIVEKIT_API_SECRET); bad.sha256 = crypto.createHash('sha256').update(body).digest('base64'); await assert.rejects(t.lv.webhook(body, await bad.toJwt()), Error);
  assert.deepEqual(await t.lv.webhook(body, await sign(body)), { ok: true }); assert.equal((await t.lv.info(id, null)).status, 'ENDED'); assert.deepEqual(await t.lv.webhook(body, await sign(body)), { duplicate: true });
  assert.equal((await t.e.get('SELECT COUNT(*) c FROM live_provider_events')).c, 1);
});
test('LV11. over HTTP: public list and public join need no sign-in; members-only and every action need a session; admin settings are admin only; the webhook route checks the signature', async () => {
  const a = await assemble({ env: 'sandbox', secret: 'sec', scryptN: 1024, liveEnv: ENV, livekitClient: { createRoom: async () => {}, deleteRoom: async () => {} } }); await new Promise(r => a.server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + a.server.address().port;
  const call = async (method, path, tok, body) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined }); return { status: r.status, j: await r.json().catch(() => null) }; };
  try {
    const mk = async em => { const x = await a.accounts.register({ email: em, password: PW }); await a.accounts.verifyEmail(x.devToken); return (await a.accounts.login({ email: em, password: PW })).token; }, host = await mk('host@x.com'), viewer = await mk('view@x.com'), sup = signToken({ role: 'SUPER_ADMIN', sub: 'sup1' }, 'sec');
    assert.equal((await call('POST', '/live', host, { title: 'Hello world' })).status, 403); assert.equal((await call('POST', '/admin/live/settings', host, { enabled: true })).status, 403); assert.equal((await call('POST', '/admin/live/settings', sup, { enabled: true })).status, 200);
    const c = await call('POST', '/live', host, { title: 'Hello world', visibility: 'PUBLIC' }); assert.equal(c.status, 200); const id = c.j.id; assert.equal((await call('POST', `/live/${id}/start`, viewer)).status, 403); assert.equal((await call('POST', `/live/${id}/start`, host)).status, 200);
    const l = await call('GET', '/live'); assert.equal(l.status, 200); assert.equal(l.j.streams[0].id, id); assert.equal((await call('GET', '/live/gifts')).j.gifts.length >= 8, true);
    const j = await call('POST', `/live/${id}/join`); assert.equal(j.status, 200); assert.equal(j.j.role, 'VIEWER'); assert.ok(claims(j.j.token).video.canPublish === false); const s = await call('GET', `/live/${id}/state?vid=${j.j.vid}`); assert.equal(s.status, 200); assert.equal(s.j.viewers, 1);
    assert.equal((await call('POST', `/live/${id}/chat`, null, { text: 'hi' })).status, 401); assert.equal((await call('POST', `/live/${id}/gifts`, null, { giftId: 1, idemKey: 'abcdefgh' })).status, 401); assert.equal((await call('POST', `/live/${id}/guest-requests`)).status, 401);
    const mo = await call('POST', '/live', host, { title: 'Members only', visibility: 'MEMBERS' }); await call('POST', `/live/${mo.j.id}/start`, host); assert.equal((await call('POST', `/live/${mo.j.id}/join`)).status, 403); assert.equal((await call('POST', `/live/${mo.j.id}/join`, viewer)).status, 200);
    assert.equal((await call('POST', '/webhooks/livekit', null, { event: 'room_finished', id: 'EV_9', room: { name: 'x' } })).status, 401); assert.equal((await call('GET', '/live/LS-ABCDEF')).status, 404);
  } finally { a.server.close(); }
});
test('LV12. the books: Live adds one escrow account that is zero when no box is open, and the provider secret is never stored in the database', async () => {
  const t = await make(), h = await t.signup('h@x.com'); await t.give(h, 112); const id = await t.live(h); await t.gb.create(id, { title: 'Box for all', totalPoints: 50, recipients: 5, method: 'EQUAL', openAfterMin: 0, durationSec: 10 }, t.key(), h.actor);
  assert.equal(await t.e.balance('OBLIG_GIFTBOX'), 5000); await t.books(); t.tick(11000); await t.gb.tick(); assert.equal(await t.e.balance('OBLIG_GIFTBOX'), 0); assert.equal(await t.total(h), 100); await t.books();
  const dump = JSON.stringify(await t.e.all('SELECT * FROM live_config')) + JSON.stringify(await t.e.all('SELECT * FROM audit')); assert.ok(!dump.includes(ENV.LIVEKIT_API_SECRET));
});
test('LV13. invite by the 8-digit Member ID; requests and invitations are private to the host; the page learns what this member may go live as; a project can only go live for its owner', async () => {
  const t = await make(), h = await t.signup('h@x.com'), a = await t.signup('a@x.com'), v = await t.signup('v@x.com'), id = await t.live(h); await t.watch(v, id);
  const no = (await t.e.get('SELECT member_no FROM member_numbers WHERE member=?', a.id)).member_no; await t.lv.inviteGuest(id, { memberNo: no }, h.actor); await assert.rejects(t.lv.inviteGuest(id, { memberNo: '00000000' }, h.actor), code('NOT_FOUND'));
  assert.equal((await t.lv.state(id, {}, h.actor)).guests.length, 1); assert.equal((await t.lv.state(id, {}, v.actor)).guests.length, 0); assert.equal((await t.lv.state(id, {}, null)).guests.length, 0); await t.lv.answerInvite(id, true, a.actor); assert.equal((await t.lv.state(id, {}, v.actor)).guests.length, 1);
  const me = (await t.lv.state(id, {}, h.actor)).me; assert.deepEqual([me.host, me.moderator, me.guest], [true, true, null]); assert.equal((await t.lv.state(id, {}, a.actor)).me.guest, 'ACTIVE'); assert.equal((await t.lv.state(id, {}, null)).me, null);
  assert.deepEqual((await t.lv.me(h.actor)).projects, []); await t.lv.setOrganization({ member: h.id, name: 'Givana', official: true }, SUP); assert.deepEqual((await t.lv.me(h.actor)).organization, { name: 'Givana', official: true });
  await assert.rejects(t.lv.create({ title: 'Project live', subjectType: 'PROJECT', subjectRef: 'NOPE' }, a.actor), code('NOT_FOUND')); const g = await t.lv.create({ title: 'We are Givana', subjectType: 'GIVANA', asOrganization: true }, h.actor); assert.equal(g.host.official, true); assert.deepEqual(g.subject, { type: 'GIVANA', ref: 'GIVANA' });
  await t.lv.muteMember(id, { memberNo: no, minutes: 5 }, h.actor);
});
test('LV14. the join answer names the host identity for the stage layout; only moderators see who wrote a chat message', async () => {
  const t = await make(), h = await t.signup('h@x.com'), v = await t.signup('v@x.com'), id = await t.live(h), j = await t.watch(v, id); assert.equal(j.hostIdentity, h.id); await t.lv.postChat(id, 'hello all', v.actor);
  assert.equal((await t.lv.state(id, {}, v.actor)).chat[0].member, undefined); assert.equal((await t.lv.state(id, {}, null)).chat[0].member, undefined); assert.equal((await t.lv.state(id, {}, h.actor)).chat[0].member, v.id);
});

test('SOCIAL. tap-tap likes are capped, follow and unfollow work, a member cannot follow themself', async () => {
  const t = await make(), h = await t.signup('sh@x.com'), v = await t.signup('sv@x.com'), id = await t.live(h);
  assert.equal((await t.lv.like(id, { taps: 500 }, v.actor)).likes, 20);
  assert.equal((await t.lv.follow(id, { on: true }, v.actor)).followers, 1);
  assert.equal((await t.lv.follow(id, { on: true }, v.actor)).followers, 1);
  assert.equal((await t.lv.follow(id, { on: false }, v.actor)).followers, 0);
  await assert.rejects(t.lv.follow(id, {}, h.actor), code('BAD_REQUEST'));
});

test('SAFETY. five different reporters hold a live stream; an Admin restores it or upholds and bans; only the host allows recording', async () => {
  const t = await make(), h = await t.signup('rh@x.com'), id = await t.live(h), v = [];
  for (let i = 0; i < 5; i++) v.push(await t.signup('rv' + i + '@x.com'));
  await assert.rejects(t.lv.setRecording(id, { on: true }, v[0].actor), code('FORBIDDEN'));
  assert.equal((await t.lv.setRecording(id, { on: true }, h.actor)).recording, true);
  for (let i = 0; i < 4; i++) await t.lv.report(id, { reason: 'abusive speech' }, v[i].actor);
  await t.lv.report(id, { reason: 'again the same person' }, v[0].actor);
  await t.watch(v[0], id);
  await t.lv.report(id, { reason: 'indecent' }, v[4].actor);
  await assert.rejects(t.watch(v[0], id), code('BAD_STATE'));
  await assert.rejects(t.lv.decide(id, { uphold: false }, v[0].actor), code('FORBIDDEN'));
  await t.lv.decide(id, { uphold: false }, ADM); await t.watch(v[0], id);
  const h2 = await t.signup('rh2@x.com'), id2 = await t.live(h2);
  for (const x of v) await t.lv.report(id2, { reason: 'hate speech' }, x.actor);
  await t.lv.decide(id2, { uphold: true, action: 'DAYS7' }, ADM);
  await assert.rejects(t.live(h2), code('FORBIDDEN'));
  t.tick(8 * 86400e3); await t.live(h2);
});

test('ADS. one stream pays one price, split 50/50 solo and 25/25/50 with a guest present over 75%; the chosen ID is Super Admin only', async () => {
  const t = await make(), { attachLiveAds } = require('../src/liveads'), ads = await attachLiveAds(t.e || t.engine, t.lv, { minFollowers: 0, minLikers: 0 });
  const h = await t.signup('ad-h@x.com'), v = await t.signup('ad-v@x.com'), sup = { role: 'SUPER_ADMIN', id: 'sup' };
  await assert.rejects(ads.overview(ADM), code('FORBIDDEN'));
  await ads.setBeneficiary({ ref: 'PROJECT-1' }, sup);
  await ads.createCampaign({ sponsor: 'S', text: 'ad', price: 2, budget: 3, fundingRef: 'F1' }, sup);   // 3 ETB: one stream only
  const first = await t.live(h); await t.lv.like(first, { taps: 1 }, v.actor); await t.lv.follow(first, { on: true }, v.actor); await t.lv.end(first, h.actor);
  await ads.optIn({ on: true }, h.actor);
  const id = await t.live(h); await t.watch(v, id); t.tick(60000); await t.lv.end(id, h.actor);
  const r = await ads.report(id, h.actor);
  assert.deepEqual(r.ad, { hostCents: 100, guestCents: 0, chosenCents: 100 }); assert.ok(!JSON.stringify(r).includes('PROJECT-1'));
  await ads.createCampaign({ sponsor: 'S2', text: 'ad', price: 2, budget: 2, fundingRef: 'F2' }, sup);
  const g = await t.signup('ad-g@x.com'), duo = await t.live(h);
  await t.e.run("INSERT INTO live_sessions(stream_id,vid,identity,member,role,joined_ms,last_seen_ms) SELECT id,'Vtest','g',?,'GUEST',started_ms,started_ms+80000 FROM live_streams WHERE id=?", g.id, duo);
  t.tick(100000); await t.lv.end(duo, h.actor);
  assert.deepEqual((await ads.report(duo, h.actor)).ad, { hostCents: 50, guestCents: 50, chosenCents: 100 });
  const next = await t.live(h); assert.equal((await t.lv.social(next, v.actor)).ad, null);   // 1 ETB left does not buy a 2 ETB stream
});

test('SOCIAL2. inbox opens only between members who follow each other and block closes it; saved and weekly ranking work', async () => {
  const t = await make(), { attachSocial } = require('../src/social'), c = await attachSocial(t.e, t.lv);
  const a = await t.signup('dm-a@x.com'), b = await t.signup('dm-b@x.com');
  const no = async m => (await t.e.get('SELECT member_no FROM member_numbers WHERE member=?', m.id)).member_no, A = await no(a), B = await no(b);
  await assert.rejects(c.send(B, { text: 'hi' }, a.actor), code('FORBIDDEN'));
  await c.follow(B, {}, a.actor); await assert.rejects(c.send(B, { text: 'hi' }, a.actor), code('FORBIDDEN'));
  await c.follow(A, {}, b.actor); await c.send(B, { text: 'hi' }, a.actor);
  assert.equal((await c.inbox(b.actor)).threads[0].unread, 1); assert.equal((await c.thread(A, b.actor)).messages[0].text, 'hi');
  await c.block(A, {}, b.actor); await assert.rejects(c.send(B, { text: 'again' }, a.actor), code('FORBIDDEN'));
  const id = await t.live(a); await t.lv.like(id, { taps: 3 }, b.actor); await c.save(id, {}, b.actor);
  const h = await c.hub(b.actor); assert.deepEqual([h.saved, h.following, h.ranking[0].likes], [[id], [id], 3]);
});

test('GATE. new Ethiopian members must pay, may skip once for 24h, then are locked; foreign members are not gated; country cannot be changed', async () => {
  const t = await make(), { attachGate } = require('../src/gate'), regs = []; const e = t.e;
  const before = e.registrationHooks.length, g = await attachGate(e, { settings: async () => ({ enabled: true }) }), hook = e.registrationHooks[before];
  await e.run('CREATE TABLE IF NOT EXISTS manual_payments (member TEXT, kind TEXT, status TEXT, created_ms INTEGER)').catch(() => {});
  const a = await t.signup('gt-a@x.com'); await e.run('DELETE FROM member_profile WHERE member=?', a.id); await hook({ member: a.id, country: 'ET' });
  let s = await g.status(a.actor); assert.deepEqual([s.mustPay, s.canSkip, s.locked], [true, true, true]);
  s = await g.skip(a.actor); assert.equal(s.locked, false); t.tick(1000); await e.run('INSERT INTO sessions(user_id,token_hash,created_ms,expires_ms) SELECT id,?,?,? FROM users WHERE member=?', 'again', e.clock(), e.clock() + 1000, a.id); await g.skip(a.actor); assert.equal((await g.status(a.actor)).locked, true);
  assert.equal((await g.save({ country: 'US' }, a.actor)).country, 'ET');
  const b = await t.signup('gt-b@x.com'); await e.run('DELETE FROM member_profile WHERE member=?', b.id); await hook({ member: b.id, country: 'US' }); assert.equal((await g.status(b.actor)).mustPay, false);
});

test('TREASURY. Super Admin only; bank balances follow approved transfers by a second person; ad money is booked to the sponsor group', async () => {
  const t = await make(), { attachTreasury } = require('../src/treasury'), { attachLiveAds } = require('../src/liveads'), y = await attachTreasury(t.e);
  const s1 = { role: 'SUPER_ADMIN', id: 's1' }, s2 = { role: 'SUPER_ADMIN', id: 's2' };
  await t.e.run('CREATE TABLE IF NOT EXISTS manual_payments (member TEXT, kind TEXT, status TEXT, verified_amount_minor INTEGER, approved_ms INTEGER, created_ms INTEGER)').catch(() => {});
  await assert.rejects(y.overview(ADM), code('FORBIDDEN'));
  await assert.rejects(y.addAccount({ group: 'STANDARD', bank: 'Abay', branch: 'CMC', number: '1111', opening: 0 }, s1), code('BAD_REQUEST'));
  await y.addBank({ name: 'Abay' }, s1);
  await y.addAccount({ group: 'STANDARD', bank: 'Abay', branch: 'CMC', number: '10986558865', opening: 100000 }, s1);
  let o = await y.addAccount({ group: 'REWARD_ACCOUNT', bank: 'Abay', branch: 'CMC', number: '2222', opening: 0 }, s1);
  const [a, b] = [o.groups[0].accounts[0], o.groups[1].accounts[0]]; assert.equal(a.last4, '8865');
  const pay = await y.payTo(t.signupActor || s1); assert.equal(pay.REGISTRATION.number, '10986558865'); assert.equal(pay.SPONSOR_AD, null);
  o = await y.move({ from: a.id, to: b.id, amount: 30, bankRef: 'R1' }, s1);
  await assert.rejects(y.decide(o.moves[0].id, { approve: true }, s1), code('FORBIDDEN'));
  o = await y.decide(o.moves[0].id, { approve: true }, s2);
  assert.deepEqual([o.groups[0].accounts[0].bankMinor, o.groups[1].accounts[0].bankMinor], [9997000, 3000]);
  const ads = await attachLiveAds(t.e, t.lv); await ads.createCampaign({ sponsor: 'S', text: 'x', price: 2, budget: 50, fundingRef: 'FT' }, s1);
  assert.equal((await y.overview(s1)).groups[4].systemMinor, 5000);
});

test('PAYOUT. host shares become points once a whole birr has built up, never twice', async () => {
  const t = await make(), { attachLiveAds } = require('../src/liveads'), ads = await attachLiveAds(t.e, t.lv, { wallet: t.w, minFollowers: 0, minLikers: 0 });
  const h = await t.signup('po-h@x.com'), v = await t.signup('po-v@x.com'), sup = { role: 'SUPER_ADMIN', id: 'sup' };
  await ads.setBeneficiary({ ref: 'PROJECT-1' }, sup); await ads.createCampaign({ sponsor: 'S', text: 'ad', price: 1, budget: 10, fundingRef: 'PO1' }, sup);
  const first = await t.live(h); await t.lv.like(first, { taps: 1 }, v.actor); await t.lv.follow(first, {}, v.actor); await t.lv.end(first, h.actor);
  await ads.optIn({ on: true }, h.actor);
  const play = async () => { const id = await t.live(h); await t.watch(v, id); t.tick(60000); await t.lv.end(id, h.actor); };
  await play(); assert.equal(await t.w.balance(h.id, 'LIVE_AD'), 0);
  await play(); assert.equal(await t.w.balance(h.id, 'LIVE_AD'), 1);
  await play(); assert.equal(await t.w.balance(h.id, 'LIVE_AD'), 1);
  assert.equal(await t.e.balance('OBLIG_LIVE_AD'), 100); await t.books();
});

test('PHOTO. the Live host picture is the account picture and changes with it', async () => {
  const t = await make(), { attachGate } = require('../src/gate'), g = await attachGate(t.e, { settings: async () => ({ enabled: false }) });
  await t.e.run('CREATE TABLE IF NOT EXISTS manual_payments (member TEXT, kind TEXT, status TEXT, verified_amount_minor INTEGER, approved_ms INTEGER, created_ms INTEGER)'); t.lv.photoOf = g.photo; const h = await t.signup('pic@x.com'), id = await t.live(h);
  assert.equal((await t.lv.info(id, h.actor)).host.photo, '');
  await g.save({ country: 'ET', photo: 'data:image/png;base64,AAAA' }, h.actor);
  assert.equal((await t.lv.info(id, h.actor)).host.photo, 'data:image/png;base64,AAAA');
});
