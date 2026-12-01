# Rollback
- Return code to a known state: `git checkout baseline-2026-11-08` (as received), `giving-server-v1`, `giving-web-v1` or `postgres-groundwork-v1`. History is never rewritten.
- Protected backups: `backups/` (checksums in SHA256SUMS; verify with `cd backups && sha256sum -c SHA256SUMS`). Never edited or deleted; add new files only.
- Turn the 30% rule off without code changes: set config `giving_rule_enabled=false` (new reveals credit spendable points again; existing pending rewards stay pending).
- Database: SQLite file is untouched by every tool here; PostgreSQL cut-over rollback is in POSTGRES_MIGRATION.md.
