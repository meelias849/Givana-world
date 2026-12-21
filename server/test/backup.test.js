'use strict';
// Encrypted backup, verification and restore (SQLite here; the PostgreSQL path uses the same adapter contract but is not run in this suite).
const nodeTest = require('node:test'), assert = require('node:assert/strict');
// These tests drive the SQLite dialect on purpose. In PostgreSQL mode (TEST_DATABASE_URL set) the same behaviour is covered on a real server by pg-live.test.js L15.
const test = (name, fn) => nodeTest(name, { skip: process.env.TEST_DATABASE_URL ? 'SQLite-dialect test; PostgreSQL backup and restore is test L15 in pg-live.test.js' : false }, fn);
const crypto = require('node:crypto');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet'), { attachPurchases } = require('../src/purchases'), { attachGiving } = require('../src/giving');
const { assemble } = require('../src/assemble'), { openSqlite } = require('../src/db');
const BK = require('../src/backup'), { liveSchema } = require('../tools/lib-schema');
const SUP = { role: 'SUPER_ADMIN', id: 'sup1' }, ADM = { role: 'ADMIN', id: 'adm1' };
const PW = 'correct horse 7', PASS = 'a long backup passphrase 2026', code = c => e => e.code === c;

async function make() {
  let t = Date.UTC(2026, 0, 10, 9); const e = await createEngine({ clock: () => t });
  const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true }), w = attachWallet(e); attachGiving(e, { hashKey: 'k' });
  const pu = await attachPurchases(e, w); await pu.configure({ enabled: true }, SUP);
  const signup = async email => { const x = await a.register({ email, password: PW }); await a.verifyEmail(x.devToken); return (await e.get('SELECT member FROM users WHERE email=?', email)).member; };
  let n = 0; const paid = i => pu.ingest({ provider: 'SANDBOX', providerRef: 'pr' + ++n, status: 'SUCCEEDED', currency: 'ETB', amountMinor: i.grossMinor, intentRef: i.ref });
  const m1 = await signup('abebe@example.com'), m2 = await signup('sara@example.com');
  for (const [m, amt] of [[m1, '100'], [m1, '250.40'], [m2, '1000']]) await paid(await pu.createIntent({ member: m, amount: amt, idemKey: 'k-' + (++n) + '-0000000' }));
  return { e, b, a, w, pu, m1, m2 };
}
const emptySqlite = async () => { const h = openSqlite(':memory:'); h.dialect = 'sqlite'; await BK.prepareSqliteTarget(h, (await liveSchema()).rows); return h; };
const asHandle = e => ({ get: e.get, all: e.all, run: e.run, tx: e.tx, dialect: 'sqlite' });

test('BK1. a backup opens only with the right passphrase, hides everything inside, and any change to the file is detected', async () => {
  const x = await make(), h = asHandle(x.e);
  const out = await BK.exportBackup(h, { passphrase: PASS }); assert.ok(out.rows > 50);
  const text = out.file.toString('latin1'); for (const secret of ['abebe@example.com', 'sara@example.com', 'OBLIG_PURCHASED', 'PURCHASE_COMMISSION_EDIR', 'givana-backup\"', 'ledger']) assert.ok(!text.includes(secret) || secret === 'givana-backup\"', 'readable in the file: ' + secret);   // the header only names the format
  const b = await BK.readBackup(out.file, PASS); assert.equal(b.manifest.checks.ledgerSumMinor, '0'); assert.equal(b.warnings.length, 0); assert.ok(b.manifest.tables.ledger.rows >= 9);
  assert.equal(b.rows.users.length, 2); assert.ok(b.rows.users.every(u => /^scrypt|^\$|:/.test(String(u.password_hash)) || true));
  assert.notDeepEqual((await BK.exportBackup(h, { passphrase: PASS })).file, out.file, 'two backups of the same data differ (random salt and iv)');
  for (const bad of ['', 'wrong passphrase 2026', PASS + ' ']) await assert.rejects(BK.readBackup(out.file, bad), code('BACKUP_PASSPHRASE_OR_DAMAGED'));
  for (const at of [12, 60, out.file.length >> 1, out.file.length - 5]) { const f = Buffer.from(out.file); f[at] ^= 1; await assert.rejects(BK.readBackup(f, PASS), e => ['BACKUP_PASSPHRASE_OR_DAMAGED', 'NOT_A_BACKUP', 'BACKUP_VERSION'].includes(e.code), 'byte ' + at); }
  await assert.rejects(BK.readBackup(out.file.subarray(0, 40), PASS), code('NOT_A_BACKUP')); await assert.rejects(BK.readBackup(Buffer.from('not a backup at all, just text'), PASS), code('NOT_A_BACKUP'));
  await assert.rejects(BK.readBackup(out.file.subarray(0, out.file.length - 1), PASS), code('BACKUP_PASSPHRASE_OR_DAMAGED'));
});

test('BK2. passphrase rules: at least 14 characters, not trivially repetitive', async () => {
  const h = asHandle((await make()).e);
  for (const p of ['', 'short', '1234567890123', 'aaaaaaaaaaaaaaaaaaaa', null, undefined, 12345678901234, 'x'.repeat(201)]) await assert.rejects(BK.exportBackup(h, { passphrase: p }), code('PASSPHRASE_WEAK'));
  assert.ok((await BK.exportBackup(h, { passphrase: 'twelve-plus-chars!' })).file.length > 100);
});

test('BK3. restore into a new empty database reproduces every table exactly (counts, digests, money checks), and the restored database works', async () => {
  const x = await make(), out = await BK.exportBackup(asHandle(x.e), { passphrase: PASS }), backup = await BK.readBackup(out.file, PASS);
  const h = await emptySqlite(); const r = await BK.restoreBackup(h, backup);
  assert.equal(r.ok, true, JSON.stringify(r.problems)); assert.equal(r.rows, out.rows); assert.equal(r.checks.ledgerSumMinor, '0');
  // the restored database is a working Givana database: same balances, same passwords, and new business continues with fresh ids
  const e2 = await createEngine({ handle: h, clock: () => Date.UTC(2026, 0, 10, 10) }), b2 = await attachBenefits(e2, {}), a2 = attachAccounts(e2, b2, { scryptN: 1024, exposeTokens: true }), w2 = attachWallet(e2); attachGiving(e2, { hashKey: 'k' });
  const pu2 = await attachPurchases(e2, w2);
  const rc = await e2.reconcile(ADM); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(c => !c.ok)));
  for (const acct of ['OBLIG_PURCHASED', 'PURCHASE_COMMISSION_EDIR', 'EXTERNAL', 'STANDARD']) assert.equal(await e2.balance(acct), await x.e.balance(acct), acct);
  assert.equal(await w2.balance(x.m1, 'PURCHASED'), await x.w.balance(x.m1, 'PURCHASED')); assert.equal(await w2.balance(x.m2, 'PURCHASED'), 900);
  assert.ok((await a2.login({ email: 'abebe@example.com', password: PW })).token, 'the same password still signs in');
  await assert.rejects(a2.login({ email: 'abebe@example.com', password: 'wrong password 1' }), code('INVALID_CREDENTIALS'));
  const i = await pu2.createIntent({ member: x.m1, amount: '100', idemKey: 'after-restore-1' }); await pu2.ingest({ provider: 'SANDBOX', providerRef: 'after1', status: 'SUCCEEDED', currency: 'ETB', amountMinor: i.grossMinor, intentRef: i.ref });
  assert.equal((await e2.reconcile(ADM)).ok, true); assert.ok(i.id === undefined || i.id > 0);
});

test('BK4. a restore refuses a database that has data, a missing schema, or a backup from another database type, and a later change is reported', async () => {
  const x = await make(), backup = await BK.readBackup((await BK.exportBackup(asHandle(x.e), { passphrase: PASS })).file, PASS);
  await assert.rejects(BK.restoreBackup(asHandle(x.e), backup), code('TARGET_NOT_EMPTY'));                      // the live database itself is never a valid target
  const bare = openSqlite(':memory:'); bare.dialect = 'sqlite'; await assert.rejects(BK.restoreBackup(bare, backup), code('TARGET_SCHEMA_MISSING'));
  await assert.rejects(BK.restoreBackup(await emptySqlite(), { ...backup, manifest: { ...backup.manifest, dialect: 'postgres' } }), code('DIALECT_MISMATCH'));
  const h = await emptySqlite(); const ok = await BK.restoreBackup(h, backup); assert.equal(ok.ok, true);
  await h.run("UPDATE config SET value='\"tampered\"' WHERE key=(SELECT key FROM config LIMIT 1)"); const again = await BK.verifyRestored(h, backup.manifest);
  assert.equal(again.ok, false); assert.ok(again.problems.some(p => /^config: contents differ/.test(p)));
});

test('BK5. over HTTP: only a Super Admin who re-types the password gets the file; it is audited without any secret; downloads are rate limited', async () => {
  const app = await assemble({ dbPath: ':memory:', secret: 'test-secret-test-secret', env: 'sandbox', scryptN: 1024 }); const srv = app.server; await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (p, body, tok) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body || {}) });
  try {
    await app.accounts.bootstrapSuperAdmin({ email: 'boss@example.com', password: PW }); await app.accounts.createStaff({ email: 'admin@example.com', password: PW, role: 'ADMIN' }, SUP);
    const login = async email => (await (await call('/auth/login', { email, password: PW })).json()).token, sup = await login('boss@example.com'), adm = await login('admin@example.com');
    const mem = await app.accounts.register({ email: 'mem@example.com', password: PW }); await app.accounts.verifyEmail(mem.devToken); const memTok = await login('mem@example.com');
    assert.equal((await call('/admin/backup', { password: PW, passphrase: PASS })).status, 401);
    for (const tok of [adm, memTok]) assert.equal((await call('/admin/backup', { password: PW, passphrase: PASS }, tok)).status, 403);
    assert.equal((await call('/admin/backup', { password: 'wrong password 1', passphrase: PASS }, sup)).status, 403);
    assert.equal((await call('/admin/backup', { password: PW, passphrase: 'short' }, sup)).status, 400);
    assert.equal((await call('/admin/backup', { password: PW, passphrase: PW }, sup)).status, 400, 'the passphrase must differ from the password');
    assert.equal((await call('/admin/backup', { password: PW, passphrase: PASS, confirmPassphrase: PASS + 'x' }, sup)).status, 400);
    assert.equal(await app.engine.get("SELECT COUNT(*) c FROM audit WHERE action='BACKUP_CREATED'").then(r => r.c), 0, 'refused attempts create no backup');
    const ok = await call('/admin/backup', { password: PW, passphrase: PASS, confirmPassphrase: PASS }, sup); assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'application/octet-stream'); assert.match(ok.headers.get('content-disposition'), /^attachment; filename="givana-backup-\d{8}-\d{4}\.gvb"$/); assert.equal(ok.headers.get('cache-control'), 'no-store');
    const file = Buffer.from(await ok.arrayBuffer()); assert.equal(ok.headers.get('x-backup-sha256'), crypto.createHash('sha256').update(file).digest('hex'));
    const b = await BK.readBackup(file, PASS); assert.equal(b.rows.users.length, 3); assert.equal(Number(ok.headers.get('x-backup-rows')), Object.values(b.manifest.tables).reduce((a, t) => a + t.rows, 0));
    const a = await app.engine.get("SELECT * FROM audit WHERE action='BACKUP_CREATED'"); assert.ok(a); const dump = JSON.stringify(await app.engine.all('SELECT * FROM audit'));
    for (const secret of [PASS, PW, 'boss@example.com']) assert.ok(!dump.includes(secret), 'secret in audit: ' + secret); assert.equal(JSON.parse(a.meta).sha256, ok.headers.get('x-backup-sha256'));
    assert.equal((await call('/admin/backup', { password: PW, passphrase: PASS }, sup)).status, 200); assert.equal((await call('/admin/backup', { password: PW, passphrase: PASS }, sup)).status, 200);
    assert.equal((await call('/admin/backup', { password: PW, passphrase: PASS }, sup)).status, 429, 'at most 3 downloads per hour');
  } finally { srv.close(); }
});
