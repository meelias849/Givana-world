#!/usr/bin/env node
'use strict';
// Restores a Givana backup into a NEW, EMPTY database and then reads it back to prove it matches (row counts, per-table digests, money ledger).
// It refuses a database that already holds any data, and a backup made on a different database type.
//   SQLite (a new file):       GIVANA_BACKUP_FILE=x.gvb GIVANA_BACKUP_PASSPHRASE=... GIVANA_DB=./restored.db node tools/restore-backup.js
//   PostgreSQL (a new, empty database that has had  node tools/pg-apply-schema.js  run on it):
//                              GIVANA_BACKUP_FILE=x.gvb GIVANA_BACKUP_PASSPHRASE=... DATABASE_URL=postgres://... node tools/restore-backup.js
// Never point DATABASE_URL at the live database: the safety check would refuse, but do not rely on it.
const fs = require('node:fs'), { readBackup, restoreBackup, prepareSqliteTarget } = require('../src/backup');
(async () => {
  const file = process.env.GIVANA_BACKUP_FILE || process.argv[2], pass = process.env.GIVANA_BACKUP_PASSPHRASE;
  if (!file || !pass) { console.error('GIVANA_BACKUP_FILE (or the file as argument) and GIVANA_BACKUP_PASSPHRASE are required'); process.exit(1); }
  const backup = await readBackup(fs.readFileSync(file), pass), m = backup.manifest;
  for (const w of backup.warnings) console.log('WARNING:', w);
  console.log('Backup from', new Date(m.createdMs).toISOString(), '(' + m.dialect + '),', Object.values(m.tables).reduce((a, t) => a + t.rows, 0), 'rows in', Object.keys(m.tables).length, 'tables');
  let h, close = async () => {};
  if (m.dialect === 'postgres') {
    if (!process.env.DATABASE_URL) { console.error('DATABASE_URL (a NEW, empty PostgreSQL database with the schema applied) is required'); process.exit(1); }
    const { openPostgres } = require('../src/db-postgres'); h = await openPostgres({ connectionString: process.env.DATABASE_URL, serialize: false, requireTables: [] }); close = () => h.close();
  } else {
    const path = process.env.GIVANA_DB; if (!path) { console.error('GIVANA_DB (the path of a NEW sqlite file) is required'); process.exit(1); }
    if (fs.existsSync(path) && fs.statSync(path).size > 0) { console.error('REFUSED: ' + path + ' already exists; restore into a new file'); process.exit(1); }
    const { openSqlite } = require('../src/db'), { liveSchema } = require('./lib-schema'); h = openSqlite(path); h.dialect = 'sqlite';
    await prepareSqliteTarget(h, (await liveSchema()).rows);
  }
  const r = await restoreBackup(h, backup); await close();
  console.log(r.ok ? `RESTORED AND VERIFIED: ${r.rows} rows in ${r.tables} tables; every table matches the backup. Ledger sum: ${r.checks.ledgerSumMinor}.` : 'RESTORED BUT DOES NOT MATCH:\n  ' + r.problems.join('\n  '));
  process.exit(r.ok ? 0 : 2);
})().catch(e => { console.error('FAILED:', e.code || '', e.message); process.exit(1); });
