# PostgreSQL compatibility and security report — Phase R2.1

**Honest summary.** The PostgreSQL adapter, the migration, the CI workflow and the tests exist. **Nothing has been run against a real PostgreSQL server**: this build environment has no PostgreSQL, no `pg` driver and no network, and the owner has not authorised creating a cloud development database. Everything below is classified as *verified here* or *not verified*. Do not read this report as production readiness.

## 1. Evidence levels and exact test results (updated by the audit fix, tag `phaseT-r2-1-fix-v1`)
| Level | What | Result |
|---|---|---|
| **Verified on SQLite** | `npm test` | **294 run, 294 passed, 0 failed** (264 original + 16 adapter + 11 migration/guard + 2 role-grant + 1 queue-order; the live file is not in this script) |
| **Verified with a fake PostgreSQL pool** (no server) | `pg-adapter` (16), `pg-migrate` (11), `pg-roles` (2) | 29 passed. They prove the adapter's and runner's own logic only. |
| **CI-tested** | GitHub Actions workflow `server-tests.yml` | **No.** Written, never executed (no GitHub access here). |
| **Verified on a real PostgreSQL server** | `pg-live.test.js` (14 tests) and `npm run test:pg` (whole suite in PostgreSQL mode) | **Nothing.** 14 tests skipped, 0 passed; the whole-suite run has never started. Total discovered by `node --test`: 308 = 294 passed + 14 skipped. |
| **Static scan** | `tools/pg-readiness.js` | 0 blockers (a list of things to review, not proof) |
The live tests would prove: clean migration and repeat (L1), ids and ignore-on-conflict (L2), rollback (L3), unique and append-only enforcement (L4), accounting balance (L5), duplicate webhooks (L6), concurrent payments (L7), concurrent redemptions (L8), repeated and simultaneous reveal (L9), UTC month boundary (L10), authorization (L11), deadlock retry without serialisation (L12), **separate migration and application roles (L13)**, **database error masking (L14)**. Their scenarios were run on SQLite as a logic check (this caught two mistakes in the tests); that is not a PostgreSQL result. A stub-driver smoke test confirmed that PostgreSQL test mode loads and routes engines to PostgreSQL (wiring only).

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
- **SQLite-only tests** are now explicit: `SQLITE_ONLY` (S1, P13) is skipped in PostgreSQL mode with a visible reason; tests that open a database file (N10, M1 to M3, PM7) always run on SQLite by design. The three tamper tests (foundation, payments_fx, transfers) now run on both databases through `dropTriggerSql`. The PostgreSQL equivalent of S1 is live test L14 (not yet run).
- **ORDER BY (55 clauses):** reviewed. Only five sort keys are nullable columns anywhere in the schema (`bank_code`, `member`, `period`, `status`, `verified_ms`); in each sorted table the column is always set, so NULL placement cannot change a result. Test PM11 fails if a new nullable sort key appears.
- **GROUP BY (7):** reviewed, all valid on PostgreSQL. **LIKE (2):** fixed upper-case prefixes. **PL/pgSQL triggers (74 functions):** reviewed statically: 69 always raise, 4 compare OLD and NEW columns and return NEW, 1 truncate guard; no literal `%` in any message (it would break `RAISE`), `BEFORE DELETE` triggers only raise. They have never been executed.
- **A failed statement aborts the whole transaction on PostgreSQL** (not on SQLite). The one place that swallowed a unique-violation and continued inside a transaction (`assignMemberNo`) now uses `INSERT OR IGNORE`; every other `catch` rethrows, so the transaction rolls back as intended.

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
| 6 | The migration tool refuses a database that has tables but no migration record, refuses an edited or a missing applied migration, rolls back completely on failure, needs `--yes`. The migration file contains `DROP TRIGGER IF EXISTS` (trigger re-creation, a no-op on the empty database the runner requires) but no `DROP TABLE`, `DELETE`, `TRUNCATE` or `UPDATE`: existing tables and business data are never dropped or changed by the migration process | verified with a fake pool (PM2 to PM5, PM9, PM10); real-server run pending |
| 7 | Application role must not own tables or hold CREATE/ALTER/DROP/TRUNCATE, otherwise the append-only triggers can be removed | **implemented** (`src/pgroles.js`, `tools/pg-grant-app-role.js`), statements verified with a fake pool (PR1, PR2); **the boundary itself is NOT verified until live test L13 runs on PostgreSQL** |
| 8 | Evidence files are written to a local directory; no S3 backend; files would be lost on an ephemeral disk | **open**, blocks use of evidence upload on staging |
| 9 | Provider daily backups alone leave up to 24 h of financial data unprotected | **open**, application-level backup must be built (`BACKUP_AND_RESTORE.md`) |
| 10 | The server's own startup does not apply migrations (by design); a database without the schema stops the server with a clear message | verified (PG12) |
| 11 | Business rules, release gates, roles and separation of duties are application code and are unchanged | verified by the unchanged SQLite suite |

## 6. Known limitations
1. PostgreSQL not run (see top). 2. Single-writer serialisation (section 4). 3. No S3 storage adapter. 4. No backup job. 5. AletCloud specifics unverified. 6. The `pg` package is declared in `package.json` but could not be installed here (no network). 7. The PostgreSQL schema is generated from SQLite; its plpgsql triggers have never been executed.

## 7. Audit-fix changes (this tag)
PM7 now builds its database from a file so it stays on SQLite in PostgreSQL mode; explicit `SQLITE_ONLY` marker; tamper tests made portable; migration runner detects missing applied files; static test that the migration contains no destructive statement other than `DROP TRIGGER IF EXISTS`; ORDER BY null guard; least-privilege role module, CLI and tests; live tests L13 and L14; member-number allocation made transaction-safe on PostgreSQL; documentation wording corrected.

## 8. Business data and money
No real data was touched. No SQLite database was changed or deleted. No paid service was provisioned. No release gate was changed; every disabled financial feature is still disabled.
