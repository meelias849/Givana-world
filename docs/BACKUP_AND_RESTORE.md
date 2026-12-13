# Built-in encrypted backup (Super Admin) — added December 2026

AletCloud's Solo plan has no database backups, so Givana can take its own. **This does not replace the provider's backups on a paid plan; it complements them.**

## Take a backup
1. Sign in as Super Admin (with two-step sign-in). Under "Server account" the card **Database backup** appears.
2. Type your password, then a **backup passphrase** (at least 14 characters, different from your password) twice, and press **Download backup**.
3. The browser saves one file, `givana-backup-YYYYMMDD-HHMM.gvb`, and the page shows its size, row count and SHA-256.
4. Store the **file** and the **passphrase** in two different safe places **outside AletCloud** (for example the file on an external drive or a second cloud, the passphrase in a password manager and on paper). Without the passphrase the file can never be opened; nobody, including Givana, can recover it.
- At most 3 finished downloads per hour; wrong tries are limited too. Every backup is written to the audit log (time, size, SHA-256, who), never the passphrase.
- The file is encrypted (AES-256-GCM, key from the passphrase with scrypt) and tamper-evident: a single changed byte makes it refuse to open.
- It contains every table (members, ledger, points, audit, rules). It does **not** contain uploaded evidence files, the server's secret keys, or the environment variables; keep those backed up separately (`GIVANA_DATA_KEY` above all).
- How often: before every deployment that changes the database, before any migration, and at least weekly once real money flows. A scheduled automatic backup needs the paid AletCloud plan or a server-side job and is not built yet.

## Check a backup without any database (do this after every download)
On a computer with Node 22 and this repository (no database or internet needed):
```
GIVANA_BACKUP_PASSPHRASE='your passphrase' node server/tools/verify-backup.js givana-backup-20261213-0930.gvb
```
It must print `OK: the passphrase is right and the file is intact`, the date, the tables and rows, and `Money ledger sum (must be 0): 0`. A wrong passphrase or a damaged file prints `FAILED`.

## Restore drill (PostgreSQL) — do this once before real money, then every few months
A backup that was never restored is not a backup. Restore into a **new, empty** database, never the live one.
1. Create a second, empty PostgreSQL database (a new database on AletCloud, or a local PostgreSQL).
2. Apply the schema to it: `DATABASE_URL=<new database url> node server/tools/pg-apply-schema.js`.
3. Restore: `GIVANA_BACKUP_FILE=givana-backup-….gvb GIVANA_BACKUP_PASSPHRASE='…' DATABASE_URL=<new database url> node server/tools/restore-backup.js`.
4. It must end with `RESTORED AND VERIFIED: N rows in M tables; every table matches the backup. Ledger sum: 0.` (it re-reads the new database and compares every table's row count and digest). It refuses a database that already holds data.
5. Start the application against the restored database (a separate test deployment) and open **Admin → Reconcile**: all checks must be green; sign in as a member and see the same balance.
SQLite (development): `GIVANA_DB=./restored.db` instead of `DATABASE_URL`; the same tool creates the empty schema.

**Honest status:** the backup, the verification and the restore are tested end to end on SQLite (including through the real page and the command-line tools). The PostgreSQL restore uses the same code through the PostgreSQL adapter but has **not been run against a real PostgreSQL server yet**; the drill above is exactly that test, so do it before relying on this.

---

# Backup and restore (PostgreSQL)

**Status:** procedure only. Nothing here has been run against AletCloud or any real data. The commands are standard PostgreSQL tools; **test them in staging before trusting them.**

## 1. Why the provider's daily backup is not enough
A daily backup means that, after a failure, up to **24 hours of financial records can be lost** (payments, ledger postings, reward decisions, audit entries). For a ledger that members rely on this is too long. Also unknown (**VERIFY with AletCloud**): whether point-in-time recovery (continuous WAL archiving) exists on the cheapest plan, how long backups are kept, whether backups are stored in a different failure domain, how a restore is done and how long it takes, and whether backups can be exported out of the provider.

| Layer | What it gives | Recovery point (RPO) |
|---|---|---|
| Provider daily backup | whole database as of once a day | up to 24 h (unless the plan has point-in-time recovery: **VERIFY**) |
| **Application-level logical backup (recommended)** | `pg_dump` to a separate encrypted bucket, every 6 hours in staging and every hour once real money moves | 1 to 6 h |
| **Event replay (already built)** | every payment event is stored by provider reference; a restored database can be topped up by re-reading the payment provider's records for the gap, and duplicates are ignored (idempotent) | closes the gap for payments |
| Bank statements | the external truth that the settlement and bank-reconciliation screens compare with | not a backup, but detects any loss |

Do not describe the recovery point as zero. Say: "up to the time of the last application-level backup, plus payments recovered by replay".

## 2. Application-level backup (recommended design)
1. A scheduled job (not on the web server) runs, with a **read-only** database role:
   `pg_dump --format=custom --no-owner --file=givana-YYYYMMDD-HHMM.dump "$BACKUP_DATABASE_URL"`
2. Encrypt it before upload (for example `age` or `gpg` with a key kept off the platform), compute `sha256sum`, and upload both to an S3-compatible bucket **in a different account or credentials from the application**, private, with versioning and, if offered, object lock (cannot be deleted for N days). **VERIFY** which of these AletCloud storage supports.
3. Keep: hourly for 2 days, daily for 35 days, monthly for 12 months (adjust to law and cost; legal retention rules for financial records must be confirmed by the owner's advisers).
4. Alert if no new backup appears within twice the interval.
5. **Back up `GIVANA_DATA_KEY` separately** (a password manager or sealed offline copy). Without it, encrypted fields and evidence in a restored database are unreadable.
6. Back up the evidence files bucket separately; the database dump does not contain file contents.

## 3. Restore procedure (always into a NEW database)
1. Stop writes (maintenance mode or stop the application).
2. Create a new empty PostgreSQL database and the roles from the deployment guide.
3. Verify the backup: `sha256sum -c`, decrypt.
4. `pg_restore --no-owner --dbname="$NEW_DATABASE_URL" givana-....dump` (the dump already contains the tables, triggers and data; do **not** also run the migration tool on it, which would refuse a database that has tables and no migration record, and that is the correct behaviour).
5. Check: `SELECT COUNT(*)` of `payments`, `ledger`, `points`, `audit` against the manifest saved with the backup; `SELECT SUM(amount_minor) FROM ledger WHERE type='ALLOCATION'` must be **0**; start the application against the new database and call `/admin/reconcile` — `ok` must be `true`.
6. Close the gap: re-read the payment provider's events since the backup time and submit them; duplicates are ignored by provider reference. Compare the settlement screen with the bank statements.
7. Switch `DATABASE_URL` to the new database, resume writes, keep the damaged database untouched for investigation.
8. Record what happened, the recovery point actually achieved and the time taken.

## 4. Restore drill
Run the whole procedure in staging at least once before any real money, then every quarter, and after any major change. A backup that has never been restored is not a backup.

## 5. What this repository can and cannot do today
- Can: the schema, the idempotent payment path, the reconciliation check and the SQLite export tool (`tools/export-sqlite.js`) that verifies counts and ledger sums.
- Cannot yet: the backup job and bucket do not exist; no restore has been rehearsed on PostgreSQL. These are required before production.
