'use strict';
// Helpers for tests that must behave correctly on both databases.
// SQLITE_ONLY: use for a test that needs SQLite itself (raw DDL on an in-memory database, sqlite_master, PRAGMA). It is SKIPPED in PostgreSQL mode, with a visible reason.
// Tests that open a database FILE (createEngine({ path })) always run on SQLite, in both modes, by design of testlib/pgmode.js.
const SQLITE_ONLY = process.env.TEST_DATABASE_URL ? { skip: 'SQLite-specific (raw SQLite DDL or sqlite_master); PostgreSQL has its own equivalent in pg-live.test.js' } : {};
// SQL that removes a trigger on either database (used by tests that simulate tampering to prove reconciliation catches it).
const dropTriggerSql = (e, name, table) => e.db.dialect === 'postgres' ? `DROP TRIGGER ${name} ON ${table}` : `DROP TRIGGER ${name}`;
module.exports = { SQLITE_ONLY, dropTriggerSql };
