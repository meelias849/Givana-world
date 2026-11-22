'use strict';
const { assemble } = require('./assemble');

const ENV = process.env.GIVANA_ENV || 'sandbox';
const SECRET = process.env.GIVANA_TOKEN_SECRET;
if (!SECRET) { console.error('GIVANA_TOKEN_SECRET is required'); process.exit(1); }
async function main() {
  const { server } = await assemble({ env: ENV, dbPath: process.env.GIVANA_DB || './givana.db', secret: SECRET, storageDir: process.env.GIVANA_STORAGE_DIR, dataKey: process.env.GIVANA_DATA_KEY,
    publicUrl: process.env.GIVANA_PUBLIC_URL, origin: process.env.GIVANA_CORS_ORIGIN });
  server.listen(+process.env.PORT || 8787, () => console.log('givana-finance listening', ENV));
}
main().catch(e => { console.error(e); process.exit(1); });
