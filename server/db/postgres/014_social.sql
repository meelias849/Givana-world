BEGIN;
CREATE TABLE live_saved (member TEXT NOT NULL REFERENCES members(member), stream TEXT NOT NULL REFERENCES live_streams(id), PRIMARY KEY (member, stream));
CREATE TABLE dm_messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES members(member), recipient TEXT NOT NULL REFERENCES members(member), body TEXT NOT NULL, created_ms BIGINT NOT NULL, read_ms BIGINT);
CREATE TABLE dm_blocks (member TEXT NOT NULL REFERENCES members(member), blocked TEXT NOT NULL REFERENCES members(member), PRIMARY KEY (member, blocked));
COMMIT;
