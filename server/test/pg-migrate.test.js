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
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drift-')), 'drift.db');   // a file path keeps this test on SQLite even in PostgreSQL mode: it reads SQLite's own catalogue (sqlite_master)
  const a = await assemble({ env: 'sandbox', secret: 's', scryptN: 1024, dbPath: tmp }); assert.equal(a.engine.db.dialect, undefined, 'the drift guard must run on SQLite'); const rows = await a.engine.all("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','index','trigger')");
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

test('PM9. an applied migration whose file has been removed or renamed is detected and reported; nothing is applied', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-')); fs.writeFileSync(path.join(dir, '001_a.sql'), 'CREATE TABLE a (x BIGINT);');
  const { pool } = migPool({ recorded: { '001_a.sql': sha('CREATE TABLE a (x BIGINT);'), '002_gone.sql': 'abc' } });
  await assert.rejects(() => applyMigrations({ pool, dir }), /002_gone\.sql are recorded in the database but their file\(s\) are missing/); assert.ok(pool.log.some(l => l.text === 'ROLLBACK')); assert.ok(!pool.log.some(l => l.text === 'COMMIT')); assert.equal(pool.open, 0);
  fs.renameSync(path.join(dir, '001_a.sql'), path.join(dir, '001_renamed.sql'));   // a renamed file is a different version: the old record is "missing"
  await assert.rejects(() => applyMigrations({ pool: migPool({ recorded: { '001_a.sql': sha('CREATE TABLE a (x BIGINT);') } }).pool, dir }), /001_a\.sql are recorded/);
});
test('PM10. the migration file never removes tables or business data: its only DROP statements are DROP TRIGGER IF EXISTS (trigger re-creation); no DELETE, TRUNCATE statements, DROP TABLE, DROP SCHEMA, ALTER ... DROP', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'postgres', '001_schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  const drops = [...sql.matchAll(/\bDROP\s+\w+(?:\s+IF\s+EXISTS)?/gi)].map(m => m[0].replace(/\s+/g, ' ').toUpperCase()); assert.ok(drops.length > 50);
  assert.deepEqual([...new Set(drops)], ['DROP TRIGGER IF EXISTS']);
  for (const bad of [/\bDELETE\s+FROM\b/i, /^\s*TRUNCATE\b/im, /\bDROP\s+(TABLE|SCHEMA|DATABASE|COLUMN|INDEX|FUNCTION)\b/i, /\bALTER\s+TABLE\b[^;]*\bDROP\b/i, /\bUPDATE\s+\w+\s+SET\b/i]) assert.ok(!bad.test(sql), 'destructive statement: ' + bad);
  // the DROP TRIGGER IF EXISTS statements are no-ops on the empty database the runner insists on (PM4); the runner and CLI themselves contain no data-removing SQL
  for (const f of ['../src/pgmigrate.js', '../tools/pg-apply-schema.js']) { const code = fs.readFileSync(path.join(__dirname, f), 'utf8'); assert.ok(!/DROP\s+TABLE|DELETE\s+FROM|TRUNCATE\s|DROP\s+SCHEMA|DROP\s+DATABASE/i.test(code), f); }
  for (const f of ['../src/pgmigrate.js', '../tools/pg-apply-schema.js', '../src/pgroles.js']) assert.ok(!/givana\.db|openSqlite|node:sqlite|DatabaseSync/.test(fs.readFileSync(path.join(__dirname, f), 'utf8')), 'must never open a SQLite database: ' + f);
});
test('PM11. ORDER BY GUARD: the sort keys that are nullable columns somewhere are exactly the reviewed set (NULLs sort first on SQLite, last on PostgreSQL); a new nullable sort key fails this test until reviewed', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'postgres', '001_schema.sql'), 'utf8'), nullable = new Set();
  for (const m of sql.matchAll(/CREATE TABLE (\w+) \(([\s\S]*?)\n\);/g)) { let depth = 0, cur = ''; const parts = []; for (const ch of m[2]) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch; } parts.push(cur);
    for (const p of parts) { const c = /^\s*(\w+)\s+(BIGINT|TEXT|NUMERIC|BYTEA|BOOLEAN)\b([\s\S]*)/.exec(p); if (c && !/^(PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)$/i.test(c[1]) && !/NOT NULL|PRIMARY KEY/.test(c[3])) nullable.add(c[1]); } }
  const used = new Set(); for (const f of fs.readdirSync(path.join(__dirname, '..', 'src')).filter(f => f.endsWith('.js') && !/^(schema|db|db-postgres|pgmigrate|pgroles|dbconfig)\.js$/.test(f))) {
    for (const m of fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8').matchAll(/ORDER BY ([^`"'\n)]*)/g)) for (const k of m[1].split(',')) { const n = k.trim().replace(/\s+(ASC|DESC)\b.*$/i, '').split('.').pop(); if (/^[a-z_]+$/.test(n)) used.add(n); } }
  const risky = [...used].filter(k => nullable.has(k)).sort();
  // Reviewed 28 Nov: bank_code (bank_recon_lines: always set by bank reconciliation), member (members: primary key), period (periods / giving_allocations: always set), status (referrals: NOT NULL),
  // verified_ms (payments: NOT NULL; the nullable ones are other tables). No sort over real data has NULL keys, so NULL placement cannot change any result.
  assert.deepEqual(risky, ['bank_code', 'member', 'period', 'status', 'verified_ms']);
});
