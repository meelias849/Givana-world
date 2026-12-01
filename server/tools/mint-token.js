#!/usr/bin/env node
'use strict';
// Sandbox helper: mint a signed access token for testing the Givana web app against this server.
// Real deployments must issue tokens from the sign-in service. Usage:
//   GIVANA_TOKEN_SECRET=... node tools/mint-token.js MEMBER member@example.com [ttlSeconds]
const { signToken } = require('../src/auth');
const [role, sub, ttl] = process.argv.slice(2);
if (!process.env.GIVANA_TOKEN_SECRET || !role || !sub) { console.error('usage: GIVANA_TOKEN_SECRET=... node tools/mint-token.js ROLE SUBJECT [ttlSeconds]\nroles: MEMBER SPONSOR EDIR_OFFICER HONOR_REVIEWER FINANCE ADMIN SUPER_ADMIN SYSTEM'); process.exit(1); }
console.log(signToken({ role, sub, ttlSec: +ttl || 3600 }, process.env.GIVANA_TOKEN_SECRET));
