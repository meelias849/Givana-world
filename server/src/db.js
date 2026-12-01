'use strict';
// Database adapter. The engine talks ONLY to this interface, which is asynchronous so that a PostgreSQL
// adapter (pg pool, same get/all/run/tx contract) can replace it without touching business logic.
//   get(sql, ...params) -> row | undefined      all(sql, ...params) -> rows
//   run(sql, ...params) -> { changes, lastInsertRowid }      tx(fn) -> result of fn (BEGIN/COMMIT/ROLLBACK)
// SQLite adapter: one connection, so transactions are serialised with a queue; calls made inside a
// transaction (including nested tx() calls) join it through AsyncLocalStorage.
const { DatabaseSync } = require('node:sqlite');
const { AsyncLocalStorage } = require('node:async_hooks');

function openSqlite(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  const als = new AsyncLocalStorage();
  let tail = Promise.resolve();
  // Statements issued outside a transaction wait for any open transaction, so they never see uncommitted rows.
  const gate = async () => { if (!als.getStore()) await tail; };
  const get = async (sql, ...p) => { await gate(); return db.prepare(sql).get(...p); };
  const all = async (sql, ...p) => { await gate(); return db.prepare(sql).all(...p); };
  const run = async (sql, ...p) => { await gate(); return db.prepare(sql).run(...p); };
  async function tx(fn) {
    if (als.getStore()) return fn();               // nested: join the outer transaction
    const prev = tail; let release; tail = new Promise(r => { release = r; });
    await prev;
    try {
      db.exec('BEGIN IMMEDIATE');
      try { const r = await als.run({ open: true }, fn); db.exec('COMMIT'); return r; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    } finally { release(); }
  }
  return { db, get, all, run, tx, exec: sql => db.exec(sql) };
}
module.exports = { openSqlite };
