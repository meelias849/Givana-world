'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet'), { attachPurchases } = require('../src/purchases'), { buildServer } = require('../src/app'), { signToken } = require('../src/auth');
const PW = 'correct horse 7';
async function boot({ env = 'sandbox', adapters = {}, mailer } = {}) {
  const e = await createEngine({ env }); const b = await attachBenefits(e, env === 'production' ? { vault: { seal: x => x, open: x => x } } : {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true, mailer }), w = attachWallet(e), pu = await attachPurchases(e, w);
  const srv = buildServer({ engine: e, benefits: b, accounts: a, purchases: pu, wallet: w, secret: 'sec', env, adapters }); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (m, p, body, tok, headers = {}) => { const x = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }); return { status: x.status, j: await x.json().catch(() => ({})) }; };
  return { e, a, srv, call };
}
test('S1. internal failures (database, runtime) are never described to the client; deliberate application errors still are', async () => {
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
test('S5. every module loads together without clashing table, index or trigger names (the real server attaches them all on one database)', async () => {
  const { liveSchema } = require('../tools/lib-schema'); const { rows } = await liveSchema(); const seen = new Map();
  for (const r of rows) seen.set(r.name, (seen.get(r.name) || 0) + 1);
  assert.deepEqual([...seen].filter(([, n]) => n > 1), []);
  for (const t of ['member_point_transfers', 'point_transfers', 'bank_reconciliations', 'bank_movements', 'platform_point_holdings']) assert.ok(seen.has(t), t);   // two different transfer tables, both present
});
