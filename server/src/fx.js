'use strict';
// S5 + S6: provider fee capture, settlement records and provider-supplied foreign exchange.
// Rules (owner specification, Parts 1, 2 and 4):
//  * Only the seven approved currencies besides ETB. Never an invented, typed or "today's" rate: the rate and/or the ETB settlement must come
//    from the verified provider event. Historical records are immutable and are never recalculated.
//  * The payer bears the provider's fee. The books record the intended amount; gross paid, fee and net settlement are stored separately.
//  * Any mismatch or missing data means RECONCILIATION_REQUIRED: nothing is booked, nothing is silently approved or altered.
const M = require('./money');
const CURRENCIES = ['USD', 'EUR', 'GBP', 'CNY', 'AED', 'CAD', 'SAR'];
const NOMINAL_MINOR = { REGISTRATION: 500, MONTHLY: 500 };   // international registration and monthly contribution are exactly 5 units of the chosen currency
const SCHEMA = `
CREATE TABLE IF NOT EXISTS payment_settlements (
  id INTEGER PRIMARY KEY AUTOINCREMENT, payment_id INTEGER NOT NULL UNIQUE REFERENCES payments(id),
  provider TEXT NOT NULL, provider_ref TEXT NOT NULL, currency TEXT NOT NULL,
  gross_paid_minor INTEGER, provider_fee_minor INTEGER NOT NULL DEFAULT 0, fee_currency TEXT,
  net_settlement_minor INTEGER NOT NULL, settled_ms INTEGER NOT NULL,
  recon_status TEXT NOT NULL CHECK (recon_status IN ('MATCHED','RECONCILIATION_REQUIRED')), created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fx_exchange_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT, payment_id INTEGER NOT NULL UNIQUE REFERENCES payments(id),
  provider TEXT NOT NULL, provider_ref TEXT NOT NULL,
  original_currency TEXT NOT NULL, original_amount_minor INTEGER NOT NULL,
  provider_rate TEXT, rate_ts_ms INTEGER, etb_equivalent_minor INTEGER, provider_settlement_etb_minor INTEGER,
  booked_etb_minor INTEGER NOT NULL, provider_fee_minor INTEGER NOT NULL DEFAULT 0, fee_currency TEXT,
  tx_ts_ms INTEGER NOT NULL, recon_status TEXT NOT NULL CHECK (recon_status IN ('MATCHED','RECONCILIATION_REQUIRED')), created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reconciliation_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, provider_ref TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT,
  payload TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('OPEN','RESOLVED')), created_ms INTEGER NOT NULL,
  resolved_by TEXT, resolved_ms INTEGER, resolution_note TEXT, UNIQUE (provider, provider_ref)
);
CREATE TRIGGER IF NOT EXISTS settle_no_update BEFORE UPDATE ON payment_settlements BEGIN SELECT RAISE(ABORT,'settlement records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS settle_no_delete BEFORE DELETE ON payment_settlements BEGIN SELECT RAISE(ABORT,'settlement records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS fx_no_update BEFORE UPDATE ON fx_exchange_records BEGIN SELECT RAISE(ABORT,'fx records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS fx_no_delete BEFORE DELETE ON fx_exchange_records BEGIN SELECT RAISE(ABORT,'fx records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS recon_no_delete BEFORE DELETE ON reconciliation_cases BEGIN SELECT RAISE(ABORT,'reconciliation cases are never deleted'); END;
`;
const RATE_SCALE = 100000000n;
// "57.1234" -> 5712340000n (8 decimals). Rejects anything that is not a plain positive decimal string (no floats, no exponents).
function parseRate(r) {
  if (typeof r !== 'string' || !/^\d{1,6}(\.\d{1,8})?$/.test(r)) return null;
  const [i, f = ''] = r.split('.'); const v = BigInt(i) * RATE_SCALE + BigInt((f + '00000000').slice(0, 8));
  return v > 0n ? v : null;
}
const etbFrom = (originalMinor, rate) => Number((BigInt(originalMinor) * rate + RATE_SCALE / 2n) / RATE_SCALE);   // round half up, in ETB cents
const isInt = v => Number.isSafeInteger(v) && v >= 0;

// Pure: decide what amount may be booked from a verified event, or why it must be held for Finance.
function resolve(e) {
  const fee = e.providerFeeMinor == null ? 0 : e.providerFeeMinor;
  if (!isInt(fee)) return { hold: 'BAD_PROVIDER_FEE' };
  if (e.currency === 'ETB') {
    // Local payment: the payer pays amount + fee, the provider settles the amount. A settlement figure that differs from the intended amount is a mismatch.
    if (e.settlementMinor != null && e.settlementMinor !== e.amountMinor) return { hold: 'SETTLEMENT_MISMATCH', detail: { expected: e.amountMinor, settled: e.settlementMinor } };
    return { bookedMinor: e.amountMinor, fee, feeCurrency: fee ? 'ETB' : null, grossPaid: e.amountMinor + fee, settlement: e.settlementMinor == null ? e.amountMinor : e.settlementMinor, fx: null };
  }
  if (!CURRENCIES.includes(e.currency)) return { reject: 'CURRENCY_NOT_SUPPORTED' };
  if (NOMINAL_MINOR[e.kind] != null && e.amountMinor !== NOMINAL_MINOR[e.kind]) return { reject: 'NOMINAL_AMOUNT_MISMATCH' };
  const x = e.fx || {};
  const rate = x.rate == null ? null : parseRate(x.rate);
  if (x.rate != null && rate === null) return { hold: 'BAD_PROVIDER_RATE' };
  if (x.settlementEtbMinor != null && !(Number.isSafeInteger(x.settlementEtbMinor) && x.settlementEtbMinor > 0)) return { hold: 'BAD_PROVIDER_SETTLEMENT' };
  if (rate !== null && !Number.isSafeInteger(x.rateTsMs)) return { hold: 'RATE_TIMESTAMP_MISSING' };
  if (rate === null && x.settlementEtbMinor == null) return { hold: 'FX_DATA_MISSING', detail: 'the provider returned neither a verifiable rate nor an ETB settlement amount' };
  const computed = rate === null ? null : etbFrom(e.amountMinor, rate);
  if (computed !== null && x.settlementEtbMinor != null && computed !== x.settlementEtbMinor) return { hold: 'FX_MISMATCH', detail: { computed, settled: x.settlementEtbMinor } };
  const booked = x.settlementEtbMinor != null ? x.settlementEtbMinor : computed;   // an authoritative ETB settlement is kept as the actual figure
  const sameCur = x.feeCurrency === e.currency || x.feeCurrency == null;
  return { bookedMinor: booked, fee, feeCurrency: fee ? (x.feeCurrency || e.currency) : null, grossPaid: sameCur ? e.amountMinor + fee : null, settlement: booked,
    fx: { original: e.amountMinor, currency: e.currency, rate: x.rate == null ? null : x.rate, rateTsMs: x.rateTsMs == null ? null : x.rateTsMs, computed, settlementEtb: x.settlementEtbMinor == null ? null : x.settlementEtbMinor } };
}
module.exports = { CURRENCIES, NOMINAL_MINOR, SCHEMA, parseRate, etbFrom, resolve };
