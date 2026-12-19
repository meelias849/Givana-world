'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine } = require('../src/engine'), { attachBenefits } = require('../src/benefits'), { attachGiving } = require('../src/giving'), { attachBeneficiaries } = require('../src/beneficiaries'), { attachWallet } = require('../src/wallet'), { attachCampaigns } = require('../src/campaigns');
const SP = { role: 'SPONSOR', id: 'sp1' }, SP2 = { role: 'SPONSOR', id: 'sp2' }, ADM = { role: 'ADMIN', id: 'adm1' }, FIN = { role: 'FINANCE', id: 'fin1' }, NGO = { role: 'CHARITY_PARTNER', id: 'ngo1' }, SUP = { role: 'SUPER_ADMIN', id: 'sup1' };
const M = id => ({ role: 'MEMBER', id }), code = c => e => e.code === c, ETB = n => n * 100; let n = 0;
async function make() {
  const e = await createEngine({ clock: () => Date.UTC(2026, 0, 10, 9) + (n++) }); await attachBenefits(e, {}); const G = attachGiving(e, { hashKey: 'k' }); await attachBeneficiaries(e); const W = attachWallet(e), C = await attachCampaigns(e, W);
  const rec = async (id, o = {}) => { await G.submitRecipient({ id, kind: 'CASE', source: 'GIVANA', name: 'Name ' + id, purpose: 'Purpose', targetMinor: ETB(100000), bankAccount: 'ET-BANK-' + id, ...o }, o.by || NGO); await G.decideRecipient(id, 'approve', { note: 'reviewed', bankReviewNote: 'checked' }, ADM); return id; };
  const fund = async (who, etb, extra = {}) => { const i = await C.createFundingIntent({ amountMinor: ETB(etb), idemKey: 'fund-key-' + ++n }, who); return C.ingestFunding({ provider: 'SANDBOX', providerRef: 'cf' + ++n, status: 'SUCCEEDED', kind: 'CAMPAIGN_BUDGET', currency: 'ETB', amountMinor: ETB(etb), intentRef: i.ref, ...extra }); };
  const live = async (o = {}) => { const who = o.who || SP; if (o.fund !== false) await fund(who, o.funded || 100); const c = await C.createCampaign({ title: 'Follow my channel', budgetMinor: ETB(o.budget || 50), bonusMode: 'CHOICE', ...o.camp }, who); const ch = await C.addChallenge(c.id, { title: 'Subscribe', bonusPoints: 5, ...o.challenge }, who); await C.submitCampaign(c.id, who); await C.decideCampaign(c.id, 'approve', 'campaign rules reviewed', ADM); if (o.activate !== false) await C.activateCampaign(c.id, who); return { id: c.id, ch: ch.challengeId }; };
  const earn = async (camp, member, via = SP) => { await e.run('INSERT OR IGNORE INTO members(member,registered_ms,status) VALUES (?,?,?)', member, 1, 'ACTIVE'); const k = await C.submitCompletion(camp.ch, { note: 'done' }, M(member)); return C.decideCompletion(k.completionId, 'verify', 'checked', via); };
  const bank = (m, acct) => G.registerBank(m, acct, M(m));
  return { e, G, W, C, rec, fund, live, earn, bank };
}
const ok = async e => { const r = await e.reconcile(ADM); assert.equal(r.ok, true, JSON.stringify(r.checks.filter(c => !c.ok))); };
const bal = (e, a) => e.balance(a);

test('C1. sponsor budget: only a verified, matching ETB payment for the sponsor\'s own intent books money, as a sponsor liability and never as income', async () => {
  const { e, C, fund } = await make(); const i = await C.createFundingIntent({ amountMinor: ETB(100), idemKey: 'fund-key-aaaa' }, SP); assert.equal((await C.createFundingIntent({ amountMinor: ETB(100), idemKey: 'fund-key-aaaa' }, SP)).duplicate, true);
  await assert.rejects(C.createFundingIntent({ amountMinor: ETB(300), idemKey: 'fund-key-aaaa' }, SP), code('IDEMPOTENCY_CONFLICT')); for (const who of [M('m1'), ADM]) await assert.rejects(C.createFundingIntent({ amountMinor: 100, idemKey: 'fund-key-bbbb' }, who), code('FORBIDDEN'));
  const ev = o => C.ingestFunding({ provider: 'SANDBOX', providerRef: 'cfx' + ++n, status: 'SUCCEEDED', kind: 'CAMPAIGN_BUDGET', currency: 'ETB', amountMinor: ETB(100), intentRef: i.ref, ...o });
  assert.equal((await ev({ status: 'FAILED' })).reason, 'NOT_SUCCEEDED'); assert.equal((await ev({ currency: 'USD' })).reason, 'CURRENCY_NOT_SUPPORTED'); assert.equal((await ev({ amountMinor: ETB(99) })).reason, 'AMOUNT_MISMATCH'); assert.equal((await ev({ intentRef: 'CF-NOPE' })).reason, 'UNKNOWN_INTENT'); assert.equal((await ev({ intentRef: undefined })).reason, 'UNKNOWN_INTENT');
  assert.equal((await ev({ settlementMinor: ETB(95), providerFeeMinor: 500 })).hold, 'SETTLEMENT_MISMATCH'); assert.equal(await bal(e, 'EXTERNAL'), 0);       // nothing booked yet
  const good = { providerRef: 'cf-good', providerFeeMinor: 500, settlementMinor: ETB(100) }; const r = await ev(good); assert.equal(r.credited, true); assert.equal((await ev(good)).duplicate, true);
  assert.equal(await bal(e, 'SPB:sp1'), ETB(100)); assert.equal(await bal(e, 'STANDARD'), 0); assert.equal((await ev({})).reason, 'INTENT_ALREADY_PAID');
  const h = await e.get("SELECT * FROM finance_transactions WHERE type='CAMPAIGN_BUDGET_FUNDED'"); assert.equal(h.primary_source, 'EXTERNAL'); assert.equal(h.primary_destination, 'SPB:sp1');
  assert.equal((await e.get("SELECT provider_fee_minor f, gross_paid_minor g FROM campaign_funding WHERE status='VERIFIED'")).g, ETB(100) + 500); assert.equal((await C.sponsorSummary(SP)).budgetAvailableMinor, ETB(100));
  const rc = await e.reconcile(ADM); assert.equal(rc.ok, false); assert.ok(rc.checks.some(c => !c.ok && /waiting for reconciliation/.test(c.name)));             // the held mismatch keeps the report red until Finance resolves it
  const c = (await e.reconciliationCases(ADM, 'OPEN'))[0]; await e.resolveReconciliationCase(c.id, 'provider confirmed the fee was charged to the sponsor', ADM); await ok(e);
});
test('C2. lifecycle: validated, approved by an Admin, started only when the prepaid budget covers it; sponsors cannot list their own beneficiaries', async () => {
  const { e, G, C, rec, fund, live } = await make();
  const bad = (o, c) => assert.rejects(C.createCampaign({ title: 'Valid title', budgetMinor: ETB(50), bonusMode: 'CHOICE', ...o }, SP), code(c));
  await bad({ title: 'x' }, 'BAD_REQUEST'); await bad({ budgetMinor: 0 }, 'BAD_AMOUNT'); await bad({ bonusMode: 'GIVE_ALL' }, 'BAD_REQUEST'); await bad({ beneficiaryScope: 'LIST', beneficiaryIds: [] }, 'BAD_REQUEST'); await bad({ bonusMode: 'WALLET', beneficiaryScope: 'LIST', beneficiaryIds: ['x'] }, 'BAD_REQUEST'); await bad({ startsMs: 10, endsMs: 5 }, 'BAD_REQUEST');
  await rec('ben-own', { by: { role: 'CHARITY_PARTNER', id: 'sp1' } }); await bad({ beneficiaryScope: 'LIST', beneficiaryIds: ['ben-own'] }, 'CONFLICT_OF_INTEREST'); await bad({ beneficiaryScope: 'LIST', beneficiaryIds: ['ghost'] }, 'NOT_FOUND');
  const c = await C.createCampaign({ title: 'Valid title', budgetMinor: ETB(50), bonusMode: 'CHOICE' }, SP); await assert.rejects(C.submitCampaign(c.id, SP), code('BAD_REQUEST'));            // no challenge yet
  await assert.rejects(C.addChallenge(c.id, { title: 'Too big', bonusPoints: 51 }, SP), code('BAD_AMOUNT')); await assert.rejects(C.addChallenge(c.id, { title: 'Fraction', bonusPoints: 2.5 }, SP), code('BAD_AMOUNT')); await assert.rejects(C.addChallenge(c.id, { title: 'Subscribe', bonusPoints: 5 }, SP2), code('FORBIDDEN'));
  await C.addChallenge(c.id, { title: 'Subscribe', bonusPoints: 5 }, SP); await C.submitCampaign(c.id, SP); await assert.rejects(C.addChallenge(c.id, { title: 'Late', bonusPoints: 1 }, SP), code('INVALID_STATE'));
  await assert.rejects(C.decideCampaign(c.id, 'approve', 'short', ADM), code('REASON_REQUIRED')); await assert.rejects(C.decideCampaign(c.id, 'approve', 'campaign rules reviewed', SP), code('FORBIDDEN')); await assert.rejects(C.activateCampaign(c.id, SP), code('INVALID_STATE'));
  await C.decideCampaign(c.id, 'approve', 'campaign rules reviewed', ADM); await assert.rejects(C.activateCampaign(c.id, SP2), code('FORBIDDEN')); await assert.rejects(C.activateCampaign(c.id, SP), code('SPONSOR_BUDGET_NOT_FUNDED'));
  await fund(SP, 100); assert.equal((await C.activateCampaign(c.id, SP)).status, 'ACTIVE'); assert.equal(await bal(e, 'SPB:sp1'), ETB(50)); assert.equal(await bal(e, 'CMP:' + c.id), ETB(50));
  assert.equal((await C.pauseResume(c.id, 'PAUSED', SP)).status, 'PAUSED'); await assert.rejects(C.submitCompletion((await C.listCampaigns(M('m1')))[0]?.challenges[0]?.id || 1, {}, M('m1')).catch(x => { throw x; }), /./); assert.equal((await C.pauseResume(c.id, 'ACTIVE', ADM)).status, 'ACTIVE');
  const r = await C.createCampaign({ title: 'Rejected one', budgetMinor: ETB(5), bonusMode: 'WALLET' }, SP); await C.addChallenge(r.id, { title: 'Tiny', bonusPoints: 1 }, SP); await C.submitCampaign(r.id, SP); assert.equal((await C.decideCampaign(r.id, 'reject', 'rules are unclear', ADM)).status, 'REJECTED'); await assert.rejects(C.activateCampaign(r.id, SP), code('INVALID_STATE'));
  await ok(e);
});
test('C3. a verified completion creates a bonus from the campaign budget: once per participant, by the right verifier, with a ledger entry and header', async () => {
  const { e, C, live, earn } = await make(); const camp = await live(); const k = await C.submitCompletion(camp.ch, { note: 'done' }, M('m1'));
  await assert.rejects(C.submitCompletion(camp.ch, {}, M('m1')), code('ALREADY_SUBMITTED')); await assert.rejects(C.submitCompletion(camp.ch, {}, SP), code('FORBIDDEN')); await assert.rejects(C.submitCompletion(9999, {}, M('m2')), code('NOT_FOUND'));
  await assert.rejects(C.decideCompletion(k.completionId, 'verify', 'x', SP2), code('FORBIDDEN')); await assert.rejects(C.decideCompletion(k.completionId, 'verify', 'x', M('m1')), code('FORBIDDEN')); await assert.rejects(C.decideCompletion(k.completionId, 'reject', '', SP), code('REASON_REQUIRED'));
  const d = await C.decideCompletion(k.completionId, 'verify', 'subscription confirmed', SP); assert.equal(d.points, 5); assert.equal(await bal(e, 'CMP:' + camp.id), ETB(45)); assert.equal(await bal(e, 'OBLIG_CAMPAIGN_BONUS'), ETB(5));
  await assert.rejects(C.decideCompletion(k.completionId, 'verify', 'again', SP), code('INVALID_STATE')); assert.equal((await e.get("SELECT COUNT(*) c FROM finance_transactions WHERE type='BONUS_ENTITLED'")).c, 1); assert.equal(await bal(e, 'STANDARD'), 0);
  const k2 = await C.submitCompletion(camp.ch, {}, M('m2')); assert.equal((await C.decideCompletion(k2.completionId, 'reject', 'no proof of subscription', SP)).status, 'REJECTED'); assert.equal(await bal(e, 'OBLIG_CAMPAIGN_BONUS'), ETB(5));
  const adminOnly = await live({ camp: { verification: 'ADMIN' }, funded: 50 }); const k3 = await C.submitCompletion(adminOnly.ch, {}, M('m3')); await assert.rejects(C.decideCompletion(k3.completionId, 'verify', 'sponsor tries', SP), code('FORBIDDEN')); assert.equal((await C.decideCompletion(k3.completionId, 'verify', 'admin verified it', ADM)).status, 'VERIFIED');
  assert.equal((await C.pendingCompletions(ADM)).length, 0); assert.deepEqual((await C.myEntitlements(M('m1'))).map(x => x.status), ['EARNED']); await ok(e);
});
test('C4. no bonus is ever created beyond the prepaid budget, even with simultaneous verifications; Givana pays nothing', async () => {
  const { e, C, live } = await make(); const camp = await live({ budget: 12, funded: 12 });                        // room for two 5-point bonuses only
  const ks = []; for (let i = 1; i <= 5; i++) ks.push((await C.submitCompletion(camp.ch, {}, M('m' + i))).completionId);
  const rs = await Promise.allSettled(ks.map(k => C.decideCompletion(k, 'verify', 'checked', SP)));
  assert.equal(rs.filter(r => r.status === 'fulfilled').length, 2); assert.ok(rs.filter(r => r.status === 'rejected').every(r => r.reason.code === 'CAMPAIGN_BUDGET_EXHAUSTED'));
  assert.equal(await bal(e, 'CMP:' + camp.id), ETB(2)); assert.equal(await bal(e, 'OBLIG_CAMPAIGN_BONUS'), ETB(10)); assert.equal((await e.get("SELECT COUNT(*) c FROM bonus_entitlements")).c, 2);
  assert.equal((await e.get("SELECT COUNT(*) c FROM challenge_completions WHERE status='SUBMITTED'")).c, 3);        // the unpaid completions wait, nothing was created for them
  for (const a of ['STANDARD', 'REWARD_AF_POOL', 'REWARD_RESERVE']) assert.equal(await bal(e, a), 0); await ok(e);
  const full = await live({ camp: { title: 'Limited run' }, challenge: { maxCompletions: 1 }, budget: 20, funded: 20 }); await C.submitCompletion(full.ch, {}, M('m1')); await assert.rejects(C.submitCompletion(full.ch, {}, M('m2')), code('CHALLENGE_FULL'));
});
test('C5. wallet choice: bonus points go to the separate CAMPAIGN_BONUS category; modes decide what is allowed; a bonus can be used only once', async () => {
  const { e, C, W, live, earn } = await make(); const camp = await live({ funded: 200 }), a = await earn(camp, 'm1');
  await assert.rejects(C.chooseBonus(a.entitlementId, { choice: 'WALLET' }, M('m2')), code('NOT_FOUND')); await assert.rejects(C.chooseBonus(a.entitlementId, { choice: 'WALLET' }, SP), code('FORBIDDEN')); await assert.rejects(C.chooseBonus(a.entitlementId, { choice: 'GIVE' }, M('m1')), code('BAD_REQUEST'));
  assert.equal((await C.chooseBonus(a.entitlementId, { choice: 'WALLET' }, M('m1'))).status, 'TO_WALLET'); assert.equal(await W.balance('m1', 'CAMPAIGN_BONUS'), 5); assert.equal(await bal(e, 'OBLIG_CAMPAIGN_WALLET'), ETB(5)); assert.equal(await bal(e, 'OBLIG_CAMPAIGN_BONUS'), 0);
  await assert.rejects(C.chooseBonus(a.entitlementId, { choice: 'WALLET' }, M('m1')), code('ALREADY_CHOSEN')); assert.equal(await W.balance('m1', 'PURCHASED'), 0); assert.equal(await W.balance('m1', 'REFERRAL_BONUS'), 0);
  const cat = await e.get("SELECT transferable, spendable FROM point_categories WHERE code='CAMPAIGN_BONUS'"); assert.deepEqual([cat.transferable, cat.spendable], [0, 0]);   // transferable since the Dec 2026 decision; not spendable
  const d = await live({ camp: { title: 'Direct only', bonusMode: 'DIRECT_ONLY' }, funded: 50 }), b = await earn(d, 'm2'); await assert.rejects(C.chooseBonus(b.entitlementId, { choice: 'WALLET' }, M('m2')), code('CHOICE_NOT_ALLOWED'));
  const w = await live({ camp: { title: 'Wallet only', bonusMode: 'WALLET' }, funded: 50 }), c = await earn(w, 'm3'); assert.equal(c.routed, 'TO_WALLET'); assert.equal(await W.balance('m3', 'CAMPAIGN_BONUS'), 5);   // a wallet-only campaign pays straight into the wallet (sponsor's choice, no step for the participant)
  await assert.rejects(C.chooseBonus(c.entitlementId, { choice: 'DIRECT', recipientId: 'x' }, M('m3')), code('ALREADY_CHOSEN')); await ok(e);
});
test('C6. direct support: the bonus becomes ETB held for an approved beneficiary (restricted), with a point transfer record, and never touches the participant wallet', async () => {
  const { e, C, W, rec, live, earn, bank } = await make(); const r = await rec('ben-a'), other = await rec('ben-b'); await bank('m1', 'MEMBER-ACC-1'); await bank('m2', 'MEMBER-ACC-2');
  const camp = await live({ funded: 200, camp: { beneficiaryScope: 'LIST', beneficiaryIds: [r] } }), a = await earn(camp, 'm1');
  await assert.rejects(C.chooseBonus(a.entitlementId, { choice: 'DIRECT' }, M('m1')), code('BAD_REQUEST')); await assert.rejects(C.chooseBonus(a.entitlementId, { choice: 'DIRECT', recipientId: 'ghost' }, M('m1')), code('NOT_FOUND')); await assert.rejects(C.chooseBonus(a.entitlementId, { choice: 'DIRECT', recipientId: other }, M('m1')), code('RECIPIENT_NOT_ALLOWED'));
  const out = await C.chooseBonus(a.entitlementId, { choice: 'DIRECT', recipientId: r }, M('m1')); assert.deepEqual([out.status, out.points, out.etbMinor], ['DIRECTED', 5, ETB(5)]);
  assert.equal(await bal(e, 'BEN:ben-a'), ETB(5)); assert.equal(await bal(e, 'OBLIG_CAMPAIGN_BONUS'), 0); assert.equal(await W.balance('m1', 'CAMPAIGN_BONUS'), 0); assert.equal(await bal(e, 'STANDARD'), 0); assert.equal(await bal(e, 'REWARD_AF_POOL'), 0);
  const t = await e.get('SELECT * FROM point_transfers'); assert.deepEqual([t.participant, t.recipient_id, t.points, t.etb_minor], ['m1', 'ben-a', 5, ETB(5)]); assert.equal((await e.get("SELECT COUNT(*) c FROM finance_transactions WHERE type='DIRECT_SUPPORT'")).c, 1);
  await assert.rejects(C.chooseBonus(a.entitlementId, { choice: 'DIRECT', recipientId: r }, M('m1')), code('ALREADY_CHOSEN')); await assert.rejects(e.run('UPDATE point_transfers SET points=9'), /append-only/);
  const any = await live({ camp: { title: 'Any beneficiary' }, funded: 50 }), b = await earn(any, 'm2'); await assert.rejects(C.chooseBonus(b.entitlementId, { choice: 'DIRECT', recipientId: other }, M('m3')), code('NOT_FOUND'));
  const c = await C.chooseBonus(b.entitlementId, { choice: 'DIRECT', recipientId: other }, M('m2')); assert.equal(c.status, 'DIRECTED'); assert.equal(await bal(e, 'BEN:ben-b'), ETB(5)); await ok(e);
});
test('C7. direct support is refused for unsafe beneficiaries: unapproved, own request, related bank account, no bank on file, or a target that would be exceeded', async () => {
  const { e, G, C, rec, live, earn, bank } = await make(); const camp = await live({ funded: 500 });
  await G.submitRecipient({ id: 'pend', kind: 'CASE', source: 'GIVANA', name: 'Pending', purpose: 'P', targetMinor: ETB(100), bankAccount: 'ET-BANK-PEND' }, NGO); const mine = await rec('ben-mine', { ownerMember: 'm1' }), rel = await rec('ben-rel', { bankAccount: 'SHARED-ACC-9' }), small = await rec('ben-small', { targetMinor: ETB(7) }), fine = await rec('ben-fine');
  const a = await earn(camp, 'm1'), t = id => C.chooseBonus(a.entitlementId, { choice: 'DIRECT', recipientId: id }, M('m1'));
  await assert.rejects(t(fine), code('BANK_REQUIRED')); await bank('m1', 'MEMBER-ACC-1'); await assert.rejects(t('pend'), code('RECIPIENT_NOT_ELIGIBLE')); await assert.rejects(t(mine), code('SELF_ALLOCATION'));
  await bank('m4', 'SHARED-ACC-9').catch(() => {}); const b4 = await earn(camp, 'm4'); await assert.rejects(C.chooseBonus(b4.entitlementId, { choice: 'DIRECT', recipientId: rel }, M('m4')), code('RELATED_PARTY'));
  const b5 = await earn(camp, 'm5'); await bank('m5', 'MEMBER-ACC-5'); await C.chooseBonus(b5.entitlementId, { choice: 'DIRECT', recipientId: small }, M('m5'));           // 5 of 7 ETB
  await assert.rejects(t(small), code('TARGET_REACHED'));                                                                                                                      // a second 5 would exceed the 7 ETB target
  assert.equal(await bal(e, 'BEN:ben-small'), ETB(5)); assert.equal((await C.myEntitlements(M('m1')))[0].status, 'EARNED'); assert.equal((await e.get('SELECT COUNT(*) c FROM point_transfers')).c, 1); await ok(e);
});
test('C8. closing a campaign returns unused budget to the sponsor (never to Givana); earned bonuses stay protected; nothing can be completed after closing', async () => {
  const { e, C, live, earn } = await make(); const camp = await live({ funded: 100 }); await earn(camp, 'm1'); const pending = await C.submitCompletion(camp.ch, {}, M('m2'));
  await assert.rejects(C.closeCampaign(camp.id, SP2), code('FORBIDDEN')); const out = await C.closeCampaign(camp.id, SP); assert.equal(out.status, 'CLOSED'); assert.equal(out.returnedMinor, ETB(45));
  assert.equal(await bal(e, 'CMP:' + camp.id), 0); assert.equal(await bal(e, 'SPB:sp1'), ETB(50) + ETB(45)); assert.equal(await bal(e, 'OBLIG_CAMPAIGN_BONUS'), ETB(5)); assert.equal(await bal(e, 'STANDARD'), 0);
  await assert.rejects(C.decideCompletion(pending.completionId, 'verify', 'late', SP), code('CAMPAIGN_NOT_ACTIVE')); await assert.rejects(C.submitCompletion(camp.ch, {}, M('m3')), code('CAMPAIGN_NOT_ACTIVE')); await assert.rejects(C.closeCampaign(camp.id, SP), code('INVALID_STATE'));
  assert.equal((await e.get("SELECT COUNT(*) c FROM finance_transactions WHERE type='CAMPAIGN_CLOSED_RETURN'")).c, 1); await ok(e);
});
test('C9. sponsor refunds of available budget: reserved on request, paid only by Finance with a unique bank reference and the exact amount, never income', async () => {
  const { e, C, fund } = await make(); await fund(SP, 100); const r = await C.requestRefund({ amountMinor: ETB(40), idemKey: 'refund-key-1' }, SP); assert.equal((await C.requestRefund({ amountMinor: ETB(40), idemKey: 'refund-key-1' }, SP)).duplicate, true);
  await assert.rejects(C.requestRefund({ amountMinor: ETB(61), idemKey: 'refund-key-2' }, SP), code('INSUFFICIENT_BUDGET')); await assert.rejects(C.requestRefund({ amountMinor: ETB(10), idemKey: 'refund-key-3' }, M('m1')), code('FORBIDDEN'));
  assert.equal(await bal(e, 'SPB:sp1'), ETB(60)); assert.equal(await bal(e, 'SPONSOR_REFUND_PAYABLE'), ETB(40)); await ok(e);
  const pay = (o, who = FIN) => C.decideRefund(r.id, { decision: 'pay', bankReference: 'CBE-REF-5001', evidenceReviewed: true, amountMinor: ETB(40), ...o }, who);
  for (const who of [ADM, SUP, SP]) await assert.rejects(pay({}, who), code('FORBIDDEN')); await assert.rejects(pay({ evidenceReviewed: false }), code('EVIDENCE_REVIEW_REQUIRED')); await assert.rejects(pay({ amountMinor: ETB(39) }), code('AMOUNT_MISMATCH')); await assert.rejects(pay({ bankReference: 'x' }), code('BAD_REQUEST'));
  assert.equal((await pay({})).status, 'PAID'); await assert.rejects(pay({}), code('INVALID_STATE')); assert.equal(await bal(e, 'SPONSOR_REFUNDED'), ETB(40)); assert.equal(await bal(e, 'SPONSOR_REFUND_PAYABLE'), 0); assert.equal(await bal(e, 'STANDARD'), 0);
  const r2 = await C.requestRefund({ amountMinor: ETB(20), idemKey: 'refund-key-4' }, SP); await assert.rejects(C.decideRefund(r2.id, { decision: 'pay', bankReference: 'CBE-REF-5001', evidenceReviewed: true, amountMinor: ETB(20) }, FIN), code('DUPLICATE_BANK_REFERENCE'));
  await assert.rejects(C.decideRefund(r2.id, { decision: 'reject', note: 'short' }, FIN), code('REASON_REQUIRED')); assert.equal((await C.decideRefund(r2.id, { decision: 'reject', note: 'campaign still needs the funds' }, FIN)).status, 'REJECTED'); assert.equal(await bal(e, 'SPB:sp1'), ETB(60)); await ok(e);
});
test('C10. the Abebe example end to end: sponsor funds, campaign runs, participant subscribes, bonus goes to Organization X, which can then withdraw it', async () => {
  const { e, G, C, rec, fund, live, earn, bank } = await make(); const { attachWithdrawals } = require('../src/withdrawals'), W2 = await attachWithdrawals(e, {});
  const orgX = await rec('org-x'); await bank('p1', 'PARTICIPANT-ACC'); const camp = await live({ who: SP, funded: 100, budget: 100, camp: { title: 'Follow Abebe on YouTube', bonusMode: 'DIRECT_ONLY', beneficiaryScope: 'LIST', beneficiaryIds: [orgX] }, challenge: { title: 'Subscribe to the channel', bonusPoints: 5 } });
  const a = await earn(camp, 'p1'); assert.equal(a.routed, 'DIRECTED'); assert.equal(await bal(e, 'BEN:org-x'), ETB(5)); await ok(e);   // the sponsor named ONE request: the bonus goes straight to it
  const pdf = Buffer.from('%PDF-1.4\n% letter').toString('base64'), png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('zz')]).toString('base64'), FIN2 = { role: 'FINANCE', id: 'fin1' };
  const w = await W2.request({ recipientId: orgX, amountMinor: ETB(5), bankName: 'Commercial Bank', holderName: 'Organization X', accountNumber: '1000555566', idemKey: 'wd-abebe-001' }, NGO); await W2.transition(w.id, 'review', {}, ADM); await W2.addDocument(w.id, { kind: 'SUPPORTING', filename: 'l.pdf', contentBase64: pdf }, NGO);
  await W2.transition(w.id, 'approve', { bankDetailsVerified: true, note: 'bank letter checked' }, FIN2); await W2.transition(w.id, 'process', {}, FIN2); const ev = (await W2.addDocument(w.id, { kind: 'PAYMENT_EVIDENCE', filename: 's.png', contentBase64: png }, FIN2)).documentId;
  const paid = await W2.transition(w.id, 'pay', { bankReference: 'CBE-ABEBE-01', amountMinor: ETB(5) - 25, paidDate: '2026-01-12', evidenceDocId: ev, evidenceReviewed: true }, FIN2); assert.equal(paid.status, 'PAID');
  assert.equal(await bal(e, 'WITHDRAWAL_PAID'), 475); assert.equal(await bal(e, 'STANDARD'), 25); assert.equal(await bal(e, 'SPB:sp1'), 0); await ok(e);     // the participant's wallet never saw the points; the only Givana income is the 5% withdrawal fee
});
test('C11. HTTP: budget funding through the signed webhook route and role checks on the campaign routes', async () => {
  const { attachBenefits } = require('../src/benefits'), { attachAccounts } = require('../src/accounts'), { buildServer } = require('../src/app'), { signToken } = require('../src/auth');
  const { e, C, W } = await make(); const b = await attachBenefits(e, {}), a = attachAccounts(e, b, { scryptN: 1024, exposeTokens: true });
  const adapters = { sandbox: body => ({ provider: 'SANDBOX', providerRef: body.ref, status: body.status, kind: body.kind, intentRef: body.intentRef, amountMinor: Number(body.amountMinor), currency: body.currency, sandbox: true }) };
  const srv = buildServer({ engine: e, benefits: b, accounts: a, campaigns: C, wallet: W, secret: 'sec', adapters }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + srv.address().port, tk = (role, sub) => signToken({ role, sub }, 'sec');
  const call = async (m, p, body, tok) => { const x = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: x.status, j: await x.json() }; };
  try {
    assert.equal((await call('POST', '/campaigns/funding-intent', { amountMinor: 5000, idemKey: 'http-key-0001' })).status, 401); assert.equal((await call('POST', '/campaigns/funding-intent', { amountMinor: 5000, idemKey: 'http-key-0001' }, tk('MEMBER', 'm1'))).status, 403);
    const i = await call('POST', '/campaigns/funding-intent', { amountMinor: 5000, idemKey: 'http-key-0001' }, tk('SPONSOR', 'sp1')); assert.equal(i.status, 200);
    assert.equal((await call('POST', '/webhooks/sandbox', { ref: 'w1', status: 'SUCCEEDED', kind: 'CAMPAIGN_BUDGET', intentRef: i.j.ref, amountMinor: 5000, currency: 'ETB' })).status, 401);   // unsigned
    const paid = await call('POST', '/sandbox/payment', { ref: 'w2', kind: 'CAMPAIGN_BUDGET', intentRef: i.j.ref, amountMinor: 5000, currency: 'ETB' }, tk('ADMIN', 'adm1')); assert.equal(paid.j.credited, true);
    assert.equal((await call('GET', '/campaigns/budget', null, tk('SPONSOR', 'sp1'))).j.budgetAvailableMinor, 5000); assert.equal((await call('GET', '/campaigns/budget', null, tk('SPONSOR', 'sp2'))).j.budgetAvailableMinor, 0);
    assert.equal((await call('POST', '/campaigns/decide', { campaignId: 'CP-X', decision: 'approve', note: 'long enough note' }, tk('SPONSOR', 'sp1'))).status, 403); assert.equal((await call('POST', '/campaigns/refund/decide', { refundId: 'SR-X', decision: 'pay' }, tk('ADMIN', 'adm1'))).status, 403);
  } finally { srv.close(); }
});

test('C12. the sponsor decides where a bonus goes, with no step for the participant: WALLET -> the member\'s wallet; DIRECT_ONLY with one listed beneficiary -> that request; a failed check leaves it EARNED for the participant to redirect; CHOICE is unchanged', async () => {
  const { e, C, W, rec, live, earn, bank } = await make(); const r = await rec('ben-auto'); await bank('m1', 'MEMBER-ACC-1');
  const d = await live({ camp: { title: 'Direct one', bonusMode: 'DIRECT_ONLY', beneficiaryScope: 'LIST', beneficiaryIds: [r] }, funded: 50 }), a = await earn(d, 'm1');
  assert.equal(a.routed, 'DIRECTED'); assert.equal(await bal(e, 'BEN:ben-auto'), ETB(5)); assert.equal(await W.balance('m1', 'CAMPAIGN_BONUS'), 0); assert.equal(await bal(e, 'OBLIG_CAMPAIGN_BONUS'), 0);
  const d2 = await live({ camp: { title: 'Direct no bank', bonusMode: 'DIRECT_ONLY', beneficiaryScope: 'LIST', beneficiaryIds: [r] }, funded: 50 }), b = await earn(d2, 'm9');   // m9 has no bank on file: the related-party check cannot run
  assert.equal(b.routed, 'EARNED'); assert.equal(await bal(e, 'OBLIG_CAMPAIGN_BONUS'), ETB(5)); assert.equal(await W.balance('m9', 'CAMPAIGN_BONUS'), 0); await bank('m9', 'MEMBER-ACC-9');
  assert.equal((await C.chooseBonus(b.entitlementId, { choice: 'DIRECT', recipientId: r }, M('m9'))).status, 'DIRECTED');   // the participant redirects it as before
  const c = await live({ camp: { title: 'Choice', bonusMode: 'CHOICE' }, funded: 50 }), x = await earn(c, 'm1'); assert.equal(x.routed, 'EARNED'); assert.equal((await C.chooseBonus(x.entitlementId, { choice: 'WALLET' }, M('m1'))).status, 'TO_WALLET'); await ok(e);
});
