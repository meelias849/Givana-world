'use strict';
// Two-step sign-in for Admin and Super Admin: the codes, the stored secret, the sign-in flow, lockout, recovery codes, resets, and what a password-only staff session may do.
const test = require('node:test'), assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { buildServer } = require('../src/app');
const MFA = require('../src/mfa');
const SUPER = { role: 'SUPER_ADMIN', id: 'root' };
const PW = 'correct horse 7', KEY = 'test-mfa-key-material';
const code = c => e => e.code === c;

test('MF1. the codes are standard TOTP: the RFC 6238 test vectors (SHA-1, 6 digits) all match', () => {
  const key = Buffer.from('12345678901234567890');
  for (const [t, want] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']])
    assert.equal(MFA.hotp(key, Math.floor(t / 30)), want, 'time ' + t);
  assert.equal(MFA.base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI');           // RFC 4648 vector
  assert.equal(MFA.base32Decode('mzxw 6ytb-oi').toString(), 'foobar');
  for (let i = 0; i < 50; i++) { const b = crypto.randomBytes(1 + (i % 25)); assert.deepEqual(MFA.base32Decode(MFA.base32Encode(b)), b); }
  const s = MFA.newSecret(); assert.match(s, /^[A-Z2-7]{32}$/); assert.notEqual(s, MFA.newSecret());
});

test('MF2. a code is accepted one step either side of now, never older, never twice, and only as exactly six digits', () => {
  const key = crypto.randomBytes(20), now = 1_700_000_000_000, st = MFA.stepOf(now), at = s => MFA.hotp(key, s);
  assert.equal(MFA.verifyTotp(key, at(st), now), st); assert.equal(MFA.verifyTotp(key, at(st - 1), now), st - 1); assert.equal(MFA.verifyTotp(key, at(st + 1), now), st + 1);
  assert.equal(MFA.verifyTotp(key, at(st - 2), now), null); assert.equal(MFA.verifyTotp(key, at(st + 2), now), null);
  assert.equal(MFA.verifyTotp(key, at(st), now, { minStep: st }), null, 'the same step cannot be used again');
  assert.equal(MFA.verifyTotp(key, at(st - 1), now, { minStep: st }), null, 'an older step cannot be used after a newer one');
  for (const bad of ['', null, undefined, '12345', '1234567', 'abcdef', '12 34 5']) assert.equal(MFA.verifyTotp(key, bad, now), null);
  assert.equal(MFA.verifyTotp(key, at(st).slice(0, 3) + ' ' + at(st).slice(3), now), st, 'spaces typed in the middle are fine');
});

test('MF3. the stored secret is encrypted and tied to its owner; the sign-in challenge cannot be forged, altered, reused after expiry or moved to another key', () => {
  const enc = MFA.encrypt('JBSWY3DPEHPK3PXP', KEY, 'mfa:7'); assert.ok(!enc.includes('JBSWY3DP'));
  assert.equal(MFA.decrypt(enc, KEY, 'mfa:7'), 'JBSWY3DPEHPK3PXP');
  assert.throws(() => MFA.decrypt(enc, KEY, 'mfa:8'), 'another user cannot use this row');
  assert.throws(() => MFA.decrypt(enc, 'other-key', 'mfa:7'));
  const parts = enc.split('.'); parts[3] = Buffer.from('tampered').toString('base64url'); assert.throws(() => MFA.decrypt(parts.join('.'), KEY, 'mfa:7'));
  const tok = MFA.signChallenge(42, 2000, KEY);
  assert.deepEqual(MFA.verifyChallenge(tok, 1000, KEY), { userId: 42 });
  assert.equal(MFA.verifyChallenge(tok, 2001, KEY), null, 'expired'); assert.equal(MFA.verifyChallenge(tok, 1000, 'other-key'), null, 'wrong key');
  const [b, sig] = tok.split('.'), forged = Buffer.from(JSON.stringify({ u: 1, e: 99999, n: 'x' })).toString('base64url') + '.' + sig;
  assert.equal(MFA.verifyChallenge(forged, 1000, KEY), null, 'a changed body does not verify'); assert.equal(MFA.verifyChallenge('', 1, KEY), null); assert.equal(MFA.verifyChallenge('a.b', 1, KEY), null);
});

test('MF4. recovery codes are random, easy to read, compared without dashes or case, and stored only as hashes', () => {
  const c = MFA.newRecoveryCodes(); assert.equal(c.length, 8); assert.equal(new Set(c).size, 8);
  for (const x of c) assert.match(x, /^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
  assert.equal(MFA.hashRecovery(c[0]), MFA.hashRecovery(c[0].toUpperCase().replace('-', ' '))); assert.notEqual(MFA.hashRecovery(c[0]), MFA.hashRecovery(c[1]));
  assert.match(MFA.hashRecovery(c[0]), /^[0-9a-f]{64}$/);
});

async function make(opts = {}) {
  let t = Date.UTC(2026, 0, 10, 12, 0, 0); const e = await createEngine({ clock: () => t }), b = await attachBenefits(e, {});
  const a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true, mfaKey: KEY, mfaEnforce: true, ...opts });
  const staff = async (role = 'ADMIN', email = 'admin@example.com') => { await a.createStaff({ email, password: PW, role }, SUPER); return { email }; };
  const totp = secret => MFA.hotp(MFA.base32Decode(secret), MFA.stepOf(t));
  return { e, a, b, staff, totp, adv: ms => { t += ms; }, now: () => t };
}
// Signs in with the password only, sets two-step sign-in up, and returns what the person would hold afterwards.
async function enroll(x, email = 'admin@example.com') {
  const s = await x.a.login({ email, password: PW }), actor = await x.a.sessionActor(s.token);
  const st = await x.a.mfaSetup(actor, { password: PW }), en = await x.a.mfaEnable(actor, { code: x.totp(st.secret) });
  return { token: s.token, actor, secret: st.secret, recovery: en.recoveryCodes };
}

test('MF5. a staff session with only a password can do nothing but set up two-step sign-in; once it is on the same session is fully allowed', async () => {
  const x = await make(); await x.staff();
  const s = await x.a.login({ email: 'admin@example.com', password: PW }); assert.ok(s.token && !s.mfaRequired, 'first sign-in works so that setup is possible');
  let actor = await x.a.sessionActor(s.token); assert.equal(actor.role, 'ADMIN'); assert.equal(actor.needsMfa, true);
  assert.deepEqual(await x.a.mfaStatus(actor), { eligible: true, required: true, enabled: false, pendingSetup: false, recoveryCodesLeft: 0 });
  await assert.rejects(x.a.mfaSetup(actor, { password: 'wrong password 1' }), code('PASSWORD_INVALID'));
  const st = await x.a.mfaSetup(actor, { password: PW });
  assert.match(st.secret, /^[A-Z2-7]{32}$/); assert.ok(st.otpauthUri.startsWith('otpauth://totp/Givana:admin%40example.com?secret=' + st.secret) && st.otpauthUri.includes('issuer=Givana'));
  assert.equal((await x.a.mfaStatus(actor)).pendingSetup, true);
  await assert.rejects(x.a.mfaEnable(actor, { code: '000000' }), code('MFA_INVALID')); await assert.rejects(x.a.mfaEnable(actor, { code: '' }), code('MFA_INVALID'));
  const en = await x.a.mfaEnable(actor, { code: x.totp(st.secret) });
  assert.equal(en.enabled, true); assert.equal(en.recoveryCodes.length, 8);
  actor = await x.a.sessionActor(s.token); assert.equal(actor.needsMfa, undefined, 'the same session is now fully allowed');
  assert.deepEqual(await x.a.mfaStatus(actor), { eligible: true, required: true, enabled: true, pendingSetup: false, recoveryCodesLeft: 8 });
  await assert.rejects(x.a.mfaSetup(actor, { password: PW }), code('MFA_ALREADY_ENABLED'));
  await assert.rejects(x.a.mfaEnable(actor, { code: x.totp(st.secret) }), code('MFA_ALREADY_ENABLED'));
});

test('MF6. once two-step sign-in is on, the password alone gives no session; the second step does, and a code works only once', async () => {
  const x = await make(); await x.staff(); const me = await enroll(x);
  const r = await x.a.login({ email: 'admin@example.com', password: PW });
  assert.equal(r.mfaRequired, true); assert.ok(r.mfaToken); assert.equal(r.token, undefined, 'no session token before the second step');
  const before = (await x.e.get('SELECT COUNT(*) c FROM sessions')).c; assert.equal(before, 1, 'only the setup-only session from enrolling exists');
  await assert.rejects(x.a.loginMfa({ mfaToken: r.mfaToken, code: '000000' }), code('MFA_INVALID'));
  assert.equal((await x.e.get('SELECT COUNT(*) c FROM sessions')).c, before, 'the password step and the failed code created no session');
  await assert.rejects(x.a.loginMfa({ mfaToken: 'junk', code: x.totp(me.secret) }), code('MFA_CHALLENGE_INVALID'));
  await assert.rejects(x.a.loginMfa({ mfaToken: r.mfaToken }), code('MFA_INVALID'));
  x.adv(30e3);                                                   // the code used to enable it is spent; a new step gives a new code
  const good = x.totp(me.secret), s = await x.a.loginMfa({ mfaToken: r.mfaToken, code: good });
  assert.ok(s.token && s.role === 'ADMIN'); assert.equal((await x.a.sessionActor(s.token)).needsMfa, undefined);
  await assert.rejects(x.a.loginMfa({ mfaToken: r.mfaToken, code: good }), code('MFA_INVALID'), 'the same code cannot be used twice');
  x.adv(5 * 60e3 + 1);
  await assert.rejects(x.a.loginMfa({ mfaToken: r.mfaToken, code: x.totp(me.secret) }), code('MFA_CHALLENGE_INVALID'), 'the password step expires after 5 minutes');
  await assert.rejects(x.a.login({ email: 'admin@example.com', password: 'wrong password 1' }), code('INVALID_CREDENTIALS'));
});

test('MF7. wrong codes share the sign-in lockout (5 tries), and a right password does not clear the count', async () => {
  const x = await make(); await x.staff(); const me = await enroll(x); x.adv(30e3);
  for (let i = 0; i < 4; i++) { const r = await x.a.login({ email: 'admin@example.com', password: PW }); await assert.rejects(x.a.loginMfa({ mfaToken: r.mfaToken, code: '111111' }), code('MFA_INVALID')); }
  const r = await x.a.login({ email: 'admin@example.com', password: PW });            // a right password in between must not reset the failed count
  await assert.rejects(x.a.loginMfa({ mfaToken: r.mfaToken, code: '222222' }), code('MFA_INVALID'));   // 5th failure: now locked
  await assert.rejects(x.a.loginMfa({ mfaToken: r.mfaToken, code: x.totp(me.secret) }), code('TOO_MANY_ATTEMPTS'), 'even the right code is refused while locked');
  await assert.rejects(x.a.login({ email: 'admin@example.com', password: PW }), code('TOO_MANY_ATTEMPTS'));
  x.adv(15 * 60e3 + 1); const r2 = await x.a.login({ email: 'admin@example.com', password: PW });
  assert.ok((await x.a.loginMfa({ mfaToken: r2.mfaToken, code: x.totp(me.secret) })).token, 'works again after the lock ends');
});

test('MF8. recovery codes: each works once, signing in with one says so, and new ones can be issued with the password and a current code', async () => {
  const x = await make(); await x.staff(); const me = await enroll(x); x.adv(30e3);
  let r = await x.a.login({ email: 'admin@example.com', password: PW });
  const s = await x.a.loginMfa({ mfaToken: r.mfaToken, code: me.recovery[0].toUpperCase() });
  assert.ok(s.token); assert.equal(s.usedRecoveryCode, true); assert.equal(s.recoveryCodesLeft, 7);
  r = await x.a.login({ email: 'admin@example.com', password: PW });
  await assert.rejects(x.a.loginMfa({ mfaToken: r.mfaToken, code: me.recovery[0] }), code('MFA_INVALID'), 'a used recovery code is dead');
  assert.ok((await x.a.loginMfa({ mfaToken: r.mfaToken, code: me.recovery[1].replace('-', '') })).token, 'dashes are optional');
  const actor = await x.a.sessionActor(s.token);
  await assert.rejects(x.a.mfaNewRecoveryCodes(actor, { password: 'wrong password 1', code: x.totp(me.secret) }), code('PASSWORD_INVALID'));
  await assert.rejects(x.a.mfaNewRecoveryCodes(actor, { password: PW, code: me.recovery[2] }), code('MFA_INVALID'), 'a recovery code is not enough to mint new recovery codes');
  x.adv(30e3); const fresh = await x.a.mfaNewRecoveryCodes(actor, { password: PW, code: x.totp(me.secret) });
  assert.equal(fresh.recoveryCodes.length, 8); assert.equal((await x.a.mfaStatus(actor)).recoveryCodesLeft, 8);
  r = await x.a.login({ email: 'admin@example.com', password: PW }); await assert.rejects(x.a.loginMfa({ mfaToken: r.mfaToken, code: me.recovery[2] }), code('MFA_INVALID'), 'the old set is gone');
  assert.ok((await x.a.loginMfa({ mfaToken: r.mfaToken, code: fresh.recoveryCodes[0] })).token);
});

test('MF9. the secret and the recovery codes are never stored or logged in the clear', async () => {
  const x = await make(); await x.staff(); const me = await enroll(x);
  const row = await x.e.get('SELECT * FROM user_mfa'); assert.ok(!row.secret_enc.includes(me.secret)); assert.ok(row.secret_enc.startsWith('v1.'));
  const all = JSON.stringify(row) + JSON.stringify(await x.e.all('SELECT * FROM audit'));
  for (const c of me.recovery) assert.ok(!all.includes(c) && !all.includes(c.replace('-', '')), 'recovery code stored in the clear');
  assert.ok(!all.includes(me.secret)); assert.equal(JSON.parse(row.recovery_json).length, 8);
  const actions = (await x.e.all('SELECT action FROM audit')).map(r => r.action); for (const a of ['MFA_SETUP_STARTED', 'MFA_ENABLED']) assert.ok(actions.includes(a), a);
  const x2 = await make({ mfaKey: 'a-different-key' });   // the database row is useless without the server's key
  await assert.rejects(async () => MFA.decrypt(row.secret_enc, 'a-different-key', 'mfa:1'));
  assert.ok(x2);
});

test('MF10. members are not affected; only the configured staff roles can set it up', async () => {
  const x = await make(); const r = await x.a.register({ email: 'abebe@example.com', password: PW }); await x.a.verifyEmail(r.devToken);
  const s = await x.a.login({ email: 'abebe@example.com', password: PW }); assert.ok(s.token && !s.mfaRequired);
  const actor = await x.a.sessionActor(s.token); assert.equal(actor.needsMfa, undefined);
  assert.deepEqual(await x.a.mfaStatus(actor), { eligible: false, required: false, enabled: false, pendingSetup: false, recoveryCodesLeft: 0 });
  await assert.rejects(x.a.mfaSetup(actor, { password: PW }), code('FORBIDDEN'));
  await x.staff('FINANCE', 'fin@example.com'); const fs = await x.a.login({ email: 'fin@example.com', password: PW }); assert.equal((await x.a.sessionActor(fs.token)).needsMfa, undefined, 'only Admin and Super Admin are required to use it');
  const y = await make({ mfaRoles: ['ADMIN', 'SUPER_ADMIN', 'FINANCE'] }); await y.staff('FINANCE', 'fin@example.com'); assert.equal((await y.a.sessionActor((await y.a.login({ email: 'fin@example.com', password: PW })).token)).needsMfa, true, 'the role list is configurable');
});

test('MF11. a Super Admin can clear a lost phone for another staff member, not for themselves; the person must set it up again; their sessions end', async () => {
  const x = await make(); await x.staff(); await x.a.bootstrapSuperAdmin({ email: 'boss@example.com', password: PW });
  const me = await enroll(x); const s0 = await x.a.login({ email: 'boss@example.com', password: PW }); const boss = await x.a.sessionActor(s0.token);
  await assert.rejects(x.a.resetMfa({ email: 'admin@example.com' }, { role: 'ADMIN', id: 'u1' }), e => e.code === 'FORBIDDEN');
  await assert.rejects(x.a.resetMfa({ email: 'boss@example.com' }, boss), code('SELF_RESET'));
  await assert.rejects(x.a.resetMfa({ email: 'nobody@example.com' }, boss), code('NOT_FOUND'));
  const out = await x.a.resetMfa({ email: 'admin@example.com' }, boss); assert.deepEqual(out, { status: 'MFA_RESET', hadMfa: true });
  assert.equal(await x.a.sessionActor(me.token), null, 'the old sessions are ended');
  const again = await x.a.login({ email: 'admin@example.com', password: PW }); assert.ok(again.token && !again.mfaRequired);
  assert.equal((await x.a.sessionActor(again.token)).needsMfa, true, 'locked into setup-only until it is set up again');
  assert.ok((await x.e.all('SELECT action FROM audit')).some(r => r.action === 'MFA_RESET'));
  assert.deepEqual(await x.a.operatorResetMfa('admin@example.com'), { hadMfa: false });   // the server-side tool
});

test('MF12. configuration is safe: production always enforces and needs a key; it cannot be enforced without one; without a key nothing changes', async () => {
  let t = 1; const eP = await createEngine({ env: 'production', clock: () => t }), bP = await attachBenefits(eP, { vault: { seal: v => v, open: v => v } });
  assert.throws(() => attachAccounts(eP, bP, { scryptN: 1024, mailer: async () => {} }), code('MFA_KEY_REQUIRED'));
  const aP = attachAccounts(eP, bP, { scryptN: 1024, mailer: async () => {}, mfaKey: KEY });          // no mfaEnforce flag: production enforces anyway
  await aP.createStaff({ email: 'a@example.com', password: PW, role: 'ADMIN' }, SUPER); assert.equal((await aP.sessionActor((await aP.login({ email: 'a@example.com', password: PW })).token)).needsMfa, true);
  const eS = await createEngine({ clock: () => t }), bS = await attachBenefits(eS, {});
  assert.throws(() => attachAccounts(eS, bS, { scryptN: 1024, mfaEnforce: true }), code('MFA_KEY_REQUIRED'));
  const aS = attachAccounts(eS, bS, { scryptN: 1024 });                                                // sandbox without a key: unchanged behaviour
  await aS.createStaff({ email: 'a@example.com', password: PW, role: 'ADMIN' }, SUPER); const ss = await aS.login({ email: 'a@example.com', password: PW });
  assert.equal((await aS.sessionActor(ss.token)).needsMfa, undefined); await assert.rejects(aS.mfaSetup(await aS.sessionActor(ss.token), { password: PW }), code('MFA_NOT_CONFIGURED'));
});

test('MF13. over HTTP: a password-only Admin session is refused everywhere except two-step setup, then everything works; the second step is its own route', async () => {
  const x = await make(); await x.staff();
  const srv = buildServer({ engine: x.e, benefits: x.b, accounts: x.a, secret: 'sec', env: 'sandbox', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (m, p, body, tok) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, j: await r.json().catch(() => ({})) }; };
  try {
    const s = await call('POST', '/auth/login', { email: 'admin@example.com', password: PW }); assert.equal(s.status, 200); const tok = s.j.token;
    for (const [m, p] of [['GET', '/admin/balances'], ['GET', '/admin/audit'], ['GET', '/admin/pending'], ['POST', '/admin/config'], ['GET', '/me/points']]) { const r = await call(m, p, m === 'POST' ? {} : null, tok); assert.equal(r.status, 403, p); assert.equal(r.j.error, 'MFA_SETUP_REQUIRED', p); }
    assert.equal((await call('GET', '/auth/mfa/status', null, tok)).j.required, true);
    assert.equal((await call('POST', '/auth/mfa/setup', { password: 'wrong password 1' }, tok)).status, 403);   // same status as every other wrong-password confirmation
    const st = (await call('POST', '/auth/mfa/setup', { password: PW }, tok)).j; assert.ok(st.secret);
    assert.equal((await call('POST', '/auth/mfa/enable', { code: '000000' }, tok)).status, 401);
    const en = await call('POST', '/auth/mfa/enable', { code: x.totp(st.secret) }, tok); assert.equal(en.status, 200); assert.equal(en.j.recoveryCodes.length, 8);
    assert.equal((await call('GET', '/admin/balances', null, tok)).status, 200, 'the same session is allowed now');
    x.adv(30e3);
    const l = await call('POST', '/auth/login', { email: 'admin@example.com', password: PW }); assert.equal(l.status, 200); assert.equal(l.j.mfaRequired, true); assert.equal(l.j.token, undefined);
    assert.equal((await call('GET', '/admin/balances', null, l.j.mfaToken)).status, 401, 'the challenge is not a session');
    assert.equal((await call('POST', '/auth/login/mfa', { mfaToken: l.j.mfaToken, code: '123456' })).status, 401);
    const ok = await call('POST', '/auth/login/mfa', { mfaToken: l.j.mfaToken, code: x.totp(st.secret) }); assert.equal(ok.status, 200); assert.ok(ok.j.token);
    assert.equal((await call('GET', '/admin/balances', null, ok.j.token)).status, 200);
    assert.equal((await call('POST', '/auth/login/mfa', { mfaToken: 'junk', code: '123456' })).j.error, 'MFA_CHALLENGE_INVALID');
    assert.equal((await call('POST', '/auth/logout', {}, tok)).status, 200, 'a setup-only session can always sign out');
    // the Super Admin reset route
    await x.a.bootstrapSuperAdmin({ email: 'boss@example.com', password: PW }); const bs = await x.a.login({ email: 'boss@example.com', password: PW });
    assert.equal((await call('POST', '/admin/mfa/reset', { email: 'admin@example.com' }, bs.token)).status, 403, 'a Super Admin without two-step sign-in cannot even reach it');
    const me = await enroll(x, 'boss@example.com'); x.adv(30e3); const bl = await call('POST', '/auth/login', { email: 'boss@example.com', password: PW }), bt = (await call('POST', '/auth/login/mfa', { mfaToken: bl.j.mfaToken, code: x.totp(me.secret) })).j.token;
    assert.deepEqual((await call('POST', '/admin/mfa/reset', { email: 'admin@example.com' }, bt)).j, { status: 'MFA_RESET', hadMfa: true });
  } finally { srv.close(); }
});
