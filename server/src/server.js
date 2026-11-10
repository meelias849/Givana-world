'use strict';
const { createEngine } = require('./engine');
const { attachBenefits } = require('./benefits');
const { attachGiving } = require('./giving');
const { buildServer } = require('./app');
const M = require('./money');

const ENV = process.env.GIVANA_ENV || 'sandbox';
const SECRET = process.env.GIVANA_TOKEN_SECRET;
if (!SECRET) { console.error('GIVANA_TOKEN_SECRET is required'); process.exit(1); }
async function main() {
  const engine = await createEngine({ path: process.env.GIVANA_DB || './givana.db', env: ENV });
  const benefits = await attachBenefits(engine, { storageDir: process.env.GIVANA_STORAGE_DIR });   // production requires GIVANA_DATA_KEY

  const giving = await attachGiving(engine, { hashKey: process.env.GIVANA_DATA_KEY });   // inert until a SUPER_ADMIN enables giving_rule_enabled

  // Provider adapter: turn a verified provider payload into the engine's neutral event. Add Chapa/Telebirr/Stripe/PayPal here with their official verification.
  const adapters = {
    sandbox: body => ({ provider: 'SANDBOX', providerRef: body.ref, status: body.status, kind: body.kind, member: body.member, caseId: body.caseId,
      amountMinor: M.toMinor(body.amount), currency: body.currency, registrationComplete: body.registrationComplete, sandbox: true })
  };
  buildServer({ engine, benefits, giving, secret: SECRET, env: ENV, origin: process.env.GIVANA_CORS_ORIGIN || '', adapters })
    .listen(+process.env.PORT || 8787, () => console.log('givana-finance listening', ENV));
}
main().catch(e => { console.error(e); process.exit(1); });
