# Moving the finance server from SQLite to PostgreSQL

Status update (2026-11-28, Phase R2.1): the adapter, migration runner, CI workflow and runbooks now exist (see `POSTGRES_COMPATIBILITY_AND_SECURITY_REPORT.md`); **it is still true that nothing has been run against a real PostgreSQL server.** The text below is the original groundwork note.

Status (2026-11-08): **groundwork only. Nothing has been run against a PostgreSQL server** (this build environment has no PostgreSQL, no driver and no internet).
The ledger design is unchanged: same tables, same accounts, same append-only rules, same amounts (BIGINT minor units, BIGINT epoch-millisecond timestamps).

## What exists and is tested
| Item | Where | Tested how |
|---|---|---|
| PostgreSQL schema generated from the live SQLite schema (74 tables, 17 indexes, 67 triggers as plpgsql, plus TRUNCATE blocks on ledger/points/audit/giving tables) | `server/db/postgres/001_schema.sql`, `server/tools/gen-postgres-schema.js` | Generator checks coverage and rejects SQLite-only syntax and reserved-word columns. **SQL itself not executed on PostgreSQL.** |
| Data export (INSERTs, identity-sequence reset, manifest, verify queries). Read-only on the source. | `server/tools/export-sqlite.js` | SQLite round-trip test: counts, per-account ledger sums, reconcile and special characters/Amharic text all match. |
| Acceptance tests | `server/test/*.test.js` (209 tests) | Pass on SQLite. They must pass on PostgreSQL before cut-over. |

## Done in `async-adapter-v1`
The engine, benefits, giving and HTTP layers are now `async/await` and talk to the database only through `server/src/db.js` (`get/all/run/tx`). The SQLite adapter serialises transactions (one connection) and nested `tx()` calls join the outer one. Sequential array helpers are in `server/src/aseq.js`. 209 tests pass on SQLite, including adapter and concurrent-payment tests (`db.test.js`, `concurrency.test.js`).

## What is NOT done (the real work)
1. Write the PostgreSQL adapter (`pg` pool) with the same `get/all/run/tx` contract: convert `?` to `$1..`, run `tx()` on one client with `BEGIN/COMMIT`, and make nested calls use that client (AsyncLocalStorage, as the SQLite adapter does).
2. Replace SQLite-specific code: the `lastInsertRowid` uses (13) become `RETURNING id`, with the adapter mapping it back to `lastInsertRowid`; `INSERT OR IGNORE/REPLACE` (2) become `ON CONFLICT`; `BEGIN IMMEDIATE` becomes row locks (`SELECT ... FOR UPDATE`) or SERIALIZABLE with retry; `PRAGMA foreign_keys` is removed; `db.exec(SCHEMA)` is replaced by the generated `db/postgres/001_schema.sql`.
3. Re-point the 209 tests at PostgreSQL (container or managed dev database). All must pass, including the concurrency and rollback tests.
Do this only where a PostgreSQL test database exists (a CI service container or a managed development database). Not yet run against PostgreSQL.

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

## Status as of Phase A (15 Nov 2026)
- **Not executed on PostgreSQL.** This development environment has no PostgreSQL server, no `pg` driver and no network, so the PostgreSQL adapter (step S3) is **blocked on an external dependency**. Needed: a PostgreSQL 15+ instance (container or managed), the `pg` package, a database role per `docs` security plan.
- Locking design for the adapter is in the audit document, section 9.6: lock `ledger_balances` rows in alphabetical order before every check, insert-first idempotency, retry on deadlock. The new `ledger_balances` table already exists so those row locks have something to lock.
- Known SQLite-only statements still to replace in the adapter: `lastInsertRowid` (about 20 uses), `INSERT OR IGNORE`, `PRAGMA`, `?` placeholders.
