BEGIN;
CREATE TABLE live_ad_campaigns (id TEXT PRIMARY KEY, sponsor TEXT NOT NULL, body TEXT NOT NULL, price_cents BIGINT NOT NULL CHECK (price_cents > 0), budget_cents BIGINT NOT NULL CHECK (budget_cents > 0), min_followers BIGINT NOT NULL, funding_ref TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL, created_ms BIGINT NOT NULL);
CREATE TABLE live_ad_beneficiary (one BIGINT PRIMARY KEY CHECK (one = 1), ref TEXT NOT NULL, set_by TEXT NOT NULL, set_ms BIGINT NOT NULL);
CREATE TABLE live_ad_optin (member TEXT PRIMARY KEY REFERENCES members(member));
CREATE TABLE live_ad_runs (stream TEXT PRIMARY KEY REFERENCES live_streams(id), campaign TEXT NOT NULL REFERENCES live_ad_campaigns(id), price_cents BIGINT NOT NULL, status TEXT NOT NULL CHECK (status IN ('RESERVED','EARNED','VOID')), created_ms BIGINT NOT NULL);
CREATE TABLE live_ad_earnings (stream TEXT NOT NULL REFERENCES live_streams(id), role TEXT NOT NULL CHECK (role IN ('HOST','GUEST','CHOSEN')), payee TEXT NOT NULL, cents BIGINT NOT NULL CHECK (cents >= 0), PRIMARY KEY (stream, role, payee));
COMMIT;
