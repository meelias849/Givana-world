'use strict';
// Decides which database the server uses. Fails closed: production never starts on SQLite or on a missing/invalid PostgreSQL setting.
// env: process.env-like object. Returns { kind: 'postgres', url, masked } or { kind: 'sqlite', path }. Throws Error with a message that never contains the password.
function maskUrl(u) { try { const x = new URL(u); if (x.password) x.password = '***'; if (x.username) x.username = x.username.slice(0, 1) + '***'; return x.toString(); } catch { return '(unparseable connection string)'; } }
function resolveDatabase(env) {
  const production = (env.GIVANA_ENV || 'sandbox') === 'production';
  const url = (env.DATABASE_URL || '').trim();
  if (!url) {
    if (production) throw new Error('DATABASE_URL is required when GIVANA_ENV=production. Refusing to start on SQLite in production.');
    return { kind: 'sqlite', path: env.GIVANA_DB || './givana.db' };
  }
  let u; try { u = new URL(url); } catch { throw new Error('DATABASE_URL is not a valid URL (expected postgresql://user:password@host:port/database)'); }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error('DATABASE_URL must start with postgresql:// or postgres://');
  if (!u.hostname || !u.pathname || u.pathname === '/') throw new Error('DATABASE_URL must include a host and a database name');
  const ssl = (u.searchParams.get('sslmode') || '').toLowerCase();
  if (production && !['require', 'verify-ca', 'verify-full'].includes(ssl) && env.GIVANA_PG_ALLOW_NO_TLS !== '1')
    throw new Error('In production DATABASE_URL must carry sslmode=require (or verify-full). Only if the database is reachable on a private network that is encrypted end to end may you set GIVANA_PG_ALLOW_NO_TLS=1.');
  return { kind: 'postgres', url, masked: maskUrl(url) };
}
module.exports = { resolveDatabase, maskUrl };
