'use strict';
// Encrypted logical backup of the whole database, and the matching restore. Works through the same adapter contract the engine uses
// (get / all / run / tx), so it is the same code for SQLite and PostgreSQL.
//
// File layout (binary):  "GIVBAK1\n" | uint32 header length | header JSON | AES-256-GCM ciphertext | 16-byte tag
//   * header (plain, authenticated): format, version, kdf (scrypt + random salt), cipher, iv, createdMs, dialect.
//   * ciphertext = gzip( manifest line \n  one {"t": table, "r": row} line per row ) encrypted with a key derived from the passphrase.
//   * manifest: row count and an order-independent SHA-256 digest per table, plus money checks computed from the data itself
//     (the double-entry ledger must sum to 0). A restore re-reads the target and must reproduce every count, digest and check.
// The passphrase is never stored anywhere. Without it the file cannot be opened; with a wrong one nothing is revealed.
const crypto = require('node:crypto'), zlib = require('node:zlib'), { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const MAGIC = Buffer.from('GIVBAK1\n'), VERSION = 1, MAX_PLAIN_BYTES = 200 * 1024 * 1024, NAME = /^[a-z_][a-z0-9_]*$/;
const SKIP = new Set(['sqlite_sequence', 'schema_migrations']);      // schema bookkeeping belongs to the target, not to the data
const KDF = { N: 32768, r: 8, p: 1 };
const err = (code, message) => Object.assign(new Error(message || code), { code });
const dialectOf = h => (h && (h.dialect || (h.db && h.db.dialect))) || 'sqlite';

// ---- values: JSON cannot carry bytes, big integers, dates or nested objects, so they are tagged and restored exactly ----
function enc(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { $b: Buffer.from(v).toString('base64') };
  if (typeof v === 'bigint') return { $n: v.toString() };
  if (v instanceof Date) return { $d: v.toISOString() };
  if (typeof v === 'object') return { $j: v };
  return v;
}
function dec(v) {
  if (v && typeof v === 'object') { if ('$b' in v) return Buffer.from(v.$b, 'base64'); if ('$n' in v) return BigInt(v.$n); if ('$d' in v) return new Date(v.$d); if ('$j' in v) return v.$j; }
  return v;
}
const lineOf = (t, row) => { const r = {}; for (const k of Object.keys(row).sort()) r[k] = enc(row[k]); return JSON.stringify({ t, r }); };
const digestAdd = (acc, line) => (acc + BigInt('0x' + crypto.createHash('sha256').update(line).digest('hex'))) % (1n << 256n);   // order does not matter, so two databases with the same rows agree
const hex = n => n.toString(16).padStart(64, '0');
const big = v => { try { return BigInt(typeof v === 'bigint' ? v : String(v)); } catch { return 0n; } };

async function listTables(h) {
  const dialect = dialectOf(h); let rows;
  if (dialect === 'postgres') rows = await h.all("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1");
  else rows = await h.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");   // SQLite only (dialect check above)
  return rows.map(r => String(r.name)).filter(n => !SKIP.has(n)).map(n => { if (!NAME.test(n)) throw err('BAD_TABLE_NAME', 'unexpected table name ' + n.slice(0, 40)); return n; });
}
// Sums that a healthy Givana database must satisfy; they are computed from the rows themselves, so the same function checks a live database and a restored one.
async function liveChecks(h, tables) {
  const has = t => tables.includes(t), out = {};
  if (has('ledger')) { const r = await h.get('SELECT COALESCE(SUM(amount_minor),0) s, COUNT(*) c FROM ledger'); out.ledgerSumMinor = String(r.s); out.ledgerLines = Number(r.c); }
  if (has('points')) out.pointsTotal = String((await h.get('SELECT COALESCE(SUM(amount),0) s FROM points')).s);
  return out;
}

// ---- export ----
async function exportBackup(h, { passphrase, now = Date.now(), appVersion = 'givana', maxPlainBytes = MAX_PLAIN_BYTES } = {}) {
  checkPassphrase(passphrase);
  const dialect = dialectOf(h);
  const snap = fn => h.tx(fn);   // one transaction: SQLite has one connection, and the PostgreSQL adapter serialises every transaction with an advisory lock, so no write can interleave with the reads
  const { tables, lines, checks, migrations } = await snap(async () => {
    const names = await listTables(h), tables = {}, lines = []; let bytes = 0;
    for (const t of names) {
      const rows = await h.all(`SELECT * FROM ${t}`); let d = 0n;
      for (const row of rows) { const line = lineOf(t, row); bytes += line.length + 1; if (bytes > maxPlainBytes) throw err('BACKUP_TOO_LARGE', 'the database is too large for the built-in backup; use the database provider\'s own backup or pg_dump'); d = digestAdd(d, line); lines.push(line); }
      tables[t] = { rows: rows.length, sha256: hex(d) };
    }
    let migrations = null; try { migrations = (await h.all('SELECT version FROM schema_migrations ORDER BY version')).map(r => r.version); } catch { /* SQLite has none */ }
    return { tables, lines, checks: await liveChecks(h, names), migrations };
  });
  const manifest = { format: 'givana-backup', version: VERSION, createdMs: now, dialect, appVersion, schemaMigrations: migrations, tables, checks };
  const plain = zlib.gzipSync(Buffer.from([JSON.stringify(manifest), ...lines].join('\n'), 'utf8'));
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), key = await scrypt(String(passphrase), salt, 32, { ...KDF, maxmem: 256 * 1024 * 1024 });
  const header = Buffer.from(JSON.stringify({ format: 'givana-backup', v: VERSION, kdf: { name: 'scrypt', ...KDF, salt: salt.toString('base64') }, cipher: 'aes-256-gcm', iv: iv.toString('base64'), createdMs: now, dialect }), 'utf8');
  const len = Buffer.alloc(4); len.writeUInt32BE(header.length);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv); c.setAAD(Buffer.concat([MAGIC, len, header]));
  const body = Buffer.concat([c.update(plain), c.final()]);
  const file = Buffer.concat([MAGIC, len, header, body, c.getAuthTag()]);
  return { file, manifest, sha256: crypto.createHash('sha256').update(file).digest('hex'), rows: lines.length };
}

// ---- open + verify (no database needed): proves the passphrase, the file integrity and the internal consistency ----
async function readBackup(file, passphrase) {
  const buf = Buffer.from(file);
  if (buf.length < MAGIC.length + 4 + 16 || !buf.subarray(0, MAGIC.length).equals(MAGIC)) throw err('NOT_A_BACKUP', 'this is not a Givana backup file');
  const hl = buf.readUInt32BE(MAGIC.length), hStart = MAGIC.length + 4;
  if (hl > 4096 || hStart + hl + 16 > buf.length) throw err('NOT_A_BACKUP', 'the backup file is damaged');
  const headerBytes = buf.subarray(hStart, hStart + hl); let header; try { header = JSON.parse(headerBytes.toString('utf8')); } catch { throw err('NOT_A_BACKUP', 'the backup file is damaged'); }
  if (header.format !== 'givana-backup' || header.v !== VERSION || header.cipher !== 'aes-256-gcm' || !header.kdf || header.kdf.name !== 'scrypt') throw err('BACKUP_VERSION', 'this backup file is damaged or was made by an unsupported version');
  const { N, r, p } = header.kdf, pow2 = n => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
  if (!pow2(N) || N < 1 << 14 || N > 1 << 20 || !Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 4 || typeof header.kdf.salt !== 'string' || typeof header.iv !== 'string') throw err('NOT_A_BACKUP', 'the backup file is damaged');
  let key; try { key = await scrypt(String(passphrase || ''), Buffer.from(header.kdf.salt, 'base64'), 32, { N, r, p, maxmem: 512 * 1024 * 1024 }); } catch { throw err('NOT_A_BACKUP', 'the backup file is damaged'); }
  const tag = buf.subarray(buf.length - 16), body = buf.subarray(hStart + hl, buf.length - 16);
  let plain; try { const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64')); d.setAAD(buf.subarray(0, hStart + hl)); d.setAuthTag(tag); plain = Buffer.concat([d.update(body), d.final()]); }
  catch { throw err('BACKUP_PASSPHRASE_OR_DAMAGED', 'wrong passphrase, or the file was changed or damaged'); }
  const text = zlib.gunzipSync(plain, { maxOutputLength: MAX_PLAIN_BYTES + 4 * 1024 * 1024 }).toString('utf8'), all = text.split('\n'), manifest = JSON.parse(all[0]);
  const rows = {}, digests = {}, counts = {};
  for (const t of Object.keys(manifest.tables)) { rows[t] = []; digests[t] = 0n; counts[t] = 0; }
  for (let i = 1; i < all.length; i++) {
    const line = all[i]; if (!line) continue; const o = JSON.parse(line);
    if (!(o.t in manifest.tables)) throw err('BACKUP_INCONSISTENT', 'a row belongs to an unknown table');
    const r = {}; for (const k of Object.keys(o.r)) r[k] = dec(o.r[k]);
    rows[o.t].push(r); digests[o.t] = digestAdd(digests[o.t], line); counts[o.t]++;
  }
  for (const t of Object.keys(manifest.tables)) if (counts[t] !== manifest.tables[t].rows || hex(digests[t]) !== manifest.tables[t].sha256) throw err('BACKUP_INCONSISTENT', 'table ' + t + ' does not match its manifest');
  const warnings = [];
  if (manifest.checks && manifest.checks.ledgerSumMinor !== undefined) {
    const s = (rows.ledger || []).reduce((a, r) => a + big(r.amount_minor), 0n);
    if (String(s) !== manifest.checks.ledgerSumMinor) throw err('BACKUP_INCONSISTENT', 'the ledger total does not match the manifest');
    if (manifest.checks.ledgerSumMinor !== '0') warnings.push('the money ledger in this backup does not sum to zero (the database was already unbalanced when it was saved)');
  }
  return { manifest, rows, warnings };
}

// ---- restore into an EMPTY database that already has the schema (PostgreSQL: after the migrations; SQLite: see restoreSqliteFile) ----
async function foreignKeyParents(h, table) {
  if (dialectOf(h) === 'postgres') return (await h.all("SELECT DISTINCT cl.relname AS parent FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_class cl ON cl.oid = c.confrelid WHERE c.contype = 'f' AND t.relname = ? AND t.relnamespace = current_schema()::regnamespace", table)).map(r => r.parent);
  return (await h.all(`PRAGMA foreign_key_list(${table})`)).map(r => r.table);
}
async function restoreBackup(h, backup) {
  const { manifest, rows } = backup, dialect = dialectOf(h);
  if (manifest.dialect !== dialect) throw err('DIALECT_MISMATCH', `this backup was made on ${manifest.dialect} and cannot be restored into ${dialect}`);
  const have = await listTables(h);
  for (const t of Object.keys(manifest.tables)) if (!have.includes(t)) throw err('TARGET_SCHEMA_MISSING', 'the target database has no table ' + t + '; apply the schema (migrations) first');
  for (const t of have) if ((await h.get(`SELECT COUNT(*) c FROM ${t}`)).c > 0) throw err('TARGET_NOT_EMPTY', 'the target database already contains data (table ' + t + '); restore only into a new, empty database');
  // parents before children, so foreign keys hold at every insert
  const names = Object.keys(manifest.tables), parents = {}; for (const t of names) parents[t] = (await foreignKeyParents(h, t)).filter(p => p !== t && names.includes(p));
  const order = [], seen = new Set(), visit = (t, stack = []) => { if (seen.has(t)) return; seen.add(t); for (const p of parents[t]) if (!stack.includes(p)) visit(p, [...stack, t]); order.push(t); }; names.forEach(t => visit(t));
  await h.tx(async () => {
    if (dialect === 'sqlite') await h.run('PRAGMA defer_foreign_keys = ON');
    for (const t of order) {
      for (const row of rows[t]) {
        const cols = Object.keys(row); if (!cols.length) continue; cols.forEach(c => { if (!NAME.test(c)) throw err('BAD_COLUMN_NAME', 'unexpected column ' + c.slice(0, 40)); });
        await h.run(`INSERT INTO ${t}(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...cols.map(c => row[c]));
      }
    }
    if (dialect === 'postgres') for (const t of order) if (rows[t].length && 'id' in rows[t][0]) await h.run(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT COALESCE(MAX(id), 1) FROM ${t}))`).catch(() => {});   // identity sequences continue after the restored ids
  });
  return await verifyRestored(h, manifest);
}
// Reads the target again and must reproduce every count, every digest and the money checks of the manifest.
async function verifyRestored(h, manifest) {
  const problems = [], names = Object.keys(manifest.tables);
  for (const t of names) {
    const rows = await h.all(`SELECT * FROM ${t}`); let d = 0n; for (const r of rows) d = digestAdd(d, lineOf(t, r));
    if (rows.length !== manifest.tables[t].rows) problems.push(`${t}: ${rows.length} rows, expected ${manifest.tables[t].rows}`); else if (hex(d) !== manifest.tables[t].sha256) problems.push(`${t}: contents differ from the backup`);
  }
  const live = await liveChecks(h, names); for (const k of Object.keys(manifest.checks || {})) if (String(live[k]) !== String(manifest.checks[k])) problems.push(`check ${k}: ${live[k]} instead of ${manifest.checks[k]}`);
  return { ok: problems.length === 0, problems, tables: names.length, rows: names.reduce((a, t) => a + manifest.tables[t].rows, 0), checks: live };
}
// SQLite only (a new file for a restore drill or development): create every table, index and trigger of the application, empty. ddlRows = tools/lib-schema liveSchema().rows
async function prepareSqliteTarget(h, ddlRows) {
  for (const r of ddlRows) if (r.type === 'table') await h.run(r.sql);
  for (const r of ddlRows) if (r.type !== 'table') await h.run(r.sql);
}
function checkPassphrase(p) {
  if (typeof p !== 'string' || p.length < 14) throw err('PASSPHRASE_WEAK', 'the backup passphrase must be at least 14 characters');
  if (p.length > 200) throw err('PASSPHRASE_WEAK', 'the backup passphrase is too long');
  if (new Set(p).size < 6) throw err('PASSPHRASE_WEAK', 'the backup passphrase is too repetitive');
}

// ---- the service the HTTP server uses (Super Admin only; password re-checked; every download is audited) ----
function attachBackup(engine, accounts, { dialect = 'sqlite', clock = Date.now } = {}) {
  const h = { get: engine.get, all: engine.all, run: engine.run, tx: engine.tx, dialect };
  async function create({ password, passphrase, confirmPassphrase } = {}, actor) {
    engine.authorize(actor, 'SUPER_ADMIN');
    if (confirmPassphrase !== undefined && confirmPassphrase !== passphrase) throw err('PASSPHRASE_MISMATCH', 'the two passphrases are different');
    if (accounts) await accounts.confirmPassword(actor, password);
    if (passphrase === password) throw err('PASSPHRASE_WEAK', 'the backup passphrase must be different from your password');
    checkPassphrase(passphrase);
    const now = clock(), out = await exportBackup(h, { passphrase, now });
    await engine.audit(actor, 'BACKUP_CREATED', 'database', { rows: out.rows, tables: Object.keys(out.manifest.tables).length, bytes: out.file.length, sha256: out.sha256 });
    const d = new Date(now), p = n => String(n).padStart(2, '0');
    return { file: out.file, filename: `givana-backup-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}.gvb`, sha256: out.sha256, rows: out.rows, createdMs: now };
  }
  return { create };
}

module.exports = { exportBackup, readBackup, restoreBackup, verifyRestored, prepareSqliteTarget, attachBackup, listTables, checkPassphrase, MAGIC };
