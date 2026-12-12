-- Two-step sign-in for Admin and Super Admin (added after 001_schema.sql was applied; 001 is never edited).
-- One row per staff user: the authenticator secret (encrypted by the application, never readable from the database alone),
-- the last used time step (a code works once), and the SHA-256 hashes of the unused recovery codes.
-- After applying this, run tools/pg-grant-app-role.js again so the application role gets privileges on the new table.
BEGIN;

CREATE TABLE user_mfa (
  user_id BIGINT PRIMARY KEY REFERENCES users(id),
  secret_enc TEXT NOT NULL,
  enabled_ms BIGINT,
  last_step BIGINT NOT NULL DEFAULT 0,
  recovery_json TEXT NOT NULL DEFAULT '[]',
  created_ms BIGINT NOT NULL
);

COMMIT;
