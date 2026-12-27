BEGIN;
CREATE TABLE treasury_numbers (account_id TEXT PRIMARY KEY REFERENCES treasury_accounts(id), number TEXT NOT NULL);
CREATE TABLE treasury_banks (name TEXT PRIMARY KEY);
CREATE TABLE live_ad_points (member TEXT PRIMARY KEY REFERENCES members(member), points BIGINT NOT NULL);
COMMIT;
