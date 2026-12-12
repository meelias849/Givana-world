#!/usr/bin/env node
'use strict';
// For the person who runs the server: clear one staff member's two-step sign-in (lost phone AND no recovery codes, and no other Super Admin to ask).
//   GIVANA_DB=./givana.db GIVANA_MFA_EMAIL=person@example.com node tools/reset-mfa.js
// That person's sessions are ended; they sign in with the password only and must set up two-step sign-in again (the server allows nothing else until then).
// SQLite files only, like create-super-admin.js. On PostgreSQL run the same two statements in psql:
//   DELETE FROM user_mfa WHERE user_id = (SELECT id FROM users WHERE email = 'person@example.com');
//   UPDATE sessions SET revoked_ms = <now in ms> WHERE user_id = (SELECT id FROM users WHERE email = 'person@example.com') AND revoked_ms IS NULL;
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts');
(async () => {
  const email = process.env.GIVANA_MFA_EMAIL;
  if (!email) { console.error('GIVANA_MFA_EMAIL is required'); process.exit(1); }
  const e = await createEngine({ path: process.env.GIVANA_DB || './givana.db', env: process.env.GIVANA_ENV || 'sandbox' });
  const b = await attachBenefits(e, { storageDir: process.env.GIVANA_STORAGE_DIR });
  const a = attachAccounts(e, b, { mailer: async () => {}, mfaKey: process.env.GIVANA_MFA_KEY || process.env.GIVANA_DATA_KEY || 'reset-tool' });
  const r = await a.operatorResetMfa(email); console.log(r.hadMfa ? 'Two-step sign-in cleared for ' + email : 'That account had no two-step sign-in set up');
})().catch(err => { console.error(err.code || '', err.message); process.exit(1); });
