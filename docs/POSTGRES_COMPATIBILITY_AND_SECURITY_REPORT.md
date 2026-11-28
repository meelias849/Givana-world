# PostgreSQL compatibility and security report — Phase R2.1

**Honest summary.** The PostgreSQL adapter, the migration, the CI workflow and the tests exist. **Nothing has been run against a real PostgreSQL server**: this build environment has no PostgreSQL, no `pg` driver and no network, and the owner has not authorised creating a cloud development database. Everything below is classified as *verified here* or *not verified*. Do not read this report as production readiness.

## 1. Test results (exact)
| Suite | Result | What it proves |
|---|---|---|
| SQLite server suite (`npm test`) | **289 tests, 289 passed, 0 failed** (the 264 existing tests, plus 16 adapter tests, 8 migration tests and 1 queue-order test) | existing behaviour unchanged; the SQLite figure includes the adapter tests that use a fake pool |
| Adapter logic against a **fake** pool (`test/pg-adapter.test.js`) | passed | SQL rewriting, parameter checks, transaction handling, release of connections, fail-closed configuration, readiness endpoint |
| Migration runner against a fake pool, drift guard (`test/pg-migrate.test.js`) | passed | applied once, repeat-safe, refuses edited or foreign databases; `001_schema.sql` matches the application's tables, indexes and triggers; no SQLite-only syntax |
| Static scan (`tools/pg-readiness.js`) | 0 blockers | no construct that can never work on PostgreSQL |
| **PostgreSQL live tests** (`test/pg-live.test.js`, 12 tests) | **0 run, 12 skipped** (no `TEST_DATABASE_URL`) | would prove: clean migration and repeat, ids, rollback, unique and append-only enforcement, accounting balance, duplicate webhooks, concurrent payments, concurrent redemptions, repeated reveal, UTC month boundary, authorization |
| **Whole existing suite on PostgreSQL** (`npm run test:pg`) | **0 run** | needs a PostgreSQL test database; CI job `postgres` runs it on every push |
The scenarios of the live tests were run on SQLite as a logic check (this caught two mistakes in the tests themselves). That is **not** a PostgreSQL result and is not counted as one.

## 2. Incompatibilities found and fixed (SQLite-only SQL)
| Where | Problem on PostgreSQL | Fix (also valid on SQLite) |
|---|---|---|
| `engine.queueFor` | `SELECT member, MIN(id), verified_ms … GROUP BY member` selects a non-grouped column (SQLite quietly takes it from the minimum row; PostgreSQL rejects it). **This builds the monthly queue order.** | rewritten to select each member's first payment row with a subquery; same ordering rule (server verification time, then id); new test R2-1 |
| `engine.js`, `purchases.js`, `foundation.js`, `unified.js`, `marketplace.js` | derived table without alias | aliases added |
| `marketplace.js` reconciliation check | `datetime(…,'unixepoch')`, `substr` | month grouping done in JavaScript (UTC) |
| `unified.js` | `? IS NULL` (untyped parameter) | `CAST(? AS TEXT) IS NULL` |
| `giving.js` | `member IS NOT ?` | adapter rewrites to `IS DISTINCT FROM` |
| 8 modules use `INSERT OR IGNORE`, 15 read `lastInsertRowid` | adapter: `ON CONFLICT DO NOTHING`, `RETURNING id` |
| `foundation.js`, `purchases.js` | `sqlite_master` migrations of old databases | skipped on PostgreSQL (its schema comes from the migration file) |
| tests | 37 uses of the raw SQLite handle | converted to async engine helpers |
| `app.js` | HTTP 400 mapping only knew SQLite's bind error | matches both |

## 3. Still to review on a live server (cannot be settled offline)
- **55 `ORDER BY` clauses**: NULLs sort first on SQLite, last on PostgreSQL. Matters only where a nullable column is a sort key; to be checked against the live results.
- **2 `LIKE`**: case-sensitive on PostgreSQL; both patterns are fixed upper-case prefixes (`BEN:%`, transfer types), so no change expected.
- **7 `GROUP BY`** statements: reviewed by eye, all aggregate or group every selected column; confirm live.
- **Type strictness**: SQLite compares text with numbers loosely; PostgreSQL errors. Parameters are passed as the right JavaScript types, but only a run proves every statement.
- **BIGINT/NUMERIC** come back as numbers (the adapter refuses values beyond 2^53). All money is whole minor units well inside that range.
- The **SQLite-only failure-injection tests** (S1, P13, part of T8) are skipped in PostgreSQL mode. Equivalent PostgreSQL error-masking coverage is a gap: add a live test that forces a database error and checks the HTTP reply reveals nothing.

## 4. Locking, isolation and idempotency
- **Write serialisation (default):** every write transaction takes one transaction-level advisory lock, so on PostgreSQL writers run one at a time, exactly as the SQLite adapter's `BEGIN IMMEDIATE` does. This preserves the check-then-write logic the engine relies on (balance checks before postings, stock before redemption) without redesign. Reads outside transactions run concurrently.
- **Cost:** throughput equals one writer. Adequate for staging and the 10 to 20 closed testers. Before public launch, replace it with the designed ordered row locks on `ledger_balances` (audit section 9.6) and run the concurrency tests with `serialize:false` (test L12 already exercises deadlock retry).
- **Isolation:** PostgreSQL default READ COMMITTED; safe here because writers are serialised. With serialisation off, deadlocks and serialization failures (40P01, 40001) are retried up to three times.
- **Idempotency and duplicates** are enforced by the database, unchanged: `UNIQUE (provider, provider_ref)` on payments, unique idempotency keys on points, redemptions, transfers, campaigns, withdrawals. Test L6 sends the same webhook 15 times simultaneously.
- **Append-only** is enforced by 73 triggers plus, on PostgreSQL, `TRUNCATE` blocks on the ledger, points, audit and giving tables. Test L4.
- **Double entry:** every posting set is balanced by the engine before it is written; reconciliation checks run on PostgreSQL in tests L5 to L9.

## 5. Security findings
| # | Finding | Status |
|---|---|---|
| 1 | All values are passed as bound parameters; the only dynamic identifiers are schema names, validated against `^[a-z_][a-z0-9_]*$` | verified (test PM5) |
| 2 | Missing or malformed database settings stop the server; production never falls back to SQLite; production requires TLS unless a documented exception is set | verified (test PG13) |
| 3 | Connection strings are masked in logs and error messages; no password appears in any message | verified (PG13) |
| 4 | `/ready` reveals nothing on failure | verified (PG15) |
| 5 | The adapter refuses `undefined`, objects and booleans as parameters (node-postgres would turn `undefined` into NULL silently) | verified (PG4, PG5) |
| 6 | The migration tool refuses to touch a database that already has tables, refuses an edited applied migration, never drops anything, needs `--yes` | verified (PM2 to PM5) |
| 7 | Application database role must not own tables or hold DDL/TRUNCATE rights, otherwise the append-only triggers can be removed | **documented, not enforced by code** (deployment guide section 3) |
| 8 | Evidence files are written to a local directory; no S3 backend; files would be lost on an ephemeral disk | **open**, blocks use of evidence upload on staging |
| 9 | Provider daily backups alone leave up to 24 h of financial data unprotected | **open**, application-level backup must be built (`BACKUP_AND_RESTORE.md`) |
| 10 | The server's own startup does not apply migrations (by design); a database without the schema stops the server with a clear message | verified (PG12) |
| 11 | Business rules, release gates, roles and separation of duties are application code and are unchanged | verified by the unchanged SQLite suite |

## 6. Known limitations
1. PostgreSQL not run (see top). 2. Single-writer serialisation (section 4). 3. No S3 storage adapter. 4. No backup job. 5. AletCloud specifics unverified. 6. The `pg` package is declared in `package.json` but could not be installed here (no network). 7. The PostgreSQL schema is generated from SQLite; its plpgsql triggers have never been executed.

## 7. Business data and money
No real data was touched. No SQLite database was changed or deleted. No paid service was provisioned. No release gate was changed; every disabled financial feature is still disabled.
