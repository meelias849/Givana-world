'use strict';
// S10: sponsor campaigns, prepaid budgets, challenge bonuses and direct beneficiary support (owner decisions 15 Nov and the autonomous-development rules).
//  * Bonuses are funded ONLY from the sponsor's prepaid budget (one budget ledger per sponsor, SPB:<id>). Givana never funds a bonus. A campaign draws
//    its own allocation (CMP:<id>) from the sponsor budget when activated; a bonus is created only inside that allocation (row-locked check in the posting path).
//  * Sponsor money is a liability, never Givana income. Closing a campaign returns the unused allocation to the sponsor budget (rollover). A refund is a separate,
//    explicit Finance-paid request. Service fees are separate from budgets and are not collected here (open question, no fee is invented).
//  * 1 point = 1 ETB, whole points. A participant either takes the bonus into the wallet (separate CAMPAIGN_BONUS category) or directs it to an approved beneficiary;
//    a directed bonus becomes ETB held for that beneficiary (restricted ledger) and is paid out through the withdrawal workflow, never from the A-F pool or Standard.
//  * Seven separate records: funding, completion, entitlement, choice (on the entitlement), point transfer, beneficiary balance (ledger) and ETB payout (withdrawals).
const crypto = require('node:crypto');
const M = require('./money');
const FX = require('./fx');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS campaign_funding (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, sponsor_id TEXT NOT NULL, idem_key TEXT NOT NULL, amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  status TEXT NOT NULL CHECK (status IN ('PENDING','VERIFIED')), provider TEXT, provider_ref TEXT, provider_fee_minor INTEGER NOT NULL DEFAULT 0, gross_paid_minor INTEGER,
  created_ms INTEGER NOT NULL, verified_ms INTEGER, UNIQUE (sponsor_id, idem_key), UNIQUE (provider, provider_ref)
);
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY, sponsor_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT,
  status TEXT NOT NULL CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','REJECTED','ACTIVE','PAUSED','CLOSED')),
  bonus_mode TEXT NOT NULL CHECK (bonus_mode IN ('WALLET','DIRECT_ONLY','CHOICE')), verification TEXT NOT NULL CHECK (verification IN ('SPONSOR','ADMIN')),
  beneficiary_scope TEXT NOT NULL CHECK (beneficiary_scope IN ('ANY_APPROVED','LIST')), budget_minor INTEGER NOT NULL CHECK (budget_minor > 0),
  allocated_minor INTEGER NOT NULL DEFAULT 0, returned_minor INTEGER NOT NULL DEFAULT 0, starts_ms INTEGER, ends_ms INTEGER,
  decided_by TEXT, note TEXT, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_beneficiaries (campaign_id TEXT NOT NULL REFERENCES campaigns(id), recipient_id TEXT NOT NULL REFERENCES giving_recipients(id), PRIMARY KEY (campaign_id, recipient_id));
CREATE TABLE IF NOT EXISTS campaign_challenges (
  id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id TEXT NOT NULL REFERENCES campaigns(id), title TEXT NOT NULL, requirement TEXT,
  bonus_points INTEGER NOT NULL CHECK (bonus_points > 0), max_completions INTEGER CHECK (max_completions IS NULL OR max_completions > 0), created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS challenge_completions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, challenge_id INTEGER NOT NULL REFERENCES campaign_challenges(id), campaign_id TEXT NOT NULL REFERENCES campaigns(id), participant TEXT NOT NULL,
  note TEXT, status TEXT NOT NULL CHECK (status IN ('SUBMITTED','VERIFIED','REJECTED')), submitted_ms INTEGER NOT NULL, decided_by TEXT, decided_ms INTEGER, decision_note TEXT,
  UNIQUE (challenge_id, participant)
);
CREATE TABLE IF NOT EXISTS bonus_entitlements (
  id INTEGER PRIMARY KEY AUTOINCREMENT, completion_id INTEGER NOT NULL UNIQUE REFERENCES challenge_completions(id), campaign_id TEXT NOT NULL REFERENCES campaigns(id), participant TEXT NOT NULL,
  points INTEGER NOT NULL CHECK (points > 0), status TEXT NOT NULL CHECK (status IN ('EARNED','TO_WALLET','DIRECTED')), earned_ms INTEGER NOT NULL, chosen_ms INTEGER, recipient_id TEXT, wallet_entry_id INTEGER
);
CREATE TABLE IF NOT EXISTS point_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, entitlement_id INTEGER NOT NULL UNIQUE REFERENCES bonus_entitlements(id), campaign_id TEXT NOT NULL, participant TEXT NOT NULL,
  recipient_id TEXT NOT NULL REFERENCES giving_recipients(id), points INTEGER NOT NULL CHECK (points > 0), etb_minor INTEGER NOT NULL CHECK (etb_minor > 0), created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sponsor_refunds (
  id TEXT PRIMARY KEY, sponsor_id TEXT NOT NULL, amount_minor INTEGER NOT NULL CHECK (amount_minor > 0), status TEXT NOT NULL CHECK (status IN ('REQUESTED','PAID','REJECTED')),
  idem_key TEXT NOT NULL, bank_reference TEXT UNIQUE, requested_ms INTEGER NOT NULL, decided_ms INTEGER, decided_by TEXT, note TEXT, UNIQUE (sponsor_id, idem_key)
);
CREATE INDEX IF NOT EXISTS ix_completions_campaign ON challenge_completions(campaign_id, status);
CREATE INDEX IF NOT EXISTS ix_entitlements_participant ON bonus_entitlements(participant, status);
CREATE TRIGGER IF NOT EXISTS pt_no_update BEFORE UPDATE ON point_transfers BEGIN SELECT RAISE(ABORT,'point transfers are append-only'); END;
CREATE TRIGGER IF NOT EXISTS pt_no_delete BEFORE DELETE ON point_transfers BEGIN SELECT RAISE(ABORT,'point transfers are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ent_no_delete BEFORE DELETE ON bonus_entitlements BEGIN SELECT RAISE(ABORT,'bonus entitlements are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS comp_no_delete BEFORE DELETE ON challenge_completions BEGIN SELECT RAISE(ABORT,'challenge completions are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS cfund_no_delete BEFORE DELETE ON campaign_funding BEGIN SELECT RAISE(ABORT,'campaign funding is never deleted'); END;
CREATE TRIGGER IF NOT EXISTS camp_no_delete BEFORE DELETE ON campaigns BEGIN SELECT RAISE(ABORT,'campaigns are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS sref_no_delete BEFORE DELETE ON sponsor_refunds BEGIN SELECT RAISE(ABORT,'sponsor refunds are never deleted'); END;
`;
const MODES = ['WALLET', 'DIRECT_ONLY', 'CHOICE'];

async function attachCampaigns(engine, wallet) {
  const { get, all, run, tx, err, clock, audit, actorId } = engine, F = engine.foundation;
  engine.db.exec(SCHEMA);
  await wallet.registerCategory({ code: 'CAMPAIGN_BONUS', label: 'Campaign bonus points', transferable: 0, spendable: 0 })   // sponsor-funded money: it cannot be sent, gifted or charged a fee to Edir until the owner decides;
  const SPB = id => 'SPB:' + id, CMP = id => 'CMP:' + id, BEN = id => 'BEN:' + id, PV = async () => await F.pointValueMinor(clock());
  const need = (c, code, msg) => { if (!c) throw err(code, msg); };
  const role = (a, ...r) => need(a && r.includes(a.role), 'FORBIDDEN', 'your role cannot do this');
  const key = k => need(typeof k === 'string' && k.length >= 8 && k.length <= 100, 'BAD_REQUEST', 'idemKey of 8 to 100 characters required');
  const money = v => need(Number.isSafeInteger(v) && v > 0, 'BAD_AMOUNT', 'amount must be a positive whole number of cents');
  const text = (v, min, max, what) => { need(typeof v === 'string' && v.trim().length >= min && v.trim().length <= max, 'BAD_REQUEST', `${what} must be ${min} to ${max} characters`); return v.trim(); };
  const ensure = async (code, label, grp, kind) => await F.registerAccount({ code, label, grp, kind, mayGoNegative: 0 });
  const loadC = async id => { const c = await get('SELECT * FROM campaigns WHERE id=?', id); need(c, 'NOT_FOUND', 'campaign'); return c; };
  const own = (c, a) => need(a && a.role === 'SPONSOR' && a.id === c.sponsor_id, 'FORBIDDEN', 'only the campaign\'s sponsor can do this');
  const cView = c => ({ id: c.id, sponsorId: c.sponsor_id, title: c.title, description: c.description, status: c.status, bonusMode: c.bonus_mode, verification: c.verification, beneficiaryScope: c.beneficiary_scope, budgetMinor: c.budget_minor, allocatedMinor: c.allocated_minor, returnedMinor: c.returned_minor, startsMs: c.starts_ms, endsMs: c.ends_ms });
  const setStatus = async (c, from, to, actor, note) => {
    const u = await run('UPDATE campaigns SET status=?, updated_ms=?, decided_by=COALESCE(?,decided_by), note=COALESCE(?,note) WHERE id=? AND status=?', to, clock(), actor ? actorId(actor) : null, note || null, c.id, from);
    need(u.changes === 1, 'INVALID_STATE', 'the campaign changed while you were working on it');
  };

  // ================= sponsor prepaid budget (funding intent + verified payment) =================
  async function createFundingIntent({ amountMinor, idemKey }, actor) {
    role(actor, 'SPONSOR'); money(amountMinor); key(idemKey);
    return await tx(async () => {
      const dup = await get('SELECT * FROM campaign_funding WHERE sponsor_id=? AND idem_key=?', actor.id, idemKey);
      if (dup) { need(dup.amount_minor === amountMinor, 'IDEMPOTENCY_CONFLICT', 'this key was already used for a different amount'); return { ref: dup.ref, status: dup.status, amountMinor: dup.amount_minor, duplicate: true }; }
      const ref = 'CF-' + crypto.randomBytes(8).toString('hex').toUpperCase();
      await run("INSERT INTO campaign_funding(ref,sponsor_id,idem_key,amount_minor,status,created_ms) VALUES (?,?,?,?, 'PENDING', ?)", ref, actor.id, idemKey, amountMinor, clock());
      await audit(actor, 'CAMPAIGN_FUNDING_INTENT', ref, { amountMinor }); return { ref, status: 'PENDING', amountMinor };
    });
  }
  // Called only from the signature-checked webhook. Money enters the books only for a verified, matching ETB payment; any gap is held for Finance.
  async function ingestFunding(e) {
    if (e && e.sandbox && engine.env === 'production') throw err('SANDBOX_NOT_ALLOWED', 'sandbox payments are refused in production');
    if (!e || !e.provider || !e.providerRef) throw err('BAD_EVENT');
    const rej = async reason => { await run('INSERT INTO payment_events_rejected(ts_ms,provider,provider_ref,status,reason) VALUES (?,?,?,?,?)', clock(), e.provider, e.providerRef, e.status || null, 'CAMPAIGN_BUDGET:' + reason); return { credited: false, reason }; };
    if (e.status !== 'SUCCEEDED') return await rej('NOT_SUCCEEDED');
    if (e.currency !== 'ETB') return await rej('CURRENCY_NOT_SUPPORTED');   // foreign-currency budgets come after the FX flow is attached to budgets
    const res = FX.resolve(e);
    return await tx(async () => {
      if (await get('SELECT 1 x FROM campaign_funding WHERE provider=? AND provider_ref=?', e.provider, e.providerRef)) return { credited: false, duplicate: true };
      const f = e.intentRef ? await get('SELECT * FROM campaign_funding WHERE ref=?', String(e.intentRef)) : null;
      if (!f) return await rej('UNKNOWN_INTENT'); if (f.status !== 'PENDING') return await rej('INTENT_ALREADY_PAID'); if (e.amountMinor !== f.amount_minor) return await rej('AMOUNT_MISMATCH');
      if (res.hold) {
        await run('INSERT OR IGNORE INTO reconciliation_cases(provider,provider_ref,reason,detail,payload,status,created_ms) VALUES (?,?,?,?,?,?,?)', e.provider, e.providerRef, res.hold, res.detail ? JSON.stringify(res.detail) : null, JSON.stringify(e), 'OPEN', clock());
        await audit(null, 'RECONCILIATION_REQUIRED', e.providerRef, { provider: e.provider, reason: res.hold, kind: 'CAMPAIGN_BUDGET' });
        return { credited: false, reason: 'RECONCILIATION_REQUIRED', hold: res.hold };
      }
      await ensure(SPB(f.sponsor_id), 'Prepaid campaign budget of sponsor ' + f.sponsor_id + ' (a liability, never income)', 'SPONSOR', 'LIABILITY');
      const ts = clock();
      await engine.post('cfund:' + f.id, 'CAMPAIGN_BUDGET_FUNDED', [{ account: 'EXTERNAL', amount: -f.amount_minor }, { account: SPB(f.sponsor_id), amount: f.amount_minor }], { ts, txnType: 'CAMPAIGN_BUDGET_FUNDED', meta: { provider: e.provider, ref: e.providerRef, intent: f.ref, sponsor: f.sponsor_id, providerFeeMinor: res.fee } });
      await run("UPDATE campaign_funding SET status='VERIFIED', provider=?, provider_ref=?, provider_fee_minor=?, gross_paid_minor=?, verified_ms=? WHERE id=? AND status='PENDING'", e.provider, e.providerRef, res.fee, res.grossPaid, ts, f.id);
      await audit(null, 'CAMPAIGN_BUDGET_FUNDED', f.ref, { sponsor: f.sponsor_id, amountMinor: f.amount_minor }); return { credited: true, sponsorId: f.sponsor_id, amountMinor: f.amount_minor };
    });
  }
  async function sponsorSummary(actor) {
    role(actor, 'SPONSOR'); const id = actor.id, bal = (await get('SELECT balance_minor b FROM ledger_balances WHERE account=?', SPB(id))) || { b: 0 };
    const camps = await all("SELECT status, COUNT(*) n, COALESCE(SUM(allocated_minor-returned_minor),0) held FROM campaigns WHERE sponsor_id=? GROUP BY status", id);
    return { budgetAvailableMinor: bal.b, budgetAvailable: M.fmt(bal.b), campaigns: camps };
  }

  // ================= campaign lifecycle =================
  async function createCampaign(d, actor) {
    role(actor, 'SPONSOR'); const title = text(d.title, 3, 120, 'title'); money(d.budgetMinor);
    need(MODES.includes(d.bonusMode), 'BAD_REQUEST', 'bonusMode must be WALLET, DIRECT_ONLY or CHOICE'); need(['SPONSOR', 'ADMIN'].includes(d.verification || 'SPONSOR'), 'BAD_REQUEST', 'verification must be SPONSOR or ADMIN');
    const scope = d.beneficiaryScope || 'ANY_APPROVED'; need(['ANY_APPROVED', 'LIST'].includes(scope), 'BAD_REQUEST', 'beneficiaryScope must be ANY_APPROVED or LIST');
    const ids = Array.isArray(d.beneficiaryIds) ? [...new Set(d.beneficiaryIds.map(String))] : [];
    if (scope === 'LIST') need(ids.length >= 1 && ids.length <= 50, 'BAD_REQUEST', 'a list of 1 to 50 beneficiaries is required'); else need(ids.length === 0, 'BAD_REQUEST', 'a list is only for the LIST scope');
    if (d.bonusMode === 'WALLET') need(ids.length === 0 && scope === 'ANY_APPROVED', 'BAD_REQUEST', 'beneficiaries do not apply to a wallet-only campaign');
    for (const t of [d.startsMs, d.endsMs]) need(t == null || Number.isSafeInteger(t), 'BAD_REQUEST', 'dates must be millisecond timestamps'); need(d.startsMs == null || d.endsMs == null || d.endsMs > d.startsMs, 'BAD_REQUEST', 'the end must be after the start');
    return await tx(async () => {
      for (const rid of ids) { const r = await get('SELECT id, submitted_by FROM giving_recipients WHERE id=?', rid); need(r, 'NOT_FOUND', 'beneficiary ' + rid); need(!(r.submitted_by && String(r.submitted_by).endsWith(':' + actor.id)), 'CONFLICT_OF_INTEREST', 'a sponsor cannot list a beneficiary they submitted themselves'); }
      const id = 'CP-' + crypto.randomBytes(6).toString('hex').toUpperCase(), now = clock();
      await run("INSERT INTO campaigns(id,sponsor_id,title,description,status,bonus_mode,verification,beneficiary_scope,budget_minor,starts_ms,ends_ms,created_ms,updated_ms) VALUES (?,?,?,?,'DRAFT',?,?,?,?,?,?,?,?)",
        id, actor.id, title, d.description ? String(d.description).slice(0, 2000) : null, d.bonusMode, d.verification || 'SPONSOR', scope, d.budgetMinor, d.startsMs || null, d.endsMs || null, now, now);
      for (const rid of ids) await run('INSERT INTO campaign_beneficiaries(campaign_id,recipient_id) VALUES (?,?)', id, rid);
      await audit(actor, 'CAMPAIGN_CREATED', id, { budgetMinor: d.budgetMinor, mode: d.bonusMode }); return cView(await loadC(id));
    });
  }
  async function addChallenge(campaignId, d, actor) {
    const c = await loadC(campaignId); own(c, actor); need(c.status === 'DRAFT', 'INVALID_STATE', 'challenges can only be added to a draft campaign');
    need(Number.isSafeInteger(d.bonusPoints) && d.bonusPoints > 0, 'BAD_AMOUNT', 'the bonus must be a whole number of points'); need(d.bonusPoints * (await PV()) <= c.budget_minor, 'BAD_AMOUNT', 'one bonus cannot exceed the campaign budget');
    need(d.maxCompletions == null || (Number.isSafeInteger(d.maxCompletions) && d.maxCompletions > 0), 'BAD_REQUEST', 'maxCompletions must be a positive whole number');
    const r = await run('INSERT INTO campaign_challenges(campaign_id,title,requirement,bonus_points,max_completions,created_ms) VALUES (?,?,?,?,?,?)', c.id, text(d.title, 3, 120, 'title'), d.requirement ? String(d.requirement).slice(0, 2000) : null, d.bonusPoints, d.maxCompletions || null, clock());
    await audit(actor, 'CAMPAIGN_CHALLENGE_ADDED', c.id, { bonusPoints: d.bonusPoints }); return { challengeId: Number(r.lastInsertRowid) };
  }
  async function submitCampaign(id, actor) {
    return await tx(async () => { const c = await loadC(id); own(c, actor); need((await get('SELECT COUNT(*) n FROM campaign_challenges WHERE campaign_id=?', id)).n >= 1, 'BAD_REQUEST', 'add at least one challenge first'); await setStatus(c, 'DRAFT', 'SUBMITTED', actor); await audit(actor, 'CAMPAIGN_SUBMITTED', id, {}); return cView(await loadC(id)); });
  }
  async function decideCampaign(id, decision, note, actor) {
    role(actor, 'ADMIN'); need(['approve', 'reject'].includes(decision), 'BAD_REQUEST', 'decision must be approve or reject'); need(typeof note === 'string' && note.trim().length >= 10, 'REASON_REQUIRED', 'a documented note of at least 10 characters is required');
    return await tx(async () => {
      const c = await loadC(id); need(c.status === 'SUBMITTED', 'INVALID_STATE', 'only a submitted campaign can be decided');
      if (decision === 'approve') for (const b of await all('SELECT recipient_id FROM campaign_beneficiaries WHERE campaign_id=?', id)) need(await get("SELECT 1 x FROM giving_recipients WHERE id=? AND status='APPROVED'", b.recipient_id), 'RECIPIENT_NOT_ELIGIBLE', 'listed beneficiary ' + b.recipient_id + ' is not approved');
      await setStatus(c, 'SUBMITTED', decision === 'approve' ? 'APPROVED' : 'REJECTED', actor, note); await audit(actor, 'CAMPAIGN_' + (decision === 'approve' ? 'APPROVED' : 'REJECTED'), id, { note }); return cView(await loadC(id));
    });
  }
  async function activateCampaign(id, actor) {
    return await tx(async () => {
      const c = await loadC(id); own(c, actor); need(c.status === 'APPROVED', 'INVALID_STATE', 'only an approved campaign can start');
      await ensure(SPB(c.sponsor_id), 'Prepaid campaign budget of sponsor ' + c.sponsor_id + ' (a liability, never income)', 'SPONSOR', 'LIABILITY'); await ensure(CMP(c.id), 'Budget allocated to campaign ' + c.id + ' (a liability, never income)', 'SPONSOR', 'LIABILITY');
      try { await engine.post('cmpalloc:' + c.id, 'CAMPAIGN_ALLOCATED', [{ account: SPB(c.sponsor_id), amount: -c.budget_minor }, { account: CMP(c.id), amount: c.budget_minor }], { txnType: 'CAMPAIGN_ALLOCATED', actor, meta: { campaign: c.id } }); }
      catch (e) { if (e.code === 'INSUFFICIENT_FUNDS') throw err('SPONSOR_BUDGET_NOT_FUNDED', 'the prepaid budget must cover the campaign before it can start'); throw e; }
      await run('UPDATE campaigns SET allocated_minor=? WHERE id=?', c.budget_minor, c.id); await setStatus(c, 'APPROVED', 'ACTIVE', actor); await audit(actor, 'CAMPAIGN_ACTIVATED', id, { budgetMinor: c.budget_minor }); return cView(await loadC(id));
    });
  }
  async function pauseResume(id, to, actor) {
    return await tx(async () => { const c = await loadC(id); need(actor && (actor.role === 'ADMIN' || (actor.role === 'SPONSOR' && actor.id === c.sponsor_id)), 'FORBIDDEN'); await setStatus(c, to === 'PAUSED' ? 'ACTIVE' : 'PAUSED', to, actor); await audit(actor, 'CAMPAIGN_' + to, id, {}); return cView(await loadC(id)); });
  }
  async function closeCampaign(id, actor) {
    return await tx(async () => {
      const c = await loadC(id); need(actor && (actor.role === 'ADMIN' || (actor.role === 'SPONSOR' && actor.id === c.sponsor_id)), 'FORBIDDEN'); need(['ACTIVE', 'PAUSED'].includes(c.status), 'INVALID_STATE', 'only an active or paused campaign can be closed');
      const left = (await get('SELECT balance_minor b FROM ledger_balances WHERE account=?', CMP(c.id))).b;
      if (left > 0) await engine.post('cmpclose:' + c.id, 'CAMPAIGN_CLOSED_RETURN', [{ account: CMP(c.id), amount: -left }, { account: SPB(c.sponsor_id), amount: left }], { txnType: 'CAMPAIGN_CLOSED_RETURN', actor, meta: { campaign: c.id } });   // unused budget goes back to the sponsor, never to Givana
      await run('UPDATE campaigns SET returned_minor=? WHERE id=?', left, c.id); await setStatus(c, c.status, 'CLOSED', actor); await audit(actor, 'CAMPAIGN_CLOSED', id, { returnedMinor: left }); return { ...cView(await loadC(id)), returnedMinor: left };
    });
  }

  // ================= completions and entitlements =================
  const active = c => { const t = clock(); need(c.status === 'ACTIVE', 'CAMPAIGN_NOT_ACTIVE', 'this campaign is not running'); need((c.starts_ms == null || t >= c.starts_ms) && (c.ends_ms == null || t <= c.ends_ms), 'CAMPAIGN_NOT_ACTIVE', 'this campaign is outside its dates'); };
  async function submitCompletion(challengeId, { note }, actor) {
    role(actor, 'MEMBER'); need(Number.isSafeInteger(challengeId) && challengeId > 0, 'BAD_REQUEST', 'challengeId must be a positive whole number');
    return await tx(async () => {
      const ch = await get('SELECT * FROM campaign_challenges WHERE id=?', challengeId); need(ch, 'NOT_FOUND', 'challenge'); const c = await loadC(ch.campaign_id); active(c);
      if (ch.max_completions) need((await get("SELECT COUNT(*) n FROM challenge_completions WHERE challenge_id=? AND status IN ('SUBMITTED','VERIFIED')", ch.id)).n < ch.max_completions, 'CHALLENGE_FULL', 'this challenge has reached its limit');
      try { const r = await run("INSERT INTO challenge_completions(challenge_id,campaign_id,participant,note,status,submitted_ms) VALUES (?,?,?,?, 'SUBMITTED', ?)", ch.id, c.id, actor.id, note ? String(note).slice(0, 1000) : null, clock()); await audit(actor, 'CHALLENGE_COMPLETION_SUBMITTED', c.id, { challenge: ch.id }); return { completionId: Number(r.lastInsertRowid), status: 'SUBMITTED' }; }
      catch (e) { if (/UNIQUE/i.test(String(e.message))) throw err('ALREADY_SUBMITTED', 'you already submitted this challenge'); throw e; }
    });
  }
  async function decideCompletion(id, decision, note, actor) {
    need(['verify', 'reject'].includes(decision), 'BAD_REQUEST', 'decision must be verify or reject');
    return await tx(async () => {
      const k = await get('SELECT * FROM challenge_completions WHERE id=?', id); need(k, 'NOT_FOUND', 'completion'); const c = await loadC(k.campaign_id), ch = await get('SELECT * FROM campaign_challenges WHERE id=?', k.challenge_id);
      need(actor && (actor.role === 'ADMIN' || (c.verification === 'SPONSOR' && actor.role === 'SPONSOR' && actor.id === c.sponsor_id)), 'FORBIDDEN', 'you cannot decide completions for this campaign');
      need(k.status === 'SUBMITTED', 'INVALID_STATE', 'this completion was already decided');
      if (decision === 'reject') { need(typeof note === 'string' && note.trim().length >= 5, 'REASON_REQUIRED', 'a reason is required'); await run("UPDATE challenge_completions SET status='REJECTED', decided_by=?, decided_ms=?, decision_note=? WHERE id=? AND status='SUBMITTED'", actorId(actor), clock(), note, id); await audit(actor, 'CHALLENGE_COMPLETION_REJECTED', c.id, { completion: id }); return { completionId: id, status: 'REJECTED' }; }
      active(c);
      if (ch.max_completions) need((await get("SELECT COUNT(*) n FROM challenge_completions WHERE challenge_id=? AND status='VERIFIED'", ch.id)).n < ch.max_completions, 'CHALLENGE_FULL', 'this challenge has reached its limit');
      const cost = ch.bonus_points * (await PV()), now = clock();
      try { await engine.post('cmpbonus:' + id, 'BONUS_ENTITLED', [{ account: CMP(c.id), amount: -cost }, { account: 'OBLIG_CAMPAIGN_BONUS', amount: cost }], { member: k.participant, txnType: 'BONUS_ENTITLED', actor, ts: now, meta: { campaign: c.id, completion: id } }); }
      catch (e) { if (e.code === 'INSUFFICIENT_FUNDS') throw err('CAMPAIGN_BUDGET_EXHAUSTED', 'the prepaid budget cannot cover this bonus; no bonus was created'); throw e; }   // Givana never funds a bonus itself
      await run("UPDATE challenge_completions SET status='VERIFIED', decided_by=?, decided_ms=?, decision_note=? WHERE id=? AND status='SUBMITTED'", actorId(actor), now, note || null, id);
      const r = await run("INSERT INTO bonus_entitlements(completion_id,campaign_id,participant,points,status,earned_ms) VALUES (?,?,?,?, 'EARNED', ?)", id, c.id, k.participant, ch.bonus_points, now);
      await audit(actor, 'BONUS_ENTITLED', c.id, { completion: id, points: ch.bonus_points });
      // The SPONSOR's choice decides where the bonus goes, with no step for the participant (owner decision, 18 Dec 2026): WALLET = straight into the member's one wallet; DIRECT_ONLY with ONE listed beneficiary =
      // straight to that support request (same server checks as before: approved, not own, related party, remaining target). If a check fails the bonus stays EARNED and the participant chooses another beneficiary as before.
      // CHOICE campaigns are unchanged: the participant chooses.
      const entId = Number(r.lastInsertRowid), me = { role: 'MEMBER', id: k.participant }; let routed = 'EARNED';
      if (c.bonus_mode === 'WALLET') { await chooseBonus(entId, { choice: 'WALLET' }, me); routed = 'TO_WALLET'; }
      else if (c.bonus_mode === 'DIRECT_ONLY' && c.beneficiary_scope === 'LIST') {
        const list = await all('SELECT recipient_id FROM campaign_beneficiaries WHERE campaign_id=?', c.id);
        if (list.length === 1) { try { await chooseBonus(entId, { choice: 'DIRECT', recipientId: list[0].recipient_id }, me); routed = 'DIRECTED'; } catch (e) { if (!['RECIPIENT_NOT_ELIGIBLE', 'RECIPIENT_NOT_ALLOWED', 'SELF_ALLOCATION', 'BANK_REQUIRED', 'RELATED_PARTY', 'TARGET_REACHED'].includes(e.code)) throw e; } }   // all these checks run before anything is written
      }
      return { completionId: id, status: 'VERIFIED', entitlementId: entId, points: ch.bonus_points, routed };
    });
  }
  // The participant's choice. Direct support is checked on the server: approved beneficiary, campaign scope, related-party rules, remaining target.
  async function chooseBonus(entId, { choice, recipientId }, actor) {
    role(actor, 'MEMBER'); need(['WALLET', 'DIRECT'].includes(choice), 'BAD_REQUEST', 'choice must be WALLET or DIRECT');
    return await tx(async () => {
      const e = await get('SELECT * FROM bonus_entitlements WHERE id=?', entId); need(e && e.participant === actor.id, 'NOT_FOUND', 'bonus'); need(e.status === 'EARNED', 'ALREADY_CHOSEN', 'this bonus was already used'); const c = await loadC(e.campaign_id), cost = e.points * (await PV()), now = clock();
      if (choice === 'WALLET') {
        need(c.bonus_mode !== 'DIRECT_ONLY', 'CHOICE_NOT_ALLOWED', 'this campaign only allows the bonus to go to a beneficiary');
        await engine.post('cmpwallet:' + e.id, 'BONUS_TO_WALLET', [{ account: 'OBLIG_CAMPAIGN_BONUS', amount: -cost }, { account: 'OBLIG_CAMPAIGN_WALLET', amount: cost }], { member: actor.id, txnType: 'BONUS_TO_WALLET', ts: now, meta: { campaign: c.id, entitlement: e.id } });
        const w = await wallet.credit({ member: actor.id, category: 'CAMPAIGN_BONUS', amount: e.points, type: 'CAMPAIGN_BONUS', ref: 'campaign:' + c.id, idemKey: 'cmpwallet:' + e.id });
        await run("UPDATE bonus_entitlements SET status='TO_WALLET', chosen_ms=?, wallet_entry_id=? WHERE id=? AND status='EARNED'", now, w.entryId, e.id); await audit(actor, 'BONUS_TO_WALLET', c.id, { entitlement: e.id, points: e.points }); return { status: 'TO_WALLET', points: e.points };
      }
      need(c.bonus_mode !== 'WALLET', 'CHOICE_NOT_ALLOWED', 'this campaign does not allow direct support'); need(recipientId, 'BAD_REQUEST', 'recipientId is required');
      const r = await get('SELECT * FROM giving_recipients WHERE id=?', String(recipientId)); need(r, 'NOT_FOUND', 'beneficiary'); need(r.status === 'APPROVED', 'RECIPIENT_NOT_ELIGIBLE', 'this beneficiary is not approved to receive support');
      if (c.beneficiary_scope === 'LIST') need(await get('SELECT 1 x FROM campaign_beneficiaries WHERE campaign_id=? AND recipient_id=?', c.id, r.id), 'RECIPIENT_NOT_ALLOWED', 'the sponsor did not list this beneficiary');
      if (r.owner_member && r.owner_member === actor.id) throw err('SELF_ALLOCATION', 'you cannot direct a bonus to your own request');
      const mb = await get('SELECT bank_hash FROM member_banks WHERE member=?', actor.id); need(mb, 'BANK_REQUIRED', 'register your bank account first so related-party checks can run');
      const ob = r.owner_member && (await get('SELECT bank_hash FROM member_banks WHERE member=?', r.owner_member)); need(!(r.bank_hash === mb.bank_hash || (ob && ob.bank_hash === mb.bank_hash)), 'RELATED_PARTY', 'a related party cannot receive this bonus');
      if (r.target_minor) { const raised = (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM payments WHERE kind='HELP_DONATION' AND status='VERIFIED' AND case_id=?", r.id)).s + (await get("SELECT COALESCE(SUM(etb_minor),0) s FROM giving_allocations WHERE recipient_id=? AND status IN ('OBLIGATED','PAID')", r.id)).s + (await get('SELECT COALESCE(SUM(etb_minor),0) s FROM point_transfers WHERE recipient_id=?', r.id)).s; need(raised + cost <= r.target_minor, 'TARGET_REACHED', 'this beneficiary\'s remaining target is smaller than the bonus; choose another one'); }
      await ensure(BEN(r.id), 'Restricted donations held for beneficiary ' + r.id, 'RESTRICTED', 'RESTRICTED');
      await engine.post('cmpdirect:' + e.id, 'DIRECT_SUPPORT', [{ account: 'OBLIG_CAMPAIGN_BONUS', amount: -cost }, { account: BEN(r.id), amount: cost }], { member: actor.id, txnType: 'DIRECT_SUPPORT', ts: now, meta: { campaign: c.id, entitlement: e.id, recipient: r.id } });
      await run('INSERT INTO point_transfers(entitlement_id,campaign_id,participant,recipient_id,points,etb_minor,created_ms) VALUES (?,?,?,?,?,?,?)', e.id, c.id, actor.id, r.id, e.points, cost, now);
      await run("UPDATE bonus_entitlements SET status='DIRECTED', chosen_ms=?, recipient_id=? WHERE id=? AND status='EARNED'", now, r.id, e.id); await audit(actor, 'BONUS_DIRECTED', c.id, { entitlement: e.id, recipient: r.id, etbMinor: cost });
      return { status: 'DIRECTED', recipientId: r.id, points: e.points, etbMinor: cost };
    });
  }

  // ================= sponsor refunds of unused (available) budget =================
  async function requestRefund({ amountMinor, idemKey }, actor) {
    role(actor, 'SPONSOR'); money(amountMinor); key(idemKey);
    return await tx(async () => {
      const dup = await get('SELECT * FROM sponsor_refunds WHERE sponsor_id=? AND idem_key=?', actor.id, idemKey); if (dup) { need(dup.amount_minor === amountMinor, 'IDEMPOTENCY_CONFLICT', 'this key was already used for a different amount'); return { id: dup.id, status: dup.status, duplicate: true }; }
      const id = 'SR-' + crypto.randomBytes(6).toString('hex').toUpperCase();
      try { await engine.post('sprefund:req:' + id, 'SPONSOR_REFUND_RESERVED', [{ account: SPB(actor.id), amount: -amountMinor }, { account: 'SPONSOR_REFUND_PAYABLE', amount: amountMinor }], { txnType: 'SPONSOR_REFUND_RESERVED', actor, meta: { refund: id } }); }
      catch (e) { if (e.code === 'INSUFFICIENT_FUNDS' || e.code === 'UNKNOWN_ACCOUNT') throw err('INSUFFICIENT_BUDGET', 'the refund is more than your available prepaid budget'); throw e; }
      await run("INSERT INTO sponsor_refunds(id,sponsor_id,amount_minor,status,idem_key,requested_ms) VALUES (?,?,?, 'REQUESTED', ?, ?)", id, actor.id, amountMinor, idemKey, clock()); await audit(actor, 'SPONSOR_REFUND_REQUESTED', id, { amountMinor }); return { id, status: 'REQUESTED', amountMinor };
    });
  }
  async function decideRefund(id, d, actor) {
    role(actor, 'FINANCE');
    return await tx(async () => {
      const r = await get('SELECT * FROM sponsor_refunds WHERE id=?', id); need(r, 'NOT_FOUND', 'refund'); need(r.status === 'REQUESTED', 'INVALID_STATE', 'this refund was already decided'); const now = clock();
      if (d.decision === 'pay') {
        need(typeof d.bankReference === 'string' && d.bankReference.trim().length >= 4, 'BAD_REQUEST', 'bank transaction reference required'); need(d.evidenceReviewed === true, 'EVIDENCE_REVIEW_REQUIRED', 'Finance must confirm the transfer evidence was reviewed'); need(d.amountMinor === r.amount_minor, 'AMOUNT_MISMATCH', 'the amount paid must equal the refund');
        try { await run("UPDATE sponsor_refunds SET status='PAID', bank_reference=?, decided_ms=?, decided_by=? WHERE id=? AND status='REQUESTED'", d.bankReference.trim(), now, actorId(actor), id); }
        catch (e) { if (/UNIQUE/i.test(String(e.message))) throw err('DUPLICATE_BANK_REFERENCE', 'this bank transaction reference was already recorded'); throw e; }
        await engine.post('sprefund:paid:' + id, 'SPONSOR_REFUND_PAID', [{ account: 'SPONSOR_REFUND_PAYABLE', amount: -r.amount_minor }, { account: 'SPONSOR_REFUNDED', amount: r.amount_minor }], { txnType: 'SPONSOR_REFUND_PAID', actor, ts: now, meta: { refund: id, bankReference: d.bankReference } }); await audit(actor, 'SPONSOR_REFUND_PAID', id, {}); return { id, status: 'PAID' };
      }
      need(d.decision === 'reject' && typeof d.note === 'string' && d.note.trim().length >= 10, 'REASON_REQUIRED', 'a decision of pay or reject (with a note of at least 10 characters) is required');
      await run("UPDATE sponsor_refunds SET status='REJECTED', decided_ms=?, decided_by=?, note=? WHERE id=? AND status='REQUESTED'", now, actorId(actor), d.note, id);
      await engine.post('sprefund:rel:' + id, 'SPONSOR_REFUND_RELEASED', [{ account: 'SPONSOR_REFUND_PAYABLE', amount: -r.amount_minor }, { account: SPB(r.sponsor_id), amount: r.amount_minor }], { txnType: 'SPONSOR_REFUND_RELEASED', actor, ts: now, meta: { refund: id } }); await audit(actor, 'SPONSOR_REFUND_REJECTED', id, {}); return { id, status: 'REJECTED' };
    });
  }

  // ================= reads =================
  async function listCampaigns(actor) {
    need(actor, 'FORBIDDEN'); let rows;
    if (actor.role === 'SPONSOR') rows = await all('SELECT * FROM campaigns WHERE sponsor_id=? ORDER BY created_ms DESC', actor.id);
    else if (['ADMIN', 'SUPER_ADMIN', 'FINANCE'].includes(actor.role)) rows = await all('SELECT * FROM campaigns ORDER BY created_ms DESC LIMIT 200');
    else rows = await all("SELECT * FROM campaigns WHERE status='ACTIVE' ORDER BY created_ms DESC LIMIT 200");
    const out = []; for (const c of rows) out.push({ ...cView(c), challenges: await all('SELECT id, title, requirement, bonus_points, max_completions FROM campaign_challenges WHERE campaign_id=? ORDER BY id', c.id) }); return out;
  }
  async function myEntitlements(actor) { role(actor, 'MEMBER'); return await all('SELECT id, campaign_id, points, status, earned_ms, chosen_ms, recipient_id FROM bonus_entitlements WHERE participant=? ORDER BY id DESC', actor.id); }
  async function pendingCompletions(actor) {
    need(actor && ['ADMIN', 'SPONSOR'].includes(actor.role), 'FORBIDDEN');
    return await all("SELECT k.id, k.campaign_id, k.challenge_id, k.participant, k.note, k.submitted_ms FROM challenge_completions k JOIN campaigns c ON c.id=k.campaign_id WHERE k.status='SUBMITTED'" + (actor.role === 'SPONSOR' ? " AND c.sponsor_id=? AND c.verification='SPONSOR'" : '') + ' ORDER BY k.id', ...(actor.role === 'SPONSOR' ? [actor.id] : []));
  }

  // ================= reconciliation =================
  engine.sinks.extraRaised = async rid => (await get('SELECT COALESCE(SUM(etb_minor),0) s FROM point_transfers WHERE recipient_id=?', rid)).s;
  const prevIn = engine.sinks.extraInflow; engine.sinks.extraInflow = async () => (prevIn ? await prevIn() : 0) + (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM campaign_funding WHERE status='VERIFIED'")).s;
  const prev = engine.sinks.extraChecks;
  engine.sinks.extraChecks = async chk => {
    if (prev) await prev(chk); const pv = await PV();
    chk('Earned, undirected campaign bonuses equal the bonus obligation', (await engine.balance('OBLIG_CAMPAIGN_BONUS')) === (await get("SELECT COALESCE(SUM(points),0) s FROM bonus_entitlements WHERE status='EARNED'")).s * pv);
    chk('Campaign wallet points equal the campaign wallet obligation', (await engine.balance('OBLIG_CAMPAIGN_WALLET')) + (engine.backedPoints ? await engine.backedPoints('CAMPAIGN_BONUS') : 0) * pv === (await get("SELECT COALESCE(SUM(amount),0) s FROM wallet_ledger WHERE category='CAMPAIGN_BONUS'")).s * pv);
    const bad = [];
    for (const c of await all("SELECT id, allocated_minor, returned_minor FROM campaigns WHERE status IN ('ACTIVE','PAUSED','CLOSED')")) {
      const used = (await get('SELECT COALESCE(SUM(points),0) s FROM bonus_entitlements WHERE campaign_id=?', c.id)).s * pv, bal = (await get('SELECT balance_minor b FROM ledger_balances WHERE account=?', CMP(c.id))) || { b: 0 };
      if (bal.b !== c.allocated_minor - used - c.returned_minor) bad.push(c.id);
    }
    chk('Every campaign allocation equals budget minus bonuses issued minus unused budget returned', bad.length === 0, bad.slice(0, 5));
    chk('Sponsor money only ever sits in sponsor, campaign, obligation or beneficiary ledgers (never Standard or reward pools)', (await get("SELECT COUNT(*) c FROM ledger WHERE type IN ('CAMPAIGN_BUDGET_FUNDED','CAMPAIGN_ALLOCATED','BONUS_ENTITLED','BONUS_TO_WALLET','DIRECT_SUPPORT','CAMPAIGN_CLOSED_RETURN','SPONSOR_REFUND_RESERVED','SPONSOR_REFUND_PAID','SPONSOR_REFUND_RELEASED') AND (account IN ('STANDARD','REWARD_AF_POOL','REWARD_RESERVE','OBLIG_AF','OBLIG_RESERVE','OBLIG_REFERRAL','OBLIG_PURCHASED'))")).c === 0);
    chk('Every directed bonus has exactly one point transfer record', (await get("SELECT COUNT(*) c FROM bonus_entitlements e WHERE e.status='DIRECTED' AND NOT EXISTS (SELECT 1 FROM point_transfers t WHERE t.entitlement_id=e.id AND t.points=e.points)")).c === 0);
    chk('Sponsor refund reservations equal requested refunds', (await engine.balance('SPONSOR_REFUND_PAYABLE')) === (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM sponsor_refunds WHERE status='REQUESTED'")).s);
  };
  return { createFundingIntent, ingestFunding, sponsorSummary, createCampaign, addChallenge, submitCampaign, decideCampaign, activateCampaign, pauseResume, closeCampaign, submitCompletion, decideCompletion, chooseBonus, requestRefund, decideRefund, listCampaigns, myEntitlements, pendingCompletions, SCHEMA };
}
module.exports = { attachCampaigns, SCHEMA };
