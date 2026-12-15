# Givana finance server

> **Authoritative business rules and implementation status:** `GIVANA_MASTER_BUSINESS_RULES_AND_IMPLEMENTATION_STATUS.md` in the repository root. Check it before asking for a decision.

Authoritative, server-side accounting for Givana: allocations, the two accounts, the A–F pool,
the Participation Reserve, the points ledger, redemptions, reversals and reconciliation.
The browser app only *displays* what this server returns; it never decides money.

Stack: Node 22.5+ (no npm dependencies), SQLite via `node:sqlite`, plain `http`.
SQLite is fine for one instance with a persistent disk (e.g. Fly.io volume, Railway, Render disk).
The schema is portable SQL; move to managed PostgreSQL before running several instances.

## Run
    npm test                                   # 25 tests
    GIVANA_TOKEN_SECRET=... GIVANA_WEBHOOK_SECRET_SANDBOX=... npm start

Env: GIVANA_TOKEN_SECRET (required), GIVANA_WEBHOOK_SECRET_<PROVIDER>, GIVANA_DB (path), GIVANA_ENV (`sandbox`|`production`),
GIVANA_CORS_ORIGIN (the exact origin of the Givana web app), PORT.

## Accounting model (double entry, integer cents, ETB)
| Event | Standard | A–F pool | Reserve |
|---|---|---|---|
| Registration fee F (one-time, no points) | 100% | – | – |
| Monthly contribution M (separate payment, incl. the registration month) | M − 25% − 5% (70%) | 25% of M | 5% of M (Referral Reserve) |
| Sponsor income / support | 100% | – | – |
| Help-request donation | held in HELP_REQUEST_FUNDS (not Standard income) | – | – |

Rounding: A–F and Reserve are floored; Standard takes the remainder, so no cent is created or lost.
Ledger, points and audit tables are append-only (database triggers). Corrections are reversing entries.

Points: 1 point = 1 ETB. Every point is funded when issued (money moves Pool → Obligation) and keeps its source (AF or RESERVE).
Reserve rewards were REMOVED in Dec 2026 (not an approved category): nothing can issue Reserve-funded points, old PENDING rows are left untouched, and points already issued stay as a read-only legacy balance until the owner decides how to treat them.

A–F month: queue = first verified monthly payment per member, ordered by server verification time (ms).
Levels A 1–10, B 11–110, C 111–1,110, D 1,111–11,110, E 11,111–111,110, F 111,111+. Weights 6/5/4/3/2/1.
Reveal is refused before 00:00 UTC on the 1st of the next month. Budget = that month's 25% plus any carried-forward remainder.
Each level's reward = floor(budget × weight ÷ total weight) in whole points; the remainder stays in the pool.

## Decisions applied (from the product owner)
1. (Changed 14 Nov 2026) Registration is 100% Standard and gives no points; it is recorded separately from the monthly contribution. The earlier 90/10 split and 10-point reward are retired and kept only as legacy rule history.
2. The 5% reserve is the Referral Reserve Fund; the Referral Reserve funds referral bonuses only and no member points can be issued from it.
3. FIXED reward mode retired; only the 25% pool. Levels, boundaries, weights and monthly reveal kept.
4. Members can still give points to help requests; verified money donations also earn 1 point per completed 100 ETB (250 ETB = 2), funded by the Reserve.
5. A–F rounding remainder stays in the A–F pool and carries forward.

## Needs approval / still open before production
- Policy sign-off: in `production` mode the server refuses all payments until a SUPER_ADMIN calls `approvePolicy` with the approver's name.
- Where donated money for help requests is booked (currently HELP_REQUEST_FUNDS, separate from Standard).
- Redemption spend order across point sources (currently Reserve-funded points first, then A–F).
- Multi-currency: only ETB payments are allocated; USD/USDT need an approved FX/conversion policy.
- One queue place per member per month (the first verified monthly payment); extra payments count as money only.
- Refunds after points were spent are refused if they would overspend a pool; resolve by an authorized adjustment.
- The old per-member base-points idea no longer exists: it was permanently deleted (20 Nov 2026) and replaced by the A to F weighting 6:5:4:3:2:1. The web page no longer has it.
- Web app weights were A100/B20/C3/D1/E1/F1 before; defaults now 6/5/4/3/2/1 per the specification.

## Not done yet (honest status)
- Real payment providers: Chapa, Telebirr, Stripe, PayPal, USDT need merchant credentials and one adapter each in `src/server.js` / `src/auth.js` using the provider's official verification. Only a SANDBOX provider exists.
- Authentication: this server verifies signed tokens; it does not issue them. Your sign-in service must mint them (role + member id).
- The web app's wallet, campaigns, referrals, rewards marketplace and sponsor screens still use their simulated in-browser data. Only the Admin "Finance server" panel and the A–F settings are connected/changed.
- Profile, campaign and referral rewards are not yet routed through `requestReward` (amounts must be read from the existing rules).
- Backups, monitoring, rate limiting, TLS (terminate at the host) and a security review.

---

# Member Benefits, Edir and Honor Badges (added)

Everything below lives in the same server and reuses the same verified `payments` and `ledger` tables. There is no second payment ledger.

## Files
- `src/benefits.js` contribution continuity, family registry, Edir claims, death records, account status, honor badges, roles/permissions, policies.
- `src/privacy.js` field-level AES-256-GCM encryption and private evidence storage.
- `src/app.js` HTTP layer (routes below). `src/server.js` starts it.
- `tools/mint-token.js` sandbox helper to mint a signed access token for testing the web app.
- `test/benefits.test.js` 47 tests; `test/finance.test.js` 25 tests. `npm test` runs all 72.

## Contribution continuity (the single counter used by Edir and badges)
- Billing period = calendar month in the configured offset (default UTC+3, Africa/Addis_Ababa). Server timestamps only.
- The counter starts at the member's first verified monthly contribution, on that payment's own month.
- A period closes at the end of day 10 of the following month. A payment in days 1-10 counts for the previous month if that month has no qualifying payment yet; otherwise for the current month.
- At closing, a period with no qualifying payment is `MISSED`: counter -1, never below 0. A later payment never turns a missed period into a counted one; it counts for its own month. Late payments stay in the financial ledger.
- One decision per member and period (idempotent); duplicate webhooks and second payments in a period never count twice.
- Verified monthly contributions are non-refundable (`CONTRIBUTION_NON_REFUNDABLE`). Exceptions use an audited correction: an Admin proposes, a *different* Super Admin approves, history is appended.
- Kept separate: current counter, lifetime verified contributions, membership start date, payment history.

## Edir
- Eligible when: registered at least 6 months, counter at least 6, family registry submitted and verified, deceased person is the member or a verified family member, death and relationship verified. Both the 6-month age and the 6-month counter are checked at the date of death.
- Family limit 5 (Super Admin can change it; exceptions per member are audited). Pending requests count; deceased records do not. The limit is checked on the server at submission and at approval.
- Claim steps and who does them: member submits (or the designated heir / an Admin for a member's death) -> **Edir Officer** verifies death evidence and relationship -> a **different Admin** approves or rejects -> `PAYMENT_PENDING` -> **Finance** confirms the real payment (reference + confirmation evidence) -> Admin closes (`MISSION_ACCOMPLISHED`). Statuses: SUBMITTED, UNDER_REVIEW, APPROVED, REJECTED, PAYMENT_PENDING, PAID, CLOSED.
- Amounts (ETB 10,000 / 6,000 / 3,000) are versioned policy values. The approved claim stores the amount and policy version. Funding comes only from the Standard Account; a claim stays `PAYMENT_PENDING` when funds are short. One disbursement per claim (database constraint).
- Beneficiary when the member dies: the designated, verified, living family member; otherwise a Super Admin must record a beneficiary decision. Wallet transfer of ETB is not enabled; payments are recorded as bank, cash or mobile money.
- Deceased family records are locked and never deleted. A deceased member's account becomes `DEACTIVATED_DECEASED` (Admin only, after a verified death report). Inactivity (counter 0 for 36 months) can be deactivated by an Admin; reactivation is Admin-only with a reason. Both keep all records.

## Honor badges
- White 12, Red 36, Yellow 96, Green 180, Golden 300 months of continuity. Thresholds are necessary, never automatic: every badge needs an application and a reviewer other than the applicant. Evidence is required for achievements; achievements must be verified by a reviewer.
- White/Red/Yellow: continuity AND any one listed achievement (blood donations counted in their window). Green keeps the stated OR: 180 months OR 28 verified blood donations in 15 years. Golden is `REQUIRES_POLICY_CONFIRMATION` until a Super Admin enters the organization's formally approved rule.
- Awards are recognition only: no ledger entry, points or wallet credit is created.

## Roles (token `role`)
MEMBER, SPONSOR, EDIR_OFFICER, HONOR_REVIEWER, FINANCE, ADMIN, SUPER_ADMIN, SYSTEM. Super Admin cannot confirm payments. Separation of duties is enforced by user id on every step.

## Endpoints (all authorized from the signed token)
Member: `GET /me/benefits/overview`, `/me/continuity`, `/me/family`, `/me/claims`, `/me/achievements`, `/me/badges`; `POST /me/family/registry`, `/me/family/additions`, `/me/family/beneficiary`, `/me/death-reports`, `/me/claims`, `/me/achievements`, `/me/badges/apply`; `POST /evidence`, `GET /evidence/:id`.
Staff: `/edir/queues`, `/edir/claims/:id/{verify,approve,reject,beneficiary-exception,pay,close}`, `/edir/funding/:id`, `/edir/family-records/:id/verify`, `/edir/family-additions/:id/decide`, `/edir/deaths/:id/verify`, `/edir/members/:id/{deactivate-deceased,deactivate-inactive,reactivate}`, `/honor/queues`, `/honor/achievements/:id/review`, `/honor/applications/:id/decide`.
Policy: `GET/POST /admin/policies`, `POST /admin/policies/golden`, `/admin/family-exception`, `/admin/continuity-corrections`. Public: `GET /public/policy`. System: `POST /system/close-due` (run daily), `/system/register-member`.

## Environment variables
`GIVANA_TOKEN_SECRET` (required), `GIVANA_DATA_KEY` (32 bytes, base64; **required in production**; losing it makes encrypted records unreadable), `GIVANA_STORAGE_DIR` (private evidence folder or mounted volume), `GIVANA_DB`, `GIVANA_ENV`, `GIVANA_CORS_ORIGIN`, `GIVANA_WEBHOOK_SECRET_<PROVIDER>`, `PORT`.

## Deploy, back up, roll back
1. Create a data key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` and keep it in your host's secret store (not in the repo).
2. Run with `GIVANA_ENV=production`; mount persistent storage for `GIVANA_DB` and `GIVANA_STORAGE_DIR`; terminate TLS at the host; set `GIVANA_CORS_ORIGIN` to the web app's exact origin.
3. Schedule `POST /system/close-due` daily with a SYSTEM token. Your sign-in service must issue member/staff tokens and call `/system/register-member` at registration.
4. Back up the database file and the evidence folder together, plus the data key separately. Restore = stop, restore both, start. Migrations are additive (`CREATE TABLE IF NOT EXISTS`); to roll back the feature, restore the pre-upgrade backup. Nothing existing is altered or deleted.

## Still needs people and decisions before production
- Legal review: whether Edir payouts fall under association or insurance rules, beneficiary and inheritance rules, and data-protection obligations. No compliance is claimed.
- Move from SQLite to managed PostgreSQL, add object storage with malware scanning, rate limiting, monitoring and a tested restore drill.
- Real payment providers still need merchant credentials and adapters (see the earlier section).
- Golden Badge rule, the evidence checklist per claim type, the retention period for family/death records, and who may be a heir reporter are organizational policy decisions.

---

# 30% Mandatory Giving (added, OFF by default)

Same server, same ledger (`src/giving.js`, `test/giving.test.js` 30 tests; `npm test` runs all 102). No second ledger.
Nothing changes until a SUPER_ADMIN sets `giving_rule_enabled=true`, records `POST /admin/giving/approve-rate` (1 point = 1 ETB) and, separately, `giving_payouts_enabled=true`. Past months are never touched: only reveals made after enabling create pending rewards.

## Flow
1. Reveal (rule ON): pool -> `OBLIG_AF` as before, but the member's reward is a `PENDING_DECISION` row (`giving_decisions`). Not spendable, never expires, keeps billing month and reward ref (`af:<period>:<member>`).
2. Member previews (`GET /me/giving/:id/preview`): reward, previous balance, `giving = floor(reward*30/100)`, retained = reward - giving, eligible recipients.
3. Member confirms (`POST /me/giving/:id/confirm`, `idemKey`, `allocations:[{recipientId,points}]`, optional `allowPartial`): one DB transaction. Each allocation moves `OBLIG_AF -> GIVING_PAYABLE` (ETB support obligation, funded by the Reward Account) with a unique `GVA-...` reference. The 70% is released as spendable AF points once, only when the whole 30% is assigned. A recipient with less remaining target gets only the remainder; the rest stays pending for another recipient.
4. Finance records the real payment (`POST /admin/giving/allocations/:id/pay`): `GIVING_PAYABLE -> GIVING_PAID`. Only FINANCE/ADMIN, never Super Admin, never whoever submitted or approved the recipient; method, unique reference, evidence, date and exact amount are required.
5. Adjustments: `POST /admin/giving/adjustments` (Admin) then approve by a different Super Admin. Original rows are kept; a reversing ledger entry links to them. A paid allocation cannot be reversed this way. No refund feature exists.

## Eligibility and fraud rules (server-side)
Recipients (`giving_recipients`) come from Givana, Government or NGO and must be APPROVED by someone other than the submitter. Bank accounts are stored only as HMAC hashes. A recipient sharing a bank hash with any member is flagged and needs a documented review to approve. A member cannot allocate to their own request, to a recipient with their bank hash, or to one whose owner shares their bank hash. Members must register a bank account first (`POST /me/giving/bank`).

## Configuration
`giving_rule_enabled`, `giving_rate_approved_by`, `giving_payouts_enabled` (via `/admin/config`, Super Admin). Rate constant: `RATE_MINOR_PER_POINT = 100` in `src/giving.js` (1 point = 1 ETB); any other rate needs a new approval and a code change.

## Reconciliation additions
`/admin/reconcile` now also checks: pending decisions counted in `OBLIG_AF`, `GIVING_PAYABLE`/`GIVING_PAID` vs allocations, 30% floor, one-time 70% release, and no campaign funded beyond its verified target.

## Not done / needs people
- The web app still shows demo wallet screens; its confirm screen must call these endpoints (not built here).
- Real payout channels, bank-letter verification process and a security review.
- Adjustment of an already PAID allocation needs a recovery policy.
- Run `/admin/reconcile` and a restore drill before turning `giving_payouts_enabled` on.

## Accounts and Member ID (`accounts-v1`)
Real sign-in is built in (`src/accounts.js`): email + password (scrypt), email verification, sessions, password reset, lockout (5 failed attempts = 15 minutes), password re-confirmation for sensitive actions, and a unique 8-digit Member ID. The older signed-token path still works for sandbox tools; session tokens are accepted alongside it.

| Endpoint | Who | Notes |
|---|---|---|
| `POST /auth/register` `{email,password}` | public | always answers the same, so emails cannot be enumerated |
| `POST /auth/verify-email` `{token}` | public | link valid 24 h, single use |
| `POST /auth/login` `{email,password}` | public | returns `{token,expiresMs,role,member}`; session 12 h |
| `POST /auth/logout` | signed in | revokes the session |
| `POST /auth/forgot-password`, `POST /auth/reset-password` | public | link valid 1 h, single use; reset signs out every device |
| `GET /me/member-id` | member | own 8-digit ID |
| `POST /members/lookup` `{memberNo}` | member | masked identity only; never yourself; 20/min |
| `POST /system/backfill-member-ids` | Super Admin | assigns IDs to members created earlier; safe to repeat |
| `POST /admin/staff` `{email,password,role}` | Super Admin | never creates a Super Admin |

First Super Admin: `GIVANA_BOOTSTRAP_EMAIL=... GIVANA_BOOTSTRAP_PASSWORD=... node tools/create-super-admin.js` (refuses if one exists).
Environment: `GIVANA_PW_PEPPER` (optional server secret mixed into password hashing; changing it later invalidates all passwords), plus the existing `GIVANA_TOKEN_SECRET`, `GIVANA_DATA_KEY`.
**Email delivery is not connected.** In `sandbox` the verification and reset tokens are returned in the response (`devToken`) so you can test. In `production` the server refuses to start until a mailer is supplied (`attachAccounts(..., { mailer })`, a function that sends the email through your provider).
Limits to know: the rate limiter is in memory (per process); the Member ID's digits-only rule is enforced by the generator and an 8-character CHECK, not by a digits CHECK (kept portable between SQLite and PostgreSQL).

## Referrals and the point wallet (`referrals-v1`)
Every member gets a random referral code and link (`/register?ref=CODE`, set `GIVANA_PUBLIC_URL`). Registering through a link records the referrer (one referrer per member, forever, enforced by the database). **Bonuses are off**: with no active policy nothing is ever awarded; tracking still works.

Policy workflow: an Admin proposes (`POST /admin/referrals/policies`), a *different* Super Admin approves (`POST /admin/referrals/policies/:id/approve`) or rejects; the proposer cannot approve. A Super Admin can disable bonuses at any time (`POST /admin/referrals/disable`). Policy fields: `bonusPoints` (required, no default), `requiredContributions` (default 1, as in the master prompt), optional `maxQualifiedPerReferrer`, `maxRegistrationsPerReferrerPerDay`, `qualifyWithinDays`. Only contributions made while the policy is active count (no retroactive bonuses).

Award rule: referred member's email verified + the required verified MONTHLY contribution(s) + referrer active and verified + caps not exceeded. Credited once (unique per referral and idempotent key), same transaction as the payment, with the qualifying payment recorded as evidence and an audit entry.

Endpoints: `GET /me/referral` (dashboard), `GET /admin/referrals/report`, `GET|POST /admin/referrals/policies`.

**Point wallet** (`src/wallet.js`): an append-only, category-tagged ledger (`wallet_ledger`, `point_categories`). Referral bonus points are category `REFERRAL_BONUS`: not transferable, **not yet spendable** (no feature spends them), never cash (`cash_redeemable` is locked to 0 by a CHECK). It posts nothing to the money ledger. The older reward points (AF / Reserve) are unchanged and separate.
Known limits: duplicate accounts by one person cannot be detected technically (the qualifying payment must be a real verified contribution; use the caps); if a qualifying payment is reversed after the bonus was awarded, nothing is clawed back automatically (an Admin decision is needed).

## Point transfers (S12, off by default)
`POST /me/points/transfers {toMemberNo, points, password, idemKey}` moves purchased points between members by 8-digit Member ID. The sender must re-type their password (wrong tries count toward lockout), the minimum is 20 points, and only categories flagged transferable can move (today: purchased points only). The fee is the Super Admin's versioned `TRANSFER_FEE` rule (5%), **rounded up** to a whole point and **deducted from the recipient** (master spec, 13 Nov): sending 50 gives the recipient 47 and 3 go to the platform-held Network Point Monthly Income account, which has no payouts. Transfers move wallet points only and never touch the money ledger; the purchased-points liability keeps backing members' points and the held fees (reconciliation checks it). Each transfer is atomic, idempotent on the sender's key, append-only and audited; members see only their own side (Member IDs, never emails). Quote: `GET /points/transfer-quote?points=50`. History: `GET /me/points/transfers`. Super Admin: `POST /admin/transfers/settings {enabled}`; report: `GET /admin/transfers/report`.

## Point purchases (S11 rebuild, off by default)
`POST /me/points/purchase-intents {amount, idemKey}` creates a server-side intent (`PP-...`) that freezes the commission rule version in force. Points are credited only when the signature-checked webhook (or `/sandbox/payment` outside production) delivers a SUCCEEDED, ETB, matching-amount event with `kind: "POINT_PURCHASE"` and `intentRef`.
**Accounting (owner decisions 14-15 Nov):** the buyer gets whole points equal to the non-commission amount (1 point = 1 ETB). That amount is a liability (`OBLIG_PURCHASED`, Reward Account group, never income). The commission comes from the Super Admin's versioned `POINT_COMMISSION` rule (development default 10%) and is split 50% `PURCHASE_COMMISSION_REWARD` / 50% `PURCHASE_COMMISSION_EDIR`, an odd minor unit going to the Reward Account. **Nothing from a purchase is booked to Standard.** The bank account where cash lands, the ledger accounts and the purchase record are kept separate.
Development decision to confirm with the owner: a sub-1-ETB remainder that cannot buy a whole point is part of the commission (it used to stay in Standard).
Super Admin switches it on with `POST /admin/purchases/settings {enabled}`; the commission is changed only through `POST /admin/rules/propose` and `/admin/rules/approve`. Production also needs the `PURCHASED_POINTS` release gate. Quote: `GET /points/purchase-quote?amount=100`. Wallet: `GET /me/wallet`. Report: `GET /admin/purchases/report`. An unused pre-S11 `point_purchases` table is rebuilt automatically; one holding rows is refused (`MIGRATION_REQUIRED`).

## Versioned rules and finance foundation (Phase A)
Registration, monthly split, commission, referral and point value are **versioned rules** (`allocation_rules`), proposed and approved by a Super Admin with a reason, effective from a future time, never edited in place. Each payment uses the rule in force when it was verified. Routes: `GET /admin/rules`, `POST /admin/rules/propose`, `POST /admin/rules/approve`, `GET /admin/finance/accounts`, `GET|POST /admin/finance/bank-accounts`, `GET /admin/release-gates`. Every ledger account is registered, non-negative accounts cannot be overdrawn, every posting has an immutable header, and production refuses to enable purchased points or giving payouts until a release checklist is approved.

## Security settings (production)
`GIVANA_ALLOW_LEGACY_TOKENS=1` re-enables hand-minted tokens (not recommended); `GIVANA_TRUST_PROXY=1` takes the client address from the right-most `X-Forwarded-For` entry when the server sits behind exactly one trusted proxy. The sandbox provider is not registered in production. See `docs/SECURITY_REVIEW.md`.

## Bank settlement and reconciliation (S13)
The software holds no bank credentials and moves no real money. **Finance** enters what the bank statements say and what cash was moved between the organisation's own bank accounts; the system checks it against the ledger.
- `POST /admin/bank-reconciliations {asOf, statements:[{bank, balance, reference}], note, idemKey}` (Finance): one statement for EVERY active bank account as at one moment. The total is compared with the money the ledger held at that moment (every ledger account except paid-out ones and the EXTERNAL counter). A difference opens a case, turns `/admin/reconcile` red, and needs `POST /admin/bank-reconciliations/:id/resolve {note}` by a different Admin or Super Admin with a documented note of at least 20 characters. Records are never edited or deleted.
- `POST /admin/bank-movements {fromBank, toBank, amount, bankReference, idemKey}` (Finance) records cash moved between bank accounts (for example Collection to Donation payout); `POST /admin/bank-movements/:id/confirm|reject {note}` by a different Admin. Movements post nothing to the ledger.
- `GET /admin/settlement/position`: per bank, what its home-banked ledger accounts should hold versus the latest statement plus confirmed movements since: the worklist for the next movement. Money in accounts with no home bank is reported as unassigned, never dropped.
Assumptions to confirm: PAID_OUT accounts are treated as money that has left the banks; provider payments not yet settled into the bank show up as a difference until Finance explains them; all statements are entered together.

## Web screens added in S17 (part 1)
`web/givana.html` shows a Points and transfers panel on the wallet tab and a Bank settlement panel on the admin tab. They use the server address and token the page already asks for. `test/frontend.test.js` runs the shipped screen code against the real server. English only for now; no real browser testing yet.

## Sponsor Marketplace sales and Network Points (S14, off by default)
Owner decisions of 20 Nov 2026. A sale is recorded only from a backend-verified, SUCCEEDED, ETB payment event with `kind: "MARKETPLACE_SALE"` (`member` = the buyer, `sponsor`, `productRef`, `amountMinor` = the product price), through `/webhooks/:provider` or, outside production, `/sandbox/payment`. Nothing is recorded unless the product is sold; repeated events (same provider reference) are ignored; refunds and reversals are PENDING_APPROVAL and refused.
- **Commission:** the versioned `MARKETPLACE_COMMISSION` rule (10%). Only the commission enters the books (EXTERNAL to Standard and the Network liability); the product price never does.
- **Network Points:** only from that commission, never from the price, registration fees or membership fees. The versioned `NETWORK_REWARD` rule: level 1 / 2 / 3 = the buyer's referrer chain (qualified referrals only) at 5% / 3% / 1% of the commission, a monthly cap of 5,000 points per member (calendar month, UTC). Points are whole (1 point = 1 ETB, rounded down).
- **Eligibility:** the upline member must have a server-verified monthly contribution payment for the month of the sale, made at or before the sale. This is separate from the Edir six-month continuity rule.
- **Not credited to a member:** no upline, upline not eligible, cap reached, or a share under 1 point. That share goes to Givana's Standard Account (owner decision), recorded per level with its reason in `network_rewards`.
- **Accounting:** credited points are funded from the commission into `OBLIG_NETWORK` (liability, never income); reconciliation checks that Network Points x 100 equal it, each sale adds up, the cap holds, and Network Points are never transferable or spendable. Network Points are their own wallet category (`NETWORK`): transfers, withdrawals, conversion, spending and expiry are PENDING_APPROVAL and off. Network Point Monthly Income stays disabled.
- **Routes:** `GET /me/network` (own points, cap, recent rewards, never who bought what), `GET /admin/marketplace/report`, `POST /admin/marketplace/settings {enabled}` (Super Admin). Rates and the cap are changed only through the versioned rules (`/admin/rules/propose` and `/approve`).
- **Development defaults awaiting your confirmation:** qualified referrals form the level chain; eligibility is checked at the sale time; a cap-limited or sub-point remainder goes to Standard; the remaining 91% of the commission goes to Standard.

## Account screens in the web page (S17 part 2)
`web/givana.html` now has a "Server account" card (shown on the wallet, network and admin tabs): create an account, enter the verification code from the email, sign in, forgot password and reset with the emailed code, sign out. It uses `/auth/register`, `/auth/verify-email`, `/auth/login`, `/auth/forgot-password`, `/auth/reset-password` and `/auth/logout`. The password is sent once and never kept in the page (the fields are cleared after every attempt); the session token is held in memory only, so reloading the page signs the person out. Registration and password-reset answers are the same whether or not an address exists. After sign-in the Points, Network Points and bank panels load with the real session. The verification and reset codes are typed in: the email wording and link format belong to the email service, which is not chosen yet (the server only hands the code to the configured mailer).

## Assembly
`src/assemble.js` builds the whole application (engine, every module, provider adapters, HTTP server) from one options object; `src/server.js` only reads the environment and listens. Tests use the same function, so they exercise exactly what runs in production.

## Unified points wallet (owner decision, 22 Nov 2026)
`GET /me/wallet` is the one member-facing wallet: a combined `total`, `spendableNow` (only sources whose own rules allow spending), a breakdown by `sources` (Level reward, Reserve reward, Purchased, Referral bonus, Campaign bonus, Network, Task) and a merged `recent` activity list in which every row names its original source and transaction type. Optional `?source=CODE` narrows the history (never the balances) and `?limit=1..100`. It is a read model in `src/unified.js`: nothing is merged in the accounting. Level reward and Reserve reward points stay in the engine `points` table; every other type keeps its own wallet category, ledger rows, rules and money accounts. Each source states what its own approved rules allow (`spendable`, `transferable`, `withdrawable`) and lists actions with no approved rule as `pendingApproval`; Task points exist as a type with no earning rule (`PENDING_APPROVAL`). References that could name a sale or another person are never returned. Reconciliation checks that every point type appears with its own label and that the per-source totals equal the separate ledgers. The older `balances` field is kept.

## Points shop (member side)
`GET /me/products`, `GET /me/redemptions`, `POST /me/redeem {productId, idemKey}` (members only). The shop spends only Level reward points (and any legacy balance from the removed Reserve category) (Reserve first), as before; no other point type can be spent until its rules are approved.
