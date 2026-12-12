'use strict';
// SQLite -> PostgreSQL data export. Read-only on the source. Produces, in outDir:
//   data.sql       portable INSERTs, tables in creation order. The schema now has foreign keys (50), so the load order matters: referenced tables come first because that is the order they were created; PostgreSQL validates every key while loading, so a wrong order fails loudly rather than silently
//   post-load.sql  PostgreSQL-only: resets identity sequences after the explicit-id load
//   manifest.json  row counts, per-account ledger sums, point sums, max ids (what verify.sql must reproduce)
//   verify.sql     the same figures computed in PostgreSQL, for a side-by-side comparison
// Nothing is deleted or altered in the source database. History is copied, never rewritten.
const fs = require('node:fs'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const lit = v => v === null || v === undefined ? 'NULL' : typeof v === 'number' || typeof v === 'bigint' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
function exportDb(srcPath, outDir) {
  const db = new DatabaseSync(srcPath, { readOnly: true });
  const tables = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all();
  fs.mkdirSync(outDir, { recursive: true });
  const data = ['BEGIN;'], post = [], manifest = { generatedFrom: path.basename(srcPath), tables: {}, ledgerByAccount: {}, pointsBySource: {}, maxIds: {} };
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info(${t.name})`).all().map(c => c.name);
    const rows = db.prepare(`SELECT * FROM ${t.name} ORDER BY rowid`).all();
    manifest.tables[t.name] = rows.length;
    for (const r of rows) data.push(`INSERT INTO ${t.name} (${cols.join(',')}) VALUES (${cols.map(c => lit(r[c])).join(',')});`);
    if (/INTEGER PRIMARY KEY AUTOINCREMENT/i.test(t.sql)) {
      const mx = db.prepare(`SELECT COALESCE(MAX(id),0) m FROM ${t.name}`).get().m; manifest.maxIds[t.name] = mx;
      post.push(`SELECT setval(pg_get_serial_sequence('${t.name}','id'), ${Math.max(mx, 1)}, ${mx > 0 ? 'true' : 'false'});`);
    }
  }
  data.push('COMMIT;');
  for (const r of db.prepare('SELECT account, SUM(amount_minor) s FROM ledger GROUP BY account ORDER BY account').all()) manifest.ledgerByAccount[r.account] = Number(r.s);
  manifest.ledgerTotal = Number(db.prepare('SELECT COALESCE(SUM(amount_minor),0) s FROM ledger').get().s);   // must be 0 (double entry)
  for (const r of db.prepare('SELECT source, SUM(amount) s FROM points GROUP BY source ORDER BY source').all()) manifest.pointsBySource[r.source] = Number(r.s);
  const verify = ['-- Run in PostgreSQL after loading; every figure must equal manifest.json exactly.',
    ...Object.keys(manifest.tables).map(n => `SELECT '${n}' AS item, COUNT(*) AS value FROM ${n}`).join('\nUNION ALL\n').split('\n').concat([';']),
    "SELECT 'ledger:' || account AS item, SUM(amount_minor) AS value FROM ledger GROUP BY account ORDER BY 1;",
    "SELECT 'ledger:TOTAL' AS item, COALESCE(SUM(amount_minor),0) AS value FROM ledger;",
    "SELECT 'points:' || source AS item, SUM(amount) AS value FROM points GROUP BY source ORDER BY 1;"].join('\n');
  fs.writeFileSync(path.join(outDir, 'data.sql'), data.join('\n') + '\n');
  fs.writeFileSync(path.join(outDir, 'post-load.sql'), post.join('\n') + '\n');
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'verify.sql'), verify + '\n');
  db.close(); return manifest;
}
if (require.main === module) {
  const [src, out] = process.argv.slice(2); if (!src || !out) { console.error('usage: node tools/export-sqlite.js <source.db> <outDir>'); process.exit(2); }
  const m = exportDb(src, out); console.log('exported', Object.values(m.tables).reduce((a, b) => a + b, 0), 'rows from', Object.keys(m.tables).length, 'tables; ledger total', m.ledgerTotal);
}
module.exports = { exportDb };
