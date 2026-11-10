'use strict';
// Race conditions that the old synchronous engine could not have, now that requests can overlap.
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine');
const ADMIN = { role: 'ADMIN', id: 'adm' };
const ev = ref => ({ provider: 'SANDBOX', providerRef: ref, status: 'SUCCEEDED', kind: 'MONTHLY', member: 'a', amountMinor: 10000, currency: 'ETB', sandbox: true });

test('K1. the same verified payment delivered 12 times at once is booked exactly once', async () => {
  let t = Date.UTC(2026, 0, 10); const e = await createEngine({ clock: () => t++ });
  const rs = await Promise.all(Array.from({ length: 12 }, () => e.ingestPaymentEvent(ev('same-ref'))));
  assert.equal(rs.filter(r => r.allocated).length, 1);
  assert.equal((await e.get('SELECT COUNT(*) c FROM payments')).c, 1);
  assert.equal((await e.reconcile(ADMIN)).ok, true);
});
test('K2. different payments arriving together are all booked and the ledger still balances', async () => {
  let t = Date.UTC(2026, 0, 10); const e = await createEngine({ clock: () => t++ });
  await Promise.all(Array.from({ length: 20 }, (_, i) => e.ingestPaymentEvent({ ...ev('r' + i), member: 'm' + (i % 4) })));
  assert.equal((await e.get('SELECT COUNT(*) c FROM payments')).c, 20);
  const rc = await e.reconcile(ADMIN); assert.equal(rc.ok, true, JSON.stringify(rc.checks.filter(c => !c.ok)));
});
