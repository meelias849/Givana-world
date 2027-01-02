'use strict';
// "Givana accounts": the five account groups, their bank accounts and the transfers between them. The software never moves money; it records.
// System balance comes from the one ledger. Bank balance = opening + approved manual payments (collection account) + approved transfers.
const crypto = require('crypto');
const T = `
CREATE TABLE IF NOT EXISTS treasury_accounts (id TEXT PRIMARY KEY, grp TEXT NOT NULL CHECK (grp IN ('STANDARD','REWARD_ACCOUNT','EDIR_BADGE','RESTRICTED','SPONSOR')), bank TEXT NOT NULL, branch TEXT NOT NULL, last4 TEXT NOT NULL, opening_minor BIGINT NOT NULL CHECK (opening_minor >= 0), created_by TEXT NOT NULL, created_ms BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS treasury_moves (id TEXT PRIMARY KEY, from_id TEXT NOT NULL REFERENCES treasury_accounts(id), to_id TEXT REFERENCES treasury_accounts(id), amount_minor BIGINT NOT NULL CHECK (amount_minor > 0), bank_ref TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED')), created_by TEXT NOT NULL, decided_by TEXT, created_ms BIGINT NOT NULL);
`;
const GROUPS = ['STANDARD', 'REWARD_ACCOUNT', 'EDIR_BADGE', 'RESTRICTED', 'SPONSOR'];
async function attachTreasury(engine) {
  const { db, get, all, run, err, clock, audit, authorize } = engine;
  await db.exec(T.replace(/BIGINT/g, 'INTEGER'));
  await db.exec('CREATE TABLE IF NOT EXISTS treasury_banks (name TEXT PRIMARY KEY)');
  await db.exec('CREATE TABLE IF NOT EXISTS treasury_numbers (account_id TEXT PRIMARY KEY REFERENCES treasury_accounts(id), number TEXT NOT NULL)');
  // Bank API: nothing is connected. After a signed agreement, register an adapter here: engine.bankAdapters['Bank name'] = { verify({ reference, amountMinor, number }) }.
  engine.bankAdapters = engine.bankAdapters || {};
  // Which account each kind of payment must go to: the first account with a full number in that group.
  const PAY_TO = { REGISTRATION: 'STANDARD', MONTHLY: 'STANDARD', POINT_PURCHASE: 'STANDARD', HELP_DONATION: 'RESTRICTED', SPONSOR_AD: 'SPONSOR' };
  async function payTo(actor) {
    if (!actor) throw err('FORBIDDEN', 'sign in');
    const rows = await all('SELECT a.grp,a.bank,a.branch,n.number FROM treasury_accounts a JOIN treasury_numbers n ON n.account_id=a.id ORDER BY a.created_ms, a.id'), out = {};
    for (const [kind, g] of Object.entries(PAY_TO)) { const a = rows.find(x => x.grp === g); out[kind] = a ? { bank: a.bank, branch: a.branch, number: a.number } : null; }
    return out;
  }
  async function addBank(d, actor) {
    authorize(actor, 'SUPER_ADMIN'); const name = str(d && d.name).slice(0, 60); need(name, 'give the bank name');
    await run('INSERT INTO treasury_banks(name) VALUES (?) ON CONFLICT(name) DO NOTHING', name); await audit(actor, 'PARTNER_BANK_ADDED', name, {}); return overview(actor);
  }
  const need = (c, msg) => { if (!c) throw err('BAD_REQUEST', msg); };
  const str = v => typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
  const cents = v => Math.round(Number(str(v)) * 100);
  async function overview(actor) {
    authorize(actor, 'SUPER_ADMIN');
    const ledger = new Map((await all("SELECT a.grp, SUM(b.balance_minor) n FROM ledger_accounts a JOIN ledger_balances b ON b.account=a.code WHERE a.kind NOT IN ('PAID_OUT','COUNTER') GROUP BY a.grp")).map(x => [x.grp, Number(x.n)]));
    const accounts = await all('SELECT * FROM treasury_accounts ORDER BY created_ms, id'), moves = await all('SELECT * FROM treasury_moves ORDER BY created_ms DESC LIMIT 200');
    const done = await all("SELECT from_id,to_id,amount_minor FROM treasury_moves WHERE status='APPROVED'");
    const first = accounts.find(a => a.grp === 'STANDARD');   // member payments are deposited in the first Standard (collection) account
    const paid = first ? Number((await get("SELECT COALESCE(SUM(verified_amount_minor),0) n FROM manual_payments WHERE status='APPROVED' AND approved_ms >= ?", first.created_ms)).n) : 0;
    for (const a of accounts) a.bankMinor = Number(a.opening_minor) + (first && a.id === first.id ? paid : 0) + done.reduce((s, m) => s + (m.to_id === a.id ? Number(m.amount_minor) : 0) - (m.from_id === a.id ? Number(m.amount_minor) : 0), 0);
    return {
      banks: (await all('SELECT name FROM treasury_banks ORDER BY name')).map(x => x.name),
      groups: GROUPS.map(g => ({ group: g, systemMinor: ledger.get(g) || 0, accounts: accounts.filter(a => a.grp === g).map(a => ({ id: a.id, bank: a.bank, branch: a.branch, last4: a.last4, bankMinor: a.bankMinor })) })),
      moves: moves.map(m => ({ id: m.id, from: m.from_id, to: m.to_id, amountMinor: Number(m.amount_minor), bankRef: m.bank_ref, status: m.status }))
    };
  }
  async function addAccount(d, actor) {
    authorize(actor, 'SUPER_ADMIN');
    d = d || {};
    const bank = str(d.bank).slice(0, 60), branch = str(d.branch).slice(0, 60), digits = str(d.number).replace(/\D/g, ''), open = cents(d.opening || 0);
    need(GROUPS.includes(d.group) && bank && branch && digits.length >= 4 && open >= 0, 'give the group, bank, branch, account number and an opening balance');
    need(await get('SELECT 1 x FROM treasury_banks WHERE name=?', bank), 'that bank is not on the partner bank list');
    const id = 'TA-' + crypto.randomBytes(5).toString('hex');   // the full number is kept so members can pay into it; screens for staff show the last 4
    await run('INSERT INTO treasury_accounts(id,grp,bank,branch,last4,opening_minor,created_by,created_ms) VALUES (?,?,?,?,?,?,?,?)', id, d.group, bank, branch, digits.slice(-4), open, actor.id, clock());
    await run('INSERT INTO treasury_numbers(account_id,number) VALUES (?,?)', id, digits);
    await audit(actor, 'TREASURY_ACCOUNT_ADDED', id, { group: d.group }); return overview(actor);
  }
  // Change or delete a registered account. An account with money history cannot be deleted, only corrected.
  async function changeAccount(id, d, actor) {
    authorize(actor, 'SUPER_ADMIN'); d = d || {};
    const a = await get('SELECT * FROM treasury_accounts WHERE id=?', id); if (!a) throw err('NOT_FOUND', 'no such account');
    if (d.remove === true) {
      need(!(await get('SELECT 1 x FROM treasury_moves WHERE from_id=? OR to_id=?', id, id)), 'this account has transfers recorded: change it instead of deleting it');
      const first = await get("SELECT id, created_ms FROM treasury_accounts WHERE grp='STANDARD' ORDER BY created_ms, id LIMIT 1");
      need(!(first && first.id === id && await get("SELECT 1 x FROM manual_payments WHERE status='APPROVED' AND approved_ms >= ?", first.created_ms)), 'member payments were received in this account: change it instead of deleting it');
      await run('DELETE FROM treasury_numbers WHERE account_id=?', id); await run('DELETE FROM treasury_accounts WHERE id=?', id);
      await audit(actor, 'TREASURY_ACCOUNT_DELETED', id, { bank: a.bank, last4: a.last4 }); return overview(actor);
    }
    const bank = str(d.bank).slice(0, 60) || a.bank, branch = str(d.branch).slice(0, 60) || a.branch, digits = str(d.number).replace(/\D/g, '');
    need(!digits || digits.length >= 4, 'the account number is too short');
    need(await get('SELECT 1 x FROM treasury_banks WHERE name=?', bank), 'that bank is not on the partner bank list');
    await run('UPDATE treasury_accounts SET bank=?, branch=?, last4=? WHERE id=?', bank, branch, digits ? digits.slice(-4) : a.last4, id);
    if (digits) await run('INSERT INTO treasury_numbers(account_id,number) VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET number=excluded.number', id, digits);
    await audit(actor, 'TREASURY_ACCOUNT_CHANGED', id, { bank, branch, numberChanged: !!digits }); return overview(actor);
  }
  async function move(d, actor) {
    authorize(actor, 'SUPER_ADMIN');
    d = d || {};
    const minor = cents(d.amount), ref = str(d.bankRef).slice(0, 80), to = d.to || null;
    need(minor > 0 && ref && typeof d.from === 'string' && d.from && (to === null || typeof to === 'string') && d.from !== to, 'give the accounts, amount and bank transaction reference');
    for (const x of [d.from, to].filter(Boolean)) need(await get('SELECT 1 x FROM treasury_accounts WHERE id=?', x), 'no such account');
    need(!(await get('SELECT 1 x FROM treasury_moves WHERE bank_ref=?', ref)), 'that bank reference is already recorded');
    await run("INSERT INTO treasury_moves(id,from_id,to_id,amount_minor,bank_ref,status,created_by,created_ms) VALUES (?,?,?,?,?,'PENDING',?,?)", 'TM-' + crypto.randomBytes(5).toString('hex'), d.from, to, minor, ref, actor.id, clock());
    return overview(actor);
  }
  async function decide(id, d, actor) { const approve = !!d && d.approve === true;
    authorize(actor, 'SUPER_ADMIN'); const m = await get('SELECT * FROM treasury_moves WHERE id=?', id);
    need(m && m.status === 'PENDING', 'nothing is waiting under that id');
    if (m.created_by === actor.id && approve === true) throw err('FORBIDDEN', 'a different Super Admin must approve');
    await run("UPDATE treasury_moves SET status=?, decided_by=? WHERE id=? AND status='PENDING'", approve === true ? 'APPROVED' : 'REJECTED', actor.id, id);
    await audit(actor, 'TREASURY_MOVE_DECIDED', id, { approve: approve === true }); return overview(actor);
  }
  return { overview, addAccount, changeAccount, addBank, payTo, move, decide };
}
module.exports = { attachTreasury };
