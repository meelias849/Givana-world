'use strict';
// Offline tests (fake pool) of the least-privilege role grants. The security boundary itself is only verified by pg-live.test.js L13 on a real PostgreSQL server.
const test = require('node:test'), assert = require('node:assert/strict');
const { grantApplicationRole } = require('../src/pgroles'), { fakePool } = require('../testlib/fakepg');
test('PR1. grants: usage and DML only, no CREATE/ALTER/DROP/TRUNCATE, schema_migrations hidden, append-only tables lose UPDATE/DELETE', async () => {
  const pool = fakePool({ handler: t => /information_schema\.tables/.test(t) ? { rows: [{ x: 1 }] } : /pg_trigger/.test(t) ? { rows: [{ relname: 'ledger', tgname: 'ledger_no_update' }, { relname: 'ledger', tgname: 'ledger_no_delete' }, { relname: 'points', tgname: 'points_no_update' }] } : undefined });
  const r = await grantApplicationRole({ pool, schema: 'givana', role: 'givana_app' }); const sql = pool.log.filter(l => l.text).map(l => l.text);
  assert.equal(sql[0], 'BEGIN'); assert.equal(sql[sql.length - 1], 'COMMIT'); assert.ok(sql.includes('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA givana TO givana_app'));
  assert.ok(sql.includes('REVOKE ALL ON TABLE givana.schema_migrations FROM givana_app') && sql.includes('REVOKE UPDATE ON TABLE givana.ledger FROM givana_app') && sql.includes('REVOKE DELETE ON TABLE givana.ledger FROM givana_app') && sql.includes('REVOKE UPDATE ON TABLE givana.points FROM givana_app'));
  assert.ok(!sql.some(s => /^GRANT/.test(s) && /\b(CREATE|ALTER|DROP|TRUNCATE|ALL PRIVILEGES|OWNER)\b/i.test(s))); assert.ok(!sql.some(s => /GRANT .* TO PUBLIC/.test(s))); assert.equal(r.appendOnlyRevokes, 3); assert.equal(pool.open, 0);
});
test('PR2. identifiers are validated; a schema without migrations is refused; a failure rolls everything back', async () => {
  for (const bad of [{ schema: 'x; DROP', role: 'r' }, { schema: 's', role: 'r r' }, { schema: 'S', role: 'r' }, {}]) await assert.rejects(() => grantApplicationRole({ pool: fakePool(), ...bad }), /invalid schema or role/);
  await assert.rejects(() => grantApplicationRole({ pool: fakePool({ handler: t => /information_schema\.tables/.test(t) ? { rows: [] } : undefined }), schema: 's', role: 'r' }), /apply the migrations first/);
  const pool = fakePool({ handler: t => /information_schema\.tables/.test(t) ? { rows: [{ x: 1 }] } : /^GRANT USAGE ON SCHEMA/.test(t) ? new Error('role "r" does not exist') : undefined });
  await assert.rejects(() => grantApplicationRole({ pool, schema: 's', role: 'r' }), /does not exist/); assert.ok(pool.log.some(l => l.text === 'ROLLBACK') && !pool.log.some(l => l.text === 'COMMIT')); assert.equal(pool.open, 0);
});
