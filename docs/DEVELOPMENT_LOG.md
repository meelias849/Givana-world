# Givana development log

## Phase A: safety baseline and accounting foundation (15 Nov 2026)

**Completed and verified (163 tests pass on SQLite; not run on PostgreSQL)**
- S1: corrected `.env.example` (it listed a variable the server does not read); refreshed PostgreSQL migration notes; release gates for purchased points, giving payouts, referral bonus and campaigns (enforced in production); decision log.
- S2: account registry (13 seeded ledger accounts, fail-closed), locked-balance rows with overdraft refusal, immutable finance transaction headers (type, source, destination, amount), bank accounts (last 4 digits only), home bank per ledger account, versioned and audited rate rules with owner invariants (registration 100% Standard, commission 50/50, 1 point = 1 ETB), admin routes, extra reconcile checks.

**Files changed:** `src/foundation.js` (new), `src/engine.js` (posting path, reconcile, one config key), `src/purchases.js` (release gate), `src/app.js` (routes, error codes), `test/foundation.test.js` (new, 11 tests), `package.json`, `db/postgres/001_schema.sql` (regenerated: 58 tables, 47 triggers, 14 indexes), `.env.example`, `docs/*`.

**Database changes (additive only):** bank_accounts, ledger_accounts, ledger_balances, finance_transactions, allocation_rules, rule_approvals, rate_change_log, release_gates, index ix_ledger_event. No existing table altered; no posted row touched. Existing ledger rows are backfilled into headers and balances on start (tested).

**Known issues and limits**
- Registration still posts the legacy 90/10 split and the 10-point reward until S4. The new rule infrastructure exists but the engine does not read it yet.
- Purchased Points module is the earlier version (fee to Standard); it stays disabled and is rebuilt in S11.
- PostgreSQL adapter (S3) blocked: no PostgreSQL server or driver available here.
- No real payment provider integrated; only the sandbox adapter.

**External dependencies:** PostgreSQL 15+ instance and `pg` driver; payment-provider merchant accounts and credentials (Chapa, Telebirr, PayPal, cards); bank accounts and statements for reconciliation; email provider.

**Next:** S4 (registration and monthly corrections reading the rule versions), S5 provider fees, S6 FX, then S7 referral funding.
