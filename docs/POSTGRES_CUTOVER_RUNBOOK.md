# SQLite → PostgreSQL cut-over runbook

**Do not run this until ALL of the following are true.** It is for the future production move, and for rehearsals on synthetic data.
1. The CI **PostgreSQL job is green** (whole suite plus live tests) for the exact release being deployed. *(As of this phase it has never run: no PostgreSQL server was available. See `POSTGRES_COMPATIBILITY_AND_SECURITY_REPORT.md`.)*
2. A **full rehearsal on a staging database with synthetic data** has passed, including a restore drill.
3. The owner has approved this plan **in writing**, with the date and the release tag.
4. SQLite stays available (read-only) until the owner accepts the result.

## A. Rehearsal (staging, synthetic data) — repeat until boring
1. Build a synthetic SQLite database with the real application (sandbox, test payments): registrations, monthly contributions, a revealed month, a campaign, a withdrawal request, transfers off.
2. `node tools/export-sqlite.js <synthetic.db> <outDir>` → `data.sql`, `post-load.sql`, `manifest.json`, `verify.sql`. (Read-only on the source. Tables are written in creation order, which satisfies the 50 foreign keys.)
3. Create an **empty** PostgreSQL staging database; apply the schema: `node tools/pg-apply-schema.js --yes`.
4. Load `data.sql`, then `post-load.sql` (resets the identity sequences so new rows get fresh ids). If a foreign-key error appears, stop: the export order is wrong for that table; fix the tool, do not disable the constraint.
5. Run `verify.sql`; compare **every** figure with `manifest.json` (row counts, ledger sum per account, points per source, maximum ids).
6. Start the server against it; `GET /admin/reconcile` must return `ok: true`; ledger `ALLOCATION` sum must be 0.
7. Smoke test with test accounts: sign in, view wallet, a synthetic payment, a reveal with a test clock.
8. Record counts, timings, anything surprising.

## B. Production cut-over (only after approval)
| # | Step | Check |
|---|---|---|
| 1 | Announce a maintenance window. Put the application in maintenance mode / stop it. | no writes in progress |
| 2 | Take a SQLite backup into `backups/` (new file only; the folder is protected) and record its SHA-256. | hash written down |
| 3 | Take a provider backup of the target PostgreSQL if it has any content (it must be empty). | |
| 4 | Apply the schema to the empty production database (`--yes`, migration role). | `applied: 001_schema.sql` |
| 5 | Export with `tools/export-sqlite.js` (read-only). Load `data.sql`, then `post-load.sql`. | no errors |
| 6 | Run `verify.sql`; compare with `manifest.json`. **Any difference = stop and roll back.** | all equal |
| 7 | Start the application with the production `DATABASE_URL` (application role, `sslmode=require`). `/ready` = 200. | |
| 8 | `GET /admin/reconcile` as an admin: `ok` must be `true`; ledger allocation sum 0. | |
| 9 | Smoke test with test accounts; confirm disabled release gates are still disabled. | |
| 10 | Re-open to users. Monitor `/ready`, errors and the daily reconciliation for 72 hours. | |
| 11 | Keep the SQLite file **read-only for 30 days**; do not delete it. | |

## C. Rollback
- **Before step 10 (no new writes on PostgreSQL):** point the application back at the frozen SQLite file (unset `DATABASE_URL` in a non-production environment, or deploy the previous release configured for SQLite) and re-open. No data is lost.
- **After writes have resumed on PostgreSQL:** there is no automatic reverse export. Restore from the last application-level backup into a **new** database (see `BACKUP_AND_RESTORE.md`), replay payment events for the gap, and keep the failed database for investigation. This is why step 10 happens only after step 9 passes and the window is long enough to decide.

## D. Go / no-go checklist (all must be yes)
- [ ] CI PostgreSQL job green for this tag
- [ ] Rehearsal passed twice, restore drill passed
- [ ] Owner's written approval with tag and date
- [ ] Application database role cannot DDL or TRUNCATE
- [ ] Alerts configured and tested
- [ ] Additional application-level backup running
- [ ] Release gates unchanged (all disabled financial features still disabled)
- [ ] People on call during the window
