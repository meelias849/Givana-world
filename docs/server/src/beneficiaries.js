'use strict';
// S8: restricted donation funds per beneficiary. A verified help-request donation is booked to that beneficiary's own restricted ledger account
// (BEN:<recipient id>). Funds for an unknown, unapproved or closed beneficiary wait in the unassigned pool (HELP_REQUEST_FUNDS) for an Admin decision.
// One beneficiary's money can never be used for another except by an explicit, documented Super Admin authorization. These balances are restricted
// obligations, never Givana income, and they can never go negative (overdraft guard in the posting path).
const M = require('./money');
const ACCOUNT = id => 'BEN:' + id;

async function attachBeneficiaries(engine) {
  const { get, all, tx, err, audit, authorize, actorId } = engine, F = engine.foundation;
  const ensureAccount = async id => await F.registerAccount({ code: ACCOUNT(id), label: 'Restricted donations held for beneficiary ' + id, grp: 'RESTRICTED', kind: 'RESTRICTED', mayGoNegative: 0 });
  const recipient = async id => await get('SELECT id, kind, name, status, target_minor FROM giving_recipients WHERE id=?', id);

  // Where a donation lands. Called inside the verified-payment transaction.
  engine.sinks.donationAccount = async caseId => {
    if (!caseId) return 'HELP_REQUEST_FUNDS';
    const r = await recipient(String(caseId));
    if (!r || r.status !== 'APPROVED') return 'HELP_REQUEST_FUNDS';   // held for an Admin decision, never guessed
    await ensureAccount(r.id); return ACCOUNT(r.id);
  };
  for (const r of await all("SELECT id FROM giving_recipients WHERE status IN ('APPROVED','CLOSED','SUSPENDED')")) await ensureAccount(r.id);   // recipients approved before this step

  const reasonOk = (v, n, what) => { if (!v || String(v).trim().length < n) throw err('REASON_REQUIRED', `${what} of at least ${n} characters is required`); };
  const amountOk = v => { if (!(Number.isSafeInteger(v) && v > 0)) throw err('BAD_AMOUNT', 'amount must be a positive whole number of cents'); };
  const keyOk = k => { if (typeof k !== 'string' || k.length < 8 || k.length > 100) throw err('BAD_REQUEST', 'idemKey of 8 to 100 characters required'); };

  async function balances(actor) {
    authorize(actor, 'ADMIN');
    const recs = await all('SELECT id, kind, name, status, target_minor FROM giving_recipients ORDER BY id');
    const rows = [];
    for (const r of recs) {
      const bal = await get('SELECT balance_minor b FROM ledger_balances WHERE account=?', ACCOUNT(r.id));
      const donated = (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM payments WHERE kind='HELP_DONATION' AND status='VERIFIED' AND case_id=?", r.id)).s;
      rows.push({ id: r.id, kind: r.kind, name: r.name, status: r.status, targetMinor: r.target_minor, donatedMinor: donated, balanceMinor: bal ? bal.b : 0, balance: M.fmt(bal ? bal.b : 0) });
    }
    return { unassignedMinor: await engine.balance('HELP_REQUEST_FUNDS'), unassigned: M.fmt(await engine.balance('HELP_REQUEST_FUNDS')), beneficiaries: rows };
  }

  // Admin moves money from the unassigned pool to an approved beneficiary (an authorized, audited, idempotent adjustment).
  async function assignUnallocated({ recipientId, amountMinor, reason, idemKey }, actor) {
    authorize(actor, 'ADMIN'); amountOk(amountMinor); reasonOk(reason, 10, 'a documented reason'); keyOk(idemKey);
    return await tx(async () => {
      const ev = 'assign:' + idemKey;
      if (await get('SELECT 1 x FROM finance_transactions WHERE event=?', ev)) return { duplicate: true };
      const r = await recipient(String(recipientId)); if (!r) throw err('NOT_FOUND', 'recipient');
      if (r.status !== 'APPROVED') throw err('RECIPIENT_NOT_ELIGIBLE', 'funds can only be assigned to an approved beneficiary');
      await ensureAccount(r.id);
      await engine.post(ev, 'DONATION_ASSIGNMENT', [{ account: 'HELP_REQUEST_FUNDS', amount: -amountMinor }, { account: ACCOUNT(r.id), amount: amountMinor }], { actor, txnType: 'DONATION_ASSIGNMENT', meta: { recipient: r.id, reason } });
      await audit(actor, 'DONATION_FUNDS_ASSIGNED', r.id, { amountMinor, reason }); return { assigned: true, recipientId: r.id, amountMinor };
    });
  }

  // Using one beneficiary's funds for another needs an explicit authorization reference and a Super Admin. Nothing else can do it.
  async function reassign({ fromId, toId, amountMinor, reason, authorizationRef, idemKey }, actor) {
    authorize(actor, 'SUPER_ADMIN'); amountOk(amountMinor); reasonOk(reason, 10, 'a documented reason'); reasonOk(authorizationRef, 5, 'the reference of the explicit authorization'); keyOk(idemKey);
    if (String(fromId) === String(toId)) throw err('BAD_REQUEST', 'source and destination must differ');
    return await tx(async () => {
      const ev = 'reassign:' + idemKey;
      if (await get('SELECT 1 x FROM finance_transactions WHERE event=?', ev)) return { duplicate: true };
      const a = await recipient(String(fromId)), b = await recipient(String(toId)); if (!a || !b) throw err('NOT_FOUND', 'recipient');
      if (b.status !== 'APPROVED') throw err('RECIPIENT_NOT_ELIGIBLE', 'the destination must be an approved beneficiary');
      await ensureAccount(a.id); await ensureAccount(b.id);
      await engine.post(ev, 'BENEFICIARY_FUNDS_REASSIGNMENT', [{ account: ACCOUNT(a.id), amount: -amountMinor }, { account: ACCOUNT(b.id), amount: amountMinor }], { actor, txnType: 'BENEFICIARY_FUNDS_REASSIGNMENT', meta: { from: a.id, to: b.id, reason, authorizationRef } });
      await audit(actor, 'BENEFICIARY_FUNDS_REASSIGNED', a.id + '->' + b.id, { amountMinor, reason, authorizationRef }); return { reassigned: true, amountMinor };
    });
  }

  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk);
    chk('Donation money only ever sits in restricted ledgers (never Standard or reward accounts)', (await get("SELECT COUNT(*) c FROM ledger WHERE type='ALLOCATION' AND payment_id IN (SELECT id FROM payments WHERE kind='HELP_DONATION') AND account NOT IN ('EXTERNAL','HELP_REQUEST_FUNDS') AND account NOT LIKE 'BEN:%'")).c === 0);
    chk('Every beneficiary ledger belongs to a known recipient', (await get("SELECT COUNT(*) c FROM ledger_accounts a WHERE a.code LIKE 'BEN:%' AND substr(a.code,5) NOT IN (SELECT id FROM giving_recipients)")).c === 0);
  };
  return { balances, assignUnallocated, reassign, ACCOUNT };
}
module.exports = { attachBeneficiaries, ACCOUNT };
