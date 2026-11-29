'use strict';
// Applies db/postgres/*.sql to a PostgreSQL database. Safe to repeat: every file is recorded in schema_migrations with its SHA-256 and applied once, inside ONE
// transaction together with its record, while holding an advisory lock (two deployers cannot race). Never drops or alters anything that exists:
// a file that was already applied but has changed is refused, and a database that has tables but no migration record is refused.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const DIR = path.join(__dirname, '..', 'db', 'postgres');
const LOCK = 7430022;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function files(dir = DIR) { return fs.readdirSync(dir).filter(f => /^\d{3}_.+\.sql$/.test(f)).sort().map(f => { const sql = fs.readFileSync(path.join(dir, f), 'utf8'); return { version: f, sql, checksum: sha(sql) }; }); }
const body = sql => sql.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');   // the file's own BEGIN/COMMIT are replaced by this tool's transaction
// pool: node-postgres Pool. schema: optional schema name to work in (tests use one schema per test database).
async function applyMigrations({ pool, schema, dir, log = () => {} }) {
  if (schema && !/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('invalid schema name');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
    if (schema) { await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`); await client.query(`SET LOCAL search_path TO ${schema}`); }
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_ms BIGINT NOT NULL)');
    const done = new Map((await client.query('SELECT version, checksum FROM schema_migrations')).rows.map(r => [r.version, r.checksum]));
    const existing = (await client.query("SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name <> 'schema_migrations'")).rows[0].n;
    if (done.size === 0 && existing > 0) throw new Error(`The database already has ${existing} table(s) but no migration record. Refusing to touch it: use an empty database or schema.`);
    const present = files(dir), have = new Set(present.map(f => f.version)), missing = [...done.keys()].filter(v => !have.has(v)).sort();
    if (missing.length) throw new Error(`Applied migration(s) ${missing.join(', ')} are recorded in the database but their file(s) are missing from db/postgres/. Never delete or rename an applied migration: restore the file (this runner refuses to continue so that the schema history stays complete).`);
    const applied = [], skipped = [];
    for (const f of present) {
      if (done.has(f.version)) { if (done.get(f.version) !== f.checksum) throw new Error(`Migration ${f.version} was already applied but its file has changed. Never edit an applied migration: add a new numbered file.`); skipped.push(f.version); continue; }
      await client.query(body(f.sql));
      await client.query('INSERT INTO schema_migrations(version, checksum, applied_ms) VALUES ($1,$2,$3)', [f.version, f.checksum, Date.now()]);
      applied.push(f.version); log('applied ' + f.version);
    }
    await client.query('COMMIT');
    return { applied, skipped };
  } catch (e) { try { await client.query('ROLLBACK'); } catch (_) {} throw e; }
  finally { client.release(); }
}
module.exports = { applyMigrations, files, sha, body };
