'use strict';
// Builds a throw-away engine (engine + benefits + giving) so we read the REAL schema, never a hand-copied one.
const { createEngine } = require('../src/engine');
const { attachBenefits } = require('../src/benefits');
const { attachGiving } = require('../src/giving');
const { attachAccounts } = require('../src/accounts');
const { attachWallet } = require('../src/wallet');
const { attachReferrals } = require('../src/referrals');
const { attachPurchases } = require('../src/purchases');
const { attachBeneficiaries } = require('../src/beneficiaries');
const { attachWithdrawals } = require('../src/withdrawals');
const { attachCampaigns } = require('../src/campaigns');
const { attachTransfers } = require('../src/transfers');
const { attachBankRecon } = require('../src/bankrecon');
const { attachMarketplace } = require('../src/marketplace');
async function liveSchema(path = ':memory:') {
  const e = await createEngine({ path });
  await attachBenefits(e, {}); attachGiving(e, { hashKey: 'schema-only' }); attachAccounts(e, null, {}); { const w = attachWallet(e); await attachReferrals(e, w, {}); await attachPurchases(e, w); }
  await attachBeneficiaries(e); await attachWithdrawals(e, {}); await attachCampaigns(e, attachWallet(e));
  await attachTransfers(e, attachWallet(e), null); await attachBankRecon(e); await attachMarketplace(e, attachWallet(e));
  return { e, rows: await e.all("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY rowid") };
}
module.exports = { liveSchema };
