'use strict';
// Bank settlement and reconciliation (S13). The software never moves real money and holds no bank credentials: Finance records what the bank statements
// say and what cash movements were made between the organisation's bank accounts, and the system checks them against the ledger.
// Three things stay apart: the bank account (cash), the ledger account (what the money is for) and the liability record.
// MONEY HELD = every ledger account except PAID_OUT (assumed to have left the banks) and the EXTERNAL counter-account. Home banks say where an account's money
// SHOULD sit; unhomed accounts are reported as unassigned, never dropped. Statements are entered for EVERY active bank at one moment (as_of); any difference
// between the statements' total and the ledger at that moment opens a case, turns the reconcile report red and needs a documented resolution by a different person.
const crypto = require('crypto'), M = require('./money');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS bank_reconciliations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, idem_key TEXT NOT NULL UNIQUE,
  as_of_ms INTEGER NOT NULL, expected_total_minor INTEGER NOT NULL, statements_total_minor INTEGER NOT NULL, difference_minor INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('MATCHED','OPEN','RESOLVED')), note TEXT,
  recorded_by TEXT NOT NULL, recorded_ms INTEGER NOT NULL, resolved_by TEXT, resolved_ms INTEGER, resolution_note TEXT,
  CHECK (difference_minor = statements_total_minor - expected_total_minor)
);
CREATE TABLE IF NOT EXISTS bank_recon_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT, recon_id INTEGER NOT NULL REFERENCES bank_reconciliations(id),
  bank_code TEXT, statement_minor INTEGER, entitlement_minor INTEGER NOT NULL, due_minor INTEGER NOT NULL, statement_ref TEXT,
  UNIQUE (recon_id, bank_code)
);
CREATE TABLE IF NOT EXISTS bank_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, idem_key TEXT NOT NULL UNIQUE,
  from_bank TEXT NOT NULL REFERENCES bank_accounts(code), to_bank TEXT NOT NULL REFERENCES bank_accounts(code),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0), bank_reference TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RECORDED','CONFIRMED','REJECTED')),
  recorded_by TEXT NOT NULL, recorded_ms INTEGER NOT NULL, decided_by TEXT, decided_ms INTEGER, decision_note TEXT,
  CHECK (from_bank <> to_bank), UNIQUE (from_bank, bank_reference)
);
CREATE TRIGGER IF NOT EXISTS recon_guard BEFORE UPDATE ON bank_reconciliations
  WHEN OLD.status <> 'OPEN' OR NEW.status <> 'RESOLVED' OR NEW.expected_total_minor <> OLD.expected_total_minor OR NEW.statements_total_minor <> OLD.statements_total_minor OR NEW.as_of_ms <> OLD.as_of_ms OR NEW.recorded_by <> OLD.recorded_by
  BEGIN SELECT RAISE(ABORT,'a bank reconciliation can only be resolved once, never edited'); END;
CREATE TRIGGER IF NOT EXISTS recon_no_delete BEFORE DELETE ON bank_reconciliations BEGIN SELECT RAISE(ABORT,'bank reconciliations are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS recon_lines_no_update BEFORE UPDATE ON bank_recon_lines BEGIN SELECT RAISE(ABORT,'bank statement lines are append-only'); END;
CREATE TRIGGER IF NOT EXISTS recon_lines_no_delete BEFORE DELETE ON bank_recon_lines BEGIN SELECT RAISE(ABORT,'bank statement lines are append-only'); END;
CREATE TRIGGER IF NOT EXISTS movements_guard BEFORE UPDATE ON bank_movements
  WHEN OLD.status <> 'RECORDED' OR NEW.status = 'RECORDED' OR NEW.amount_minor <> OLD.amount_minor OR NEW.from_bank <> OLD.from_bank OR NEW.to_bank <> OLD.to_bank OR NEW.bank_reference <> OLD.bank_reference OR NEW.recorded_by <> OLD.recorded_by
  BEGIN SELECT RAISE(ABORT,'a bank movement can only be confirmed or rejected once, never edited'); END;
CREATE TRIGGER IF NOT EXISTS movements_no_delete BEFORE DELETE ON bank_movements BEGIN SELECT RAISE(ABORT,'bank movements are never deleted'); END;
`;
const HELD = "a.kind NOT IN ('PAID_OUT','COUNTER')";

async function attachBankRecon(engine) {
  const { db, get, all, run, tx, err, clock, audit } = engine;
  db.exec(SCHEMA);
  const READERS = ['FINANCE', 'ADMIN', 'SUPER_ADMIN'], DECIDERS = ['ADMIN', 'SUPER_ADMIN'];
  const role = (actor, roles, msg) => { if (!actor || !roles.includes(actor.role)) throw err('FORBIDDEN', msg || 'not permitted'); return String(actor.id || ''); };
  const text = (v, min, max, what) => { const s = String(v == null ? '' : v).trim(); if (s.length < min || s.length > max) throw err('BAD_REQUEST', `${what} must be ${min} to ${max} characters`); return s; };
  const key = k => { if (typeof k !== 'string' || k.length < 8 || k.length > 80) throw err('BAD_REQUEST', 'idemKey of 8 to 80 characters required'); return k; };
  const refOf = p => p + '-' + crypto.randomBytes(5).toString('hex').toUpperCase();

  // What each bank's ledger accounts are entitled to hold at a moment (null bank = accounts with no home bank yet).
  const entitlements = async ts => await all(`SELECT a.home_bank bank, COALESCE(SUM(l.amount_minor),0) minor FROM ledger l JOIN ledger_accounts a ON a.code=l.account WHERE ${HELD} AND l.ts_ms <= ? GROUP BY a.home_bank`, ts);
  const heldTotal = async ts => (await get(`SELECT COALESCE(SUM(l.amount_minor),0) s FROM ledger l JOIN ledger_accounts a ON a.code=l.account WHERE ${HELD} AND l.ts_ms <= ?`, ts)).s;

  async function recordReconciliation({ asOf, statements, note, idemKey }, actor) {
    const by = role(actor, ['FINANCE'], 'bank statements are entered by Finance'); key(idemKey);
    const dup = await get('SELECT * FROM bank_reconciliations WHERE idem_key=?', idemKey); if (dup) return { ...dup, duplicate: true };
    const asOfMs = Number(asOf); if (!Number.isSafeInteger(asOfMs) || asOfMs <= 0 || asOfMs > clock()) throw err('BAD_REQUEST', 'asOf must be a time (ms) not in the future');
    if (!Array.isArray(statements) || !statements.length) throw err('BAD_REQUEST', 'statements required');
    const banks = (await all('SELECT code FROM bank_accounts WHERE active=1 ORDER BY code')).map(b => b.code);
    if (!banks.length) throw err('NO_BANK_ACCOUNTS', 'no active bank accounts are registered');
    const got = new Map();
    for (const s of statements) {
      if (!s || !banks.includes(s.bank)) throw err('BAD_REQUEST', 'unknown or inactive bank account: ' + (s && s.bank));
      if (got.has(s.bank)) throw err('BAD_REQUEST', 'duplicate statement for ' + s.bank);
      const minor = M.toMinor(s.balance); if (!Number.isSafeInteger(minor) || minor < 0) throw err('BAD_REQUEST', 'statement balance must be zero or more ETB');
      got.set(s.bank, { minor, ref: text(s.reference, 3, 80, 'statement reference') });
    }
    const missing = banks.filter(b => !got.has(b)); if (missing.length) throw err('MISSING_STATEMENTS', 'a statement is needed for every active bank account; missing: ' + missing.join(', '));
    const note2 = note == null || note === '' ? null : text(note, 3, 500, 'note');
    return await tx(async () => {
      const ent = new Map((await entitlements(asOfMs)).map(r => [r.bank, r.minor])), expected = await heldTotal(asOfMs);
      const stTotal = [...got.values()].reduce((s, v) => s + v.minor, 0), diff = stTotal - expected, ref = refOf('BR');
      const id = Number((await run('INSERT INTO bank_reconciliations(ref,idem_key,as_of_ms,expected_total_minor,statements_total_minor,difference_minor,status,note,recorded_by,recorded_ms) VALUES (?,?,?,?,?,?,?,?,?,?)',
        ref, idemKey, asOfMs, expected, stTotal, diff, diff === 0 ? 'MATCHED' : 'OPEN', note2, by, clock())).lastInsertRowid);
      for (const b of banks) { const e = ent.get(b) || 0, s = got.get(b); await run('INSERT INTO bank_recon_lines(recon_id,bank_code,statement_minor,entitlement_minor,due_minor,statement_ref) VALUES (?,?,?,?,?,?)', id, b, s.minor, e, e - s.minor, s.ref); }
      if (ent.has(null) && ent.get(null) !== 0) await run('INSERT INTO bank_recon_lines(recon_id,bank_code,statement_minor,entitlement_minor,due_minor,statement_ref) VALUES (?,?,?,?,?,?)', id, null, null, ent.get(null), 0, null);   // accounts with no home bank: reported, never dropped
      await audit(actor, 'BANK_RECONCILIATION_RECORDED', ref, { asOfMs, expected, statements: stTotal, difference: diff });
      return { ...(await get('SELECT * FROM bank_reconciliations WHERE id=?', id)), duplicate: false };
    });
  }
  async function resolveReconciliation(id, note, actor) {
    const by = role(actor, DECIDERS, 'only an Admin or Super Admin can resolve a bank difference'); const n = text(note, 20, 1000, 'resolution note');
    return await tx(async () => {
      const r = await get('SELECT * FROM bank_reconciliations WHERE id=?', Number(id)); if (!r) throw err('NOT_FOUND');
      if (r.status !== 'OPEN') throw err('ALREADY_RESOLVED', 'this reconciliation has no open difference');
      if (r.recorded_by === by) throw err('SELF_APPROVAL', 'the person who entered the statements cannot resolve the difference');
      await run("UPDATE bank_reconciliations SET status='RESOLVED', resolved_by=?, resolved_ms=?, resolution_note=? WHERE id=?", by, clock(), n, r.id);
      await audit(actor, 'BANK_RECONCILIATION_RESOLVED', r.ref, { difference: r.difference_minor }); return await get('SELECT * FROM bank_reconciliations WHERE id=?', r.id);
    });
  }
  const reconciliations = async actor => { role(actor, READERS); const rs = await all('SELECT * FROM bank_reconciliations ORDER BY id DESC LIMIT 100'); for (const r of rs) r.lines = await all('SELECT bank_code, statement_minor, entitlement_minor, due_minor, statement_ref FROM bank_recon_lines WHERE recon_id=? ORDER BY bank_code', r.id); return rs; };

  // ---- cash moved between the organisation's own bank accounts: recorded by Finance, confirmed by a different Admin; no ledger posting (money stays in the same ledger accounts) ----
  async function recordMovement({ fromBank, toBank, amount, bankReference, idemKey }, actor) {
    const by = role(actor, ['FINANCE'], 'bank movements are recorded by Finance'); key(idemKey);
    const dup = await get('SELECT * FROM bank_movements WHERE idem_key=?', idemKey); if (dup) return { ...dup, duplicate: true };
    const minor = M.toMinor(amount); if (!Number.isSafeInteger(minor) || minor <= 0) throw err('BAD_AMOUNT', 'amount must be a positive amount of ETB');
    if (fromBank === toBank) throw err('BAD_REQUEST', 'a movement needs two different bank accounts');
    for (const b of [fromBank, toBank]) if (!(await get('SELECT 1 x FROM bank_accounts WHERE code=? AND active=1', b))) throw err('NOT_FOUND', 'bank account ' + b);
    const bref = text(bankReference, 3, 80, 'bank reference');
    return await tx(async () => {
      try { const ref = refOf('BM'); const id = Number((await run("INSERT INTO bank_movements(ref,idem_key,from_bank,to_bank,amount_minor,bank_reference,status,recorded_by,recorded_ms) VALUES (?,?,?,?,?,?,'RECORDED',?,?)", ref, idemKey, fromBank, toBank, minor, bref, by, clock())).lastInsertRowid);
        await audit(actor, 'BANK_MOVEMENT_RECORDED', ref, { fromBank, toBank, minor }); return { ...(await get('SELECT * FROM bank_movements WHERE id=?', id)), duplicate: false };
      } catch (e) { if (/UNIQUE/i.test(String(e.message))) throw err('DUPLICATE_BANK_REFERENCE', 'that bank reference is already recorded for this account'); throw e; }
    });
  }
  async function decideMovement(id, decision, note, actor) {
    const by = role(actor, DECIDERS, 'only an Admin or Super Admin can confirm a bank movement'); const n = text(note, 5, 500, 'note');
    return await tx(async () => {
      const m = await get('SELECT * FROM bank_movements WHERE id=?', Number(id)); if (!m) throw err('NOT_FOUND');
      if (m.status !== 'RECORDED') throw err('ALREADY_DECIDED', 'this movement was already decided');
      if (m.recorded_by === by) throw err('SELF_APPROVAL', 'the person who recorded the movement cannot confirm it');
      await run('UPDATE bank_movements SET status=?, decided_by=?, decided_ms=?, decision_note=? WHERE id=?', decision, by, clock(), n, m.id);
      await audit(actor, 'BANK_MOVEMENT_' + decision, m.ref, {}); return await get('SELECT * FROM bank_movements WHERE id=?', m.id);
    });
  }
  const movements = async actor => { role(actor, READERS); return await all('SELECT * FROM bank_movements ORDER BY id DESC LIMIT 200'); };

  // Where money should be versus where the latest statement says it is: the worklist for the next movement. Informational; the books do not depend on it.
  async function position(actor) {
    role(actor, READERS); const now = clock(), ent = new Map((await entitlements(now)).map(r => [r.bank, r.minor]));
    const last = await get('SELECT * FROM bank_reconciliations ORDER BY as_of_ms DESC, id DESC LIMIT 1');
    const banks = await all('SELECT code, label, type FROM bank_accounts WHERE active=1 ORDER BY code'), out = [];
    for (const b of banks) {
      const line = last ? await get('SELECT * FROM bank_recon_lines WHERE recon_id=? AND bank_code=?', last.id, b.code) : null;
      const mv = last ? await get("SELECT COALESCE(SUM(CASE WHEN to_bank=? THEN amount_minor ELSE -amount_minor END),0) n FROM bank_movements WHERE status='CONFIRMED' AND (to_bank=? OR from_bank=?) AND decided_ms > ?", b.code, b.code, b.code, last.as_of_ms) : { n: 0 };
      const expectedCash = line ? line.statement_minor + mv.n : null, entitled = ent.get(b.code) || 0;
      out.push({ bank: b.code, label: b.label, type: b.type, entitledMinor: entitled, lastStatementMinor: line ? line.statement_minor : null, movementsSinceMinor: mv.n, expectedCashMinor: expectedCash, dueMinor: expectedCash == null ? null : entitled - expectedCash });
    }
    return { asOfMs: now, lastReconciliation: last ? { ref: last.ref, asOfMs: last.as_of_ms, status: last.status, differenceMinor: last.difference_minor } : null, banks: out, unassignedEntitlementMinor: ent.get(null) || 0, heldTotalMinor: await heldTotal(now) };
  }

  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    chk('No bank reconciliation difference is open', (await get("SELECT COUNT(*) c FROM bank_reconciliations WHERE status='OPEN'")).c === 0, { open: (await get("SELECT COUNT(*) c FROM bank_reconciliations WHERE status='OPEN'")).c });
    chk('Every bank reconciliation adds up (statement lines equal the statements total)', (await get('SELECT COUNT(*) c FROM bank_reconciliations r WHERE r.statements_total_minor <> COALESCE((SELECT SUM(statement_minor) FROM bank_recon_lines WHERE recon_id=r.id),0)')).c === 0);
    chk('No bank movement is confirmed by the person who recorded it', (await get("SELECT COUNT(*) c FROM bank_movements WHERE status <> 'RECORDED' AND decided_by = recorded_by")).c === 0);
  };
  return { recordReconciliation, resolveReconciliation, reconciliations, recordMovement, confirmMovement: (id, note, a) => decideMovement(id, 'CONFIRMED', note, a), rejectMovement: (id, note, a) => decideMovement(id, 'REJECTED', note, a), movements, position };
}
module.exports = { attachBankRecon, SCHEMA };
