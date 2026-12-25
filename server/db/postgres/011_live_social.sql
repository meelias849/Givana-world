BEGIN;
CREATE TABLE live_likes (stream TEXT NOT NULL REFERENCES live_streams(id), member TEXT NOT NULL REFERENCES members(member), taps BIGINT NOT NULL CHECK (taps > 0), PRIMARY KEY (stream, member));
CREATE TABLE live_follows (follower TEXT NOT NULL REFERENCES members(member), host TEXT NOT NULL REFERENCES members(member), created_ms BIGINT NOT NULL, PRIMARY KEY (follower, host));
COMMIT;
