'use strict';
// Portable SQL (SQLite now; the same tables map directly to PostgreSQL).
// ledger, points and audit are APPEND-ONLY, enforced by triggers.
exports.SCHEMA = `
CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL, provider_ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('REGISTRATION','MONTHLY','SPONSOR','SUPPORT','HELP_DONATION')),
  member TEXT, case_id TEXT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0), currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('VERIFIED','REVERSED')),
  sandbox INTEGER NOT NULL DEFAULT 0,
  verified_ms INTEGER NOT NULL, period TEXT NOT NULL,
  UNIQUE (provider, provider_ref)
);
CREATE TABLE IF NOT EXISTS payment_events_rejected (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, provider TEXT, provider_ref TEXT, status TEXT, reason TEXT
);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL,
  event TEXT NOT NULL, type TEXT NOT NULL, account TEXT NOT NULL,
  amount_minor INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'ETB',
  member TEXT, payment_id INTEGER, period TEXT, actor TEXT, meta TEXT
);
CREATE INDEX IF NOT EXISTS ix_ledger_acct ON ledger(account, period);
CREATE INDEX IF NOT EXISTS ix_ledger_pay ON ledger(payment_id);
CREATE TABLE IF NOT EXISTS points (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL,
  member TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('AF','RESERVE')),
  amount INTEGER NOT NULL, type TEXT NOT NULL, ref TEXT, payment_id INTEGER, period TEXT,
  idem_key TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS ix_points_member ON points(member, source);
CREATE TABLE IF NOT EXISTS pending_rewards (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_ms INTEGER NOT NULL,
  member TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL CHECK (points > 0),
  payment_id INTEGER, idem_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('PENDING','ISSUED','CANCELLED')), issued_ms INTEGER
);
CREATE TABLE IF NOT EXISTS periods (
  period TEXT PRIMARY KEY, revealed_ms INTEGER NOT NULL, budget_minor INTEGER NOT NULL,
  distributed_minor INTEGER NOT NULL, remainder_minor INTEGER NOT NULL, members INTEGER NOT NULL, total_weight INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS period_results (
  period TEXT NOT NULL, member TEXT NOT NULL, pos INTEGER NOT NULL, level TEXT NOT NULL,
  weight INTEGER NOT NULL, points INTEGER NOT NULL, PRIMARY KEY (period, member)
);
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, price_points INTEGER NOT NULL CHECK (price_points > 0),
  stock INTEGER NOT NULL CHECK (stock >= 0), fulfiller TEXT NOT NULL DEFAULT 'GIVANA'
);
CREATE TABLE IF NOT EXISTS redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, member TEXT NOT NULL, product_id TEXT NOT NULL,
  points INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('CONFIRMED','CANCELLED')),
  fulfillment TEXT NOT NULL DEFAULT 'PENDING', idem_key TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, actor TEXT, action TEXT NOT NULL, ref TEXT, meta TEXT
);
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT,'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT,'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS points_no_update BEFORE UPDATE ON points BEGIN SELECT RAISE(ABORT,'points ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS points_no_delete BEFORE DELETE ON points BEGIN SELECT RAISE(ABORT,'points ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT,'audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT,'audit is append-only'); END;
`;
