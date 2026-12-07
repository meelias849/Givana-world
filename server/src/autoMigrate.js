'use strict';
// Opt-in: applies PostgreSQL migrations at startup only when GIVANA_AUTO_MIGRATE=1.
// Intended for an EMPTY staging database. Remove the variable after the first successful run.
const { applyMigrations } = require('./pgmigrate');
const { resolveDatabase } = require('./dbconfig');

module.exports = async function autoMigrate() {
  if (process.env.GIVANA_AUTO_MIGRATE !== '1') return;
  const c = resolveDatabase({ ...process.env, GIVANA_ENV: process.env.GIVANA_ENV || 'sandbox' });
  if (c.kind !== 'postgres') return;
  const pg = require('pg');
  const pool = new pg.Pool({ connectionString: c.url, max: 2 });
  try {
    console.log('auto-migrate target:', c.masked);
    const r = await applyMigrations({ pool, log: console.log });
    console.log('auto-migrate done. applied:', r.applied.join(', ') || 'nothing new',
      '| already applied:', r.skipped.join(', ') || 'none');
  } finally {
    await pool.end();
  }
};
