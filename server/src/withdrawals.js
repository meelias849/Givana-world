'use strict';
// S9: beneficiary withdrawal workflow (owner specification 3.5).
//   REQUESTED -> UNDER_REVIEW -> APPROVED -> PROCESSING -> PAID, plus REJECTED and CANCELLED.
//   Admin reviews. Finance verifies funds and bank details, approves, processes and records the payment. The Super Admin only controls the fee
//   (a versioned WITHDRAWAL_FEE rule) and can never approve or pay. Givana's software NEVER moves real money: Finance makes the bank transfer outside
//   the system and then records its bank reference and evidence; PAID is accepted only with a unique bank reference, reviewed evidence and an exact amount.
// Money: at approval the gross amount is reserved from the beneficiary's restricted ledger into WITHDRAWAL_PAYABLE (still not income). At PAID the fee moves to
// Standard (Givana revenue) and the net amount is recorded as paid out. A cancel or reject after approval releases the reservation.
const crypto = require('node:crypto');
const M = require('./money');
const { makeVault } = require('./privacy');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS withdrawal_requests (
  id TEXT PRIMARY KEY, recipient_id TEXT NOT NULL REFERENCES giving_recipients(id), requester_id TEXT NOT NULL, requester_role TEXT NOT NULL,
  requested_minor INTEGER NOT NULL CHECK (requested_minor > 0), est_debit_minor INTEGER NOT NULL CHECK (est_debit_minor > 0),
  fee_rule_id INTEGER REFERENCES allocation_rules(id), fee_bps INTEGER, basis TEXT, fee_minor INTEGER, net_minor INTEGER, debit_minor INTEGER,
  bank_name_enc TEXT NOT NULL, holder_name_enc TEXT NOT NULL, account_enc TEXT NOT NULL, account_last4 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('REQUESTED','UNDER_REVIEW','APPROVED','PROCESSING','PAID','REJECTED','CANCELLED')),
  idem_key TEXT NOT NULL, requested_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, UNIQUE (requester_id, idem_key)
);
CREATE INDEX IF NOT EXISTS ix_wd_status ON withdrawal_requests(status, recipient_id);
CREATE TABLE IF NOT EXISTS withdrawal_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT, withdrawal_id TEXT NOT NULL REFERENCES withdrawal_requests(id), kind TEXT NOT NULL CHECK (kind IN ('REQUEST','REVIEW','APPROVAL')),
  from_status TEXT, to_status TEXT NOT NULL, actor TEXT NOT NULL, actor_role TEXT NOT NULL, note TEXT, ts_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS withdrawal_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, withdrawal_id TEXT NOT NULL REFERENCES withdrawal_requests(id), kind TEXT NOT NULL CHECK (kind IN ('SUPPORTING','PAYMENT_EVIDENCE')),
  file_id TEXT NOT NULL, mime TEXT NOT NULL, filename TEXT, uploaded_by TEXT NOT NULL, ts_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS withdrawal_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, withdrawal_id TEXT NOT NULL UNIQUE REFERENCES withdrawal_requests(id), bank_reference TEXT NOT NULL UNIQUE,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0), paid_date TEXT NOT NULL, evidence_doc_id INTEGER NOT NULL REFERENCES withdrawal_documents(id),
  payout_bank TEXT REFERENCES bank_accounts(code), recorded_by TEXT NOT NULL, reconciled INTEGER NOT NULL DEFAULT 1, ts_ms INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS wdhist_no_update BEFORE UPDATE ON withdrawal_history BEGIN SELECT RAISE(ABORT,'withdrawal history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS wdhist_no_delete BEFORE DELETE ON withdrawal_history BEGIN SELECT RAISE(ABORT,'withdrawal history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS wdpay_no_update BEFORE UPDATE ON withdrawal_payments BEGIN SELECT RAISE(ABORT,'withdrawal payments are append-only'); END;
CREATE TRIGGER IF NOT EXISTS wdpay_no_delete BEFORE DELETE ON withdrawal_payments BEGIN SELECT RAISE(ABORT,'withdrawal payments are append-only'); END;
CREATE TRIGGER IF NOT EXISTS wddoc_no_update BEFORE UPDATE ON withdrawal_documents BEGIN SELECT RAISE(ABORT,'withdrawal documents are append-only'); END;
CREATE TRIGGER IF NOT EXISTS wddoc_no_delete BEFORE DELETE ON withdrawal_documents BEGIN SELECT RAISE(ABORT,'withdrawal documents are append-only'); END;
CREATE TRIGGER IF NOT EXISTS wd_no_delete BEFORE DELETE ON withdrawal_requests BEGIN SELECT RAISE(ABORT,'withdrawal requests are never deleted'); END;
`;
const FLOW = { REQUESTED: ['UNDER_REVIEW', 'REJECTED', 'CANCELLED'], UNDER_REVIEW: ['APPROVED', 'REJECTED', 'CANCELLED'], APPROVED: ['PROCESSING', 'REJECTED', 'CANCELLED'], PROCESSING: ['PAID', 'CANCELLED'], PAID: [], REJECTED: [], CANCELLED: [] };
const MAX_FILE = 5 * 1024 * 1024;

async function attachWithdrawals(engine, opts = {}) {
  const { get, all, run, tx, err, clock, audit, actorId } = engine, F = engine.foundation;
  engine.db.exec(SCHEMA);
  const vault = opts.vault || makeVault({ env: engine.env, storageDir: opts.storageDir });
  const ben = id => 'BEN:' + id;
  const need = (c, code, msg) => { if (!c) throw err(code, msg); };
  const txt = (v, min, what) => { need(typeof v === 'string' && v.trim().length >= min && v.length <= 200, 'BAD_REQUEST', `${what} is required`); return v.trim(); };

  // ---- fee: always from the versioned rule in force, floor-rounded so a beneficiary is never overcharged by a cent ----
  async function feeFor(requested, ts) {
    const r = await F.activeRule('WITHDRAWAL_FEE', ts), off = engine.withdrawalFeeOff ? await engine.withdrawalFeeOff() : false, fee = off ? 0 : M.mulDivFloor(requested, r.params.fee_bps, 10000);
    const net = r.params.basis === 'DEDUCTED_FROM_REQUEST' ? requested - fee : requested;
    return { ruleId: r.id, feeBps: off ? 0 : r.params.fee_bps, basis: r.params.basis, feeMinor: fee, netMinor: net, debitMinor: net + fee };
  }
  async function quote(recipientId, requestedMinor) {
    need(Number.isSafeInteger(requestedMinor) && requestedMinor > 0, 'BAD_AMOUNT', 'amount must be a positive whole number of cents');
    const f = await feeFor(requestedMinor, clock());
    return { requestedMinor, feeBps: f.feeBps, basis: f.basis, feeMinor: f.feeMinor, netPayoutMinor: f.netMinor, debitedFromBeneficiaryMinor: f.debitMinor };
  }
  const hist = (id, kind, from, to, actor, note) => run('INSERT INTO withdrawal_history(withdrawal_id,kind,from_status,to_status,actor,actor_role,note,ts_ms) VALUES (?,?,?,?,?,?,?,?)', id, kind, from, to, actor.id, actor.role, note || null, clock());
  const load = async id => { const w = await get('SELECT * FROM withdrawal_requests WHERE id=?', id); need(w, 'NOT_FOUND', 'withdrawal'); return w; };
  const view = w => ({ id: w.id, recipientId: w.recipient_id, status: w.status, requestedMinor: w.requested_minor, requested: M.fmt(w.requested_minor), feeMinor: w.fee_minor, netMinor: w.net_minor, debitMinor: w.debit_minor, feeBps: w.fee_bps, basis: w.basis, bankAccountLast4: w.account_last4, requesterId: w.requester_id, requestedMs: w.requested_ms, updatedMs: w.updated_ms });

  // ---- request ----
  async function request({ recipientId, amountMinor, bankName, holderName, accountNumber, idemKey }, actor) {
    need(actor && ['CHARITY_PARTNER', 'ADMIN'].includes(actor.role), 'FORBIDDEN', 'only the beneficiary\'s representative or an Admin can request a withdrawal');
    need(Number.isSafeInteger(amountMinor) && amountMinor > 0, 'BAD_AMOUNT', 'amount must be a positive whole number of cents');
    need(typeof idemKey === 'string' && idemKey.length >= 8 && idemKey.length <= 100, 'BAD_REQUEST', 'idemKey of 8 to 100 characters required');
    const bn = txt(bankName, 2, 'bank name'), hn = txt(holderName, 2, 'account holder name'), an = String(accountNumber || '').replace(/[\s-]/g, '');
    need(/^[A-Za-z0-9]{6,34}$/.test(an), 'BAD_BANK_ACCOUNT', 'account number looks invalid');
    return await tx(async () => {
      const dup = await get('SELECT * FROM withdrawal_requests WHERE requester_id=? AND idem_key=?', actor.id, idemKey);
      if (dup) { need(dup.requested_minor === amountMinor && dup.recipient_id === String(recipientId), 'IDEMPOTENCY_CONFLICT', 'this key was already used for a different request'); return { ...view(dup), duplicate: true }; }
      const r = await get('SELECT id, status, submitted_by FROM giving_recipients WHERE id=?', String(recipientId)); need(r, 'NOT_FOUND', 'recipient');
      need(r.status === 'APPROVED', 'RECIPIENT_NOT_ELIGIBLE', 'only an approved beneficiary can withdraw');
      if (actor.role === 'CHARITY_PARTNER') need(r.submitted_by && String(r.submitted_by).endsWith(':' + actor.id), 'FORBIDDEN', 'you can only request withdrawals for beneficiaries you submitted');
      const f = await feeFor(amountMinor, clock());
      const pending = (await get("SELECT COALESCE(SUM(est_debit_minor),0) s FROM withdrawal_requests WHERE recipient_id=? AND status IN ('REQUESTED','UNDER_REVIEW')", r.id)).s;
      const bal = (await get('SELECT balance_minor b FROM ledger_balances WHERE account=?', ben(r.id))) || { b: 0 };
      need(f.debitMinor + pending <= bal.b, 'INSUFFICIENT_BENEFICIARY_FUNDS', 'the requested amount is more than this beneficiary\'s available restricted balance');
      const id = 'WD-' + crypto.randomBytes(6).toString('hex').toUpperCase(), now = clock();
      await run("INSERT INTO withdrawal_requests(id,recipient_id,requester_id,requester_role,requested_minor,est_debit_minor,bank_name_enc,holder_name_enc,account_enc,account_last4,status,idem_key,requested_ms,updated_ms) VALUES (?,?,?,?,?,?,?,?,?,?,'REQUESTED',?,?,?)",
        id, r.id, actor.id, actor.role, amountMinor, f.debitMinor, vault.seal(bn), vault.seal(hn), vault.seal(an), an.slice(-4), idemKey, now, now);
      await hist(id, 'REQUEST', null, 'REQUESTED', actor, 'withdrawal requested');
      await audit(actor, 'WITHDRAWAL_REQUESTED', id, { recipient: r.id, amountMinor }); return view(await load(id));
    });
  }

  // ---- documents ----
  async function addDocument(id, { kind, filename, contentBase64 }, actor) {
    need(['SUPPORTING', 'PAYMENT_EVIDENCE'].includes(kind), 'BAD_REQUEST', 'kind must be SUPPORTING or PAYMENT_EVIDENCE');
    const buf = Buffer.from(String(contentBase64 || ''), 'base64'); need(buf.length > 0 && buf.length <= MAX_FILE, 'BAD_FILE', 'file must be 1 byte to 5 MB');
    const mime = vault.sniff(buf); need(mime, 'FILE_TYPE_NOT_ALLOWED', 'only PDF, JPEG and PNG are accepted');
    return await tx(async () => {
      const w = await load(id);
      if (kind === 'SUPPORTING') { need(actor && (actor.role === 'ADMIN' || (actor.role === 'CHARITY_PARTNER' && actor.id === w.requester_id)), 'FORBIDDEN'); need(['REQUESTED', 'UNDER_REVIEW'].includes(w.status), 'INVALID_STATE', 'documents can only be added before approval'); }
      else { need(actor && actor.role === 'FINANCE', 'FORBIDDEN', 'payment evidence is uploaded by Finance'); need(['APPROVED', 'PROCESSING'].includes(w.status), 'INVALID_STATE', 'payment evidence belongs to an approved withdrawal'); }
      const fileId = vault.saveFile(buf), r = await run('INSERT INTO withdrawal_documents(withdrawal_id,kind,file_id,mime,filename,uploaded_by,ts_ms) VALUES (?,?,?,?,?,?,?)', id, kind, fileId, mime, filename ? String(filename).slice(0, 120) : null, actorId(actor), clock());
      await audit(actor, 'WITHDRAWAL_DOCUMENT_ADDED', id, { kind, mime }); return { documentId: Number(r.lastInsertRowid), kind, mime };
    });
  }

  // ---- transitions ----
  const ACTIONS = {
    review:  { from: 'REQUESTED', to: 'UNDER_REVIEW', roles: ['ADMIN'], kind: 'REVIEW' },
    approve: { from: 'UNDER_REVIEW', to: 'APPROVED', roles: ['FINANCE'], kind: 'APPROVAL' },
    process: { from: 'APPROVED', to: 'PROCESSING', roles: ['FINANCE'], kind: 'APPROVAL' },
    pay:     { from: 'PROCESSING', to: 'PAID', roles: ['FINANCE'], kind: 'APPROVAL' },
    reject:  { from: ['REQUESTED', 'UNDER_REVIEW', 'APPROVED'], to: 'REJECTED', roles: ['ADMIN', 'FINANCE'], kind: 'REVIEW' },
    cancel:  { from: ['REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING'], to: 'CANCELLED', roles: ['CHARITY_PARTNER', 'ADMIN', 'FINANCE'], kind: 'APPROVAL' }
  };
  async function transition(id, action, d = {}, actor) {
    const a = ACTIONS[action]; need(a, 'BAD_REQUEST', 'unknown action');
    need(actor && a.roles.includes(actor.role), 'FORBIDDEN', 'your role cannot perform this step');
    const note = d.note == null ? '' : String(d.note).trim();
    return await tx(async () => {
      const w = await load(id), froms = [].concat(a.from);
      if (action === 'pay' && w.status === 'PAID') { const p = await get('SELECT bank_reference FROM withdrawal_payments WHERE withdrawal_id=?', id); if (p && p.bank_reference === d.bankReference) return { ...view(w), duplicate: true }; }
      need(froms.includes(w.status), 'INVALID_STATE', `a ${w.status} withdrawal cannot be ${a.to}`);
      need(FLOW[w.status].includes(a.to), 'INVALID_STATE', 'not a valid transition');
      if (['review', 'approve', 'process', 'pay'].includes(action)) need(actor.id !== w.requester_id, 'SELF_APPROVAL', 'the requester cannot review, approve or pay their own withdrawal');
      if (action === 'cancel') {
        if (actor.role === 'CHARITY_PARTNER') need(actor.id === w.requester_id && w.status !== 'PROCESSING', 'FORBIDDEN', 'only the requester can cancel, and not once processing has started');
        if (actor.role === 'ADMIN') need(w.status !== 'PROCESSING', 'FORBIDDEN', 'a withdrawal in processing is cancelled by Finance');
        if (actor.role === 'FINANCE') need(w.status === 'PROCESSING', 'FORBIDDEN', 'Finance cancels only a withdrawal whose transfer failed');
      }
      if (action === 'reject') need(actor.role === 'ADMIN' ? ['REQUESTED', 'UNDER_REVIEW'].includes(w.status) : ['UNDER_REVIEW', 'APPROVED'].includes(w.status), 'FORBIDDEN', 'this role cannot reject at this stage');
      if (['reject', 'cancel', 'review'].includes(action) && action !== 'review') need(note.length >= 10, 'REASON_REQUIRED', 'a note of at least 10 characters is required');
      const now = clock();
      if (action === 'approve') {
        need(d.bankDetailsVerified === true && note.length >= 10, 'BANK_VERIFICATION_REQUIRED', 'Finance must confirm the bank details were verified, with a note');
        need((await get("SELECT COUNT(*) c FROM withdrawal_documents WHERE withdrawal_id=? AND kind='SUPPORTING'", id)).c >= 1, 'DOCUMENTS_REQUIRED', 'at least one supporting document is required');
        const f = await feeFor(w.requested_minor, now);
        try { await engine.post('wd:reserve:' + id, 'WITHDRAWAL_RESERVED', [{ account: ben(w.recipient_id), amount: -f.debitMinor }, { account: 'WITHDRAWAL_PAYABLE', amount: f.debitMinor }], { actor, txnType: 'WITHDRAWAL_RESERVED', ts: now, meta: { withdrawal: id } }); }
        catch (e) { if (e.code === 'INSUFFICIENT_FUNDS') throw err('INSUFFICIENT_BENEFICIARY_FUNDS', 'the beneficiary balance no longer covers this withdrawal'); throw e; }
        await run('UPDATE withdrawal_requests SET fee_rule_id=?, fee_bps=?, basis=?, fee_minor=?, net_minor=?, debit_minor=? WHERE id=?', f.ruleId, f.feeBps, f.basis, f.feeMinor, f.netMinor, f.debitMinor, id);
      }
      if (action === 'pay') {
        const ref = txt(d.bankReference, 4, 'bank transaction reference'); need(/^\d{4}-\d{2}-\d{2}$/.test(d.paidDate || '') && !Number.isNaN(Date.parse(d.paidDate)), 'BAD_REQUEST', 'paidDate must be YYYY-MM-DD');
        need(d.evidenceReviewed === true, 'EVIDENCE_REVIEW_REQUIRED', 'Finance must confirm the payment evidence was reviewed');
        need(d.amountMinor === w.net_minor, 'AMOUNT_MISMATCH', `the amount paid must equal the net payout of ${w.net_minor} cents`);
        const doc = await get("SELECT id FROM withdrawal_documents WHERE id=? AND withdrawal_id=? AND kind='PAYMENT_EVIDENCE'", d.evidenceDocId, id); need(doc, 'EVIDENCE_REQUIRED', 'upload the payment evidence first');
        if (d.payoutBank) need(await get('SELECT 1 x FROM bank_accounts WHERE code=? AND active=1', d.payoutBank), 'NOT_FOUND', 'payout bank account');
        try { await run('INSERT INTO withdrawal_payments(withdrawal_id,bank_reference,amount_minor,paid_date,evidence_doc_id,payout_bank,recorded_by,ts_ms) VALUES (?,?,?,?,?,?,?,?)', id, ref, d.amountMinor, d.paidDate, doc.id, d.payoutBank || null, actorId(actor), now); }
        catch (e) { if (/UNIQUE/i.test(String(e.message))) throw err('DUPLICATE_BANK_REFERENCE', 'this bank transaction reference was already recorded'); throw e; }
        await engine.post('wd:paid:' + id, 'WITHDRAWAL_PAID', [{ account: 'WITHDRAWAL_PAYABLE', amount: -w.debit_minor }, { account: 'STANDARD', amount: w.fee_minor }, { account: 'WITHDRAWAL_PAID', amount: w.net_minor }], { actor, txnType: 'WITHDRAWAL_PAID', ts: now, meta: { withdrawal: id, bankReference: ref } });
      }
      if ((action === 'reject' || action === 'cancel') && ['APPROVED', 'PROCESSING'].includes(w.status))
        await engine.post('wd:release:' + id, 'WITHDRAWAL_RELEASED', [{ account: 'WITHDRAWAL_PAYABLE', amount: -w.debit_minor }, { account: ben(w.recipient_id), amount: w.debit_minor }], { actor, txnType: 'WITHDRAWAL_RELEASED', ts: now, meta: { withdrawal: id, reason: note } });
      const u = await run('UPDATE withdrawal_requests SET status=?, updated_ms=? WHERE id=? AND status=?', a.to, now, id, w.status);
      need(u.changes === 1, 'INVALID_STATE', 'the withdrawal changed while you were working on it');
      await hist(id, a.kind, w.status, a.to, actor, note || null);
      await audit(actor, 'WITHDRAWAL_' + a.to, id, { from: w.status, note: note || null }); return view(await load(id));
    });
  }

  // ---- reads ----
  async function list(actor, status) {
    need(actor && ['ADMIN', 'SUPER_ADMIN', 'FINANCE', 'CHARITY_PARTNER'].includes(actor.role), 'FORBIDDEN');
    const rows = await all('SELECT * FROM withdrawal_requests' + (status ? ' WHERE status=?' : '') + ' ORDER BY requested_ms DESC LIMIT 200', ...(status ? [status] : []));
    return rows.filter(w => actor.role !== 'CHARITY_PARTNER' || w.requester_id === actor.id).map(view);
  }
  async function get1(id, actor) {
    need(actor && ['ADMIN', 'SUPER_ADMIN', 'FINANCE', 'CHARITY_PARTNER'].includes(actor.role), 'FORBIDDEN'); const w = await load(id);
    need(actor.role !== 'CHARITY_PARTNER' || w.requester_id === actor.id, 'FORBIDDEN');
    return { ...view(w), history: await all('SELECT kind, from_status, to_status, actor, actor_role, note, ts_ms FROM withdrawal_history WHERE withdrawal_id=? ORDER BY id', id),
      documents: await all('SELECT id, kind, mime, filename, uploaded_by, ts_ms FROM withdrawal_documents WHERE withdrawal_id=? ORDER BY id', id), payment: await get('SELECT bank_reference, amount_minor, paid_date, payout_bank, recorded_by, ts_ms FROM withdrawal_payments WHERE withdrawal_id=?', id) || null };
  }
  async function bankDetails(id, actor) {   // full details are for Finance only, and every read is audited
    need(actor && actor.role === 'FINANCE', 'FORBIDDEN', 'bank details are visible to Finance only'); const w = await load(id);
    await audit(actor, 'WITHDRAWAL_BANK_DETAILS_READ', id, {}); return { bankName: vault.open(w.bank_name_enc), holderName: vault.open(w.holder_name_enc), accountNumber: vault.open(w.account_enc) };
  }

  // ---- reconciliation ----
  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    const reserved = (await get("SELECT COALESCE(SUM(debit_minor),0) s FROM withdrawal_requests WHERE status IN ('APPROVED','PROCESSING')")).s;
    chk('Withdrawal reservations equal the approved and processing withdrawals', (await engine.balance('WITHDRAWAL_PAYABLE')) === reserved, { reserved });
    const paid = await get("SELECT COALESCE(SUM(net_minor),0) n, COALESCE(SUM(fee_minor),0) f, COUNT(*) c FROM withdrawal_requests WHERE status='PAID'");
    chk('Paid withdrawals equal the payout ledger', (await engine.balance('WITHDRAWAL_PAID')) === paid.n);
    chk('Every paid withdrawal has exactly one payment record with the exact net amount', (await get("SELECT COUNT(*) c FROM withdrawal_requests w WHERE w.status='PAID' AND NOT EXISTS (SELECT 1 FROM withdrawal_payments p WHERE p.withdrawal_id=w.id AND p.amount_minor=w.net_minor)")).c === 0
      && (await get("SELECT COUNT(*) c FROM withdrawal_payments p JOIN withdrawal_requests w ON w.id=p.withdrawal_id WHERE w.status<>'PAID'")).c === 0);
    chk('Withdrawal fees booked as Standard revenue equal the fees of paid withdrawals', (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM ledger WHERE type='WITHDRAWAL_PAID' AND account='STANDARD'")).s === paid.f);
  };
  return { quote, request, addDocument, transition, list, get: get1, bankDetails, SCHEMA };
}
module.exports = { attachWithdrawals, SCHEMA };
