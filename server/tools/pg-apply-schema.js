#!/usr/bin/env node
'use strict';
// Applies the PostgreSQL migrations to an EMPTY development or staging database. Never run against production data without the written cut-over approval (docs/POSTGRES_CUTOVER_RUNBOOK.md).
//   DATABASE_URL=postgresql://... node tools/pg-apply-schema.js --yes [--schema name]
const { applyMigrations } = require('../src/pgmigrate'), { resolveDatabase } = require('../src/dbconfig');
(async () => {
  const args = process.argv.slice(2), yes = args.includes('--yes'), si = args.indexOf('--schema'), schema = si >= 0 ? args[si + 1] : undefined;
  const c = resolveDatabase({ ...process.env, GIVANA_ENV: process.env.GIVANA_ENV || 'sandbox' });
  if (c.kind !== 'postgres') { console.error('Set DATABASE_URL to a PostgreSQL connection string.'); process.exit(2); }
  console.log('target:', c.masked, schema ? '(schema ' + schema + ')' : '');
  if (!yes) { console.error('Dry run only. Add --yes to apply the migrations to the database shown above (it must be an empty dev or staging database).'); process.exit(3); }
  let pg; try { pg = require('pg'); } catch { console.error("The 'pg' package is not installed. Run: npm install"); process.exit(2); }
  const pool = new pg.Pool({ connectionString: c.url, max: 2 });
  try { const r = await applyMigrations({ pool, schema, log: console.log }); console.log('done. applied:', r.applied.join(', ') || 'nothing new', '| already applied:', r.skipped.join(', ') || 'none'); }
  catch (e) { console.error('FAILED:', e.message); process.exitCode = 1; }
  finally { await pool.end(); }
})();
