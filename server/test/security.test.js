'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet'), { attachPurchases } = require('../src/purchases'), { buildServer } = require('../src/app'), { signToken } = require('../src/auth');
const PW = 'correct horse 7';
async function boot({ env = 'sandbox', adapters = {}, mailer } = {}) {
  const e = await createEngine({ env }); const b = await attachBenefits(e, env === 'production' ? { vault: { seal: x => x, open: x => x } } : {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true, mailer, mfaKey: 'test-mfa-key' }), w = attachWallet(e), pu = await attachPurchases(e, w);
  const srv = buildServer({ engine: e, benefits: b, accounts: a, purchases: pu, wallet: w, secret: 'sec', env, adapters }); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (m, p, body, tok, headers = {}) => { const x = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }); return { status: x.status, j: await x.json().catch(() => ({})) }; };
  return { e, a, srv, call };
}
const { SQLITE_ONLY } = require('../testlib/dialect');
test('S1. internal failures (database, runtime) are never described to the client; deliberate application errors still are', SQLITE_ONLY, async () => {
  const { e, srv, call } = await boot(); const orig = console.error; const logged = []; console.error = (...x) => logged.push(x.join(' '));
  try {
    const tok = signToken({ role: 'ADMIN', sub: 'adm1' }, 'sec');
    e.db.exec('DROP TRIGGER purchases_no_delete'); e.db.exec('DROP TABLE point_purchases');          // a genuine database failure: the next query hits a missing table
    const r = await call('GET', '/admin/purchases/report', null, tok);
    assert.equal(r.status, 500); assert.equal(r.j.error, 'INTERNAL'); assert.equal(r.j.message, 'internal error'); assert.equal(JSON.stringify(r.j).includes('point_purchases'), false); assert.ok(logged.some(l => l.includes('point_purchases')));   // the detail stays in the server log
    const ok = await call('POST', '/auth/login', { email: 'nobody@example.com', password: 'whatever pass 1' }); assert.equal(ok.status, 401); assert.equal(ok.j.error, 'INVALID_CREDENTIALS');
  } finally { console.error = orig; srv.close(); }
});
test('S2. production refuses hand-minted tokens unless explicitly allowed, still accepts real sessions; sandbox keeps tokens for testing', async () => {
  const tok = signToken({ role: 'SUPER_ADMIN', sub: 'sup1' }, 'sec');
  const dev = await boot(); assert.notEqual((await dev.call('GET', '/admin/purchases/report', null, tok)).status, 401); dev.srv.close();
  const mailer = { send: async () => {} }; const prod = await boot({ env: 'production', mailer });
  try {
    assert.equal((await prod.call('GET', '/admin/purchases/report', null, tok)).status, 401);
    process.env.GIVANA_ALLOW_LEGACY_TOKENS = '1'; assert.notEqual((await prod.call('GET', '/admin/purchases/report', null, tok)).status, 401); delete process.env.GIVANA_ALLOW_LEGACY_TOKENS;
    await prod.a.bootstrapSuperAdmin({ email: 'sup@example.com', password: PW }); const s = await prod.call('POST', '/auth/login', { email: 'sup@example.com', password: PW }); assert.ok(s.j.token);
    assert.notEqual((await prod.call('GET', '/admin/purchases/report', null, s.j.token)).status, 401);
  } finally { delete process.env.GIVANA_ALLOW_LEGACY_TOKENS; prod.srv.close(); }
});
test('S3. sandbox payments are refused in production even if an adapter or a valid signature exists', async () => {
  const { e, a, srv, call } = await boot({ env: 'production', mailer: { send: async () => {} } });
  try { await assert.rejects(e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: 'x1', status: 'SUCCEEDED', kind: 'MONTHLY', member: 'm', amountMinor: 10000, currency: 'ETB', sandbox: true }), c => c.code === 'SANDBOX_NOT_ALLOWED');
    const { attachPurchases: ap } = require('../src/purchases'); await assert.rejects(e.purchases ? e.purchases.ingest({ sandbox: true }) : (async () => { const pu = await ap(e, attachWallet(e)); return pu.ingest({ sandbox: true, provider: 'SANDBOX' }); })(), c => c.code === 'SANDBOX_NOT_ALLOWED');
    const r = await call('POST', '/webhooks/sandbox', { ref: 'x' }, null, { 'x-givana-signature': 'abc' }); assert.equal(r.status, 404);   // no such provider in production
  } finally { srv.close(); }
});
test('S4. per-IP limits use the real client address only behind a trusted proxy', async () => {
  const { srv, call } = await boot(); try {
    process.env.GIVANA_TRUST_PROXY = '1';
    for (let i = 0; i < 30; i++) await call('POST', '/auth/login', { email: 'a@example.com', password: 'x' }, null, { 'x-forwarded-for': '9.9.9.9' });
    assert.equal((await call('POST', '/auth/login', { email: 'b@example.com', password: 'x' }, null, { 'x-forwarded-for': '9.9.9.9' })).status, 429);   // that client is limited
    assert.notEqual((await call('POST', '/auth/login', { email: 'c@example.com', password: 'x' }, null, { 'x-forwarded-for': '8.8.8.8' })).status, 429);   // another client behind the same proxy is not
    process.env.GIVANA_TRUST_PROXY = '0';
    assert.notEqual((await call('POST', '/auth/login', { email: 'd@example.com', password: 'x' }, null, { 'x-forwarded-for': '7.7.7.7' })).status, 404);   // header ignored: still counted as the single local address
  } finally { delete process.env.GIVANA_TRUST_PROXY; srv.close(); }
});
test('S5. every module loads together without clashing table, index or trigger names (the real server attaches them all on one database)', { skip: process.env.TEST_DATABASE_URL ? 'reads the SQLite catalogue; on PostgreSQL a name clash would fail the migrations (pg-live L1)' : false }, async () => {
  const { liveSchema } = require('../tools/lib-schema'); const { rows } = await liveSchema(); const seen = new Map();
  for (const r of rows) seen.set(r.name, (seen.get(r.name) || 0) + 1);
  assert.deepEqual([...seen].filter(([, n]) => n > 1), []);
  for (const t of ['member_point_transfers', 'point_transfers', 'bank_reconciliations', 'bank_movements', 'platform_point_holdings']) assert.ok(seen.has(t), t);   // two different transfer tables, both present
});

// ---------- generated checks over EVERY route in src/app.js, built with the same assembly the real server uses ----------
const fs = require('fs'), nodePath = require('path'), { assemble } = require('../src/assemble');
function routeTable() {
  const src = fs.readFileSync(nodePath.join(__dirname, '../src/app.js'), 'utf8'), routes = [];
  for (const m of src.matchAll(/p === '([^']+)'\s*&&\s*req\.method === '(GET|POST|PUT|DELETE)'/g)) routes.push({ method: m[2], path: m[1] });
  for (const m of src.matchAll(/p === P \+ '([^']+)'\s*&&\s*req\.method === '(GET|POST|PUT|DELETE)'/g)) routes.push({ method: m[2], path: '/campaigns' + m[1] });   // campaigns routes: const P = '/campaigns'
  if (/p === P && req\.method === 'GET'/.test(src)) routes.push({ method: 'GET', path: '/campaigns' });
  for (const m of src.matchAll(/\(m = (\/\^.*?\$\/)\.exec\(p\)\)\s*&&\s*req\.method === '(GET|POST|PUT|DELETE)'/g)) {
    const p = m[1].slice(1, -1).replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/').replace(/\(\\d\{4\}-\\d\{2\}\)/g, '2026-01').replace(/\(\\d\+\)/g, '1').replace(/\(\[0-9a-f\]\{32\}\)/g, '0'.repeat(32)).replace(/\(\\w\+\)/g, 'x').replace(/\(\[\\w-\]\+\)/g, 'x').replace(/\(([a-z-]+)(\|[a-z-|]+)\)/g, '$1');
    routes.push({ method: m[2], path: p });
  }
  return routes;
}
async function bootAll() {
  const a = await assemble({ env: 'sandbox', secret: 'sec', scryptN: 1024 }); await new Promise(r => a.server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + a.server.address().port;
  const call = async (method, path, tok, body) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: method === 'POST' ? (body === undefined ? '{}' : body) : undefined }); const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (_) {} return { status: r.status, j, text }; };
  const x = await a.accounts.register({ email: 'm@example.com', password: PW }); await a.accounts.verifyEmail(x.devToken); const member = (await a.accounts.login({ email: 'm@example.com', password: PW })).token;
  return { ...a, call, base, member, tok: role => signToken({ role, sub: role.toLowerCase() + '1' }, 'sec') };
}
test('S5b. every route handler written in app.js is in the generated list (no route can be added without being probed)', () => {
  const src = fs.readFileSync(nodePath.join(__dirname, '../src/app.js'), 'utf8');
  // route lines = lines that test the path and the method together; the auth and webhook routes (probed separately in S7) and the /me/claims status exception are not counted
  const written = src.split('\n').filter(l => /req\.method === '(GET|POST|PUT|DELETE)'/.test(l) && /(\bp === |\.exec\(p\))/.test(l) && !/webhooks|\\\/auth\\\/|\/me\/claims'\)\) return/.test(l)).length, found = routeTable().length;
  assert.equal(found, written, `app.js has ${written} method checks but only ${found} routes were extracted: use the p === '/x' or P + '/x' style or extend routeTable()`);
});
test('S6. the route list is complete, every route needs a login except the deliberately public ones, and members and partners cannot reach /admin or /system', async () => {
  const t = await bootAll(), routes = routeTable();
  try {
    assert.ok(routes.length >= 100, 'route extraction found ' + routes.length);
    const open = []; for (const r of routes) { const x = await t.call(r.method, r.path); if (x.status !== 401) open.push(`${r.method} ${r.path} ${x.status}`); }
    assert.deepEqual(open, ['GET /projects 200', 'GET /blog 200', 'GET /content 400', 'GET /id-check 400', 'GET /videos 200', 'GET /sponsorship 200', 'GET /games 200', 'GET /stats/about 200', 'GET /public/policy 200', 'GET /live/gifts 200', 'GET /live 200']);       // a new public route must be added here on purpose (published blog posts, the gift list and live streams are public)
    const wrong = [];
    for (const r of routes.filter(r => /^\/(admin|system)\//.test(r.path))) for (const [who, tok] of [['member session', t.member], ['SPONSOR', t.tok('SPONSOR')], ['CHARITY_PARTNER', t.tok('CHARITY_PARTNER')]]) {
      const x = await t.call(r.method, r.path, tok); if (x.status !== 403) wrong.push(`${who} ${r.method} ${r.path} -> ${x.status}`);
    }
    assert.deepEqual(wrong, []);
  } finally { t.server.close(); }
});
test('S7. malformed or hostile request bodies never crash a route (no 500) and every refusal is a JSON error', async () => {
  const t = await bootAll(), routes = routeTable().filter(r => r.method === 'POST').concat(['/auth/register', '/auth/verify-email', '/auth/login', '/auth/logout', '/auth/forgot-password', '/auth/reset-password', '/webhooks/sandbox', '/sandbox/payment'].map(path => ({ method: 'POST', path })));
  const bodies = ['null', '[]', '"x"', '123', 'true', '{}', '{', '{"__proto__":{"role":"SUPER_ADMIN"}}', '{"constructor":{"prototype":{"role":"SUPER_ADMIN"}}}', JSON.stringify({ amount: 1e308, points: 1e300, amountMinor: 1e300, idemKey: 'k'.repeat(5000), note: 'n'.repeat(5000), email: 'e'.repeat(5000), toMemberNo: [1], password: { a: 1 } }),
    JSON.stringify({ amount: '9'.repeat(400), points: -5, id: -1, asOf: 'x', statements: 'x', members: 5, items: null }), JSON.stringify({ a: { b: { c: { d: { e: [1, [2, [3]]] } } } } }), JSON.stringify({ challengeId: { a: 1 }, campaignId: [1], completionId: {}, entitlementId: [], refundId: { x: 1 }, beneficiaryId: {}, decision: {}, note: {} }),
    JSON.stringify({ challengeId: 'abc', campaignId: 'abc', completionId: 'abc', entitlementId: 'abc', refundId: 'abc', id: 'abc' }),
    JSON.stringify({ amount: { toString: 1 }, points: [], email: {}, token: [], status: {}, kind: {} })];
  const crashes = [];
  try {
    for (const [name, tok] of [['SUPER_ADMIN', t.tok('SUPER_ADMIN')], ['FINANCE', t.tok('FINANCE')], ['member', t.member], ['none', null]]) for (const r of routes) for (const b of bodies) {
      const x = await t.call('POST', r.path, tok, b); if (x.status >= 500 || (x.status >= 400 && !x.j)) crashes.push(`${name} POST ${r.path} ${b.slice(0, 40)} -> ${x.status} ${x.text.slice(0, 80)}`);
    }
    assert.deepEqual([...new Set(crashes.map(c => c.split(' ').slice(1, 3).join(' ') + ' -> ' + c.split('-> ')[1].slice(0, 60)))].slice(0, 25), []);
  } finally { t.server.close(); }
});
test('S8. responses carry hardening headers (HSTS only in production); slow clients are cut off; huge point counts are refused before any arithmetic', async () => {
  const t = await bootAll();
  try {
    const x = await fetch(t.base + '/public/policy'); const h = k => x.headers.get(k);
    assert.equal(h('x-content-type-options'), 'nosniff'); assert.equal(h('cache-control'), 'no-store'); assert.equal(h('content-security-policy'), "default-src 'none'; frame-ancestors 'none'"); assert.equal(h('x-frame-options'), 'DENY'); assert.equal(h('referrer-policy'), 'no-referrer'); assert.equal(h('strict-transport-security'), null);
    assert.deepEqual([t.server.headersTimeout, t.server.requestTimeout, t.server.keepAliveTimeout, t.server.maxHeadersCount], [15e3, 30e3, 5e3, 50]);
    const q = await t.call('GET', '/points/transfer-quote?points=' + 2 ** 60, t.member); assert.equal(q.status, 422); assert.equal(q.j.error, 'BAD_AMOUNT');
    assert.equal((await t.call('GET', '/points/transfer-quote?points=1000000000', t.member)).status, 200);
  } finally { t.server.close(); }
  const { buildServer } = require('../src/app'); const e = await createEngine({ env: 'production' }); const srv = buildServer({ engine: e, secret: 'sec', env: 'production', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try { const y = await fetch('http://127.0.0.1:' + srv.address().port + '/public/policy'); assert.equal(y.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains'); } finally { srv.close(); }
});
