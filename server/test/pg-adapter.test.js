'use strict';
// Tests of the PostgreSQL adapter's own logic against a FAKE pool (no server). Real PostgreSQL behaviour is tested in pg-live.test.js.
const test = require('node:test'), assert = require('node:assert/strict');
const { openPostgres, translate, checkParam, isDdl } = require('../src/db-postgres');
const { resolveDatabase, maskUrl } = require('../src/dbconfig');
const { fakePool } = require('../testlib/fakepg');
const ID = new Set(['ledger', 'users']);

test('PG1. placeholders become $1.. and quoted text is never touched', () => {
  assert.equal(translate("SELECT * FROM t WHERE a=? AND b='why?' AND c=?", ID).text, "SELECT * FROM t WHERE a=$1 AND b='why?' AND c=$2");
  assert.equal(translate("SELECT 'it''s ?' AS x, ?", ID).text, "SELECT 'it''s ?' AS x, $1");
  assert.equal(translate('SELECT "odd?name" FROM t WHERE a=?', ID).text, 'SELECT "odd?name" FROM t WHERE a=$1');
  assert.equal(translate('SELECT 1;', ID).text, 'SELECT 1');
});
test('PG2. SQLite-isms are rewritten: IS NOT ?, INSERT OR IGNORE, RETURNING id', () => {
  assert.equal(translate('SELECT member FROM member_banks WHERE bank_hash=? AND member IS NOT ?', ID).text, 'SELECT member FROM member_banks WHERE bank_hash=$1 AND member IS DISTINCT FROM $2');
  assert.equal(translate('INSERT OR IGNORE INTO config(key,value) VALUES (?,?)', ID).text, 'INSERT INTO config(key,value) VALUES ($1,$2) ON CONFLICT DO NOTHING');
  const a = translate('INSERT INTO ledger(ts_ms,event) VALUES (?,?)', ID); assert.equal(a.text, 'INSERT INTO ledger(ts_ms,event) VALUES ($1,$2) RETURNING id'); assert.equal(a.returning, 'ledger');
  const b = translate('INSERT INTO config(key,value) VALUES (?,?)', ID); assert.equal(b.text, 'INSERT INTO config(key,value) VALUES ($1,$2)'); assert.equal(b.returning, null);   // no id column: nothing to return
  assert.equal(translate('INSERT INTO ledger(x) VALUES (?) RETURNING id', ID).text, 'INSERT INTO ledger(x) VALUES ($1) RETURNING id');   // not added twice
  assert.equal(translate("INSERT OR IGNORE INTO t(a) VALUES ('x ? y')", ID).params, 0);
});
test('PG3. statements that cannot work on PostgreSQL are refused, never half-translated', () => {
  assert.throws(() => translate('INSERT OR REPLACE INTO t(a) VALUES (?)', ID), /not supported on PostgreSQL/);
  assert.throws(() => translate('REPLACE INTO t(a) VALUES (?)', ID), /not supported on PostgreSQL/);
  assert.throws(() => translate("SELECT sql FROM sqlite_master WHERE name='x'", ID), /SQLite-only/);
  assert.throws(() => translate('PRAGMA foreign_keys=ON', ID), /SQLite-only/);
});
test('PG4. parameters are checked like SQLite does (undefined, objects, booleans, NaN are refused; null, numbers, strings, bigint, Buffer pass)', () => {
  for (const ok of [null, 0, -5, 1.5, 'x', '', 10n, Buffer.from('a')]) assert.doesNotThrow(() => checkParam(ok, 1));
  for (const bad of [undefined, {}, [], true, false, NaN, Infinity, () => 1]) assert.throws(() => checkParam(bad, 2), TypeError);
  assert.match(((() => { try { checkParam(undefined, 3); } catch (e) { return e.message; } })()), /cannot be bound to (SQLite|SQL) parameter 3/);   // the same message pattern app.js turns into HTTP 400
});
test('PG5. get/all/run: parameters in order, lastInsertRowid from RETURNING id, changes from rowCount, wrong parameter count refused', async () => {
  const pool = fakePool(); const d = await openPostgres({ pool, requireTables: ['config'] });
  const r = await d.run('INSERT INTO ledger(ts_ms,event) VALUES (?,?)', 5, 'e'); assert.deepEqual(r, { changes: 1, lastInsertRowid: 42 });
  const last = pool.log[pool.log.length - 1]; assert.equal(last.text, 'INSERT INTO ledger(ts_ms,event) VALUES ($1,$2) RETURNING id'); assert.deepEqual(last.params, [5, 'e']);
  const r2 = await d.run('UPDATE ledger SET event=? WHERE id=?', 'x', 1); assert.equal(r2.lastInsertRowid, undefined);
  await assert.rejects(() => d.get('SELECT ? , ?', 1), /2 placeholders but 1 values/);
  await assert.rejects(() => d.run('INSERT INTO ledger(ts_ms) VALUES (?)', undefined), TypeError);
  assert.equal(pool.log.filter(l => l.client === 'pool' && /VALUES \(\$1\)/.test(l.text || '')).length, 0);   // the refused statement never reached the database
});
test('PG6. tx: BEGIN, advisory lock, all statements on ONE client, COMMIT, client released', async () => {
  const pool = fakePool(); const d = await openPostgres({ pool, requireTables: ['config'] }); pool.log.length = 0;
  const out = await d.tx(async () => { await d.run('UPDATE a SET x=?', 1); await d.get('SELECT 1'); return 'done'; });
  assert.equal(out, 'done');
  const seq = pool.log.map(l => l.text || 'release:' + l.release); assert.deepEqual(seq, ['BEGIN', 'SELECT pg_advisory_xact_lock($1)', 'UPDATE a SET x=$1', 'SELECT 1', 'COMMIT', 'release:ok']);
  assert.equal(new Set(pool.log.map(l => l.client)).size, 1); assert.equal(pool.open, 0);
});
test('PG7. tx: an error rolls back, releases the client and is rethrown; nothing is committed', async () => {
  const pool = fakePool(); const d = await openPostgres({ pool, requireTables: ['config'] }); pool.log.length = 0;
  await assert.rejects(() => d.tx(async () => { await d.run('UPDATE a SET x=1'); throw new Error('boom'); }), /boom/);
  const seq = pool.log.map(l => l.text || 'release:' + l.release); assert.ok(seq.includes('ROLLBACK')); assert.ok(!seq.includes('COMMIT')); assert.equal(pool.open, 0);
});
test('PG8. tx: nested tx() joins the outer transaction (one BEGIN, one COMMIT); statements outside use the pool', async () => {
  const pool = fakePool(); const d = await openPostgres({ pool, requireTables: ['config'] }); pool.log.length = 0;
  await d.tx(async () => { await d.tx(async () => { await d.run('UPDATE a SET x=1'); }); await d.run('UPDATE b SET y=1'); });
  assert.equal(pool.log.filter(l => l.text === 'BEGIN').length, 1); assert.equal(pool.log.filter(l => l.text === 'COMMIT').length, 1);
  await d.run('UPDATE c SET z=1'); assert.equal(pool.log[pool.log.length - 1].client, 'pool');
});
test('PG9. tx: a failed ROLLBACK destroys the connection instead of returning it to the pool', async () => {
  const pool = fakePool({ handler: t => (t === 'ROLLBACK' ? new Error('connection lost') : undefined) }); const d = await openPostgres({ pool, requireTables: ['config'] });
  await assert.rejects(() => d.tx(async () => { throw new Error('x'); }), /x/);
  assert.ok(pool.log.some(l => l.release === 'destroy')); assert.equal(pool.open, 0);
});
test('PG10. tx: with serialisation OFF a deadlock or serialization failure is retried (max 3 attempts); other errors are not; with it ON nothing is retried', async () => {
  let n = 0; const dead = Object.assign(new Error('deadlock'), { code: '40P01' });
  const pool = fakePool({ handler: t => (t === 'UPDATE q SET x=1' && ++n < 3 ? dead : undefined) }); const d = await openPostgres({ pool, serialize: false, requireTables: ['config'] });
  await d.tx(async () => { await d.run('UPDATE q SET x=1'); }); assert.equal(n, 3); assert.equal(pool.open, 0);
  n = -99; await assert.rejects(() => d.tx(async () => { await d.run('UPDATE q SET x=1'); }), /deadlock/);    // always fails: stops after 3 attempts
  const p2 = fakePool({ handler: t => (t === 'UPDATE q SET x=1' ? Object.assign(new Error('other'), { code: '23505' }) : undefined) }); const d2 = await openPostgres({ pool: p2, serialize: false, requireTables: ['config'] });
  await assert.rejects(() => d2.tx(async () => { await d2.run('UPDATE q SET x=1'); }), /other/); assert.equal(p2.log.filter(l => l.text === 'BEGIN').length, 1);
  let m = 0; const p3 = fakePool({ handler: t => (t === 'UPDATE q SET x=1' ? (m++, dead) : undefined) }); const d3 = await openPostgres({ pool: p3, requireTables: ['config'] });
  await assert.rejects(() => d3.tx(async () => { await d3.run('UPDATE q SET x=1'); }), /deadlock/); assert.equal(m, 1);
});
test('PG11. concurrent transactions each get their own client and never mix statements', async () => {
  const pool = fakePool(); const d = await openPostgres({ pool, requireTables: ['config'] }); pool.log.length = 0;
  await Promise.all([1, 2, 3, 4].map(i => d.tx(async () => { await new Promise(r => setTimeout(r, 5 - i)); await d.run('UPDATE t SET x=?', i); })));
  const byClient = {}; for (const l of pool.log) if (l.text && /^UPDATE/.test(l.text)) (byClient[l.client] = byClient[l.client] || []).push(l.params[0]);
  assert.equal(Object.keys(byClient).length, 4); for (const v of Object.values(byClient)) assert.equal(v.length, 1); assert.equal(pool.open, 0);
});
test('PG12. exec() skips schema statements, refuses anything else; start-up refuses a database with missing tables', async () => {
  const pool = fakePool({ tables: ['config'] }); const d = await openPostgres({ pool, requireTables: ['config'] });
  d.exec('CREATE TABLE IF NOT EXISTS t (a INTEGER);\nCREATE INDEX IF NOT EXISTS i ON t(a);\nCREATE TRIGGER IF NOT EXISTS g BEFORE UPDATE ON t BEGIN SELECT RAISE(ABORT,\'x\'); END;');
  assert.throws(() => d.exec('DELETE FROM ledger'), /only accepts schema statements/); assert.throws(() => d.exec('UPDATE t SET a=1'), /only accepts schema statements/);
  assert.ok(isDdl('PRAGMA foreign_keys=ON') && !isDdl('DROP DATABASE x') && !isDdl('DELETE FROM t'));
  await assert.rejects(() => openPostgres({ pool: fakePool({ tables: ['config'] }), requireTables: ['config', 'ledger', 'payments'] }), /missing 2 table\(s\) \(ledger, payments\)/);
  assert.equal(d.dialect, 'postgres'); assert.equal(d.db.dialect, 'postgres');
});
test('PG13. database configuration fails closed: production needs DATABASE_URL with TLS; passwords never appear in messages', () => {
  assert.deepEqual(resolveDatabase({}), { kind: 'sqlite', path: './givana.db' });
  assert.deepEqual(resolveDatabase({ GIVANA_DB: '/data/g.db' }), { kind: 'sqlite', path: '/data/g.db' });
  assert.throws(() => resolveDatabase({ GIVANA_ENV: 'production', GIVANA_DB: './givana.db' }), /Refusing to start on SQLite in production/);
  assert.throws(() => resolveDatabase({ DATABASE_URL: 'mysql://u:p@h/db' }), /must start with postgresql/);
  assert.throws(() => resolveDatabase({ DATABASE_URL: 'not a url' }), /not a valid URL/);
  assert.throws(() => resolveDatabase({ DATABASE_URL: 'postgresql://u:p@host' }), /host and a database name/);
  assert.throws(() => resolveDatabase({ GIVANA_ENV: 'production', DATABASE_URL: 'postgresql://u:p@h:5432/db' }), /sslmode=require/);
  assert.equal(resolveDatabase({ GIVANA_ENV: 'production', DATABASE_URL: 'postgresql://u:p@h:5432/db?sslmode=require' }).kind, 'postgres');
  assert.equal(resolveDatabase({ GIVANA_ENV: 'production', DATABASE_URL: 'postgresql://u:p@h:5432/db', GIVANA_PG_ALLOW_NO_TLS: '1' }).kind, 'postgres');
  const c = resolveDatabase({ DATABASE_URL: 'postgresql://admin:S3cretPass@db.internal:5432/givana' }); assert.ok(!c.masked.includes('S3cretPass')); assert.ok(!maskUrl('postgresql://admin:S3cretPass@h/db').includes('S3cretPass'));
  for (const bad of ['mysql://u:S3cretPass@h/db', 'postgresql://u:S3cretPass@host']) { try { resolveDatabase({ DATABASE_URL: bad }); } catch (e) { assert.ok(!e.message.includes('S3cretPass')); } }
  assert.equal(maskUrl('garbage S3cretPass'), '(unparseable connection string)');
});

test('PG14. a database connection failure at start-up is reported clearly and the server does not start (fail closed)', async () => {
  const pool = fakePool({ handler: t => (/information_schema/.test(t) ? Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' }) : undefined) });
  await assert.rejects(() => openPostgres({ pool, requireTables: ['config'] }), /ECONNREFUSED/);
  const { assemble } = require('../src/assemble');
  await assert.rejects(() => assemble({ env: 'sandbox', secret: 's', dbHandle: undefined, databaseUrl: 'postgresql://u:p@127.0.0.1:1/none?connect_timeout=1' }), /pg|ECONN|connect|password|not installed/i);
});
test('PG15. /ready answers 200 when the database answers and 503 (with no detail) when it does not; /health never touches the database', async () => {
  const { assemble } = require('../src/assemble'); const a = await assemble({ env: 'sandbox', secret: 's', scryptN: 1024 }); await new Promise(r => a.server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + a.server.address().port;
  try {
    assert.equal((await fetch(base + '/ready')).status, 200); const orig = a.engine.get; a.engine.get = async () => { throw new Error('password authentication failed for user "givana"'); };
    const r = await fetch(base + '/ready'); const t = await r.text(); assert.equal(r.status, 503); assert.ok(!/password|givana|authentication/i.test(t)); assert.equal((await fetch(base + '/health')).status, 200); a.engine.get = orig;
  } finally { a.server.close(); }
});
test('PG16. the static PostgreSQL scan finds no construct that can never work on PostgreSQL (tools/pg-readiness.js)', () => {
  const r = require('node:child_process').spawnSync(process.execPath, [require('node:path').join(__dirname, '..', 'tools', 'pg-readiness.js')], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('PG-mfa. start-up checks the tables of EVERY migration file, so an unapplied 002_mfa.sql stops the server at start instead of breaking sign-in later', async () => {
  const fs = require('node:fs'), path = require('node:path'), all = ['config', 'users', 'sessions', 'user_mfa'];   // fakePool answers "has table" only for the names given
  await assert.rejects(() => openPostgres({ pool: fakePool({ tables: ['config', 'users', 'sessions'] }) }), /user_mfa|missing \d+ table/);
  const ok = await openPostgres({ pool: fakePool({ tables: [...fs.readdirSync(path.join(__dirname, '..', 'db', 'postgres')).filter(f => /\.sql$/.test(f)).flatMap(f => [...fs.readFileSync(path.join(__dirname, '..', 'db', 'postgres', f), 'utf8').matchAll(/^CREATE TABLE (\w+)/gm)].map(m => m[1]))] }) });
  assert.ok(ok.tableCount >= 81); assert.ok(all.length);
});

test('a full database (53300) is retried, then given up; other errors are not retried', async () => {
  const { whenSlotFree } = require('../src/db-postgres');
  const busy = () => Object.assign(new Error('remaining connection slots are reserved'), { code: '53300' });
  let n = 0;
  assert.equal(await whenSlotFree(async () => { if (++n < 3) throw busy(); return 'ok'; }, [1, 1, 1]), 'ok'); assert.equal(n, 3);
  n = 0; await assert.rejects(whenSlotFree(async () => { n++; throw busy(); }, [1, 1]), { code: '53300' }); assert.equal(n, 3);
  n = 0; await assert.rejects(whenSlotFree(async () => { n++; throw Object.assign(new Error('x'), { code: '23514' }); }, [1]), { code: '23514' }); assert.equal(n, 1);
});
