'use strict';
// A fake node-postgres pool for testing the adapter's own logic (SQL rewriting, parameter checks, transaction handling, release of clients) WITHOUT a server.
// It proves nothing about PostgreSQL itself: the live tests in pg-live.test.js do that and only run when TEST_DATABASE_URL is set.
function fakePool({ idTables = ['ledger', 'users'], tables = ['config'], handler } = {}) {
  const log = []; let clientSeq = 0, open = 0;
  const base = (id, text, params) => {
    log.push({ client: id, text, params });
    if (handler) { const r = handler(text, params, id); if (r !== undefined) { if (r instanceof Error) throw r; return r; } }
    if (/information_schema\.columns/.test(text)) return { rows: idTables.map(t => ({ table_name: t })) };
    if (/information_schema\.tables/.test(text)) return { rows: tables.map(t => ({ table_name: t })) };
    if (/RETURNING id/i.test(text)) return { rows: [{ id: '42' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  };
  const pool = {
    log, get open() { return open; },
    async query(text, params) { return base('pool', text, params); },
    async connect() { const id = 'c' + (++clientSeq); open++; let released = false;
      return { id, async query(text, params) { return base(id, text, params); }, release(destroy) { if (released) throw new Error('released twice'); released = true; open--; log.push({ client: id, release: destroy ? 'destroy' : 'ok' }); } }; },
    on() {}, async end() {}
  };
  return pool;
}
module.exports = { fakePool };
