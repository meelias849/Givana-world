'use strict';
// Finance Manager dashboard. FINANCE and SUPER_ADMIN only; every view, statement, report and check is written to the audit log.
// All figures come from the double-entry ledger. Nothing here moves money.
const OUT = "(a.kind='PAID_OUT' AND a.code NOT LIKE 'REDEEMED%') OR a.code='SPPAID'";
function attachFinanceDash(engine) {
  const { all, err, audit, clock = Date.now } = engine;
  const only = actor => { if (!actor || !['FINANCE', 'SUPER_ADMIN'].includes(actor.role)) throw err('FORBIDDEN', 'Finance Manager or Super Admin only'); };
  const birr = v => Number(v || 0) / 100;
  const month = t => new Date(Number(t)).toISOString().slice(0, 7);
  async function lines() {
    return all(`SELECT l.id AS id, l.ts_ms AS ts, l.type AS type, l.account AS account, l.amount_minor AS amount, a.label AS label, a.grp AS grp,
      CASE WHEN ${OUT} THEN 1 ELSE 0 END AS paidout FROM ledger l JOIN ledger_accounts a ON a.code=l.account ORDER BY l.id`);
  }
  // money in: what the outside-world counter account gave; money out: what reached a paid-out account
  const income = r => (r.account === 'EXTERNAL' && r.amount < 0 ? -r.amount : 0);
  const spent = r => (Number(r.paidout) === 1 && r.amount > 0 ? Number(r.amount) : r.account === 'EXTERNAL' && r.amount > 0 ? Number(r.amount) : 0);
  async function dashboard(actor) {
    only(actor);
    const rows = await lines(), now = month(clock()), months = new Map(), bal = new Map(), alloc = { STANDARD: 0, REWARD_AF_POOL: 0, REWARD_RESERVE: 0 };
    let inAll = 0, outAll = 0;
    for (const r of rows) {
      const m = month(r.ts), i = Number(income(r)), o = spent(r), c = months.get(m) || { month: m, income: 0, expenses: 0 };
      c.income += i; c.expenses += o; months.set(m, c); inAll += i; outAll += o;
      bal.set(r.account, (bal.get(r.account) || 0) + Number(r.amount));
      if (m === now && r.amount > 0 && r.account in alloc) alloc[r.account] += Number(r.amount);
    }
    const group = pred => [...new Set(rows.filter(pred).map(r => r.account))].reduce((n, a) => n + bal.get(a), 0);
    await audit(actor, 'FINANCE_DASHBOARD_VIEW', now);
    return { income: birr(inAll), expenses: birr(outAll), balance: birr(inAll - outAll), monthRevenue: birr((months.get(now) || {}).income),
      allocation: Object.fromEntries(Object.entries(alloc).map(([k, v]) => [k, birr(v)])),
      accounts: { standard: birr(bal.get('STANDARD')), reward: birr((bal.get('REWARD_AF_POOL') || 0) + (bal.get('OBLIG_AF') || 0)), edir: birr(group(r => r.grp === 'EDIR_BADGE' && Number(r.paidout) !== 1)), reserve: birr(bal.get('REWARD_RESERVE')) },
      months: [...months.values()].map(m => ({ month: m.month, income: birr(m.income), expenses: birr(m.expenses) })),
      recent: rows.filter(r => r.amount > 0 && r.account !== 'EXTERNAL').slice(-12).reverse().map(r => ({ ts: Number(r.ts), text: r.label, kind: Number(r.paidout) === 1 ? 'Paid out' : /PAYMENT|PURCHASE|FEE|INCOME|DONATION/.test(r.type) ? 'Income' : 'Transfer', amount: birr(r.amount), type: r.type })) };
  }
  async function statements(actor) {
    only(actor);
    const rows = await all('SELECT a.code AS code, a.label AS label, b.balance_minor AS n FROM ledger_accounts a JOIN ledger_balances b ON b.account=a.code ORDER BY a.code');
    await audit(actor, 'FINANCE_STATEMENT_VIEW', 'accounts');
    return { accounts: rows.map(r => ({ code: r.code, label: r.label, balance: birr(r.n) })) };
  }
  async function report(actor) {
    only(actor); const rows = await lines(); await audit(actor, 'FINANCE_REPORT_EXPORT', 'ledger', { lines: rows.length });
    return { rows: rows.slice(-5000).map(r => ({ date: new Date(Number(r.ts)).toISOString(), type: r.type, account: r.account, amountEtb: birr(r.amount) })) };
  }
  // the existing reconciliation is read-only; Finance may run it from here
  async function reconcile(actor) { only(actor); const r = await engine.reconcile({ role: 'ADMIN', id: actor.id }); await audit(actor, 'FINANCE_RECONCILE', 'accounts', { ok: r.ok }); return r; }
  return { dashboard, statements, report, reconcile };
}
module.exports = { attachFinanceDash };
