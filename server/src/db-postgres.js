'use strict';
// PostgreSQL adapter: the same contract as db.js (openSqlite), so the engine and every module run unchanged.
//   get(sql, ...params) -> row | undefined      all(sql, ...params) -> rows
//   run(sql, ...params) -> { changes, lastInsertRowid }      tx(fn) -> result of fn (BEGIN/COMMIT/ROLLBACK)
// What it does so that the existing SQL (written for SQLite) behaves the same on PostgreSQL:
//   * ? placeholders become $1, $2 ... (never inside a quoted string)
//   * INSERT OR IGNORE INTO ...      -> INSERT INTO ... ON CONFLICT DO NOTHING
//   * x IS NOT ?                     -> x IS DISTINCT FROM $n       (null-safe comparison, as in SQLite)
//   * INSERT into a table with an id identity column -> ... RETURNING id, mapped back to lastInsertRowid
//   * parameters are checked like SQLite does: only null, number, bigint, string and Buffer may be bound (undefined, objects and booleans are refused,
//     because node-postgres would silently turn undefined into NULL)
//   * BIGINT and NUMERIC results come back as JavaScript numbers (refused if beyond the safe integer range), as with SQLite
//   * transactions run on ONE client; calls made inside tx(), including nested tx(), join it through AsyncLocalStorage
//   * serialisation: by default every write transaction takes one transaction-level advisory lock, which gives the same one-writer-at-a-time behaviour the
//     SQLite adapter has (BEGIN IMMEDIATE). This is the safe first setting; replace it with ordered row locks on ledger_balances (docs/POSTGRES_MIGRATION.md) before scaling.
//   * schema: PostgreSQL gets its tables from db/postgres/001_schema.sql (tools/pg-apply-schema.js). The CREATE TABLE / INDEX / TRIGGER statements the modules
//     still send through exec() are skipped, and the adapter checks at start-up that every table exists.
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs'), path = require('node:path');

const LOCK_KEY = 7430021;            // arbitrary constant: the one advisory lock that serialises write transactions
const RETRYABLE = new Set(['40001', '40P01']);   // serialization_failure, deadlock_detected

// "No free connection" errors: 53300 covers both "too many clients" and "remaining connection slots are reserved". They happen while CONNECTING, before any
// statement is sent, so trying again cannot run anything twice. A short wait is usually enough (another query or an old instance releases its connection).
async function whenSlotFree(connect, waits = [100, 300, 800, 1500]) {
  for (let i = 0; ; i++) {
    try { return await connect(); }
    catch (e) { if (!e || e.code !== '53300' || i >= waits.length) throw e; await new Promise(r => setTimeout(r, waits[i])); }
  }
}

class BindError extends TypeError {}
function checkParam(v, i) {
  if (v === null) return v;
  const t = typeof v;
  if (t === 'number') { if (!Number.isFinite(v)) throw new BindError(`The value at position ${i} cannot be bound to SQL parameter ${i}: not a finite number`); return v; }
  if (t === 'string' || t === 'bigint') return v;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v);
  throw new BindError(`Provided value cannot be bound to SQL parameter ${i} (${v === undefined ? 'undefined' : t})`);
}

// Splits SQL into quoted and unquoted parts so that rewriting never touches text inside '...' or "..." .
function parts(sql) {
  const out = []; let i = 0, cur = '';
  const flush = lit => { if (cur) out.push({ lit, text: cur }); cur = ''; };
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"') {
      flush(false); let j = i + 1;
      while (j < sql.length) { if (sql[j] === c) { if (sql[j + 1] === c) { j += 2; continue; } break; } j++; }
      out.push({ lit: true, text: sql.slice(i, j + 1) }); i = j + 1; continue;
    }
    cur += c; i++;
  }
  flush(false); return out;
}

// Returns { text, returning } where returning is the table whose id should be read back (or null).
function translate(sql, idTables) {
  let ignore = false, table = null;
  const ps = parts(sql);
  const head = ps.length ? ps[0].text : '';
  if (/^\s*INSERT\s+OR\s+REPLACE\b/i.test(head) || /^\s*REPLACE\s+INTO\b/i.test(head)) throw new Error('INSERT OR REPLACE is not supported on PostgreSQL: write an explicit INSERT ... ON CONFLICT (...) DO UPDATE');
  if (/\b(sqlite_master|sqlite_sequence|PRAGMA)\b/i.test(ps.filter(p => !p.lit).map(p => p.text).join(' '))) throw new Error('SQLite-only statement sent to PostgreSQL');
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(head)) { ignore = true; ps[0].text = head.replace(/^(\s*)INSERT\s+OR\s+IGNORE\s+INTO\b/i, '$1INSERT INTO'); }
  const m = /^\s*INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(ps.length ? ps[0].text : '');
  if (m) table = m[1].toLowerCase();
  let n = 0;
  let text = ps.map(p => p.lit ? p.text : p.text.replace(/\bIS\s+NOT\s+\?/gi, 'IS DISTINCT FROM ?').replace(/\?/g, () => '$' + (++n))).join('');
  text = text.trim().replace(/;\s*$/, '');
  let returning = null;
  if (table && ignore) text += ' ON CONFLICT DO NOTHING';
  else if (table && idTables.has(table) && !/\bRETURNING\b/i.test(text)) { text += ' RETURNING id'; returning = table; }
  return { text, returning, params: n };
}

const isDdl = sql => /^\s*(CREATE\s+(TABLE|INDEX|UNIQUE\s+INDEX|TRIGGER)|DROP\s+(TRIGGER|TABLE)\s+IF\s+EXISTS|PRAGMA)\b/i.test(sql);

// pool: anything with the node-postgres Pool interface: connect() -> client{query,release}, query(). Injected so the adapter can be tested without a server.
async function openPostgres({ pool, connectionString, schema, serialize = true, schemaFile = null, requireTables } = {}) {
  if (!pool) {
    let pg; try { pg = require('pg'); } catch (e) { throw new Error("The 'pg' package is not installed. Run: npm install pg   (PostgreSQL is only used when DATABASE_URL is set)"); }
    const num = v => { const n = Number(v); if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) throw new Error('database integer is outside the safe range: ' + v); return n; };
    const types = { getTypeParser: (oid, fmt) => (oid === 20 || oid === 1700) ? num : pg.types.getTypeParser(oid, fmt) };
    pool = new pg.Pool({ connectionString, types, max: +process.env.GIVANA_PG_POOL || 5, connectionTimeoutMillis: 10000, statement_timeout: 30000, idle_in_transaction_session_timeout: 60000, application_name: 'givana-finance' });
    pool.on('error', e => console.error('postgres pool error', e && e.message));
    if (schema) { if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('invalid schema name'); pool.on('connect', c => c.query(`SET search_path TO ${schema}`)); }   // tests give every database its own schema
  }
  const als = new AsyncLocalStorage();
  const exe = (store, text, params) => store ? store.client.query(text, params) : whenSlotFree(() => pool.query(text, params));

  // tables with an identity "id" column (so INSERT can return it)
  const idRows = (await whenSlotFree(() => pool.query("SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'id' AND is_identity = 'YES'"))).rows;
  let idTables = new Set(idRows.map(r => String(r.table_name).toLowerCase()));

  async function query(sql, params) {
    const bound = params.map((v, i) => checkParam(v, i + 1));
    const t = translate(sql, idTables);
    if (bound.length !== t.params) throw new Error(`SQL has ${t.params} placeholders but ${bound.length} values were given`);
    return { res: await exe(als.getStore(), t.text, bound), t };
  }
  const get = async (sql, ...p) => (await query(sql, p)).res.rows[0];
  const all = async (sql, ...p) => (await query(sql, p)).res.rows;
  const run = async (sql, ...p) => {
    const { res, t } = await query(sql, p);
    const id = t.returning && res.rows && res.rows[0] ? res.rows[0].id : undefined;
    return { changes: res.rowCount || 0, lastInsertRowid: id === undefined ? undefined : Number(id) };
  };
  async function tx(fn) {
    if (als.getStore()) return fn();                 // nested: join the outer transaction
    for (let attempt = 1; ; attempt++) {
      const client = await whenSlotFree(() => pool.connect()); let broken = false;
      try {
        await client.query('BEGIN');
        if (serialize) await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
        const r = await als.run({ client }, fn);
        await client.query('COMMIT');
        return r;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) { broken = true; }
        if (!serialize && RETRYABLE.has(e && e.code) && attempt < 3) continue;
        throw e;
      } finally { client.release(broken ? true : undefined); }
    }
  }
  // The modules still call exec(SCHEMA) at start-up. On PostgreSQL the schema comes from the migration file, so schema statements are skipped; anything else is refused.
  const skipped = [];
  const exec = sql => {
    const stmts = String(sql).split(/;\s*(?:\n|$)/).map(s => s.trim()).filter(Boolean);
    for (const s of stmts) { if (!isDdl(s.replace(/^(\s*--[^\n]*\n)+/g, ''))) throw new Error('exec() on PostgreSQL only accepts schema statements: ' + s.slice(0, 60)); skipped.push(s.slice(0, 40)); }
  };
  async function assertSchema() {
    const have = new Set((await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()")).rows.map(r => String(r.table_name).toLowerCase()));
    // every table of every migration file (001, 002, ...) must exist before the application starts; a file that was not applied is a start-up error, not a runtime surprise
    const dir = path.join(__dirname, '..', 'db', 'postgres'), sql = schemaFile ? (fs.existsSync(schemaFile) ? fs.readFileSync(schemaFile, 'utf8') : '') : fs.readdirSync(dir).filter(f => /^\d{3}_.+\.sql$/.test(f)).sort().map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    const need = requireTables || [...sql.matchAll(/^CREATE TABLE (?:IF NOT EXISTS )?("?)([A-Za-z_][A-Za-z0-9_]*)\1/gmi)].map(m => m[2].toLowerCase());
    const missing = need.filter(t => !have.has(t));
    if (missing.length) throw new Error(`The PostgreSQL database is missing ${missing.length} table(s) (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', ...' : ''}). Apply the files in db/postgres/ first: node tools/pg-apply-schema.js`);
    return need.length;
  }
  const tableCount = await assertSchema();
  return { dialect: 'postgres', db: { dialect: 'postgres', exec }, get, all, run, tx, exec, pool, tableCount, close: async () => { if (pool.end) await pool.end(); }, _translate: sql => translate(sql, idTables), _skipped: skipped };
}
module.exports = { openPostgres, translate, checkParam, isDdl, whenSlotFree };
