'use strict';
// Real accounts: email + password, email verification, sessions, password reset, lockout, and the unique 8-digit Member ID.
// Passwords are hashed with scrypt (random salt, parameters stored with the hash); verification and reset tokens and session
// tokens are random, stored only as SHA-256 hashes, expiring and single-use where relevant. The Member ID is an IDENTIFIER, never a credential.
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);
const MFA = require('./mfa');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  member TEXT UNIQUE REFERENCES members(member),
  role TEXT NOT NULL DEFAULT 'MEMBER',
  pw_hash TEXT NOT NULL,
  email_verified_ms INTEGER,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until_ms INTEGER,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS member_numbers (
  member TEXT PRIMARY KEY REFERENCES members(member),
  member_no TEXT NOT NULL UNIQUE CHECK (length(member_no) = 8),
  assigned_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS email_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('VERIFY','RESET')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_ms INTEGER NOT NULL, used_ms INTEGER, created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, revoked_ms INTEGER
);
CREATE TABLE IF NOT EXISTS user_mfa (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  secret_enc TEXT NOT NULL,
  enabled_ms INTEGER,
  last_step INTEGER NOT NULL DEFAULT 0,
  recovery_json TEXT NOT NULL DEFAULT '[]',
  created_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_tokens_user ON email_tokens(user_id, kind);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TRIGGER IF NOT EXISTS mn_no_update BEFORE UPDATE ON member_numbers BEGIN SELECT RAISE(ABORT,'member numbers never change'); END;
CREATE TRIGGER IF NOT EXISTS mn_no_delete BEFORE DELETE ON member_numbers BEGIN SELECT RAISE(ABORT,'member numbers are never deleted'); END;
`;

const STAFF_ROLES = new Set(['ADMIN', 'FINANCE', 'EDIR_OFFICER', 'HONOR_REVIEWER', 'SPONSOR', 'CHARITY_PARTNER', 'MEDIA_MANAGER']);   // SUPER_ADMIN is created only by the bootstrap tool
const LIMITS = { maxFailed: 5, lockMs: 15 * 60e3, verifyTtlMs: 24 * 3600e3, resetTtlMs: 3600e3, sessionTtlMs: 12 * 3600e3, mfaChallengeMs: 5 * 60e3 };
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');
const isUnique = e => e && (e.code === '23505' || /unique/i.test(String(e.message)));

function attachAccounts(engine, benefits, opts = {}) {
  const { db, get, all, run, tx, err, clock, audit } = engine;
  const { mailer = null, pepper = process.env.GIVANA_PW_PEPPER || '', randomInt = n => crypto.randomInt(0, n), exposeTokens = false, scryptN = 32768,
    mfaKey = null, mfaEnforce = false, mfaRoles = ['ADMIN', 'SUPER_ADMIN'], mfaIssuer = 'Givana' } = opts;
  if (engine.env === 'production' && !mailer) throw err('MAILER_REQUIRED', 'a mailer is required in production (verification and reset emails)');
  if (engine.env === 'production' && !mfaKey) throw err('MFA_KEY_REQUIRED', 'a key for the two-step sign-in secrets is required in production (GIVANA_MFA_KEY, or GIVANA_DATA_KEY)');
  if (mfaEnforce && !mfaKey) throw err('MFA_KEY_REQUIRED', 'two-step sign-in cannot be enforced without a key');
  const MFA_ROLES = new Set(mfaRoles), ENFORCE = !!mfaEnforce || engine.env === 'production';   // production always enforces; it cannot be switched off
  db.exec(SCHEMA);
  const SYS = { role: 'SYSTEM', id: 'auth' };

  // ---------- passwords ----------
  const prep = pw => pepper ? crypto.createHmac('sha256', pepper).update(pw).digest('base64') : pw;
  async function hashPassword(pw) {
    const salt = crypto.randomBytes(16), N = scryptN, r = 8, p = 1;
    const h = await scrypt(prep(pw), salt, 32, { N, r, p, maxmem: 256 * N * r });
    return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${h.toString('base64')}`;
  }
  async function checkPassword(pw, stored) {
    const [alg, N, r, p, salt, hash] = String(stored).split('$'); if (alg !== 'scrypt') return false;
    const want = Buffer.from(hash, 'base64');
    const got = await scrypt(prep(pw), Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p, maxmem: 256 * +N * +r });
    return crypto.timingSafeEqual(got, want);
  }
  let dummy = null;   // verified against when the email is unknown, so timing does not reveal which emails exist
  const dummyHash = async () => (dummy ||= await hashPassword('not-a-real-password'));
  function checkPolicy(pw) {
    if (typeof pw !== 'string' || pw.length < 10) throw err('WEAK_PASSWORD', 'password must be at least 10 characters');
    if (pw.length > 128) throw err('WEAK_PASSWORD', 'password is too long');
    if (/^\d+$/.test(pw) || new Set(pw).size < 4) throw err('WEAK_PASSWORD', 'password is too simple');
  }
  function cleanEmail(e) {
    const v = String(e || '').trim().toLowerCase();
    if (v.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw err('BAD_EMAIL', 'a valid email address is required');
    return v;
  }

  // ---------- Member ID (8 digits, leading zeros kept, unique by DB constraint, never a credential) ----------
  const fmt = n => String(n).padStart(8, '0');
  async function memberNoOf(member) { const r = await get('SELECT member_no FROM member_numbers WHERE member=?', member); return r ? r.member_no : null; }
  async function assignMemberNo(member) {
    const have = await memberNoOf(member); if (have) return have;
    for (let i = 0; i < 40; i++) {
      const no = fmt(randomInt(100000000));
      if (await get('SELECT 1 x FROM member_numbers WHERE member_no=?', no)) continue;
      // INSERT OR IGNORE instead of catching a unique-violation error: on PostgreSQL a failed statement aborts the whole transaction (registration runs this inside it), on SQLite it does not.
      const r = await run('INSERT OR IGNORE INTO member_numbers(member,member_no,assigned_ms) VALUES (?,?,?)', member, no, clock());
      if (r.changes === 1) return no;
      const again = await memberNoOf(member); if (again) return again;   // lost a race for this member, or this number was just taken: try another number
    }
    throw err('MEMBER_NO_EXHAUSTED', 'could not allocate a Member ID');
  }
  engine.memberHooks.push(async member => { await assignMemberNo(member); });   // every newly created member gets an ID in the same transaction
  async function backfillMemberNos(actor) {
    engine.authorize(actor, 'SUPER_ADMIN');
    return await tx(async () => {
      const rows = await all('SELECT m.member FROM members m LEFT JOIN member_numbers n ON n.member=m.member WHERE n.member IS NULL ORDER BY m.member');
      for (const r of rows) await assignMemberNo(r.member);
      await audit(actor, 'MEMBER_NOS_BACKFILLED', null, { assigned: rows.length });
      return { assigned: rows.length };
    });
  }
  const maskEmail = e => { const [l, d] = e.split('@'); const dom = d.split('.'); return `${l[0]}***@${dom[0][0]}***.${dom.slice(1).join('.')}`; };
  async function myMemberNo(actor) {
    if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN');
    const no = await memberNoOf(actor.id); if (!no) throw err('NOT_FOUND', 'no Member ID'); return { memberNo: no };
  }
  // Recipient lookup for transfers: a signed-in MEMBER only; returns the minimum needed to recognise the account.
  async function lookupMemberNo(actor, memberNo) {
    if (!actor || actor.role !== 'MEMBER') throw err('FORBIDDEN');
    if (!/^\d{8}$/.test(String(memberNo))) throw err('BAD_MEMBER_NO', 'Member ID must be exactly 8 digits');
    const r = await get('SELECT n.member, u.email, m.status FROM member_numbers n JOIN members m ON m.member=n.member LEFT JOIN users u ON u.member=n.member WHERE n.member_no=?', String(memberNo));
    if (!r || r.status !== 'ACTIVE') throw err('NOT_FOUND', 'no active member has that ID');
    if (r.member === actor.id) throw err('SELF_LOOKUP', 'that is your own Member ID');
    return { memberNo: String(memberNo), identity: r.email ? maskEmail(r.email) : null, status: 'ACTIVE' };
  }

  // ---------- registration, verification ----------
  async function sendMail(to, kind, token) {
    if (mailer) await mailer({ to, kind, token });
    return exposeTokens ? { devToken: token } : {};
  }
  async function issueToken(userId, kind, ttl) {
    await run('UPDATE email_tokens SET used_ms=? WHERE user_id=? AND kind=? AND used_ms IS NULL', clock(), userId, kind);   // older links stop working
    const t = newToken();
    await run('INSERT INTO email_tokens(user_id,kind,token_hash,expires_ms,created_ms) VALUES (?,?,?,?,?)', userId, kind, sha(t), clock() + ttl, clock());
    return t;
  }
  async function register({ email, password, referralCode, country, accountType, orgName, birthYear, region }) {
    const e = cleanEmail(email); checkPolicy(password);
    const pw = await hashPassword(password);
    const out = await tx(async () => {
      if (await get('SELECT id FROM users WHERE email=?', e)) return null;                 // same answer as success: no account enumeration
      const member = 'mbr_' + crypto.randomBytes(9).toString('hex');
      await benefits.registerMember({ member }, SYS);                                         // creates the member (and its Member ID through the hook)
      const id = Number((await run("INSERT INTO users(email,member,role,pw_hash,created_ms) VALUES (?,?, 'MEMBER', ?, ?)", e, member, pw, clock())).lastInsertRowid);
      for (const h of engine.registrationHooks) await h({ member, referralCode, country, accountType, orgName, birthYear, region });   // e.g. referral attribution, in the same transaction
      const token = await issueToken(id, 'VERIFY', LIMITS.verifyTtlMs);
      await audit(SYS, 'ACCOUNT_REGISTERED', String(id), { member });
      return { token };
    });
    const extra = out ? await sendMail(e, 'VERIFY', out.token) : {};
    return { status: 'VERIFICATION_SENT', ...extra };
  }
  async function useToken(token, kind) {
    const t = await get('SELECT * FROM email_tokens WHERE token_hash=? AND kind=?', sha(token || ''), kind);
    if (!t || t.used_ms || t.expires_ms <= clock()) throw err('INVALID_TOKEN', 'this link is invalid or has expired');
    return t;
  }
  async function verifyEmail(token) {
    return await tx(async () => {
      const t = await useToken(token, 'VERIFY');
      await run('UPDATE email_tokens SET used_ms=? WHERE id=?', clock(), t.id);
      await run('UPDATE users SET email_verified_ms=COALESCE(email_verified_ms,?) WHERE id=?', clock(), t.user_id);
      await audit(SYS, 'EMAIL_VERIFIED', String(t.user_id));
      const um = await get('SELECT member FROM users WHERE id=?', t.user_id);
      if (um && um.member) for (const h of engine.verifiedHooks) await h({ member: um.member });
      return { status: 'VERIFIED' };
    });
  }

  // ---------- login, sessions, lockout ----------
  async function failedAttempt(u) {
    const n = u.failed_logins + 1, lock = n >= LIMITS.maxFailed ? clock() + LIMITS.lockMs : null;
    await run('UPDATE users SET failed_logins=?, locked_until_ms=COALESCE(?,locked_until_ms) WHERE id=?', lock ? 0 : n, lock, u.id);
    await audit(SYS, lock ? 'ACCOUNT_LOCKED' : 'LOGIN_FAILED', String(u.id));
  }
  const isLocked = u => u.locked_until_ms && u.locked_until_ms > clock();
  const actorOf = u => ({ role: u.role, id: u.member || 'u' + u.id });
  async function login({ email, password }) {
    const e = String(email || '').trim().toLowerCase(), pw = typeof password === 'string' ? password : '';
    const u = await get('SELECT * FROM users WHERE email=?', e);
    if (!u) { await checkPassword(pw, await dummyHash()); throw err('INVALID_CREDENTIALS', 'email or password is wrong'); }
    if (isLocked(u)) throw err('TOO_MANY_ATTEMPTS', 'account temporarily locked; try again later or reset the password');
    if (!(await checkPassword(pw, u.pw_hash))) { await failedAttempt(u); throw err('INVALID_CREDENTIALS', 'email or password is wrong'); }
    if (u.status !== 'ACTIVE') throw err('ACCOUNT_DISABLED', 'account is disabled');
    if (!u.email_verified_ms) throw err('EMAIL_NOT_VERIFIED', 'verify your email address first');
    if (mfaKey && MFA_ROLES.has(u.role) && await get('SELECT 1 x FROM user_mfa WHERE user_id=? AND enabled_ms IS NOT NULL', u.id)) {
      const exp = clock() + LIMITS.mfaChallengeMs;   // the password was right: no session yet, only a short-lived proof to use on the second step
      return { mfaRequired: true, mfaToken: MFA.signChallenge(u.id, exp, mfaKey), expiresMs: exp };
    }
    return await startSession(u);
  }
  async function startSession(u) {
    const token = newToken(), exp = clock() + LIMITS.sessionTtlMs;
    await tx(async () => {
      await run('UPDATE users SET failed_logins=0, locked_until_ms=NULL WHERE id=?', u.id);
      await run('INSERT INTO sessions(user_id,token_hash,created_ms,expires_ms) VALUES (?,?,?,?)', u.id, sha(token), clock(), exp);
      await audit(SYS, 'LOGIN', String(u.id));
    });
    return { token, expiresMs: exp, role: u.role, member: u.member };
  }
  async function sessionActor(token) {
    if (!token) return null;
    const s = await get('SELECT s.expires_ms, s.revoked_ms, u.*, m.enabled_ms AS mfa_enabled_ms FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN user_mfa m ON m.user_id=u.id WHERE s.token_hash=?', sha(token));
    if (!s || s.revoked_ms || s.expires_ms <= clock() || s.status !== 'ACTIVE') return null;
    const a = actorOf(s);
    if (ENFORCE && MFA_ROLES.has(s.role) && !s.mfa_enabled_ms) a.needsMfa = true;   // signed in with a password only: the server lets this session do nothing but set up two-step sign-in
    return a;
  }
  async function logout(token) { await run('UPDATE sessions SET revoked_ms=? WHERE token_hash=? AND revoked_ms IS NULL', clock(), sha(token || '')); return { status: 'LOGGED_OUT' }; }

  // ---------- password reset, re-confirmation ----------
  async function forgotPassword({ email }) {
    const e = String(email || '').trim().toLowerCase();
    const u = await get('SELECT * FROM users WHERE email=?', e); let extra = {};
    if (u && u.email_verified_ms && u.status === 'ACTIVE') { const t = await tx(() => issueToken(u.id, 'RESET', LIMITS.resetTtlMs)); extra = await sendMail(e, 'RESET', t); }
    return { status: 'RESET_SENT_IF_ACCOUNT_EXISTS', ...extra };       // identical answer either way
  }
  async function resetPassword({ token, newPassword }) {
    checkPolicy(newPassword); const pw = await hashPassword(newPassword);
    return await tx(async () => {
      const t = await useToken(token, 'RESET');
      await run('UPDATE email_tokens SET used_ms=? WHERE id=?', clock(), t.id);
      await run('UPDATE users SET pw_hash=?, failed_logins=0, locked_until_ms=NULL WHERE id=?', pw, t.user_id);
      await run('UPDATE sessions SET revoked_ms=? WHERE user_id=? AND revoked_ms IS NULL', clock(), t.user_id);   // every signed-in device is signed out
      await audit(SYS, 'PASSWORD_RESET', String(t.user_id)); return { status: 'PASSWORD_CHANGED' };
    });
  }
  // Used before sensitive actions (point transfers): the signed-in member must type their password again. Counts toward lockout.
  async function confirmPassword(actor, password) {
    if (!actor) throw err('UNAUTHENTICATED');
    const u = actor.role === 'MEMBER' ? await get('SELECT * FROM users WHERE member=?', actor.id) : await get('SELECT * FROM users WHERE id=?', Number(String(actor.id).replace(/^u/, '')));
    if (!u) throw err('PASSWORD_INVALID', 'password is wrong');
    if (isLocked(u)) throw err('TOO_MANY_ATTEMPTS', 'account temporarily locked');
    if (!(typeof password === 'string' && await checkPassword(password, u.pw_hash))) { await failedAttempt(u); throw err('PASSWORD_INVALID', 'password is wrong'); }
    if (u.failed_logins) await run('UPDATE users SET failed_logins=0 WHERE id=?', u.id);
    return true;
  }

  // ---------- two-step sign-in (authenticator app + one-time recovery codes) ----------
  const userIdOf = actor => { if (!actor) throw err('UNAUTHENTICATED'); const n = Number(String(actor.id).replace(/^u/, '')); if (!Number.isInteger(n) || actor.id === undefined) throw err('FORBIDDEN'); return n; };
  function mfaAvailable(actor) {
    if (!mfaKey) throw err('MFA_NOT_CONFIGURED', 'two-step sign-in is not configured on this server');
    if (!actor || !MFA_ROLES.has(actor.role)) throw err('FORBIDDEN', 'two-step sign-in is for staff accounts');
  }
  const mfaRow = id => get('SELECT * FROM user_mfa WHERE user_id=?', id);
  async function mfaStatus(actor) {
    if (!actor) throw err('UNAUTHENTICATED');
    const eligible = MFA_ROLES.has(actor.role), row = eligible && mfaKey ? await mfaRow(userIdOf(actor)) : null, on = !!(row && row.enabled_ms);
    return { eligible, required: eligible && ENFORCE, enabled: on, pendingSetup: !!(row && !row.enabled_ms), recoveryCodesLeft: on ? JSON.parse(row.recovery_json).length : 0 };
  }
  async function mfaSetup(actor, { password } = {}) {
    mfaAvailable(actor); const id = userIdOf(actor); await confirmPassword(actor, password);
    const u = await get('SELECT email FROM users WHERE id=?', id);
    return await tx(async () => {
      const row = await mfaRow(id); if (row && row.enabled_ms) throw err('MFA_ALREADY_ENABLED', 'two-step sign-in is already on; a Super Admin must reset it first');
      const secret = MFA.newSecret();
      await run('DELETE FROM user_mfa WHERE user_id=? AND enabled_ms IS NULL', id);
      await run('INSERT INTO user_mfa(user_id,secret_enc,created_ms) VALUES (?,?,?)', id, MFA.encrypt(secret, mfaKey, 'mfa:' + id), clock());
      await audit(actor, 'MFA_SETUP_STARTED', String(id));
      return { secret, otpauthUri: MFA.otpauthUri(mfaIssuer, u.email, secret), issuer: mfaIssuer, account: u.email };
    });
  }
  async function makeRecoveryCodes(id) {
    const codes = MFA.newRecoveryCodes(8, randomInt);
    await run('UPDATE user_mfa SET recovery_json=? WHERE user_id=?', JSON.stringify(codes.map(MFA.hashRecovery)), id);
    return codes;
  }
  async function mfaEnable(actor, { code } = {}) {
    mfaAvailable(actor); const id = userIdOf(actor);
    return await tx(async () => {
      const row = await mfaRow(id);
      if (!row) throw err('MFA_NOT_STARTED', 'start the setup first');
      if (row.enabled_ms) throw err('MFA_ALREADY_ENABLED', 'two-step sign-in is already on');
      const step = MFA.verifyTotp(Buffer.from(MFA.base32Decode(MFA.decrypt(row.secret_enc, mfaKey, 'mfa:' + id))), code, clock());
      if (step === null) throw err('MFA_INVALID', 'the code is wrong or expired; check the time on your phone');
      await run('UPDATE user_mfa SET enabled_ms=?, last_step=? WHERE user_id=?', clock(), step, id);
      const recoveryCodes = await makeRecoveryCodes(id);
      await audit(actor, 'MFA_ENABLED', String(id));
      return { enabled: true, recoveryCodes };   // shown this once; only their hashes are kept
    });
  }
  // Accepts an authenticator code or a recovery code. Each is single-use. Returns null when neither matches.
  async function checkSecondFactor(u, row, code) {
    const key = Buffer.from(MFA.base32Decode(MFA.decrypt(row.secret_enc, mfaKey, 'mfa:' + u.id)));
    const step = MFA.verifyTotp(key, code, clock(), { minStep: row.last_step });
    if (step !== null) {
      const r = await run('UPDATE user_mfa SET last_step=? WHERE user_id=? AND last_step<?', step, u.id, step);   // a code works once, even if two requests race
      return r.changes === 1 ? { kind: 'totp' } : null;
    }
    const norm = MFA.normalizeRecovery(code);
    if (norm.length === 10) {
      const h = MFA.hashRecovery(norm), list = JSON.parse(row.recovery_json), i = list.indexOf(h);
      if (i >= 0) {
        const left = list.filter((_, k) => k !== i);
        const r = await run('UPDATE user_mfa SET recovery_json=? WHERE user_id=? AND recovery_json=?', JSON.stringify(left), u.id, row.recovery_json);
        return r.changes === 1 ? { kind: 'recovery', recoveryCodesLeft: left.length } : null;
      }
    }
    return null;
  }
  async function loginMfa({ mfaToken, code } = {}) {
    if (!mfaKey) throw err('MFA_NOT_CONFIGURED', 'two-step sign-in is not configured on this server');
    const c = MFA.verifyChallenge(mfaToken, clock(), mfaKey); if (!c) throw err('MFA_CHALLENGE_INVALID', 'sign in with your password again');
    const u = await get('SELECT * FROM users WHERE id=?', c.userId);
    const row = u && await get('SELECT * FROM user_mfa WHERE user_id=? AND enabled_ms IS NOT NULL', u.id);
    if (!u || !row || u.status !== 'ACTIVE' || !u.email_verified_ms) throw err('MFA_CHALLENGE_INVALID', 'sign in with your password again');
    if (isLocked(u)) throw err('TOO_MANY_ATTEMPTS', 'account temporarily locked; try again later');
    const ok = await checkSecondFactor(u, row, code);
    if (!ok) { await failedAttempt(u); throw err('MFA_INVALID', 'the code is wrong or has already been used'); }   // shares the 5-attempt lockout with passwords
    if (ok.kind === 'recovery') await audit(SYS, 'MFA_RECOVERY_CODE_USED', String(u.id), { left: ok.recoveryCodesLeft });
    const s = await startSession(u);
    return ok.kind === 'recovery' ? { ...s, usedRecoveryCode: true, recoveryCodesLeft: ok.recoveryCodesLeft } : s;
  }
  async function mfaNewRecoveryCodes(actor, { password, code } = {}) {
    mfaAvailable(actor); const id = userIdOf(actor); await confirmPassword(actor, password);
    return await tx(async () => {
      const row = await mfaRow(id); if (!row || !row.enabled_ms) throw err('MFA_NOT_STARTED', 'two-step sign-in is not on');
      const step = MFA.verifyTotp(Buffer.from(MFA.base32Decode(MFA.decrypt(row.secret_enc, mfaKey, 'mfa:' + id))), code, clock(), { minStep: row.last_step });
      if (step === null) throw err('MFA_INVALID', 'enter a current code from your authenticator app');
      await run('UPDATE user_mfa SET last_step=? WHERE user_id=?', step, id);
      const recoveryCodes = await makeRecoveryCodes(id); await audit(actor, 'MFA_RECOVERY_CODES_RENEWED', String(id));
      return { recoveryCodes };
    });
  }
  // A Super Admin clears another staff member's two-step sign-in (lost phone and no recovery codes). That person signs in with the password only and must set it up again.
  async function resetMfa({ email } = {}, actor) {
    engine.authorize(actor, 'SUPER_ADMIN');
    const e = String(email || '').trim().toLowerCase(), u = await get('SELECT * FROM users WHERE email=?', e); if (!u) throw err('NOT_FOUND', 'no such account');
    if (actor && String(actor.id) === 'u' + u.id) throw err('SELF_RESET', 'ask another Super Admin, or use the server tool');
    return await tx(async () => { const r = await run('DELETE FROM user_mfa WHERE user_id=?', u.id); await run('UPDATE sessions SET revoked_ms=? WHERE user_id=? AND revoked_ms IS NULL', clock(), u.id); await audit(actor, 'MFA_RESET', String(u.id)); return { status: 'MFA_RESET', hadMfa: r.changes > 0 }; });
  }
  // For the person who runs the server (tools/reset-mfa.js), like bootstrapSuperAdmin: no API route calls this.
  async function operatorResetMfa(email) {
    const u = await get('SELECT * FROM users WHERE email=?', String(email || '').trim().toLowerCase()); if (!u) throw err('NOT_FOUND', 'no such account');
    return await tx(async () => { const r = await run('DELETE FROM user_mfa WHERE user_id=?', u.id); await run('UPDATE sessions SET revoked_ms=? WHERE user_id=? AND revoked_ms IS NULL', clock(), u.id); await audit(SYS, 'MFA_RESET_BY_OPERATOR', String(u.id)); return { hadMfa: r.changes > 0 }; });
  }

  // ---------- staff accounts (Super Admin only; Super Admin itself comes from the bootstrap tool) ----------
  async function createStaff({ email, password, role }, actor) {
    engine.authorize(actor, 'SUPER_ADMIN');
    if (!STAFF_ROLES.has(role)) throw err('BAD_ROLE', 'role not allowed');
    const e = cleanEmail(email); checkPolicy(password); const pw = await hashPassword(password);
    return await tx(async () => {
      if (await get('SELECT id FROM users WHERE email=?', e)) throw err('EMAIL_TAKEN', 'email already registered');
      const id = Number((await run('INSERT INTO users(email,member,role,pw_hash,email_verified_ms,created_ms) VALUES (?,NULL,?,?,?,?)', e, role, pw, clock(), clock())).lastInsertRowid);
      await audit(actor, 'STAFF_CREATED', String(id), { role }); return { userId: id, role };
    });
  }
  async function listStaff(actor) {
    engine.authorize(actor, 'SUPER_ADMIN');
    return { items: await all("SELECT email, role FROM users WHERE member IS NULL AND role<>'SUPER_ADMIN' ORDER BY email"), roles: [...STAFF_ROLES] };
  }
  // Staff accounts only: a member account and the Super Admin can never be changed here. The person is signed out so the new role applies at once.
  async function setStaffRole({ email, role }, actor) {
    engine.authorize(actor, 'SUPER_ADMIN');
    if (!STAFF_ROLES.has(role)) throw err('BAD_ROLE', 'role not allowed');
    return await tx(async () => {
      const u = await get("SELECT id, role FROM users WHERE email=? AND member IS NULL AND role<>'SUPER_ADMIN'", String(email || '').trim().toLowerCase());
      if (!u) throw err('NOT_FOUND', 'no such staff account');
      await run('UPDATE users SET role=? WHERE id=?', role, u.id); await run('UPDATE sessions SET revoked_ms=? WHERE user_id=? AND revoked_ms IS NULL', clock(), u.id);
      await audit(actor, 'STAFF_ROLE_CHANGED', String(u.id), { from: u.role, to: role }); return { email, role };
    });
  }
  async function bootstrapSuperAdmin({ email, password }) {
    const e = cleanEmail(email); checkPolicy(password); const pw = await hashPassword(password);
    return await tx(async () => {
      if (await get("SELECT id FROM users WHERE role='SUPER_ADMIN'")) throw err('ALREADY_EXISTS', 'a Super Admin already exists');
      const id = Number((await run("INSERT INTO users(email,member,role,pw_hash,email_verified_ms,created_ms) VALUES (?,NULL,'SUPER_ADMIN',?,?,?)", e, pw, clock(), clock())).lastInsertRowid);
      await audit(SYS, 'SUPER_ADMIN_BOOTSTRAPPED', String(id)); return { userId: id };
    });
  }
  return { register, verifyEmail, login, loginMfa, logout, sessionActor, forgotPassword, resetPassword, confirmPassword, createStaff, listStaff, setStaffRole, bootstrapSuperAdmin,
    mfaStatus, mfaSetup, mfaEnable, mfaNewRecoveryCodes, resetMfa, operatorResetMfa,
    assignMemberNo, memberNoOf, myMemberNo, lookupMemberNo, backfillMemberNos, LIMITS };
}
module.exports = { attachAccounts, SCHEMA };
