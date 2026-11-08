# Moving the finance server from SQLite to PostgreSQL

Status (2026-11-08): **groundwork only. Nothing has been run against a PostgreSQL server** (this build environment has no PostgreSQL, no driver and no internet).
The ledger design is unchanged: same tables, same accounts, same append-only rules, same amounts (BIGINT minor units, BIGINT epoch-millisecond timestamps).

## What exists and is tested
| Item | Where | Tested how |
|---|---|---|
| PostgreSQL schema generated from the live SQLite schema (38 tables, 8 indexes, 23 append-only triggers as plpgsql, plus TRUNCATE blocks on ledger/points/audit/giving tables) | `server/db/postgres/001_schema.sql`, `server/tools/gen-postgres-schema.js` | Generator checks coverage and rejects SQLite-only syntax and reserved-word columns. **SQL itself not executed on PostgreSQL.** |
| Data export (INSERTs, identity-sequence reset, manifest, verify queries). Read-only on the source. | `server/tools/export-sqlite.js` | SQLite round-trip test: counts, per-account ledger sums, reconcile and special characters/Amharic text all match. |
| Acceptance tests | `server/test/*.test.js` (105 tests) | Pass on SQLite. They must pass on PostgreSQL before cut-over. |

## What is NOT done (the real work)
The engine is synchronous (`node:sqlite`). PostgreSQL drivers are asynchronous, so the port is a mechanical but wide change:
1. Add a database adapter (`pg` pool) with `get/all/run` returning promises, `?` placeholders converted to `$1..`, and `tx()` using one client with `BEGIN/COMMIT`.
2. Make `engine.js`, `benefits.js`, `giving.js` and the route handlers in `app.js` `async/await`.
3. Replace SQLite-specific code: 13 `lastInsertRowid` uses become `RETURNING id`; 2 `INSERT OR IGNORE/REPLACE` become `ON CONFLICT`; 1 `BEGIN IMMEDIATE` becomes row locks (`SELECT ... FOR UPDATE`) or SERIALIZABLE with retry; `PRAGMA foreign_keys` is removed.
4. Re-point the 105 tests at PostgreSQL (container or managed dev database). All must pass, including the concurrency and rollback tests.
Do this only where a PostgreSQL test database exists (a CI service container or a managed development database).

## Cut-over runbook (use only after the port passes all tests on PostgreSQL)
1. Freeze writes; take a SQLite backup and record its SHA-256 (`backups/` is protected, add a new file).
2. Create an empty PostgreSQL database; run `001_schema.sql`.
3. `node tools/export-sqlite.js <source.db> <outDir>`; load `data.sql`, then `post-load.sql`.
4. Run `verify.sql` and compare every figure with `manifest.json`. Run `/admin/reconcile` against PostgreSQL. Ledger total must be 0.
5. Smoke-test with test accounts; keep the SQLite file read-only for 30 days.
## Rollback
Before writes resume on PostgreSQL: point the server back to the frozen SQLite file (no data lost). After writes resume: export PostgreSQL back with the same tool's reverse (not built yet) or restore from the pre-cut-over backup and replay payment events by `provider_ref` (idempotent). Rollback after real money moved needs Finance sign-off.

## Hosting choice: not made
Criteria to verify before choosing: PostgreSQL version/extension support, automated backups and point-in-time recovery, region and latency from Ethiopia, billing methods available to an Ethiopian account, free-tier limits, connection limits, encryption at rest. None verified yet.
