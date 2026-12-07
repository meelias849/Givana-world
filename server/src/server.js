'use strict';
const { assemble } = require('./assemble');

const ENV = process.env.GIVANA_ENV || 'sandbox';
const SECRET = process.env.GIVANA_TOKEN_SECRET;
if (!SECRET) { console.error('GIVANA_TOKEN_SECRET is required'); process.exit(1); }
const { resolveDatabase } = require('./dbconfig');
async function main() {
  const dbc = resolveDatabase(process.env);   // throws (and the process exits) on a missing or unsafe production database setting
  console.log('database:', dbc.kind === 'postgres' ? dbc.masked : 'sqlite ' + dbc.path);
  await require('./autoMigrate')();           // opt-in: runs only when GIVANA_AUTO_MIGRATE=1
  const { server, engine } = await assemble({ env: ENV, dbPath: dbc.path, databaseUrl: dbc.url, secret: SECRET, storageDir: process.env.GIVANA_STORAGE_DIR, dataKey: process.env.GIVANA_DATA_KEY,
    publicUrl: process.env.GIVANA_PUBLIC_URL, origin: process.env.GIVANA_CORS_ORIGIN });
  server.listen(+process.env.PORT || 8787, () => console.log('givana-finance listening', ENV));
  // Automatic monthly reveal (owner confirmed 23 Nov): checked at start-up and every hour; a month is revealed once its 1st-of-next-month (UTC) has passed. Safe to repeat.
  const tick = () => engine.autoReveal().then(r => { if (r.revealed.length) console.log('auto-reveal', r.revealed.join(',')); }).catch(e => console.error('auto-reveal failed', e && e.message));
  tick(); setInterval(tick, 60 * 60 * 1000).unref();
}
main().catch(e => { console.error(e); process.exit(1); });
