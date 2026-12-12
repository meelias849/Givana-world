'use strict';
// PostgreSQL test mode. Run the WHOLE existing suite against a real PostgreSQL test database:
//   TEST_DATABASE_URL=postgresql://user:pass@host:5432/givana_test node --no-warnings --require ./testlib/pgmode.js --test test/*.test.js
// Every createEngine() call in the tests gets its own empty schema (migrations applied from db/postgres/*.sql), so tests stay isolated, and all schemas are dropped at exit.
// Tests that open a SQLite FILE (migration and export tests) keep using SQLite: they test SQLite itself. Never point this at a database that holds real data: it creates and drops schemas named givana_t_*.
const url = process.env.TEST_DATABASE_URL;
if (url) {
  const engineMod = require('../src/engine'), { openPostgres } = require('../src/db-postgres'), { applyMigrations } = require('../src/pgmigrate'), { resolveDatabase } = require('../src/dbconfig');
  const c = resolveDatabase({ DATABASE_URL: url, GIVANA_ENV: 'sandbox' });
  if (c.kind !== 'postgres') throw new Error('TEST_DATABASE_URL must be a PostgreSQL URL');
  if (/prod/i.test(new URL(url).pathname + new URL(url).hostname)) throw new Error('Refusing to run tests against a database whose name or host contains "prod"');
  const pg = require('pg'), admin = new pg.Pool({ connectionString: url, max: 2 }), made = [], handles = [];
  const num = v => Number(v), types = { getTypeParser: (oid, f) => (oid === 20 || oid === 1700) ? num : pg.types.getTypeParser(oid, f) };
  const original = engineMod.createEngine; let seq = 0;
  engineMod.createEngine = async function createEngineOnPostgres(opts = {}) {
    if (opts.handle || (opts.path && opts.path !== ':memory:')) return original(opts);   // SQLite file tests
    const schema = `givana_t_${process.pid}_${Date.now().toString(36)}_${++seq}`; made.push(schema);
    await applyMigrations({ pool: admin, schema });
    const pool = new pg.Pool({ connectionString: url, max: 3, idleTimeoutMillis: 300, types });
    pool.on('error', () => {}); pool.on('connect', cl => cl.query(`SET search_path TO ${schema}`));
    const handle = await openPostgres({ pool, schema: undefined }); handles.push(handle);
    return original({ ...opts, handle });
  };
  process.on('beforeExit', async () => {   // runs once the tests have finished: drop every test schema
    const list = made.splice(0); if (!list.length) return;
    for (const h of handles.splice(0)) { try { await h.close(); } catch (_) {} }
    for (const s of list) { try { await admin.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`); } catch (_) {} }
    try { await admin.end(); } catch (_) {}
  });
}
