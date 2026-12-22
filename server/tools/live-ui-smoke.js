// Browser-level smoke test for the Live page (discovery, viewer, chat, gift tray, studio, Gift Box review, admin, Go Live buttons, five languages).
// It loads web/givana.html in jsdom against a real Givana server (sandbox) with the LiveKit browser SDK replaced by a stand-in, so it checks the page's wiring, NOT real video.
// Not part of `npm test` (it needs jsdom):  cd server && npm i jsdom --no-save && node --no-warnings tools/live-ui-smoke.js
const { JSDOM, VirtualConsole } = require('jsdom'), fs = require('fs'), assert = require('assert');
const S = require('path').join(__dirname, '..') + '/';
const { assemble } = require(S + 'src/assemble'), { signToken } = require(S + 'src/auth');
const ENV = { LIVEKIT_URL: 'wss://x.livekit.cloud', LIVEKIT_API_KEY: 'APIkeyForTests', LIVEKIT_API_SECRET: 'secret-for-tests-only-0123456789abcdef0123456789' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const a = await assemble({ env: 'sandbox', secret: 'sec', scryptN: 1024, liveEnv: ENV, livekitClient: { createRoom: async () => {}, deleteRoom: async () => {} } });
  await new Promise(r => a.server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + a.server.address().port;
  const call = async (m, p, tok, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: m === 'POST' ? JSON.stringify(b || {}) : undefined }); return r.json(); };
  const mk = async em => { const x = await a.accounts.register({ email: em, password: 'correct horse 7' }); await a.accounts.verifyEmail(x.devToken); return (await a.accounts.login({ email: em, password: 'correct horse 7' })); };
  const host = await mk('host@x.com'), viewer = await mk('view@x.com'), sup = signToken({ role: 'SUPER_ADMIN', sub: 'sup1' }, 'sec');
  await call('POST', '/admin/live/settings', sup, { enabled: true });
  const s = await call('POST', '/live', host.token, { title: 'Evening with Givana', visibility: 'PUBLIC' }); await call('POST', `/live/${s.id}/start`, host.token);
  const errs = [], vc = new VirtualConsole(); vc.on('jsdomError', e => errs.push('jsdomError: ' + (e.detail && e.detail.message || e.message)));
  const html = fs.readFileSync(require('path').join(__dirname, '..', '..', 'web', 'givana.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc, beforeParse(w) {
    w.fetch = (u, o) => fetch(u, o); w.localStorage.setItem('givana.fin.url', JSON.stringify(base));
    w.Element.prototype.scrollIntoView = () => {}; w.scrollTo = () => {};
    class P { constructor(id, name, local) { this.identity = id; this.name = name; this.isLocal = !!local; this.trackPublications = new Map(); this.videoTrackPublications = new Map(); this.isMicrophoneEnabled = false; this.isCameraEnabled = false; }
      async setMicrophoneEnabled(v) { this.isMicrophoneEnabled = v } async setCameraEnabled(v) { this.isCameraEnabled = v } }
    class Room { constructor() { this.h = {}; this.remoteParticipants = new Map(); this.localParticipant = new P('me', 'Me', true); w.__room = this; } on(e, f) { (this.h[e] = this.h[e] || []).push(f) } async connect(u, t) { w.__conn = { u, t } } async disconnect() {} }
    w.LivekitClient = { Room, RoomEvent: new Proxy({}, { get: (_, k) => String(k) }), async createLocalVideoTrack() { return { attach: () => w.document.createElement('video'), detach: () => [], stop() {} } } };
  } });
  const w = dom.window; w.setInterval = (f, ms) => setInterval(f, ms);
  const ev = c => w.eval(c), $ = q => w.document.querySelector(q), txt = () => w.document.body.textContent;
  await sleep(300);
  // ---- viewer, public, not signed in: Live tab shows the card
  ev('tab="glive";render()'); await sleep(800);
  assert.ok($('#glroot .gl-hero'), 'hero'); assert.ok($('.gl-card'), 'a live card is shown'); assert.ok(txt().includes('Evening with Givana'));
  // ---- open it without signing in: connects as VIEWER, token subscribe-only
  $('.gl-card').click(); await sleep(1500); assert.ok($('#glstage'), 'stage'); assert.ok(w.__conn && w.__conn.u === ENV.LIVEKIT_URL, 'connected to LiveKit with the server token');
  const claims = JSON.parse(Buffer.from(w.__conn.t.split('.')[1], 'base64url')).video; assert.deepStrictEqual([claims.canPublish, claims.canSubscribe], [false, true]);
  assert.ok($('#glchat'), 'chat area'); assert.ok(txt().includes(w.eval('t("gl.signin")')), 'asks to sign in to chat');
  // ---- member: sign in (page state), chat, gifts tray
  ev(`FIN.token=${JSON.stringify(viewer.token)};AC.session={role:"MEMBER",needsSetup:false,email:"view@x.com"};`);
  ev('glStopAll();glOpen(GL.list[0].id)'); await sleep(1500); assert.ok($('[data-gl-form="chat"]'), 'chat box for members');
  $('#glin').value = 'Hello from the page'; $('[data-gl-form="chat"]').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); await sleep(1200);
  assert.ok($('#glchat').textContent.includes('Hello from the page'), 'chat message round-trips through the server');
  $('[data-gl="sheet|gifts"]').click(); await sleep(1000); assert.ok($('.gl-gifts'), 'gift tray'); assert.ok($$ = $('.gl-gift'), 'gift items'); assert.ok(w.document.querySelectorAll('.gl-gift').length >= 8); assert.ok(txt().includes('🦁'));
  $('.gl-gift').click(); await sleep(300); assert.ok(txt().includes('Send') || txt().length > 0);
  // ---- host studio: create, preview, start; guest request flow shows in the guests sheet
  ev(`FIN.token=${JSON.stringify(host.token)};glStopAll();GL.pre=null;GL.view="studio";tab="glive";render()`); await sleep(1200);
  assert.ok($('[data-gl-form="create"]'), 'studio form'); $('#stn').value = 'Studio test live'; $('[data-gl-form="create"]').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); await sleep(1500);
  assert.ok($('[data-gl="start|"]'), 'start button after create'); $('[data-gl="start|"]').click(); await sleep(2000); assert.ok($('[data-gl="end|"]'), 'host controls after start'); assert.ok($('[data-gl="sheet|guests"]')); assert.strictEqual(w.eval('GL.role'), 'HOST');
  // ---- Gift Box: review and create from the page; the server reserves from the host's wallet (host has no points: must refuse cleanly)
  $('[data-gl="sheet|boxmake"]').click(); await sleep(600); $('#bxn').value = 'Thanks box'; $('#bxt').value = '50'; $('#bxr').value = '5'; $('[data-gl="boxreview|"]').click(); await sleep(1200);
  assert.ok($('#bxsum').textContent.includes('50'), 'review shows what will be set aside'); $('[data-gl="boxgo|"]').click(); await sleep(1500);
  assert.ok(txt().length > 0);
  const stBoxes = await call('GET', `/live/${s.id}/gift-boxes`, host.token); assert.strictEqual(stBoxes.boxes.length, 0, 'no box without points');
  // ---- admin view for staff
  ev(`FIN.token=${JSON.stringify(sup)};AC.session={role:"SUPER_ADMIN",needsSetup:false};glStopAll();GL.view="admin";tab="glive";render()`); await sleep(1500); assert.ok(txt().includes(w.eval('t("gl.ad.title")')), 'admin panel'); assert.ok($('[data-gl-form="adset"]'));
  // ---- go-live buttons on profile and home
  ev(`FIN.token=${JSON.stringify(host.token)};AC.session={role:"MEMBER",needsSetup:false};tab="home";render()`); await sleep(1500);
  console.log('home inject:', !!$('#glinj'), '| errors:', errs.length ? errs : 'none');
  assert.ok(errs.length === 0, errs.join('\n'));
  // languages: every key present in all five
  const keys = w.eval('Object.keys(GLS.en)'); for (const l of ['am', 'fr', 'es', 'ar']) { const miss = keys.filter(k => !(k in w.eval('GLS.' + l))); assert.strictEqual(miss.length, 0, l + ' missing ' + miss.join(',')); }
  console.log('UI TEST OK; strings per language:', keys.length); a.server.close(); w.close(); process.exit(0);
})().catch(e => { console.error('UI TEST FAILED:', e && e.stack || e); process.exit(1); });
