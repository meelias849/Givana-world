#!/usr/bin/env node
'use strict';
// Run with the MIGRATION role after migrating (and after every later migration):
//   DATABASE_URL=postgresql://MIGRATION_ROLE:...@host/givana?sslmode=require node tools/pg-grant-app-role.js --yes --role givana_app [--schema public]
// The application role must already exist (created by the DBA with LOGIN and a password set outside this repository).
const { grantApplicationRole } = require('../src/pgroles'), { resolveDatabase } = require('../src/dbconfig');
(async () => {
  const a = process.argv.slice(2), arg = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const c = resolveDatabase({ ...process.env, GIVANA_ENV: process.env.GIVANA_ENV || 'sandbox' });
  if (c.kind !== 'postgres') { console.error('Set DATABASE_URL to a PostgreSQL connection string (migration role).'); process.exit(2); }
  const role = arg('--role'), schema = arg('--schema') || 'public'; console.log('target:', c.masked, '| schema', schema, '| application role', role);
  if (!role || !a.includes('--yes')) { console.error('Dry run. Add --role NAME --yes to apply the grants.'); process.exit(3); }
  let pg; try { pg = require('pg'); } catch { console.error("The 'pg' package is not installed. Run: npm install"); process.exit(2); }
  const pool = new pg.Pool({ connectionString: c.url, max: 1 });
  try { console.log(await grantApplicationRole({ pool, schema, role })); } catch (e) { console.error('FAILED:', e.message); process.exitCode = 1; } finally { await pool.end(); }
})();
