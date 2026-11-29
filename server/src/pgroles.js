'use strict';
// Least-privilege APPLICATION role for PostgreSQL. The MIGRATION role owns the schema and applies migrations; the application connects as a different role that
//   * does not own any table, function or trigger (so it cannot drop or replace the append-only triggers),
//   * cannot CREATE, ALTER, DROP or TRUNCATE anything,
//   * can SELECT, INSERT, UPDATE and DELETE application tables, except that UPDATE / DELETE are also withheld on every table that has an always-raising
//     <table>_no_update / <table>_no_delete trigger (defence in depth: the privilege is missing AND the trigger would refuse),
//   * cannot read or write schema_migrations.
// Run this with the migration role after every migration (new tables get no privileges until it is run again). The role itself (LOGIN and password) is created
// by the database administrator; no password is ever handled by this code.
const ID = /^[a-z_][a-z0-9_]*$/;
async function grantApplicationRole({ pool, schema, role }) {
  if (!ID.test(schema || '') || !ID.test(role || '')) throw new Error('invalid schema or role name');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const has = await client.query("SELECT 1 FROM information_schema.tables WHERE table_schema=$1 AND table_name='schema_migrations'", [schema]);
    if (!has.rows.length) throw new Error('The schema has no schema_migrations table: apply the migrations first.');
    const st = [
      `REVOKE ALL ON SCHEMA ${schema} FROM ${role}`, `REVOKE CREATE ON SCHEMA ${schema} FROM PUBLIC`, `GRANT USAGE ON SCHEMA ${schema} TO ${role}`,
      `REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${role}`, `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${schema} FROM ${role}`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`, `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`,
      `REVOKE ALL ON TABLE ${schema}.schema_migrations FROM ${role}`
    ];
    for (const s of st) await client.query(s);
    const ao = await client.query("SELECT c.relname, t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND NOT t.tgisinternal AND (t.tgname LIKE '%\\_no\\_update' OR t.tgname LIKE '%\\_no\\_delete')", [schema]);
    let revoked = 0;
    for (const r of ao.rows) { if (!ID.test(r.relname)) continue; await client.query(`REVOKE ${/_no_update$/.test(r.tgname) ? 'UPDATE' : 'DELETE'} ON TABLE ${schema}.${r.relname} FROM ${role}`); revoked++; }
    await client.query('COMMIT');
    return { statements: st.length + revoked, appendOnlyRevokes: revoked };
  } catch (e) { try { await client.query('ROLLBACK'); } catch (_) {} throw e; } finally { client.release(); }
}
module.exports = { grantApplicationRole };
