'use strict';
// The Super Admin's role/permission table, enforced on every request.
// Only differences from the built-in rules are stored, so an untouched table changes nothing.
// Unticking refuses the request. Ticking an extra box lets that staff role through as `as`, for that one request only,
// and only for permissions that move no money and verify no claim (grant: true).
const STAFF = ['MEDIA_MANAGER', 'ADMIN', 'FINANCE', 'EDIR_OFFICER', 'HONOR_REVIEWER'];
const ROLES = ['MEMBER', 'SPONSOR', 'CHARITY_PARTNER', 'EDIR_OFFICER', 'HONOR_REVIEWER', 'FINANCE', 'MEDIA_MANAGER', 'ADMIN'];
const PERMS = {
  'donation:create':     { def: ['MEMBER'], routes: [['POST', /^\/me\/wallet\/donate$/]] },
  'rewards:redeem':      { def: ['MEMBER'], routes: [['POST', /^\/me\/(wallet\/)?redeem$/]] },
  'store:manage':        { def: ['ADMIN'], grant: true, as: 'ADMIN', routes: [['POST', /^\/admin\/(product|store\/info|orders\/(fulfil|cancel))$/], ['GET', /^\/admin\/(orders|products)$/]] },
  'blog:manage':         { def: ['ADMIN', 'MEDIA_MANAGER'], grant: true, as: 'ADMIN', routes: [['POST', /^\/admin\/(blog|content)$/]] },
  'blog:delete':         { def: ['ADMIN', 'MEDIA_MANAGER'], grant: true, as: 'ADMIN', routes: [['POST', /^\/admin\/content\/remove$/]] },
  'sponsorship:manage': { def: ['ADMIN'], grant: true, as: 'ADMIN', routes: [['GET', /^\/admin\/sponsorship(\/overview|s)$/], ['POST', /^\/admin\/sponsorship(\/(plan|review)|s\/decide)$/]] },
  'audit:read':          { def: ['ADMIN'], grant: true, as: 'ADMIN', routes: [['GET', /^\/admin\/(audit|ledger)$/]] },
  'verification:review': { def: ['ADMIN'], grant: true, as: 'ADMIN', routes: [['POST', /^\/admin\/giving\/recipients\/[\w-]+\/(approve|reject|suspend|close)$/]] },
  'honor:review':        { def: ['HONOR_REVIEWER', 'ADMIN'], routes: [['GET', /^\/honor\/queues$/], ['POST', /^\/honor\/(achievements\/\d+\/review|applications\/\d+\/(stage|decide))$/]] },
  'edir:verify':         { def: ['EDIR_OFFICER'], routes: [['POST', /^\/edir\/claims\/\d+\/verify$/]] },
  'edir:approve':        { def: ['ADMIN'], routes: [['POST', /^\/edir\/claims\/\d+\/(approve|reject)$/]] },
  'edir:pay':            { def: ['FINANCE'], routes: [['POST', /^\/edir\/claims\/\d+\/pay$/]] },
  'payments:refund':     { def: ['ADMIN'], routes: [['POST', /^\/admin\/reverse\/\d+$/]] },
  'monthly:reveal':      { def: ['ADMIN'], routes: [['POST', /^\/admin\/reveal\/\d{4}-\d{2}$/]] },
};
async function attachPermissions(engine) {
  const { all, run, err, authorize, audit } = engine;
  const load = async () => { const r = (await all("SELECT body FROM site_content WHERE id='perms'"))[0]; return r ? JSON.parse(r.body) : {}; };
  const has = (saved, role, perm) => { const v = saved[role] && saved[role][perm]; return typeof v === 'boolean' ? v : PERMS[perm].def.includes(role); };
  const editable = (role, perm) => PERMS[perm].def.includes(role) || (!!PERMS[perm].grant && STAFF.includes(role));
  async function gate(actor, method, path) {
    if (!actor || actor.role === 'SUPER_ADMIN' || !ROLES.includes(actor.role)) return { actor };
    const readBlog = method === 'GET' && path === '/blog';   // staff who may edit the blog also see its drafts
    const perm = readBlog ? 'blog:manage' : Object.keys(PERMS).find(k => PERMS[k].routes.some(([m, re]) => m === method && re.test(path)));
    if (!perm) return { actor };
    const saved = await load(), allowed = has(saved, actor.role, perm);
    if (!allowed) return readBlog ? { actor: null } : { deny: perm };
    const extra = !!PERMS[perm].as && actor.role !== PERMS[perm].as;
    return { actor: extra && editable(actor.role, perm) ? { ...actor, role: PERMS[perm].as, actingFrom: actor.role } : actor };
  }
  const mine = async actor => { if (!actor) throw err('FORBIDDEN', 'sign in'); const saved = await load(); return { permissions: Object.keys(PERMS).filter(p => actor.role === 'SUPER_ADMIN' || (ROLES.includes(actor.role) && has(saved, actor.role, p))) }; };
  async function table(actor) {
    authorize(actor, 'SUPER_ADMIN'); const saved = await load();
    return { roles: ROLES, permissions: Object.keys(PERMS), cells: Object.fromEntries(ROLES.map(r => [r, Object.fromEntries(Object.keys(PERMS).map(p => [p, { on: has(saved, r, p), editable: editable(r, p) }]))])) };
  }
  async function save(d, actor) {
    authorize(actor, 'SUPER_ADMIN'); const next = {};
    if (!d || typeof d.cells !== 'object' || !d.cells) throw err('BAD_REQUEST', 'send the table');
    for (const [role, row] of Object.entries(d.cells)) for (const [perm, on] of Object.entries(row || {})) {
      if (!ROLES.includes(role) || !Object.hasOwn(PERMS, perm) || typeof on !== 'boolean') throw err('BAD_REQUEST', 'unknown role or permission');
      if (on === PERMS[perm].def.includes(role)) continue;
      if (!editable(role, perm)) throw err('BAD_REQUEST', role + ' cannot be given ' + perm);
      (next[role] = next[role] || {})[perm] = on;
    }
    await run("INSERT INTO site_content(id,kind,title,body,image,created_ms) VALUES ('perms','PERMS','-',?,'',?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", JSON.stringify(next), Date.now());
    await audit(actor, 'PERMISSIONS_SAVED', 'roles', next); return table(actor);
  }
  return { gate, mine, table, save };
}
module.exports = { attachPermissions, PERMS };
