# Change log
## 2026-11-08
- `baseline-2026-11-08`: files exactly as received. Server 72 tests pass. Protected copies in `backups/` with SHA256SUMS; a commit hook blocks changes to existing backups.
- `giving-server-v1`: 30% Mandatory Giving module (off by default). New: server/src/giving.js, server/test/giving.test.js. Edited: server/src/engine.js (hooks, 3 config flags, 2 accounts), app.js (routes), server.js, package.json, README.md. 102 tests pass.
- `giving-web-v1`: web/givana.html gains the member "Monthly reward: your decision" panel (+41 lines). Original kept in backups/.
- `postgres-groundwork-v1`: server/tools (schema generator, exporter), server/db/postgres/001_schema.sql, server/test/migration.test.js, docs. 105 tests pass. No engine logic changed.
