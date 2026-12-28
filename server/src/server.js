'use strict';
const { assemble } = require('./assemble');
const { makeMailer } = require('./mail');

const ENV = process.env.GIVANA_ENV || 'sandbox';
const SECRET = process.env.GIVANA_TOKEN_SECRET;
if (!SECRET) { console.error('GIVANA_TOKEN_SECRET is required'); process.exit(1); }
const { resolveDatabase } = require('./dbconfig');
async function main() {
  const dbc = resolveDatabase(process.env);   // throws (and the process exits) on a missing or unsafe production database setting
  console.log('database:', dbc.kind === 'postgres' ? dbc.masked : 'sqlite ' + dbc.path);
  await require('./autoMigrate')();           // opt-in: runs only when GIVANA_AUTO_MIGRATE=1
    const mailer = makeMailer() || undefined;
  console.log('mail:', mailer ? 'Resend configured' : 'not configured');
  const { server, engine, accounts, live, giftBox } = await assemble({ env: ENV, dbPath: dbc.path, databaseUrl: dbc.url, secret: SECRET, storageDir: process.env.GIVANA_STORAGE_DIR, dataKey: process.env.GIVANA_DATA_KEY,
    publicUrl: process.env.GIVANA_PUBLIC_URL, origin: process.env.GIVANA_CORS_ORIGIN, mailer,
    mfaKey: process.env.GIVANA_MFA_KEY, mfaEnforce: process.env.GIVANA_MFA_ENFORCE === '1' });
  server.listen(+process.env.PORT || 8787, () => console.log('givana-finance listening', ENV));
  // One-time bootstrap of the first Super Admin. Runs only when both variables are set; refuses if a Super Admin already exists. Remove the variables after the first successful start.
  if (process.env.GIVANA_BOOTSTRAP_EMAIL && process.env.GIVANA_BOOTSTRAP_PASSWORD) {
    try { const r = await accounts.bootstrapSuperAdmin({ email: process.env.GIVANA_BOOTSTRAP_EMAIL, password: process.env.GIVANA_BOOTSTRAP_PASSWORD }); console.log('bootstrap: Super Admin created, user id', r.userId); }
    catch (e) { console.log('bootstrap skipped:', e.code || e.message); }
  }
  // Automatic monthly reveal (owner confirmed 23 Nov): checked at start-up and every hour; a month is revealed once its 1st-of-next-month (UTC) has passed. Safe to repeat.
  const tick = () => engine.autoReveal().then(r => { if (r.revealed.length) console.log('auto-reveal', r.revealed.join(',')); }).catch(e => console.error('auto-reveal failed', e && e.message));
  tick(); setInterval(tick, 60 * 60 * 1000).unref();
  // Givana Live: Gift Boxes are opened, closed and paid by THIS timer (never by a phone or a browser); a stream nobody has touched for 15 minutes is ended. Both are safe to repeat.
  let ticking = false;   // never two ticks at once: a slow database would otherwise pile them up, each asking for a connection
  const liveTick = () => { if (ticking) return; ticking = true; giftBox.tick().then(() => live.tick()).catch(e => console.error('live tick failed', e && e.message)).finally(() => { ticking = false; }); };
  setInterval(liveTick, 5000).unref();
}
main().catch(e => { console.error(e); process.exit(1); });
