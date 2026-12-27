BEGIN;
CREATE TABLE treasury_accounts (id TEXT PRIMARY KEY, grp TEXT NOT NULL CHECK (grp IN ('STANDARD','REWARD_ACCOUNT','EDIR_BADGE','RESTRICTED','SPONSOR')), bank TEXT NOT NULL, branch TEXT NOT NULL, last4 TEXT NOT NULL, opening_minor BIGINT NOT NULL CHECK (opening_minor >= 0), created_by TEXT NOT NULL, created_ms BIGINT NOT NULL);
CREATE TABLE treasury_moves (id TEXT PRIMARY KEY, from_id TEXT NOT NULL REFERENCES treasury_accounts(id), to_id TEXT REFERENCES treasury_accounts(id), amount_minor BIGINT NOT NULL CHECK (amount_minor > 0), bank_ref TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED')), created_by TEXT NOT NULL, decided_by TEXT, created_ms BIGINT NOT NULL);
COMMIT;
