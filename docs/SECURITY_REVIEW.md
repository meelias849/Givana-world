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

# Pass 2 (final review of this roadmap, 21 Nov 2026)
Scope: everything built since pass 1 (purchases, transfers, bank reconciliation, marketplace and Network Points, account and finance screens in the web page) plus a generated check of every route. Still a read-and-test review of this repository: no penetration test, no dependency or container scan, nothing run against PostgreSQL, no real browser.

## Method that found the most
Two generated tests now run over every route in `src/app.js` using the same assembly as the real server (`src/assemble.js`, used by `server.js` and the tests, so tests can no longer differ from production):
- **S6:** the route list is complete (120 routes found), every route answers 401 without a login except `GET /public/policy`, and members, sponsors and charity partners get 403 on every `/admin` and `/system` route.
- **S7:** 13 malformed or hostile bodies (null, arrays, bare values, broken JSON, `__proto__`, huge numbers, objects where text is expected, very long text) are sent to every POST route as Super Admin, Finance, member and anonymous: no route may crash, and every refusal must be a JSON error.

## Fixed in this pass
| # | Finding | Fix |
|---|---------|-----|
| 5 | A JSON body that was `null`, an array or a bare value crashed any route that read a field (500). | Rejected with 400 at the HTTP layer. |
| 6 | A missing or wrongly typed field reached the database layer and ended as a 500 on eight routes (products, account home, rule approval, deceased-member deactivation, beneficiary, sandbox payments and others). | The HTTP layer answers 400 without describing the query. |
| 7 | An object passed as an amount crashed `toMinor`; a huge digit string became `Infinity`. | Only strings and safe integers are accepted; too-large amounts are refused. |
| 8 | Transfers accepted point counts large enough to lose precision in the fee arithmetic. | At most 1,000,000,000 points. |
| 9 | No content-security-policy, framing or referrer headers on API answers; no connection timeouts. | Added `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `X-Frame-Options`, `Referrer-Policy`, HSTS in production; header and request timeouts, keep-alive and header-count limits. |
| 10 | (found earlier during upgrade testing) rebuilding the rule table on an older database broke references and dropped its append-only triggers. | Fixed in S14 (test N10). |

## Checked and found sound (additions)
New money flows are append-only and idempotent, tie to the ledger in reconciliation, and cannot be edited; the web screens escape everything they show, never keep the password or show other people's identity, and keep the session token in memory only; the per-IP limiter already prunes stale keys; unknown and known email addresses get the same registration and reset answers.

## Open items before real money (not fixed here)
1. Shared rate limiting for several instances; CAPTCHA or similar on registration and password reset.
2. A hosting-level content-security-policy and TLS for the web page (it is a single file with inline script: serve it with a hash-based policy, or move the script to a file); HSTS, CORS origin (`GIVANA_CORS_ORIGIN`) and `GIVANA_TRUST_PROXY` set for the real deployment.
3. External penetration test, dependency and container scan, secret management and rotation for `GIVANA_DATA_KEY` and `GIVANA_TOKEN_SECRET`, backups and restore drills.
4. Run the suite and the migration on PostgreSQL (transaction isolation, locking for the concurrent-send and duplicate-event cases).
5. A real email service (verification and reset messages), account lockout tuning, change-password and account-deletion screens.
6. Real-browser accessibility and layout checks of every new screen; translations of the new screens.
7. Legal and financial review of the accounting assumptions listed in `docs/DECISIONS.md` (DEV rows) and of the PENDING_APPROVAL items.

# Correction (23 Nov 2026, found during the master-rules audit)
Pass 2 says the generated route and hostile-input tests cover "every route" (120 found). They covered the 120 routes written as `p === '/path'`. **The 18 `/campaigns` routes (written as `P + '/path'`) were not in the generated list.** They were probed afterwards on a throwaway instance: all refuse requests without a login; one hostile body makes `POST /campaigns/completion` answer 500 instead of 400. No code was changed in the audit; the follow-up is item 0 of Phase R1 in `GIVANA_MASTER_BUSINESS_RULES_AND_IMPLEMENTATION_STATUS.md` (extend the generated list, fix the route, and add a test that fails when a route is missing from the list).

### Update 26 Nov (F-1 closed)
The generated route and hostile-input tests now include the `/campaigns` routes, and a completeness test fails if any route in `app.js` is left out of the list. The wider test showed that 8 campaign routes (not one) answered 500 on a non-matching identifier type; they now answer 400 (guard in `app.js`, plus a check in `submitCompletion`). 262 tests pass.
