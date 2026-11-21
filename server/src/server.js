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
const { attachBeneficiaries } = require('./beneficiaries');
const { attachWithdrawals } = require('./withdrawals');
const { attachCampaigns } = require('./campaigns');
const { buildServer } = require('./app');
const M = require('./money');

const ENV = process.env.GIVANA_ENV || 'sandbox';
const SECRET = process.env.GIVANA_TOKEN_SECRET;
if (!SECRET) { console.error('GIVANA_TOKEN_SECRET is required'); process.exit(1); }
async function main() {
  const engine = await createEngine({ path: process.env.GIVANA_DB || './givana.db', env: ENV });
  const benefits = await attachBenefits(engine, { storageDir: process.env.GIVANA_STORAGE_DIR });   // production requires GIVANA_DATA_KEY

  const giving = attachGiving(engine, { hashKey: process.env.GIVANA_DATA_KEY });   // inert until a SUPER_ADMIN enables giving_rule_enabled

  // Accounts: email + password, verification, sessions, Member ID. Production requires a real mailer (set up your email provider and pass it here).
  const accounts = attachAccounts(engine, benefits, { exposeTokens: ENV === 'sandbox' });

  const wallet = attachWallet(engine);
  const beneficiaries = await attachBeneficiaries(engine);   // per-beneficiary restricted donation ledgers
  const withdrawals = await attachWithdrawals(engine, { storageDir: process.env.GIVANA_STORAGE_DIR });   // withdrawal workflow; no real transfers are ever made by the software
  const campaigns = await attachCampaigns(engine, wallet);   // sponsor prepaid budgets, challenge bonuses, direct support
  const referrals = await attachReferrals(engine, wallet, { baseUrl: process.env.GIVANA_PUBLIC_URL || '' });   // tracking on; bonuses stay off until a Super Admin activates an approved policy
  const purchases = await attachPurchases(engine, wallet);   // point purchases: OFF until a Super Admin enables them
  const marketplace = await attachMarketplace(engine, wallet);   // marketplace sales and Network Points (from Givana's commission only): OFF until a Super Admin enables it
  const bankRecon = await attachBankRecon(engine);   // Finance records bank statements and bank-to-bank movements; the system checks them against the ledger
  const transfers = await attachTransfers(engine, wallet, accounts);   // member-to-member transfers of purchased points: OFF until a Super Admin enables them

  // Provider adapter: turn a verified provider payload into the engine's neutral event. Add Chapa/Telebirr/Stripe/PayPal here with their official verification.
  const adapters = ENV === 'production' ? {} : {   // the sandbox provider does not exist in production; real providers are added here with their own verification
    sandbox: body => ({ provider: 'SANDBOX', providerRef: body.ref, status: body.status, kind: body.kind, intentRef: body.intentRef, member: body.member, sponsor: body.sponsor, productRef: body.productRef, caseId: body.caseId,
      amountMinor: M.toMinor(body.amount), currency: body.currency, providerFeeMinor: body.providerFee == null ? undefined : M.toMinor(body.providerFee), settlementMinor: body.settlement == null ? undefined : M.toMinor(body.settlement),
      fx: body.fx ? { rate: body.fx.rate, rateTsMs: body.fx.rateTsMs, settlementEtbMinor: body.fx.settlementEtb == null ? undefined : M.toMinor(body.fx.settlementEtb), feeCurrency: body.fx.feeCurrency } : undefined, registrationComplete: body.registrationComplete, sandbox: true })
  };
  buildServer({ engine, benefits, giving, accounts, referrals, purchases, transfers, marketplace, bankRecon, beneficiaries, withdrawals, campaigns, wallet, secret: SECRET, env: ENV, origin: process.env.GIVANA_CORS_ORIGIN || '', adapters })
    .listen(+process.env.PORT || 8787, () => console.log('givana-finance listening', ENV));
}
main().catch(e => { console.error(e); process.exit(1); });
