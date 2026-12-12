# Deploying the Givana finance server on AletCloud (staging preparation)

**Status:** preparation only. Nothing has been provisioned, no money has been spent, nothing has been deployed, and no real data has been touched.
Items marked **VERIFY** are things this document cannot know (the repository was prepared without access to AletCloud's console or documentation). Confirm each one before relying on it.

Target (owner decision): Node.js hosting, managed PostgreSQL and private S3-compatible object storage on AletCloud, billed in Ethiopian Birr, lowest cost.
Order of work: **staging first, with synthetic data only.** Production comes later, after the owner approves the cut-over plan (`POSTGRES_CUTOVER_RUNBOOK.md`).

## 1. Runtime
| Item | Value |
|---|---|
| Node.js | **22.5 or newer** (tested on 22.x; the code uses the built-in `node:sqlite` module for SQLite mode and loads it at start-up even when PostgreSQL is used) |
| Install | `cd server && npm install --omit=dev` (installs `pg`; there is no build step) |
| Start | `cd server && npm start` (runs `node --no-warnings src/server.js`) |
| Port | `PORT` (the platform usually injects it) |
| Health (liveness) | `GET /health` → `{"ok":true}` (never touches the database) |
| Readiness | `GET /ready` → 200 when the database answers, 503 with no detail when it does not. Point the platform's health check at `/ready`. |
| Processes | **One application instance** for now. The monthly reveal scheduler runs inside each instance; it is safe to run twice (tested), but start with one instance and add more only after the staging load test. |

**VERIFY:** the Node.js version AletCloud offers; how it runs a start command; whether it injects `PORT`; HTTPS termination and certificate handling.

## 2. Environment variables (set in the platform's secret store, never in the repository)
| Variable | Required | Purpose |
|---|---|---|
| `GIVANA_ENV` | yes | `sandbox` (staging with test payments) or `production` |
| `DATABASE_URL` | yes in production | `postgresql://USER:PASSWORD@PRIVATE_HOST:5432/givana?sslmode=require` |
| `GIVANA_TOKEN_SECRET` | yes | signs access tokens (long random value) |
| `GIVANA_DATA_KEY` | yes in production | 32 random bytes, base64 (`openssl rand -base64 32`). **Back it up separately: without it the encrypted fields and evidence cannot be read.** |
| `GIVANA_PW_PEPPER` | optional | extra secret in password hashing |
| `GIVANA_MFA_KEY` | optional | key that encrypts the two-step sign-in secrets; when not set, `GIVANA_DATA_KEY` is used. Two-step sign-in is **always enforced in production** for Admin and Super Admin; see `docs/TWO_STEP_SIGN_IN.md` (deploy order, lost phone). |
| `GIVANA_PUBLIC_URL`, `GIVANA_CORS_ORIGIN` | yes | the public web address and the web page's origin |
| `GIVANA_WEBHOOK_SECRET_<PROVIDER>` | per provider | webhook signing secret (only when a real provider is connected) |
| `GIVANA_PG_POOL` | optional | maximum connections (default 10; keep it below the plan's connection limit divided by the number of instances) |
| `GIVANA_PG_ALLOW_NO_TLS` | no | `1` only if the database is on a private network encrypted end to end; write the reason in the deployment record |
| `GIVANA_STORAGE_DIR` | see section 5 | evidence file directory |

The server **refuses to start** in production without `DATABASE_URL`, with an invalid one, or without `sslmode=require` (unless the exception above is set). It never falls back to SQLite in production. Connection strings are printed with the password masked.

## 3. Database (managed PostgreSQL)
- Use **PostgreSQL 15 or newer** (tests target 16). No extensions are required. **VERIFY** the version and the connection limit of the cheapest plan.
- Create two roles: a **migration role** (owns the tables, used only by the migration step) and an **application role** (created by the database administrator with `LOGIN` and a password set outside this repository). After every migration, run with the migration role: `DATABASE_URL=<migration role url> node tools/pg-grant-app-role.js --yes --role <application role> --schema <schema>`. It grants `SELECT, INSERT, UPDATE, DELETE` on the tables and `USAGE` on sequences, withholds `UPDATE`/`DELETE` on every append-only table, hides `schema_migrations`, and gives **no** `TRUNCATE`, `DROP`, `ALTER` or `CREATE`. The application role owns nothing, so it cannot remove the append-only triggers. The application's `DATABASE_URL` uses the application role. (Test L13 checks all of this on a real server; it has not yet run.)
- **Private networking:** the database must not be reachable from the internet. Use AletCloud's private network between the application and the database if it exists. **VERIFY.** If it does not, restrict inbound access to the application's fixed address only, require TLS (`sslmode=verify-full` with the provider's CA if supplied), and write down why public access was necessary.
- Time: all timestamps are stored as UTC epoch milliseconds in `BIGINT` columns, so the database time zone does not change any billing-month calculation.

## 4. Migrations
Migrations are plain numbered files in `server/db/postgres/` and are applied by a separate command, **never at application start**:
```
cd server
DATABASE_URL='postgresql://MIGRATION_ROLE:...@host/givana?sslmode=require' node tools/pg-apply-schema.js            # dry run: shows the target, changes nothing
DATABASE_URL='...' node tools/pg-apply-schema.js --yes                                                           # applies
```
Properties (tested with a fake server; the real-server run is pending in CI): applied once, inside one transaction with an advisory lock (a failed migration rolls back completely); recorded in `schema_migrations` with a SHA-256; running it again changes nothing; an applied file that was edited is refused; an applied file that is missing or renamed is refused; a database that already has tables but no migration record is refused. **What it removes:** the migration file contains `DROP TRIGGER IF EXISTS` before each `CREATE TRIGGER` (so triggers can be re-created); on the empty database the runner insists on these are no-ops. It contains no `DROP TABLE`, `DELETE`, `TRUNCATE` or `UPDATE` statement, so existing tables and business data are never dropped or changed by the migration process (a test enforces this). To change the schema, add a new numbered file; never edit an applied one. After changing the SQLite schema, regenerate `001_schema.sql` with `node tools/gen-postgres-schema.js`; a test fails if the file is out of date.

## 5. File storage (S3-compatible) — NOT IMPLEMENTED YET
Evidence and withdrawal documents are encrypted and written to a **local directory** (`GIVANA_STORAGE_DIR`). The code has no S3 backend. On a platform with an ephemeral disk, uploaded files would be lost at every restart.
Safest next action: implement an S3 storage adapter (Phase R2.2, with an encrypted private bucket, a dedicated access key limited to that bucket, no public read) **before** any evidence-upload feature is used on staging. Until then, either attach a persistent volume (**VERIFY** that AletCloud offers one) or do not use evidence upload in staging.
Storage variables to expect: `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (names reserved for that phase; they do nothing yet).

## 6. Logging and monitoring
- Logs go to standard output; use the platform's log retention. The server logs the masked database address and errors, never passwords, tokens or request bodies. Keep it that way.
- Alerts to configure (**VERIFY** what AletCloud monitoring offers; otherwise use an external uptime service): `/ready` failing for 2 minutes; HTTP 5xx rate; database storage above 80%; connection pool exhaustion; and a daily call to the reconciliation check (`/admin/reconcile` as an admin) that alerts if `ok` is not `true`.
- The `audit` table in the database is the business audit trail (append-only); platform logs are for operations.

## 7. Backups
See `BACKUP_AND_RESTORE.md`. Do not rely on the provider's daily backup alone.

## 8. Rollback
- **Application:** redeploy the previous tagged release (every phase is a Git tag). The database migrations are additive, so the previous release keeps working on the same schema.
- **Database:** before any change, take a logical backup (section 7). Restore into a **new** database and switch `DATABASE_URL`; never restore over the live one.
- **Whole platform (before real data exists):** point the server back at SQLite by unsetting `DATABASE_URL` in a non-production environment. This is refused in production on purpose.

## 9. Staging deployment checklist (synthetic data only)
- [ ] CI is green: SQLite suite and **PostgreSQL suite** (both jobs in `.github/workflows/server-tests.yml`)
- [ ] Owner has explicitly authorised creating the AletCloud staging resources and the spending
- [ ] Staging database created in a private network; migration and application roles created; application role cannot DDL
- [ ] Secrets set in the platform's secret store (not in files, not in chat)
- [ ] `GIVANA_ENV=sandbox`; every disabled release gate is still disabled (purchased points, referral bonuses, Network Point Monthly Income, live gifts, real payments, withdrawals)
- [ ] Migration applied with `--yes`; repeat run reports nothing new
- [ ] `/ready` returns 200; `/admin/reconcile` returns `ok: true` on the empty database
- [ ] Synthetic registrations and payments run; reconcile still `ok`; the 1st-of-month reveal rehearsed with a test clock
- [ ] Backup taken and **restored into a second database**, reconciliation passes there
- [ ] Load test with concurrent payments (the PostgreSQL live tests L6 to L8 on staging data)
- [ ] Alerts firing on a deliberate failure

## 10. Production checklist (later, only after the owner approves the cut-over plan)
Everything above, plus: external security test and legal/accounting review completed; release gates approved by the Super Admin; the application database role verified; the additional application-level backup running and a restore drill passed; real payment provider configured in a test mode first; rollback rehearsed; owner's written go decision.
