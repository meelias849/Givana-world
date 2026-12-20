'use strict';
// Runs the S17 screen code exactly as shipped in web/givana.html (extracted between its markers) against the REAL server over HTTP.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('fs'), path = require('path'), vm = require('vm');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachShop } = require('../src/shop'), { attachUnifiedWallet } = require('../src/unified'), { attachReferrals } = require('../src/referrals'), { attachMarketplace } = require('../src/marketplace');
const { attachWallet } = require('../src/wallet'), { attachPurchases } = require('../src/purchases'), { attachTransfers } = require('../src/transfers'), { attachBankRecon } = require('../src/bankrecon');
const { buildServer } = require('../src/app'), { signToken } = require('../src/auth');
const HTML = fs.readFileSync(path.join(__dirname, '../../web/givana.html'), 'utf8');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, PW = 'correct horse 7';
const between = (a, b) => { const i = HTML.indexOf(a), j = HTML.indexOf(b, i); assert.ok(i > 0 && j > i, a); return HTML.slice(i, j); };
const BNAPI = HTML.slice(HTML.indexOf('async function bnApi('), HTML.indexOf('const bnFile='));
const S17 = between('/* ===== S17:', '/* ===== end S17 ===== */').replace(/\{const _w2=wallet;[^\n]*\n/, '').replace(/\{const _a2=admin;[^\n]*\n/, '') + '\n' + between('/* ===== S18:', '/* ===== end S18 ===== */').replace(/\{const _n2=network;[^\n]*\n/, '') + '\n' + between('/* ===== S19:', '/* ===== end S19 ===== */').replace(/^\{const _[a-z0-9]+=(wallet|network|admin);.*$/gm, '') + '\n' + between('/* ===== S20:', '/* ===== end S20 ===== */').replace(/^\{const _[a-z0-9]+=(wallet|network|admin);.*$/gm, '') + '\n' + between('/* ===== S21:', '/* ===== end S21 ===== */').replace(/^\{const _[a-z0-9]+=(wallet|network|admin);.*$/gm, '');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function boot(acc = {}) {
  const mails = [];
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t });
  const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true, mailer: async m => { mails.push(m); }, ...acc }), w = attachWallet(e), pu = await attachPurchases(e, w), tr = await attachTransfers(e, w, a), br = await attachBankRecon(e); const rf = await attachReferrals(e, w, {}); const mk = await attachMarketplace(e, w); const uw = await attachUnifiedWallet(e, w); const shop = await attachShop(e);
  const srv = buildServer({ engine: e, benefits: b, accounts: a, purchases: pu, transfers: tr, marketplace: mk, unified: uw, shop, referrals: rf, bankRecon: br, wallet: w, secret: 'sec', env: 'sandbox', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + srv.address().port;
  const signup = async email => { const x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); const l = await a.login({ email, password: PW }); return { token: l.token, id: (await e.get('SELECT member FROM users WHERE email=?', email)).member }; };
  const screen = (token, extra = {}) => { const ctx = { FIN: { url, token }, esc, fetch, crypto: require('crypto').webcrypto, Date, Number, String, encodeURIComponent, $: () => null, document: {}, tab: 'wallet', store: { set() {}, get() { return ''; } }, render() {}, ...extra }; vm.createContext(ctx); vm.runInContext(BNAPI + '\n' + S17 + '\nthis.PT=PT;this.BK=BK;this.s17Err=s17Err;this.s18NetHtml=s18NetHtml;this.AC=AC;this.s19Html=s19Html;this.s19Err=s19Err;this.s19Login=s19Login;this.s19Register=s19Register;this.s19Verify=s19Verify;this.s19Forgot=s19Forgot;this.s19Reset=s19Reset;this.s19Logout=s19Logout;this.s19Mfa=s19Mfa;this.s19SetupStart=s19SetupStart;this.s19SetupEnable=s19SetupEnable;this.s20Html=s20Html;this.SH=SH;this.s21Load=s21Load;this.s21Html=s21Html;this.s21Redeem=s21Redeem;this.s17Fee=s17Fee;', ctx); return ctx; };
  return { mails, e, a, pu, tr, br, mk, srv, url, signup, screen, adv: ms => { t += ms; }, now: () => t, F: e.foundation };
}
const fund = async (e, pu, member, amount, n) => { const i = await pu.createIntent({ member, amount, idemKey: 'fund-' + n + '-0000' }); await pu.ingest({ provider: 'SANDBOX', providerRef: 'fp' + n, status: 'SUCCEEDED', currency: 'ETB', amountMinor: i.grossMinor, intentRef: i.ref, sandbox: true }); };

test('F1. the member screens work end to end against the real server: Member ID, balances, purchase quote, transfer, history', async () => {
  const { e, pu, tr, srv, signup, screen } = await boot();
  try {
    const a = await signup('a@example.com'), b = await signup('b@example.com'); await pu.configure({ enabled: true }, SUP); await fund(e, pu, a.id, '100', 1);   // 90 points
    const A = screen(a.token), B = screen(b.token);
    const d = await A.s17Load(); assert.match(d.no, /^\d{8}$/); assert.equal(d.w.total, 90); assert.deepEqual(d.w.sources.filter(x => x.points).map(x => [x.source, x.points]), [['PURCHASED', 90]]);
    A.PT.amount = '100'; await A.s17Quote(); assert.equal(A.PT.quote.points, 90); assert.equal(A.PT.quote.enabled, true);
    Object.assign(A.PT, d); let html = A.s17MemberHtml(); assert.ok(html.includes(d.no) && html.includes('Purchased points') && html.includes('Total: <b id="ptstotal">90 points</b>') && html.includes('Task points') && html.includes('waiting for approval') && html.includes('90 points') && html.includes('Start purchase') && html.includes('90 points') && html.includes('10.00 ETB'));
    await A.s17Buy(); assert.match(A.PT.intent.ref, /^PP-/); assert.equal(A.PT.key, null);
    const bd = await B.s17Load(); await tr.configure({ enabled: true }, SUP);
    A.PT.to = bd.no; A.PT.pts = '50'; await A.s17Fee(); assert.deepEqual([A.PT.tq.feePoints, A.PT.tq.receivedPoints], [5, 45]); assert.equal(A.PT.look.memberNo, bd.no); assert.ok(A.s17MemberHtml().includes('Recipient: <b>') && A.s17MemberHtml().includes('Make sure this is the person you mean')); assert.equal(A.PT.look.identity.includes('lvl1@example.com'), false);
    await A.s17Send('wrong password 1'); assert.equal(A.PT.ok, false); assert.equal(A.PT.msg, 'Your password was not accepted.'); assert.ok(A.PT.key, 'the same attempt key is kept for a retry');
    const key = A.PT.key; await A.s17Send(PW); assert.equal(A.PT.ok, true); assert.match(A.PT.msg, /Sent 50 points to Member ID \d{8}\. They received 45; the fee \(5\) went to the Edir & Badge Account\./); assert.notEqual(A.PT.key, key);
    Object.assign(A.PT, await A.s17Load()); html = A.s17MemberHtml(); assert.ok(html.includes('40 points') && html.includes('Sent 50 points to Member ID ' + bd.no));
    Object.assign(B.PT, await B.s17Load()); html = B.s17MemberHtml(); assert.ok(html.includes('45 points') && html.includes('Received 45 points from Member ID ' + d.no) && !html.includes('fee'.concat(' 5')));
    await A.s17Send(PW); assert.equal(A.PT.ok, false);   // a new request with 0 points left in the field: refused, nothing moves
    // gift: chosen in the panel, no fee, shown as a gift on both sides; the point type selector lists only types that can be sent
    html = A.s17MemberHtml(); assert.ok(html.includes('id="ptskind"') && html.includes('Gift (5% to Edir &amp; Badge)') || html.includes('Gift (5% to Edir & Badge)') && html.includes('id="ptscat"') && html.includes('Purchased points (40)'));
    A.PT.kind = 'GIFT'; A.PT.cat = 'PURCHASED'; A.PT.pts = '25'; await A.s17Fee(); assert.deepEqual([A.PT.tq.kind, A.PT.tq.feePoints, A.PT.tq.receivedPoints], ['GIFT', 2, 23]);
    await A.s17Send(PW); assert.equal(A.PT.ok, true); assert.match(A.PT.msg, /Gift sent: 25 points to Member ID \d{8}\. They received 23; the 5% gift fee \(2\) went to the Edir & Badge Account\./);
    Object.assign(A.PT, await A.s17Load()); html = A.s17MemberHtml(); assert.ok(html.includes('Gift of 25 points to Member ID ' + bd.no));
    Object.assign(B.PT, await B.s17Load()); html = B.s17MemberHtml(); assert.ok(html.includes('Gift received: 23 points from Member ID ' + d.no));
  } finally { srv.close(); }
});
test('F2. friendly messages when a feature is off or input is wrong; nothing is sent twice while a request is running', async () => {
  const { e, pu, tr, srv, signup, screen } = await boot();
  try {
    const a = await signup('a@example.com'), b = await signup('b@example.com'), A = screen(a.token), bd = await screen(b.token).s17Load();
    A.PT.amount = '100'; await A.s17Quote(); assert.equal(A.PT.quote.enabled, false); Object.assign(A.PT, await A.s17Load()); assert.ok(A.s17MemberHtml().includes('Point purchases are not available yet.') && !A.s17MemberHtml().includes('Start purchase'));
    await A.s17Buy(); assert.equal(A.PT.msg, 'This is not available yet.');
    A.PT.to = bd.no; A.PT.pts = '50'; await A.s17Fee(); assert.equal(A.PT.tq.enabled, false); assert.ok(A.PT.look); assert.ok(/disabled/.test(A.s17MemberHtml().match(/id="ptssend"[^>]*>/)[0]));
    await A.s17Send(PW); assert.equal(A.PT.msg, 'This is not available yet.');
    await tr.configure({ enabled: true }, SUP); A.PT.pts = '5'; await A.s17Fee(); assert.match(A.PT.msg, /minimum/i); A.PT.pts = '30'; A.PT.to = '1234'; await A.s17Fee(); assert.equal(A.PT.msg, 'A Member ID is exactly 8 digits.'); assert.equal(A.PT.look, null);
    A.PT.to = bd.no; await A.s17Fee(); await A.s17Send(PW); assert.equal(A.PT.msg, 'You do not have enough points.');
    A.PT.sending = true; A.PT.msg = 'x'; await A.s17Send(PW); assert.equal(A.PT.msg, 'x');   // a second click while one is running does nothing
  } finally { srv.close(); }
});
test('F3. the bank screens work end to end: statements, difference, resolve by a different Admin, movement and confirmation', async () => {
  const { e, pu, br, srv, signup, screen, F, adv, now } = await boot();
  try {
    await F.createBankAccount({ code: 'COLLECTION_1', label: 'Collection', type: 'COLLECTION', bankName: 'Bank A', last4: '1111' }, SUP); await F.createBankAccount({ code: 'PAYOUT_1', label: 'Donation payout', type: 'DONATION_PAYOUT', bankName: 'Bank B', last4: '2222' }, SUP);
    const m = await signup('m@example.com'); await pu.configure({ enabled: true }, SUP); await fund(e, pu, m.id, '100', 2); adv(5000);
    const fin = screen(signToken({ role: 'FINANCE', sub: 'fin1' }, 'sec'), { tab: 'admin' }), adm = screen(signToken({ role: 'ADMIN', sub: 'adm1' }, 'sec'), { tab: 'admin' });
    Object.assign(fin.BK, await fin.s17BankLoad()); assert.ok(fin.s17BankHtml().includes('COLLECTION_1') && fin.s17BankHtml().includes('Record statements') && fin.s17BankHtml().includes('100.00 ETB'));
    const iso = new Date(now()).toISOString().slice(0, 16).replace('T', ' ');
    const r = await fin.s17BankStatements(iso, [{ bank: 'COLLECTION_1', balance: '90', reference: 'STMT-A-1' }, { bank: 'PAYOUT_1', balance: '0', reference: 'STMT-B-1' }], 'test');
    assert.equal(r.status, 'OPEN'); assert.equal(r.difference_minor, -1000); assert.equal(fin.BK.keyR, null);
    await assert.rejects(fin.s17BankStatements('not a time', [], ''), /YYYY-MM-DD/);
    Object.assign(adm.BK, await adm.s17BankLoad()); assert.ok(adm.s17BankHtml().includes('data-bres="' + r.id + '"'));
    await assert.rejects(adm.bnApi(`/admin/bank-reconciliations/${r.id}/resolve`, { method: 'POST', body: { note: 'short' } }), e2 => e2.code === 'BAD_REQUEST');
    await adm.bnApi(`/admin/bank-reconciliations/${r.id}/resolve`, { method: 'POST', body: { note: 'Bank charge of 10.00 shown on the 9 Jan statement' } });
    const mv = await fin.s17BankMove({ fromBank: 'COLLECTION_1', toBank: 'PAYOUT_1', amount: '25', bankReference: 'TRF-77' }); assert.equal(mv.status, 'RECORDED');
    await assert.rejects(fin.bnApi(`/admin/bank-movements/${mv.id}/confirm`, { method: 'POST', body: { note: 'self confirm attempt' } }), e2 => e2.code === 'FORBIDDEN' || e2.code === 'SELF_APPROVAL');
    await adm.bnApi(`/admin/bank-movements/${mv.id}/confirm`, { method: 'POST', body: { note: 'seen on both statements' } });
    Object.assign(adm.BK, await adm.s17BankLoad()); const html = adm.s17BankHtml(); assert.ok(html.includes('RESOLVED') && html.includes('CONFIRMED') && html.includes('TRF-77'));
    assert.equal(adm.s17Err({ code: 'SELF_APPROVAL' }), 'A different person must do this step.'); assert.equal((await e.reconcile({ role: 'ADMIN', id: 'adm1' })).ok, true);
  } finally { srv.close(); }
});
test('F4. everything shown comes back escaped: a hostile name or reference cannot inject markup', async () => {
  const { srv, screen } = await boot();
  try {
    const A = screen('x'); A.PT.no = '<img src=x onerror=alert(1)>'; A.PT.w = { total: '<img>', note: '<b>n</b>', sources: [{ label: '<script>1</script>', earnedFrom: '<u>x</u>', points: 5, spendable: true, transferable: false, pendingApproval: ['<s>'] }], recent: [{ ts: 1, sourceLabel: '<q>', typeLabel: '<em>', points: 1 }] }; A.PT.hist = [{ direction: 'SENT', createdMs: 1, points: 1, recipientMemberNo: '"><b>', feePoints: 0, receivedPoints: 1 }];
    A.PT.msg = '<i>msg</i>'; const h = A.s17MemberHtml(); assert.equal(/<img|<script|<b>|<i>/.test(h.replace(/<b[ >]|<b>\d/g, '')), false, h.slice(0, 400));
    A.BK.pos = { asOfMs: 1, heldTotalMinor: 0, unassignedEntitlementMinor: 0, lastReconciliation: null, banks: [{ bank: '<u>X</u>', label: '<s>', entitledMinor: 0, lastStatementMinor: null, movementsSinceMinor: 0, dueMinor: null }] }; A.BK.recs = []; A.BK.mvs = [{ id: 1, ref: '<q>', from_bank: 'A', to_bank: 'B', amount_minor: 1, bank_reference: '<em>', status: 'RECORDED' }];
    const k = A.s17BankHtml(); assert.equal(/<u>|<s>|<q>|<em>/.test(k), false);
  } finally { srv.close(); }
});

test('F5. the Network Points panel shows only what the server created (own rewards, cap, flags), escaped, with no buyer details', async () => {
  const { e, mk, srv, signup, screen } = await boot();
  try {
    const A = await signup('buyer@example.com'), B = await signup('lvl1@example.com'); await mk.configure({ enabled: true }, SUP);
    await e.run("INSERT INTO referrals(referrer,referred,code,registered_ms,status) VALUES (?,?,?,?,'QUALIFIED')", B.id, A.id, 'C1', 1);
    await e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'm1', status: 'SUCCEEDED', kind: 'MONTHLY', member: B.id, amountMinor: 10000, currency: 'ETB', sandbox: true });
    await mk.ingestSale({ provider: 'SANDBOX', providerRef: 'sale-f5', status: 'SUCCEEDED', currency: 'ETB', amountMinor: 1000000, member: A.id, sponsor: 'Secret Sponsor', productRef: 'Secret Product', sandbox: true });
    const S = screen(B.token), d = await S.bnApi('/me/network'), html = S.s18NetHtml(d);
    assert.ok(html.includes('50 points') && html.includes('50 / 5000') && html.includes('4950 left') && html.includes('Level 1') && html.includes('cannot yet be transferred, spent or withdrawn') && html.includes('monthly income is not active'));
    assert.equal(/Secret|@example|MS-|buyer@/i.test(html), false);   // no sponsor, product, sale reference or buyer identity
    assert.ok(S.s18NetHtml({ totalPoints: '<img>', period: '<b>', earnedThisMonth: 0, monthlyCapPoints: 1, remainingThisMonth: 1, recent: [{ createdMs: 1, level: '<i>', points: 1 }] }).includes('&lt;img&gt;'));
  } finally { srv.close(); }
});
test('F6. the page carries no Base Points and no browser-side Network reward maths', () => {
  assert.equal(/Base points|base points|lvbase|S\.lv\.base|S\.net\b|Monthly base points|"ncap"|id="nb/i.test(HTML.replace(/delete S\.lv\.base;/g, '')), false);   // the only mention left purges an old saved value
  assert.equal(/postAs\([^)]*"NETWORK_REWARD"/.test(HTML), false);                       // nothing in the page creates Network Points
  assert.ok(HTML.includes('S18: Network Points'));
});

test('F7. account screens end to end against the real server: register, verify, sign in, use the token, sign out, reset the password', async () => {
  const { mails, srv, url, screen } = await boot();
  try {
    const P = screen('', {}); P.FIN.url = ''; const PW1 = 'correct horse 7', PW2 = 'another horse 99';
    assert.equal(await P.s19Register(url, 'new@example.com', PW1, 'different', ''), false); assert.equal(P.AC.msg, 'The two passwords are not the same.');
    assert.equal(await P.s19Register('not a url', 'new@example.com', PW1, PW1, ''), false); assert.match(P.AC.msg, /server address/);
    assert.equal(await P.s19Register(url, 'new@example.com', 'short', 'short', ''), false); assert.match(P.AC.msg, /at least 10 characters/);
    assert.equal(await P.s19Register(url, 'not-an-email', PW1, PW1, ''), false); assert.equal(P.AC.msg, 'Enter a valid email address.');
    assert.equal(await P.s19Register(url, 'new@example.com', PW1, PW1, ''), true); assert.equal(P.AC.mode, 'verify'); assert.match(P.AC.msg, /If this email address can be registered/);   // the same words whether or not the address exists
    assert.equal(await P.s19Login(url, 'new@example.com', PW1), false); assert.equal(P.AC.mode, 'verify'); assert.equal(P.AC.msg, 'Please verify your email address first.');
    assert.equal(await P.s19Verify(url, 'wrong-code'), false); assert.match(P.AC.msg, /invalid or has expired/);
    const verifyMail = mails.find(m => m.to === 'new@example.com' && /verif/i.test(m.kind)); assert.ok(verifyMail, JSON.stringify(mails.map(m => m.kind)));
    assert.equal(await P.s19Verify(url, ' ' + verifyMail.token + ' '), true); assert.equal(P.AC.mode, 'signin'); assert.match(P.AC.msg, /verified/);
    assert.equal(await P.s19Login(url, 'new@example.com', 'wrong password 1'), false); assert.equal(P.AC.msg, 'Email or password is wrong.'); assert.equal(P.FIN.token, '');
    assert.equal(await P.s19Login(url, 'new@example.com', PW1), true); assert.ok(P.FIN.token); assert.equal(P.AC.session.role, 'MEMBER');
    assert.match((await P.bnApi('/me/member-id')).memberNo, /^\d{8}$/);                          // the signed-in session works for the real screens
    assert.equal(JSON.stringify(P.AC).includes(PW1), false); assert.equal(P.s19Html().includes(PW1), false); assert.ok(P.s19Html().includes('Sign out'));
    const old = P.FIN.token; assert.equal(await P.s19Logout(), true); assert.equal(P.FIN.token, ''); assert.equal(P.AC.session, null);
    await assert.rejects(P.bnApi('/me/member-id', { token: old }), () => true); const hdr = await fetch(url + '/me/member-id', { headers: { authorization: 'Bearer ' + old } }); assert.equal(hdr.status, 401);   // the server ended it too
    assert.equal(await P.s19Forgot(url, 'new@example.com'), true); assert.equal(P.AC.mode, 'reset'); assert.match(P.AC.msg, /If an account exists/);
    const resetMail = mails.filter(m => m.to === 'new@example.com').pop(); assert.ok(/reset|forgot/i.test(resetMail.kind));
    assert.equal(await P.s19Reset(url, resetMail.token, PW2, 'nope nope nope'), false); assert.equal(await P.s19Reset(url, resetMail.token, 'short', 'short'), false);
    assert.equal(await P.s19Reset(url, resetMail.token, PW2, PW2), true); assert.equal(P.AC.mode, 'signin');
    assert.equal(await P.s19Login(url, 'new@example.com', PW1), false); assert.equal(await P.s19Login(url, 'new@example.com', PW2), true);
    assert.equal(await P.s19Forgot(url, 'nobody-here@example.com'), true); assert.match(P.AC.msg, /If an account exists/);   // an unknown address gets the same answer
  } finally { srv.close(); }
});
test('F8. the account screens: every field is labelled, passwords are password fields with the right autocomplete, nothing is echoed, a second click while busy does nothing', async () => {
  const { srv, url, screen } = await boot();
  try {
    const P = screen(''); P.FIN.url = url; const modes = {};
    for (const m of ['signin', 'register', 'verify', 'forgot', 'reset']) { P.AC.mode = m; modes[m] = P.s19Html(); }
    for (const [m, h] of Object.entries(modes)) { for (const id of [...h.matchAll(/<input id="([a-z0-9]+)"/g)].map(x => x[1])) assert.ok(h.includes('<label for="' + id + '">'), m + ' ' + id); assert.ok(/id="acgo"/.test(h)); assert.ok(h.includes('id="acmsg" role="status"')); }
    assert.ok(modes.signin.includes('id="acpw" type="password" autocomplete="current-password"')); assert.ok(modes.register.includes('id="acpw2" type="password" autocomplete="new-password"')); assert.ok(modes.reset.includes('autocomplete="one-time-code"'));
    P.AC.msg = '<img src=x onerror=1>'; P.AC.ok = false; P.AC.email = '"><script>'; P.AC.mode = 'signin'; const h = P.s19Html(); assert.equal(/<img|<script/.test(h), false); assert.ok(h.includes('role="alert"'));
    P.AC.busy = true; assert.equal(await P.s19Login(url, 'a@example.com', 'x'), false); assert.equal(P.AC.msg, '<img src=x onerror=1>'); assert.ok(/id="acgo"[^>]*disabled/.test(P.s19Html()));   // busy: nothing is sent
    assert.equal(P.s19Err({ code: 'TOO_MANY_ATTEMPTS' }).includes('Too many attempts'), true);
  } finally { srv.close(); }
});

test('F9. nothing is sent until the recipient has been checked, and a changed recipient must be checked again', async () => {
  const { e, pu, tr, srv, signup, screen } = await boot();
  try {
    const a = await signup('a@example.com'), b = await signup('b@example.com'), c = await signup('c@example.com'); await pu.configure({ enabled: true }, SUP); await tr.configure({ enabled: true }, SUP); await fund(e, pu, a.id, '100', 9);
    const A = screen(a.token), bn = (await screen(b.token).s17Load()).no, cn = (await screen(c.token).s17Load()).no;
    A.PT.to = bn; A.PT.pts = '30'; await A.s17Send(PW); assert.match(A.PT.msg, /Check the recipient first/); assert.equal((await e.get('SELECT COUNT(*) c FROM member_point_transfers')).c, 0);   // no lookup yet: nothing leaves the page
    await A.s17Fee(); A.PT.to = cn; await A.s17Send(PW); assert.match(A.PT.msg, /Check the recipient first/); assert.equal((await e.get('SELECT COUNT(*) c FROM member_point_transfers')).c, 0);   // the checked person is not the one in the field now
    await A.s17Fee(); await A.s17Send(PW); assert.equal(A.PT.ok, true); assert.equal((await e.get('SELECT recipient FROM member_point_transfers')).recipient, c.id);
    A.PT.to = '00000000'; A.PT.pts = '30'; await A.s17Fee(); assert.equal(A.PT.look, null); assert.equal(A.PT.msg, 'No active member has that Member ID.'); assert.ok(/id="ptssend"[^>]*disabled/.test(A.s17MemberHtml()));
  } finally { srv.close(); }
});
test('F10. the referral panel shows the server\'s own numbers and statuses with masked identities, escaped', async () => {
  const { e, srv, signup, screen } = await boot();
  try {
    const A = await signup('newbie@example.com'), B = await signup('inviter@example.com');
    await e.run("INSERT INTO referrals(referrer,referred,code,registered_ms,status) VALUES (?,?,?,?,'QUALIFIED')", B.id, A.id, 'CODE1', 1700000000000);
    const S = screen(B.token), d = await S.bnApi('/me/referral'), html = S.s20Html(d);
    assert.equal(d.totals.qualified, 1); assert.ok(html.includes('Invite members') && html.includes('Qualified') && html.includes('id="refcode" readonly value="' + d.code + '"') && html.includes('Referral bonuses are not active'));
    assert.equal(html.includes('newbie@example.com'), false); assert.ok(html.includes('n***@e***.com') && html.includes('registered 2023-'));   // the masked identity only; dates are shown in UTC
    const x = S.s20Html({ code: '"><b>', link: '<i>', bonusesActive: true, heldPoints: 3, totals: { registrations: 1, qualified: 0, pending: 1, rejected: 0, earnedPoints: 0 }, referrals: [{ who: '<u>', status: '<s>', reason: '<q>', registeredMs: 1 }] });
    assert.equal(/<b>"|<i>|<u>|<s>|<q>/.test(x.replace(/<b>\d+<\/b>/g, '')), false); assert.ok(x.includes('points waiting for conditions'));
  } finally { srv.close(); }
});

test('F11. the shop works end to end: products, redeem (legacy points first), out of stock, retries, orders and purchase history', async () => {
  const { e, pu, srv, url, signup, screen } = await boot();
  try {
    const a = await signup('a@example.com'), b = await signup('b@example.com'); await e.upsertProduct({ id: 'p1', name: 'Notebook', pricePoints: 30, stock: 2 }, { role: 'ADMIN', id: 'adm1' }); await e.upsertProduct({ id: 'p2', name: 'Gone', pricePoints: 5, stock: 0 }, { role: 'ADMIN', id: 'adm1' });
    // fund the points and their money obligations exactly as the engine would
    await e.post('seed:shop', 'TEST', [{ account: 'EXTERNAL', amount: -12000 }, { account: 'OBLIG_AF', amount: 10000 }, { account: 'OBLIG_RESERVE', amount: 2000 }], {});
    for (const [src, amt, k] of [['AF', 100, 's1'], ['RESERVE', 20, 's2']]) await e.run('INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)', 1, a.id, src, amt, 'AF_REWARD', 'p', '2026-01', k);
    await pu.configure({ enabled: true }, SUP); const intent = await pu.createIntent({ member: a.id, amount: '100', idemKey: 'hist-0000001' });
    const A = screen(a.token); Object.assign(A.SH, await A.s21Load());
    assert.deepEqual(A.SH.products.map(p => [p.id, p.pricePoints]), [['p1', 30]]); assert.equal(A.SH.products[0].stock, undefined); assert.equal(A.SH.w.spendableNow, 120);   // the empty product is not listed; the exact stock is not shown
    let h = A.s21Html(); assert.ok(h.includes('Notebook') && h.includes('30 points') && h.includes('id="shopspend">120') && h.includes('data-shopbuy="p1"') && h.includes('Waiting for payment') && h.includes(intent.ref) && h.includes('No orders yet.'));
    A.SH.confirm = 'p1'; h = A.s21Html(); assert.ok(h.includes('Spend <b>30 points</b> on Notebook?') && h.includes('Any earlier (legacy) reward points are used first') && h.includes('data-shopok="p1"'));
    assert.equal(await A.s21Redeem('p1'), true); assert.match(A.SH.msg, /You redeemed Notebook for 30 points/); assert.equal(A.SH.key, null); assert.equal(A.SH.confirm, null);
    Object.assign(A.SH, await A.s21Load()); assert.equal(A.SH.w.total, 90); assert.equal(A.SH.w.sources.find(s => s.source === 'LEGACY_RESERVE').points, 0); assert.equal(A.SH.w.sources.find(s => s.source === 'LEVEL_REWARD').points, 90);   // the 20 legacy points went first, then 10 Level points
    assert.deepEqual(A.SH.reds.map(r => [r.name, r.points, r.status, r.fulfillment]), [['Notebook', 30, 'CONFIRMED', 'PENDING']]); assert.ok(A.s21Html().includes('Notebook') && A.s21Html().includes('Waiting for delivery'));
    // a retry with the same key is one order (the page keeps the key until it gets an answer)
    const r1 = await A.bnApi('/me/redeem', { method: 'POST', body: { productId: 'p1', idemKey: 'retry-key-0001' } }), r2 = await A.bnApi('/me/redeem', { method: 'POST', body: { productId: 'p1', idemKey: 'retry-key-0001' } }); assert.equal(r2.duplicate, true); assert.equal(r1.redemptionId, r2.redemptionId);
    Object.assign(A.SH, await A.s21Load()); assert.equal(A.SH.products.length, 0); assert.ok(A.s21Html().includes('No products are available right now.'));   // stock is gone
    A.SH.products = [{ id: 'p1', name: 'Notebook', pricePoints: 30 }]; assert.equal(await A.s21Redeem('p1'), false); assert.equal(A.SH.msg, 'This product is out of stock.'); assert.equal(A.SH.ok, false);
    const B = screen(b.token); Object.assign(B.SH, await B.s21Load()); B.SH.products = [{ id: 'p1', name: 'Notebook', pricePoints: 30 }]; assert.equal(await B.s21Redeem('p1'), false); assert.ok(['This product is out of stock.', 'You do not have enough spendable points.'].includes(B.SH.msg));
    B.SH.w = { spendableNow: 0 }; B.SH.products = [{ id: 'p1', name: 'Notebook', pricePoints: 30 }]; assert.ok(/data-shopbuy="p1" disabled/.test(B.s21Html()));   // not enough points: the button is off (the server still decides)
    B.SH.busy = true; B.SH.msg = 'x'; assert.equal(await B.s21Redeem('p1'), false); assert.equal(B.SH.msg, 'x');   // a second click while one request runs does nothing
    assert.equal((await fetch(url + '/me/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);   // no login, no redemption
    assert.equal((await e.reconcile({ role: 'ADMIN', id: 'adm1' })).checks.find(c => /Double entry/.test(c.name)).ok, true);
  } finally { srv.close(); }
});
test('F12. shop screens escape everything, and the shop routes are for members only', async () => {
  const { srv, url, screen } = await boot();
  try {
    const S = screen(''); S.SH.w = { spendableNow: 5 }; S.SH.products = [{ id: '"><b>', name: '<img src=x onerror=1>', pricePoints: 5, fewLeft: true }]; S.SH.reds = [{ ts: 1, name: '<s>', points: 1, status: '<u>', fulfillment: '<q>' }]; S.SH.pur = [{ ref: '<i>', amount: '<em>', points: 1, status: '<a>' }]; S.SH.msg = '<script>1</script>'; S.SH.confirm = '"><b>';
    const h = S.s21Html(); assert.equal(/<img|<script|<s>|<u>|<q>|<i>|<em>|<a>/.test(h), false, h.slice(0, 300));
    for (const [m, p] of [['GET', '/me/products'], ['GET', '/me/redemptions'], ['POST', '/me/redeem']]) { const r = await fetch(url + p, { method: m, headers: { authorization: 'Bearer ' + require('../src/auth').signToken({ role: 'ADMIN', sub: 'adm1' }, 'sec'), 'content-type': 'application/json' }, body: m === 'POST' ? '{}' : undefined }); assert.equal(r.status, 403, m + ' ' + p); }
  } finally { srv.close(); }
});

test('F-pub. the public site defaults to the real server and hides demo accounts; other hosts and ?demo keep them, clearly marked', () => {
  const src = between('const PUBLIC_HOST=', '\nconst etb=');   // the shipped lines, including the real FIN definition
  const run = (hostname, search, saved) => JSON.parse(JSON.stringify(vm.runInNewContext(src + '({PUBLIC_HOST,DEMO_ON,url:FIN.url})', { location: { hostname, search }, store: { get: (k, d) => saved || d } })));
  const SRV = 'https://givana.app.aletcloud.com';
  assert.deepEqual(run('www.givanaworld.com', '', ''), { PUBLIC_HOST: true, DEMO_ON: false, url: SRV });
  assert.deepEqual(run('givanaworld.com', '', ''), { PUBLIC_HOST: true, DEMO_ON: false, url: SRV });
  assert.equal(run('www.givanaworld.com', '?demo', '').DEMO_ON, true);
  assert.equal(run('www.givanaworld.com', '?x=1&demo=1', '').DEMO_ON, true);
  assert.equal(run('www.givanaworld.com', '?demonstration=1', '').DEMO_ON, false);
  assert.equal(run('evilgivanaworld.com', '', '').PUBLIC_HOST, false, 'a look-alike host is not the public site');
  assert.deepEqual(run('localhost', '', ''), { PUBLIC_HOST: false, DEMO_ON: true, url: '' });
  assert.equal(run('www.givanaworld.com', '', 'https://other.example').url, 'https://other.example', 'a saved address is kept');
  assert.ok(HTML.includes('DEMO accounts \u2014 not real data') && HTML.includes('${DEMO_ON?`<div class="card" id="demoaccts">'), 'the demo card is gated and marked');
});

test('F-pub2. public home: the real server account replaces the browser-only Join form, and the server panels stay on the home page only', () => {
  const src = between('const PUBLIC_HOST=', '\nconst etb=');
  const run = (hostname, search, session, tab) => JSON.parse(JSON.stringify(vm.runInNewContext(src + '({pubSrv:pubSrv(),pubHome:pubHome()})', { location: { hostname, search }, store: { get: (k, d) => d }, S: { session }, tab })));
  assert.deepEqual(run('www.givanaworld.com', '', null, 'home'), { pubSrv: true, pubHome: true });
  assert.deepEqual(run('www.givanaworld.com', '', null, 'blog'), { pubSrv: true, pubHome: false }, 'never on other pages');
  assert.deepEqual(run('www.givanaworld.com', '', 'member@demo.givana', 'home'), { pubSrv: false, pubHome: false }, 'a browser-only demo session keeps the demo screens');
  assert.deepEqual(run('www.givanaworld.com', '?demo', null, 'home'), { pubSrv: false, pubHome: false });
  assert.deepEqual(run('localhost', '', null, 'home'), { pubSrv: false, pubHome: false });
  // the wiring the browser check relies on is present in the shipped page
  assert.ok(HTML.includes('{const _l7=landing;landing=function(){_l7();pubMount()}}'));
  assert.ok(HTML.includes('.hero + .card') && HTML.includes('Live server sign-in.'));
  const pp = between('async function ptsPanel(){', '\n}\n');
  assert.equal((pp.match(/pubHome\(\)/g) || []).length, 2, 'the wallet panel is allowed on the public home only through pubHome');
});

test('F-mfa. the account card handles two-step sign-in against the real server: setup is forced for staff, the code step is asked for, wrong codes are explained, recovery codes are shown once', async () => {
  const MFA = require('../src/mfa'), SUPER = { role: 'SUPER_ADMIN', id: 'root' }, PWS = 'correct horse 7';
  const { a, srv, url, screen, adv, now } = await boot({ mfaKey: 'frontend-test-key', mfaEnforce: true });
  try {
    await a.createStaff({ email: 'staff@example.com', password: PWS, role: 'ADMIN' }, SUPER);
    const P = screen('', {}); P.FIN.url = url; const code = secret => MFA.hotp(MFA.base32Decode(secret), MFA.stepOf(now()));
    assert.equal(await P.s19Login(url, 'staff@example.com', PWS), true);
    assert.equal(P.AC.session.role, 'ADMIN'); assert.equal(P.AC.session.needsSetup, true); assert.match(P.AC.msg, /must use two-step sign-in/);
    assert.match(P.s19Html(), /Two-step sign-in is required/);
    assert.equal(await P.s19SetupStart('wrong password 1'), false); assert.equal(P.AC.msg, 'The password is wrong.'); assert.equal(P.AC.setup, null);
    assert.equal(await P.s19SetupStart(PWS), true); assert.match(P.AC.setup.secret, /^[A-Z2-7]{32}$/); assert.match(P.s19Html(), /Set up two-step sign-in/); assert.ok(P.s19Html().includes(P.AC.setup.secret.slice(0, 4)));
    assert.equal(await P.s19SetupEnable('000000'), false); assert.match(P.AC.msg, /wrong or has already been used/); assert.equal(P.AC.recovery, null);
    const secret = P.AC.setup.secret; assert.equal(await P.s19SetupEnable(' ' + code(secret) + ' '), true);
    assert.equal(P.AC.recovery.length, 8); assert.equal(P.AC.setup, null); assert.match(P.s19Html(), /Save these recovery codes now/); assert.ok(P.s19Html().includes(P.AC.recovery[0]));
    P.AC.recovery = null; P.AC.session.needsSetup = false;
    assert.equal(await P.s19Logout(), true); assert.equal(P.FIN.token, ''); assert.equal(P.AC.mfaToken, '');
    assert.equal(await P.s19Login(url, 'staff@example.com', PWS), true);                     // password right: not signed in yet, the code is asked for
    assert.equal(P.AC.mode, 'mfa'); assert.ok(P.AC.mfaToken); assert.equal(P.FIN.token, ''); assert.equal(P.AC.session, null); assert.match(P.s19Html(), /Code from your authenticator app/);
    assert.equal(await P.s19Mfa('123456'), false); assert.match(P.AC.msg, /wrong or has already been used/); assert.equal(P.FIN.token, '');
    adv(30e3); assert.equal(await P.s19Mfa(code(secret)), true); assert.ok(P.FIN.token); assert.equal(P.AC.session.role, 'ADMIN'); assert.equal(P.AC.session.needsSetup, undefined); assert.equal(P.AC.mfaToken, '');
    assert.equal(await P.s19Logout(), true); adv(6 * 60e3);
    assert.equal(await P.s19Login(url, 'staff@example.com', PWS), true); adv(6 * 60e3);        // the password step expires after 5 minutes
    assert.equal(await P.s19Mfa(code(secret)), false); assert.match(P.AC.msg, /took too long/); assert.equal(P.AC.mode, 'signin');
    // members never see any of this
    const m = await a.register({ email: 'abebe@example.com', password: PWS }); await a.verifyEmail(m.devToken);
    assert.equal(await P.s19Login(url, 'abebe@example.com', PWS), true); assert.equal(P.AC.session.role, 'MEMBER'); assert.equal(P.AC.session.needsSetup, undefined);
  } finally { srv.close(); }
  assert.ok(HTML.includes('"/auth/login/mfa"') && HTML.includes('"/auth/mfa/setup"') && HTML.includes('"/auth/mfa/enable"') && HTML.includes('MFA_SETUP_REQUIRED'));
});

test('F-backup. the backup card appears only for a signed-in Super Admin, never while two-step setup is pending, and its fields are password fields', async () => {
  const { srv, screen } = await boot(); try {
  const html = role => { const P = screen('', {}); P.AC.session = role ? { role } : null; return P.s19Html(); };
  const SA = html('SUPER_ADMIN'); assert.ok(SA.includes('id="acbackup"') && SA.includes('id="acbkgo"') && SA.includes('Database backup'));
  for (const f of ['acbkpw', 'acbkp1', 'acbkp2']) assert.match(SA, new RegExp('<input id="' + f + '" type="password"'));
  for (const r of ['ADMIN', 'FINANCE', 'MEMBER', null]) assert.ok(!html(r).includes('acbackup'), String(r));
  const P = screen('', {}); P.AC.session = { role: 'SUPER_ADMIN', needsSetup: true }; assert.ok(!P.s19Html().includes('acbackup'), 'setup first');
  assert.ok(HTML.includes('"/admin/backup"') && HTML.includes('SHA-256') && HTML.includes('two different safe places outside AletCloud'));
  } finally { srv.close(); }
});

test('F20. the manual payment screens: closed state, instructions, receipt upload, statuses, staff queue, only a Super Admin sees Approve and the settings; everything is escaped', () => {
  const src = between('/* ===== Manual payments', "{const _a3=admin;admin=function(){_a3();mpayAdminPanel()}}\n").replace(/\{const _w3=wallet;[^\n]*\n/, '');
  const run = (expr, session, setup = '') => vm.runInNewContext(src + setup + expr, { esc, AC: { session }, $: () => null, FIN: {}, tab: 'admin' });
  assert.ok(run('mpayHtml()', { role: 'MEMBER' }, 'MPY.info={enabled:false};').includes('not open yet'));
  const open = "MPY.info={enabled:true,instructions:'CBE <b>1000</b>',kinds:['REGISTRATION','MONTHLY','HELP_DONATION','POINT_PURCHASE'],fixedAmounts:{REGISTRATION:'100.00',MONTHLY:'100.00'}};MPY.list=[{id:3,ref:'MP-1',kind:'MONTHLY',amount:'100.00',bankReference:'FT1<x>',status:'SUBMITTED'},{id:4,ref:'MP-2',kind:'MONTHLY',amount:'100.00',bankReference:'FT2',status:'REJECTED',rejectReason:'bank shows 60'}];";
  const h = run('mpayHtml()', { role: 'MEMBER' }, open);
  assert.ok(h.includes('id="mpfile"') && h.includes('id="mpref"') && h.includes('Monthly Givana Membership Contribution') && h.includes('value="100.00" readonly'));   // the approved fixed amount cannot be edited
  assert.ok(h.includes('CBE &lt;b&gt;1000&lt;/b&gt;') && h.includes('FT1&lt;x&gt;') && !h.includes('<b>1000</b>'));                                              // escaped
  assert.ok(h.includes('data-mpcancel="3"') && !h.includes('data-mpcancel="4"') && h.includes('Rejected: bank shows 60'));
  assert.ok(run('mpayHtml()', { role: 'MEMBER' }, open + "MPY.kind='HELP_DONATION';").includes('id="mpcase"'));
  const staff = "MPA.cfg={enabled:true,instructions:'CBE'};MPA.list=[{id:5,ref:'MP-5',member:'m1',kind:'MONTHLY',amount:'100.00',paidOn:'2026-01-09',bankReference:'FT5',status:'SUBMITTED',receiptSeenBefore:true},{id:6,ref:'MP-6',member:'m2',kind:'REGISTRATION',amount:'100.00',paidOn:'2026-01-09',bankReference:'FT6',status:'VERIFIED',verifiedBy:'adm1',verifiedAmount:'100.00'}];";
  const adm = run('mpayAdminHtml()', { role: 'ADMIN' }, staff), sup = run('mpayAdminHtml()', { role: 'SUPER_ADMIN' }, staff);
  assert.ok(adm.includes('data-mpact="verify:5"') && adm.includes('This receipt photo was used before') && adm.includes('A Super Admin approves next.'));
  assert.ok(!adm.includes('data-mpact="approve:6"') && !adm.includes('mpcfgsave'));                           // an Admin can check but not approve or change the instructions
  assert.ok(sup.includes('data-mpact="approve:6"') && sup.includes('mpcfgsave') && sup.includes('data-mpact="reject:6"'));
});

test('F-adminnav. a signed-in SERVER Admin or Super Admin gets the Admin tab and console without the page\'s own demo login; members, others and an unfinished two-step setup do not', () => {
  const src = HTML.slice(HTML.indexOf('const srvStaff='), HTML.indexOf('\n', HTML.indexOf('const tabAllowed=')));
  const allowed = session => vm.runInNewContext(src + ';tabAllowed("admin")', { AC: { session }, S: { session: null }, TAB_PERM: {}, TAB_ROLE: {}, can: () => false, role: () => 'VISITOR' });
  assert.equal(allowed({ role: 'SUPER_ADMIN' }), true); assert.equal(allowed({ role: 'ADMIN' }), true);
  for (const s of [{ role: 'MEMBER' }, { role: 'FINANCE' }, { role: 'SUPER_ADMIN', needsSetup: true }, null]) assert.equal(allowed(s), false, JSON.stringify(s));
  assert.ok(HTML.includes('Admin console (server)'));
});

// ---- Task Center screens (T6) ----
const tkDict = () => { const out = {}; for (const l of ['am', 'en', 'fr', 'es', 'ar']) { const m = new RegExp('Object\\.assign\\(DICT\\.' + l + ',(\\{.*?\\})\\);\\n').exec(HTML); assert.ok(m, 'task strings for ' + l); out[l] = JSON.parse(m[1]); } return out; };
test('F-task-i18n. the Task Center strings exist in all five languages with the same keys, really translated, with the right script for Amharic and Arabic', () => {
  const d = tkDict(), keys = Object.keys(d.en); assert.ok(keys.length > 160); assert.ok(keys.includes('nav.tasks') && keys.includes('tk.a.create'));
  for (const l of ['am', 'fr', 'es', 'ar']) { assert.deepEqual(Object.keys(d[l]).sort(), [...keys].sort(), l + ' has exactly the same keys'); for (const k of keys) assert.ok(d[l][k] && d[l][k].trim(), l + ' ' + k); }
  for (const k of keys) { assert.match(d.am[k], /[\u1200-\u137F]/, 'am ' + k); assert.match(d.ar[k], /[\u0600-\u06FF]/, 'ar ' + k); }
  const same = l => keys.filter(k => d[l][k] === d.en[k]); assert.deepEqual(same('fr'), ['tk.points', 'tk.a.st.ACTIVE', 'tk.a.f.desc']); assert.deepEqual(same('es'), []);       // reviewed: "points", "Active" and "Description" are spelled the same in French
  assert.match(HTML, /document\.documentElement\.dir=S\.lang==="ar"\?"rtl":"ltr"/);                                                           // Arabic switches the page to right-to-left
  for (const k of ['tk.e.generic', 'tk.e.closed', 'tk.e.limit', 'tk.e.budget', 'tk.e.evidence', 'tk.e.dup', 'tk.e.big', 'tk.e.type']) assert.ok(d.en[k], k);
});
test('F-task-screens. member and admin screens escape everything they show, offer file upload only for the open activity, hide Super Admin actions from an Admin, and tabs follow the server role', () => {
  const a = HTML.indexOf('/* ===== Task Center (T6)'), b = HTML.indexOf('/* ===== end Task Center ===== */'); assert.ok(a > 0 && b > a);
  const esc = HTML.match(/const esc=s=>[^\n]*;/)[0], ctxSrc = `${esc}\nlet tab='tasks'; const S={lang:'en'}, LANGS=[['am','AM'],['fr','FR'],['es','ES'],['ar','AR']], t=k=>k, $=()=>null; let role='SUPER_ADMIN'; const srvRole=r=>role===r, srvStaff=()=>role==='ADMIN'||role==='SUPER_ADMIN', FIN={}, AC={};\nfunction admin(){} function sponsors(){} function acctPanel(){} const s17Key=()=>'k', bnApi=async()=>({}), bnFile=async()=>'';\n${HTML.slice(a, b)}\nglobalThis.out={TK,TKA,tkMemberHtml,tkAdminHtml,tkPlayHtml,tkProgHtml,tkParseQuiz,tkParseLessons,tkCreateBody,setRole:r=>{role=r}};`;
  const ctx = {}; vm.runInNewContext(ctx.src = ctxSrc, ctx); const o = ctx.out, evil = '<img src=x onerror=alert(1)>';
  const act = { id: 'TA-1', title: evil, description: evil, category: 'KINDNESS', difficulty: 'EASY', rewardPoints: 10, evidenceRequired: true, canSubmit: true }, hist = { earnedPoints: 10, walletBalance: 10, rewards: [{ title: evil, category: 'KINDNESS', createdMs: 0, sponsorId: evil, ref: 'TR-1', points: 10 }] };
  o.TK.d = { acts: { enabled: false, activities: [] }, subs: [], hist: { earnedPoints: 0, walletBalance: 0, rewards: [] } }; assert.match(o.tkMemberHtml(), /tk\.off/);
  o.TK.d = { acts: { enabled: true, activities: [act] }, subs: [{ title: evil, category: 'KINDNESS', createdMs: 0, status: 'SUBMITTED', reviewNote: evil }], hist };
  let h = o.tkMemberHtml(); assert.ok(!h.includes('<img'), 'nothing from the server is inserted as markup'); assert.match(h, /&lt;img/); assert.ok(!h.includes('id="tkfiles"'), 'no upload form until the member opens an activity'); assert.match(h, /data-tkopen="TA-1"/);
  o.TK.open = 'TA-1'; h = o.tkMemberHtml(); assert.match(h, /id="tkfiles" type="file" accept="image\/jpeg,image\/png,application\/pdf" multiple/); assert.match(h, /id="tksend"/);
  o.TK.d.acts.activities[0].canSubmit = false; assert.ok(!o.tkMemberHtml().includes('data-tkopen'), 'a member who reached the limit cannot open the form');
  const q = [{ id: 7, title: evil, category: 'KINDNESS', rewardPoints: 10, member: 'm1', createdMs: 0, note: evil, evidenceIds: ['e1', 'e2'] }], adminAct = (status, ver) => ({ id: 'TA-2', title: 'Plant', category: 'KINDNESS', verification: ver || 'EVIDENCE_REVIEW', status, rewardPoints: 5, sponsorId: 'sp1', fundedPoints: 10, remainingPoints: 10 });
  o.TKA.d = { settings: { enabled: true, memberDailyPoints: 50 }, report: { categories: [{ activities: 2 }], pendingSubmissions: 1, rewards: 3, pointsDistributed: 30 }, acts: [adminAct('PENDING_APPROVAL'), adminAct('SUSPENDED', 'SERVER_QUIZ')], queue: q };
  h = o.tkAdminHtml(); assert.ok(!h.includes('<img')); assert.match(h, /data-dec="APPROVE"/); assert.match(h, /data-dec="REJECT"/); assert.match(h, /data-op="approve"/); assert.match(h, /data-op="resume"/); assert.match(h, /data-tka="view" data-id="e2"/); assert.match(h, /id="tkaon"/);
  o.setRole('ADMIN'); h = o.tkAdminHtml(); assert.ok(!/data-op="approve"/.test(h) && !/data-op="resume"/.test(h) && !h.includes('id="tkaon"') && /tk\.a\.super/.test(h), 'an Admin cannot approve activities or change settings here');
  // quizzes, games and ads: only what the server sent is shown, escaped; the answers are the member's own choices
  const play = (kind, extra, st = {}) => { o.TK.play = { p: { kind, title: evil, ref: 'AT-1', ...extra }, answers: {}, moves: [], flip: [], matched: [], t0: Date.now(), total: 60, result: null, ...st }; return o.tkPlayHtml(); };
  h = play('QUIZ', { quiz: { lessons: [{ title: evil, body: evil }], questions: [{ id: 0, q: evil, options: [{ id: 0, text: evil }, { id: 1, text: 'b' }] }] } }); assert.ok(!h.includes('<img')); assert.match(h, /data-tkopt="0:0"/); assert.match(h, /id="tkfinish"/); assert.match(h, /tk\.lessons/);
  h = play('GAME', { game: { game: 'MATH', problems: [{ id: 0, text: '2 + 3' }] } }); assert.match(h, /data-tkin="0"/); assert.match(h, /2 \+ 3/); h = play('GAME', { game: { game: 'WORD', rounds: [{ id: 0, scrambled: 'rveir', length: 5 }] } }); assert.match(h, /rveir/);
  h = play('GAME', { game: { game: 'MEMORY', layout: ['A', 'A', 'B', 'B'], maxMoves: 8 } }, { matched: [0, 1], flip: [2] }); assert.equal((h.match(/data-tkcard=/g) || []).length, 4); assert.match(h, /aria-label="A"/); assert.match(h, /aria-label="B"/); assert.match(h, /aria-label="\?"/);   // only matched and flipped cards show their symbol
  h = play('AD', { ad: { title: evil, body: evil, url: 'https://example.org/x', minViewSeconds: 15 } }); assert.match(h, /target="_blank" rel="noopener noreferrer"/); assert.ok(!h.includes('<img')); assert.match(h, /id="tkfinish" disabled/, 'the claim button is locked until the viewing time has passed');
  h = play('QUIZ', { quiz: { lessons: [], questions: [] } }, { result: { status: 'PASSED', points: 7 } }); assert.match(h, /tk\.res\.passed/); assert.match(h, /\+7/); h = play('QUIZ', { quiz: { lessons: [], questions: [] } }, { result: { status: 'FAILED', score: 40, reason: 'LOW_SCORE' } }); assert.match(h, /tk\.res\.failed/); h = play('QUIZ', { quiz: { lessons: [], questions: [] } }, { result: { status: 'FAILED', reason: 'TOO_FAST' } }); assert.match(h, /tk\.res\.fast/);
  const pr = { level: 2, achievements: ['FIRST_GAME', 'FIRST_CERTIFICATE'], certificates: [{ title: evil, score: 90, issuedMs: 0, ref: 'CE-1' }] }; h = o.tkProgHtml({ prog: pr }); assert.ok(!h.includes('<img')); assert.match(h, /tk\.cert\.note/); assert.match(h, /tk\.ach\.FIRST_GAME/);
  // the admin form builds the exact configuration the server validates
  const parsed = o.tkParseQuiz('Capital?\n* Addis Ababa\n- Nairobi\n\n2+2?\n- 5\n* 4'); assert.deepEqual(JSON.parse(JSON.stringify(parsed)), [{ q: 'Capital?', options: ['Addis Ababa', 'Nairobi'], correct: 0 }, { q: '2+2?', options: ['5', '4'], correct: 1 }]);
  for (const bad of ['Q?\n- a\n- b', 'Q?\n* a\n* b', 'Q?\n* a']) assert.throws(() => o.tkParseQuiz(bad), e => e.code === 'QUIZFMT');
  Object.assign(o.TKA.f, { category: 'LEARNING', verification: 'SERVER_QUIZ', title: 'T', sponsorId: 'sp1', rewardPoints: '5', maxTotalRewards: '9', quizText: 'A?\n* y\n- n', passScore: '80', period: 'DAILY', lessonsText: 'Trees\nThey help.' }); let body = o.tkCreateBody(); assert.deepEqual([body.verification, body.config.period, body.config.passScore, body.config.questions.length, body.config.lessons[0].title, body.rewardPoints], ['SERVER_QUIZ', 'DAILY', 80, 1, 'Trees', 5]);
  Object.assign(o.TKA.f, { category: 'GAME', verification: 'SERVER_GAME', game: 'WORD', rounds: '4', words: 'river, forest ,garden', period: 'ONCE' }); body = o.tkCreateBody(); assert.equal(JSON.stringify([body.config.game, body.config.rounds, body.config.words, body.config.period]), JSON.stringify(['WORD', 4, ['river', 'forest', 'garden'], null]));   // compared as JSON: the page's arrays come from another VM context
  Object.assign(o.TKA.f, { category: 'COMMUNITY', verification: 'COMMUNITY_TARGET', target: '30', unit: 'trees' }); body = o.tkCreateBody(); assert.deepEqual([body.config.targetUnits, body.config.unitLabel], [30, 'trees']); Object.assign(o.TKA.f, { category: 'AD', verification: 'SPONSOR_AD', adTitle: 'Hi', adUrl: 'https://e.org', minView: '20' }); body = o.tkCreateBody(); assert.deepEqual([body.config.title, body.config.url, body.config.minViewSeconds], ['Hi', 'https://e.org', 20]);
  o.TK.play = null;
  // the tab rules: a signed-in SERVER member or sponsor reaches their own screens without the page\'s demo login
  const rules = HTML.slice(HTML.indexOf('const srvStaff='), HTML.indexOf('\n', HTML.indexOf('const tabAllowed='))), allowed = (k, session) => vm.runInNewContext(rules + `;tabAllowed("${k}")`, { AC: { session }, S: { session: null }, TAB_PERM: {}, TAB_ROLE: {}, can: () => false, role: () => 'VISITOR' });
  assert.equal(allowed('tasks', { role: 'MEMBER' }), true); assert.equal(allowed('tasks', { role: 'SPONSOR' }), false); assert.equal(allowed('tasks', null), false); assert.equal(allowed('sponsors', { role: 'SPONSOR' }), true); assert.equal(allowed('sponsors', { role: 'MEMBER' }), false); assert.equal(allowed('admin', { role: 'MEMBER' }), false);
  assert.match(HTML, /\["tasks","✔","nav\.tasks"\]/); assert.match(HTML, /tasks:tasksPage/);
});
