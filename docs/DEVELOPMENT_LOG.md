# Givana development log

## Phase A: safety baseline and accounting foundation (15 Nov 2026)

**Completed and verified (163 tests pass on SQLite; not run on PostgreSQL)**
- S1: corrected `.env.example` (it listed a variable the server does not read); refreshed PostgreSQL migration notes; release gates for purchased points, giving payouts, referral bonus and campaigns (enforced in production); decision log.
- S2: account registry (13 seeded ledger accounts, fail-closed), locked-balance rows with overdraft refusal, immutable finance transaction headers (type, source, destination, amount), bank accounts (last 4 digits only), home bank per ledger account, versioned and audited rate rules with owner invariants (registration 100% Standard, commission 50/50, 1 point = 1 ETB), admin routes, extra reconcile checks.

**Files changed:** `src/foundation.js` (new), `src/engine.js` (posting path, reconcile, one config key), `src/purchases.js` (release gate), `src/app.js` (routes, error codes), `test/foundation.test.js` (new, 11 tests), `package.json`, `db/postgres/001_schema.sql` (regenerated: 58 tables, 47 triggers, 14 indexes), `.env.example`, `docs/*`.

**Database changes (additive only):** bank_accounts, ledger_accounts, ledger_balances, finance_transactions, allocation_rules, rule_approvals, rate_change_log, release_gates, index ix_ledger_event. No existing table altered; no posted row touched. Existing ledger rows are backfilled into headers and balances on start (tested).

**Known issues and limits**
- (Resolved in S4, below.) Registration now follows the versioned rule.
- Purchased Points module is the earlier version (fee to Standard); it stays disabled and is rebuilt in S11.
- PostgreSQL adapter (S3) blocked: no PostgreSQL server or driver available here.
- No real payment provider integrated; only the sandbox adapter.

**External dependencies:** PostgreSQL 15+ instance and `pg` driver; payment-provider merchant accounts and credentials (Chapa, Telebirr, PayPal, cards); bank accounts and statements for reconciliation; email provider.

**Next:** S4 (registration and monthly corrections reading the rule versions), S5 provider fees, S6 FX, then S7 referral funding.

## Step S4: registration and monthly corrections (15 Nov 2026)

**Completed and verified (166 tests pass on SQLite)**
- The engine reads the **versioned rule in force at verification time**: registration 100% Standard with no points and no reserve share; monthly 70% Standard, 25% A-F pool, 5% Referral Reserve. Registration and monthly payments are separate payments with separate finance transaction types (`REGISTRATION_FEE`, `MONTHLY_CONTRIBUTION`; also `SPONSOR_FEE`, `SUPPORT_PAYMENT`, `HELP_DONATION`).
- Legacy registration rule (90/10, 10 points) kept as history (version 1); the owner rule is version 2, effective after any earlier registration payment in an older database.
- Retired config keys: `reg_reserve_bps`, `monthly_af_bps`, `monthly_reserve_bps`, `reg_reward_points` (changing them now fails with UNKNOWN_CONFIG; the only way is an approved rule version).

**Tests replaced, not patched:** the tests that encoded the retired registration rule (1, 6, 7, 13, 14, 15, 16, append-only, 17 in finance; R1 in benefits) were rewritten to the new rules. Tests that need spendable points now fund the reserve through a monthly payment and a funded admin grant. Three new tests (S4a to S4c) cover separate payments and types, effective-dated rules, and retired keys.

**Files changed:** `src/engine.js`, `src/foundation.js`, `test/finance.test.js`, `test/benefits.test.js`, `test/foundation.test.js`, `server/README.md`, `web/givana.html` (one explanatory sentence).

**Behaviour changes to know about:** the refund of a registration payment now reverses a pure Standard allocation (refused if Standard has been spent, with the existing REVERSAL_EXCEEDS_BALANCE code). The odd-cent rule of the monthly split is unchanged (Standard takes the remainder, A-F and reserve are rounded down); the owner has not specified it (open question Q24).

**Not done in S4 (needs later steps):** the registration-month monthly payment is a normal monthly payment; linking the two payments into one checkout and activation rule (Q1, Q2) is decided when the frontend checkout is built, defaulting to: registration fee completes registration; the monthly payment for that month may be paid at once and counts for that month's queue.

## Steps S5 and S6: provider fees, settlement records and multi-currency payments (15 Nov 2026)

**Completed and verified (176 tests pass on SQLite)**
- Every verified payment now has an immutable settlement record (provider, reference, gross paid, provider fee, net settlement, time, reconciliation status). Payments from before this step receive a legacy settlement row at start-up.
- Seven approved foreign currencies (USD, EUR, GBP, CNY, AED, CAD, SAR). The booked ETB amount comes only from the provider's rate and/or ETB settlement; nothing is guessed. Original amount, currency, provider rate (exact text), rate time, computed ETB, provider settlement, booked ETB and fee are kept in `fx_exchange_records` (immutable, never recalculated).
- Reconciliation cases: any gap or inconsistency holds the payment (nothing booked), records the evidence, and turns the reconcile report red until Finance records a documented resolution.
- New admin routes: `/admin/reconciliation/cases`, `/admin/reconciliation/resolve`, `/admin/fx-records`, `/admin/payment-settlements`. The sandbox adapter accepts `providerFee`, `settlement` and `fx` so these paths can be exercised without a real provider.

**Tests:** 10 new (X1 to X10): payer-bears-fee, settlement mismatch hold and no duplicate cases, foreign registration end to end, rate-only and settlement-only, all missing/inconsistent/malformed cases, the seven currencies and the 5-unit rule, exact decimal arithmetic, historical rate preservation and immutability, case resolution and roles, legacy backfill.

**Files changed:** `src/fx.js` (new), `src/engine.js`, `src/app.js`, `src/server.js`, `test/payments_fx.test.js` (new), `test/finance.test.js` (one assertion: unsupported currency), `package.json`, `db/postgres/001_schema.sql`, docs.

**Known limits / external dependencies:** no real provider (Chapa, Telebirr, PayPal, cards) is integrated, so real rate and settlement payloads are unverified; each adapter must map its signed payload into the neutral event (`providerFeeMinor`, `settlementMinor`, `fx`). Booking a held payment after Finance resolves it, and matching to bank statements, comes with S16. Point purchases still accept ETB only (rebuilt in S11).

**Next:** S7 referral bonus funding (reserve only, hold or reject policy), then S8 per-beneficiary funds and S9 withdrawals.

## Step S7: referral bonuses funded only from the Referral Reserve (15 Nov 2026)

**Completed and verified (181 tests pass on SQLite)**
- Every referral bonus is a ledger entry `REWARD_RESERVE -> OBLIG_REFERRAL` (finance transaction type `REFERRAL_BONUS`) plus the wallet credit, posted together; the A-F pool can never be touched (a reconcile check proves it).
- No bonus without funds. Shortfall policy per referral policy: HOLD (default; qualified, waiting, paid first-in-first-out when monthly payments refill the reserve) or REJECT (refused and recorded, never retried).
- New reconcile checks: referral obligation equals referral points outstanding; every bonus has a ledger entry; funding only from the reserve.
- Reports: member sees held points; admin report shows reserve, obligation and waiting bonuses.

**Tests:** 5 new (S7a to S7e) covering ledger entry and A-F untouched, HOLD and FIFO release, REJECT, validation/default/idempotency, and two bonuses racing for the last funds. Existing referral tests now fund the reserve first (the old tests assumed unfunded bonuses, which the owner rule forbids).

**Files changed:** `src/referrals.js`, `src/foundation.js` (OBLIG_REFERRAL account, `canPost`), `test/referrals.test.js`, `db/postgres/001_schema.sql` (regenerated), docs.

**Not built (owner input needed):** percentage-rate bonuses (Q4: a rate of what), trigger other than "required monthly contributions" (Q4). Referral points are still not spendable.

**Known limit:** the funds check relies on SQLite's single writer; the PostgreSQL race protection comes with S3 (blocked, no PostgreSQL available here).

**Next:** S8 restricted donation funds per beneficiary, S9 withdrawals/payouts, then the campaign steps.

## Step S8: restricted donation funds per beneficiary (16 Nov 2026)

**Completed and verified (188 tests pass on SQLite)**
- Each approved beneficiary (case, campaign or project) has its own restricted ledger account; verified help donations are booked there with a `HELP_DONATION` finance header. Unknown or unapproved recipients leave the money in the unassigned pool for an Admin decision.
- Balances can never go negative; a refund is refused if the money has already been moved (existing REVERSAL_EXCEEDS_BALANCE path).
- Admin assignment from the unassigned pool and Super Admin reassignment between beneficiaries, each with a reason, idempotency key, audit entry and a distinct transaction type. New reconcile checks: donation money sits only in restricted ledgers; every beneficiary ledger belongs to a known recipient.
- Routes: `GET /admin/beneficiaries/balances`, `POST /admin/beneficiaries/assign`, `POST /admin/beneficiaries/reassign`. Smoke-booted the real server (health and a protected route).

**Tests:** 7 new (B1 to B7): separation per beneficiary, unassigned pool, assignment rules, explicit-authorization reassignment, refund behaviour, overdraft guard and registry flags, concurrent donations and assignments.

**Files changed:** `src/beneficiaries.js` (new), `src/engine.js` (donation destination hook), `src/server.js`, `src/app.js`, `test/beneficiaries.test.js` (new), `package.json`, `db/postgres/001_schema.sql`, `.env.example` (data key format), docs.

**Not built yet:** paying out a beneficiary balance in ETB (S9 withdrawal workflow and payout bank account); until then balances only accumulate.

**Next:** S9 withdrawals and payouts, then S10 campaigns.

## Step S9: withdrawal workflow (16 Nov 2026)

**Completed and verified (198 tests pass on SQLite)**
- Workflow REQUESTED, UNDER_REVIEW, APPROVED, PROCESSING, PAID with REJECTED and CANCELLED, role and stage checks on every step, optimistic status guard, review and approval history (append-only).
- Request form: beneficiary, amount, bank name, holder, account number (encrypted), supporting documents (PDF, JPEG or PNG, up to 5 MB, encrypted files), request date, history.
- Accounting: reserve at approval (beneficiary ledger to WITHDRAWAL_PAYABLE), release on reject or cancel, fee to Standard and net payout recorded at PAID; fee from the versioned WITHDRAWAL_FEE rule (initial 5%).
- Duplicate-payment protection: unique bank reference, one payment per withdrawal, status guard, idempotent replay, concurrency test.
- New reconcile checks: reservations equal approved and processing withdrawals; payout ledger equals paid withdrawals; one exact payment record per paid withdrawal; fee revenue equals fees of paid withdrawals.
- Routes under `/withdrawals/...` (request, document, transition, list, detail, bank-details, quote). Server boot smoke-tested.

**Tests:** 10 new (W1 to W9 including W3b): full flow and accounting, roles and order, payment conditions and duplicates, simultaneous confirmations, funds checks, release on reject or cancel, versioned fee and rounding, sealed bank details and visibility, validation and idempotency, HTTP role enforcement.

**Defect found and fixed during this step:** a rule proposed with the default effective time ("now") could be rejected as "in the past" if the clock advanced a millisecond between two readings; the proposal now uses one clock reading.

**Files changed:** `src/withdrawals.js` (new), `src/foundation.js` (WITHDRAWAL_FEE rule, two ledger accounts, one-time rule-table rebuild for older databases, clock fix), `src/engine.js`, `src/app.js`, `src/server.js`, `tools/lib-schema.js` (now includes the beneficiary and withdrawal modules so the PostgreSQL schema is complete: 66 tables), `test/withdrawals.test.js` (new), docs.

**Known limits:** the one-time rebuild of an older `allocation_rules` table (needed only for databases created before this step) was written but not exercised by a test; no real bank integration exists, so Finance records transfers made outside the system; the payout bank account link is optional and bank-to-bank settlement belongs to a later step.

**Next:** campaigns (S10a sponsor prepaid budgets, S10b challenges and direct support), then the purchased-points rebuild (S11), transfers, Network Points, reconciliation, frontend wiring and the security review.

## Steps S10a and S10b: sponsor campaigns, prepaid budgets and direct beneficiary support (17 Nov 2026)

**Completed and verified (209 tests pass on SQLite)**
- S10a: sponsor funding intents and a verified-payment path (webhook routed by `kind: CAMPAIGN_BUDGET`) that books money to the sponsor's own budget ledger as a liability; provider fee and settlement recorded; any gap held for Finance; sponsor refunds (reserve on request, Finance pays with unique bank reference and reviewed evidence, or rejects and releases).
- S10b: campaigns (draft, submitted, Admin approved or rejected, active, paused, closed) with challenges, whole-point bonuses, modes WALLET, DIRECT_ONLY or CHOICE, optional beneficiary list and dates; participant completions (one per challenge), verification by sponsor or Admin, bonus entitlement drawn only from the campaign allocation; participant choice of wallet (separate CAMPAIGN_BONUS category) or direct support (ETB held in the beneficiary's restricted ledger, a point-transfer record, wallet untouched); closing returns unused budget to the sponsor.
- Controls: row-guarded budget (no unfunded bonus, even under concurrent verification), one entitlement per completion, one use per bonus, related-party and self-allocation checks, target cap, role checks everywhere, append-only point transfers.
- Seven separate records exist as owner D3/D4 asked: funding, completion, entitlement (with choice), point transfer, beneficiary balance (ledger), ETB payout (withdrawal workflow), plus sponsor refund.
- New reconcile checks: bonus obligation equals earned bonuses; campaign wallet obligation equals wallet points; each campaign allocation equals budget minus bonuses minus returned; sponsor money never in Standard or reward pools; every directed bonus has a transfer record; refund reservations equal requested refunds. The money-in check now chains several modules' verified inflow (purchases, campaigns).
- Routes under `/campaigns/...`; the sandbox payment route and the signed webhook route accept `CAMPAIGN_BUDGET`.

**Tests:** 11 new (C1 to C11) including the Abebe example from the owner end to end (sponsor funds, participant subscribes, bonus goes to Organization X, the organization withdraws it, the 5% fee is the only Givana income).

**Files changed:** `src/campaigns.js` (new), `src/foundation.js` (four ledger accounts), `src/engine.js`, `src/giving.js` (campaign transfers count toward a target), `src/purchases.js` (chained inflow), `src/app.js`, `src/server.js`, `tools/lib-schema.js`, `test/campaigns.test.js` (new), `package.json`, `db/postgres/001_schema.sql` (74 tables), docs.

**Not built (owner input or later steps):** campaign service fee (Q29); foreign-currency budgets; what participants may do with campaign wallet points (Q28); expiry of undirected bonuses (Q14); the bank-to-bank movement of cash into the Donation / Beneficiary Payout account (S9a settlement step); a member-facing screen (S17).

**Known limit:** funds checks rely on SQLite's single writer; PostgreSQL race protection depends on S3 (blocked: no server or driver here).

**Next:** S11 purchased-points rebuild (stays disabled), then transfers, Network Points, queue and streaks, settlement and reconciliation, frontend wiring and the security review.

## S12 and security pass 1 (19 Nov 2026)
**S11** purchased points rebuilt (tag `phaseG-s11-v1`): commission from the versioned `POINT_COMMISSION` rule, split 50/50 Reward / Edir & Badge (odd unit to Reward), liability kept separate, nothing to Standard, still disabled. **S12** transfers by 8-digit Member ID (tag `phaseH-s12-v1`): `TRANSFER_FEE` rule 5% rounded up and deducted from the recipient, minimum 20, password re-confirmation, fee held in the Network Point Monthly Income account, disabled by default. **Security pass 1** (tag `phaseI-sec1-v1`): see `docs/SECURITY_REVIEW.md`.
**Skipped for now:** Network Points, queue and streaks: the repository and the specs available in this chat do not define their rules, and no rules are invented. Needed: the Network Points earning/spending rules and the streak rules.
**Next:** settlement and reconciliation, frontend wiring, final security review.

## S13 settlement and bank reconciliation (19 Nov 2026)
Finance-entered bank statements per reconciliation moment (every active bank), compared with the ledger as at that moment; differences open a case, turn the reconcile report red and need a different Admin's documented resolution; recorded bank-to-bank movements (Finance records, a different Admin confirms) closing the "bank-to-bank movement into the Donation / Beneficiary Payout account" item; a settlement position worklist by home bank. New files: `src/bankrecon.js`, `test/bankrecon.test.js` (8 tests), `test/security.test.js` S5. **Bug found and fixed while wiring it:** the S12 transfers table was named `point_transfers`, which the campaigns module already uses, so the real server would have failed at start-up; renamed `member_point_transfers`, and a test now loads every module on one database. The real server entry point was started and the new routes answered. 233 tests pass on SQLite.
**Known limits:** no real bank feed, so statements are typed in by Finance; no automatic matching of single bank lines; provider settlement timing (T+n) appears as a difference until explained; PostgreSQL still not exercised.
**Next:** frontend wiring (S17), then the final security review. Network Points, queue and streaks wait for their rules.

## S17 (part 1) frontend wiring for S11 to S13 (20 Nov 2026)
`web/givana.html` gains two panels, written in the same style as the existing giving panel (shown after the page's own content, through the server connection the page already has; every figure comes from the server, the page calculates nothing):
- **Wallet tab (member):** Member ID, point balances, purchase quote and "Start purchase" (shows a waiting-for-payment notice; points arrive only after a provider confirms), send points by Member ID with fee preview and password confirmation (one idempotency key per attempt, kept for retries, so a double click or a retry never sends twice), recent transfers. Disabled features show plain messages.
- **Admin tab (Finance / Admin):** settlement position by bank, record statements for every bank, reconciliations with a resolve box, record and confirm or reject bank movements. The server decides who may do what; the page shows the server's refusal in plain words.
`server/test/frontend.test.js` (4 tests) extracts the screen code exactly as shipped in the HTML and runs it against the real server over HTTP (purchase quote and intent, transfer with wrong and right password, disabled-feature messages, statements with a difference, resolution and movement confirmation by a different Admin, HTML escaping). It found and fixed one flaw: the browser's lenient date parser accepted "not a time"; the field is now format-checked. 237 tests pass.
**Not done / limits:** no real browser was available, so layout, keyboard and screen-reader behaviour are unchecked; the new text is English only (the page's other screens have five languages); the page still has no real sign-in or registration screens for accounts (it uses a pasted server address and token, as before), no screens yet for referrals, withdrawals, campaigns or beneficiaries beyond what existed, and none for Network Points (rules pending).
**Next:** sign-in, registration and email verification screens against `/auth/*` (the largest remaining frontend gap), then the remaining member and admin screens, then the final security review.

## S14 Sponsor Marketplace sales and Network Points (20 Nov 2026)
Applied the owner's "Confirmed business rules: Network Points, Queue and Streaks" after a written comparison report. **Built:** `src/marketplace.js` (sales from verified events, commission rule, Network Points per level with eligibility, monthly cap, Standard fallback, `OBLIG_NETWORK` funding, reconciliation checks, member and admin read routes), rule types `MARKETPLACE_COMMISSION` and `NETWORK_REWARD`, wallet category `NETWORK` (not transferable or spendable), tables `marketplace_sales` and `network_rewards` (append-only). **Owner answers used:** eligible commission = 10% Givana earns on a sold marketplace product; points rounded per the earlier whole-point rule; an upline's unpaid share is credited to the Standard Account. **Web page:** the browser-side Network reward calculation (which used the full product price and the client clock) was removed together with the admin rate inputs; every Base Points setting, label and posting was removed (the page keeps one line that purges an old saved value); a server-backed Network Points panel was added to the network tab.
**Bugs found while upgrading a database from the previous release, and fixed:** rebuilding the rule table (needed for the new rule types) rewrote other tables' references to a table that was then dropped, and left the rule table without its append-only triggers; the rebuild is now one transaction that keeps references and recreates the triggers; `N10` is a regression test, and a real database created by the previous release was upgraded and reconciled.
**Left as they were (no change without approval):** Queue and A to F capacities, weights 6:5:4:3:2:1 and the 25% pool (already correct); the Edir six-month continuity rule (already in `benefits.js`, not touched); queue results are computed live and stored at reveal, not as an explicit PENDING_REVEAL status, and revealing is an Admin action; the web page's "fixed" per-level reward mode.
**Still PENDING_APPROVAL:** transfers, withdrawals, conversion and expiry of Network Points; refunds of marketplace sales; Network Point Monthly Income (disabled); where Level Reward and Task Points live as wallet categories; automatic reveal on the 1st and the PENDING_REVEAL status.
249 tests pass on SQLite; PostgreSQL still not exercised.

## S17 (part 2) account screens (21 Nov 2026)
Register, verify email, sign in, forgot and reset password, and sign out in `web/givana.html` against the existing `/auth/*` routes; the signed-in session feeds the S17 and S18 panels. Tests F7 and F8 run the shipped code against the real server (register, wrong inputs, unverified sign-in, verify with the emailed code, wrong and right password, using the session, sign out and the server refusing the old token, reset flow with the mailed code, the same answer for unknown addresses, escaping, labels, busy state). 251 tests pass on SQLite.
**Limits:** no real browser was available (layout, keyboard and screen-reader behaviour unchecked); English only; verification and reset codes are typed in because no email service is chosen; no "change password while signed in" or account-deletion screen; the older demo sign-in inside the page is unchanged.
**Next:** the final security review (login throttling, session handling, token exposure in the page, CORS and headers for a real deployment), then the remaining screens.

## Final security review pass 2 (21 Nov 2026)
Generated route-matrix and hostile-body tests over all 120 routes, built on a new shared `src/assemble.js` (the real server and the tests now assemble the application in one place). Fixed: non-object bodies, unbindable fields (400 instead of 500 on eight routes), object and huge amounts in `toMinor`, unbounded transfer point counts, missing hardening headers and connection timeouts. Details and the open list before real money are in `docs/SECURITY_REVIEW.md`. 254 tests pass on SQLite.
**Remaining roadmap:** Network Points spending and withdrawal rules, refunds of marketplace sales, Network Point Monthly Income, explicit PENDING_REVEAL and automatic reveal, remaining member and admin screens (referrals, withdrawals, campaigns, beneficiaries, benefits), translations, PostgreSQL run, real email service. All of these wait for decisions or outside services.

## Unified points wallet (22 Nov 2026)
Applied the owner's decision: one member-facing wallet with a combined total and a breakdown by source, with separate internal accounting preserved. Built `src/unified.js` (read model over the engine `points` table and the wallet categories), the `GET /me/wallet` response, a `TASK` point type with no earning rule, two reconciliation checks, and a rebuilt "Your points wallet" panel in the web page (total, per-source rows with their own rules and what is waiting for approval, merged recent activity with source and type). Tests: `unified.test.js` (3) and updated `frontend.test.js`. 257 tests pass on SQLite.
**Assumptions to confirm (DEV):** the RESERVE source is labelled "Reserve reward points" (contributions and help-request donations); Level reward and Reserve reward points are spendable through the existing shop redemption and nothing else is; every source is marked not withdrawable and its actions without an approved rule are listed as pending; Referral and Campaign points are not transferable (as already approved); Purchased points are transferable by their category flag (the transfer feature itself stays off until a Super Admin enables it).
**Not done:** the page's older demo wallet section (local demo data) is still shown above the server wallet when connected; the shop redemption screen is not part of the wallet panel; translations.

## S20 referral screen and recipient check (22 Nov 2026)
Reviewed which server routes no web screen uses (54 static routes); the member-facing gaps that matter were the referral screen and a safeguard on transfers. **Built:** an "Invite members" panel on the network tab (code, link, copy, the server's totals and statuses, masked identities, whether bonuses are active; the page decides nothing about who qualifies); and a recipient check in the transfer form: "Show fee" also looks the Member ID up (masked identity shown), and Send is blocked until the person shown is the person in the field (also enforced in the page's send function; the server still checks everything). Tests `F9`, `F10` and updated `F1`, `F2`. 259 tests pass on SQLite.
**Already covered, not duplicated:** the Edir six-month continuity counter and rules are shown on the existing Benefits screen in five languages.
**Still without a web screen (server-side only):** withdrawals, beneficiaries, giving allocations, the shop redemption, purchase history, and most Super Admin tools (rules, release gates, staff, reconciliation cases, referral policies, giving rates). **Decisions still needed from the owner** for the unbuilt items listed earlier (Network Points spending and withdrawal, marketplace refunds, Network Point Monthly Income, explicit PENDING_REVEAL and automatic reveal).

## S21 points shop and purchase history screens (22 Nov 2026)
**Server:** `src/shop.js` adds `GET /me/products` (in-stock products only; exact stock and fulfiller are not shown) and `GET /me/redemptions` (own orders with delivery status); `POST /me/redeem` is now members only, rate limited (30 an hour), and needs a product id and an idempotency key of 8 to 80 characters. Spending itself is unchanged (`engine.redeem`: Reserve reward points first, then Level reward points, atomic, idempotent). **Page:** a "Points shop" card on the wallet tab (spendable points from the unified wallet, products, a confirm step that names the price and the order in which points are used, orders with delivery status, point purchase history with "Waiting for payment" for purchases not yet confirmed by a provider). The page keeps one request key per confirmation so a retry or a double click cannot order twice. Tests `F11`, `F12`. 261 tests pass on SQLite.
**Not built:** admin screens for products and fulfilment, cancelling an order, and translations.

## Master business rules and implementation audit (23 Nov 2026)
Read-only audit of every document, decision log, README, rule seed, account registry, release gate, configuration default and the code, plus a measured role-by-route matrix. Produced `GIVANA_MASTER_BUSINESS_RULES_AND_IMPLEMENTATION_STATUS.md` (repository root): confirmed decisions with sources, accounting rules, point types and the Unified Wallet, Queue and Streaks, marketplace and sponsor rules, roles and separation of duties, implemented versus unimplemented features, disabled features and gates, the decisions that are genuinely unresolved, and the roadmap. **No code, database record, balance or switch was changed.** Documentation-only edits: the pointer notes, the reordered `docs/DECISIONS.md` (content preserved), and a correction in `docs/SECURITY_REVIEW.md` (the generated route tests missed the 18 `/campaigns` routes; one hostile body makes `POST /campaigns/completion` answer 500).
**Result of the audit for the owner:** one genuine conflict (where the purchased-points commission goes: 14–15 Nov split versus the 23 Nov "10% to Standard"), one genuinely missing rule that blocks a roadmap item (marketplace refunds), and eight deferred decisions for features that stay off.


## Unified wallet, slice 4a: send and gift from the total (18 Dec 2026)
Built from the 16 Dec direction. `transfers.js`: `category: ALL`, `plan()`, `sendable()`, grouped views; `app.js`: `GET /me/points/send-plan`; page: automatic choice and split display. **Assumption to confirm (DEV, DEC-0W4):** the order Purchased, then Referral bonus, then Network points, and the fee taken from the largest part. **Not done:** shop spending and point donations from the total (need the owner's ledger approval), Level reward and legacy points as sendable, Task Points, translations of the new sentence, a PostgreSQL run, a page test for the new choice.

## Unified points wallet, slice 4 (18 Dec 2026)
Built from the owner's approved plan (one total; sources as information; one `OBLIG_UNIFIED` liability account; existing balances reported before any move). `pointsflow.js` new; checks of the five older sources adjusted to add swept points; `engine.cancelRedemption` calls a refund hook; `unified.js` shows one total with a "Received" source. **Not done:** donate and shop screens in the page (the server endpoints exist), a bulk-move screen (report only), immediate sweep when points are earned (points are swept when used), Task Points, translations of the new text, a PostgreSQL run of migration 005 and the new tests.

## Task Center T1 (19 Dec 2026)
Built from the owner's Task Points specification and approval of the T1 plan. Reused the sponsor prepaid budget (campaign funding), the evidence vault and the unified wallet; new module `tasks.js`, migration 006. **Assumptions (DEC-0W8):** two-person approval (creator cannot approve), a daily Task Points limit per member that must be set before anything goes live, unspent activity budget returns to the sponsor's prepaid budget, Admin and Super Admin review evidence, and Task Points have no fee beyond what each action already charges. **Not done:** T2 to T6 (see CHANGELOG), screens, real-time notifications, a sponsor identity verification screen (sponsors are the existing campaign sponsors).

## Task Center T6 (19 Dec 2026)
Member, admin and sponsor screens in `web/givana.html` (block "Task Center (T6)"), strings in all five languages (`Object.assign(DICT.xx, ...)`). Tested by evaluating the block with stubs (escaping, forms, role-dependent buttons, tab rules, key parity of the five languages). **Not verified in a browser.** **Not done:** draft editing screen, T2 to T5 content types, notifications.

## Task Center T2 to T5 (20 Dec 2026)
New `src/taskcontent.js` (pure validation, grading, public views), `src/taskplay.js` (attempts, certificates, progress), community distribution in `src/tasks.js`, migration 007, screens and strings in `web/givana.html`. **Assumptions to confirm (DEC-0W9):** community pool shares bypass the member daily limit; at most 3 evidence files, 5 MB each; quiz attempts per day default 3 (games 5, ads 1); certificates are one per member and activity; level = 1 + games passed / 5; achievements are derived, not stored. **Not done:** see the CHANGELOG entry of 20 Dec.
