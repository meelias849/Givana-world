'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { attachPermissions, PERMS } = require('../src/permissions');
const boot = async () => {
  let row = null;
  return attachPermissions({ all: async () => (row ? [{ body: row }] : []), run: async (_s, b) => { row = b; }, audit: async () => {},
    err: (code, m) => Object.assign(new Error(m), { code }), authorize: a => { if (!a || a.role !== 'SUPER_ADMIN') throw Object.assign(new Error('no'), { code: 'FORBIDDEN' }); } });
};
const boss = { id: 'u1', role: 'SUPER_ADMIN' }, admin = { id: 'u2', role: 'ADMIN' }, fin = { id: 'u3', role: 'FINANCE' };
test('an untouched table changes nothing', async () => {
  const P = await boot();
  assert.deepEqual(await P.gate(admin, 'POST', '/admin/product'), { actor: admin });
});
test('unticking refuses, ticking grants for that route only, reset restores', async () => {
  const P = await boot();
  await P.save({ cells: { ADMIN: { 'store:manage': false }, FINANCE: { 'blog:manage': true } } }, boss);
  assert.equal((await P.gate(admin, 'POST', '/admin/product')).deny, 'store:manage');
  assert.equal((await P.gate(fin, 'POST', '/admin/blog')).actor.role, 'ADMIN');
  assert.equal((await P.gate(fin, 'POST', '/admin/product')).deny, 'store:manage');
  await P.save({ cells: {} }, boss);
  assert.deepEqual(await P.gate(admin, 'POST', '/admin/product'), { actor: admin });
});
test('money and claim permissions cannot be granted, members get nothing extra, only the Super Admin edits', async () => {
  const P = await boot();
  await assert.rejects(P.save({ cells: { FINANCE: { 'edir:approve': true } } }, boss), { code: 'BAD_REQUEST' });
  await assert.rejects(P.save({ cells: { MEMBER: { 'blog:manage': true } } }, boss), { code: 'BAD_REQUEST' });
  await assert.rejects(P.save({ cells: {} }, admin), { code: 'FORBIDDEN' });
  for (const k of ['edir:pay', 'edir:approve', 'payments:refund']) assert.ok(!PERMS[k].grant);
});
