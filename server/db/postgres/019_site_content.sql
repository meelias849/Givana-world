-- Blog and member-benefit entries written by staff. Additive only.
BEGIN;
CREATE TABLE site_content (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, image TEXT NOT NULL, created_ms BIGINT NOT NULL);
COMMIT;
