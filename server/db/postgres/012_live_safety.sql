BEGIN;
CREATE TABLE live_holds (stream TEXT PRIMARY KEY REFERENCES live_streams(id), held_ms BIGINT NOT NULL, released_ms BIGINT, decision TEXT);
CREATE TABLE live_sanctions (member TEXT NOT NULL REFERENCES members(member), stream TEXT NOT NULL REFERENCES live_streams(id), action TEXT NOT NULL, until_ms BIGINT, decided_by TEXT NOT NULL, created_ms BIGINT NOT NULL, PRIMARY KEY (member, stream));
CREATE TABLE live_recording (stream TEXT PRIMARY KEY REFERENCES live_streams(id));
COMMIT;
