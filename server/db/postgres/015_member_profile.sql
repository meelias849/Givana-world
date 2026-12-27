BEGIN;
CREATE TABLE member_profile (member TEXT PRIMARY KEY REFERENCES members(member), country TEXT NOT NULL, full_name TEXT, phone TEXT, city TEXT, photo TEXT, skipped_ms BIGINT, gated BIGINT NOT NULL);
COMMIT;
