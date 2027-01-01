'use strict';
// MANUAL PAYMENTS (owner decision, Dec 2026): until a digital payment provider exists, a member may pay by bank transfer or mobile money and
// report it here. Money still enters the books through the SAME single door as every other payment (engine.ingestPaymentEvent, or the
// point-purchase intake), only after two different staff members have checked it against the real bank statement:
//   SUBMITTED (member: kind, amount, bank reference, date, receipt photo)
//   -> VERIFIED (an Admin, who is not the member, confirms the amount that really arrived)
//   -> APPROVED (a DIFFERENT Super Admin approves; only now is the payment posted; the books and any points follow the normal rules)
// or REJECTED (with a reason) / CANCELLED (by the member before verification).
// Kinds: REGISTRATION, MONTHLY, HELP_DONATION, POINT_PURCHASE. ETB only (international payments need a provider's FX data).
// The bank reference is the idempotency key of the money: one reference can be live once, and it is also the provider reference in the books.
// Queue order and billing month follow the time of approval, because that is the time the payment is verified and posted (the same rule as every provider).
const crypto = require('crypto'), M = require('./money');
const KINDS = ['REGISTRATION', 'MONTHLY', 'HELP_DONATION', 'POINT_PURCHASE'];
const FIXED = { REGISTRATION: 10000, MONTHLY: 10000 };   // approved local amounts: 100 ETB registration, 100 ETB monthly (minor units)
const MAX_RECEIPT = 1500000, MAX_OPEN = 5, MAX_AGE_DAYS = 60, MIMES = { 'image/jpeg': [0xff, 0xd8, 0xff], 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/webp': [0x52, 0x49, 0x46, 0x46] };
const SCHEMA = `
CREATE TABLE IF NOT EXISTS manual_payment_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS manual_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE,
  member TEXT NOT NULL REFERENCES members(member),
  kind TEXT NOT NULL CHECK (kind IN ('REGISTRATION','MONTHLY','HELP_DONATION','POINT_PURCHASE')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0), currency TEXT NOT NULL DEFAULT 'ETB' CHECK (currency = 'ETB'),
  case_id TEXT, bank_reference TEXT NOT NULL, paid_on TEXT NOT NULL, idem_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SUBMITTED','VERIFIED','APPROVED','REJECTED','CANCELLED')),
  verified_amount_minor INTEGER, verified_by TEXT, verified_ms INTEGER, verify_note TEXT,
  approved_by TEXT, approved_ms INTEGER, reject_reason TEXT, rejected_by TEXT, rejected_ms INTEGER, posted_ref TEXT,
  created_ms INTEGER NOT NULL, UNIQUE (member, idem_key)
);
CREATE TABLE IF NOT EXISTS manual_payment_receipts (
  payment_id INTEGER PRIMARY KEY REFERENCES manual_payments(id), mime TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL, data TEXT NOT NULL, created_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_manual_payments_status ON manual_payments(status, id);
CREATE INDEX IF NOT EXISTS idx_manual_payments_member ON manual_payments(member, id);
CREATE INDEX IF NOT EXISTS idx_manual_receipts_sha ON manual_payment_receipts(sha256);
CREATE UNIQUE INDEX IF NOT EXISTS ux_manual_bank_ref_live ON manual_payments(bank_reference) WHERE status IN ('SUBMITTED','VERIFIED','APPROVED');
`;

// `pay(event)` is the same dispatcher the webhook route uses; `purchases` is optional (point purchases).
async function attachManualPayments(engine, { purchases, pay } = {}) {
  const { db, get, all, run, tx, err, clock, audit, authorize } = engine;
  await db.exec(SCHEMA);
  const cfgGet = async k => { const r = await get('SELECT value FROM manual_payment_config WHERE key=?', k); return r ? r.value : null; };
  const cfgSet = async (k, v) => { await run('INSERT INTO manual_payment_config(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, String(v)); };
  const enabled = async () => (await cfgGet('enabled')) === '1';
  const refOf = bank => 'MAN-' + bank;

  const normRef = v => { const s = String(v === undefined || v === null ? '' : v).toUpperCase().replace(/\s+/g, ''); if (!/^[A-Z0-9][A-Z0-9\-_/.]{5,39}$/.test(s)) throw err('BAD_REQUEST', 'the bank or mobile-money reference must be 6 to 40 letters, digits or - _ / .'); return s; };
  const normDate = v => {
    const s = String(v || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw err('BAD_REQUEST', 'paidOn must be a date (YYYY-MM-DD)');
    const t = Date.parse(s + 'T00:00:00Z'); if (!Number.isFinite(t)) throw err('BAD_REQUEST', 'paidOn is not a real date');
    const now = clock(); if (t > now + 86400e3) throw err('BAD_REQUEST', 'the payment date cannot be in the future'); if (t < now - MAX_AGE_DAYS * 86400e3) throw err('BAD_REQUEST', `payments older than ${MAX_AGE_DAYS} days cannot be reported here; contact Givana`);
    return s;
  };
  function receiptOf(r) {
    if (!r || typeof r !== 'object' || typeof r.dataBase64 !== 'string') throw err('RECEIPT_REQUIRED', 'attach a photo of the receipt');
    const sig = MIMES[r.mime]; if (!sig) throw err('BAD_RECEIPT', 'the receipt must be a JPEG, PNG or WebP image');
    if (r.dataBase64.length > Math.ceil(MAX_RECEIPT * 4 / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(r.dataBase64)) throw err('BAD_RECEIPT', 'the receipt image is too large (1.5 MB at most) or not valid');
    const buf = Buffer.from(r.dataBase64, 'base64'); if (buf.length < 200 || buf.length > MAX_RECEIPT) throw err('BAD_RECEIPT', 'the receipt image is too small or too large (1.5 MB at most)');
    if (!sig.every((b, i) => buf[i] === b)) throw err('BAD_RECEIPT', 'the file is not really the image type it claims to be');
    return { mime: r.mime, buf, sha: crypto.createHash('sha256').update(buf).digest('hex') };
  }

  const view = (p, extra = {}) => ({ id: p.id, ref: p.ref, member: p.member, kind: p.kind, amountMinor: p.amount_minor, amount: M.fmt(p.amount_minor), caseId: p.case_id, bankReference: p.bank_reference, paidOn: p.paid_on, status: p.status,
    verifiedAmountMinor: p.verified_amount_minor, verifiedAmount: p.verified_amount_minor == null ? null : M.fmt(p.verified_amount_minor), verifiedBy: p.verified_by, verifiedMs: p.verified_ms, verifyNote: p.verify_note,
    approvedBy: p.approved_by, approvedMs: p.approved_ms, rejectReason: p.reject_reason, createdMs: p.created_ms, ...extra });

  async function settings() { return { enabled: await enabled(), instructions: (await cfgGet('instructions')) || '', kinds: KINDS, fixedAmounts: { REGISTRATION: M.fmt(FIXED.REGISTRATION), MONTHLY: M.fmt(FIXED.MONTHLY) }, currency: 'ETB', receiptMaxBytes: MAX_RECEIPT }; }
  async function configure(d, actor) {
    authorize(actor, 'SUPER_ADMIN'); d = d || {};
    if (d.instructions !== undefined) { const t = String(d.instructions); if (t.length > 2000) throw err('BAD_REQUEST', 'instructions are limited to 2000 characters'); await cfgSet('instructions', t); }
    if (d.enabled !== undefined) { if (d.enabled && !String((await cfgGet('instructions')) || '').trim()) throw err('BAD_REQUEST', 'write the payment instructions (bank or mobile-money account details) before turning this on'); await cfgSet('enabled', d.enabled ? '1' : '0'); }
    await audit(actor, 'MANUAL_PAYMENTS_CONFIGURED', null, { enabled: await enabled() }); return await settings();
  }

  async function submit({ member, kind, amount, bankReference, paidOn, caseId, receipt, idemKey }) {
    if (!(await enabled())) throw err('FEATURE_DISABLED', 'manual payments are not open yet');
    if (typeof idemKey !== 'string' || idemKey.length < 8 || idemKey.length > 100) throw err('BAD_REQUEST', 'idemKey of 8 to 100 characters required');
    if (!KINDS.includes(kind)) throw err('BAD_REQUEST', 'kind must be ' + KINDS.join(', '));
    const minor = M.toMinor(amount); if (!(Number.isInteger(minor) && minor > 0)) throw err('BAD_AMOUNT', 'enter the amount paid');
    if (FIXED[kind] && minor !== FIXED[kind]) throw err('BAD_AMOUNT', `the ${kind === 'REGISTRATION' ? 'registration fee' : 'monthly contribution'} is ${M.fmt(FIXED[kind])} ETB`);
    if (kind === 'HELP_DONATION' && !/^[A-Za-z0-9_-]{1,60}$/.test(String(caseId || ''))) throw err('BAD_REQUEST', 'choose the help request you are donating to');
    const bank = normRef(bankReference), day = normDate(paidOn), rc = receiptOf(receipt);
    return await tx(async () => {
      const m = await get('SELECT status FROM members WHERE member=?', member); if (!m) throw err('NOT_FOUND', 'member not found');
      const dup = await get('SELECT * FROM manual_payments WHERE member=? AND idem_key=?', member, idemKey);
      if (dup) { if (dup.bank_reference !== bank || dup.amount_minor !== minor || dup.kind !== kind) throw err('IDEMPOTENCY_CONFLICT', 'this key was already used for a different payment'); return view(dup, { duplicate: true }); }
      if ((await get("SELECT COUNT(*) c FROM manual_payments WHERE member=? AND status IN ('SUBMITTED','VERIFIED')", member)).c >= MAX_OPEN) throw err('TOO_MANY_OPEN', `you already have ${MAX_OPEN} payments waiting; wait for them to be checked`);
      if (await get("SELECT id FROM manual_payments WHERE bank_reference=? AND status IN ('SUBMITTED','VERIFIED','APPROVED')", bank)) throw err('DUPLICATE_REFERENCE', 'this bank reference was already reported');
      const ref = 'MP-' + crypto.randomBytes(6).toString('hex').toUpperCase(), ts = clock();
      const id = Number((await run("INSERT INTO manual_payments(ref,member,kind,amount_minor,currency,case_id,bank_reference,paid_on,idem_key,status,created_ms) VALUES (?,?,?,?,?,?,?,?,?,'SUBMITTED',?)", ref, member, kind, minor, 'ETB', kind === 'HELP_DONATION' ? String(caseId) : null, bank, day, idemKey, ts)).lastInsertRowid);
      await run('INSERT INTO manual_payment_receipts(payment_id,mime,size_bytes,sha256,data,created_ms) VALUES (?,?,?,?,?,?)', id, rc.mime, rc.buf.length, rc.sha, rc.buf.toString('base64'), ts);
      await audit({ role: 'MEMBER', id: member }, 'MANUAL_PAYMENT_SUBMITTED', ref, { kind, amount: minor, bank });
      return view(await get('SELECT * FROM manual_payments WHERE id=?', id));
    });
  }
  const mine = async member => (await all('SELECT * FROM manual_payments WHERE member=? ORDER BY id DESC LIMIT 100', member)).map(p => view(p));
  async function cancel(id, member) {
    return await tx(async () => {
      const p = await get('SELECT * FROM manual_payments WHERE id=? AND member=?', Number(id), member); if (!p) throw err('NOT_FOUND', 'payment not found');
      if (p.status !== 'SUBMITTED') throw err('BAD_STATUS', 'only a payment that has not been checked yet can be cancelled');
      await run("UPDATE manual_payments SET status='CANCELLED' WHERE id=? AND status='SUBMITTED'", p.id); await audit({ role: 'MEMBER', id: member }, 'MANUAL_PAYMENT_CANCELLED', p.ref, {});
      return view(await get('SELECT * FROM manual_payments WHERE id=?', p.id));
    });
  }

  const checker = actor => { if (!actor || actor.role !== 'FINANCE') authorize(actor, 'ADMIN'); };
  async function adminList(actor, status) {
    checker(actor); const st = status && ['SUBMITTED', 'VERIFIED', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(status) ? status : null;
    const rows = await all(`SELECT p.*, r.sha256, r.size_bytes, (SELECT COUNT(*) FROM manual_payment_receipts r2 WHERE r2.sha256 = r.sha256 AND r2.payment_id <> p.id) AS same_receipt FROM manual_payments p LEFT JOIN manual_payment_receipts r ON r.payment_id = p.id ${st ? 'WHERE p.status = ?' : ''} ORDER BY p.id DESC LIMIT 300`, ...(st ? [st] : []));
    return rows.map(p => view(p, { receiptBytes: p.size_bytes, receiptSeenBefore: p.same_receipt > 0 }));
  }
  async function receipt(id, actor) {
    checker(actor); const r = await get('SELECT mime, data FROM manual_payment_receipts WHERE payment_id=?', Number(id)); if (!r) throw err('NOT_FOUND', 'no receipt');
    await audit(actor, 'MANUAL_RECEIPT_VIEWED', String(id), {}); return { mime: r.mime, dataBase64: r.data };
  }

  // The Admin compares the report with the real bank statement and types the amount that really arrived.
  async function verify(id, { verifiedAmount, note } = {}, actor) {
    checker(actor);
    const minor = M.toMinor(verifiedAmount); if (!(Number.isInteger(minor) && minor > 0)) throw err('BAD_AMOUNT', 'enter the amount you see on the bank statement');
    return await tx(async () => {
      const p = await get('SELECT * FROM manual_payments WHERE id=?', Number(id)); if (!p) throw err('NOT_FOUND', 'payment not found');
      if (p.status !== 'SUBMITTED') throw err('BAD_STATUS', 'this payment is not waiting to be checked');
      if (String(actor.id) === String(p.member)) throw err('FORBIDDEN', 'you cannot check your own payment');
      if (FIXED[p.kind] && minor !== FIXED[p.kind]) throw err('BAD_AMOUNT', `the amount for this kind must be ${M.fmt(FIXED[p.kind])} ETB; reject the payment if the bank shows a different amount`);
      await run("UPDATE manual_payments SET status='VERIFIED', verified_amount_minor=?, verified_by=?, verified_ms=?, verify_note=? WHERE id=? AND status='SUBMITTED'", minor, String(actor.id), clock(), note ? String(note).slice(0, 500) : null, p.id);
      await audit(actor, 'MANUAL_PAYMENT_VERIFIED', p.ref, { declared: p.amount_minor, verified: minor });
      return view(await get('SELECT * FROM manual_payments WHERE id=?', p.id));
    });
  }
  async function reject(id, reason, actor) {
    checker(actor); const why = String(reason || '').trim(); if (why.length < 5) throw err('REASON_REQUIRED', 'give a reason of at least 5 characters');
    return await tx(async () => {
      const p = await get('SELECT * FROM manual_payments WHERE id=?', Number(id)); if (!p) throw err('NOT_FOUND', 'payment not found');
      if (!['SUBMITTED', 'VERIFIED'].includes(p.status)) throw err('BAD_STATUS', 'this payment can no longer be rejected');
      await run("UPDATE manual_payments SET status='REJECTED', reject_reason=?, rejected_by=?, rejected_ms=? WHERE id=? AND status IN ('SUBMITTED','VERIFIED')", why.slice(0, 500), String(actor.id), clock(), p.id);
      await audit(actor, 'MANUAL_PAYMENT_REJECTED', p.ref, { reason: why.slice(0, 200) });
      return view(await get('SELECT * FROM manual_payments WHERE id=?', p.id));
    });
  }

  // Second signature. Only now does the money enter the books, through the normal door, so every normal rule applies.
  async function approve(id, actor) {
    authorize(actor, 'ADMIN'); if (typeof pay !== 'function') throw err('NOT_CONFIGURED', 'payment posting is not connected');
    const p = await get('SELECT * FROM manual_payments WHERE id=?', Number(id)); if (!p) throw err('NOT_FOUND', 'payment not found');
    if (p.status === 'APPROVED') return view(p, { duplicate: true });
    if (p.status !== 'VERIFIED') throw err('BAD_STATUS', 'Finance or an Admin must check this payment against the bank statement first');
    if (String(actor.id) === String(p.verified_by)) throw err('SEPARATION_OF_DUTIES', 'another Admin or the Super Admin must approve a payment that you checked');
    if (String(actor.id) === String(p.member)) throw err('FORBIDDEN', 'you cannot approve your own payment');
    const ev = { provider: 'MANUAL', providerRef: refOf(p.bank_reference), status: 'SUCCEEDED', kind: p.kind, member: p.member, caseId: p.case_id || undefined, amountMinor: p.verified_amount_minor, currency: 'ETB' };
    if (p.kind === 'POINT_PURCHASE') {
      if (!purchases) throw err('NOT_CONFIGURED', 'point purchases are not connected');
      const it = await purchases.createIntent({ member: p.member, amount: (p.verified_amount_minor / 100).toFixed(2), idemKey: 'manual:' + p.ref }); ev.intentRef = it.ref;
    }
    const res = await pay(ev);
    const ok = res && (res.allocated || res.credited || res.duplicate);
    if (!ok) throw err('PAYMENT_NOT_POSTED', 'the payment was not accepted by the books: ' + String((res && (res.reason || res.hold)) || 'unknown reason') + '. It stays checked; fix the cause and approve again.');
    return await tx(async () => {
      await run("UPDATE manual_payments SET status='APPROVED', approved_by=?, approved_ms=?, posted_ref=? WHERE id=? AND status='VERIFIED'", String(actor.id), clock(), ev.providerRef, p.id);
      await audit(actor, 'MANUAL_PAYMENT_APPROVED', p.ref, { kind: p.kind, amount: p.verified_amount_minor, verifiedBy: p.verified_by });
      return view(await get('SELECT * FROM manual_payments WHERE id=?', p.id), { posted: true });
    });
  }

  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    chk('Every approved manual payment is in the books once, for the checked amount', (await get(`SELECT COUNT(*) c FROM manual_payments m WHERE m.status='APPROVED' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.provider='MANUAL' AND p.provider_ref = 'MAN-' || m.bank_reference AND p.amount_minor = m.verified_amount_minor) AND NOT EXISTS (SELECT 1 FROM point_purchases pp WHERE pp.provider='MANUAL' AND pp.provider_ref = 'MAN-' || m.bank_reference AND pp.gross_minor = m.verified_amount_minor)`)).c === 0);
    chk('Two different people signed every approved manual payment (checker is not the approver)', (await get("SELECT COUNT(*) c FROM manual_payments WHERE status='APPROVED' AND (verified_by IS NULL OR approved_by IS NULL OR verified_by = approved_by)")).c === 0);
    chk('Every approved manual payment has a receipt on file', (await get("SELECT COUNT(*) c FROM manual_payments m WHERE m.status='APPROVED' AND NOT EXISTS (SELECT 1 FROM manual_payment_receipts r WHERE r.payment_id=m.id)")).c === 0);
  };
  return { settings, configure, submit, mine, cancel, adminList, receipt, verify, reject, approve, KINDS };
}
module.exports = { attachManualPayments, SCHEMA };
