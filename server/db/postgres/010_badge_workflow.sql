-- Durable encrypted evidence and application stages. Additive only.
BEGIN;
CREATE TABLE evidence_blobs (
  id TEXT PRIMARY KEY, data TEXT NOT NULL
);
ALTER TABLE honor_applications ADD COLUMN IF NOT EXISTS stage TEXT;
COMMIT;
