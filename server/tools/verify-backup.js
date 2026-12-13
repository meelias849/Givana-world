#!/usr/bin/env node
'use strict';
// Opens a Givana backup file WITHOUT any database and proves three things: the passphrase is right, the file has not been changed or damaged,
// and every table matches its manifest (row counts and digests; the money ledger adds up). Nothing is written anywhere.
//   GIVANA_BACKUP_PASSPHRASE='...' node tools/verify-backup.js givana-backup-20261212-0930.gvb
// (without the variable the passphrase is asked for on the keyboard and is not shown)
const fs = require('node:fs'), { readBackup } = require('../src/backup');
function ask(q) {
  return new Promise(res => { process.stdout.write(q); const i = process.stdin; let s = ''; if (i.isTTY) i.setRawMode(true); i.resume(); i.setEncoding('utf8');
    const on = c => { for (const ch of c) { if (ch === '\r' || ch === '\n' || ch === '\u0004') { i.removeListener('data', on); if (i.isTTY) i.setRawMode(false); i.pause(); process.stdout.write('\n'); return res(s); } if (ch === '\u0003') process.exit(130); if (ch === '\u007f') s = s.slice(0, -1); else s += ch; } }; i.on('data', on); });
}
(async () => {
  const file = process.argv[2]; if (!file) { console.error('usage: node tools/verify-backup.js <backup file>'); process.exit(1); }
  const pass = process.env.GIVANA_BACKUP_PASSPHRASE || await ask('Backup passphrase: ');
  const b = await readBackup(fs.readFileSync(file), pass), m = b.manifest;
  console.log('OK: the passphrase is right and the file is intact.');
  console.log('Created:', new Date(m.createdMs).toISOString(), '| database type:', m.dialect, '| tables:', Object.keys(m.tables).length, '| rows:', Object.values(m.tables).reduce((a, t) => a + t.rows, 0));
  console.log('Money ledger sum (must be 0):', m.checks.ledgerSumMinor, '| ledger lines:', m.checks.ledgerLines);
  for (const w of b.warnings) console.log('WARNING:', w);
  for (const [t, v] of Object.entries(m.tables)) if (v.rows) console.log('  ' + t.padEnd(32), v.rows);
})().catch(e => { console.error('FAILED:', e.code || '', e.message); process.exit(1); });
