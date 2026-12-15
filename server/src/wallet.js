'use strict';
// Point wallet ledger: append-only, one row per movement, tagged with a CATEGORY. Categories are data (not a CHECK list), so later features
// (purchased points, transfers, gifts) add rows instead of rebuilding the table. Wallet points are NOT cash: cash_redeemable is locked to 0.
// The older reward `points` table (AF / RESERVE, backed by money obligations) is separate and unchanged; nothing here posts to the money ledger.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS point_categories (
  code TEXT PRIMARY KEY, label TEXT NOT NULL,
  transferable INTEGER NOT NULL DEFAULT 0, spendable INTEGER NOT NULL DEFAULT 0,
  cash_redeemable INTEGER NOT NULL DEFAULT 0 CHECK (cash_redeemable = 0)
);
CREATE TABLE IF NOT EXISTS wallet_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL,
  member TEXT NOT NULL REFERENCES members(member),
  category TEXT NOT NULL REFERENCES point_categories(code),
  amount INTEGER NOT NULL CHECK (amount <> 0), type TEXT NOT NULL, ref TEXT,
  idem_key TEXT NOT NULL UNIQUE
);
-- Points held by the platform itself (e.g. the Network Point Monthly Income account). Append-only; no member owns them and nothing pays out of them yet.
CREATE TABLE IF NOT EXISTS platform_point_holdings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, holder TEXT NOT NULL, category TEXT NOT NULL REFERENCES point_categories(code),
  amount INTEGER NOT NULL CHECK (amount > 0), type TEXT NOT NULL, ref TEXT, idem_key TEXT NOT NULL UNIQUE
);
CREATE TRIGGER IF NOT EXISTS holdings_no_update BEFORE UPDATE ON platform_point_holdings BEGIN SELECT RAISE(ABORT,'holdings are append-only'); END;
CREATE TRIGGER IF NOT EXISTS holdings_no_delete BEFORE DELETE ON platform_point_holdings BEGIN SELECT RAISE(ABORT,'holdings are append-only'); END;
CREATE INDEX IF NOT EXISTS ix_wallet_member ON wallet_ledger(member, category);
CREATE TRIGGER IF NOT EXISTS wallet_no_update BEFORE UPDATE ON wallet_ledger BEGIN SELECT RAISE(ABORT,'wallet ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS wallet_no_delete BEFORE DELETE ON wallet_ledger BEGIN SELECT RAISE(ABORT,'wallet ledger is append-only'); END;
`;
function attachWallet(engine) {
  const { db, get, all, run, err, clock } = engine;
  db.exec(SCHEMA);
  async function registerCategory({ code, label, transferable = 0, spendable = 0 }) {
    const have = await get('SELECT * FROM point_categories WHERE code=?', code);
    if (have) {   // the flags are approved policy kept in code: an older database follows the current rule at start-up
      if (have.transferable !== (transferable ? 1 : 0) || have.spendable !== (spendable ? 1 : 0)) await run('UPDATE point_categories SET transferable=?, spendable=? WHERE code=?', transferable ? 1 : 0, spendable ? 1 : 0, code);
      return await get('SELECT * FROM point_categories WHERE code=?', code);
    }
    await run('INSERT INTO point_categories(code,label,transferable,spendable,cash_redeemable) VALUES (?,?,?,?,0)', code, label, transferable ? 1 : 0, spendable ? 1 : 0);
    return await get('SELECT * FROM point_categories WHERE code=?', code);
  }
  // Credit is idempotent on idemKey: repeating the same key returns the original entry and never credits twice.
  async function credit({ member, category, amount, type, ref = null, idemKey }) {
    if (!Number.isInteger(amount) || amount <= 0) throw err('BAD_AMOUNT', 'amount must be a positive whole number of points');
    if (!idemKey) throw err('BAD_REQUEST', 'idemKey required');
    if (!(await get('SELECT 1 x FROM point_categories WHERE code=?', category))) throw err('UNKNOWN_CATEGORY', 'unknown point category');
    const dup = await get('SELECT * FROM wallet_ledger WHERE idem_key=?', idemKey);
    if (dup) return { entryId: dup.id, duplicate: true };
    const r = await run('INSERT INTO wallet_ledger(ts_ms,member,category,amount,type,ref,idem_key) VALUES (?,?,?,?,?,?,?)', clock(), member, category, amount, type, ref, idemKey);
    return { entryId: Number(r.lastInsertRowid), duplicate: false };
  }
  // Debit must run inside the caller's transaction; the balance is checked there so two requests can never overspend. Idempotent on idemKey.
  async function debit({ member, category, amount, type, ref = null, idemKey }) {
    if (!Number.isInteger(amount) || amount <= 0) throw err('BAD_AMOUNT', 'amount must be a positive whole number of points');
    if (!idemKey) throw err('BAD_REQUEST', 'idemKey required');
    const dup = await get('SELECT * FROM wallet_ledger WHERE idem_key=?', idemKey); if (dup) return { entryId: dup.id, duplicate: true };
    if ((await balance(member, category)) < amount) throw err('INSUFFICIENT_POINTS', 'not enough points');
    const r = await run('INSERT INTO wallet_ledger(ts_ms,member,category,amount,type,ref,idem_key) VALUES (?,?,?,?,?,?,?)', clock(), member, category, -amount, type, ref, idemKey);
    return { entryId: Number(r.lastInsertRowid), duplicate: false };
  }
  async function hold({ holder, category, amount, type, ref = null, idemKey }) {
    if (!Number.isInteger(amount) || amount <= 0) throw err('BAD_AMOUNT', 'amount must be a positive whole number of points');
    const dup = await get('SELECT id FROM platform_point_holdings WHERE idem_key=?', idemKey); if (dup) return { entryId: dup.id, duplicate: true };
    const r = await run('INSERT INTO platform_point_holdings(ts_ms,holder,category,amount,type,ref,idem_key) VALUES (?,?,?,?,?,?,?)', clock(), holder, category, amount, type, ref, idemKey);
    return { entryId: Number(r.lastInsertRowid), duplicate: false };
  }
  const holdingTotal = async (category, holder) => (await get('SELECT COALESCE(SUM(amount),0) s FROM platform_point_holdings WHERE category=?' + (holder ? ' AND holder=?' : ''), ...(holder ? [category, holder] : [category]))).s;
  const balance = async (member, category) => category
    ? (await get('SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE member=? AND category=?', member, category)).s
    : (await get('SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE member=?', member)).s;
  const balances = async member => await all('SELECT category, SUM(amount) points FROM wallet_ledger WHERE member=? GROUP BY category ORDER BY category', member);
  const categoryTotal = async category => (await get('SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE category=?', category)).s;
  return { registerCategory, credit, debit, hold, holdingTotal, balance, balances, categoryTotal };
}
module.exports = { attachWallet, SCHEMA };
