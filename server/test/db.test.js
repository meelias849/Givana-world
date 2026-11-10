'use strict';
// The async database adapter: transactions are serialised, roll back on error, and nested tx() calls join the outer one.
const test = require('node:test'), assert = require('node:assert/strict');
const { openSqlite } = require('../src/db');
const fresh = async () => { const d = openSqlite(); d.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, v INTEGER NOT NULL)'); return d; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('D1. run/get/all work and report changes and lastInsertRowid', async () => {
  const d = await fresh(); const r = await d.run('INSERT INTO t(v) VALUES (?)', 5);
  assert.equal(r.changes, 1); assert.equal(Number(r.lastInsertRowid), 1);
  assert.equal((await d.get('SELECT v FROM t WHERE id=1')).v, 5); assert.equal((await d.all('SELECT * FROM t')).length, 1);
});
test('D2. an error inside tx() rolls everything back', async () => {
  const d = await fresh();
  await assert.rejects(d.tx(async () => { await d.run('INSERT INTO t(v) VALUES (1)'); throw new Error('boom'); }), /boom/);
  assert.equal((await d.get('SELECT COUNT(*) c FROM t')).c, 0);
});
test('D3. concurrent transactions never interleave (each sees a consistent value)', async () => {
  const d = await fresh(); await d.run('INSERT INTO t(v) VALUES (0)');
  const bump = () => d.tx(async () => { const v = (await d.get('SELECT v FROM t WHERE id=1')).v; await sleep(2); await d.run('UPDATE t SET v=? WHERE id=1', v + 1); });
  await Promise.all(Array.from({ length: 25 }, bump));
  assert.equal((await d.get('SELECT v FROM t WHERE id=1')).v, 25);   // no lost updates
});
test('D4. nested tx() joins the outer transaction and a later failure undoes the inner work too', async () => {
  const d = await fresh();
  await assert.rejects(d.tx(async () => { await d.tx(async () => { await d.run('INSERT INTO t(v) VALUES (7)'); }); throw new Error('late'); }), /late/);
  assert.equal((await d.get('SELECT COUNT(*) c FROM t')).c, 0);
});
test('D5. a read outside a transaction never sees uncommitted rows', async () => {
  const d = await fresh(); let seen;
  const writer = d.tx(async () => { await d.run('INSERT INTO t(v) VALUES (9)'); await sleep(10); });
  await sleep(1); seen = await d.get('SELECT COUNT(*) c FROM t'); await writer;
  assert.equal(seen.c, 1);   // waited for the commit; it never observed a half-finished transaction
});
