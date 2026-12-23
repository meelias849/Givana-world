-- Trees planted per achievement. Rollback: ALTER TABLE achievements DROP COLUMN quantity;
BEGIN;
ALTER TABLE achievements ADD COLUMN IF NOT EXISTS quantity BIGINT NOT NULL DEFAULT 1;
COMMIT;
