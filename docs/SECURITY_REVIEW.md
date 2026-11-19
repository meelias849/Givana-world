# Security review, first pass (after S12, 19 Nov 2026)

Scope: the HTTP layer (`server/src/app.js`, `auth.js`, `server.js`), accounts and sessions, payment ingestion, and the new purchase and transfer modules. Read-and-test review of the code in this repository only; no penetration test, no dependency audit and nothing run against PostgreSQL.

## Fixed in this pass (tests in `server/test/security.test.js`)
| # | Finding | Risk | Fix |
|---|---------|------|-----|
| 1 | Any error carrying a `code` (including database and Node errors) was returned to the client with its message, so table names or SQL could leak. | Medium | Only errors raised on purpose by the application (`isAppError`) or transport codes mapped in `STATUS` reach the client; everything else is logged on the server and answered with a bare 500. |
| 2 | The SANDBOX provider adapter existed in production; a valid sandbox webhook signature would have credited sandbox payments. | High if the sandbox webhook secret were ever set | No sandbox adapter in production, and the engine, purchases and campaign funding refuse `sandbox` events in production (`SANDBOX_NOT_ALLOWED`). |
| 3 | Hand-minted HMAC tokens (`tools/mint-token.js`) were accepted in production: anyone holding `GIVANA_TOKEN_SECRET` could mint a Super Admin token with no account or audit trail. | Medium | Refused in production unless `GIVANA_ALLOW_LEGACY_TOKENS=1`. Real sessions are unaffected. |
| 4 | Per-IP rate limits used the socket address, which behind a load balancer is the proxy for everyone. | Medium (availability) | `GIVANA_TRUST_PROXY=1` uses the right-most `X-Forwarded-For` entry. Off by default because the header can be forged when there is no proxy. |

## Checked and found sound
Sessions and email tokens are stored only as SHA-256 hashes and expire; passwords use scrypt with a per-password salt (optional pepper) and lockout; wrong-password and unknown-email logins take the same path; password reset signs out every device; webhook signatures are compared in constant time over the raw body and payments are idempotent on the provider reference; `/me` routes take the member from the session, never the request body; transfers re-check the balance inside the transaction (three concurrent sends cannot overspend); bank account numbers are never stored; all SQL is parameterised.

## Open items (not fixed here)
1. Rate limits are in memory per process; several instances need a shared store.
2. Webhooks have no timestamp tolerance (replays are harmless because payments are idempotent).
3. No dependency or container scan, no external penetration test, no test of PostgreSQL behaviour (isolation levels, `SELECT ... FOR UPDATE`): required before any real money.
4. The login throttle by email can be used to lock a victim out for the lockout period; consider CAPTCHA or per-IP plus per-account tuning.
5. Backups, key rotation for `GIVANA_DATA_KEY` and secret management belong to the hosting setup (provider not chosen).
6. A full review is still due at the end of the roadmap, after settlement, Network Points and the frontend wiring.
