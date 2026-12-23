'use strict';
// LIVE PostgreSQL tests. They run ONLY when TEST_DATABASE_URL points at an empty PostgreSQL test database (never real data); otherwise every test here is reported as SKIPPED, not passed.
//   TEST_DATABASE_URL=postgresql://user:pass@host:5432/givana_test npm run test:pg
const test = require('node:test'), assert = require('node:assert/strict');
const URL_ = process.env.TEST_DATABASE_URL, SKIP = URL_ ? false : 'TEST_DATABASE_URL is not set: these tests need a real PostgreSQL server';
const T = (name, fn) => test(name, { skip: SKIP }, fn);
let pg, pool, openPostgres, applyMigrations, createEngine, grantApplicationRole; const schemas = [], roles = [];
const crypto = require('node:crypto');
if (URL_) {
  pg = require('pg'); ({ openPostgres } = require('../src/db-postgres')); ({ applyMigrations } = require('../src/pgmigrate')); ({ createEngine } = require('../src/engine')); ({ grantApplicationRole } = require('../src/pgroles'));
  const num = v => Number(v); pool = new pg.Pool({ connectionString: URL_, max: 12, types: { getTypeParser: (oid, f) => (oid === 20 || oid === 1700) ? num : pg.types.getTypeParser(oid, f) } });
}
let n = 0;
async function fresh(opts = {}) {
  const schema = `givana_l_${process.pid}_${Date.now().toString(36)}_${++n}`; schemas.push(schema);
  await applyMigrations({ pool, schema });
  const p = new pg.Pool({ connectionString: URL_, max: 12, types: { getTypeParser: (oid, f) => (oid === 20 || oid === 1700) ? Number : pg.types.getTypeParser(oid, f) } }); p.on('connect', c => c.query(`SET search_path TO ${schema}`));
  const handle = await openPostgres({ pool: p, serialize: opts.serialize !== false }); let t = opts.start || Date.UTC(2026, 0, 10);
  const e = await createEngine({ handle, clock: () => t++ }); e.set = ms => { t = ms; }; e._pool = p; e._schema = schema; e._handle = handle; return e;
}
const SUPER = { role: 'SUPER_ADMIN', id: 'root' }, ADMIN = { role: 'ADMIN', id: 'adm' };
const pay = (e, ref, member = 'a', amountMinor = 10000, kind = 'MONTHLY') => e.ingestPaymentEvent({ provider: 'SANDBOX', providerRef: ref, status: 'SUCCEEDED', kind, member, amountMinor, currency: 'ETB', sandbox: true });

let lseq = 0;
const seedLevel = async (e, member, pts) => { const c = pts * 100, n = ++lseq;   // a funded Level Reward credit (source AF), the same two writes the monthly reveal makes; Reserve-funded grants no longer exist
  await e.tx(async () => { await e.post('lseed:' + n, 'POINTS_ISSUED', [{ account: 'REWARD_AF_POOL', amount: -c }, { account: 'OBLIG_AF', amount: c }], { member });
    await e.run('INSERT INTO points(ts_ms,member,source,amount,type,period,idem_key) VALUES (?,?,?,?,?,?,?)', Date.now(), member, 'AF', pts, 'AF_REWARD', '2026-01', 'lseed' + n); }); };
test.after(async () => { if (!URL_) return; for (const s of schemas) { try { await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`); } catch (_) {} } for (const r of roles) { try { await pool.query(`DROP OWNED BY ${r}`); await pool.query(`DROP ROLE IF EXISTS ${r}`); } catch (_) {} } await pool.end(); });

T('L1. migrations on a clean schema create every table; a repeat run changes nothing', async () => {
  const schema = `givana_l_${process.pid}_mig`; schemas.push(schema);
  const r1 = await applyMigrations({ pool, schema }); assert.deepEqual(r1.applied, ['001_schema.sql', '002_mfa.sql', '003_purchase_split_90_10.sql', '004_manual_payments.sql', '005_unified_wallet.sql', '006_task_center.sql', '007_task_play.sql', '008_live.sql', '009_badge_quantity.sql', '010_badge_workflow.sql']);
  const r2 = await applyMigrations({ pool, schema }); assert.deepEqual(r2, { applied: [], skipped: ['001_schema.sql', '002_mfa.sql', '003_purchase_split_90_10.sql', '004_manual_payments.sql', '005_unified_wallet.sql', '006_task_center.sql', '007_task_play.sql', '008_live.sql', '009_badge_quantity.sql', '010_badge_workflow.sql'] });
  const c = await pool.query('SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_schema=$1', [schema]); assert.ok(c.rows[0].n >= 80);
  const lv = await pool.query("SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_schema=$1 AND table_name LIKE 'live\\_%'", [schema]); assert.equal(lv.rows[0].n, 22);   // Givana Live tables from 008_live.sql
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
  const e = await fresh(); await pay(e, 'u1'); await e.run("INSERT INTO points(ts_ms,member,source,amount,type,period,idem_key) VALUES (1,'seed','RESERVE',1,'TEST','2026-01','l4-seed')"); await e.run("INSERT INTO audit(ts_ms,actor,action) VALUES (1,'seed','L4_SEED')");   // a row must exist, or a row-level trigger has nothing to refuse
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
  const e = await fresh(); await pay(e, 'fund', 'funder', 100000); await seedLevel(e, 'shopper', 40);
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

T('L13. SEPARATE ROLES: the migration role owns the schema; the application role owns nothing, cannot CREATE/ALTER/DROP/TRUNCATE, and still does every legitimate operation; append-only protections stay effective', async () => {
  const schema = `givana_l_${process.pid}_roles`; schemas.push(schema);
  await applyMigrations({ pool, schema });                                                          // as the migration role (the test database user)
  const role = `givana_app_${process.pid}_${crypto.randomBytes(3).toString('hex')}`, password = crypto.randomBytes(18).toString('hex'); roles.push(role);   // generated here, never stored
  await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  const g = await grantApplicationRole({ pool, schema, role }); assert.ok(g.appendOnlyRevokes >= 60, 'append-only tables lose UPDATE/DELETE privileges');
  // 1. catalogue facts, asked as the migration role
  assert.equal((await pool.query('SELECT COUNT(*)::int n FROM pg_tables WHERE schemaname=$1 AND tableowner=$2', [schema, role])).rows[0].n, 0, 'the application role owns no table');
  assert.equal((await pool.query('SELECT COUNT(*)::int n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND pg_get_userbyid(p.proowner)=$2', [schema, role])).rows[0].n, 0, 'the application role owns no function or trigger function');
  assert.equal((await pool.query('SELECT has_schema_privilege($1,$2,$3) b', [role, schema, 'CREATE'])).rows[0].b, false, 'no CREATE on the schema');
  const tabs = (await pool.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [schema])).rows.map(r => r.tablename);
  for (const t of tabs) for (const priv of ['TRUNCATE', 'TRIGGER', 'REFERENCES']) assert.equal((await pool.query('SELECT has_table_privilege($1,$2,$3) b', [role, `${schema}.${t}`, priv])).rows[0].b, false, `${priv} on ${t}`);
  assert.equal((await pool.query('SELECT has_table_privilege($1,$2,$3) b', [role, `${schema}.schema_migrations`, 'SELECT'])).rows[0].b, false);
  assert.equal((await pool.query('SELECT has_table_privilege($1,$2,$3) b', [role, `${schema}.payments`, 'UPDATE'])).rows[0].b, true, 'ordinary tables stay writable');
  for (const t of ['ledger', 'points', 'audit']) { assert.equal((await pool.query('SELECT has_table_privilege($1,$2,$3) b', [role, `${schema}.${t}`, 'UPDATE'])).rows[0].b, false, 'UPDATE on ' + t); assert.equal((await pool.query('SELECT has_table_privilege($1,$2,$3) b', [role, `${schema}.${t}`, 'DELETE'])).rows[0].b, false, 'DELETE on ' + t); }
  // 2. the application connects as the application role and does real work
  const u = new URL(URL_); u.username = role; u.password = password;
  const appPool = new pg.Pool({ connectionString: u.toString(), max: 4, types: { getTypeParser: (oid, f) => (oid === 20 || oid === 1700) ? Number : pg.types.getTypeParser(oid, f) } }); appPool.on('connect', c => c.query(`SET search_path TO ${schema}`));
  try {
    const who = await appPool.query('SELECT current_user u, (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) su'); assert.equal(who.rows[0].u, role); assert.equal(who.rows[0].su, false);
    let t = Date.UTC(2026, 0, 10); const handle = await openPostgres({ pool: appPool }), e = await createEngine({ handle, clock: () => t++ });
    await pay(e, 'role-1', 'ra', 100000); await pay(e, 'role-2', 'rb', 100000);
    t = Date.UTC(2026, 1, 1); assert.deepEqual((await e.autoReveal()).revealed, ['2026-01']); assert.equal((await e.reconcile(ADMIN)).ok, true);
    await e.upsertProduct({ id: 'cup', name: 'Cup', pricePoints: 10, stock: 2 }, ADMIN); assert.equal((await e.redeem({ member: 'ra', productId: 'cup', idemKey: 'role-key-1' })).status, 'CONFIRMED');   // Level Reward points come from the real monthly reveal, as the application role
    // 3. everything an attacker with the application's credentials might try
    const denied = async (sql, code = '42501') => { await assert.rejects(appPool.query(sql), err => { assert.equal(err.code, code, sql + ' -> ' + err.code + ' ' + err.message); return true; }); };
    await denied('CREATE TABLE sneaky (a int)'); await denied(`CREATE TABLE ${schema}.sneaky (a int)`); await denied('ALTER TABLE ledger ADD COLUMN z int'); await denied('DROP TABLE ledger'); await denied('DROP TABLE payments');
    await denied('DROP TRIGGER ledger_no_update ON ledger'); await denied('DROP TRIGGER IF EXISTS audit_no_delete ON audit'); await denied('TRUNCATE ledger'); await denied('TRUNCATE payments');
    await denied("CREATE OR REPLACE FUNCTION ledger_no_update_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$"); await denied('ALTER TABLE ledger DISABLE TRIGGER ALL'); await denied(`DROP SCHEMA ${schema} CASCADE`);
    await denied('UPDATE ledger SET amount_minor = amount_minor + 1'); await denied('DELETE FROM ledger'); await denied('UPDATE audit SET actor = actor'); await denied('SELECT * FROM schema_migrations'); await denied("INSERT INTO schema_migrations(version,checksum,applied_ms) VALUES ('x','y',1)");
    await denied('ALTER ROLE ' + role + ' SUPERUSER'); await denied('SET ROLE ' + (await pool.query('SELECT current_user u')).rows[0].u);   // cannot become the migration role
    // 4. the append-only TRIGGERS still refuse the owner itself (so even a leaked migration role cannot quietly rewrite history without dropping a trigger, which would be visible)
    for (const sql of ['UPDATE ledger SET amount_minor = amount_minor + 1', 'DELETE FROM ledger', 'TRUNCATE ledger', 'UPDATE points SET amount = 1', 'DELETE FROM audit']) await assert.rejects(pool.query(sql.replace(/\b(ledger|points|audit)\b/, `${schema}.$1`)), /append-only|never|cannot/i, sql);
  } finally { await appPool.end(); }
});
T('L14. DATABASE ERROR MASKING: a real database failure is answered with a bare 500; the response reveals no SQL, table, schema, host, user or password (the detail goes to the server log only, without secrets)', async () => {
  const { assemble } = require('../src/assemble'), { signToken } = require('../src/auth');
  const schema = `givana_l_${process.pid}_mask`; schemas.push(schema); await applyMigrations({ pool, schema });
  const p = new pg.Pool({ connectionString: URL_, max: 4, types: { getTypeParser: (oid, f) => (oid === 20 || oid === 1700) ? Number : pg.types.getTypeParser(oid, f) } }); p.on('connect', c => c.query(`SET search_path TO ${schema}`));
  const handle = await openPostgres({ pool: p }), a = await assemble({ env: 'sandbox', secret: 'masksecret', scryptN: 1024, dbHandle: handle });
  await new Promise(r => a.server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + a.server.address().port, tok = signToken({ role: 'ADMIN', sub: 'adm1' }, 'masksecret');
  const orig = console.error, logged = []; console.error = (...x) => logged.push(x.join(' '));
  try {
    const ok = await fetch(base + '/admin/purchases/report', { headers: { authorization: 'Bearer ' + tok } }); assert.equal(ok.status, 200);
    await pool.query(`ALTER TABLE ${schema}.point_purchases RENAME TO point_purchases_renamed`);          // a genuine database failure: the next query hits a missing table
    const r = await fetch(base + '/admin/purchases/report', { headers: { authorization: 'Bearer ' + tok } }), text = await r.text(), j = JSON.parse(text);
    assert.equal(r.status, 500); assert.deepEqual(j, { error: 'INTERNAL', message: 'internal error' });
    const u = new URL(URL_); for (const secret of ['point_purchases', 'SELECT', 'relation', 'does not exist', 'FROM', schema, u.hostname, u.pathname.slice(1), decodeURIComponent(u.username), decodeURIComponent(u.password), 'postgres', 'pg_', '42P01', 'stack', 'node_modules']) if (secret) assert.ok(!text.toLowerCase().includes(String(secret).toLowerCase()), 'the response leaks: ' + secret);
    assert.ok(logged.some(l => l.includes('point_purchases')), 'the detail is in the server log'); if (u.password) assert.ok(!logged.join(' ').includes(decodeURIComponent(u.password)), 'the log never contains the database password');
    const bad = await fetch(base + '/admin/orders/cancel', { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify({ orderId: { a: 1 }, reason: 'long enough reason' }) }); const bt = await bad.text(); assert.ok(bad.status >= 400 && bad.status < 500, 'a bad request is the caller\'s error, not a 500: ' + bad.status); assert.ok(!/SELECT|relation|postgres/i.test(bt));
  } finally { console.error = orig; a.server.close(); await p.end(); }
});

T('L15. backup then restore on real PostgreSQL: every table, the money checks, and a refusal of a non-empty target', async () => {
  const BK = require('../src/backup'), A = await fresh();
  await pay(A, 'bk1', 'a', 10000); await pay(A, 'bk2', 'b', 25000);
  const out = await BK.exportBackup(A._handle, { passphrase: 'a long backup passphrase 2026' }); assert.ok(out.rows > 20);
  const b = await BK.readBackup(out.file, 'a long backup passphrase 2026'); assert.equal(b.manifest.dialect, 'postgres'); assert.equal(b.manifest.checks.ledgerSumMinor, '0'); assert.equal(b.warnings.length, 0);
  const schema = `givana_l_${process.pid}_rst`; schemas.push(schema); await applyMigrations({ pool, schema });
  const p2 = new pg.Pool({ connectionString: URL_, max: 4, types: { getTypeParser: (oid, f) => (oid === 20 || oid === 1700) ? Number : pg.types.getTypeParser(oid, f) } }); p2.on('connect', c => c.query(`SET search_path TO ${schema}`));
  const target = await openPostgres({ pool: p2 });
  try {
    const r = await BK.restoreBackup(target, b); assert.equal(r.ok, true);
    assert.equal((await target.get('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger')).s, 0);
    assert.equal((await target.get('SELECT COUNT(*) c FROM ledger')).c, (await A.get('SELECT COUNT(*) c FROM ledger')).c);
    await assert.rejects(BK.restoreBackup(target, b), e => e.code === 'TARGET_NOT_EMPTY');   // a database that already has data is never overwritten
  } finally { await target.close(); }
});
