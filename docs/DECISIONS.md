# Givana decision log

Priority order used for every decision: (1) latest explicit owner decision, (2) approved financial and business rules, (3) approved architecture, (4) roadmap, (5) engineering best practice, (6) professional judgment. Entries marked **OWNER** are the owner's words; **DEV** are decisions taken during development with the reason.

| ID | Date | Source | Decision | Reason / status |
|---|---|---|---|---|
| DEC-001 | 14 Nov | OWNER | Registration fee: one-time, 100% Standard, no points. Monthly contribution is a separate payment: 70% Standard, 25% A-F pool, 5% Referral Reserve. | Enforced for new rule versions in `foundation.js`. The engine still applies the legacy 90/10 registration split and the 10-point registration reward until step S4 (planned next). |
| DEC-002 | 15 Nov | OWNER | Referral bonuses only from the 5% Referral Reserve, never from the A-F pool; shortfall is held or rejected per Super Admin setting. | Step S7. |
| DEC-003 | 15 Nov | OWNER | Purchased Points: collection bank deposit, Super Admin commission, 50/50 Reward Account and Edir & Badge, remainder is a liability. Disabled until fully reviewed. | Step S11. The module built earlier (fee to Standard) is legacy and stays disabled; production refuses to enable it without an approved release gate. |
| DEC-004 | 15 Nov | OWNER | 1 point = 1 ETB, whole points, two-decimal ETB, odd cent of a 50/50 commission to the Reward Account. | Locked as the POINT_VALUE rule. |
| DEC-005 | 15 Nov | OWNER | Sponsor campaigns are funded only from a prepaid sponsor budget; campaign service fees are separate from budgets; unused budget is never Givana income. | Steps S10a/S10b. |
| DEC-006 | 15 Nov | OWNER | Mandatory Giving is 30% of the member's monthly A-F reward when the member chooses to accumulate/carry forward it; source is the A-F pool. | Supersedes the earlier reading. The current giving module applies the decision to every new reveal; it will be changed in the giving step. |
| DEC-007 | 15 Nov | DEV | Bank account numbers are never stored; only a label, bank name and last 4 digits. | Reduces the damage of a database leak. Full numbers can live in the encrypted vault later. |
| DEC-008 | 15 Nov | DEV | Posting to an unregistered ledger account is refused, and accounts that must not be negative (everything except the counter-account) cannot be overdrawn. | Fail closed: a typo or a race must not create phantom money. The refund path keeps its original error code. |
| DEC-009 | 15 Nov | DEV | Rate rules are append-only versions: proposed, then approved, then effective from a future time; earlier times keep their old rule. A Super Admin may approve their own proposal unless `rule_second_approver_required` is on (default off). | Owner has not asked for dual approval, and the spec forbids adding it without confirmation. Self-approvals are flagged and audited. |
| DEC-010 | 15 Nov | DEV | Release gates (purchased points, referral bonus, giving payouts, campaigns) are enforced only in production. | Keeps sandbox and tests usable while making accidental live activation impossible. |
| DEC-011 | 15 Nov | DEV | Legacy registration rule v1 (90/10, 10 points) is kept as history, marked legacy; new registration rule versions must be 100% Standard with no points. | Earlier payments remain explainable; nothing is rewritten. |
| DEC-013 | 15 Nov | DEV | Registration and monthly splits are versioned rules, not config keys; the four old keys are retired. | One source of truth with history and an audit trail. |
| DEC-014 | 15 Nov | DEV | Default for Q1/Q2 until the checkout is built: registration fee completes registration; the registration-month contribution is a normal monthly payment that counts for that month's queue; registration itself never enters the queue. | Matches the owner's two-separate-payments rule with the least invented behaviour; revisit at the frontend step. |
| DEC-012 | 15 Nov | DEV | PostgreSQL adapter (S3) is blocked: no PostgreSQL server, driver or network in the development environment. | Documented in POSTGRES_MIGRATION.md; other steps continue. |

## Open items still waiting for the relevant step (defaults to be chosen then, with reasons recorded)
Settlement of cash between bank accounts (Q25), rounding of non-whole purchase nets (Q26), other splits' odd cents (Q24), campaign wallet permitted uses (Q28), campaign fee and refund rule (Q29), giving payout source (Q30), reward weights (Q15), continuity counter (Q16), donor reward points (Q18/Q3b), payment methods (Q19), withdrawal fee base and transfer fee (Q23).
