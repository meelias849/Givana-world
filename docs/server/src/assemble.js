'use strict';
const { createEngine } = require('./engine');
const { attachBenefits } = require('./benefits');
const { attachGiving } = require('./giving');
const { attachAccounts } = require('./accounts');
const { attachWallet } = require('./wallet');
const { attachReferrals } = require('./referrals');
const { attachPurchases } = require('./purchases');
const { attachTransfers } = require('./transfers');
const { attachBankRecon } = require('./bankrecon');
const { attachMarketplace } = require('./marketplace');
const { attachUnifiedWallet } = require('./unified');
const { attachShop } = require('./shop');
const { attachBeneficiaries } = require('./beneficiaries');
const { attachWithdrawals } = require('./withdrawals');
const { attachCampaigns } = require('./campaigns');
const { buildServer } = require('./app');
const M = require('./money');


// The one place that builds the whole application from its modules. The real server and the tests both use it, so a test can never run a different assembly from production.
// o: { env, dbPath, secret, storageDir, dataKey, publicUrl, origin, mailer, scryptN, clock }
async function assemble(o) {
    const ENV = o.env || 'sandbox';
  // Database: PostgreSQL when a connection string (or an injected handle) is given, otherwise SQLite. Production never falls back silently (see server.js).
  let handle = o.dbHandle;
  if (!handle && o.databaseUrl) { const { openPostgres } = require('./db-postgres'); handle = await openPostgres({ connectionString: o.databaseUrl, serialize: o.pgSerialize !== false }); }
  const engine = await createEngine({ path: o.dbPath, env: ENV, clock: o.clock, handle });
  const benefits = await attachBenefits(engine, { storageDir: o.storageDir });   // production requires GIVANA_DATA_KEY

  const giving = attachGiving(engine, { hashKey: o.dataKey });   // inert until a SUPER_ADMIN enables giving_rule_enabled

  // Accounts: email + password, verification, sessions, Member ID. Production requires a real mailer (set up your email provider and pass it here).
    const accounts = attachAccounts(engine, benefits, { exposeTokens: ENV === 'sandbox' && !o.mailer, mailer: o.mailer, scryptN: o.scryptN,
    mfaKey: o.mfaKey || o.dataKey || (ENV === 'production' ? null : o.secret), mfaEnforce: !!o.mfaEnforce });   // two-step sign-in for Admin and Super Admin; production always enforces it (key: GIVANA_MFA_KEY, else GIVANA_DATA_KEY)
  const wallet = attachWallet(engine);
  const beneficiaries = await attachBeneficiaries(engine);   // per-beneficiary restricted donation ledgers
  const withdrawals = await attachWithdrawals(engine, { storageDir: o.storageDir });   // withdrawal workflow; no real transfers are ever made by the software
  const campaigns = await attachCampaigns(engine, wallet);   // sponsor prepaid budgets, challenge bonuses, direct support
  const referrals = await attachReferrals(engine, wallet, { baseUrl: o.publicUrl || '' });   // tracking on; bonuses stay off until a Super Admin activates an approved policy
  const purchases = await attachPurchases(engine, wallet);   // point purchases: OFF until a Super Admin enables them
  const marketplace = await attachMarketplace(engine, wallet);   // marketplace sales and Network Points (from Givana's commission only): OFF until a Super Admin enables it
  const unified = await attachUnifiedWallet(engine, wallet);   // the one member-facing wallet: a read model over the separate point ledgers
  const shop = await attachShop(engine);   // the member's view of the points shop (spending stays in engine.redeem)
  const bankRecon = await attachBankRecon(engine);   // Finance records bank statements and bank-to-bank movements; the system checks them against the ledger
  const transfers = await attachTransfers(engine, wallet, accounts);   // member-to-member transfers of purchased points: OFF until a Super Admin enables them

  // Provider adapter: turn a verified provider payload into the engine's neutral event. Add Chapa/Telebirr/Stripe/PayPal here with their official verification.
  const adapters = ENV === 'production' ? {} : {   // the sandbox provider does not exist in production; real providers are added here with their own verification
    sandbox: body => ({ provider: 'SANDBOX', providerRef: body.ref, status: body.status, kind: body.kind, intentRef: body.intentRef, member: body.member, sponsor: body.sponsor, productRef: body.productRef, caseId: body.caseId,
      amountMinor: M.toMinor(body.amount), currency: body.currency, providerFeeMinor: body.providerFee == null ? undefined : M.toMinor(body.providerFee), settlementMinor: body.settlement == null ? undefined : M.toMinor(body.settlement),
      fx: body.fx ? { rate: body.fx.rate, rateTsMs: body.fx.rateTsMs, settlementEtbMinor: body.fx.settlementEtb == null ? undefined : M.toMinor(body.fx.settlementEtb), feeCurrency: body.fx.feeCurrency } : undefined, registrationComplete: body.registrationComplete, sandbox: true })
  };
  const server = buildServer({ engine, benefits, giving, accounts, referrals, purchases, transfers, marketplace, unified, shop, bankRecon, beneficiaries, withdrawals, campaigns, wallet, secret: o.secret, env: ENV, origin: o.origin || '', adapters })
  return { server, engine, benefits, giving, accounts, referrals, purchases, transfers, marketplace, unified, shop, bankRecon, beneficiaries, withdrawals, campaigns, wallet };
}
module.exports = { assemble };
