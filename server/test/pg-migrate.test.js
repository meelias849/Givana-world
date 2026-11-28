'use strict';
// Migration runner logic (fake pool) and a drift guard: the PostgreSQL schema file must describe exactly the tables, indexes and triggers the application creates on SQLite.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { applyMigrations, files, body, sha } = require('../src/pgmigrate');
const { assemble } = require('../src/assemble');
const { fakePool } = require('../testlib/fakepg');

function migPool({ existingTables = 0, recorded = {} } = {}) {
  const rec = { ...recorded }, statements = [];
  const pool = fakePool({ handler: (text, params) => {
    statements.push(text.length > 80 ? text.slice(0, 40) + '…' : text);
    if (/SELECT version, checksum FROM schema_migrations/.test(text)) return { rows: Object.entries(rec).map(([version, checksum]) => ({ version, checksum })) };
    if (/COUNT\(\*\)::int AS n FROM information_schema\.tables/.test(text)) return { rows: [{ n: existingTables }] };
    if (/^INSERT INTO schema_migrations/.test(text)) { rec[params[0]] = params[1]; return { rows: [], rowCount: 1 }; }
    return undefined;
  } });
  return { pool, rec, statements };
}
test('PM1. migrations apply once inside ONE transaction with the lock, are recorded with their checksum, and the file\'s own BEGIN/COMMIT are not sent', async () => {
  const { pool, rec } = migPool(); const r = await applyMigrations({ pool, schema: 'givana_x' });
  assert.deepEqual(r.applied, ['001_schema.sql']); assert.equal(rec['001_schema.sql'], files()[0].checksum);
  const texts = pool.log.filter(l => l.text).map(l => l.text);
  assert.equal(texts[0], 'BEGIN'); assert.match(texts[1], /pg_advisory_xact_lock/); assert.ok(texts.includes('CREATE SCHEMA IF NOT EXISTS givana_x')); assert.equal(texts[texts.length - 1], 'COMMIT');
  assert.equal(texts.filter(t => t === 'BEGIN').length, 1); assert.equal(texts.filter(t => t === 'COMMIT').length, 1);
  const sent = texts.find(t => /CREATE TABLE config/.test(t)); assert.ok(sent && !/^\s*BEGIN;/m.test(sent) && !/^\s*COMMIT;/m.test(sent)); assert.equal(pool.open, 0);
});
test('PM2. a second run changes nothing (repeat safety)', async () => {
  const { pool, rec } = migPool({ recorded: { '001_schema.sql': files()[0].checksum } }); const r = await applyMigrations({ pool });
  assert.deepEqual(r, { applied: [], skipped: ['001_schema.sql'] }); assert.ok(!pool.log.some(l => /CREATE TABLE config/.test(l.text || ''))); assert.equal(Object.keys(rec).length, 1);
});
test('PM3. an already-applied migration whose file changed is refused, and the transaction is rolled back', async () => {
  const { pool } = migPool({ recorded: { '001_schema.sql': 'f'.repeat(64) } });
  await assert.rejects(() => applyMigrations({ pool }), /already applied but its file has changed/); assert.ok(pool.log.some(l => l.text === 'ROLLBACK')); assert.ok(!pool.log.some(l => l.text === 'COMMIT')); assert.equal(pool.open, 0);
});
test('PM4. a database that has tables but no migration record is never touched', async () => {
  const { pool } = migPool({ existingTables: 12 }); await assert.rejects(() => applyMigrations({ pool }), /already has 12 table\(s\) but no migration record/);
  assert.ok(!pool.log.some(l => /CREATE TABLE config/.test(l.text || '')));
});
test('PM5. schema names are validated; a failure mid-migration rolls back and releases the client', async () => {
  await assert.rejects(() => applyMigrations({ pool: fakePool(), schema: 'x; DROP SCHEMA public' }), /invalid schema name/);
  const pool = fakePool({ handler: (t) => (/CREATE TABLE config/.test(t) ? new Error('syntax error at or near "x"') : /information_schema\.tables/.test(t) ? { rows: [{ n: 0 }] } : undefined) });
  await assert.rejects(() => applyMigrations({ pool }), /syntax error/); assert.ok(pool.log.some(l => l.text === 'ROLLBACK')); assert.equal(pool.open, 0);
});
test('PM6. a new numbered migration file is picked up after the applied ones, in order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-')); fs.writeFileSync(path.join(dir, '001_a.sql'), 'CREATE TABLE a (x BIGINT);'); fs.writeFileSync(path.join(dir, '002_b.sql'), 'CREATE TABLE b (y BIGINT);'); fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
  const { pool, rec } = migPool({ recorded: { '001_a.sql': sha('CREATE TABLE a (x BIGINT);') } }); const r = await applyMigrations({ pool, dir });
  assert.deepEqual(r, { applied: ['002_b.sql'], skipped: ['001_a.sql'] }); assert.ok(rec['002_b.sql']); assert.equal(body('BEGIN;\nX;\nCOMMIT;\n').trim(), 'X;');
});
test('PM7. DRIFT GUARD: db/postgres/001_schema.sql contains exactly the tables, indexes and triggers the application creates (regenerate with tools/gen-postgres-schema.js)', async () => {
  const a = await assemble({ env: 'sandbox', secret: 's', scryptN: 1024 }); const rows = await a.engine.all("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','index','trigger')");
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'postgres', '001_schema.sql'), 'utf8');
  const inFile = (re) => new Set([...sql.matchAll(re)].map(m => m[1].toLowerCase()));
  const tables = inFile(/^CREATE TABLE (?:IF NOT EXISTS )?([A-Za-z_][A-Za-z0-9_]*)/gm), idx = inFile(/^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?([A-Za-z_][A-Za-z0-9_]*)/gm), trg = inFile(/^CREATE TRIGGER ([A-Za-z_][A-Za-z0-9_]*)/gm);
  const want = t => new Set(rows.filter(r => r.type === t).map(r => r.name.toLowerCase())), diff = (x, y) => [...x].filter(v => !y.has(v));
  for (const [kind, w, h] of [['table', want('table'), tables], ['index', want('index'), idx], ['trigger', want('trigger'), trg]]) { assert.deepEqual(diff(w, h), [], `${kind}s missing from 001_schema.sql`); assert.deepEqual(diff(h, w).filter(n => !/_no_truncate$/.test(n)), [], `${kind}s in 001_schema.sql that the application does not create`); }
  assert.ok(tables.size >= 80);
});
test('PM8. the PostgreSQL schema has no SQLite-only syntax and keeps minor units as BIGINT', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'postgres', '001_schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  for (const bad of [/AUTOINCREMENT/i, /WITHOUT ROWID/i, /\bstrftime\b/i, /\bdatetime\(/i, /\bINTEGER\b/, /\bREAL\b/, /\bBLOB\b/i, /\bIFNULL\b/i, /\btypeof\(/i, /PRAGMA/i]) assert.ok(!bad.test(sql), 'SQLite-only syntax: ' + bad);
  assert.ok(/amount_minor BIGINT/.test(sql) && /ts_ms BIGINT/.test(sql)); assert.ok(/CREATE TRIGGER ledger_no_truncate/.test(sql) || /ledger_no_truncate/.test(sql));
});
