#!/usr/bin/env node
'use strict';
// One-time bootstrap of the first Super Admin (the API can never create one).
//   GIVANA_DB=./givana.db GIVANA_BOOTSTRAP_EMAIL=you@example.com GIVANA_BOOTSTRAP_PASSWORD='long passphrase' node tools/create-super-admin.js
// Refuses if a Super Admin already exists. The password is read from the environment, never printed or stored in clear text.
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
(async () => {
  const email = process.env.GIVANA_BOOTSTRAP_EMAIL, password = process.env.GIVANA_BOOTSTRAP_PASSWORD;
  if (!email || !password) { console.error('GIVANA_BOOTSTRAP_EMAIL and GIVANA_BOOTSTRAP_PASSWORD are required'); process.exit(1); }
  const e = await createEngine({ path: process.env.GIVANA_DB || './givana.db', env: process.env.GIVANA_ENV || 'sandbox' });
  const b = await attachBenefits(e, { storageDir: process.env.GIVANA_STORAGE_DIR });
  const a = attachAccounts(e, b, { mailer: async () => {} });
  const r = await a.bootstrapSuperAdmin({ email, password }); console.log('Super Admin created, user id', r.userId);
})().catch(err => { console.error(err.code || '', err.message); process.exit(1); });
