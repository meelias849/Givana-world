'use strict';
const { mapA, filterA } = require('./aseq');
// 30% Mandatory Giving (owner approved). Additive module: it reuses the engine's ledger, points, audit and transactions.
// There is NO second ledger. Everything is OFF until a SUPER_ADMIN sets giving_rule_enabled (and records the rate approval).
//
// Money model (1 point = 1 ETB = 100 minor units, owner approved):
//   reveal (rule ON)  : pool -> OBLIG_AF (unchanged) and a PENDING_DECISION row. No spendable points yet. Never expires.
//   member allocates  : OBLIG_AF -> GIVING_PAYABLE for each allocation (the ETB support obligation, funded by the Reward Account)
//   all 30% assigned  : the 70% retained is released as spendable AF points (exactly once)
//   support paid      : GIVING_PAYABLE -> GIVING_PAID, only through recordSupportPayment (verified payment)
const { createHmac, randomBytes } = require('node:crypto');

const RATE_MINOR_PER_POINT = 100;                 // 1 point = 1 ETB. Any other rate is NOT supported until a new approval and code change.
const givingOf = reward => Math.floor((reward * 30) / 100);   // == Math.floor(reward * 0.30), in exact integer arithmetic
const METHODS = ['BANK', 'MOBILE_MONEY', 'CASH'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS member_banks (member TEXT PRIMARY KEY, bank_hash TEXT NOT NULL, ts_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_mb_hash ON member_banks(bank_hash);
CREATE TABLE IF NOT EXISTS giving_recipients (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('CASE','CAMPAIGN','PROJECT')),
  source TEXT NOT NULL CHECK (source IN ('GIVANA','GOVERNMENT','NGO')),
  name TEXT NOT NULL, purpose TEXT NOT NULL, target_minor INTEGER NOT NULL CHECK (target_minor > 0),
  owner_member TEXT, bank_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED','SUSPENDED','CLOSED')),
  flags TEXT, submitted_by TEXT NOT NULL, submitted_ms INTEGER NOT NULL, decided_by TEXT, decided_ms INTEGER, decision_note TEXT
);
CREATE TABLE IF NOT EXISTS giving_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, period TEXT NOT NULL, member TEXT NOT NULL,
  reward_points INTEGER NOT NULL CHECK (reward_points > 0), reward_ref TEXT NOT NULL UNIQUE,
  giving_points INTEGER NOT NULL CHECK (giving_points >= 0), retained_points INTEGER NOT NULL CHECK (retained_points > 0),
  allocated_points INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('PENDING_DECISION','PARTIAL','CONFIRMED')),
  created_ms INTEGER NOT NULL, confirmed_ms INTEGER,
  UNIQUE (period, member), CHECK (giving_points + retained_points = reward_points)
);
CREATE TABLE IF NOT EXISTS giving_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, decision_id INTEGER NOT NULL, member TEXT NOT NULL, period TEXT NOT NULL,
  recipient_id TEXT NOT NULL, points INTEGER NOT NULL CHECK (points > 0), rate_minor_per_point INTEGER NOT NULL, etb_minor INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OBLIGATED','PAID','ADJUSTED')),
  created_ms INTEGER NOT NULL, paid_ms INTEGER, paid_on TEXT, pay_method TEXT, pay_ref TEXT UNIQUE, paid_by TEXT
);
CREATE INDEX IF NOT EXISTS ix_ga_recipient ON giving_allocations(recipient_id, status);
CREATE TABLE IF NOT EXISTS giving_requests (idem_key TEXT PRIMARY KEY, member TEXT NOT NULL, result TEXT NOT NULL, ts_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS giving_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, allocation_id INTEGER NOT NULL, decision_id INTEGER NOT NULL, contribution_payment_id INTEGER,
  resolution TEXT NOT NULL CHECK (resolution IN ('RETURN_TO_POOL','RECORD_ONLY')), reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PROPOSED','APPROVED','REJECTED')),
  requested_by TEXT NOT NULL, requested_ms INTEGER NOT NULL, decided_by TEXT, decided_ms INTEGER
);
CREATE TRIGGER IF NOT EXISTS giv_alloc_no_delete BEFORE DELETE ON giving_allocations BEGIN SELECT RAISE(ABORT,'giving allocations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS giv_alloc_core BEFORE UPDATE ON giving_allocations WHEN OLD.points<>NEW.points OR OLD.etb_minor<>NEW.etb_minor OR OLD.member<>NEW.member OR OLD.recipient_id<>NEW.recipient_id OR OLD.ref<>NEW.ref OR OLD.decision_id<>NEW.decision_id OR OLD.rate_minor_per_point<>NEW.rate_minor_per_point BEGIN SELECT RAISE(ABORT,'allocation core fields are immutable'); END;
CREATE TRIGGER IF NOT EXISTS giv_dec_no_delete BEFORE DELETE ON giving_decisions BEGIN SELECT RAISE(ABORT,'giving decisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS giv_dec_core BEFORE UPDATE ON giving_decisions WHEN OLD.reward_points<>NEW.reward_points OR OLD.giving_points<>NEW.giving_points OR OLD.retained_points<>NEW.retained_points OR OLD.period<>NEW.period OR OLD.member<>NEW.member OR OLD.reward_ref<>NEW.reward_ref OR OLD.created_ms<>NEW.created_ms BEGIN SELECT RAISE(ABORT,'decision core fields are immutable'); END;
CREATE TRIGGER IF NOT EXISTS giv_adj_no_delete BEFORE DELETE ON giving_adjustments BEGIN SELECT RAISE(ABORT,'adjustments are append-only'); END;
CREATE TRIGGER IF NOT EXISTS giv_req_no_delete BEFORE DELETE ON giving_requests BEGIN SELECT RAISE(ABORT,'requests are append-only'); END;
`;

function attachGiving(engine, { hashKey } = {}) {
  const { db, get, all, run, post, audit, cfg, authorize, tx, err, clock, pointsBalance, actorId } = engine;
  const key = hashKey || process.env.GIVANA_DATA_KEY || null;
  if (!key && engine.env === 'production') throw err('DATA_KEY_REQUIRED', 'GIVANA_DATA_KEY is required to hash bank accounts in production');
  db.exec(SCHEMA);

  // Bank accounts are stored only as a keyed hash (HMAC-SHA256), never in clear text.
  const bankHash = v => {
    const n = String(v || '').replace(/[\s-]/g, '').toUpperCase();
    if (n.length < 6) throw err('BAD_BANK_ACCOUNT', 'bank account looks too short');
    return createHmac('sha256', key || 'sandbox-only-key').update(n).digest('hex');
  };
  const ROLE_OK = (actor, roles) => { if (!actor || !roles.includes(actor.role)) throw err('FORBIDDEN', 'not permitted'); return actor; };
  // Separation of duties is by USER id, whatever role they act in.
  const sameUser = (stored, actor) => !!stored && !!actor && String(stored).split(':').slice(1).join(':') === String(actor.id || '');
  const need = (cond, code, msg) => { if (!cond) throw err(code, msg); };
  const requireOn = async () => {
    need((await cfg('giving_rule_enabled')) === true, 'FEATURE_DISABLED', 'the 30% giving rule is not enabled');
    need(await cfg('giving_rate_approved_by'), 'RATE_NOT_APPROVED', 'the points-to-ETB rate approval has not been recorded');
  };

  // ---- hook into the A-F reveal: pending, never spendable, never expires ----
  engine.sinks.afReward = async ({ period, member, points, ts }) => {
    const giving = givingOf(points);
    await run("INSERT INTO giving_decisions(period,member,reward_points,reward_ref,giving_points,retained_points,status,created_ms) VALUES (?,?,?,?,?,?,'PENDING_DECISION',?)",
      period, member, points, `af:${period}:${member}`, giving, points - giving, ts);
  };
  engine.sinks.pendingAfPoints = async () => (await get("SELECT COALESCE(SUM(reward_points-allocated_points),0) s FROM giving_decisions WHERE status<>'CONFIRMED'")).s;
  engine.sinks.extraChecks = async chk => {
    const bal = async a => await engine.balance(a);
    chk('Giving: GIVING_PAYABLE equals unpaid support obligations', (await bal('GIVING_PAYABLE')) === (await get("SELECT COALESCE(SUM(etb_minor),0) s FROM giving_allocations WHERE status='OBLIGATED'")).s);
    chk('Giving: GIVING_PAID equals verified support payments', (await bal('GIVING_PAID')) === (await get("SELECT COALESCE(SUM(etb_minor),0) s FROM giving_allocations WHERE status='PAID'")).s);
    chk('Giving: giving = floor(30%) of the monthly reward and giving + retained = reward', (await get('SELECT COUNT(*) c FROM giving_decisions WHERE giving_points <> (reward_points*30)/100 OR giving_points+retained_points<>reward_points')).c === 0);
    chk('Giving: allocated points equal the sum of allocations and never exceed the 30%', (await get('SELECT COUNT(*) c FROM giving_decisions d WHERE allocated_points > giving_points OR allocated_points <> (SELECT COALESCE(SUM(points),0) FROM giving_allocations a WHERE a.decision_id=d.id)')).c === 0);
    chk('Giving: the 70% is released exactly once, only after the full 30% is assigned', (await get(`SELECT COUNT(*) c FROM giving_decisions d WHERE
      (d.status='CONFIRMED' AND NOT EXISTS (SELECT 1 FROM points p WHERE p.type='AF_REWARD' AND p.ref=d.reward_ref) AND (d.allocated_points<>d.giving_points OR (SELECT COALESCE(SUM(amount),0) FROM points p WHERE p.type='AF_REWARD_RETAINED' AND p.ref=d.reward_ref)<>d.retained_points))
      OR (d.status='CONFIRMED' AND EXISTS (SELECT 1 FROM points p WHERE p.type='AF_REWARD' AND p.ref=d.reward_ref) AND (d.allocated_points<>0 OR (SELECT COALESCE(SUM(amount),0) FROM points p WHERE p.ref=d.reward_ref AND p.type IN ('AF_REWARD','AF_REWARD_RETAINED'))<>d.reward_points))
      OR (d.status<>'CONFIRMED' AND (SELECT COUNT(*) FROM points p WHERE p.type='AF_REWARD_RETAINED' AND p.ref=d.reward_ref)>0)`)).c === 0);
    chk('Giving: no campaign is funded beyond its verified target', (await get(`SELECT COUNT(*) c FROM giving_recipients r WHERE
      (SELECT COALESCE(SUM(etb_minor),0) FROM giving_allocations a WHERE a.recipient_id=r.id AND a.status IN ('OBLIGATED','PAID')) +
      (SELECT COALESCE(SUM(amount_minor),0) FROM payments p WHERE p.kind='HELP_DONATION' AND p.status='VERIFIED' AND p.case_id=r.id) > r.target_minor
      AND (SELECT COALESCE(SUM(etb_minor),0) FROM giving_allocations a WHERE a.recipient_id=r.id AND a.status IN ('OBLIGATED','PAID'))>0`)).c === 0);
  };

  // ---- member bank (hashed) ----
  async function registerBank(member, bankAccount, actor) {
    need(actor && actor.role === 'MEMBER' && actor.id === member, 'FORBIDDEN', 'a member registers only their own bank account');
    return await tx(async () => {
      const h = bankHash(bankAccount);
      await run('INSERT INTO member_banks(member,bank_hash,ts_ms) VALUES (?,?,?) ON CONFLICT(member) DO UPDATE SET bank_hash=excluded.bank_hash, ts_ms=excluded.ts_ms', member, h, clock());
      await audit(actor, 'GIVING_MEMBER_BANK_SET', member, { hashed: true });
      return { ok: true };
    });
  }

  // ---- recipients: only APPROVED ones can ever receive an allocation ----
  async function submitRecipient(r, actor) {
    need(actor && ['MEMBER', 'CHARITY_PARTNER', 'ADMIN', 'SUPER_ADMIN'].includes(actor.role), 'FORBIDDEN', 'not permitted');
    need(['CASE', 'CAMPAIGN', 'PROJECT'].includes(r.kind), 'BAD_KIND'); need(['GIVANA', 'GOVERNMENT', 'NGO'].includes(r.source), 'BAD_SOURCE');
    need(r.name && String(r.name).trim() && r.purpose && String(r.purpose).trim(), 'NAME_AND_PURPOSE_REQUIRED');
    need(Number.isInteger(r.targetMinor) && r.targetMinor > 0, 'BAD_TARGET', 'target must be a positive integer number of minor units');
    let owner = r.ownerMember || null;
    if (actor.role === 'MEMBER') { need(r.kind === 'CASE' && r.source === 'GIVANA', 'FORBIDDEN', 'members may submit only their own Help Me request'); owner = actor.id; }
    const id = r.id ? String(r.id) : 'RCP-' + randomBytes(5).toString('hex');
    need(/^[A-Za-z0-9_-]{1,64}$/.test(id), 'BAD_ID');
    return await tx(async () => {
      need(!await get('SELECT 1 x FROM giving_recipients WHERE id=?', id), 'DUPLICATE_RECIPIENT');
      const h = bankHash(r.bankAccount);
      const matches = (await all('SELECT member FROM member_banks WHERE bank_hash=? AND member IS NOT ?', h, owner)).map(x => x.member);
      const flags = matches.length ? { bankMatchesMembers: matches } : null;
      await run("INSERT INTO giving_recipients(id,kind,source,name,purpose,target_minor,owner_member,bank_hash,status,flags,submitted_by,submitted_ms) VALUES (?,?,?,?,?,?,?,?, 'PENDING_APPROVAL',?,?,?)",
        id, r.kind, r.source, String(r.name).trim(), String(r.purpose).trim(), r.targetMinor, owner, h, flags ? JSON.stringify(flags) : null, actorId(actor), clock());
      await audit(actor, 'GIVING_RECIPIENT_SUBMITTED', id, { kind: r.kind, source: r.source, targetMinor: r.targetMinor, flagged: !!flags });
      return { id, status: 'PENDING_APPROVAL', flagged: !!flags };
    });
  }
  async function decideRecipient(id, action, { note, bankReviewNote } = {}, actor) {
    authorize(actor, 'ADMIN');
    need(['approve', 'reject', 'suspend', 'close'].includes(action), 'BAD_ACTION');
    return await tx(async () => {
      const r = await get('SELECT * FROM giving_recipients WHERE id=?', id); need(r, 'NOT_FOUND');
      if (action === 'approve') {
        need(r.status === 'PENDING_APPROVAL', 'BAD_STATE');
        need(!sameUser(r.submitted_by, actor), 'SEPARATION_OF_DUTIES', 'the submitter cannot approve their own request');
        if (r.flags) need(bankReviewNote && String(bankReviewNote).trim(), 'BANK_REVIEW_REQUIRED', 'matching bank details were found; a documented verification is required before approval');
      } else { need(note && String(note).trim(), 'REASON_REQUIRED'); }
      const next = { approve: 'APPROVED', reject: 'REJECTED', suspend: 'SUSPENDED', close: 'CLOSED' }[action];
      await run('UPDATE giving_recipients SET status=?, decided_by=?, decided_ms=?, decision_note=? WHERE id=?', next, actorId(actor), clock(), JSON.stringify({ note: note || null, bankReviewNote: bankReviewNote || null }), id);
      await audit(actor, 'GIVING_RECIPIENT_' + next, id, { note, bankReviewNote });
      return { id, status: next };
    });
  }
  const raisedMinor = async id =>
    (await get("SELECT COALESCE(SUM(amount_minor),0) s FROM payments WHERE kind='HELP_DONATION' AND status='VERIFIED' AND case_id=?", id)).s +
    (await get("SELECT COALESCE(SUM(etb_minor),0) s FROM giving_allocations WHERE recipient_id=? AND status IN ('OBLIGATED','PAID')", id)).s +
    (engine.sinks.extraRaised ? await engine.sinks.extraRaised(id) : 0);   // campaign bonuses directed to this recipient also count toward its target

  // Server-side ownership / related-party rules (never only a hidden button in the UI).
  async function relatedProblem(member, rec) {
    if (rec.owner_member && rec.owner_member === member) return 'SELF_ALLOCATION';
    const mb = await get('SELECT bank_hash FROM member_banks WHERE member=?', member);
    if (!mb) return 'BANK_REQUIRED';
    if (rec.bank_hash === mb.bank_hash) return 'RELATED_PARTY';
    const ob = rec.owner_member && (await get('SELECT bank_hash FROM member_banks WHERE member=?', rec.owner_member));
    if (ob && ob.bank_hash === mb.bank_hash) return 'RELATED_PARTY';
    return null;
  }
  async function eligibleFor(member) {
    const recs = await filterA(await all("SELECT * FROM giving_recipients WHERE status='APPROVED' ORDER BY submitted_ms, id"),
      async r => { const p = await relatedProblem(member, r); return p === null || p === 'BANK_REQUIRED'; });   // BANK_REQUIRED is still enforced at confirm
    const rows = await mapA(recs, async r => ({ id: r.id, kind: r.kind, source: r.source, name: r.name, purpose: r.purpose, verification: 'APPROVED', targetMinor: r.target_minor,
      raisedMinor: await raisedMinor(r.id), remainingMinor: Math.max(0, r.target_minor - (await raisedMinor(r.id))) }));
    return rows.filter(r => r.remainingMinor >= RATE_MINOR_PER_POINT)
      .map(r => ({ ...r, remainingPoints: Math.floor(r.remainingMinor / RATE_MINOR_PER_POINT) }));
  }

  // ---- member views ----
  const decisionOf = async (id, member) => { const d = await get('SELECT * FROM giving_decisions WHERE id=? AND member=?', id, member); need(d, 'NOT_FOUND'); return d; };
  async function myDecisions(member) {
    return (await all('SELECT * FROM giving_decisions WHERE member=? ORDER BY period DESC', member)).map(d => ({
      id: d.id, period: d.period, status: d.status, rewardPoints: d.reward_points, rewardRef: d.reward_ref, givingPoints: d.giving_points,
      retainedPoints: d.retained_points, allocatedPoints: d.allocated_points, unassignedGivingPoints: d.giving_points - d.allocated_points }));
  }
  async function preview(member, decisionId) {
    await requireOn();
    const d = await decisionOf(decisionId, member);
    const left = d.giving_points - d.allocated_points;
    return { decisionId: d.id, period: d.period, status: d.status, rewardPoints: d.reward_points, rewardRef: d.reward_ref,
      bankRegistered: !!await get('SELECT 1 x FROM member_banks WHERE member=?', member),
      previousAccumulatedPoints: await pointsBalance(member), givingPoints: d.giving_points, retainedPoints: d.retained_points,
      alreadyAssignedPoints: d.allocated_points, unassignedGivingPoints: left,
      newBalanceAfterConfirm: (await pointsBalance(member)) + d.retained_points,
      rate: { minorPerPoint: RATE_MINOR_PER_POINT, note: '1 point = 1 ETB' },
      note: 'Only this month\'s new A-F reward is used. Previous points are not touched. The 70% is released once the full 30% is assigned.',
      eligibleRecipients: d.status === 'CONFIRMED' ? [] : (await eligibleFor(member)) };
  }

  // ---- the decision: ONE transaction; either everything happens or nothing ----
  async function confirm({ member, decisionId, allocations = [], allowPartial = false, idemKey }) {
    need(member && decisionId && idemKey && String(idemKey).length >= 8, 'BAD_REQUEST', 'idemKey of at least 8 characters is required');
    return await tx(async () => {
      await requireOn();
      const prior = await get('SELECT result FROM giving_requests WHERE idem_key=?', idemKey);
      if (prior) { need(JSON.parse(prior.result).member === member, 'FORBIDDEN'); return { ...JSON.parse(prior.result), duplicate: true }; }
      const d = await decisionOf(decisionId, member);
      need(d.status !== 'CONFIRMED', 'ALREADY_CONFIRMED', 'this month\'s reward has already been carried forward');
      const left = d.giving_points - d.allocated_points;
      need(Array.isArray(allocations), 'BAD_REQUEST');
      if (left === 0) need(allocations.length === 0, 'OVER_ALLOCATION', 'nothing left to assign');
      else need(allocations.length > 0, 'RECIPIENT_REQUIRED', 'select an eligible recipient for your giving allocation');
      const seen = new Set(); let asked = 0;
      for (const a of allocations) {
        need(a && Number.isInteger(a.points) && a.points > 0 && a.recipientId, 'BAD_ALLOCATION', 'each allocation needs a recipient and a whole number of points');
        need(!seen.has(a.recipientId), 'DUPLICATE_RECIPIENT'); seen.add(a.recipientId); asked += a.points;
      }
      need(asked <= left, 'OVER_ALLOCATION', `you can assign at most ${left} points`);
      need(asked === left || allowPartial, 'ALLOCATION_TOTAL_MISMATCH', `the allocation must total exactly ${left} points (or choose to leave the rest pending)`);
      const made = []; let capped = false, assigned = 0;
      for (const a of allocations) {
        const rec = await get('SELECT * FROM giving_recipients WHERE id=?', a.recipientId);
        need(rec && rec.status === 'APPROVED', 'RECIPIENT_NOT_ELIGIBLE', 'this recipient is not verified and approved');
        const problem = await relatedProblem(member, rec);
        need(problem !== 'SELF_ALLOCATION', 'SELF_ALLOCATION', 'you cannot allocate to your own Help Me request');
        need(problem !== 'RELATED_PARTY', 'RELATED_PARTY', 'this recipient shares bank details with you or the recipient\'s owner');
        need(problem !== 'BANK_REQUIRED', 'BANK_REQUIRED', 'register your bank account first so related-party checks can run');
        const roomPts = Math.floor(Math.max(0, rec.target_minor - (await raisedMinor(rec.id))) / RATE_MINOR_PER_POINT);
        need(roomPts > 0, 'TARGET_REACHED', 'this campaign has already reached its verified target; select another recipient');
        const pts = Math.min(a.points, roomPts); if (pts < a.points) capped = true;
        const ref = `GVA-${d.period.replace('-', '')}-${d.id}-${randomBytes(4).toString('hex').toUpperCase()}`;
        const etb = pts * RATE_MINOR_PER_POINT;
        const aid = Number((await run("INSERT INTO giving_allocations(ref,decision_id,member,period,recipient_id,points,rate_minor_per_point,etb_minor,status,created_ms) VALUES (?,?,?,?,?,?,?,?, 'OBLIGATED',?)",
          ref, d.id, member, d.period, rec.id, pts, RATE_MINOR_PER_POINT, etb, clock())).lastInsertRowid);
        await post('giving:' + ref, 'GIVING_SURRENDER', [{ account: 'OBLIG_AF', amount: -etb }, { account: 'GIVING_PAYABLE', amount: etb }],
          { member, period: d.period, meta: { decision: d.id, rewardRef: d.reward_ref, allocation: aid, ref, recipient: rec.id, points: pts, etbMinor: etb } });
        if (rec.target_minor - (await raisedMinor(rec.id)) < RATE_MINOR_PER_POINT) { await run("UPDATE giving_recipients SET status='CLOSED', decided_ms=? WHERE id=? AND status='APPROVED'", clock(), rec.id); await audit(null, 'GIVING_RECIPIENT_TARGET_REACHED', rec.id, { ref }); }
        made.push({ allocationId: aid, ref, recipientId: rec.id, points: pts, etbMinor: etb, requestedPoints: a.points }); assigned += pts;
      }
      need(left === 0 || assigned > 0, 'TARGET_REACHED', 'nothing could be allocated');
      const allocatedNow = d.allocated_points + assigned;
      const done = allocatedNow === d.giving_points;
      await run('UPDATE giving_decisions SET allocated_points=?, status=?, confirmed_ms=? WHERE id=?', allocatedNow, done ? 'CONFIRMED' : 'PARTIAL', done ? clock() : null, d.id);
      if (done) await run("INSERT INTO points(ts_ms,member,source,amount,type,ref,period,idem_key) VALUES (?,?,?,?,?,?,?,?)", clock(), member, 'AF', d.retained_points, 'AF_REWARD_RETAINED', d.reward_ref, d.period, 'afret:' + d.id);
      await audit({ role: 'MEMBER', id: member }, done ? 'GIVING_CONFIRMED' : 'GIVING_PARTIAL', d.id, { rewardPoints: d.reward_points, giving: d.giving_points, retained: d.retained_points, assignedNow: assigned, allocations: made, capped });
      const result = { member, decisionId: d.id, status: done ? 'CONFIRMED' : 'PARTIAL', rewardPoints: d.reward_points, givingPoints: d.giving_points, retainedPoints: d.retained_points,
        assignedPoints: allocatedNow, unassignedGivingPoints: d.giving_points - allocatedNow, retainedReleased: done, needsAnotherRecipient: !done, cappedAtRemainingTarget: capped, allocations: made,
        newBalance: await pointsBalance(member) };
      await run('INSERT INTO giving_requests(idem_key,member,result,ts_ms) VALUES (?,?,?,?)', idemKey, member, JSON.stringify(result), clock());
      return result;
    });
  }
  // A reward whose 30% is 0 (reward of 1-3 points) has nothing to give: the member simply carries it forward.
  const myAllocations = async member => await all('SELECT id,ref,decision_id,period,recipient_id,points,etb_minor,status,created_ms,paid_ms FROM giving_allocations WHERE member=? ORDER BY id DESC', member);

  // ---- ETB support payment: PAID only when a real, referenced, verified payment is recorded ----
  async function recordSupportPayment(allocationId, { method, reference, paidOn, amountMinor, evidence }, actor) {
    ROLE_OK(actor, ['FINANCE', 'ADMIN']);                 // Super Admin cannot confirm payments (same rule as Edir)
    return await tx(async () => {
      need((await cfg('giving_payouts_enabled')) === true, 'PAYOUTS_DISABLED', 'real support payouts are not enabled');
      const a = await get('SELECT * FROM giving_allocations WHERE id=?', allocationId); need(a, 'NOT_FOUND');
      if (a.status === 'PAID') return { duplicate: true, allocationId, status: 'PAID' };
      need(a.status === 'OBLIGATED', 'BAD_STATE');
      const rec = await get('SELECT * FROM giving_recipients WHERE id=?', a.recipient_id);
      need(!sameUser(rec.decided_by, actor) && !sameUser(rec.submitted_by, actor), 'SEPARATION_OF_DUTIES', 'the person who submitted or approved the recipient cannot pay it');
      need(METHODS.includes(method), 'BAD_METHOD');
      need(reference && String(reference).trim() && evidence && String(evidence).trim(), 'REFERENCE_REQUIRED', 'a payment reference and verification evidence are required');
      need(amountMinor === a.etb_minor, 'AMOUNT_MISMATCH', 'the paid amount must equal the support obligation');
      need(/^\d{4}-\d{2}-\d{2}$/.test(paidOn || '') && Date.parse(paidOn + 'T00:00:00Z') <= clock(), 'BAD_DATE', 'paidOn must be a real date that is not in the future');
      need(!await get('SELECT 1 x FROM giving_allocations WHERE pay_ref=?', String(reference).trim()), 'DUPLICATE_REFERENCE');
      await run("UPDATE giving_allocations SET status='PAID', paid_ms=?, paid_on=?, pay_method=?, pay_ref=?, paid_by=? WHERE id=?", clock(), paidOn, method, String(reference).trim(), actorId(actor), a.id);
      await post('giving-paid:' + a.ref, 'GIVING_SUPPORT_PAID', [{ account: 'GIVING_PAYABLE', amount: -a.etb_minor }, { account: 'GIVING_PAID', amount: a.etb_minor }],
        { member: a.member, period: a.period, actor, meta: { allocation: a.id, ref: a.ref, recipient: a.recipient_id, method, reference: String(reference).trim(), paidOn, evidence } });
      await audit(actor, 'GIVING_SUPPORT_PAID', a.id, { ref: a.ref, recipient: a.recipient_id, etbMinor: a.etb_minor, method, reference, paidOn });
      return { allocationId: a.id, ref: a.ref, status: 'PAID' };
    });
  }
  const listAllocations = async (actor, status) => { authorize(actor, 'ADMIN'); return status ? (await all('SELECT * FROM giving_allocations WHERE status=? ORDER BY id', status)) : (await all('SELECT * FROM giving_allocations ORDER BY id DESC LIMIT 500')); };
  const listRecipients = async (actor, status) => { ROLE_OK(actor, ['ADMIN', 'SUPER_ADMIN', 'FINANCE', 'CHARITY_PARTNER']); return (status ? (await all('SELECT * FROM giving_recipients WHERE status=?', status)) : (await all('SELECT * FROM giving_recipients'))).map(r => ({ ...r, bank_hash: undefined, flags: r.flags ? JSON.parse(r.flags) : null })); };

  // ---- separate, authorized adjustment (never a refund, never edits or deletes history) ----
  async function proposeAdjustment({ allocationId, contributionPaymentId, resolution, reason }, actor) {
    authorize(actor, 'ADMIN'); need(reason && String(reason).trim(), 'REASON_REQUIRED'); need(['RETURN_TO_POOL', 'RECORD_ONLY'].includes(resolution), 'BAD_RESOLUTION');
    return await tx(async () => {
      const a = await get('SELECT * FROM giving_allocations WHERE id=?', allocationId); need(a, 'NOT_FOUND');
      if (contributionPaymentId != null) need(await get("SELECT 1 x FROM payments WHERE id=? AND member=?", contributionPaymentId, a.member), 'NOT_FOUND', 'contribution payment not found for this member');
      const id = Number((await run("INSERT INTO giving_adjustments(allocation_id,decision_id,contribution_payment_id,resolution,reason,status,requested_by,requested_ms) VALUES (?,?,?,?,?,'PROPOSED',?,?)",
        a.id, a.decision_id, contributionPaymentId ?? null, resolution, String(reason).trim(), actorId(actor), clock())).lastInsertRowid);
      await audit(actor, 'GIVING_ADJUSTMENT_PROPOSED', id, { allocation: a.id, resolution, contributionPaymentId, reason });
      return { id, status: 'PROPOSED' };
    });
  }
  async function decideAdjustment(id, approve, actor) {
    authorize(actor, 'SUPER_ADMIN');
    return await tx(async () => {
      const j = await get('SELECT * FROM giving_adjustments WHERE id=?', id); need(j, 'NOT_FOUND'); need(j.status === 'PROPOSED', 'NOT_PENDING');
      need(!sameUser(j.requested_by, actor), 'SEPARATION_OF_DUTIES', 'a different Super Admin must approve');
      if (!approve) { await run("UPDATE giving_adjustments SET status='REJECTED', decided_by=?, decided_ms=? WHERE id=?", actorId(actor), clock(), id); await audit(actor, 'GIVING_ADJUSTMENT_REJECTED', id); return { id, status: 'REJECTED' }; }
      const a = await get('SELECT * FROM giving_allocations WHERE id=?', j.allocation_id);
      if (j.resolution === 'RETURN_TO_POOL') {
        need(a.status === 'OBLIGATED', 'ALLOCATION_ALREADY_PAID', 'a paid allocation needs a manual recovery decision; record it with RECORD_ONLY');
        await run("UPDATE giving_allocations SET status='ADJUSTED' WHERE id=?", a.id);
        await post('giving-adj:' + id, 'GIVING_ADJUSTMENT', [{ account: 'GIVING_PAYABLE', amount: -a.etb_minor }, { account: 'REWARD_AF_POOL', amount: a.etb_minor }],
          { member: a.member, period: a.period, actor, meta: { adjustment: id, allocation: a.id, ref: a.ref, contributionPaymentId: j.contribution_payment_id, decision: j.decision_id } });
      }
      await run("UPDATE giving_adjustments SET status='APPROVED', decided_by=?, decided_ms=? WHERE id=?", actorId(actor), clock(), id);
      await audit(actor, 'GIVING_ADJUSTMENT_APPROVED', id, { resolution: j.resolution, allocation: a.id });
      return { id, status: 'APPROVED' };
    });
  }
  const approveRate = async (name, actor) => { authorize(actor, 'SUPER_ADMIN'); need(name && String(name).trim(), 'NAME_REQUIRED');
    await run('UPDATE config SET value=? WHERE key=?', JSON.stringify(String(name).trim()), 'giving_rate_approved_by'); await audit(actor, 'GIVING_RATE_APPROVED', '1 point = 1 ETB', { by: name }); return { ok: true }; };

  return { registerBank, submitRecipient, decideRecipient, eligibleFor, myDecisions, preview, confirm, myAllocations, recordSupportPayment,
    listAllocations, listRecipients, proposeAdjustment, decideAdjustment, approveRate, givingOf, RATE_MINOR_PER_POINT, bankHash };
}
module.exports = { attachGiving, givingOf, RATE_MINOR_PER_POINT };
