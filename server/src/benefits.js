'use strict';
// Member Benefits: contribution continuity, Edir mutual aid, Honor Badges.
// Reuses the finance engine's verified payments and ledger. No second payment ledger exists.
const { makeVault } = require('./privacy');
const { createHash } = require('node:crypto');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (
  member TEXT PRIMARY KEY, registered_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','DEACTIVATED_DECEASED','DEACTIVATED_INACTIVE')),
  status_reason TEXT, status_ms INTEGER, death_ms INTEGER
);
CREATE TABLE IF NOT EXISTS policy_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, data TEXT NOT NULL, effective_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL, reason TEXT, created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS continuity (
  member TEXT PRIMARY KEY, counter INTEGER NOT NULL, first_period TEXT NOT NULL, last_decided TEXT NOT NULL,
  zero_since_ms INTEGER, updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contribution_periods (
  member TEXT NOT NULL, period TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('COUNTED','MISSED')),
  payment_id INTEGER, decided_ms INTEGER NOT NULL, PRIMARY KEY (member, period)
);
CREATE TABLE IF NOT EXISTS contribution_payments (
  payment_id INTEGER PRIMARY KEY, member TEXT NOT NULL, period TEXT, counted INTEGER NOT NULL, reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS continuity_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, recorded_ms INTEGER NOT NULL, member TEXT NOT NULL, period TEXT,
  event TEXT NOT NULL, prev INTEGER NOT NULL, new INTEGER NOT NULL, reason TEXT NOT NULL, actor TEXT, payment_id INTEGER
);
CREATE INDEX IF NOT EXISTS ix_ch_member ON continuity_history(member, ts_ms);
CREATE TABLE IF NOT EXISTS continuity_corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, period TEXT NOT NULL, to_status TEXT NOT NULL CHECK (to_status IN ('COUNTED','MISSED')),
  reason TEXT NOT NULL, requested_by TEXT NOT NULL, requested_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', decided_by TEXT, decided_ms INTEGER
);
CREATE TABLE IF NOT EXISTS family_registry (member TEXT PRIMARY KEY, status TEXT NOT NULL CHECK (status IN ('SUBMITTED','VERIFIED')), submitted_ms INTEGER NOT NULL, verified_ms INTEGER, verified_by TEXT);
CREATE TABLE IF NOT EXISTS family_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, full_name TEXT NOT NULL, relationship TEXT NOT NULL,
  dob TEXT, contact TEXT, linked_member TEXT, status TEXT NOT NULL CHECK (status IN ('PENDING','VERIFIED','REJECTED')),
  life_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (life_status IN ('ACTIVE','DECEASED')),
  created_ms INTEGER NOT NULL, verified_by TEXT, verified_ms INTEGER, reject_reason TEXT, origin TEXT NOT NULL DEFAULT 'REGISTRY'
);
CREATE INDEX IF NOT EXISTS ix_fam_member ON family_records(member);
CREATE TABLE IF NOT EXISTS family_history (id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, member TEXT NOT NULL, family_id INTEGER, event TEXT NOT NULL, actor TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS family_additions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, full_name TEXT NOT NULL, relationship TEXT NOT NULL, dob TEXT, contact TEXT, linked_member TEXT,
  reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')), created_ms INTEGER NOT NULL,
  decided_by TEXT, decided_ms INTEGER, decision_reason TEXT, family_id INTEGER
);
CREATE TABLE IF NOT EXISTS family_exceptions (id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, extra INTEGER NOT NULL, reason TEXT NOT NULL, by TEXT NOT NULL, ts_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS beneficiary_designations (id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, family_id INTEGER NOT NULL, designated_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS death_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, subject_type TEXT NOT NULL CHECK (subject_type IN ('MEMBER','FAMILY')), member TEXT NOT NULL, family_id INTEGER,
  date_of_death_ms INTEGER NOT NULL, reported_by TEXT NOT NULL, reported_ms INTEGER NOT NULL, evidence_ids TEXT,
  status TEXT NOT NULL DEFAULT 'REPORTED' CHECK (status IN ('REPORTED','VERIFIED','REJECTED')), verified_by TEXT, verified_ms INTEGER, decision_reason TEXT
);
CREATE TABLE IF NOT EXISTS edir_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, subject_type TEXT NOT NULL, family_id INTEGER, relationship TEXT NOT NULL,
  death_report_id INTEGER NOT NULL, event_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('SUBMITTED','UNDER_REVIEW','APPROVED','REJECTED','PAYMENT_PENDING','PAID','CLOSED')),
  mission_status TEXT NOT NULL DEFAULT 'IN_PROGRESS' CHECK (mission_status IN ('IN_PROGRESS','MISSION_ACCOMPLISHED')),
  submitted_by TEXT NOT NULL, submitted_ms INTEGER NOT NULL, eligibility TEXT, officer TEXT, officer_ms INTEGER,
  approver TEXT, approved_ms INTEGER, decision_reason TEXT, amount_minor INTEGER, policy_version_id INTEGER,
  beneficiary_family_id INTEGER, beneficiary_name TEXT, beneficiary_relationship TEXT, beneficiary_exception_by TEXT, beneficiary_exception_reason TEXT,
  idem_key TEXT UNIQUE, closed_ms INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_claim_event ON edir_claims(event_key) WHERE status <> 'REJECTED';
CREATE TABLE IF NOT EXISTS claim_history (id INTEGER PRIMARY KEY AUTOINCREMENT, claim_id INTEGER NOT NULL, ts_ms INTEGER NOT NULL, from_status TEXT, to_status TEXT NOT NULL, actor TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS edir_disbursements (
  id INTEGER PRIMARY KEY AUTOINCREMENT, claim_id INTEGER NOT NULL UNIQUE, amount_minor INTEGER NOT NULL, method TEXT NOT NULL, reference TEXT NOT NULL,
  payee TEXT, evidence_id TEXT, confirmed_by TEXT NOT NULL, confirmed_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY, owner_member TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('FAMILY','DEATH','BADGE','PAYMENT')), mime TEXT NOT NULL,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, uploaded_by TEXT NOT NULL, ts_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS achievements (
  id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, type TEXT NOT NULL, date_ms INTEGER NOT NULL, description TEXT, evidence_ids TEXT,
  status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','VERIFIED','REJECTED')), reviewed_by TEXT, reviewed_ms INTEGER, review_reason TEXT, created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS honor_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, level TEXT NOT NULL, achievement_ids TEXT, note TEXT,
  status TEXT NOT NULL CHECK (status IN ('SUBMITTED','APPROVED','REJECTED','REQUIRES_POLICY_CONFIRMATION')), snapshot TEXT, policy_version_id INTEGER,
  submitted_ms INTEGER NOT NULL, reviewer TEXT, decided_ms INTEGER, decision_reason TEXT
);
CREATE TABLE IF NOT EXISTS honor_awards (
  id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT NOT NULL, level TEXT NOT NULL, application_id INTEGER NOT NULL, policy_version_id INTEGER NOT NULL,
  awarded_ms INTEGER NOT NULL, awarded_by TEXT NOT NULL, UNIQUE (member, level)
);
CREATE TRIGGER IF NOT EXISTS chh_no_update BEFORE UPDATE ON continuity_history BEGIN SELECT RAISE(ABORT,'history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS chh_no_delete BEFORE DELETE ON continuity_history BEGIN SELECT RAISE(ABORT,'history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS clh_no_update BEFORE UPDATE ON claim_history BEGIN SELECT RAISE(ABORT,'history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS clh_no_delete BEFORE DELETE ON claim_history BEGIN SELECT RAISE(ABORT,'history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS fh_no_update BEFORE UPDATE ON family_history BEGIN SELECT RAISE(ABORT,'history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS fh_no_delete BEFORE DELETE ON family_history BEGIN SELECT RAISE(ABORT,'history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS pv_no_update BEFORE UPDATE ON policy_versions BEGIN SELECT RAISE(ABORT,'policy versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS pv_no_delete BEFORE DELETE ON policy_versions BEGIN SELECT RAISE(ABORT,'policy versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS fr_no_delete BEFORE DELETE ON family_records BEGIN SELECT RAISE(ABORT,'family records are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS ed_no_update BEFORE UPDATE ON edir_disbursements BEGIN SELECT RAISE(ABORT,'disbursements are immutable'); END;
CREATE TRIGGER IF NOT EXISTS ed_no_delete BEFORE DELETE ON edir_disbursements BEGIN SELECT RAISE(ABORT,'disbursements are immutable'); END;
`;

const FAMILY_REL = ['MOTHER', 'FATHER', 'SPOUSE', 'CHILD', 'SISTER', 'BROTHER'];
const ACH_TYPES = ['BLOOD_DONATION', 'SHORT_COURSE', 'EMPLOYEE_OF_YEAR', 'FREE_PROFESSIONAL_SERVICE', 'MATERIAL_SUPPLY', 'RESEARCH_PROPOSAL', 'TECHNOLOGY_SOLUTION', 'ORGAN_DONATION', 'MISSION_INJURY'];
const LEVELS = ['WHITE', 'RED', 'YELLOW', 'GREEN', 'GOLDEN'];
const DEFAULT_POLICIES = {
  CONTRIBUTION: { graceDays: 10, tzOffsetMin: 180 },    // Africa/Addis_Ababa is UTC+3 all year
  FAMILY: { max: 5, extraRelationships: [], countsPendingAgainstLimit: true },
  INACTIVITY: { months: 36, autoDeactivate: false },
  EDIR: {
    amounts: { MEMBER: 1000000, MOTHER: 600000, FATHER: 600000, SPOUSE: 600000, CHILD: 600000, SISTER: 300000, BROTHER: 300000 },   // ETB, minor units (cents)
    minMembershipMonths: 6, minContinuity: 6, requireRegisteredBeforeDeath: true, walletTransferEnabled: false
  },
  BADGE: { levels: {
    WHITE: { months: 12, combine: 'AND', achievements: [{ type: 'BLOOD_DONATION', count: 3, withinMonths: 12 }, { type: 'SHORT_COURSE', count: 3 }, { type: 'EMPLOYEE_OF_YEAR', count: 1 }, { type: 'FREE_PROFESSIONAL_SERVICE', count: 1 }, { type: 'MATERIAL_SUPPLY', count: 1 }] },
    RED: { months: 36, combine: 'AND', achievements: [{ type: 'BLOOD_DONATION', count: 6, withinMonths: 36 }, { type: 'RESEARCH_PROPOSAL', count: 1 }] },
    YELLOW: { months: 96, combine: 'AND', achievements: [{ type: 'TECHNOLOGY_SOLUTION', count: 1 }, { type: 'BLOOD_DONATION', count: 16, withinMonths: 96 }] },
    GREEN: { months: 180, combine: 'OR', achievements: [{ type: 'BLOOD_DONATION', count: 28, withinMonths: 180 }] },     // the OR is the organization's stated policy
    GOLDEN: { months: 300, confirmed: false }                                                                                      // REQUIRES_POLICY_CONFIRMATION
  } }
};
const PERMS = {
  MEMBER: ['family.submit', 'death.report', 'claim.submit', 'badge.apply', 'evidence.upload'],
  EDIR_OFFICER: ['family.verify', 'death.verify', 'claim.verify', 'death.report', 'evidence.upload'],
  HONOR_REVIEWER: ['honor.review'],
  FINANCE: ['edir.pay', 'evidence.upload'],
  ADMIN: ['family.approve', 'claim.decide', 'claim.close', 'member.deactivate', 'member.reactivate', 'honor.review', 'death.report', 'continuity.correct.request', 'evidence.upload'],
  SUPER_ADMIN: ['family.approve', 'claim.decide', 'claim.close', 'member.deactivate', 'member.reactivate', 'honor.review', 'death.report', 'continuity.correct.request', 'continuity.correct.approve', 'policy.manage', 'family.exception', 'claim.beneficiary_exception', 'evidence.upload'],
  SYSTEM: ['system']
};

function attachBenefits(engine, opts = {}) {
  const { db, clock, tx, get, all, run, err, audit, post, balance } = engine;
  const vault = opts.vault || makeVault({ env: engine.env, storageDir: opts.storageDir });
  db.exec(SCHEMA);
  const DAY = 864e5, MIN = 60000;

  // ---------- helpers ----------
  const can = (actor, perm) => !!(actor && (PERMS[actor.role] || []).includes(perm));
  const need = (actor, perm) => { if (!can(actor, perm)) throw err('FORBIDDEN', 'not permitted'); return actor; };
  const aid = a => (a && a.id) || '';
  const isSelf = (actor, member) => !!actor && actor.role === 'MEMBER' && actor.id === member;
  const staffNot = (actor, ...ids) => { if (ids.some(x => x && x === aid(actor))) throw err('SEPARATION_OF_DUTIES', 'the same person cannot perform this step'); };
  const hist = (table, row) => run(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`, ...Object.values(row));

  // ---------- policies (versioned, effective-dated, immutable) ----------
  for (const [kind, data] of Object.entries(DEFAULT_POLICIES))
    if (!get('SELECT 1 x FROM policy_versions WHERE kind=?', kind)) run('INSERT INTO policy_versions(kind,data,effective_ms,created_by,reason,created_ms) VALUES (?,?,?,?,?,?)', kind, JSON.stringify(data), 0, 'SYSTEM:', 'initial policy', clock());
  const policyRow = (kind, at = clock()) => get('SELECT * FROM policy_versions WHERE kind=? AND effective_ms<=? ORDER BY effective_ms DESC, id DESC LIMIT 1', kind, at);
  const policy = (kind, at) => JSON.parse(policyRow(kind, at).data);
  function setPolicy(kind, data, effectiveMs, reason, actor) {
    need(actor, 'policy.manage');
    if (!DEFAULT_POLICIES[kind]) throw err('UNKNOWN_POLICY');
    if (!reason) throw err('REASON_REQUIRED');
    const bad = m => { throw err('BAD_POLICY', m); };
    if (kind === 'FAMILY' && !(Number.isInteger(data.max) && data.max >= 0 && data.max <= 50)) bad('family max must be an integer 0..50');
    if (kind === 'EDIR') { for (const [r, v] of Object.entries(data.amounts || {})) if (!(Number.isInteger(v) && v >= 0)) bad('amounts must be non-negative integers (minor units): ' + r); if (!data.amounts || !data.amounts.MEMBER) bad('MEMBER amount is required'); }
    if (kind === 'CONTRIBUTION' && !(Number.isInteger(data.graceDays) && data.graceDays >= 0 && data.graceDays <= 28)) bad('graceDays must be 0..28');
    if (kind === 'BADGE') for (const l of LEVELS) if (!(data.levels && data.levels[l] && Number.isInteger(data.levels[l].months))) bad('every badge level needs months');
    const eff = effectiveMs == null ? clock() : effectiveMs;
    return tx(() => { const id = Number(run('INSERT INTO policy_versions(kind,data,effective_ms,created_by,reason,created_ms) VALUES (?,?,?,?,?,?)', kind, JSON.stringify(data), eff, `${actor.role}:${aid(actor)}`, reason, clock()).lastInsertRowid); audit(actor, 'POLICY_VERSION_CREATED', id, { kind, effective: eff, reason }); return id; });
  }
  const getPolicies = actor => { if (!(can(actor, 'policy.manage') || ['ADMIN', 'FINANCE'].includes(actor && actor.role))) throw err('FORBIDDEN'); return Object.fromEntries(Object.keys(DEFAULT_POLICIES).map(k => [k, { id: policyRow(k).id, ...policy(k) }])); };
  function confirmGoldenPolicy(rule, reason, actor) {   // the only way Golden can become awardable
    need(actor, 'policy.manage'); const cur = policy('BADGE');
    if (!(rule && Number.isInteger(rule.months) && ['AND', 'OR'].includes(rule.combine) && Array.isArray(rule.achievements) && rule.achievements.every(a => ACH_TYPES.includes(a.type) && Number.isInteger(a.count) && a.count > 0))) throw err('BAD_POLICY', 'Golden rule needs months, combine (AND/OR) and a list of achievements');
    cur.levels.GOLDEN = { ...rule, confirmed: true, confirmedBy: `${actor.role}:${aid(actor)}` };
    return setPolicy('BADGE', cur, clock(), reason || 'Golden Badge policy confirmed by the organization', actor);
  }

  // ---------- time (billing months in the configured timezone, default Africa/Addis_Ababa) ----------
  const off = () => policy('CONTRIBUTION').tzOffsetMin * MIN, grace = () => policy('CONTRIBUTION').graceDays;
  const local = ms => new Date(ms + off());
  const periodOf = ms => { const d = local(ms); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); };
  const dayOf = ms => local(ms).getUTCDate();
  const nextP = p => { let [y, m] = p.split('-').map(Number); m++; if (m > 12) { m = 1; y++; } return y + '-' + String(m).padStart(2, '0'); };
  const prevP = p => { let [y, m] = p.split('-').map(Number); m--; if (m < 1) { m = 12; y--; } return y + '-' + String(m).padStart(2, '0'); };
  // A period closes at the END of day `graceDays` of the following month (local time).
  const deadlineMs = p => { const [y, m] = nextP(p).split('-').map(Number); return Date.UTC(y, m - 1, 1) - off() + grace() * DAY; };
  const addMonths = (ms, n) => { const d = new Date(ms); const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1); const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n + 1, 0)).getUTCDate(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()); };

  // ---------- members ----------
  function ensureMember(member, registeredMs) {
    let m = get('SELECT * FROM members WHERE member=?', member);
    if (!m) { run('INSERT INTO members(member,registered_ms,status) VALUES (?,?,?)', member, registeredMs, 'ACTIVE'); m = get('SELECT * FROM members WHERE member=?', member); }
    return m;
  }
  function registerMember({ member, registeredMs }, actor) {
    need(actor, 'system'); if (!member) throw err('BAD_REQUEST');
    return tx(() => { const m = ensureMember(member, registeredMs == null ? clock() : registeredMs); audit(actor, 'MEMBER_REGISTERED', member); return m; });
  }
  const getMember = member => get('SELECT * FROM members WHERE member=?', member);
  const assertActive = member => { const m = getMember(member); if (!m) throw err('MEMBER_NOT_FOUND'); if (m.status !== 'ACTIVE') throw err('ACCOUNT_NOT_ACTIVE', 'this account is ' + m.status); return m; };

  // ---------- continuity counter ----------
  const getC = member => get('SELECT * FROM continuity WHERE member=?', member);
  const periodRow = (member, p) => get('SELECT * FROM contribution_periods WHERE member=? AND period=?', member, p);
  function setCounter(member, newVal, { period, event, reason, actor, paymentId, effMs }) {
    const c = getC(member), prev = c ? c.counter : 0, now = clock(), eff = effMs == null ? now : effMs;
    const zero = newVal === 0 ? (c && c.zero_since_ms != null && prev === 0 ? c.zero_since_ms : eff) : null;
    run('UPDATE continuity SET counter=?, zero_since_ms=?, updated_ms=? WHERE member=?', newVal, zero, now, member);
    hist('continuity_history', { ts_ms: eff, recorded_ms: now, member, period: period || null, event, prev, new: newVal, reason, actor: actor || 'SYSTEM:', payment_id: paymentId || null });
  }
  // Apply "missed month" decrements for every period whose deadline has passed. Idempotent: one row per member+period.
  function closeDue(member, nowMs) {
    const c = getC(member); if (!c) return 0;
    let n = 0, p = nextP(c.last_decided);
    while (deadlineMs(p) <= nowMs) {
      if (!periodRow(member, p)) {
        const cur = getC(member).counter;
        run("INSERT INTO contribution_periods(member,period,status,payment_id,decided_ms) VALUES (?,?, 'MISSED', NULL, ?)", member, p, clock());
        setCounter(member, Math.max(0, cur - 1), { period: p, event: 'MISSED', reason: `no qualifying payment for ${p} by its deadline`, effMs: deadlineMs(p) }); n++;
      }
      run('UPDATE continuity SET last_decided=? WHERE member=?', p, member); p = nextP(p);
    }
    return n;
  }
  function onMonthlyPayment(pay) {
    const m = ensureMember(pay.member, pay.ts);
    const record = (period, counted, reason) => run('INSERT OR IGNORE INTO contribution_payments(payment_id,member,period,counted,reason) VALUES (?,?,?,?,?)', pay.paymentId, pay.member, period, counted ? 1 : 0, reason);
    if (m.status !== 'ACTIVE') return record(null, 0, 'ACCOUNT_NOT_ACTIVE');
    closeDue(pay.member, pay.ts);
    let c = getC(pay.member), target = periodOf(pay.ts);
    // First verified contribution starts the counter on its own month. Afterwards, a payment in the first graceDays days
    // of a month belongs to the PREVIOUS month if that month has no qualifying payment yet; otherwise to the current month.
    if (c && dayOf(pay.ts) <= grace()) { const prev = prevP(target); if (prev > c.first_period && !periodRow(pay.member, prev)) target = prev; }
    if (periodRow(pay.member, target)) return record(target, 0, 'PERIOD_ALREADY_DECIDED');
    run("INSERT INTO contribution_periods(member,period,status,payment_id,decided_ms) VALUES (?,?, 'COUNTED', ?, ?)", pay.member, target, pay.paymentId, pay.ts);
    if (!c) { run('INSERT INTO continuity(member,counter,first_period,last_decided,zero_since_ms,updated_ms) VALUES (?,?,?,?,NULL,?)', pay.member, 0, target, target, clock()); }
    const prevVal = getC(pay.member).counter;
    setCounter(pay.member, prevVal + 1, { period: target, event: 'COUNTED', reason: target === periodOf(pay.ts) ? 'verified contribution for the current month' : `verified contribution inside the ${grace()}-day window counted for ${target}`, paymentId: pay.paymentId, effMs: pay.ts });
    record(target, 1, 'COUNTED');
  }
  engine.hooks.push(pay => {
    if (pay.kind === 'REGISTRATION' && pay.member) ensureMember(pay.member, pay.ts);
    if (pay.kind === 'MONTHLY' && pay.member) onMonthlyPayment(pay);
  });
  const counterAt = (member, ms) => { const r = get('SELECT new FROM continuity_history WHERE member=? AND ts_ms<=? ORDER BY ts_ms DESC, id DESC LIMIT 1', member, ms); return r ? r.new : 0; };
  function closeAllDue(actor) { need(actor, 'system'); return tx(() => { let n = 0; for (const r of all("SELECT c.member FROM continuity c JOIN members m ON m.member=c.member WHERE m.status='ACTIVE'")) n += closeDue(r.member, clock()); return n; }); }
  function continuitySummary(member, actor) {
    if (!(isSelf(actor, member) || ['ADMIN', 'SUPER_ADMIN', 'EDIR_OFFICER', 'HONOR_REVIEWER', 'FINANCE'].includes(actor && actor.role))) throw err('FORBIDDEN');
    return tx(() => { closeDue(member, clock()); const m = getMember(member), c = getC(member);
      return { member, membershipStart: m ? m.registered_ms : null, accountStatus: m ? m.status : null, counter: c ? c.counter : 0, firstPeriod: c ? c.first_period : null,
        lifetimeVerifiedContributions: get("SELECT COUNT(*) n, COALESCE(SUM(amount_minor),0) s FROM payments WHERE member=? AND kind='MONTHLY' AND status='VERIFIED'", member),
        countedPeriods: get("SELECT COUNT(*) n FROM contribution_periods WHERE member=? AND status='COUNTED'", member).n, missedPeriods: get("SELECT COUNT(*) n FROM contribution_periods WHERE member=? AND status='MISSED'", member).n,
        history: all('SELECT ts_ms,period,event,prev,new,reason FROM continuity_history WHERE member=? ORDER BY ts_ms,id', member) }; });
  }
  // Exceptional correction: never silent. One person proposes, a DIFFERENT Super Admin approves; both are audited and history is appended.
  function proposeContinuityCorrection({ member, period, toStatus, reason }, actor) {
    need(actor, 'continuity.correct.request'); if (!reason || reason.length < 10) throw err('REASON_REQUIRED');
    if (!periodRow(member, period)) throw err('PERIOD_NOT_FOUND');
    const id = Number(run('INSERT INTO continuity_corrections(member,period,to_status,reason,requested_by,requested_ms) VALUES (?,?,?,?,?,?)', member, period, toStatus, reason, aid(actor), clock()).lastInsertRowid);
    audit(actor, 'CONTINUITY_CORRECTION_PROPOSED', id, { member, period, toStatus }); return id;
  }
  function approveContinuityCorrection(id, actor) {
    need(actor, 'continuity.correct.approve');
    return tx(() => { const r = get('SELECT * FROM continuity_corrections WHERE id=?', id); if (!r || r.status !== 'PENDING') throw err('NOT_PENDING'); staffNot(actor, r.requested_by);
      const cur = periodRow(r.member, r.period); if (cur.status === r.to_status) throw err('NO_CHANGE');
      run('UPDATE continuity_corrections SET status=?, decided_by=?, decided_ms=? WHERE id=?', 'APPROVED', aid(actor), clock(), id);
      run('UPDATE contribution_periods SET status=? WHERE member=? AND period=?', r.to_status, r.member, r.period);
      const v = getC(r.member).counter; setCounter(r.member, Math.max(0, v + (r.to_status === 'COUNTED' ? 1 : -1)), { period: r.period, event: 'CORRECTION', reason: r.reason, actor: `${actor.role}:${aid(actor)}` });
      audit(actor, 'CONTINUITY_CORRECTION_APPROVED', id, { member: r.member, period: r.period, to: r.to_status }); return true; });
  }

  // ---------- inactivity / deactivation ----------
  const openClaims = member => get("SELECT COUNT(*) n FROM edir_claims WHERE member=? AND status NOT IN ('REJECTED','CLOSED')", member).n;
  function inactivityCandidates(actor) {
    need(actor, 'member.deactivate'); const months = policy('INACTIVITY').months, now = clock();
    return all("SELECT c.member, c.zero_since_ms FROM continuity c JOIN members m ON m.member=c.member WHERE m.status='ACTIVE' AND c.counter=0 AND c.zero_since_ms IS NOT NULL").filter(r => addMonths(r.zero_since_ms, months) <= now && !openClaims(r.member));
  }
  function deactivateInactive(member, reason, actor) {
    need(actor, 'member.deactivate'); if (!reason) throw err('REASON_REQUIRED');
    return tx(() => { assertActive(member); closeDue(member, clock()); const c = getC(member);
      if (!c || c.counter !== 0 || c.zero_since_ms == null) throw err('NOT_INACTIVE', 'a zero counter is required');
      if (addMonths(c.zero_since_ms, policy('INACTIVITY').months) > clock()) throw err('INACTIVITY_PERIOD_NOT_REACHED');
      if (openClaims(member)) throw err('OPEN_CLAIM');
      run("UPDATE members SET status='DEACTIVATED_INACTIVE', status_reason=?, status_ms=? WHERE member=?", reason, clock(), member); audit(actor, 'MEMBER_DEACTIVATED_INACTIVE', member, { reason }); return true; });
  }
  function reactivateMember(member, reason, actor) {
    need(actor, 'member.reactivate'); if (!reason) throw err('REASON_REQUIRED');
    return tx(() => { const m = getMember(member); if (!m) throw err('MEMBER_NOT_FOUND'); if (m.status !== 'DEACTIVATED_INACTIVE') throw err('CANNOT_REACTIVATE', 'only inactivity deactivations can be reactivated');
      run("UPDATE members SET status='ACTIVE', status_reason=?, status_ms=? WHERE member=?", reason, clock(), member);
      if (getC(member)) run('UPDATE continuity SET zero_since_ms=? WHERE member=? AND counter=0', clock(), member);   // history is kept; the inactivity clock restarts
      audit(actor, 'MEMBER_REACTIVATED', member, { reason }); return true; });
  }

  // ---------- evidence (private, encrypted, access-controlled) ----------
  const EVIDENCE_READERS = { FAMILY: ['EDIR_OFFICER', 'ADMIN', 'SUPER_ADMIN'], DEATH: ['EDIR_OFFICER', 'ADMIN', 'SUPER_ADMIN'], BADGE: ['HONOR_REVIEWER', 'ADMIN', 'SUPER_ADMIN'], PAYMENT: ['FINANCE', 'ADMIN', 'SUPER_ADMIN'] };
  function uploadEvidence({ ownerMember, kind, bytes }, actor) {
    need(actor, 'evidence.upload'); if (!EVIDENCE_READERS[kind]) throw err('BAD_KIND');
    if (actor.role === 'MEMBER' && actor.id !== ownerMember && !(kind === 'DEATH' && isHeir(actor.id, ownerMember))) throw err('FORBIDDEN');
    if (actor.role === 'FINANCE' && kind !== 'PAYMENT') throw err('FORBIDDEN');
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []); if (!buf.length) throw err('EMPTY_FILE');
    if (buf.length > 5 * 1024 * 1024) throw err('FILE_TOO_LARGE');
    const mime = vault.sniff(buf); if (!mime) throw err('FILE_TYPE_NOT_ALLOWED', 'only PDF, JPEG and PNG are accepted');
    const id = vault.saveFile(buf);
    run('INSERT INTO evidence(id,owner_member,kind,mime,size,sha256,uploaded_by,ts_ms) VALUES (?,?,?,?,?,?,?,?)', id, ownerMember, kind, mime, buf.length, createHash('sha256').update(buf).digest('hex'), `${actor.role}:${aid(actor)}`, clock());
    audit(actor, 'EVIDENCE_UPLOADED', id, { kind, size: buf.length }); return id;
  }
  function readEvidence(id, actor) {
    const e = get('SELECT * FROM evidence WHERE id=?', id); if (!e) throw err('NOT_FOUND');
    const ok = (actor && actor.role === 'MEMBER' && actor.id === e.owner_member) || (actor && EVIDENCE_READERS[e.kind].includes(actor.role));
    if (!ok) throw err('FORBIDDEN');
    audit(actor, 'EVIDENCE_READ', id, { kind: e.kind }); return { mime: e.mime, bytes: vault.loadFile(id) };
  }
  const isHeir = (heir, member) => { const des = get('SELECT family_id FROM beneficiary_designations WHERE member=? ORDER BY id DESC LIMIT 1', member), f = des && get('SELECT linked_member FROM family_records WHERE id=?', des.family_id); return !!(f && f.linked_member && f.linked_member === heir); };
  const evidenceOk = (ids, member) => { for (const id of ids || []) { const e = get('SELECT owner_member FROM evidence WHERE id=?', id); if (!e || e.owner_member !== member) throw err('BAD_EVIDENCE'); } };

  // ---------- family registry ----------
  const relAllowed = () => [...FAMILY_REL, ...(policy('FAMILY').extraRelationships || [])];
  const limitFor = member => policy('FAMILY').max + (get('SELECT COALESCE(SUM(extra),0) s FROM family_exceptions WHERE member=?', member).s);
  const usedSlots = member => get("SELECT COUNT(*) n FROM family_records WHERE member=? AND status IN ('PENDING','VERIFIED') AND life_status='ACTIVE'", member).n
    + (policy('FAMILY').countsPendingAgainstLimit ? get("SELECT COUNT(*) n FROM family_additions WHERE member=? AND status='PENDING'", member).n : 0);
  function cleanPerson(p) {
    if (!p || !p.fullName || !String(p.fullName).trim() || String(p.fullName).length > 120) throw err('BAD_FAMILY_RECORD', 'full name is required');
    if (!relAllowed().includes(p.relationship)) throw err('BAD_RELATIONSHIP');
    if (p.dob && !/^\d{4}-\d{2}-\d{2}$/.test(p.dob)) throw err('BAD_FAMILY_RECORD', 'date of birth must be YYYY-MM-DD');
    return { full_name: vault.seal(String(p.fullName).trim()), relationship: p.relationship, dob: vault.seal(p.dob), contact: vault.seal(p.contact ? String(p.contact).slice(0, 120) : null), linked_member: p.linkedMember || null };
  }
  const famHist = (member, familyId, event, actor, note) => hist('family_history', { ts_ms: clock(), member, family_id: familyId || null, event, actor: actor ? `${actor.role}:${aid(actor)}` : null, note: note || null });
  function submitFamilyRegistry({ member, records }, actor) {
    need(actor, 'family.submit'); if (!isSelf(actor, member)) throw err('FORBIDDEN');
    return tx(() => { assertActive(member); if (get('SELECT 1 x FROM family_registry WHERE member=?', member)) throw err('REGISTRY_ALREADY_SUBMITTED', 'use a family addition request');
      if (!Array.isArray(records) || !records.length) throw err('BAD_FAMILY_RECORD', 'at least one record is required');
      if (records.length + usedSlots(member) > limitFor(member)) throw err('FAMILY_LIMIT_REACHED', `maximum ${limitFor(member)} family members`);
      const ids = records.map(r => { const c = cleanPerson(r); const id = Number(run("INSERT INTO family_records(member,full_name,relationship,dob,contact,linked_member,status,created_ms) VALUES (?,?,?,?,?,?, 'PENDING', ?)", member, c.full_name, c.relationship, c.dob, c.contact, c.linked_member, clock()).lastInsertRowid); famHist(member, id, 'SUBMITTED', actor); return id; });
      run("INSERT INTO family_registry(member,status,submitted_ms) VALUES (?, 'SUBMITTED', ?)", member, clock()); audit(actor, 'FAMILY_REGISTRY_SUBMITTED', member, { count: ids.length }); return ids; });
  }
  function verifyFamilyRecord(id, decision, reason, actor) {
    need(actor, 'family.verify'); if (!['VERIFIED', 'REJECTED'].includes(decision)) throw err('BAD_DECISION'); if (decision === 'REJECTED' && !reason) throw err('REASON_REQUIRED');
    return tx(() => { const r = get('SELECT * FROM family_records WHERE id=?', id); if (!r) throw err('NOT_FOUND'); if (r.status !== 'PENDING') throw err('NOT_PENDING'); staffNot(actor, r.member);
      run('UPDATE family_records SET status=?, verified_by=?, verified_ms=?, reject_reason=? WHERE id=?', decision, aid(actor), clock(), decision === 'REJECTED' ? reason : null, id); famHist(r.member, id, decision, actor, reason);
      const reg = get('SELECT * FROM family_registry WHERE member=?', r.member);
      if (reg && reg.status === 'SUBMITTED' && !get("SELECT 1 x FROM family_records WHERE member=? AND origin='REGISTRY' AND status='PENDING'", r.member) && get("SELECT 1 x FROM family_records WHERE member=? AND status='VERIFIED'", r.member)) {
        run("UPDATE family_registry SET status='VERIFIED', verified_ms=?, verified_by=? WHERE member=?", clock(), aid(actor), r.member); famHist(r.member, null, 'REGISTRY_VERIFIED', actor); }
      audit(actor, 'FAMILY_RECORD_' + decision, id, { member: r.member }); return true; });
  }
  function updateFamilyRecord(id, patch, actor) {
    need(actor, 'family.submit');
    return tx(() => { const r = get('SELECT * FROM family_records WHERE id=?', id); if (!r) throw err('NOT_FOUND'); if (!isSelf(actor, r.member)) throw err('FORBIDDEN');
      if (r.life_status === 'DECEASED') throw err('RECORD_LOCKED', 'records of deceased persons cannot be edited');
      const c = cleanPerson({ fullName: patch.fullName != null ? patch.fullName : vault.open(r.full_name), relationship: patch.relationship || r.relationship, dob: patch.dob !== undefined ? patch.dob : vault.open(r.dob), contact: patch.contact !== undefined ? patch.contact : vault.open(r.contact), linkedMember: r.linked_member });
      run("UPDATE family_records SET full_name=?, relationship=?, dob=?, contact=?, status='PENDING', verified_by=NULL, verified_ms=NULL WHERE id=?", c.full_name, c.relationship, c.dob, c.contact, id); famHist(r.member, id, 'EDITED_RESUBMITTED', actor); return true; });
  }
  function requestFamilyAddition({ member, person, reason }, actor) {
    need(actor, 'family.submit'); if (!isSelf(actor, member)) throw err('FORBIDDEN');
    return tx(() => { assertActive(member); const reg = get('SELECT * FROM family_registry WHERE member=?', member); if (!reg || reg.status !== 'VERIFIED') throw err('REGISTRY_NOT_VERIFIED');
      if (!reason || String(reason).trim().length < 30) throw err('REASON_REQUIRED', 'give a convincing reason (at least 30 characters)');
      if (usedSlots(member) + 1 > limitFor(member)) throw err('FAMILY_LIMIT_REACHED', `maximum ${limitFor(member)} family members`);
      const c = cleanPerson(person); const id = Number(run('INSERT INTO family_additions(member,full_name,relationship,dob,contact,linked_member,reason,created_ms) VALUES (?,?,?,?,?,?,?,?)', member, c.full_name, c.relationship, c.dob, c.contact, c.linked_member, String(reason).trim().slice(0, 1000), clock()).lastInsertRowid);
      famHist(member, null, 'ADDITION_REQUESTED', actor, 'request ' + id); audit(actor, 'FAMILY_ADDITION_REQUESTED', id, { member }); return id; });
  }
  function decideFamilyAddition(id, approve, reason, actor) {
    need(actor, 'family.approve'); if (!reason) throw err('REASON_REQUIRED');
    return tx(() => { const a = get('SELECT * FROM family_additions WHERE id=?', id); if (!a || a.status !== 'PENDING') throw err('NOT_PENDING'); staffNot(actor, a.member);
      let fid = null;
      if (approve) {
        const slots = get("SELECT COUNT(*) n FROM family_records WHERE member=? AND status IN ('PENDING','VERIFIED') AND life_status='ACTIVE'", a.member).n;
        if (slots + 1 > limitFor(a.member)) throw err('FAMILY_LIMIT_REACHED');
        fid = Number(run("INSERT INTO family_records(member,full_name,relationship,dob,contact,linked_member,status,created_ms,origin) VALUES (?,?,?,?,?,?, 'PENDING', ?, 'ADDITION')", a.member, a.full_name, a.relationship, a.dob, a.contact, a.linked_member, clock()).lastInsertRowid);   // still needs Edir Officer verification
      }
      run('UPDATE family_additions SET status=?, decided_by=?, decided_ms=?, decision_reason=?, family_id=? WHERE id=?', approve ? 'APPROVED' : 'REJECTED', aid(actor), clock(), reason, fid, id);
      famHist(a.member, fid, approve ? 'ADDITION_APPROVED' : 'ADDITION_REJECTED', actor, reason); audit(actor, approve ? 'FAMILY_ADDITION_APPROVED' : 'FAMILY_ADDITION_REJECTED', id, { member: a.member }); return fid; });
  }
  function grantFamilyException({ member, extra, reason }, actor) {
    need(actor, 'family.exception'); if (!reason || !(Number.isInteger(extra) && extra > 0 && extra <= 10)) throw err('BAD_REQUEST');
    run('INSERT INTO family_exceptions(member,extra,reason,by,ts_ms) VALUES (?,?,?,?,?)', member, extra, reason, aid(actor), clock()); audit(actor, 'FAMILY_LIMIT_EXCEPTION', member, { extra, reason }); return true;
  }
  const viewRecord = r => ({ id: r.id, fullName: vault.open(r.full_name), relationship: r.relationship, dob: vault.open(r.dob), contact: vault.open(r.contact), status: r.status, lifeStatus: r.life_status, linkedMember: r.linked_member, rejectReason: r.reject_reason, origin: r.origin });
  function getFamily(member, actor) {
    const staff = actor && ['EDIR_OFFICER', 'ADMIN', 'SUPER_ADMIN'].includes(actor.role);
    if (!(isSelf(actor, member) || staff)) throw err('FORBIDDEN');
    if (!isSelf(actor, member)) audit(actor, 'FAMILY_VIEWED', member);
    const reg = get('SELECT status FROM family_registry WHERE member=?', member), des = get('SELECT family_id FROM beneficiary_designations WHERE member=? ORDER BY id DESC LIMIT 1', member);
    return { registry: reg ? reg.status : 'NONE', limit: limitFor(member), used: usedSlots(member), beneficiaryFamilyId: des ? des.family_id : null,
      records: all('SELECT * FROM family_records WHERE member=? ORDER BY id', member).map(viewRecord),
      additions: all('SELECT id,relationship,status,reason,decision_reason,created_ms FROM family_additions WHERE member=? ORDER BY id', member) };
  }
  function designateBeneficiary({ member, familyId }, actor) {
    need(actor, 'family.submit'); if (!isSelf(actor, member)) throw err('FORBIDDEN');
    return tx(() => { assertActive(member); const r = get('SELECT * FROM family_records WHERE id=? AND member=?', familyId, member); if (!r || r.status !== 'VERIFIED' || r.life_status !== 'ACTIVE') throw err('BENEFICIARY_NOT_ELIGIBLE', 'choose a verified, living family member');
      run('INSERT INTO beneficiary_designations(member,family_id,designated_ms) VALUES (?,?,?)', member, familyId, clock()); famHist(member, familyId, 'BENEFICIARY_DESIGNATED', actor); audit(actor, 'BENEFICIARY_DESIGNATED', member, { familyId }); return true; });
  }

  // ---------- deaths ----------
  function reportDeath({ subjectType, member, familyId, dateOfDeathMs, evidenceIds }, actor) {
    need(actor, 'death.report'); if (!['MEMBER', 'FAMILY'].includes(subjectType)) throw err('BAD_REQUEST');
    if (!(Number.isInteger(dateOfDeathMs) && dateOfDeathMs <= clock())) throw err('BAD_DATE');
    return tx(() => { const m = getMember(member); if (!m) throw err('MEMBER_NOT_FOUND');
      if (actor.role === 'MEMBER') {
        const des = get('SELECT family_id FROM beneficiary_designations WHERE member=? ORDER BY id DESC LIMIT 1', member), designated = des && get('SELECT linked_member FROM family_records WHERE id=?', des.family_id);
        if (!(subjectType === 'FAMILY' && actor.id === member) && !(subjectType === 'MEMBER' && designated && designated.linked_member === actor.id)) throw err('FORBIDDEN');
      }
      if (subjectType === 'FAMILY') { const f = get('SELECT * FROM family_records WHERE id=? AND member=?', familyId, member); if (!f) throw err('FAMILY_NOT_FOUND'); if (f.life_status === 'DECEASED') throw err('ALREADY_DECEASED'); }
      if (subjectType === 'MEMBER' && m.status === 'DEACTIVATED_DECEASED') throw err('ALREADY_DECEASED');
      if (get("SELECT 1 x FROM death_reports WHERE member=? AND subject_type=? AND COALESCE(family_id,0)=COALESCE(?,0) AND status<>'REJECTED'", member, subjectType, familyId || null)) throw err('DUPLICATE_REPORT');
      for (const e of evidenceIds || []) { const ev = get('SELECT owner_member, kind FROM evidence WHERE id=?', e); if (!ev || ev.owner_member !== member || ev.kind !== 'DEATH') throw err('BAD_EVIDENCE'); }
      const id = Number(run('INSERT INTO death_reports(subject_type,member,family_id,date_of_death_ms,reported_by,reported_ms,evidence_ids) VALUES (?,?,?,?,?,?,?)', subjectType, member, familyId || null, dateOfDeathMs, `${actor.role}:${aid(actor)}`, clock(), JSON.stringify(evidenceIds || [])).lastInsertRowid);
      audit(actor, 'DEATH_REPORTED', id, { subjectType, member }); return id; });
  }
  function verifyDeath(id, decision, reason, actor) {
    need(actor, 'death.verify'); if (!['VERIFIED', 'REJECTED'].includes(decision)) throw err('BAD_DECISION'); if (decision === 'REJECTED' && !reason) throw err('REASON_REQUIRED');
    return tx(() => { const d = get('SELECT * FROM death_reports WHERE id=?', id); if (!d || d.status !== 'REPORTED') throw err('NOT_PENDING'); staffNot(actor, d.member, d.reported_by.split(':')[1]);
      if (decision === 'VERIFIED' && !JSON.parse(d.evidence_ids || '[]').length) throw err('EVIDENCE_REQUIRED', 'a death cannot be verified without evidence');
      run('UPDATE death_reports SET status=?, verified_by=?, verified_ms=?, decision_reason=? WHERE id=?', decision, aid(actor), clock(), reason || null, id);
      if (decision === 'VERIFIED' && d.subject_type === 'FAMILY') { run("UPDATE family_records SET life_status='DECEASED' WHERE id=?", d.family_id); famHist(d.member, d.family_id, 'DECEASED_VERIFIED', actor); }
      audit(actor, 'DEATH_' + decision, id, { member: d.member }); return true; });
  }
  function deactivateDeceasedMember(member, deathReportId, actor) {
    need(actor, 'member.deactivate');
    return tx(() => { const d = get("SELECT * FROM death_reports WHERE id=? AND member=? AND subject_type='MEMBER' AND status='VERIFIED'", deathReportId, member); if (!d) throw err('DEATH_NOT_VERIFIED'); staffNot(actor, member);
      const m = getMember(member); if (m.status === 'DEACTIVATED_DECEASED') throw err('ALREADY_DECEASED'); closeDue(member, d.date_of_death_ms);   // settle missed months up to the date of death, never after
      run("UPDATE members SET status='DEACTIVATED_DECEASED', status_reason=?, status_ms=?, death_ms=? WHERE member=?", 'verified death #' + deathReportId, clock(), d.date_of_death_ms, member); audit(actor, 'MEMBER_DEACTIVATED_DECEASED', member, { deathReportId }); return true; });
  }

  // ---------- Edir ----------
  function edirEligibility(member, { asOfMs, subjectType, familyId } = {}) {
    const pol = policy('EDIR'), now = clock(), asOf = asOfMs || now, reasons = [], m = getMember(member);
    if (!m) return { eligible: false, reasons: ['Not a registered member'] };
    const months = pol.minMembershipMonths;
    const regOk = addMonths(m.registered_ms, months) <= asOf; if (!regOk) reasons.push(`Registered for less than ${months} months`);
    const cnt = counterAt(member, asOf); if (cnt < pol.minContinuity) reasons.push(`Contribution continuity counter is ${cnt}; ${pol.minContinuity} required`);
    const reg = get('SELECT * FROM family_registry WHERE member=?', member); const regVerified = !!(reg && reg.status === 'VERIFIED'); if (!regVerified) reasons.push('Family information required or awaiting verification');
    if (m.status === 'SUSPENDED' || m.status === 'DEACTIVATED_INACTIVE') reasons.push('Account is ' + m.status);
    if (subjectType === 'FAMILY') {
      if (m.status !== 'ACTIVE') reasons.push('Account is ' + m.status);
      const f = get('SELECT * FROM family_records WHERE id=? AND member=?', familyId, member);
      if (!f || f.status !== 'VERIFIED') reasons.push('The family member is not approved and verified');
      else if (pol.requireRegisteredBeforeDeath && f.created_ms > asOf) reasons.push('The family member was registered after the date of death');
    }
    return { eligible: reasons.length === 0, reasons, checks: { membershipMonthsOk: regOk, continuityCounter: cnt, requiredContinuity: pol.minContinuity, registryVerified: regVerified } };
  }
  const chist = (claimId, from, to, actor, note) => hist('claim_history', { claim_id: claimId, ts_ms: clock(), from_status: from, to_status: to, actor: actor ? `${actor.role}:${aid(actor)}` : null, note: note || null });
  const setStatus = (claim, to, actor, note, extra = '') => { run(`UPDATE edir_claims SET status=?${extra} WHERE id=?`, to, claim.id); chist(claim.id, claim.status, to, actor, note); };
  function submitClaim({ member, subjectType, familyId, deathReportId, idemKey }, actor) {
    // Members claim for their own family; for a MEMBER death the designated heir or an Admin/Super Admin (administrative review) submits.
    if (!(can(actor, 'claim.submit') || (subjectType === 'MEMBER' && actor && ['ADMIN', 'SUPER_ADMIN'].includes(actor.role)))) throw err('FORBIDDEN', 'not permitted');
    if (!idemKey) throw err('IDEMPOTENCY_KEY_REQUIRED');
    return tx(() => { const prior = get('SELECT id,status FROM edir_claims WHERE idem_key=?', idemKey); if (prior) return { duplicate: true, claimId: prior.id, status: prior.status };
      const m = getMember(member); if (!m) throw err('MEMBER_NOT_FOUND'); closeDue(member, clock());
      const d = get('SELECT * FROM death_reports WHERE id=? AND member=? AND subject_type=? AND COALESCE(family_id,0)=COALESCE(?,0)', deathReportId, member, subjectType, familyId || null);
      if (!d || d.status === 'REJECTED') throw err('DEATH_REPORT_REQUIRED', 'report the death first');
      if (subjectType === 'FAMILY') { if (!isSelf(actor, member)) throw err('FORBIDDEN'); }
      else { const des = get('SELECT family_id FROM beneficiary_designations WHERE member=? ORDER BY id DESC LIMIT 1', member), designated = des && get('SELECT linked_member FROM family_records WHERE id=?', des.family_id); if (!(designated && designated.linked_member === actor.id) && !isSelf(actor, member) && !['ADMIN', 'SUPER_ADMIN'].includes(actor.role)) throw err('FORBIDDEN'); }
      const el = edirEligibility(member, { asOfMs: d.date_of_death_ms, subjectType, familyId });
      if (!el.eligible) throw Object.assign(err('NOT_ELIGIBLE', el.reasons.join('; ')), { reasons: el.reasons });
      const rel = subjectType === 'MEMBER' ? 'MEMBER' : get('SELECT relationship FROM family_records WHERE id=?', familyId).relationship, key = `${member}|${subjectType}|${familyId || 0}`;
      if (get("SELECT 1 x FROM edir_claims WHERE event_key=? AND status<>'REJECTED'", key)) throw err('DUPLICATE_CLAIM', 'a claim already exists for this person and event');
      const id = Number(run("INSERT INTO edir_claims(member,subject_type,family_id,relationship,death_report_id,event_key,status,submitted_by,submitted_ms,eligibility,idem_key) VALUES (?,?,?,?,?,?, 'SUBMITTED', ?,?,?,?)", member, subjectType, familyId || null, rel, deathReportId, key, aid(actor), clock(), JSON.stringify(el.checks), idemKey).lastInsertRowid);
      chist(id, null, 'SUBMITTED', actor); audit(actor, 'EDIR_CLAIM_SUBMITTED', id, { member, subjectType }); return { claimId: id, status: 'SUBMITTED' }; });
  }
  const claimOf = id => { const c = get('SELECT * FROM edir_claims WHERE id=?', id); if (!c) throw err('NOT_FOUND'); return c; };
  function verifyClaim(id, { relationshipVerified, note }, actor) {          // Edir Officer
    need(actor, 'claim.verify');
    return tx(() => { const c = claimOf(id); if (c.status !== 'SUBMITTED') throw err('BAD_STATE'); staffNot(actor, c.member, c.submitted_by);
      const d = get('SELECT * FROM death_reports WHERE id=?', c.death_report_id); if (d.status !== 'VERIFIED') throw err('DEATH_NOT_VERIFIED', 'verify the death evidence first');
      if (c.subject_type === 'FAMILY') { const f = get('SELECT status FROM family_records WHERE id=?', c.family_id); if (!f || f.status !== 'VERIFIED') throw err('RELATIONSHIP_NOT_VERIFIED'); }
      run('UPDATE edir_claims SET officer=?, officer_ms=? WHERE id=?', aid(actor), clock(), id);
      if (!relationshipVerified) { run('UPDATE edir_claims SET decision_reason=? WHERE id=?', note || 'relationship not verified', id); setStatus(c, 'REJECTED', actor, note || 'relationship not verified'); }
      else setStatus(c, 'UNDER_REVIEW', actor, note || 'death and relationship verified');
      audit(actor, 'EDIR_CLAIM_VERIFIED', id, { ok: !!relationshipVerified }); return true; });
  }
  function setBeneficiaryException(id, { name, relationship, reason }, actor) {
    need(actor, 'claim.beneficiary_exception'); if (!name || !relationship || !reason) throw err('BAD_REQUEST');
    return tx(() => { const c = claimOf(id); if (c.subject_type !== 'MEMBER' || !['SUBMITTED', 'UNDER_REVIEW'].includes(c.status)) throw err('BAD_STATE');
      run('UPDATE edir_claims SET beneficiary_name=?, beneficiary_relationship=?, beneficiary_exception_by=?, beneficiary_exception_reason=? WHERE id=?', vault.seal(name), relationship, aid(actor), reason, id);
      audit(actor, 'EDIR_BENEFICIARY_EXCEPTION', id, { reason }); return true; });
  }
  function approveClaim(id, { reason }, actor) {                               // Admin, a different person
    need(actor, 'claim.decide'); if (!reason) throw err('REASON_REQUIRED');
    return tx(() => { const c = claimOf(id); if (c.status !== 'UNDER_REVIEW') throw err('BAD_STATE', 'the claim must be verified first'); staffNot(actor, c.member, c.submitted_by, c.officer);
      const d = get('SELECT * FROM death_reports WHERE id=?', c.death_report_id); if (d.status !== 'VERIFIED') throw err('DEATH_NOT_VERIFIED');
      const el = edirEligibility(c.member, { asOfMs: d.date_of_death_ms, subjectType: c.subject_type, familyId: c.family_id }); if (!el.eligible) throw Object.assign(err('NOT_ELIGIBLE', el.reasons.join('; ')), { reasons: el.reasons });
      let benFam = null, benName = c.beneficiary_name, benRel = c.beneficiary_relationship;
      if (c.subject_type === 'MEMBER') {
        const des = get('SELECT family_id FROM beneficiary_designations WHERE member=? ORDER BY id DESC LIMIT 1', c.member), f = des && get('SELECT * FROM family_records WHERE id=?', des.family_id);
        if (f && f.status === 'VERIFIED' && f.life_status === 'ACTIVE') { benFam = f.id; benName = f.full_name; benRel = f.relationship; }
        else if (!c.beneficiary_exception_by) throw err('BENEFICIARY_REVIEW_REQUIRED', 'no eligible designated beneficiary; a Super Admin must record a beneficiary decision');
      } else { benName = vault.seal(c.member); benRel = 'MEMBER'; }   // a family member died: the Givana member receives the support
      const pol = policyRow('EDIR'), amt = JSON.parse(pol.data).amounts[c.relationship]; if (!(Number.isInteger(amt) && amt > 0)) throw err('NO_AMOUNT_CONFIGURED', 'no support amount for ' + c.relationship);
      run('UPDATE edir_claims SET approver=?, approved_ms=?, decision_reason=?, amount_minor=?, policy_version_id=?, beneficiary_family_id=?, beneficiary_name=?, beneficiary_relationship=? WHERE id=?', aid(actor), clock(), reason, amt, pol.id, benFam, benName, benRel, id);
      setStatus(c, 'APPROVED', actor, reason); const c2 = claimOf(id); setStatus(c2, 'PAYMENT_PENDING', null, 'approved; awaiting confirmed disbursement');
      audit(actor, 'EDIR_CLAIM_APPROVED', id, { amount: amt, policyVersion: pol.id }); return { amountMinor: amt, policyVersionId: pol.id }; });
  }
  function rejectClaim(id, reason, actor) {
    need(actor, 'claim.decide'); if (!reason) throw err('REASON_REQUIRED');
    return tx(() => { const c = claimOf(id); if (!['SUBMITTED', 'UNDER_REVIEW'].includes(c.status)) throw err('BAD_STATE'); staffNot(actor, c.member, c.submitted_by); run('UPDATE edir_claims SET decision_reason=?, approver=? WHERE id=?', reason, aid(actor), id); setStatus(c, 'REJECTED', actor, reason); audit(actor, 'EDIR_CLAIM_REJECTED', id, {}); return true; });
  }
  function fundingStatus(id, actor) {                                         // Finance: check the Standard Account before preparing a disbursement
    need(actor, 'edir.pay'); const c = claimOf(id); const bal = balance('STANDARD'); return { claimId: id, status: c.status, amountMinor: c.amount_minor, standardBalanceMinor: bal, sufficient: c.amount_minor != null && bal >= c.amount_minor };
  }
  const METHODS = ['BANK', 'CASH', 'MOBILE_MONEY', 'WALLET_TRANSFER'];
  function confirmPayment(id, { method, reference, evidenceId, payee }, actor) {   // Finance: records a disbursement that has ACTUALLY been made
    need(actor, 'edir.pay');
    return tx(() => { const c = claimOf(id);
      if (c.status === 'PAID' || c.status === 'CLOSED') return { duplicate: true, claimId: id, status: c.status };
      if (c.status !== 'PAYMENT_PENDING') throw err('BAD_STATE'); staffNot(actor, c.member, c.submitted_by, c.officer, c.approver);
      if (!METHODS.includes(method)) throw err('BAD_METHOD'); if (method === 'WALLET_TRANSFER' && !policy('EDIR').walletTransferEnabled) throw err('NOT_SUPPORTED', 'wallet transfer of ETB is not enabled; record a bank, cash or mobile-money payment');
      if (!reference || !String(reference).trim()) throw err('REFERENCE_REQUIRED', 'a payment reference is required'); if (!evidenceId) throw err('EVIDENCE_REQUIRED', 'confirmation evidence is required');
      const ev = get('SELECT kind, owner_member FROM evidence WHERE id=?', evidenceId); if (!ev || ev.kind !== 'PAYMENT') throw err('BAD_EVIDENCE');
      if (balance('STANDARD') < c.amount_minor) throw err('INSUFFICIENT_FUNDS', 'the claim stays PAYMENT_PENDING until the Standard Account can cover it');
      run('INSERT INTO edir_disbursements(claim_id,amount_minor,method,reference,payee,evidence_id,confirmed_by,confirmed_ms) VALUES (?,?,?,?,?,?,?,?)', id, c.amount_minor, method, String(reference).trim().slice(0, 80), vault.seal(payee || null), evidenceId, aid(actor), clock());
      post('edir:' + id, 'EDIR_DISBURSEMENT', [{ account: 'STANDARD', amount: -c.amount_minor }, { account: 'EDIR_DISBURSED', amount: c.amount_minor }], { member: c.member, period: periodOf(clock()), actor, meta: { claim: id, method } });
      setStatus(c, 'PAID', actor, `${method} ${String(reference).trim().slice(0, 40)}`); audit(actor, 'EDIR_PAID', id, { amount: c.amount_minor, method }); return { claimId: id, status: 'PAID', amountMinor: c.amount_minor }; });
  }
  function closeClaim(id, actor) {
    need(actor, 'claim.close');
    return tx(() => { const c = claimOf(id); if (c.status !== 'PAID') throw err('BAD_STATE', 'only a paid claim can be closed'); run("UPDATE edir_claims SET mission_status='MISSION_ACCOMPLISHED', closed_ms=? WHERE id=?", clock(), id); setStatus(c, 'CLOSED', actor, 'support workflow completed'); audit(actor, 'EDIR_CLAIM_CLOSED', id, {}); return true; });
  }
  function getClaim(id, actor) {
    const c = claimOf(id), staff = actor && ['EDIR_OFFICER', 'ADMIN', 'SUPER_ADMIN', 'FINANCE'].includes(actor.role);
    if (!(staff || (actor && actor.role === 'MEMBER' && (actor.id === c.member || actor.id === c.submitted_by)))) throw err('FORBIDDEN');
    const out = { id: c.id, member: c.member, subjectType: c.subject_type, relationship: c.relationship, status: c.status, missionStatus: c.mission_status, amountMinor: c.amount_minor, policyVersionId: c.policy_version_id, submittedMs: c.submitted_ms, closedMs: c.closed_ms, history: all('SELECT ts_ms,from_status,to_status,note FROM claim_history WHERE claim_id=? ORDER BY id', id) };
    if (staff) { out.decisionReason = c.decision_reason; out.officer = c.officer; out.approver = c.approver; out.beneficiary = c.beneficiary_name ? { name: vault.open(c.beneficiary_name), relationship: c.beneficiary_relationship } : null; }
    return out;
  }
  const listClaims = (actor, status) => { if (!(actor && ['EDIR_OFFICER', 'ADMIN', 'SUPER_ADMIN', 'FINANCE'].includes(actor.role))) throw err('FORBIDDEN'); return all('SELECT id,member,subject_type,relationship,status,amount_minor,submitted_ms FROM edir_claims' + (status ? ' WHERE status=?' : '') + ' ORDER BY id', ...(status ? [status] : [])); };
  const myClaims = actor => { if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN'); return all('SELECT id,subject_type,relationship,status,mission_status,amount_minor,submitted_ms FROM edir_claims WHERE member=? OR submitted_by=? ORDER BY id', actor.id, actor.id); };

  // ---------- Honor badges ----------
  function submitAchievement({ member, type, dateMs, description, evidenceIds }, actor) {
    need(actor, 'badge.apply'); if (!isSelf(actor, member)) throw err('FORBIDDEN'); if (!ACH_TYPES.includes(type)) throw err('BAD_ACHIEVEMENT'); if (!(Number.isInteger(dateMs) && dateMs <= clock())) throw err('BAD_DATE');
    if (!evidenceIds || !evidenceIds.length) throw err('EVIDENCE_REQUIRED', 'supporting evidence is required'); evidenceOk(evidenceIds, member);
    return tx(() => { assertActive(member); const id = Number(run('INSERT INTO achievements(member,type,date_ms,description,evidence_ids,created_ms) VALUES (?,?,?,?,?,?)', member, type, dateMs, vault.seal((description || '').slice(0, 500)), JSON.stringify(evidenceIds), clock()).lastInsertRowid); audit(actor, 'ACHIEVEMENT_SUBMITTED', id, { type }); return id; });
  }
  function reviewAchievement(id, decision, reason, actor) {
    need(actor, 'honor.review'); if (!['VERIFIED', 'REJECTED'].includes(decision)) throw err('BAD_DECISION'); if (decision === 'REJECTED' && !reason) throw err('REASON_REQUIRED');
    return tx(() => { const a = get('SELECT * FROM achievements WHERE id=?', id); if (!a || a.status !== 'SUBMITTED') throw err('NOT_PENDING'); staffNot(actor, a.member);
      run('UPDATE achievements SET status=?, reviewed_by=?, reviewed_ms=?, review_reason=? WHERE id=?', decision, aid(actor), clock(), reason || null, id); audit(actor, 'ACHIEVEMENT_' + decision, id, { type: a.type }); return true; });
  }
  function badgeEligibility(member, level, asOfMs) {
    const asOf = asOfMs || clock(), pol = policyRow('BADGE', asOf), rule = JSON.parse(pol.data).levels[level]; if (!rule) throw err('BAD_LEVEL');
    if (level === 'GOLDEN' && !rule.confirmed) return { status: 'REQUIRES_POLICY_CONFIRMATION', policyVersionId: pol.id, reasons: ['The Golden Badge policy has not been formally confirmed by the organization'] };
    const counter = counterAt(member, asOf), contribOk = counter >= rule.months;
    const ach = (rule.achievements || []).map(a => { const from = a.withinMonths ? addMonths(asOf, -a.withinMonths) : 0;
      const have = get("SELECT COUNT(*) n FROM achievements WHERE member=? AND type=? AND status='VERIFIED' AND date_ms>=? AND date_ms<=?", member, a.type, from, asOf).n; return { type: a.type, have, need: a.count, withinMonths: a.withinMonths || null, ok: have >= a.count }; });
    const achOk = rule.achievementMode === 'ALL' ? (ach.length > 0 && ach.every(x => x.ok)) : ach.some(x => x.ok);
    const ok = rule.combine === 'OR' ? (contribOk || achOk) : (contribOk && achOk);
    const reasons = []; if (!ok) { if (!contribOk && rule.combine !== 'OR') reasons.push(`Contribution continuity is ${counter}; ${rule.months} months required`); if (!achOk && rule.combine !== 'OR') reasons.push('No verified achievement meets the requirement'); if (rule.combine === 'OR') reasons.push(`Needs ${rule.months} months of continuity (currently ${counter}) or the verified donations requirement`); }
    return { status: ok ? 'ELIGIBLE' : 'NOT_ELIGIBLE', policyVersionId: pol.id, contribution: { counter, required: rule.months, ok: contribOk }, achievements: ach, combine: rule.combine || 'AND', reasons };
  }
  function applyForBadge({ member, level, achievementIds, note }, actor) {
    need(actor, 'badge.apply'); if (!isSelf(actor, member)) throw err('FORBIDDEN'); if (!LEVELS.includes(level)) throw err('BAD_LEVEL');
    return tx(() => { assertActive(member); closeDue(member, clock()); if (get('SELECT 1 x FROM honor_awards WHERE member=? AND level=?', member, level)) throw err('ALREADY_AWARDED');
      if (get("SELECT 1 x FROM honor_applications WHERE member=? AND level=? AND status IN ('SUBMITTED','REQUIRES_POLICY_CONFIRMATION')", member, level)) throw err('APPLICATION_OPEN');
      const el = badgeEligibility(member, level); const ids = achievementIds || [];
      for (const id of ids) { const a = get('SELECT member FROM achievements WHERE id=?', id); if (!a || a.member !== member) throw err('BAD_ACHIEVEMENT'); }
      if (el.status === 'NOT_ELIGIBLE') throw Object.assign(err('NOT_ELIGIBLE', el.reasons.join('; ')), { reasons: el.reasons });
      const id = Number(run('INSERT INTO honor_applications(member,level,achievement_ids,note,status,snapshot,policy_version_id,submitted_ms) VALUES (?,?,?,?,?,?,?,?)', member, level, JSON.stringify(ids), (note || '').slice(0, 500), el.status === 'REQUIRES_POLICY_CONFIRMATION' ? 'REQUIRES_POLICY_CONFIRMATION' : 'SUBMITTED', JSON.stringify(el), el.policyVersionId, clock()).lastInsertRowid);
      audit(actor, 'BADGE_APPLICATION_SUBMITTED', id, { level }); return { applicationId: id, status: el.status === 'REQUIRES_POLICY_CONFIRMATION' ? 'REQUIRES_POLICY_CONFIRMATION' : 'SUBMITTED' }; });
  }
  function decideBadge(id, approve, reason, actor) {                          // never automatic; reviewer is never the applicant
    need(actor, 'honor.review'); if (!reason) throw err('REASON_REQUIRED');
    return tx(() => { const a = get('SELECT * FROM honor_applications WHERE id=?', id); if (!a || !['SUBMITTED', 'REQUIRES_POLICY_CONFIRMATION'].includes(a.status)) throw err('NOT_PENDING'); staffNot(actor, a.member);
      closeDue(a.member, clock());
      if (!approve) { run("UPDATE honor_applications SET status='REJECTED', reviewer=?, decided_ms=?, decision_reason=? WHERE id=?", aid(actor), clock(), reason, id); audit(actor, 'BADGE_REJECTED', id, {}); return { status: 'REJECTED' }; }
      const el = badgeEligibility(a.member, a.level);
      if (el.status === 'REQUIRES_POLICY_CONFIRMATION') throw err('POLICY_NOT_CONFIRMED', 'the Golden Badge policy has not been confirmed');
      if (el.status !== 'ELIGIBLE') throw Object.assign(err('NOT_ELIGIBLE', el.reasons.join('; ')), { reasons: el.reasons });
      run("UPDATE honor_applications SET status='APPROVED', reviewer=?, decided_ms=?, decision_reason=? WHERE id=?", aid(actor), clock(), reason, id);
      run('INSERT INTO honor_awards(member,level,application_id,policy_version_id,awarded_ms,awarded_by) VALUES (?,?,?,?,?,?)', a.member, a.level, id, el.policyVersionId, clock(), aid(actor));   // recognition only: no points, wallet credit or cash
      audit(actor, 'BADGE_AWARDED', id, { level: a.level, policyVersion: el.policyVersionId }); return { status: 'APPROVED' }; });
  }
  const myBadges = actor => { if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN'); return { awards: all('SELECT level, awarded_ms, policy_version_id FROM honor_awards WHERE member=? ORDER BY awarded_ms', actor.id), applications: all('SELECT id, level, status, submitted_ms, decision_reason FROM honor_applications WHERE member=? ORDER BY id', actor.id) }; };
  const listBadgeApplications = (actor, status) => { need(actor, 'honor.review'); return all('SELECT id, member, level, status, submitted_ms FROM honor_applications' + (status ? ' WHERE status=?' : '') + ' ORDER BY id', ...(status ? [status] : [])); };

  // ---------- member-facing overview (server-computed; the browser only displays it) ----------
  function overview(member, actor) {
    if (!isSelf(actor, member)) throw err('FORBIDDEN');
    const s = continuitySummary(member, actor), el = edirEligibility(member), fam = get('SELECT status FROM family_registry WHERE member=?', member);
    return { member, accountStatus: s.accountStatus, counter: s.counter, membershipStart: s.membershipStart,
      edir: { status: el.eligible ? 'ELIGIBLE_TO_APPLY' : (!fam ? 'FAMILY_INFORMATION_REQUIRED' : fam.status === 'SUBMITTED' ? 'AWAITING_VERIFICATION' : 'NOT_ELIGIBLE_YET'), reasons: el.reasons, checks: el.checks },
      badges: Object.fromEntries(LEVELS.map(l => { const e = badgeEligibility(member, l); return [l, { status: e.status, reasons: e.reasons }]; })) };
  }

  // ---------- queues for staff screens (decrypted only for roles that need them; reads are audited) ----------
  function listEdirQueues(actor) {
    if (!(actor && ['EDIR_OFFICER', 'ADMIN', 'SUPER_ADMIN'].includes(actor.role))) throw err('FORBIDDEN');
    audit(actor, 'EDIR_QUEUE_VIEWED', null);
    return {
      familyRecords: all("SELECT * FROM family_records WHERE status='PENDING' ORDER BY id").map(r => ({ id: r.id, member: r.member, ...viewRecord(r) })),
      additions: all("SELECT id, member, relationship, reason, created_ms FROM family_additions WHERE status='PENDING' ORDER BY id"),
      deaths: all("SELECT id, subject_type, member, family_id, date_of_death_ms, reported_by, reported_ms, evidence_ids FROM death_reports WHERE status='REPORTED' ORDER BY id").map(d => ({ ...d, evidence_ids: JSON.parse(d.evidence_ids || '[]') })),
      claims: all("SELECT id, member, subject_type, relationship, status, amount_minor, submitted_ms FROM edir_claims WHERE status NOT IN ('REJECTED','CLOSED') ORDER BY id")
    };
  }
  function listHonorQueues(actor) {
    need(actor, 'honor.review'); audit(actor, 'HONOR_QUEUE_VIEWED', null);
    return {
      achievements: all("SELECT id, member, type, date_ms, description, evidence_ids, created_ms FROM achievements WHERE status='SUBMITTED' ORDER BY id").map(a => ({ ...a, description: vault.open(a.description), evidence_ids: JSON.parse(a.evidence_ids || '[]') })),
      applications: all("SELECT id, member, level, status, submitted_ms FROM honor_applications WHERE status IN ('SUBMITTED','REQUIRES_POLICY_CONFIRMATION') ORDER BY id")
    };
  }
  const myAchievements = actor => { if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN'); return all('SELECT id, type, date_ms, status, review_reason FROM achievements WHERE member=? ORDER BY id', actor.id); };
  const publicPolicy = () => { const e = policy('EDIR'), f = policy('FAMILY'), bd = policy('BADGE'), c = policy('CONTRIBUTION');
    return { edir: { amounts: e.amounts, minMembershipMonths: e.minMembershipMonths, minContinuity: e.minContinuity }, family: { max: f.max, relationships: [...FAMILY_REL, ...(f.extraRelationships || [])] },
      contribution: { graceDays: c.graceDays }, badges: Object.fromEntries(LEVELS.map(l => [l, { months: bd.levels[l].months, combine: bd.levels[l].combine || 'AND', confirmed: l === 'GOLDEN' ? !!bd.levels[l].confirmed : true }])) }; };

  return { listEdirQueues, listHonorQueues, myAchievements, publicPolicy, PERMS, can, setPolicy, getPolicies, confirmGoldenPolicy, policy, registerMember, getMember, closeDue, closeAllDue, counterAt, continuitySummary, proposeContinuityCorrection, approveContinuityCorrection,
    inactivityCandidates, deactivateInactive, reactivateMember, uploadEvidence, readEvidence, submitFamilyRegistry, verifyFamilyRecord, updateFamilyRecord, requestFamilyAddition, decideFamilyAddition,
    grantFamilyException, getFamily, designateBeneficiary, reportDeath, verifyDeath, deactivateDeceasedMember, edirEligibility, submitClaim, verifyClaim, setBeneficiaryException, approveClaim, rejectClaim,
    fundingStatus, confirmPayment, closeClaim, getClaim, listClaims, myClaims, submitAchievement, reviewAchievement, badgeEligibility, applyForBadge, decideBadge, myBadges, listBadgeApplications, overview,
    periodOf, deadlineMs, vault, ACH_TYPES, LEVELS };
}
module.exports = { attachBenefits, DEFAULT_POLICIES, PERMS };
