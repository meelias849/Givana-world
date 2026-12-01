'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
const { buildServer } = require('../src/app');
const SUPER = { role: 'SUPER_ADMIN', id: 'root' }, ADMIN = { role: 'ADMIN', id: 'adm' };
const PW = 'correct horse 7', FAST = { scryptN: 1024, exposeTokens: true };   // small scrypt cost only to keep tests quick
async function make(opts = {}) {
  let t = Date.UTC(2026, 0, 10); const e = await createEngine({ clock: () => t }); const b = await attachBenefits(e, {});
  const a = attachAccounts(e, b, { ...FAST, ...opts }); return { e, b, a, adv: ms => { t += ms; }, now: () => t };
}
const signedUp = async (a, email = 'abebe@example.com') => { const r = await a.register({ email, password: PW }); await a.verifyEmail(r.devToken); return a.login({ email, password: PW }); };
const code = c => e => e.code === c;

test('A1. register -> verify -> login works; login is refused before verification; the password is never stored or returned', async () => {
  const { e, a } = await make(); const r = await a.register({ email: 'Abebe@Example.com ', password: PW });
  assert.equal(r.status, 'VERIFICATION_SENT');
  await assert.rejects(a.login({ email: 'abebe@example.com', password: PW }), code('EMAIL_NOT_VERIFIED'));
  await a.verifyEmail(r.devToken); const s = await a.login({ email: 'abebe@example.com', password: PW });
  assert.equal(s.role, 'MEMBER'); assert.ok(s.token.length >= 40);
  const u = await e.get('SELECT * FROM users'); assert.ok(u.pw_hash.startsWith('scrypt$')); assert.ok(!JSON.stringify(u).includes(PW));
  assert.ok(!JSON.stringify(await e.all('SELECT * FROM audit')).includes(PW));
  assert.ok(!(await e.get('SELECT * FROM sessions')).token_hash.includes(s.token));   // only a hash of the session token is stored
});
test('A2. weak passwords and bad emails are rejected; an existing email gets the same answer (no enumeration)', async () => {
  const { a } = await make();
  for (const pw of ['short1', '1234567890', 'aaaaaaaaaaaa', 'x'.repeat(200)]) await assert.rejects(a.register({ email: 'x@y.com', password: pw }), code('WEAK_PASSWORD'));
  await assert.rejects(a.register({ email: 'not-an-email', password: PW }), code('BAD_EMAIL'));
  const first = await a.register({ email: 'dup@example.com', password: PW }), second = await a.register({ email: 'dup@example.com', password: PW });
  assert.equal(first.status, second.status); assert.ok(first.devToken && !second.devToken);
});
test('A3. wrong password: five failures lock the account for 15 minutes, then it unlocks; the right password does not bypass the lock', async () => {
  const { a, adv } = await make(); await signedUp(a);
  for (let i = 0; i < 4; i++) await assert.rejects(a.login({ email: 'abebe@example.com', password: 'wrong-pass-1' }), code('INVALID_CREDENTIALS'));
  await assert.rejects(a.login({ email: 'abebe@example.com', password: 'wrong-pass-1' }), code('INVALID_CREDENTIALS'));   // 5th failure locks
  await assert.rejects(a.login({ email: 'abebe@example.com', password: PW }), code('TOO_MANY_ATTEMPTS'));
  adv(16 * 60e3); assert.ok((await a.login({ email: 'abebe@example.com', password: PW })).token);
});
test('A4. unknown email and wrong password give the same error', async () => {
  const { a } = await make(); await signedUp(a);
  const msg = async fn => { try { await fn(); } catch (e) { return e.code + '|' + e.message; } };
  assert.equal(await msg(() => a.login({ email: 'nobody@example.com', password: PW })), await msg(() => a.login({ email: 'abebe@example.com', password: 'wrong-pass-1' })));
});
test('A5. sessions expire, can be revoked by logout, and a verification link works once and expires', async () => {
  const { a, adv } = await make(); const r = await a.register({ email: 'k@example.com', password: PW });
  adv(25 * 3600e3); await assert.rejects(a.verifyEmail(r.devToken), code('INVALID_TOKEN'));   // expired
  const r2 = await a.register({ email: 'k2@example.com', password: PW }); await a.verifyEmail(r2.devToken);
  await assert.rejects(a.verifyEmail(r2.devToken), code('INVALID_TOKEN'));                       // single use
  const s = await a.login({ email: 'k2@example.com', password: PW }); assert.deepEqual((await a.sessionActor(s.token)).role, 'MEMBER');
  await a.logout(s.token); assert.equal(await a.sessionActor(s.token), null);
  const s2 = await a.login({ email: 'k2@example.com', password: PW }); adv(13 * 3600e3); assert.equal(await a.sessionActor(s2.token), null);
  assert.equal(await a.sessionActor('garbage'), null);
});
test('A6. password reset: generic answer, one-time token, new password works, old one and every session stop working', async () => {
  const { a, adv } = await make(); const s = await signedUp(a);
  const none = await a.forgotPassword({ email: 'nobody@example.com' }), some = await a.forgotPassword({ email: 'abebe@example.com' });
  assert.equal(none.status, some.status); assert.ok(!none.devToken && some.devToken);
  await a.resetPassword({ token: some.devToken, newPassword: 'brand new pass 9' });
  await assert.rejects(a.resetPassword({ token: some.devToken, newPassword: 'another new pass 1' }), code('INVALID_TOKEN'));
  assert.equal(await a.sessionActor(s.token), null);
  await assert.rejects(a.login({ email: 'abebe@example.com', password: PW }), code('INVALID_CREDENTIALS'));
  assert.ok((await a.login({ email: 'abebe@example.com', password: 'brand new pass 9' })).token);
  const again = await a.forgotPassword({ email: 'abebe@example.com' }); adv(2 * 3600e3);
  await assert.rejects(a.resetPassword({ token: again.devToken, newPassword: 'yet another pass 3' }), code('INVALID_TOKEN'));   // 1 hour limit
});
test('A7. password re-confirmation (for transfers) accepts the right password and counts wrong ones toward the lockout', async () => {
  const { a } = await make(); const s = await signedUp(a); const actor = await a.sessionActor(s.token);
  assert.equal(await a.confirmPassword(actor, PW), true);
  await assert.rejects(a.confirmPassword(actor, 'nope-nope-1'), code('PASSWORD_INVALID'));
  for (let i = 0; i < 4; i++) await assert.rejects(a.confirmPassword(actor, 'nope-nope-1'), code('PASSWORD_INVALID'));
  await assert.rejects(a.confirmPassword(actor, PW), code('TOO_MANY_ATTEMPTS'));
});
test('A8. staff accounts: only a Super Admin creates them, never another Super Admin; staff sessions carry the staff role', async () => {
  const { a } = await make();
  await assert.rejects(a.createStaff({ email: 's@example.com', password: PW, role: 'ADMIN' }, ADMIN), code('FORBIDDEN'));
  await assert.rejects(a.createStaff({ email: 's@example.com', password: PW, role: 'SUPER_ADMIN' }, SUPER), code('BAD_ROLE'));
  await a.createStaff({ email: 'fin@example.com', password: PW, role: 'FINANCE' }, SUPER);
  const s = await a.login({ email: 'fin@example.com', password: PW }); assert.equal((await a.sessionActor(s.token)).role, 'FINANCE');
  await a.bootstrapSuperAdmin({ email: 'root@example.com', password: PW }); await assert.rejects(a.bootstrapSuperAdmin({ email: 'r2@example.com', password: PW }), code('ALREADY_EXISTS'));
});

// ---------- Member ID ----------
test('N1. every new member gets an 8-digit ID; leading zeros are kept; numbers are unique at the database level', async () => {
  const { e, a } = await make({ randomInt: () => 428157 });
  const s1 = await signedUp(a, 'one@example.com'); const actor = await a.sessionActor(s1.token);
  assert.deepEqual(await a.myMemberNo(actor), { memberNo: '00428157' });
  const m = (await e.get('SELECT member_no FROM member_numbers')).member_no; assert.equal(m.length, 8); assert.equal(m, '00428157');
  await assert.rejects(e.run("INSERT INTO members(member,registered_ms) VALUES ('zz',1)").then(() => e.run("INSERT INTO member_numbers(member,member_no,assigned_ms) VALUES ('zz','00428157',1)")), /UNIQUE/i);
  await assert.rejects(e.run("INSERT INTO member_numbers(member,member_no,assigned_ms) VALUES ('zz','123',1)"), /CHECK/i);
});
test('N2. a collision with an existing number is skipped, never reused', async () => {
  const seq = [7, 7, 7, 99]; let i = 0; const { a } = await make({ randomInt: () => seq[Math.min(i++, 3)] });
  const s1 = await signedUp(a, 'a1@example.com'), s2 = await signedUp(a, 'a2@example.com');
  const n1 = (await a.myMemberNo(await a.sessionActor(s1.token))).memberNo, n2 = (await a.myMemberNo(await a.sessionActor(s2.token))).memberNo;
  assert.equal(n1, '00000007'); assert.equal(n2, '00000099');
});
test('N3. member numbers can never be changed or deleted', async () => {
  const { e, a } = await make(); await signedUp(a);
  await assert.rejects(e.run("UPDATE member_numbers SET member_no='11111111'"), /never change/); await assert.rejects(e.run('DELETE FROM member_numbers'), /never deleted/);
});
test('N4. migration: members that existed before get IDs once; running it again changes nothing; internal IDs and other data stay intact', async () => {
  let t = Date.UTC(2026, 0, 10); const e = await createEngine({ clock: () => t++ }); const b = await attachBenefits(e, {});
  for (const m of ['old1', 'old2', 'old3']) await b.registerMember({ member: m }, { role: 'SYSTEM', id: 'sys' });   // created before accounts existed
  const before = await e.all('SELECT * FROM members ORDER BY member');
  const a = attachAccounts(e, b, FAST);
  await assert.rejects(a.backfillMemberNos(ADMIN), code('FORBIDDEN'));
  assert.equal((await a.backfillMemberNos(SUPER)).assigned, 3); assert.equal((await a.backfillMemberNos(SUPER)).assigned, 0);
  const nums = await e.all('SELECT * FROM member_numbers'); assert.equal(nums.length, 3); assert.equal(new Set(nums.map(n => n.member_no)).size, 3);
  assert.deepEqual(await e.all('SELECT * FROM members ORDER BY member'), before);
  assert.equal((await e.reconcile(ADMIN)).ok, true);
});
test('N5. lookup shows a masked identity only, to signed-in members only, never to yourself, never for bad input', async () => {
  const { a } = await make({ randomInt: (() => { let n = 100; return () => n++; })() });
  const s1 = await signedUp(a, 'abebe@example.com'), s2 = await signedUp(a, 'kebede@mail.example.org');
  const me = await a.sessionActor(s1.token), other = await a.sessionActor(s2.token);
  const no2 = (await a.myMemberNo(other)).memberNo, no1 = (await a.myMemberNo(me)).memberNo;
  const r = await a.lookupMemberNo(me, no2); assert.deepEqual(r, { memberNo: no2, identity: 'k***@m***.example.org', status: 'ACTIVE' });
  assert.ok(!JSON.stringify(r).includes('kebede'));
  await assert.rejects(a.lookupMemberNo(me, no1), code('SELF_LOOKUP'));
  await assert.rejects(a.lookupMemberNo(me, '12345'), code('BAD_MEMBER_NO')); await assert.rejects(a.lookupMemberNo(me, '99999999'), code('NOT_FOUND'));
  await assert.rejects(a.lookupMemberNo(ADMIN, no2), code('FORBIDDEN')); await assert.rejects(a.lookupMemberNo(null, no2), code('FORBIDDEN'));
});
test('N6. production refuses to start accounts without a mailer', async () => {
  const e = await createEngine({ env: 'production' }); const b = await attachBenefits(e, { vault: { seal: x => x } });
  assert.throws(() => attachAccounts(e, b, {}), code('MAILER_REQUIRED'));
});

// ---------- HTTP ----------
test('H1. HTTP flow: register, verify, login, read own Member ID; the Member ID alone grants nothing; no token, no access', async () => {
  const { e, b, a } = await make({ randomInt: () => 428157 });
  const srv = buildServer({ engine: e, benefits: b, accounts: a, secret: 'sec', adapters: {} }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (m, p, body, tok) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, j: await r.json() }; };
  try {
    const reg = await call('POST', '/auth/register', { email: 'http@example.com', password: PW }); assert.equal(reg.status, 200);
    assert.equal((await call('POST', '/auth/login', { email: 'http@example.com', password: PW })).status, 403);   // not verified yet
    assert.equal((await call('POST', '/auth/verify-email', { token: reg.j.devToken })).status, 200);
    const lg = await call('POST', '/auth/login', { email: 'http@example.com', password: PW }); assert.equal(lg.status, 200);
    assert.equal((await call('GET', '/me/member-id', null, lg.j.token)).j.memberNo, '00428157');
    assert.equal((await call('GET', '/me/member-id')).status, 401); assert.equal((await call('GET', '/me/member-id', null, '00428157')).status, 401);   // the ID is not a token
    assert.equal((await call('POST', '/auth/login', { email: 'http@example.com', password: 'wrong-pass-1' })).status, 401);
    assert.equal((await call('POST', '/admin/staff', { email: 'x@example.com', password: PW, role: 'ADMIN' }, lg.j.token)).status, 403);
    assert.equal((await call('POST', '/auth/logout', {}, lg.j.token)).status, 200); assert.equal((await call('GET', '/me/member-id', null, lg.j.token)).status, 401);
  } finally { srv.close(); }
});
