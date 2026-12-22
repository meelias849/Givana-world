# GIVANA — MASTER BUSINESS RULES AND IMPLEMENTATION STATUS

**Version 1.0 · 23 November 2026 · code state: tag `phaseQ-s21-v1` · 261 automated tests pass on SQLite (never run on PostgreSQL)**

This is the single authoritative record of what the owner has decided, what has been built, and what is genuinely still open. It was produced by an audit of every document, decision log, development log, README, rule seed and the code itself. **The audit changed no code, no database record, no balance and activated no disabled feature.**

## 0. How to use this document

1. **Before asking the owner anything, look here.** If a rule is in section 1, it is decided and is not to be asked again.
2. **An unimplemented feature is not an undecided rule.** Section 7 says what is built; section 9 lists only rules that are genuinely missing or in conflict.
3. **Rule status words**
   - **CONFIRMED** – explicit owner decision (message, specification or confirmed-rules document).
   - **DEV-DEFAULT** – a default chosen during development so work could continue without asking; it stays in force unless the owner objects. It is not a question.
   - **PENDING_APPROVAL** – deliberately not decided; the feature stays off (the owner's own instruction: do not invent).
   - **CONFLICT** – two owner statements disagree (section 9, U1).
4. **Implementation status words:** IMPLEMENTED (server and tests; web where stated), PARTIAL, NOT IMPLEMENTED.
5. **Priority for conflicts** (owner instruction, `docs/DECISIONS.md`): (1) the latest explicit owner decision, (2) approved financial and business rules, (3) approved architecture, (4) roadmap, (5) engineering practice, (6) professional judgment.
6. **Working rules the owner set:** do not invent business rules; ask instead of assuming only where a rule is genuinely missing; verified payments only; no real-money activation before security, calculation and ledger-reconciliation tests pass; no deleting, resetting or migrating data without explicit approval; each phase ends with a report of files changed, tests run and what remains; never claim tests passed unless they were run. Since 15 Nov the owner gave **full autonomous development authorization**: continue the approved roadmap in order, decide ordinary conflicts by the priority above, record decisions, never make real transfers, expose secrets or activate real-money collection or purchased points early.
7. **Sources reviewed** are listed in Appendix B. Delivery history (tags) is Appendix E.

---

## 1. Confirmed business decisions

### 1.1 Membership and money in

| ID | Decision | Source | Status |
|---|---|---|---|
| B-01 | **Registration fee:** one-time, ETB 100 or exactly 5 units of any of the seven foreign currencies (USD, EUR, GBP, CNY, AED, CAD, SAR). 100% to the Standard Account. Generates **no points, no reward, no queue entry**. | Owner 14 Nov (DEC-001, DEC-016) | CONFIRMED · IMPLEMENTED (rule `REGISTRATION` v2) |
| B-02 | **Monthly contribution** is a separate payment with its own transaction type: **70% Standard, 25% A–F pool (Level Reward Fund), 5% Referral Reserve Fund**. International contributions are exactly 5 units of the chosen currency. | Owner 14–15 Nov (DEC-001) | CONFIRMED · IMPLEMENTED (rule `MONTHLY` v1) |
| B-03 | The member pays the registration-month contribution separately; it is a normal monthly payment and counts for that month's queue. Registration itself never enters the queue. | Owner 14 Nov; DEC-014 | DEV-DEFAULT for checkout details · IMPLEMENTED |
| B-04 | **Money is confirmed only by backend verification** (signed provider event, matching amount and currency). No points, rewards, queue entry or credit before verified payment. The frontend never calculates or decides money. | Owner specs | CONFIRMED · IMPLEMENTED |
| B-05 | **Provider fees:** external provider fees are charged to the payer. The books record the intended amount; gross paid, fee and net settlement are kept on an immutable settlement record. | Owner spec 13 Nov (DEC-018) | CONFIRMED · IMPLEMENTED |
| B-06 | **Foreign currencies:** the ETB amount comes only from the provider's rate and/or ETB settlement; a rate is never guessed. Missing or inconsistent data books nothing and opens a reconciliation case that keeps the reconcile report red until Finance documents a resolution. | Owner spec; DEC-015, DEC-017 | CONFIRMED · IMPLEMENTED |
| B-07 | **Payment methods wanted:** bank transfer, Telebirr, Visa/Mastercard, CBE Birr, Amole, and USDT only if legally permitted. | Owner | CONFIRMED · NOT IMPLEMENTED (no provider integrated; only a sandbox adapter exists) |
| B-08 | Verified contributions are **non-refundable**. Exceptions use an audited correction: an Admin proposes, a **different** Super Admin approves; history is appended. | Owner (Edir/continuity rules) | CONFIRMED · IMPLEMENTED |
| B-09 | In production the server **refuses all payments until a Super Admin records approval of the accounting policy**. | Owner (production safety) | CONFIRMED · IMPLEMENTED |

### 1.2 Points basics

| ID | Decision | Source | Status |
|---|---|---|---|
| B-10 | **1 point = 1 ETB.** Points are whole; ETB amounts have two decimals. This also applies to charitable giving and support allocations. | Owner 15 Nov (DEC-004) | CONFIRMED · IMPLEMENTED (rule `POINT_VALUE`) |
| B-11 | **Base Points are permanently deleted** and replaced by the A–F weighting. Nothing may implement, retain, test or document them as active. | Owner 20 Nov (DEC-0N5) | CONFIRMED · IMPLEMENTED (server never had them; removed from the web page) |
| B-12 | The old registration reward (50, then 10 points) is retired. Only the legacy rule version remains as history. | Owner 14 Nov (DEC-011) | CONFIRMED · IMPLEMENTED |
| B-13 | Rounding in force: A–F remainder stays in the A–F pool and carries forward; the odd cent of a 50/50 split goes to the Reward Account; **transfer fee rounds up**; Network Points round down to whole points. | Owner (A–F, 50/50, transfer fee); DEC-0N4 | CONFIRMED / DEV-DEFAULT where noted in 9B |

### 1.3 Queue and Level Rewards (A–F)

| ID | Decision | Source | Status |
|---|---|---|---|
| B-20 | **FIRST PAY, FIRST LIST.** A member enters a month's queue when the backend verifies that month's contribution. Order is the authoritative server payment timestamp (milliseconds), never a frontend time. One entry per member per month; each month's queue is separate. | Owner 20 Nov | CONFIRMED · IMPLEMENTED |
| B-21 | **Level capacities:** A 10, B 100, C 1,000, D 10,000, E 100,000, F 1,000,000. | Owner | CONFIRMED · IMPLEMENTED |
| B-22 | **Level Reward Fund = 25%** of the monthly contribution, shared by the weights **A:B:C:D:E:F = 6:5:4:3:2:1**. The old FIXED reward mode is retired; only the 25% pool applies. | Owner (earlier sessions, confirmed 20 Nov) | CONFIRMED · IMPLEMENTED on the server · **PARTIAL on the page** (the demo admin text still describes a "Fixed mode") |
| B-23 | Queue results are stored **PENDING_REVEAL** and **revealed automatically on the first day of the following month**. The frontend never calculates or predicts results; the backend is the sole authority. | Owner 20 Nov and 23 Nov | CONFIRMED · **PARTIAL** (see section 4) |
| B-24 | **Level Reward Points** are the points a member earns from this queue. They are subject to the Mandatory Giving rule (1.4) and spend through the points shop. | Owner | CONFIRMED · IMPLEMENTED |

### 1.4 30% Mandatory Giving (off by default)

| ID | Decision | Source | Status |
|---|---|---|---|
| B-30 | When a member **chooses to accumulate (carry forward)** their newly earned monthly A–F reward, **30% of only that month's new reward** goes to charitable giving and 70% is retained. Never applied to prior balances, contributions, the pool, or base, task, network, purchased or referral points. `giving = floor(reward × 30%)`. | Owner 8–15 Nov (DEC-006) | CONFIRMED · IMPLEMENTED (`src/giving.js`; web panel) |
| B-31 | The monthly reward stays **PENDING_DECISION** until the member decides: no auto-deduction, release or expiry; it keeps the original billing month and reward reference. | Owner | CONFIRMED · IMPLEMENTED |
| B-32 | The member reviews the calculation and picks one or more verified Help Me requests, approved campaigns or approved projects; allocations must total exactly 30% (a smaller remaining target gets only the remainder; the rest stays pending or goes to another recipient). One atomic transaction, unique reference, audit trail, no double deduction, recorded in the existing Finance Ledger. | Owner | CONFIRMED · IMPLEMENTED |
| B-33 | The recipient receives **ETB support, not wallet points**, paid directly to the selected beneficiary from the Reward Account; surrendered points, ETB obligation and verified ETB payment are recorded separately; never marked PAID until verified (method, unique reference, evidence, date, exact amount). | Owner | CONFIRMED · IMPLEMENTED |
| B-34 | **Approved Projects** are support requests and fundraising projects submitted through Givana, government institutions or NGOs, reviewed and approved before they can receive allocations. | Owner | CONFIRMED · IMPLEMENTED |
| B-35 | **Related-party rule:** the same bank account makes a recipient potentially related to a member; the system detects matching bank details, flags them and requires documented verification. Self-allocation is prohibited server-side (including related ownership and duplicate accounts). | Owner | CONFIRMED · IMPLEMENTED (bank details stored as HMAC hashes) |
| B-36 | Reversals only by a separate authorized adjustment transaction linked to the original (Admin requests, a different Super Admin approves); no refund feature; a PAID allocation cannot be reversed this way. | Owner | CONFIRMED · IMPLEMENTED |
| B-37 | Help-request donations: verified money donations earn **1 point per completed 100 ETB** (250 ETB = 2 points), funded from the Reserve; members may still donate points to help requests. Late payments after a fundraising target are held separately for an Admin decision. | Owner | CONFIRMED · IMPLEMENTED |

### 1.5 Referral program (disabled until configured)

| ID | Decision | Source | Status |
|---|---|---|---|
| B-40 | A referral qualifies after **verified registration plus one qualified monthly contribution**. Referral codes and links, attribution and dashboards exist; **bonuses stay disabled until a policy is formally configured and approved.** | Owner (approved list) | CONFIRMED · IMPLEMENTED |
| B-41 | Bonuses are paid **only from the 5% Referral Reserve Fund**, never from the A–F pool. Super Admin sets the amount and whether a shortfall is held or rejected. Every bonus needs a ledger entry (source, recipient, amount, status) and is never credited without available funds. | Owner 14–15 Nov (DEC-002) | CONFIRMED · IMPLEMENTED (fixed-points amount; default shortfall HOLD, DEC-019) |
| B-42 | Referral points are their own point type: not spendable and not transferable until the owner approves uses. | Owner / DEC-038 | CONFIRMED · IMPLEMENTED |

### 1.6 Purchased Points (disabled)

| ID | Decision | Source | Status |
|---|---|---|---|
| B-50 | **No points are credited before backend payment verification.** A purchase starts as an intent; the verified payment credits whole points. | Owner | CONFIRMED · IMPLEMENTED |
| B-51 | **A purchase creates a separate accounting liability** (`OBLIG_PURCHASED`). The bank account, the ledger account and the liability record are kept distinct. Purchased Points are tracked separately from every other point type. | Owner | CONFIRMED · IMPLEMENTED |
| B-52 | The commission rate is **configured by the Super Admin** (default 10%, versioned rule `POINT_COMMISSION`). The buyer receives points equal to the non-commission amount (ETB 100 buys 90 points at 10%). | Owner 8–15 Nov | CONFIRMED · IMPLEMENTED |
| B-53 | The buyer's payment is deposited in the Standard/Collection bank account. | Owner 15 Nov | CONFIRMED · IMPLEMENTED (bank-level record by Finance) |
| B-54 | **Where the commission goes:** see U1 in section 9 (answered 26 Nov: 50/50 confirmed). Built as the 14–15 Nov decision (50% Reward Account / 50% Edir & Badge Account, odd cent to the Reward Account, nothing to Standard). The 23 Nov list says "10% fee allocated to the Standard Account", which is the earlier approved version. | Owner 14–15 Nov vs 23 Nov | **CONFLICT** |
| B-55 | Purchased Points stay **disabled** until the accounting and liability design is reviewed and approved; production also needs the `PURCHASED_POINTS` release gate. | Owner | CONFIRMED · IMPLEMENTED (switch off, gate) |

### 1.7 Point transfers (disabled)

| ID | Decision | Source | Status |
|---|---|---|---|
| B-60 | Transfers go **by 8-digit Member ID** and need **password re-confirmation**. | Owner | CONFIRMED · IMPLEMENTED (web asks for the password, checks the recipient first) |
| B-61 | **Minimum 20 points.** | Owner | CONFIRMED · IMPLEMENTED (rule `TRANSFER_FEE`) |
| B-62 | **Fee 10%, rounded up** (owner decision 16 Dec 2026; was 5%), **deducted from the recipient**, so sending 50 delivers 45 and 5 is the fee. | Owner approved list and spec 13 Nov | CONFIRMED · IMPLEMENTED |
| B-63 | **Transfer fees go 100% to the Edir & Badge Account** (owner decision 16 Dec 2026; before that they were held as points in Network Point Monthly Income, which stays for legacy rows, **no payouts**). | Owner 23 Nov | CONFIRMED · IMPLEMENTED |
| B-64 | **Only Purchased Points are transferable at first.** | Owner | CONFIRMED · IMPLEMENTED |
| B-65 | Transfers stay disabled until a Super Admin enables them. | Owner | CONFIRMED · IMPLEMENTED |

### 1.8 Network Points, Sponsor Marketplace and Network Point Monthly Income

| ID | Decision | Source | Status |
|---|---|---|---|
| B-70 | **Network Points come exclusively from the commission Givana earns when a product is successfully sold through the Sponsor Marketplace.** Never from the full selling price, registration fees or membership contribution fees. No other sources without approval. | Owner 20 Nov | CONFIRMED · IMPLEMENTED |
| B-71 | **Eligible commission = the 10% Givana earns on a sold marketplace product, only when the product is sold.** | Owner 20 Nov (answer 2) | CONFIRMED · IMPLEMENTED (rule `MARKETPLACE_COMMISSION`) |
| B-72 | **Level rewards:** Level 1 = 500 BPS (5%), Level 2 = 300 BPS (3%), Level 3 = 100 BPS (1%) of Givana's commission (900 BPS total). **Monthly cap 5,000 points** per member. | Owner 20 Nov | CONFIRMED · IMPLEMENTED (rule `NETWORK_REWARD`) |
| B-73 | **Eligibility:** the monthly membership contribution must be paid. Kept separate from the Edir six-month requirement. | Owner 20 Nov | CONFIRMED · IMPLEMENTED |
| B-74 | Points are whole, **as previously decided** (1 point = 1 ETB, rounded down). | Owner 20 Nov (answer 3) | CONFIRMED · IMPLEMENTED |
| B-75 | **A level share that is not paid to a member is calculated and credited to Givana income in the Standard Account.** | Owner 20 Nov (answer 5) | CONFIRMED · IMPLEMENTED |
| B-76 | Every eligible sale and commission calculation is traceable; duplicate payment events never reward twice; Network Points must not create unsupported cash liabilities. | Owner 20 Nov | CONFIRMED · IMPLEMENTED |
| B-77 | **Network Point Monthly Income is DISABLED:** no activation, no automatic transfers, no cash distribution, no assumed dates or recipients, until its payment rules and authorization are approved. | Owner 20 and 23 Nov | CONFIRMED · IMPLEMENTED (nothing can pay out) |
| B-78 | Transfers, withdrawals, conversion, expiry and extra redemption methods for Network Points: **PENDING_APPROVAL** (do not invent). | Owner 20 Nov | CONFIRMED as deferred · NOT IMPLEMENTED by design |

### 1.9 Sponsors and campaigns (gated)

| ID | Decision | Source | Status |
|---|---|---|---|
| B-80 | Campaign bonuses are funded **only from the sponsor's prepaid budget** (one ledger per sponsor). Givana never funds a bonus; **unused budget is never Givana income.** Campaign service fees are separate from budgets. | Owner 15 Nov (DEC-005) | CONFIRMED · IMPLEMENTED (server; `CAMPAIGNS` release gate) |
| B-81 | A challenge participant chooses wallet or **direct support** to a verified help seeker or project where the campaign permits (example: the YouTube-follow challenge, 5 points each). Campaign bonuses are a separate point type. Beneficiaries are paid ETB from a designated Donation/Beneficiary Payout bank account, never from the A–F pool. | Owner 14–15 Nov | CONFIRMED · IMPLEMENTED (server only) |
| B-82 | Seven separate records: funding, completion, entitlement, point transfer, beneficiary balance, ETB payout, sponsor refund. | Owner D3/D4 | CONFIRMED · IMPLEMENTED |
| B-83 | Closing a campaign returns unused budget to the sponsor's budget; a cash refund is a separate request that only Finance can pay (unique bank reference and reviewed evidence). | DEC-034 | DEV-DEFAULT (consistent with owner rule) · IMPLEMENTED |

### 1.10 Beneficiary funds and withdrawals

| ID | Decision | Source | Status |
|---|---|---|---|
| B-90 | Each approved beneficiary (case, campaign or project) has its **own restricted ledger**; donation money is never Givana income; unknown or unapproved recipients leave money in an unassigned pool for an Admin decision; moving money between beneficiaries needs a Super Admin and written authorization. | Owner spec; DEC-023..025 | CONFIRMED · IMPLEMENTED |
| B-91 | **Withdrawal workflow:** REQUESTED, UNDER_REVIEW, APPROVED, PROCESSING, PAID, with REJECTED and CANCELLED. Admin reviews and may reject; **Finance** verifies funds and bank details, approves, processes and pays; the Super Admin sets the fee but cannot approve or pay; nobody handles their own request. | Owner spec 3.5; DEC-029 | CONFIRMED · IMPLEMENTED (server only) |
| B-92 | **Withdrawal fee: initial 5%** as a Super Admin versioned rule; the basis is configurable (default: deducted from the request). The fee becomes Standard revenue only when PAID. | Owner (5%); DEC-026..028 | CONFIRMED rate · DEV-DEFAULT basis · IMPLEMENTED |
| B-93 | The software **never moves money**: PAID needs a unique bank reference, reviewed payment evidence, the exact net amount and a valid date. Bank account numbers are encrypted and shown only as the last 4 digits. | Owner; DEC-007, DEC-030, DEC-031 | CONFIRMED · IMPLEMENTED |

### 1.11 Edir, continuity (Streaks) and Honor Badges

| ID | Decision | Source | Status |
|---|---|---|---|
| B-100 | **Edir uses only the existing monthly contribution** (no extra fee). Eligible after **6 months registered**, a **continuity counter of at least 6**, and a **verified family registry** (member, mother, father, spouse, child, sister, brother). Both are checked at the date of death. | Owner | CONFIRMED · IMPLEMENTED |
| B-101 | **Streaks = the six-month Edir service requirement under these Edir rules, nothing more.** It is not a general reward system, generates no points or rewards, and is separate from Network Points eligibility. | Owner 20 Nov | CONFIRMED · IMPLEMENTED as the continuity counter (see section 4) |
| B-102 | **Counter:** +1 per verified monthly payment, −1 per missed month, never below zero. A payment in the **first 10 days** of the next month counts for the previous billing month if it has none; later ones do not. A later payment never turns a missed month into a counted one. | Owner | CONFIRMED · IMPLEMENTED |
| B-103 | **Edir support:** ETB 10,000 for the member, ETB 6,000 for mother, father, spouse or child, ETB 3,000 for sister or brother (all configurable versioned policy values). Family limit starts at 5 (Super Admin sets it). | Owner | CONFIRMED · IMPLEMENTED |
| B-104 | **Process:** an Edir Officer verifies the death evidence, a **different Admin** approves, **Finance** confirms the real payment; the Super Admin cannot confirm payments. **Payouts are funded only from the Standard Account.** One payment per claim. The designated beneficiary is chosen from the registered family. | Owner | CONFIRMED · IMPLEMENTED |
| B-105 | **Honor Badges:** White 12, Red 36, Yellow 96, Green 180, Golden 300 months. Thresholds are necessary, not automatic (application plus a different reviewer; evidence for achievements). Green keeps the OR with 28 blood donations in 15 years. **Golden stays disabled** until the organization confirms its rule. Awards are recognition only (no points or ledger entry). | Owner | CONFIRMED · IMPLEMENTED (Golden `REQUIRES_POLICY_CONFIRMATION`) |

### 1.12 Unified Points Wallet (22 Nov)

| ID | Decision | Source | Status |
|---|---|---|---|
| B-110 | **Every member has ONE Points Wallet** showing all points earned or purchased, a **combined total and a clear breakdown by source**: Network, Purchased, Referral, Task, Level Reward and the other approved types. | Owner 22 Nov (DEC-0W1) | CONFIRMED · IMPLEMENTED (server `GET /me/wallet`; web panel) |
| B-111 | **One wallet does not mean one accounting balance.** Each source keeps its own transaction types, calculation rules, eligibility, ledger and balance; every transaction names its original source. Types are never assumed interchangeable, transferable, withdrawable or equally redeemable. | Owner 22 Nov | CONFIRMED · IMPLEMENTED |
| B-112 | This supersedes any idea of separate visible wallets per point type. | Owner 22 Nov | CONFIRMED |

### 1.13 Platform, languages, security and delivery

| ID | Decision | Source | Status |
|---|---|---|---|
| B-120 | **Supported languages: Amharic, English, French, Spanish and Arabic** (Arabic right-to-left). | Owner | CONFIRMED · PARTIAL (the original page has all five for 282 text keys; the screens added since 17 Nov are English only) |
| B-121 | **Roles:** Member, Sponsor, Charity Partner, Edir Officer, Honor Reviewer, Finance, Admin, Super Admin, System. Separation of duties is enforced by user id on every sensitive step. | Owner | CONFIRMED · IMPLEMENTED (section 6) |
| B-122 | **Member ID:** each member has an 8-digit Member ID. Real accounts (email, password, verification, reset, sessions) exist. | Owner | CONFIRMED · IMPLEMENTED |
| B-123 | **Production target:** managed PostgreSQL and private file storage; real secure web service on managed cloud services; preferred stack if compatible: Next.js, React, TypeScript, Node API, PostgreSQL, Prisma; live streaming via LiveKit Cloud; staged beta (private testing, then 10–20 closed testers, then public only after all checks pass). | Owner | CONFIRMED direction · NOT IMPLEMENTED (current stack is Node and SQLite; no hosting chosen) |
| B-124 | **Live gifts** follow the rules in section 9 (Givana Live, approved 21 Dec 2026); the live backend stays disabled until LiveKit credentials exist AND a Super Admin switches it on. | Owner | CONFIRMED · IMPLEMENTED for private testing (not deployed; see docs/LIVE.md) |
| B-125 | Blog & Media Center (public, five languages, admin management, no fake articles shown as real news) and the Member Benefits section with six categories (Health, Education, Business Discounts, Employment, Edir, Honor Badges). | Owner | CONFIRMED · PARTIAL (screens in the page; Edir and badges are server-backed; the other benefit categories and Blog are front-end only) |
| B-126 | "Help me" is the single help entry (the old "Request help" menu item was removed; the help-request system stays). | Owner | CONFIRMED · IMPLEMENTED (page) |
| B-127 | Redemption spends **legacy (removed Reserve category) points first if any exist, then Level Reward points**; Reserve Reward is REMOVED (Dec 2026 spec, no new issuance). | DEV-DEFAULT in force since the first build; owner has not objected | DEV-DEFAULT · IMPLEMENTED |

---

## 2. Financial and accounting rules

### 2.1 Principles (all CONFIRMED by the owner's specifications; all IMPLEMENTED)
1. **One double-entry ledger** (no second ledger). Integer minor units (cents). Every posting sums to zero. All finance rows are append-only; corrections are separate linked entries.
2. **Fail closed:** posting to an unregistered account is refused; no account except the counter-account may go negative; bank account numbers are never stored in plain.
3. **Idempotency everywhere money or points move** (unique provider reference, per-request idempotency keys); duplicate events never pay or reward twice.
4. **Versioned, effective-dated rules** (propose, approve, effective from a future time); history is never rewritten; earlier payments keep the rule they were made under. A Super Admin may approve their own proposal unless `rule_second_approver_required` is on (default off, DEC-009; self-approvals are flagged and audited).
5. **Three things stay apart:** the **bank account** where cash lies, the **ledger account** saying what money is for, and the **liability record** saying what is owed.
6. **Restricted money is never income:** donations per beneficiary, sponsor budgets, withdrawal reservations, purchased-points and Network-Points liabilities.
7. **Release gates** (section 8) and **feature switches** protect every money-moving feature that is not yet approved.
8. **Reconciliation** (`GET /admin/reconcile`) checks double entry, money booked equals verified payments, every obligation equals the points or amounts outstanding, restricted funds, sponsor money never in Standard or reward pools, bank statements against the ledger, and more (57 checks at the time of writing). It stays red while any reconciliation case or bank difference is open.

### 2.2 Ledger accounts (as seeded)

| Group | Account | Kind | Purpose |
|---|---|---|---|
| Standard | `STANDARD` | income | Givana operating revenue: 100% of registration, 70% of monthly, fees, unpaid Network shares |
| Reward Account | `REWARD_AF_POOL` | pool | 25% Level Reward Fund |
| Reward Account | `REWARD_RESERVE` | pool | 5% Referral Reserve Fund (also funds reserve-funded points) |
| Reward Account | `OBLIG_AF` | obligation | Level Reward points owed to members |
| Reward Account | `OBLIG_RESERVE` | obligation | Reserve-funded points owed |
| Reward Account | `OBLIG_REFERRAL` | obligation | Referral bonus points owed |
| Reward Account | `OBLIG_PURCHASED` | liability | Purchased points (never income) |
| Reward Account | `OBLIG_NETWORK` | liability | Cash set aside for Network Points held by members |
| Reward Account | `PURCHASE_COMMISSION_REWARD` | income | 50% share of purchase commission (see U1) |
| Reward Account | `GIVING_PAYABLE` / `GIVING_PAID` | obligation / paid out | 30% giving: owed / paid |
| Reward Account | `REDEEMED_AF` / `REDEEMED_RESERVE` | paid out | Points spent in the shop |
| Edir & Badge | `PURCHASE_COMMISSION_EDIR` | income | 50% share of purchase commission (see U1) |
| Edir & Badge | `EDIR_DISBURSED` | paid out | Edir support paid (funded from Standard) |
| Restricted | `HELP_REQUEST_FUNDS`, `BEN:<id>` | restricted | Unassigned and per-beneficiary donation money |
| Restricted | `WITHDRAWAL_PAYABLE` / `WITHDRAWAL_PAID` | obligation / paid out | Beneficiary withdrawals |
| Sponsor | `SPB:<id>`, `CMP:<id>`, `OBLIG_CAMPAIGN_BONUS`, `OBLIG_CAMPAIGN_WALLET`, `SPONSOR_REFUND_PAYABLE`, `SPONSOR_REFUNDED` | budgets and obligations | Sponsor prepaid budgets, campaign allocations, bonuses, refunds |
| Counter | `EXTERNAL` | counter | Money entering the books |

Points held by the platform itself (the Network Point Monthly Income account, `platform_point_holdings`) are points, not ledger cash.

### 2.3 What each money event books

| Event | Booking |
|---|---|
| Registration (verified) | `EXTERNAL → STANDARD` 100%. No points. |
| Monthly contribution (verified) | `EXTERNAL →` 70% `STANDARD`, 25% `REWARD_AF_POOL`, 5% `REWARD_RESERVE`. Queue entry by server payment time. |
| Level Reward reveal | Pool → `OBLIG_AF`; member points (or `PENDING_DECISION` when the 30% rule is on). |
| Referral bonus | `REWARD_RESERVE → OBLIG_REFERRAL` plus a referral wallet credit, only if funds exist (HOLD or REJECT otherwise). |
| Help donation (verified) | To the beneficiary's restricted ledger (or the unassigned pool); donor reward 1 point per 100 ETB from the Reserve. |
| Giving allocation | `OBLIG_AF → GIVING_PAYABLE`; on Finance's verified payment `GIVING_PAYABLE → GIVING_PAID`. |
| Point purchase (verified) | Payment lands in the Collection bank. Ledger: `EXTERNAL → OBLIG_PURCHASED` (points × 100) and the commission (see U1). |
| Point transfer | Wallet points move; the fee points leave the wallets and the backing liability is released into the Edir & Badge account (TRANSFER_FEE_EDIR); older transfers keep their fee in Network Point Monthly Income holdings. |
| Marketplace sale (verified) | Only Givana's commission enters: `EXTERNAL →` `OBLIG_NETWORK` for credited Network Points and `STANDARD` for the rest. |
| Campaign budget | `EXTERNAL →` the sponsor's budget ledger as a liability. |
| Withdrawal | Approval reserves; PAID books the net payout and the fee (Standard revenue). |
| Edir payment | `STANDARD → EDIR_DISBURSED`, Finance-confirmed. |
| Points shop redemption | `OBLIG_RESERVE`/`OBLIG_AF` → `REDEEMED_*`. |

### 2.4 Fees and rounding

| Item | Rule | Source |
|---|---|---|
| Registration | 100% Standard | Owner |
| Monthly split | 70 / 25 / 5; Standard takes the odd-cent remainder, pool and reserve round down | Owner split; remainder DEV-DEFAULT (Q24) |
| Purchased-points commission | Super Admin rate, default 10%; split see U1; odd cent to Reward Account | Owner |
| Transfer fee | 10%, rounded up, from the recipient, 100% to Edir & Badge | Owner |
| Withdrawal fee | 5% initial, rounded down to the cent, basis configurable (default deducted) | Owner rate; DEV-DEFAULT rounding and basis |
| Marketplace commission | 10% (versioned), rounded down | Owner rate; DEV-DEFAULT rounding |
| Network share | 5% / 3% / 1% of commission, whole points rounded down; remainder to Standard | Owner rates; DEV-DEFAULT remainder |
| Campaign service fee | **not collected yet** | see U7 |

---

## 3. Point types and the Unified Wallet

The wallet read model is `GET /me/wallet` (server) and the "Your points wallet" panel (web). It lists every source below with a combined total, what the source's own rules allow, what is waiting for approval, and a merged activity list in which every row names its source.

| Point type (wallet label) | Source / earning rule | Stored in | Backing liability | Spendable | Transferable | Withdrawable |
|---|---|---|---|---|---|---|
| **Level Reward Points** | Monthly Queue result, levels A–F (B-22) | engine `points`, source `AF` | `OBLIG_AF` | **Yes** (points shop) | No (no approved rule) | No |
| **Reserve reward points (REMOVED, legacy balance only)** | No longer issued; old rows kept for audit (B-37 superseded) | engine `points`, source `RESERVE` | `OBLIG_RESERVE` | **Yes** (points shop, spent first) | No (no approved rule) | No |
| **Purchased Points** | Verified point purchase (B-50) | wallet category `PURCHASED` | `OBLIG_PURCHASED` | Not yet (PENDING_APPROVAL) | **Yes** (B-60 to B-64) | No |
| **Referral Points** | Qualified referral bonus (B-41) | wallet category `REFERRAL_BONUS` | `OBLIG_REFERRAL` | Not yet | No | No |
| **Campaign Bonus Points** | Sponsor challenge bonus to wallet (B-81) | wallet category `CAMPAIGN_BONUS` | `OBLIG_CAMPAIGN_WALLET` | Not yet | No | No |
| **Network Points** | Givana's marketplace commission, three levels (B-70..B-76) | wallet category `NETWORK` | `OBLIG_NETWORK` | **No** (PENDING_APPROVAL) | **No** (PENDING_APPROVAL) | **No** (PENDING_APPROVAL) |
| **Task Points** | The type exists; **no earning rule is approved** | wallet category `TASK` | none (nothing is created) | No | No | No |

Rules of the wallet (B-110 to B-112): the combined total is for information; `spendableNow` counts only sources whose own rules allow spending; filtering the history never changes balances; references that could identify a sale or another person are never returned; conversion between types, expiry and cash withdrawal of points do not exist and are PENDING_APPROVAL.

---

## 4. Queue and Streaks

### 4.1 Queue (B-20 to B-24)
- **IMPLEMENTED:** entry by the first verified monthly payment per member per month; order by server payment time in milliseconds (ties by payment id); separate queue per month; capacities A–F; weights 6:5:4:3:2:1 over the 25% pool; remainder carries forward; results hidden from members until the reveal month; the frontend does not compute results; rewards are posted idempotently per period.
- **PARTIAL — owner rule confirmed, build outstanding (not a question):**
  1. Results are **computed live and written at reveal**; there is **no explicit PENDING_REVEAL status** stored before the reveal.
  2. The reveal is a **manual Admin action** (`POST /admin/reveal/:period`, allowed only on or after the first day of the following month). The confirmed rule says it is **automatic on the first day of the following month**. An automatic daily job (like the existing `POST /system/close-due`) is not built.
  3. The page's demo A–F admin text still mentions the retired FIXED mode.
- Ordering is by payment verification time. The "first 10 days" grace window applies to the continuity counter (4.2), not to queue entry (queue entry is for the month in which the payment is made; DEV-DEFAULT, see 9B).

### 4.2 Streaks (B-100 to B-102)
- Streaks **is** the Edir six-month continuity requirement. It is implemented as the **contribution continuity counter** and the Edir eligibility check (registered 6 months AND counter at least 6 AND verified family registry). It creates no points and no rewards, and it is independent of Network Points eligibility.
- Approved counter rules: +1 per verified monthly payment, −1 per missed month, never below zero; a period closes at the end of day 10 of the following month; non-refundable contributions; deactivation after 36 months at counter 0 (Admin only, reversible by Admin with a reason).
- **Display:** the counter and history are shown on the existing Benefits screen in five languages under the label "Contribution continuity". The word "Streaks" is not used in the interface. Renaming or adding the label is a UI task, not a rule question.

---

## 5. Marketplace and Sponsor rules

### 5.1 Sponsor Marketplace sales and Network Points (B-70 to B-78) — IMPLEMENTED (disabled)
1. A sale is recorded **only** from a backend-verified, `SUCCEEDED`, ETB payment event of kind `MARKETPLACE_SALE` (signed webhook; sandbox route outside production) naming the buyer (a member), the sponsor and the product. A failed or pending payment, another currency, a missing sponsor or product, or an unknown buyer is rejected and books nothing. Repeated provider references are ignored.
2. Givana's commission = the versioned `MARKETPLACE_COMMISSION` rule (**10%**) of the product price. **Only the commission enters Givana's books**; the product price never does.
3. For each of three levels above the buyer, the share is `commission × level rate` (5% / 3% / 1%) in whole points (1 point = 1 ETB, rounded down).
4. **Level chain:** level 1 is the buyer's qualified referrer, level 2 that member's referrer, level 3 the next (DEV-DEFAULT, 9B).
5. **Eligibility:** the upline member has a server-verified monthly contribution payment for the month of the sale made at or before the sale (DEV-DEFAULT timing); the **5,000-point monthly cap** per member (UTC calendar month) applies.
6. **Outcome per level**, each recorded with its reason in `network_rewards`: `CREDITED`, `NO_UPLINE`, `NOT_ELIGIBLE`, `CAP_REACHED`, `BELOW_ONE_POINT`. A share that is not credited goes to the **Standard Account** (B-75), as does the rest of the commission.
7. Credited points are **funded by cash set aside from the commission in `OBLIG_NETWORK`**, so Network Points never create an unfunded liability. They are **not** transferable, spendable or withdrawable (B-78).
8. **Refunds and returns of a sold product are refused** by the system (owner decision 26 Nov, U2: no refunds).
- **Not built:** the Sponsor Marketplace itself as a server feature (sponsor onboarding, product listing and approval, checkout, how the buyer's money is split between sponsor and Givana, delivery). Today only the sale-recording and reward path exists; the page's marketplace is a demonstration. See U4.

### 5.2 Sponsors, budgets and campaigns (B-80 to B-83) — IMPLEMENTED on the server, gated
- A sponsor funds a **prepaid budget** through a verified payment (a liability, never income, never in Standard or reward pools). A campaign draws its own allocation when it starts; a bonus exists only inside that allocation (no unfunded bonus, even under concurrent verification).
- Campaign states: draft, submitted, Admin approved or rejected, active, paused, closed. Challenges give whole-point bonuses; modes `WALLET`, `DIRECT_ONLY` or `CHOICE`; an optional list of eligible beneficiaries.
- **Verification** of completions: by the campaign's sponsor by default (the sponsor pays, so confirming cannot cost Givana money), or Admin-only if the sponsor chooses; an Admin can always decide.
- Direct support goes only to an **approved** beneficiary inside the campaign's list, never to the participant's own request, never to a related party, never beyond the beneficiary's remaining target; the beneficiary then withdraws ETB through the withdrawal workflow (5% fee, Givana's only income in that flow).
- A bonus not yet directed or taken waits with no expiry (DEV-DEFAULT). Closing returns unused budget to the sponsor's budget; a cash refund is a Finance-paid request.
- **Sponsor income** (sponsor fees) is Standard revenue; **no campaign service fee is collected** (U7).
- **Web:** only the page's demonstration campaigns exist; no server-backed sponsor or campaign screen is built.

---

## 6. Admin permissions and responsibilities

### 6.1 Roles

| Role | Responsibilities (as built) | Cannot |
|---|---|---|
| **Member** | Own wallet, purchases, transfers, referrals, shop, giving decisions, Edir family registry, claims, death reports, achievements and badge applications, evidence upload, Member ID lookup (rate limited) | Anything administrative |
| **Sponsor** | Fund budgets, create campaigns, verify completions by default, request refunds | Approve own campaign, pay refunds |
| **Charity Partner** | Register recipients and projects, request withdrawals, cancel own request | Approve or pay |
| **Edir Officer** | Verify death evidence, relationships and family records; Edir queues | Approve or pay claims |
| **Honor Reviewer** | Review achievements and badge applications (never the reviewer's own) | Award without an application |
| **Finance** | Confirm **real** payments: Edir payments, giving payments, withdrawals (verify funds and bank details, approve, process, pay, cancel a failed transfer), sponsor refunds; **enter bank statements and bank movements**; read full bank details through an audited call | Change rules, switch features, resolve their own differences |
| **Admin** | Products and shop supply, queue reveal, payment reversal, reconciliation case resolution, beneficiary assignment from the unassigned pool, recipient approval (not their own submission), Edir approvals (not the verifier), member deactivation and reactivation, adjustment requests, confirm bank movements and resolve bank differences (not those they entered), reports | Confirm payments; approve their own proposals where separation applies |
| **Super Admin** | Everything policy-level: configuration, accounting-policy approval, **versioned rules** (propose and approve), **release gates**, **staff creation**, bank account registration and home bank, **feature switches** (purchases, transfers, marketplace), referral policy approval and disable, giving rate approval, continuity-correction approval, Golden Badge policy, family-limit exceptions, beneficiary reassignment with written authorization, funded admin grants | **Confirm or pay anything** (Edir, giving, withdrawals); a Super Admin account is created only by a command-line tool, never through the API |
| **System** | Scheduled jobs: `close-due` (continuity periods) and member registration hook | Everything else |

### 6.2 Separation-of-duties rules in force (CONFIRMED unless marked)
1. Edir: Officer verifies → a **different** Admin approves → **Finance** confirms payment → Admin closes. Super Admin never confirms payments.
2. Giving: payment by Finance or Admin only; never by whoever submitted or approved the recipient; recipient approval by someone other than the submitter.
3. Withdrawals: requester cannot review, approve or pay; Finance performs approval, processing and payment; Admin reviews.
4. Continuity corrections and giving adjustments: an Admin proposes, a **different** Super Admin approves.
5. Referral policy: an Admin proposes, a different Super Admin approves (DEC-021, kept because it is stricter and was approved earlier).
6. Rules: propose then approve; a Super Admin may approve their own proposal unless `rule_second_approver_required` is switched on (DEC-009, DEV-DEFAULT; self-approval is flagged and audited).
7. Bank statements and movements: Finance records, a **different** Admin confirms or resolves (DEV-DEFAULT, DEC-0S3).
8. Reconciliation cases from provider data: Admin or Super Admin records a documented resolution; booking afterwards is a separate explicit step (the earlier wording says "Finance"; see 9B).
9. A badge reviewer cannot review their own application.
10. Every sensitive step is also audited (who, what, when, reason).

### 6.3 Feature switches
Only a **Super Admin** can switch on purchased points, transfers and marketplace/Network Points; production additionally enforces the release gates in section 8. The complete role-by-route matrix, measured from the running code, is Appendix D.

---

## 7. Implemented and unimplemented features

Legend: **S** server and tests · **W** web page connected to the server · **D** demonstration data in the page only · — not built.

### 7.1 Implemented

| Feature | S | W | Notes / evidence |
|---|---|---|---|
| Double-entry ledger, account registry, locked balances, audit, versioned rules, release gates | S | W (Admin Finance panel) | Phase A; `foundation.js` |
| Registration and monthly payment rules, settlement records, 7-currency intake, reconciliation cases | S | — | S4–S6 |
| A–F queue, weights, capacities, 25% pool, reveal, member results | S | W (Wallet/dashboard demo + server wallet) | Reveal manual, see 4.1 |
| 30% Mandatory Giving (off) | S | W (member decision panel) | `giving.js`, 30 tests |
| Referral codes, attribution, policy approval, reserve-funded bonuses (off) | S | W (Invite members panel) | S7, S20 |
| Purchased Points (off, gate) | S | W (quote, start purchase, history) | No payment provider to complete a purchase |
| Point transfers (off) | S | W (fee preview, recipient check, password) | S12, S20 |
| Marketplace sale recording and Network Points (off) | S | W (read-only Network Points panel) | S14 |
| Unified Points Wallet | S | W | 22 Nov |
| Points shop: products, redeem, orders | S (read + redeem) | W | S21 |
| Bank settlement and reconciliation (Finance statements, movements, differences) | S | W (Admin panel) | S13 |
| Beneficiary restricted ledgers, assignment and reassignment | S | — | S8 |
| Withdrawal workflow with fee, reservation and Finance payment | S | — | S9 |
| Sponsor budgets, campaigns, challenge bonuses, direct support, refunds | S | D | S10 |
| Edir, continuity counter, family registry, death verification, claims, Honor Badges | S | W (Benefits screens, 5 languages) | Earlier phases |
| Accounts, 8-digit Member ID, sessions, email verification and reset | S | W (Server account card) | accounts-v1, S17b |
| Security hardening, generated route and hostile-input tests, shared assembly | S | — | Two review passes; `docs/SECURITY_REVIEW.md` |
| Blog & Media Center; Help me | — | D | Front-end only |
| Sandbox payments only (no real provider) | S | — | Sandbox is refused in production |

### 7.2 Partially implemented

| Feature | What exists | What is missing |
|---|---|---|
| Queue reveal | Computed live; manual Admin reveal after month end; hidden from members before then | Explicit `PENDING_REVEAL` status; **automatic** reveal on the first of the following month |
| Streaks | Continuity counter + Edir eligibility (server) and Benefits screen | The "Streaks" label in the interface and in the five languages |
| A–F administration on the page | 25% pool, weights, capacities | Demo text and inputs for the retired FIXED mode still in the page |
| Unified Wallet on the page | Server-backed wallet panel | The older demonstration wallet section is still shown above it when connected (a second visible wallet, contrary to B-112) |
| Languages | Original page: five languages, 282 text keys | Screens added since 17 Nov (account, wallet, shop, transfers, Network, referrals, bank, all new Admin screens) are English only |
| Admin tooling in the page | Bank reconciliation panel; Finance panel; A–F settings | Product and supply, order fulfilment and cancellation, rules, release gates, staff, reconciliation cases, feature switches, referral and giving administration |
| Member Benefits | Edir and Honor Badges (server and page) | Health Services, Education, Business Discounts and Employment Opportunities are page screens without server rules |

### 7.3 Not implemented

| Feature | Reason / dependency |
|---|---|
| **Order cancellation and fulfilment routes and screens** | The engine functions exist (`cancelRedemption`: Admin only, returns points to their original sources, restores stock, reverses the ledger, refused once delivered; `setFulfillment`: PENDING, SHIPPED, DELIVERED) but **no HTTP route or screen exposes them**. Build task only. |
| Server-backed screens for campaigns/sponsors, withdrawals, beneficiaries, giving administration, referral policies | Server done; screens not built |
| Sponsor Marketplace itself (catalogue, checkout, sponsor payout) | See U4 |
| Marketplace refund or return handling | No refunds (U2, answered 26 Nov) |
| Network Points spending, transfer, withdrawal, conversion, expiry | PENDING_APPROVAL (B-78) |
| Network Point Monthly Income payments | Disabled by owner (B-77); no payment mechanism exists |
| Task Points earning | No approved rule |
| Referral bonus as a percentage rate | The base of the rate is not defined; fixed points are built |
| Campaign service fee | See U7 |
| PostgreSQL adapter and tests on PostgreSQL | No PostgreSQL server or driver was available; the schema generator and exporter exist |
| Hosting, managed PostgreSQL, private object storage with malware scanning, monitoring, backups drill | External services not chosen |
| Real payment providers (bank transfer, Telebirr, Visa/Mastercard, CBE Birr, Amole, USDT) | Merchant accounts and one adapter each |
| Real email service for verification and reset codes | Provider not chosen; codes are typed in |
| Live sessions (LiveKit Cloud) and live gifts | Disabled until credentials and rules (B-124) |
| Next.js / TypeScript / Prisma stack | Preferred direction; current stack is Node and SQLite |
| Translations of the new screens | See 7.2 |

---

## 8. Disabled features and release gates

| Feature | Switch (default **off**) | Who turns it on | Production release gate |
|---|---|---|---|
| Point purchases | `purchase_config.enabled` via `POST /admin/purchases/settings` | Super Admin | `PURCHASED_POINTS`: accounting design approved by the owner; liability and commission reconciliation verified; payment provider verified; tests passed on PostgreSQL; legal and operational review done |
| Referral bonuses | No active referral policy | Admin proposes, different Super Admin approves | `REFERRAL_BONUS`: funding source confirmed; shortfall policy approved; reconciliation verified; tests passed on PostgreSQL |
| 30% giving rule | `giving_rule_enabled`, `giving_rate_approved_by` | Super Admin | — (rule); payouts below |
| Giving payouts | `giving_payouts_enabled` | Super Admin | `GIVING_PAYOUTS`: payout bank account verified; payout process approved; reconciliation verified; tests passed on PostgreSQL |
| Sponsor campaigns | Release gate | Super Admin | `CAMPAIGNS`: sponsor budget accounting approved; payout bank account verified; verification method approved; tests passed on PostgreSQL |
| Point transfers | `transfer_config.enabled` via `POST /admin/transfers/settings` | Super Admin | none defined |
| Marketplace sales and Network Points | `marketplace_config.enabled` via `POST /admin/marketplace/settings` | Super Admin | none defined |
| Network Point Monthly Income | **No payout mechanism exists** (disabled by absence) | Not possible until its rules are approved | — |
| Network Points spend, transfer, withdraw, convert, expire | Category flags `transferable=0`, `spendable=0`; no code path | Not possible until approved | — |
| Golden Badge | `REQUIRES_POLICY_CONFIRMATION` | Super Admin enters the organization's approved rule | — |
| Campaign service fee | Rule exists; nothing charges it | — | — |
| Live gifts and live sessions (Givana Live) | Built, private test only; real video path not yet exercised | docs/LIVE.md | 14 server tests + page smoke test |
| All payments in production | Refused until the accounting policy is approved (`approvePolicy`) | Super Admin | — |
| Sandbox provider and hand-minted tokens in production | Refused (tokens only with `GIVANA_ALLOW_LEGACY_TOKENS=1`) | — | — |

Release gates and the production policy are enforced **only in production**, so sandbox and tests stay usable (DEC-010).

---

## 9. Decisions

### 9A. Genuinely unresolved decisions (only these)

**Needed to continue the roadmap**

| ID | The specific decision | Why it is necessary |
|---|---|---|
| **U1 — ANSWERED 26 Nov** | Purchased-points commission: the owner confirmed the 14–15 Nov split, **50% Reward Account / 50% Edir & Badge Account** (odd cent to the Reward Account), the rest a liability, nothing to Standard (DEC-003). The "10% to Standard" wording is superseded. The code already follows this; no code change. | The first `PURCHASED_POINTS` gate item (accounting design) can now be ticked by the owner once the final design is reviewed; the feature stays off until then. |
| **U2 — ANSWERED 26 Nov** | **No refunds** for sold marketplace products: Givana's commission and the Network Points created from it are never reversed by a refund. Refund requests stay refused, as the code already does. | Nothing further needed. |

**Deferred: the feature stays off, nothing is blocked now** (each needs its rule only when the owner wants the feature)

| ID | Decision | What it blocks |
|---|---|---|
| U3 | Rules for **using** Network Points: spending, transfer, withdrawal, conversion, expiry (B-78) | Any use of Network Points |
| U4 | **Sponsor Marketplace operating flow:** sponsor onboarding and product approval, how a buyer's payment is split between sponsor and Givana, what confirms a product as "sold" | The marketplace storefront and its payout side (the commission and reward path is built) |
| U5 | **Network Point Monthly Income:** payment dates, recipients, funding, authorization (B-77) | Any payout |
| U6 | **Task Points:** which tasks earn points and how many | Any Task Points |
| U7 | **Campaign service fee:** rate, base and split | Charging sponsors a campaign fee |
| U8 | What the **Edir & Badge Account** balance is used for (it receives its 50% of purchased-points commission under (a); Edir payments are funded from Standard, B-104) | Using that balance |
| U9 | **Referral bonus as a percentage:** a percentage of what | A rate mode (fixed points work) |
| U10 | **Golden Badge** rule (live gift rules were approved 21 Dec 2026, see section 9) | Golden badge stays disabled |

### 9B. Defaults in force (not questions; the owner may override at any time)

1. Network level chain = qualified referral chain; eligibility checked at the time of the sale; a share under 1 point or above the cap goes to Standard; the remaining 91% of the commission goes to Standard (DEC-0N4).
2. A sub-1-ETB remainder that cannot buy a whole point joins the purchase commission (DEC-0S2).
3. Per-source capability flags in the wallet response; the Reserve reward label; Task points as an empty type (DEC-0W2).
4. Redemption spends Reserve-funded points first, then Level Reward points (B-127).
5. Withdrawal fee basis deducted from the request; fee amounts rounded down (DEC-026, DEC-027).
6. Referral shortfall default HOLD, first-in-first-out, no expiry (DEC-019).
7. Campaign completion verified by the sponsor by default; undirected bonus waits without expiry (DEC-033, DEC-036).
8. Queue entry is for the month in which the verified payment is made; the registration-month contribution is a normal monthly payment (DEC-014).
9. Bank-statement reconciliation: statements for every active bank together; paid-out accounts are treated as money that has left the banks (DEC-0S3).
10. Reconciliation cases from provider data are resolved by an Admin or Super Admin (the earlier wording says "Finance"); booking after resolution is a separate step.
11. Rule approval by the proposer is allowed unless `rule_second_approver_required` is on (DEC-009).
12. Monthly-split odd-cent remainder: Standard takes it (Q24).

### 9C. Questions already answered — do not ask again
Queue automatic reveal and PENDING_REVEAL (confirmed 23 Nov) · FIXED A–F mode retired · weights 6:5:4:3:2:1 · Base Points deleted · transfer fee destination (Network Point Monthly Income) · transfer fee rounding up and minimum 20 · Network rates 500/300/100 BPS and cap 5,000 · commission base · unpaid Network shares to Standard · continuity counter rules · Edir amounts and process · points-to-ETB rate 1:1 · languages · Unified Wallet · 1 point per 100 ETB donation reward · Mandatory Giving 30% rules and recipient rules.

### 9D. Audit findings that are not business decisions (technical and documentation)

| # | Finding | Effect | Action (none taken in this audit) |
|---|---|---|---|
| F-1 | The generated route and hostile-input security tests (`security.test.js` S6 and S7) cover the 120 routes written in the plain `p === '/path'` style. **The 18 `/campaigns` routes (written as `P + '/path'`) were not in that list**, so the earlier statement "every route" was too strong. They were probed during this audit on a throwaway instance: all 18 refuse requests without a login; **one hostile body crashes a route** (`POST /campaigns/completion` with a non-text challenge id answers 500 instead of 400). | Low: needs a signed-in member; no data is changed; a clean 400 is expected. | Extend the route list to the `P + '...'` style, fix the one route (Phase R1, item 0). `docs/SECURITY_REVIEW.md` carries a correction note. |
| F-2 | `docs/DECISIONS.md`: rows added after 19 Nov sit below the "open items" paragraph, outside the table, and that paragraph lists questions that are now answered. | Readability only. | Reordered in this audit (content preserved; see the note at the top of that file). |
| F-3 | `DEC-001` still says the engine "applies the legacy 90/10 registration split until step S4". S4 was delivered on 15 Nov. | Stale wording. | Superseded by this document (B-01). |
| F-4 | The earlier log says a reconciliation case is resolved by "Finance"; the code allows Admin or Super Admin (Finance is not accepted). | Wording vs code. | Recorded as default 10 in 9B. |
| F-5 | The role-by-route matrix (Appendix D) shows what the first authorization gate allows with an empty request. Many routes then check the record's owner or stage (for example a sponsor must own the campaign), so the matrix is an upper bound, not the full permission model. | Interpretation. | Record-level rules are covered by the module tests (campaigns, withdrawals, benefits, giving). |

---

## 10. Development roadmap

### Phase R1 — DONE 26 Nov (tag `phaseS-r1-v1`; items 0 to 6 below are all complete; owner decisions U1 and U2 answered the same day)
0. **DONE 26 Nov (tag `phaseS-r1a-v1`, 262 tests pass; the stricter test found 8 routes, all fixed centrally in `app.js`):** **Security follow-up (F-1):** extend the generated route and hostile-input tests to the `/campaigns` routes, make `POST /campaigns/completion` answer 400 for non-text identifiers, and add a test that fails if a route in `app.js` is not in the generated list.
1. **DONE 26 Nov (`phaseS-r1-v1`).** **Automatic queue reveal:** store results as `PENDING_REVEAL`, add a scheduled job that reveals on the first day of the following month (UTC), idempotent, with the existing audit. *(B-23)*
2. **DONE 26 Nov.** **Page clean-up:** remove the FIXED-mode text and inputs; hide the demonstration wallet section when the server wallet is connected; add the "Streaks" label to the Edir continuity display. *(B-22, B-101, B-112)*
3. **DONE 26 Nov (also added `GET /admin/products`, `GET /admin/orders`, `POST /admin/orders/fulfil`, `POST /admin/orders/cancel`).** **Admin screens on existing server routes:** Products and Supply (`/admin/product`); **Order fulfilment and cancellation** (add the two missing routes over the existing engine functions, Admin only, with reason and audit); **Rules** (propose, approve, history); **Release Gates** (checklists, approval); **Staff Management** (`/admin/staff`); **Reconciliation Issues** (cases and resolutions, bank differences); **Feature switches**; referral policy and giving administration.
4. **DONE 26 Nov (withdrawals with fee quote, Help Me / support requests, campaigns and bonuses; beneficiary-assignment and marketplace screens remain admin API only).** **Server-backed member screens** for withdrawals, beneficiaries and giving administration; sponsor and campaign screens.
5. **DONE 26 Nov for the new screens (four translations are drafts; native-speaker review still needed).** **Translations** of every screen added since 17 Nov into Amharic, French, Spanish and Arabic (RTL), reviewed by speakers of each language.
6. **DONE 26 Nov in Chromium at 390 px (layout, labels, keyboard); a screen-reader pass and Safari/Firefox are still to do.** Real-browser checks of every new screen (layout, keyboard, screen reader).

### Phase R2 — needs outside services or people
1. **Phase R2.1 PostgreSQL adapter: PREPARED, NOT YET RUN ON A REAL POSTGRESQL SERVER** (tags `phaseT-r2-1-v1` and `phaseT-r2-1-fix-v1`). Hosting chosen: AletCloud (nothing provisioned). Status by evidence level:
   - **Implemented:** adapter `server/src/db-postgres.js`; idempotent migration runner (detects edited and missing migration files); least-privilege application role grants (`src/pgroles.js`, `tools/pg-grant-app-role.js`); fail-closed database configuration; `/ready`; static scan `tools/pg-readiness.js`; CI workflow `.github/workflows/server-tests.yml`; PostgreSQL test mode `testlib/pgmode.js`; deployment, backup, cut-over and compatibility/security documents; nine PostgreSQL SQL incompatibilities fixed (monthly queue query, derived-table aliases, `datetime()`, untyped parameter, member-number allocation inside a transaction).
   - **Verified on SQLite:** 294 of 294 tests pass (the 264 existing tests plus 30 new ones).
   - **Verified with a fake PostgreSQL pool (no server):** SQL rewriting, parameter checks, transaction handling, migration runner and role-grant statements, drift guard, fail-closed configuration, readiness endpoint.
   - **CI-tested:** NO. The workflow has never executed on GitHub (no GitHub access from this environment).
   - **Verified on a real PostgreSQL server:** NOTHING. 14 live tests (clean migration, concurrency, duplicate webhooks, queue reveal, UTC month boundary, role separation, error masking) are written and currently skipped; the whole suite in PostgreSQL mode has never run.
   - **Still open and visible:** S3 storage adapter; application-level backup job and restore drill; AletCloud specifics (version, private networking, S3, backups) unverified; single-writer serialisation to be replaced by ordered row locks before public launch; the review items listed in `docs/POSTGRES_COMPATIBILITY_AND_SECURITY_REPORT.md` section 3 that only a live run can settle (type strictness, trigger execution, concurrency).
2. Real payment providers one by one (Chapa, Telebirr, Visa/Mastercard, CBE Birr, Amole; USDT only if legal), each mapped into the neutral verified-payment event.
3. Email service, private object storage with malware scanning, monitoring, backups and a restore drill, secret management.
4. LiveKit Cloud sessions (gifts stay off until U10).
5. External penetration test, dependency and container scan, legal review (Edir under association or insurance rules, data protection, beneficiary and inheritance rules), accountant review of the accounting assumptions.
6. Open items in `docs/SECURITY_REVIEW.md`.

### Phase R3 — waits for a decision (section 9A)
U1 (answered) → finalise the purchased-points accounting review and complete the `PURCHASED_POINTS` gate · U2 (answered: no refunds) · U3 → Network Points uses · U4 → the Sponsor Marketplace itself · U5 to U10 as the owner wants each feature.

### Phase R4 — staged release
Private testing → 10–20 closed testers → public only when every release gate is approved, all tests pass on PostgreSQL, `/admin/reconcile` is green after a rehearsal, and the production policy is approved.

---

## Appendix A — History of superseded decisions (kept for the record)

| Topic | Earlier decision | Later decision (in force) | Date |
|---|---|---|---|
| Registration fee | 90% Standard / 10% Participation Reserve with 50 then 10 reward points | 100% Standard, no points | 14 Nov |
| Reserve name | "Participation Reserve" (5% of monthly) | "Referral Reserve Fund"; bonuses only from it | 15 Nov |
| A–F reward mode | FIXED per-level amounts; base points 2 per ranked member | 25% pool only; weights 6:5:4:3:2:1; Base Points deleted | Earlier / 20 Nov |
| A–F weights | 100 / 20 / 3 / 1 / 1 / 1 in the web page | 6 / 5 / 4 / 3 / 2 / 1 | Earlier |
| Purchased Points commission | 10% fee to the Standard Account (the earlier module) | Super Admin commission, 50/50 Reward and Edir & Badge | 14–15 Nov — **now in conflict with 23 Nov (U1)** |
| Mandatory Giving | Applied to every new monthly reward | Only when the member chooses to carry forward; 30% of that month's new reward | 15 Nov (DEC-006) |
| Donations | Counted with Standard income in the first brief | Restricted per beneficiary, never income | Owner spec 13 Nov |
| Network Points / Queue / Streaks | Marked "waiting for rules" | Rules supplied | 20 Nov |
| Separate point wallets | Implied by separate categories | One Unified Wallet | 22 Nov |
| Queue reveal | Manual Admin reveal | Automatic reveal on the first of the following month (build outstanding) | 20–23 Nov |

## Appendix B — Sources reviewed in this audit
`docs/DECISIONS.md` (decision log, DEC-001 to DEC-038 and later), `docs/DEVELOPMENT_LOG.md` (phases A to S21), `docs/POSTGRES_MIGRATION.md`, `docs/ROLLBACK.md`, `docs/SECURITY_REVIEW.md`, `CHANGELOG.md`, `server/README.md` (all sections), the rule seeds, ledger accounts, point categories, release gates, configuration defaults and feature switches read from a fresh instance, the role-by-route matrix measured on a throwaway instance, the page's language and demo content, the test inventory, the git tag history, and the owner's messages and specifications recorded in the project history (original brief; Edir and badge rules; 30% Mandatory Giving rule and answers; Master Financial specification of 13 Nov; decisions of 14 and 15 Nov; confirmed rules of 20 Nov and answers; Unified Wallet decision of 22 Nov; the list restated on 23 Nov).


## Appendix C — Automated test inventory (261 pass on SQLite; none run on PostgreSQL)

| Test file | Tests | Covers |
|---|---|---|
| `test/accounts.test.js` | 15 | accounts, Member ID, sessions, reset |
| `test/bankrecon.test.js` | 8 | bank statements, movements, differences |
| `test/beneficiaries.test.js` | 7 | restricted donation ledgers |
| `test/benefits.test.js` | 47 | continuity, Edir, badges, roles |
| `test/campaigns.test.js` | 11 | sponsor budgets, campaigns, bonuses, refunds |
| `test/concurrency.test.js` | 2 | async adapter ordering |
| `test/db.test.js` | 5 | database adapter |
| `test/finance.test.js` | 25 | ledger, A–F queue, reveal, payments, reversals |
| `test/foundation.test.js` | 14 | registry, rules, gates, bank accounts |
| `test/frontend.test.js` | 12 | web screens run against the real server |
| `test/giving.test.js` | 30 | 30% Mandatory Giving |
| `test/marketplace.test.js` | 10 | marketplace sales, Network Points, rule-table upgrade |
| `test/migration.test.js` | 3 | PostgreSQL schema and export round trip |
| `test/payments_fx.test.js` | 10 | provider fees, settlements, seven currencies, cases |
| `test/purchases.test.js` | 13 | purchased points, commission, liability |
| `test/referrals.test.js` | 20 | referrals, policies, bonuses, wallet ledger |
| `test/security.test.js` | 8 | hardening, generated route and hostile-input checks |
| `test/transfers.test.js` | 8 | point transfers |
| `test/unified.test.js` | 3 | Unified Points Wallet |
| `test/withdrawals.test.js` | 10 | withdrawal workflow |
| **Total (counted by `test(` calls; some helper loops add checks)** | **261** | |

## Appendix D — Role-by-route matrix measured from the running code (138 routes)

Method: every route was called on a throwaway in-memory instance with an empty request and a token of each role; a role is listed when the **first authorization gate did not refuse it** (neither 401 nor 403). Many routes then check the record's owner or stage, so this is an **upper bound** (finding F-5). Routes shown with no role are refused for every tested role: member-only routes behind a switch that is off (transfers, purchases: `FEATURE_DISABLED`), the giving payout (payouts off), and the System-only jobs (`/system/*`, tested separately with a System token). `GET /public/policy` is the only route that needs no login. Webhook and authentication routes (`/webhooks/:provider`, `/auth/*`, `/sandbox/payment`) are separate.

**No role (switch off, payouts off, or System only)** — 6 routes

`GET /me/giving/1/preview`, `POST /admin/giving/allocations/1/pay`, `POST /me/points/purchase-intents`, `POST /me/points/transfers`, `POST /system/close-due`, `POST /system/register-member`

**(record-level check; all roles pass the first gate)** — 7 routes

`POST /campaigns/activate`, `POST /campaigns/challenge`, `POST /campaigns/close`, `POST /campaigns/completions/decide`, `POST /campaigns/pause`, `POST /campaigns/resume`, `POST /campaigns/submit`

**Admin** — 1 route

`POST /campaigns/decide`

**Edir Officer** — 3 routes

`POST /edir/claims/1/verify`, `POST /edir/deaths/1/verify`, `POST /edir/family-records/1/verify`

**Finance** — 5 routes

`GET /edir/funding/1`, `GET /withdrawals/bank-details`, `POST /admin/bank-movements`, `POST /admin/bank-reconciliations`, `POST /campaigns/refund/decide`

**Member** — 26 routes

`GET /campaigns/bonuses`, `GET /me/achievements`, `GET /me/badges`, `GET /me/badges/eligibility/x`, `GET /me/benefits/overview`, `GET /me/claims`, `GET /me/member-id`, `GET /me/network`, `GET /me/points/purchases`, `GET /me/points/transfers`, `GET /me/products`, `GET /me/redemptions`, `GET /me/referral`, `GET /me/wallet`, `POST /campaigns/bonuses/choose`, `POST /campaigns/completion`, `POST /me/achievements`, `POST /me/badges/apply`, `POST /me/claims`, `POST /me/family/1/update`, `POST /me/family/additions`, `POST /me/family/beneficiary`, `POST /me/family/registry`, `POST /me/giving/bank`, `POST /me/redeem`, `POST /members/lookup`

**Sponsor** — 4 routes

`GET /campaigns/budget`, `POST /campaigns/create`, `POST /campaigns/funding-intent`, `POST /campaigns/refund`

**Super Admin** — 22 routes

`POST /admin/approve-policy`, `POST /admin/beneficiaries/reassign`, `POST /admin/config`, `POST /admin/continuity-corrections/1/approve`, `POST /admin/family-exception`, `POST /admin/finance/account-home`, `POST /admin/finance/bank-accounts`, `POST /admin/giving/adjustments/1/approve`, `POST /admin/giving/approve-rate`, `POST /admin/grant`, `POST /admin/marketplace/settings`, `POST /admin/policies`, `POST /admin/policies/golden`, `POST /admin/purchases/settings`, `POST /admin/referrals/disable`, `POST /admin/referrals/policies/1/approve`, `POST /admin/release-gates/approve`, `POST /admin/rules/approve`, `POST /admin/rules/propose`, `POST /admin/staff`, `POST /admin/transfers/settings`, `POST /system/backfill-member-ids`

**Admin, Super Admin** — 32 routes

`GET /admin/beneficiaries/balances`, `GET /admin/config`, `GET /admin/finance/accounts`, `GET /admin/finance/bank-accounts`, `GET /admin/fx-records`, `GET /admin/giving/allocations`, `GET /admin/marketplace/report`, `GET /admin/payment-settlements`, `GET /admin/purchases/report`, `GET /admin/purchases/settings`, `GET /admin/reconciliation/cases`, `GET /admin/referrals/policies`, `GET /admin/referrals/report`, `GET /admin/release-gates`, `GET /admin/rules`, `GET /admin/transfers/report`, `GET /admin/transfers/settings`, `GET /edir/inactivity-candidates`, `POST /admin/bank-movements/1/confirm`, `POST /admin/bank-reconciliations/1/resolve`, `POST /admin/beneficiaries/assign`, `POST /admin/continuity-corrections`, `POST /admin/giving/adjustments`, `POST /admin/giving/recipients/x/approve`, `POST /admin/product`, `POST /admin/reconciliation/resolve`, `POST /admin/referrals/policies`, `POST /admin/reveal/2026-01`, `POST /admin/reverse/1`, `POST /edir/family-additions/1/decide`, `POST /edir/members/x/deactivate-deceased`, `POST /sandbox/payment`

**Charity Partner, Admin** — 1 route

`POST /withdrawals/request`

**Sponsor, Admin** — 1 route

`GET /campaigns/completions/pending`

**Edir Officer, Admin, Super Admin** — 2 routes

`GET /edir/family/x`, `GET /edir/queues`

**Finance, Admin, Super Admin** — 4 routes

`GET /admin/bank-movements`, `GET /admin/bank-reconciliations`, `GET /admin/policies`, `GET /admin/settlement/position`

**Honor Reviewer, Admin, Super Admin** — 4 routes

`GET /honor/applications`, `GET /honor/queues`, `POST /honor/achievements/1/review`, `POST /honor/applications/1/decide`

**Charity Partner, Finance, Admin, Super Admin** — 2 routes

`GET /withdrawals`, `GET /withdrawals/detail`

**Edir Officer, Finance, Admin, Super Admin** — 1 route

`GET /edir/claims`

**Member, Charity Partner, Admin, Super Admin** — 1 route

`POST /giving/recipients`

**Member, Edir Officer, Admin, Super Admin** — 2 routes

`GET /me/family`, `POST /me/death-reports`

**Member, Charity Partner, Finance, Admin, Super Admin** — 1 route

`GET /giving/recipients`

**Member, Edir Officer, Finance, Admin, Super Admin** — 1 route

`POST /evidence`

**Member, Edir Officer, Honor Reviewer, Finance, Admin, Super Admin** — 1 route

`GET /me/continuity`

**Member, Sponsor, Charity Partner, Edir Officer, Honor Reviewer, Finance, Admin, Super Admin** — 13 routes

`GET /campaigns`, `GET /claims/1`, `GET /evidence/00000000000000000000000000000000`, `GET /me/giving/allocations`, `GET /me/giving/pending`, `GET /me/points`, `GET /points/purchase-quote`, `GET /points/transfer-quote`, `GET /public/policy`, `GET /withdrawals/quote`, `POST /me/giving/1/confirm`, `POST /withdrawals/document`, `POST /withdrawals/transition`

## Appendix E — Delivery history (git tags)

| Tag | Date | Content |
|---|---|---|
| `baseline-2026-11-08` | 2026-11-08 | files as received; protected backups |
| `giving-server-v1` | 2026-11-08 | 30% Mandatory Giving server |
| `giving-web-v1` | 2026-11-08 | giving panel in the page |
| `postgres-groundwork-v1` | 2026-11-08 | PostgreSQL schema generator and exporter |
| `accounts-v1` | 2026-11-10 | accounts and 8-digit Member ID |
| `async-adapter-v1` | 2026-11-10 | async database adapter |
| `referrals-v1` | 2026-11-11 | referrals and the point wallet ledger |
| `purchases-v1` | 2026-11-12 | first purchased-points module (superseded by S11) |
| `phaseA-foundation-v1` | 2026-11-15 | S1–S2 accounting foundation |
| `phaseB-s4-v1` | 2026-11-15 | S4 registration and monthly rules |
| `phaseB-s5s6-v1` | 2026-11-16 | S5–S6 provider fees and seven currencies |
| `phaseC-s7-v1` | 2026-11-16 | S7 referral reserve funding |
| `phaseD-s8-v1` | 2026-11-16 | S8 per-beneficiary ledgers |
| `phaseE-s9-v1` | 2026-11-17 | S9 withdrawals |
| `phaseF-s10-v1` | 2026-11-18 | S10 sponsor campaigns |
| `phaseG-s11-v1` | 2026-11-18 | S11 purchased points rebuild |
| `phaseH-s12-v1` | 2026-11-19 | S12 transfers |
| `phaseI-sec1-v1` | 2026-11-19 | security review pass 1 |
| `phaseJ-s13-v1` | 2026-11-20 | S13 bank settlement and reconciliation |
| `phaseK-s17a-v1` | 2026-11-20 | S17a wallet, transfer and bank screens |
| `phaseL-s14-v1` | 2026-11-21 | S14 marketplace and Network Points; Base Points removed from the page |
| `phaseM-s17b-v1` | 2026-11-22 | S17b account screens |
| `phaseN-sec2-v1` | 2026-11-22 | security review pass 2; shared assembly |
| `phaseO-wallet-v1` | 2026-11-22 | Unified Points Wallet |
| `phaseP-s20-v1` | 2026-11-22 | S20 referral panel, recipient check |
| `phaseQ-s21-v1` | 2026-11-23 | S21 points shop screens |

This document is added after `phaseQ-s21-v1` and changes no code.


## Decisions of 15 December 2026
- All eligible point types may be transferred or gifted (Purchased, Referral bonus, Campaign bonus, Network now; Level reward and legacy balances pending).
- Gift fee: 5% of each gift, rounded up, to the Edir & Badge Account (ledger account GIFT_FEE_EDIR). Campaign bonus points cannot be gifted until the owner decides (sponsor-funded).
- Paying the monthly Givana membership contribution with points is cancelled and removed from the approved usage methods; four methods remain.
- Transfer fee is 10% (rounded up, from the recipient, minimum 20 points) and goes 100% to the Edir & Badge Account. Campaign bonus points can neither be transferred nor gifted until the owner decides.
- Manual payments (bank transfer / mobile money) are accepted for registration, monthly contribution, point purchase and help donation: the member reports with a bank reference and a receipt photo, an Admin checks against the bank statement, a different Super Admin approves; time of approval sets queue order and billing month.

## 9. Givana Live (owner decisions, 21 Dec 2026; built for private testing only)
- Broadcasters: ACTIVE members, and organisations flagged **verified by a Super Admin**; a project goes live only for its approved owner; only the official organisation goes live as Givana. Public streams need no sign-in to watch; members-only streams need an ACTIVE member. No stream time limit. Recording is off and is not offered.
- Gifts: catalogue from 1 to 100,000 points, managed by the Super Admin, with pictures. Password confirmed once, valid 30 minutes. Fee: the existing 5% gift fee (rounded up, from the recipient, 100% to the Edir & Badge Account); no fee below a Super Admin number of points (default 20). One total wallet: sender and receiver use only the unified wallet total; no source choice; A–F pool and Referral Reserve never used.
- Gift Box: funded by the broadcaster from their own total, reserved in the ledger first (escrow account OBLIG_GIFTBOX), paid by the server timer from the reserve only, remainder returned to the broadcaster; the broadcaster decides total, number of people and minutes until it opens; no fee on box rewards for now; free to join, nothing staked, nothing random.
- Games: free, no stake, no rewards until a verified sponsor budget exists through the Task Center.

