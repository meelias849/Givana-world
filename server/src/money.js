'use strict';
// All authoritative money is INTEGER MINOR UNITS (1 ETB = 100 cents). No floating point.
const MINOR = 100n;
const err = (code, msg) => Object.assign(new Error(msg || code), { code, isAppError: true });

// "100", "100.5", "100.50" -> 10000 / 10050. Rejects anything else (no floats, no exponents).
function toMinor(v) {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw err('BAD_AMOUNT', 'amount must be an integer number of minor units or a decimal string');
    return v; // numbers are treated as minor units
  }
  if (typeof v !== 'string') throw err('BAD_AMOUNT', 'amount must look like 100 or 100.50');   // objects and arrays would otherwise crash the conversion
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(v.trim());
  if (!m) throw err('BAD_AMOUNT', 'amount must look like 100 or 100.50');
  const minor = Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0') || 0);
  if (!Number.isSafeInteger(minor)) throw err('BAD_AMOUNT', 'amount is too large');
  return minor;
}
const fmt = minor => (minor < 0 ? '-' : '') + Math.floor(Math.abs(minor) / 100) + '.' + String(Math.abs(minor) % 100).padStart(2, '0');

// floor(a*b/c) with BigInt so there is never overflow or float drift
const mulDivFloor = (a, b, c) => Number((BigInt(a) * BigInt(b)) / BigInt(c));

// Registration: reserveBps of the fee -> Participation Reserve; the rest -> Standard.
function allocateRegistration(amount, { reserveBps }) {
  const reserve = mulDivFloor(amount, reserveBps, 10000);
  return { standard: amount - reserve, reserve };
}
// Monthly contribution M: 25% and 5% are of M (never of the 30%). Standard takes the remainder,
// so rounding can never create or lose a cent: standard + af + reserve === amount, always.
function allocateMonthly(amount, { afBps, reserveBps }) {
  const af = mulDivFloor(amount, afBps, 10000);
  const reserve = mulDivFloor(amount, reserveBps, 10000);
  return { standard: amount - af - reserve, af, reserve };
}

const periodOf = ms => new Date(ms).toISOString().slice(0, 7);
const firstOfNextMonthMs = period => { const [y, m] = period.split('-').map(Number); return Date.UTC(y, m, 1); };

const LEVELS = [['A', 10], ['B', 100], ['C', 1000], ['D', 10000], ['E', 100000], ['F', 1000000]];
const levelOf = pos => { let u = 0; for (let i = 0; i < LEVELS.length - 1; i++) { u += LEVELS[i][1]; if (pos <= u) return LEVELS[i][0]; } return 'F'; };

// Exact (unrounded) weighted share of budget B for weight w out of total weight W, as a fraction.
const weightedShare = (B, W, w) => ({ num: BigInt(B) * BigInt(w), den: BigInt(W) });

// Points are whole numbers (1 point = 1 ETB = 100 minor). Floor each level's reward; the remainder stays in the pool.
function computeDistribution(budgetMinor, counts, weights) {
  const B = BigInt(budgetMinor);
  let W = 0n;
  for (const [l] of LEVELS) W += BigInt(counts[l] || 0) * BigInt(weights[l] || 0);
  const perLevel = {}; let total = 0n;
  for (const [l] of LEVELS) {
    const pts = W > 0n ? (B * BigInt(weights[l] || 0)) / (W * MINOR) : 0n;
    perLevel[l] = Number(pts);
    total += BigInt(counts[l] || 0) * pts * MINOR;
  }
  return { perLevel, totalMinor: Number(total), remainderMinor: Number(B - total), totalWeight: Number(W) };
}

module.exports = { toMinor, fmt, mulDivFloor, allocateRegistration, allocateMonthly, periodOf, firstOfNextMonthMs, LEVELS, levelOf, weightedShare, computeDistribution, err };
