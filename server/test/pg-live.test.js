'use strict';
// LIVE PostgreSQL tests. They run ONLY when TEST_DATABASE_URL points at an empty PostgreSQL test database (never real data); otherwise every test here is reported as SKIPPED, not passed.
//   TEST_DATABASE_URL=postgresql://user:pass@host:5432/givana_test npm run test:pg
const test = require('node:test'), assert = require('node:assert/strict');
const URL_ = process.env.TEST_DATABASE_URL, SKIP = URL_ ? false : 'TEST_DATABASE_URL is not set: these tests need a real PostgreSQL server';
const T = (name, fn) => test(name, { skip: SKIP }, fn);
let pg, pool, openPostgres, applyMigrations, createEngine; const schemas = [];
if (URL_) {
  pg = require('pg'); ({ openPostgres } = require('../src/db-postgres')); ({ applyMigrations } = require('../src/pgmigrate')); ({ createEngine } = require('../src/engine'));
  const num = v => Number(v); pool = new pg.Pool({ connectionString: URL_, max: 12, types: { getTypeParser: (oid, f) => (oid === 20 || oid === 1700) ? num : pg.types.getTypeParser(oid, f) } });
}
let n = 0;
async function fresh(opts = {}) {
  const schema = `givana_l_${process.pid}_${Date.now().toString(36)}_${++n}`; schemas.push(schema);
  await applyMigrations({ pool, schema });
  const p = new pg.Pool({ connectionString: URL_, max: 12, types: { getTypeParser: (oid, f) => (oid === 20 || oid === 1700) ? Number : pg.types.getTypeParser(oid, f) } }); p.on('connect', c => c.query(`SET search_path TO ${schema}`));
  const handle = await openPostgres({ pool: p, serialize: opts.serialize !== false }); let t = opts.start || Date.UTC(2026, 0, 10);
  const e = await createEngine({ handle, clock: () => t++ }); e.set = ms => { t = ms; }; e._pool = p; e._schema = schema; return e;
}
const SUPER = { role: 'SUPER_ADMIN', id: 'root' }, ADMIN = { role: 'ADMIN', id: 'adm' };
const pay = (e, ref, member = 'a', amountMinor = 10000, kind = 'MONTHLY') => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: ref, status: 'SUCCEEDED', kind, member, amountMinor, currency: 'ETB', sandbox: true });
test.after(async () => { if (!URL_) return; for (const s of schemas) { try { await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`); } catch (_) {} } await pool.end(); });

T('L1. migrations on a clean schema create every table; a repeat run changes nothing', async () => {
  const schema = `givana_l_${process.pid}_mig`; schemas.push(schema);
  const r1 = await applyMigrations({ pool, schema }); assert.deepEqual(r1.applied, ['001_schema.sql']);
  const r2 = await applyMigrations({ pool, schema }); assert.deepEqual(r2, { applied: [], skipped: ['001_schema.sql'] });
  const c = await pool.query('SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_schema=$1', [schema]); assert.ok(c.rows[0].n >= 80);
});
T('L2. the adapter: ids, ignore-on-conflict, null-safe compare, BIGINT/SUM/COUNT come back as numbers', async () => {
  const e = await fresh();
  const r = await e.run("INSERT INTO audit(ts_ms,actor,action,ref,meta) VALUES (?,?,?,?,?)", 1, 'x', 'T', 's', '{}'); assert.ok(Number.isInteger(r.lastInsertRowid) && r.lastInsertRowid > 0);
  await e.run('INSERT OR IGNORE INTO config(key,value) VALUES (?,?)', 'dup', '1'); const again = await e.run('INSERT OR IGNORE INTO config(key,value) VALUES (?,?)', 'dup', '2'); assert.equal(again.changes, 0); assert.equal((await e.get('SELECT value FROM config WHERE key=?', 'dup')).value, '1');
  assert.equal(typeof (await e.get('SELECT COUNT(*) c FROM audit')).c, 'number'); assert.equal(typeof (await e.get('SELECT COALESCE(SUM(ts_ms),0) s FROM audit')).s, 'number');
  assert.equal((await e.all('SELECT 1 x WHERE ? IS NOT ?', null, 5)).length, 1); assert.equal((await e.all('SELECT 1 x WHERE ? IS NOT ?', null, null)).length, 0);
});
T('L3. rollback: an error inside a transaction leaves nothing behind; nested transactions join the outer one', async () => {
  const e = await fresh();
  await assert.rejects(e.tx(async () => { await e.run('INSERT INTO config(key,value) VALUES (?,?)', 'rb', '1'); throw new Error('boom'); }), /boom/);
  assert.equal(await e.get('SELECT 1 x FROM config WHERE key=?', 'rb'), undefined);
  await assert.rejects(e.tx(async () => { await e.tx(async () => { await e.run('INSERT INTO config(key,value) VALUES (?,?)', 'n1', '1'); }); throw new Error('outer fails'); }), /outer fails/);
  assert.equal(await e.get('SELECT 1 x FROM config WHERE key=?', 'n1'), undefined);
});
T('L4. unique constraints raise 23505; append-only tables refuse UPDATE, DELETE and TRUNCATE', async () => {
  const e = await fresh(); await pay(e, 'u1');
  await assert.rejects(e.run("INSERT INTO payments(provider,provider_ref,kind,amount_minor,currency,status,sandbox,verified_ms,period) VALUES ('SANDBOX','u1','MONTHLY',1,'ETB','VERIFIED',1,1,'2026-01')"), err => err.code === '23505');
  for (const sql of ['UPDATE ledger SET amount_minor=1', 'DELETE FROM ledger', 'TRUNCATE ledger', 'UPDATE points SET amount=1', 'DELETE FROM audit']) await assert.rejects(e.run(sql), /append-only|never|cannot/i, sql);
});
T('L5. registration and monthly contribution accounting balance to zero and reconcile', async () => {
  const e = await fresh(); for (let i = 0; i < 5; i++) await pay(e, 'm' + i, 'mem' + i, 10000 + i * 100);
  const sum = await e.get("SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE type='ALLOCATION'"); assert.equal(sum.s, 0, 'every posting set balances to zero');
  const rec = await e.reconcile(ADMIN); assert.equal(rec.ok, true);
});
T('L6. duplicate webhook events: the same provider reference posts once, even when sent 15 times at the same moment', async () => {
  const e = await fresh(); const rs = await Promise.all(Array.from({ length: 15 }, () => pay(e, 'same-ref', 'dupmem', 12345)));
  assert.equal((await e.get('SELECT COUNT(*) c FROM payments WHERE provider_ref=?', 'same-ref')).c, 1); assert.equal(rs.filter(r => !r.duplicate).length, 1);
  const posted = (await e.get("SELECT COUNT(*) c FROM ledger WHERE payment_id=(SELECT id FROM payments WHERE provider_ref='same-ref') AND type='ALLOCATION'")).c; const again = await pay(e, 'same-ref', 'dupmem', 12345); assert.equal(again.duplicate, true);
  assert.equal((await e.get("SELECT COUNT(*) c FROM ledger WHERE payment_id=(SELECT id FROM payments WHERE provider_ref='same-ref') AND type='ALLOCATION'")).c, posted); assert.equal((await e.reconcile(ADMIN)).ok, true);
});
T('L7. concurrent payments from many members: all posted once, totals exact, books balance', async () => {
  const e = await fresh(); await Promise.all(Array.from({ length: 30 }, (_, i) => pay(e, 'cp' + i, 'cm' + (i % 7), 10000)));
  assert.equal((await e.get('SELECT COUNT(*) c FROM payments')).c, 30); assert.equal((await e.get("SELECT SUM(amount_minor) s FROM payments")).s, 300000);
  assert.equal((await e.get("SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE type='ALLOCATION'")).s, 0); assert.equal((await e.reconcile(ADMIN)).ok, true);
});
T('L8. concurrent point operations: stock never oversold, points never negative, the member is charged only for confirmed orders', async () => {
  const e = await fresh(); await pay(e, 'fund', 'funder', 100000); await e.adminGrant({ member: 'shopper', points: 40, reason: 'live test funding', key: 'live-grant-1' }, SUPER);
  await e.upsertProduct({ id: 'cup', name: 'Cup', pricePoints: 10, stock: 3 }, ADMIN);
  const rs = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => e.redeem({ member: 'shopper', productId: 'cup', idemKey: 'live-key-' + i })));
  const ok = rs.filter(r => r.status === 'fulfilled' && r.value.status === 'CONFIRMED').length; assert.equal(ok, 3);
  assert.equal((await e.get("SELECT stock s FROM products WHERE id='cup'")).s, 0); assert.equal(await e.pointsBalance('shopper'), 40 - 3 * 10); assert.equal((await e.reconcile(ADMIN)).ok, true);
});
T('L9. queue reveal: repeated and simultaneous scheduler runs reveal a month once and post once', async () => {
  const e2 = await fresh(); await pay(e2, 'q1', 'qa'); await pay(e2, 'q2', 'qb'); e2.set(Date.UTC(2026, 1, 1));
  const runs = await Promise.all(Array.from({ length: 6 }, () => e2.autoReveal())); assert.equal(runs.flatMap(r => r.revealed).filter(p => p === '2026-01').length, 1);
  assert.equal((await e2.get("SELECT COUNT(*) c FROM audit WHERE action='MONTH_REVEALED'")).c, 1); const l = (await e2.get("SELECT COUNT(*) c FROM ledger WHERE event LIKE 'reveal:%'")).c;
  await e2.autoReveal(); assert.equal((await e2.get("SELECT COUNT(*) c FROM ledger WHERE event LIKE 'reveal:%'")).c, l); assert.equal((await e2.reconcile(ADMIN)).ok, true);
});
T('L10. the billing-month boundary is UTC: the last second of the month belongs to that month, the first instant of the next day to the next', async () => {
  const e = await fresh({ start: Date.UTC(2026, 0, 31, 23, 59, 59, 0) }); await pay(e, 'b1', 'ba'); const p1 = (await e.get("SELECT period FROM payments WHERE provider_ref='b1'")).period;
  e.set(Date.UTC(2026, 1, 1, 0, 0, 0, 0)); await pay(e, 'b2', 'bb'); const p2 = (await e.get("SELECT period FROM payments WHERE provider_ref='b2'")).period; assert.equal(p1, '2026-01'); assert.equal(p2, '2026-02');
});
T('L11. authorization is enforced identically: a member cannot run admin functions', async () => {
  const e = await fresh(); await assert.rejects(e.upsertProduct({ id: 'x', name: 'X', pricePoints: 1, stock: 1 }, { role: 'MEMBER', id: 'm' }), err => err.code === 'FORBIDDEN');
});
T('L12. with serialisation OFF, concurrent transactions are still safe on the ledger (retry on deadlock); the data is intact', async () => {
  const e = await fresh({ serialize: false }); await Promise.all(Array.from({ length: 12 }, (_, i) => pay(e, 'ns' + i, 'nm' + (i % 3), 10000)));
  assert.equal((await e.get('SELECT COUNT(*) c FROM payments')).c, 12); assert.equal((await e.reconcile(ADMIN)).ok, true);
});
