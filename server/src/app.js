 'use strict';
const http = require('node:http');
const { verifyToken, verifyWebhook } = require('./auth');
const M = require('./money');

// HTTP layer. Authority comes from the SIGNED token only (role + member id); nothing in a request body can raise privileges.
function buildServer({ finance: FD, portal: SPN, about: AB, revival: RV, cafe: CF, hub: HB, media: MD, idCard: IC, perms: PM, content: CT, projects: PJ, storeInfo: SI, treasury: TY, gate: GT, engine, benefits: B, giving: G, accounts: ACC, referrals: RF, purchases: PU, transfers: TR, pointsFlow: PF, live: LV, liveGames: LG, giftBox: GB, tasks: TK, taskPlay: TP, marketplace: MK, unified: UW, shop: SH, bankRecon: BR, beneficiaries: BN, withdrawals: WD, campaigns: CP, manualPay: MP, wallet: W, backup: BK, secret, env = 'sandbox', origin = '', adapters }) {
  const send = (res, code, obj, extra = {}) => { res.writeHead(code, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', ...(env === 'production' ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}), 'access-control-allow-origin': origin || 'null', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS', ...extra }); res.end(JSON.stringify(obj)); };
  // Simple in-memory sliding-window limiter (per process). Behind several instances, move this to a shared store.
  // Behind a load balancer every request arrives from the proxy's address, so the per-IP limits would hit everyone at once. With GIVANA_TRUST_PROXY=1 the
  // address the proxy appended (the right-most X-Forwarded-For entry) is used; it is off by default because anyone can send that header when there is no proxy.
  const clientIp = req => { if (process.env.GIVANA_TRUST_PROXY === '1') { const x = String(req.headers['x-forwarded-for'] || '').split(',').map(v => v.trim()).filter(Boolean); if (x.length) return x[x.length - 1]; } return req.socket.remoteAddress || '?'; };
  const hits = new Map();
  const limit = (key, max, windowMs) => { const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < windowMs); if (a.length >= max) throw Object.assign(new Error('too many requests'), { code: 'RATE_LIMITED' }); a.push(now); hits.set(key, a); if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k); };
  const readRaw = (req, max = 8e6) => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > max) { no(Object.assign(new Error('too large'), { code: 'BODY_TOO_LARGE' })); req.destroy(); } }); req.on('end', async () => await ok(b)); req.on('error', no); });
  const STATUS = { UNAUTHENTICATED: 401, LIVE_NOT_CONFIGURED: 503, FEATURE_DISABLED: 403, NOT_LIVE: 409, MEMBERS_ONLY: 403, MUTED: 403, NOT_WATCHING: 403, GUEST_LIMIT: 409, GAME_RUNNING: 409, GAME_CLOSED: 409, OUT_OF_TIME: 409, DUPLICATE_ANSWER: 409, NOT_OPEN_YET: 409, BOX_CLOSED: 409, BOX_FULL: 409, CONFIRM_PASSWORD: 403, NOT_FINISHED: 409, DUPLICATE_REFERENCE: 409, SEPARATION_OF_DUTIES: 403, TOO_MANY_OPEN: 429, PAYMENT_NOT_POSTED: 409, RECEIPT_REQUIRED: 422, BAD_RECEIPT: 422, ALREADY_CANCELLED: 409, ALREADY_DELIVERED: 409, BAD_STATUS: 400, REASON_REQUIRED: 422, PRODUCT_NOT_FOUND: 404, OUT_OF_STOCK: 409, REFUND_RULE_PENDING: 409, NO_RULE: 503, MISSING_STATEMENTS: 422, NO_BANK_ACCOUNTS: 409, ALREADY_DECIDED: 409, DUPLICATE_BANK_REFERENCE: 409, BELOW_MINIMUM: 422, SELF_TRANSFER: 422, NOT_TRANSFERABLE: 422, IDEM_CONFLICT: 409, NO_TRANSFER_RULE: 503, BAD_POLICY: 422, SELF_APPROVAL: 403, BAD_STATE: 409, BAD_AMOUNT: 422, UNKNOWN_CATEGORY: 422, INVALID_CREDENTIALS: 401, MFA_INVALID: 401, NOT_A_BACKUP: 400, BACKUP_VERSION: 400, BACKUP_PASSPHRASE_OR_DAMAGED: 400, PASSPHRASE_WEAK: 400, PASSPHRASE_MISMATCH: 400, BACKUP_TOO_LARGE: 413, MFA_CHALLENGE_INVALID: 401, MFA_NOT_CONFIGURED: 503, MFA_ALREADY_ENABLED: 409, MFA_NOT_STARTED: 409, SELF_RESET: 403, TOO_MANY_ATTEMPTS: 429, RATE_LIMITED: 429, EMAIL_NOT_VERIFIED: 403, INVALID_TOKEN: 400, WEAK_PASSWORD: 422, BAD_EMAIL: 422, PASSWORD_INVALID: 403, ACCOUNT_DISABLED: 403, EMAIL_TAKEN: 409, BAD_MEMBER_NO: 422, SELF_LOOKUP: 422, FORBIDDEN: 403, NOT_FOUND: 404, UNAUTHENTICATED: 401, INSUFFICIENT_POINTS: 409, OUT_OF_STOCK: 409, REVEAL_NOT_AUTHORIZED: 403, ACCOUNT_NOT_ACTIVE: 403, NOT_ELIGIBLE: 422, DUPLICATE_CLAIM: 409, INSUFFICIENT_FUNDS: 409, SEPARATION_OF_DUTIES: 403, BODY_TOO_LARGE: 413, FILE_TOO_LARGE: 413, FILE_TYPE_NOT_ALLOWED: 415, BAD_STATE: 409, NOT_PENDING: 409, SELF_ALLOCATION: 403, RELATED_PARTY: 403, BANK_REQUIRED: 409, TARGET_REACHED: 409, RECIPIENT_NOT_ELIGIBLE: 422, FEATURE_DISABLED: 403, RATE_NOT_APPROVED: 409, ALREADY_CONFIRMED: 409, ALLOCATION_TOTAL_MISMATCH: 422, OVER_ALLOCATION: 422, RECIPIENT_REQUIRED: 422, BANK_REVIEW_REQUIRED: 409, PAYOUTS_DISABLED: 403, AMOUNT_MISMATCH: 422, ALLOCATION_ALREADY_PAID: 409, IDEMPOTENCY_CONFLICT: 409, BAD_REQUEST: 400, BAD_CONFIG: 422, BAD_RULE: 422, UNKNOWN_ACCOUNT: 500, SECOND_APPROVER_REQUIRED: 403, CHECKLIST_INCOMPLETE: 422, RELEASE_GATE_NOT_APPROVED: 403, ALREADY_APPROVED: 409, ALREADY_RESOLVED: 409, INVALID_STATE: 409, SELF_APPROVAL: 403, INSUFFICIENT_BENEFICIARY_FUNDS: 409, RECIPIENT_NOT_ELIGIBLE: 409, DUPLICATE_BANK_REFERENCE: 409, AMOUNT_MISMATCH: 422, BANK_VERIFICATION_REQUIRED: 422, DOCUMENTS_REQUIRED: 422, EVIDENCE_REQUIRED: 422, EVIDENCE_REVIEW_REQUIRED: 422, BAD_BANK_ACCOUNT: 422, BAD_FILE: 422, REASON_REQUIRED: 422, SPONSOR_BUDGET_NOT_FUNDED: 409, CAMPAIGN_BUDGET_EXHAUSTED: 409, CAMPAIGN_NOT_ACTIVE: 409, CHALLENGE_FULL: 409, ALREADY_SUBMITTED: 409, ALREADY_CHOSEN: 409, CHOICE_NOT_ALLOWED: 403, RECIPIENT_NOT_ALLOWED: 403, SELF_ALLOCATION: 403, RELATED_PARTY: 403, BANK_REQUIRED: 422, TARGET_REACHED: 409, CONFLICT_OF_INTEREST: 403, INSUFFICIENT_BUDGET: 409, BAD_EVENT: 400 };
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') return send(res, 204, {});
      const url = new URL(req.url, 'http://x'), p = url.pathname, q = url.searchParams;
      const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
      const legacyOk = env !== 'production' || process.env.GIVANA_ALLOW_LEGACY_TOKENS === '1';   // hand-minted tokens (tools/mint-token.js) are a sandbox aid; production uses real sessions
      let actor = (legacyOk ? verifyToken(bearer, secret) : null) || (ACC ? await ACC.sessionActor(bearer) : null);
      const raw = req.method === 'POST' ? await readRaw(req) : '';
      let body = {}; try { body = raw ? JSON.parse(raw) : {}; } catch { return send(res, 400, { error: 'BAD_JSON' }); }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'BAD_JSON', message: 'a JSON object is required' });   // null, arrays and bare values would crash handlers that read fields
      let m;
      if (p === '/health') return send(res, 200, { ok: true, env });   // liveness: the process is up
      if (p === '/ready') { try { await engine.get('SELECT 1 AS ok'); return send(res, 200, { ok: true }); } catch { return send(res, 503, { ok: false }); } }   // readiness: the database answers (no detail is ever returned)
      if (PJ && p === '/projects' && req.method === 'GET') return send(res, 200, await PJ.published());
      if (CT && p === '/blog' && req.method === 'GET') return send(res, 200, await CT.blog(actor));
      if (PM && actor) { const g = await PM.gate(actor, req.method, p); if (g.deny) return send(res, 403, { error: 'FORBIDDEN', message: 'your role does not have the permission ' + g.deny }); actor = g.actor; }
      // until the month's reward is decided, a member can change nothing else
      if (RV && actor && actor.role === 'MEMBER' && req.method === 'POST' && p.startsWith('/me/') && !/^\/me\/(revival|giving)/.test(p) && (await RV.status(actor)).required) return send(res, 403, { error: 'REVIVAL_REQUIRED', message: 'decide your Revival reward first' });
      // a new member opens nothing else until the registration fee and first monthly contribution are approved
      if (GT && actor && actor.role === 'MEMBER' && (p.startsWith('/me/') || req.method === 'POST') && !/^\/(me\/(manual-payments|gate|profile|permissions|about-info)|auth\/)/.test(p) && (await GT.status(actor)).locked)
        return send(res, 403, { error: 'PAYMENT_REQUIRED', message: 'pay the registration fee and monthly contribution, then wait for approval' });
      if (CT && p === '/content' && req.method === 'GET') return send(res, 200, await CT.list(q.get('kind')));
      if (IC && p === '/id-check' && req.method === 'GET') { limit('idc:' + clientIp(req), 60, 60e3); return send(res, 200, await IC.check(q.get('code'))); }
      if (MD && p === '/videos' && req.method === 'GET') return send(res, 200, await MD.list(actor));
      if (HB && p === '/sponsorship' && req.method === 'GET') return send(res, 200, await HB.overview(actor));
      if (HB && p === '/games' && req.method === 'GET') return send(res, 200, await HB.games(actor));
      if (AB && p === '/stats/about' && req.method === 'GET') return send(res, 200, await AB.stats());
      if (p === '/public/policy' && req.method === 'GET') return send(res, 200, await B.publicPolicy());   // non-sensitive: amounts, thresholds, limits
      if (LV && req.method === 'POST' && p === '/webhooks/livekit') {   // signed by LiveKit; the SDK checks the signature on the RAW body; this route can only end a stream
        let r; try { r = await LV.webhook(raw, req.headers.authorization); } catch (e) { if (e && e.code === 'LIVE_NOT_CONFIGURED') return send(res, 503, { error: 'LIVE_NOT_CONFIGURED' }); return send(res, 401, { error: 'BAD_WEBHOOK_AUTH' }); }
        return send(res, 200, r);
      }
      if (req.method === 'POST' && (m = /^\/webhooks\/(\w+)$/.exec(p))) {
        const provider = m[1].toLowerCase(); const adapter = adapters[provider]; if (!adapter) return send(res, 404, { error: 'UNKNOWN_PROVIDER' });
        let ev;
        if (provider === 'chapa' && adapter && typeof adapter.verifyAndMap === 'function') {
          if (!adapter.authenticate(req.headers, raw)) return send(res, 401, { error: 'BAD_WEBHOOK_AUTH' });
          ev = await adapter.verifyAndMap(body);
        } else {
          if (!verifyWebhook(provider, raw, req.headers['x-givana-signature'])) return send(res, 401, { error: 'BAD_SIGNATURE' });
          ev = typeof adapter === 'function' ? await adapter(body) : await adapter.verifyAndMap(body);
        }
        if (ev.kind === 'POINT_PURCHASE') return PU ? send(res, 200, await PU.ingest(ev)) : send(res, 404, { error: 'NOT_FOUND' });
        if (ev.kind === 'MARKETPLACE_SALE') return MK ? send(res, 200, await MK.ingestSale(ev)) : send(res, 404, { error: 'NOT_FOUND' });
        if (ev.kind === 'CAMPAIGN_BUDGET') return CP ? send(res, 200, await CP.ingestFunding(ev)) : send(res, 404, { error: 'NOT_FOUND' });
        return send(res, 200, await engine.ingestPaymentEvent(ev));
      }
      if (ACC && req.method === 'POST' && (m = /^\/auth\/(register|verify-email|login\/mfa|login|logout|forgot-password|reset-password)$/.exec(p))) {
        const ip = clientIp(req); limit('auth:' + ip, 30, 60e3);
        if (m[1] === 'login/mfa') { limit('loginmfa:' + ip, 20, 10 * 60e3); return send(res, 200, await ACC.loginMfa(body)); }
        if (m[1] === 'login') { limit('login:' + String(body.email || '').toLowerCase(), 10, 10 * 60e3); return send(res, 200, await ACC.login(body)); }
        if (m[1] === 'register') { limit('reg:' + ip, 10, 3600e3); return send(res, 200, await ACC.register(body)); }
        if (m[1] === 'forgot-password') { limit('fp:' + String(body.email || '').toLowerCase(), 5, 3600e3); return send(res, 200, await ACC.forgotPassword(body)); }
        if (m[1] === 'verify-email') return send(res, 200, await ACC.verifyEmail(body.token));
        if (m[1] === 'reset-password') return send(res, 200, await ACC.resetPassword(body));
        return send(res, 200, await ACC.logout(bearer));
      }
      // ---- Givana Live. Watching a PUBLIC stream needs no sign-in; everything that moves points, publishes video or changes a stream needs a signed-in member. Rights are decided on the server, never by the page. ----
      if (LV && (p === '/live' || p.startsWith('/live/'))) {
        const who = actor ? actor.id : clientIp(req), M = () => { if (!actor) throw Object.assign(new Error('sign in as a member'), { code: 'UNAUTHENTICATED', isAppError: true }); if (actor.role !== 'MEMBER') throw Object.assign(new Error('members only'), { code: 'FORBIDDEN', isAppError: true }); return actor; };
        if (p === '/live/gifts' && req.method === 'GET') return send(res, 200, { gifts: await LV.giftCatalog() });
        if (p === '/live' && req.method === 'GET') return send(res, 200, await LV.list({ subjectType: q.get('subjectType') || undefined, subjectRef: q.get('subjectRef') || undefined, mine: q.get('mine') === '1', status: q.get('status') || undefined }, actor));
        if (p === '/live' && req.method === 'POST') { limit('lcreate:' + M().id, 20, 3600e3); return send(res, 200, await LV.create(body, actor)); }
        if (p === '/live/session/gift' && req.method === 'POST') { limit('lgs:' + M().id, 10, 3600e3); return send(res, 200, await LV.startGiftSession(body, actor)); }
        if (p === '/live/session/gift' && req.method === 'GET') return send(res, 200, await LV.giftSession(M()));
        if (p === '/live/me' && req.method === 'GET') return send(res, 200, await LV.me(M()));
        if (p === '/live/profile' && req.method === 'POST') { limit('lprof:' + M().id, 10, 3600e3); return send(res, 200, await LV.setProfile(body, actor)); }
        if (p === '/live/gift-boxes/mine' && req.method === 'GET') return send(res, 200, await GB.myHistory(M()));
        if ((m = /^\/live\/(LS-[0-9A-F]+)(?:\/(.*))?$/.exec(p))) {
          const id = m[1], sub = m[2] || '', K = req.method + ' ' + sub; let mm;
          if (K === 'POST recording') { M(); return send(res, 200, await LV.setRecording(id, body, actor)); }
          if (K === 'GET report') return send(res, 200, await LV.ads.report(id, actor));
          if (K === 'GET social') return send(res, 200, await LV.social(id, actor));
          if (K === 'POST like') { M(); limit('llike:' + who, 60, 60e3); return send(res, 200, await LV.like(id, body, actor)); }
          if (K === 'POST follow') { M(); limit('lfol:' + who, 30, 60e3); return send(res, 200, await LV.follow(id, body, actor)); }
          if (K === 'GET ') return send(res, 200, await LV.info(id, actor));
          if (K === 'POST join') { limit('ljoin:' + who, 40, 600e3); return send(res, 200, await LV.join(id, actor)); }
          if (K === 'GET state') { limit('lstate:' + who + ':' + id, 120, 60e3); return send(res, 200, await LV.state(id, { chatSince: q.get('chatSince'), giftSince: q.get('giftSince'), vid: q.get('vid') }, actor)); }
          if (K === 'POST start') return send(res, 200, await LV.start(id, M()));
          if (K === 'POST end') return send(res, 200, await LV.end(id, actor));
          if (K === 'POST chat') { limit('lchat:' + M().id, 40, 60e3); return send(res, 200, await LV.postChat(id, body.text, actor)); }
          if (K === 'POST report') { limit('lrep:' + M().id, 12, 3600e3); return send(res, 200, await LV.report(id, body, actor)); }
          if (K === 'POST moderators') return send(res, 200, await LV.addModerator(id, body.member, M(), body.memberNo));
          if (K === 'POST mute') return send(res, 200, await LV.muteMember(id, body, M()));
          if ((mm = /^POST chat\/(\d+)\/remove$/.exec(K))) return send(res, 200, await LV.removeChat(id, mm[1], M()));
          if (K === 'POST guest-invitations') { limit('linv:' + M().id, 60, 3600e3); return send(res, 200, await LV.inviteGuest(id, body, actor)); }
          if (K === 'POST guest-requests') { limit('lreq:' + M().id, 20, 3600e3); return send(res, 200, await LV.requestGuest(id, actor)); }
          if ((mm = /^POST guest-requests\/([\w-]+)\/(approve|reject)$/.exec(K))) return send(res, 200, await LV.decideRequest(id, mm[1], mm[2] === 'approve', M()));
          if (K === 'POST guest-invitation/accept') return send(res, 200, await LV.answerInvite(id, true, M()));
          if (K === 'POST guest-invitation/decline') return send(res, 200, await LV.answerInvite(id, false, M()));
          if ((mm = /^POST guests\/([\w-]+)\/remove$/.exec(K))) return send(res, 200, await LV.removeGuest(id, mm[1], M()));
          if ((mm = /^POST guests\/([\w-]+)\/rights$/.exec(K))) return send(res, 200, await LV.setGuestRights(id, mm[1], body, M()));
          if (K === 'POST guests/leave') return send(res, 200, await LV.leaveGuest(id, M()));
          if (K === 'GET guests/history') return send(res, 200, await LV.guestHistory(id, M()));
          if (K === 'POST gifts') { limit('lgift:' + M().id, 120, 600e3); return send(res, 200, await LV.sendGift(id, body, actor)); }
          if (K === 'POST games') { limit('lgame:' + M().id, 30, 3600e3); return send(res, 200, await LG.create(id, body, M())); }
          if ((mm = /^POST games\/(\d+)\/(start|end)$/.exec(K))) return send(res, 200, mm[2] === 'start' ? await LG.start(id, mm[1], M()) : await LG.endNow(id, mm[1], M()));
          if ((mm = /^POST games\/(\d+)\/answers$/.exec(K))) { limit('lans:' + M().id, 120, 60e3); return send(res, 200, await LG.answer(id, mm[1], body, M())); }
          if ((mm = /^GET games\/(\d+)\/results$/.exec(K))) return send(res, 200, await LG.results(id, mm[1], actor));
          if (K === 'POST gift-boxes/preview') return send(res, 200, await GB.preview(id, body, M()));
          if (K === 'POST gift-boxes') { limit('lbox:' + M().id, 20, 3600e3); return send(res, 200, await GB.create(id, body, body.idemKey, M())); }
          if (K === 'GET gift-boxes') return send(res, 200, await GB.list(id, actor));
          if ((mm = /^GET gift-boxes\/(\d+)\/status$/.exec(K))) return send(res, 200, await GB.status(id, mm[1], actor));
          if ((mm = /^POST gift-boxes\/(\d+)\/join$/.exec(K))) { limit('lbj:' + M().id, 60, 600e3); return send(res, 200, await GB.join(id, mm[1], M())); }
        }
      }
      if (!actor) return send(res, 401, { error: 'UNAUTHENTICATED' });
      // A staff session that has only a password (two-step sign-in not set up yet) may do nothing except set it up.
      if (actor.needsMfa && !/^\/auth\/mfa\//.test(p)) return send(res, 403, { error: 'MFA_SETUP_REQUIRED', message: 'set up two-step sign-in before using the staff screens' });
      if (ACC && p === '/auth/mfa/status' && req.method === 'GET') return send(res, 200, await ACC.mfaStatus(actor));
      if (ACC && req.method === 'POST' && (m = /^\/auth\/mfa\/(setup|enable|recovery-codes)$/.exec(p))) {
        limit('mfa:' + actor.id, 10, 10 * 60e3);
        if (m[1] === 'setup') return send(res, 200, await ACC.mfaSetup(actor, body));
        if (m[1] === 'enable') return send(res, 200, await ACC.mfaEnable(actor, body));
        return send(res, 200, await ACC.mfaNewRecoveryCodes(actor, body));
      }
      if (ACC && p === '/admin/mfa/reset' && req.method === 'POST') return send(res, 200, await ACC.resetMfa(body, actor));
      if (BK && p === '/admin/backup' && req.method === 'POST') {   // encrypted download of the whole database; Super Admin, password re-checked, audited
        limit('backuptry:' + actor.id, 10, 10 * 60e3);   // every attempt, right or wrong, so the password and passphrase cannot be guessed here
        { const now = Date.now(), done = (hits.get('backup:' + actor.id) || []).filter(t => now - t < 60 * 60e3); if (done.length >= 3) throw Object.assign(new Error('too many requests'), { code: 'RATE_LIMITED' }); }   // at most 3 finished downloads per hour
        const out = await BK.create(body, actor);
        limit('backup:' + actor.id, 3, 60 * 60e3);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="' + out.filename + '"', 'content-length': out.file.length, 'x-backup-sha256': out.sha256, 'x-backup-rows': String(out.rows), 'access-control-expose-headers': 'content-disposition,x-backup-sha256,x-backup-rows', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'access-control-allow-origin': origin || 'null' });
        return res.end(out.file);
      }
      // A deceased or deactivated member cannot use ordinary member actions.
      if (actor.role === 'MEMBER') { const mm = await B.getMember(actor.id); if (mm && mm.status !== 'ACTIVE' && !/^\/(me\/manual-payments|manual-payments\/info)/.test(p) && !(req.method === 'GET' && p === '/me/claims')) return send(res, 403, { error: 'ACCOUNT_NOT_ACTIVE' }); }
      const id = n => Number(m[n]);
      const R = (method, re, fn) => { if (req.method !== method) return false; m = re.exec(p); if (!m) return false; return fn; };
      // ---- existing finance routes ----
      if (p === '/me/points' && req.method === 'GET') return send(res, 200, { total: await engine.pointsBalance(actor.id), legacy: await engine.pointsBalance(actor.id, 'RESERVE'), af: await engine.pointsBalance(actor.id, 'AF') });
      if ((m = /^\/me\/period\/(\d{4}-\d{2})$/.exec(p))) return send(res, 200, await engine.memberResult(actor.id, m[1]));
      if (SH && p === '/me/products' && req.method === 'GET') return send(res, 200, await SH.products(actor));
      if (SH && p === '/me/redemptions' && req.method === 'GET') return send(res, 200, await SH.myRedemptions(actor));
      if (p === '/me/redeem' && req.method === 'POST') {
        if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); limit('redeem:' + actor.id, 30, 3600e3);
        if (typeof body.productId !== 'string' || typeof body.idemKey !== 'string' || body.idemKey.length < 8 || body.idemKey.length > 80) return send(res, 400, { error: 'BAD_REQUEST', message: 'productId and an idemKey of 8 to 80 characters are required' });
        return send(res, 200, await engine.redeem({ member: actor.id, productId: body.productId, idemKey: body.idemKey }));
      }
      if (p === '/admin/balances') return send(res, 200, await engine.balances(actor));
      if (p === '/admin/reconcile') return send(res, 200, await engine.reconcile(actor));
      if (p === '/admin/ledger') return send(res, 200, await engine.ledgerPage(actor, Math.min(+q.get('limit') || 100, 500), +q.get('offset') || 0));
      if (p === '/admin/pending') return send(res, 200, await engine.pendingRewards(actor));
      if (p === '/admin/audit') return send(res, 200, await engine.auditPage(actor));
      if (p === '/admin/config' && req.method === 'GET') return send(res, 200, await engine.getConfig(actor));
      if (p === '/admin/config' && req.method === 'POST') return send(res, 200, { ok: await engine.setConfig(body.key, body.value, actor) });
      if (p === '/admin/approve-policy' && req.method === 'POST') return send(res, 200, (await engine.approvePolicy(body.name, actor)) || { ok: true });
      if ((m = /^\/admin\/reveal\/(\d{4}-\d{2})$/.exec(p)) && req.method === 'POST') return send(res, 200, await engine.revealMonth(m[1], actor));
      if ((m = /^\/admin\/reverse\/(\d+)$/.exec(p)) && req.method === 'POST') return send(res, 200, await engine.reversePayment(+m[1], body.reason, actor));
      if (p === '/admin/grant' && req.method === 'POST') return send(res, 200, await engine.adminGrant(body, actor));
      if (p === '/admin/products' && req.method === 'GET') return send(res, 200, await engine.listProducts(actor));
      if (p === '/admin/orders' && req.method === 'GET') return send(res, 200, await engine.listOrders(actor, q.get('status') || undefined));
      if (p === '/admin/orders/fulfil' && req.method === 'POST') return send(res, 200, ((await engine.setFulfillment(body.orderId, body.status, actor)), { ok: true }));
      if (p === '/admin/orders/cancel' && req.method === 'POST') return send(res, 200, await engine.cancelRedemption(body.orderId, body.reason, actor));
      if (p === '/admin/product' && req.method === 'POST') return send(res, 200, ((await engine.upsertProduct(body, actor)), { ok: true }));
      if (p === '/sandbox/payment' && req.method === 'POST' && env !== 'production') { engine.authorize(actor, 'ADMIN'); const ev = adapters.sandbox({ ...body, status: body.status || 'SUCCEEDED' }); return send(res, 200, ev.kind === 'POINT_PURCHASE' && PU ? await PU.ingest(ev) : ev.kind === 'MARKETPLACE_SALE' && MK ? await MK.ingestSale(ev) : ev.kind === 'CAMPAIGN_BUDGET' && CP ? await CP.ingestFunding(ev) : await engine.ingestPaymentEvent(ev)); }
      // ---- Member Benefits: member side (the member id always comes from the token) ----
      if (p === '/me/benefits/overview' && req.method === 'GET') return send(res, 200, await B.overview(actor.id, actor));
      if (p === '/me/continuity' && req.method === 'GET') return send(res, 200, await B.continuitySummary(actor.id, actor));
      if (p === '/me/family' && req.method === 'GET') return send(res, 200, await B.getFamily(actor.id, actor));
      if (p === '/me/family/registry' && req.method === 'POST') return send(res, 200, { ids: await B.submitFamilyRegistry({ member: actor.id, records: body.records }, actor) });
      if (p === '/me/family/additions' && req.method === 'POST') return send(res, 200, { id: await B.requestFamilyAddition({ member: actor.id, person: body.person, reason: body.reason }, actor) });
      if (p === '/me/family/beneficiary' && req.method === 'POST') return send(res, 200, { ok: await B.designateBeneficiary({ member: actor.id, familyId: body.familyId }, actor) });
      if ((m = /^\/me\/family\/(\d+)\/update$/.exec(p)) && req.method === 'POST') return send(res, 200, { ok: await B.updateFamilyRecord(+m[1], body, actor) });
      if (p === '/evidence' && req.method === 'POST') { const owner = actor.role === 'MEMBER' ? actor.id : body.ownerMember; return send(res, 200, { id: await B.uploadEvidence({ ownerMember: owner, kind: body.kind, bytes: Buffer.from(String(body.base64 || ''), 'base64') }, actor) }); }
      if ((m = /^\/evidence\/([0-9a-f]{32})$/.exec(p)) && req.method === 'GET') { const f = await B.readEvidence(m[1], actor); res.writeHead(200, { 'content-type': f.mime, 'content-disposition': 'attachment', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' }); return res.end(f.bytes); }
      if (p === '/me/death-reports' && req.method === 'POST') return send(res, 200, { id: await B.reportDeath(body, actor) });
      if (p === '/me/claims' && req.method === 'POST') return send(res, 200, await B.submitClaim({ ...body }, actor));
      if (p === '/me/claims' && req.method === 'GET') return send(res, 200, await B.myClaims(actor));
      if ((m = /^\/claims\/(\d+)$/.exec(p)) && req.method === 'GET') return send(res, 200, await B.getClaim(+m[1], actor));
      if (p === '/me/achievements' && req.method === 'POST') return send(res, 200, { id: await B.submitAchievement(await B.checkAchievement(body, actor.id), actor) });
      if (p === '/me/achievements' && req.method === 'GET') return send(res, 200, await B.myAchievements(actor));
      if (p === '/me/badges' && req.method === 'GET') return send(res, 200, await B.myBadges(actor));
      if (p === '/me/badges/apply' && req.method === 'POST') return send(res, 200, await B.applyForBadge({ ...body, member: actor.id }, actor));
      if ((m = /^\/me\/badges\/eligibility\/(\w+)$/.exec(p)) && req.method === 'GET') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); return send(res, 200, await B.badgeEligibility(actor.id, m[1].toUpperCase())); }
      // ---- staff: Edir Officer / Admin / Finance / Honor reviewer ----
      if (p === '/edir/queues' && req.method === 'GET') return send(res, 200, await B.listEdirQueues(actor));
      if (p === '/honor/queues' && req.method === 'GET') return send(res, 200, await B.listHonorQueues(actor));
      if (p === '/edir/claims' && req.method === 'GET') return send(res, 200, await B.listClaims(actor, q.get('status')));
      if ((m = /^\/edir\/claims\/(\d+)\/(verify|approve|reject|beneficiary-exception|pay|close)$/.exec(p)) && req.method === 'POST') {
        const cid = +m[1], a = m[2];
        if (a === 'verify') return send(res, 200, { ok: await B.verifyClaim(cid, body, actor) });
        if (a === 'approve') return send(res, 200, await B.approveClaim(cid, body, actor));
        if (a === 'reject') return send(res, 200, { ok: await B.rejectClaim(cid, body.reason, actor) });
        if (a === 'beneficiary-exception') return send(res, 200, { ok: await B.setBeneficiaryException(cid, body, actor) });
        if (a === 'pay') return send(res, 200, await B.confirmPayment(cid, body, actor));
        return send(res, 200, { ok: await B.closeClaim(cid, actor) });
      }
      if ((m = /^\/edir\/funding\/(\d+)$/.exec(p)) && req.method === 'GET') return send(res, 200, await B.fundingStatus(+m[1], actor));
      if ((m = /^\/edir\/family\/(.+)$/.exec(p)) && req.method === 'GET') return send(res, 200, await B.getFamily(decodeURIComponent(m[1]), actor));
      if ((m = /^\/edir\/family-records\/(\d+)\/verify$/.exec(p)) && req.method === 'POST') return send(res, 200, { ok: await B.verifyFamilyRecord(+m[1], body.decision, body.reason, actor) });
      if ((m = /^\/edir\/family-additions\/(\d+)\/decide$/.exec(p)) && req.method === 'POST') return send(res, 200, { familyId: await B.decideFamilyAddition(+m[1], !!body.approve, body.reason, actor) });
      if ((m = /^\/edir\/deaths\/(\d+)\/verify$/.exec(p)) && req.method === 'POST') return send(res, 200, { ok: await B.verifyDeath(+m[1], body.decision, body.reason, actor) });
      if ((m = /^\/edir\/members\/(.+)\/(deactivate-deceased|deactivate-inactive|reactivate)$/.exec(p)) && req.method === 'POST') { const mem = decodeURIComponent(m[1]); if (m[2] === 'deactivate-deceased') return send(res, 200, { ok: await B.deactivateDeceasedMember(mem, body.deathReportId, actor) }); if (m[2] === 'deactivate-inactive') return send(res, 200, { ok: await B.deactivateInactive(mem, body.reason, actor) }); return send(res, 200, { ok: await B.reactivateMember(mem, body.reason, actor) }); }
      if (p === '/edir/inactivity-candidates' && req.method === 'GET') return send(res, 200, await B.inactivityCandidates(actor));
      if ((m = /^\/honor\/achievements\/(\d+)\/review$/.exec(p)) && req.method === 'POST') return send(res, 200, { ok: await B.reviewAchievement(+m[1], body.decision, body.reason, actor) });
      if (p === '/honor/applications' && req.method === 'GET') return send(res, 200, await B.listBadgeApplications(actor, q.get('status'), q.get('level')));
      if ((m = /^\/me\/badges\/(\d+)\/submit$/.exec(p)) && req.method === 'POST') return send(res, 200, await B.submitDraft(+m[1], body, actor));
      if ((m = /^\/honor\/applications\/(\d+)\/stage$/.exec(p)) && req.method === 'POST') return send(res, 200, await B.stageBadge(+m[1], body.stage, body.reason, actor));
      if ((m = /^\/honor\/applications\/(\d+)$/.exec(p)) && req.method === 'GET') return send(res, 200, await B.badgeDetail(+m[1], actor));
      if ((m = /^\/honor\/applications\/(\d+)\/decide$/.exec(p)) && req.method === 'POST') return send(res, 200, await B.decideBadge(+m[1], !!body.approve, body.reason, actor));
      // ---- policy & corrections ----
      if (p === '/admin/policies' && req.method === 'GET') return send(res, 200, await B.getPolicies(actor));
      if (p === '/admin/policies' && req.method === 'POST') return send(res, 200, { id: await B.setPolicy(body.kind, body.data, body.effectiveMs, body.reason, actor) });
      if (p === '/admin/policies/golden' && req.method === 'POST') return send(res, 200, { id: await B.confirmGoldenPolicy(body.rule, body.reason, actor) });
      if (p === '/admin/family-exception' && req.method === 'POST') return send(res, 200, { ok: await B.grantFamilyException(body, actor) });
      if (p === '/admin/continuity-corrections' && req.method === 'POST') return send(res, 200, { id: await B.proposeContinuityCorrection(body, actor) });
      if ((m = /^\/admin\/continuity-corrections\/(\d+)\/approve$/.exec(p)) && req.method === 'POST') return send(res, 200, { ok: await B.approveContinuityCorrection(+m[1], actor) });
      // ---- system jobs (scheduler / auth service, role SYSTEM) ----
      if (p === '/system/close-due' && req.method === 'POST') return send(res, 200, { closed: await B.closeAllDue(actor) });
      if (p === '/system/register-member' && req.method === 'POST') return send(res, 200, await B.registerMember(body, actor));
      if (ACC) {
        if (p === '/me/member-id' && req.method === 'GET') return send(res, 200, await ACC.myMemberNo(actor));
        if (p === '/members/lookup' && req.method === 'POST') { limit('lookup:' + actor.id, 20, 60e3); return send(res, 200, await ACC.lookupMemberNo(actor, body.memberNo)); }
        if (p === '/system/backfill-member-ids' && req.method === 'POST') return send(res, 200, await ACC.backfillMemberNos(actor));
        if (p === '/admin/staff' && req.method === 'POST') return send(res, 200, await ACC.createStaff(body, actor));
      }
      if (RF) {
        if (p === '/me/referral' && req.method === 'GET') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); return send(res, 200, await RF.myReferral(actor.id)); }
        if (p === '/admin/referrals/report' && req.method === 'GET') return send(res, 200, await RF.adminReport(actor));
        if (p === '/admin/referrals/policies' && req.method === 'GET') return send(res, 200, await RF.listPolicies(actor));
        if (p === '/admin/referrals/policies' && req.method === 'POST') return send(res, 200, await RF.proposePolicy(body, actor));
        if ((m = /^\/admin\/referrals\/policies\/(\d+)\/(approve|reject)$/.exec(p)) && req.method === 'POST') return send(res, 200, m[2] === 'approve' ? await RF.approvePolicy(+m[1], actor) : await RF.rejectPolicy(+m[1], actor));
        if (p === '/admin/referrals/disable' && req.method === 'POST') return send(res, 200, await RF.deactivatePolicy(actor));
      }
      if (UW && p === '/me/wallet' && req.method === 'GET') return send(res, 200, await UW.myWallet(actor, { source: q.get('source'), limit: q.get('limit') }));
      if (W && p === '/me/wallet' && req.method === 'GET') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); return send(res, 200, { balances: await W.balances(actor.id) }); }
      if (MP) {   // ---- manual payments (bank transfer / mobile money until a digital provider exists): member reports, an Admin checks, a different Super Admin approves ----
        if (IC && p === '/me/id-card' && req.method === 'GET') return send(res, 200, await IC.mine(actor));
      if (IC && p === '/me/id-card' && req.method === 'POST') return send(res, 200, await IC.save(body, actor));
      if (IC && p === '/admin/id-card/block' && req.method === 'POST') return send(res, 200, await IC.block(body, actor));
      if (IC && p === '/admin/id-card/blocked' && req.method === 'GET') return send(res, 200, await IC.blockedList(actor));
      if (MD && p === '/me/videos' && req.method === 'POST') { limit('vid:' + (actor && actor.id), 10, 3600e3); return send(res, 200, await MD.start(body, actor)); }
      if (MD && p === '/admin/videos/review' && req.method === 'POST') return send(res, 200, await MD.review(body, actor));
      if (MD && p === '/admin/videos/limits' && req.method === 'POST') return send(res, 200, await MD.setConfig(body, actor));
      if (MD && p === '/me/address' && req.method === 'GET') return send(res, 200, await MD.address(null, actor));
      if (MD && p === '/me/address' && req.method === 'POST') return send(res, 200, await MD.address(body || {}, actor));
      if (HB && p === '/me/sponsorship' && req.method === 'POST') { limit('spa:' + (actor && actor.id), 10, 3600e3); return send(res, 200, await HB.apply(body, actor)); }
      if (HB && p === '/me/games' && req.method === 'POST') return send(res, 200, await HB.saveGame(body, actor));
      if (HB && p === '/admin/sponsorships' && req.method === 'GET') return send(res, 200, await HB.list(actor));
      if (HB && p === '/admin/sponsorships/decide' && req.method === 'POST') return send(res, 200, await HB.decide(body, actor));
      if (HB && p === '/admin/fx' && req.method === 'POST') return send(res, 200, await HB.setRate(body, actor));
      if (HB && p === '/admin/help-fee' && req.method === 'POST') return send(res, 200, await HB.setFee(body, actor));
      if (RV && p === '/me/revival' && req.method === 'GET') return send(res, 200, await RV.status(actor));
      if (RV && p === '/me/rewards' && req.method === 'GET') return send(res, 200, await RV.shop(actor));
      if (RV && p === '/me/rewards/redeem' && req.method === 'POST') { limit('rw:' + (actor && actor.id), 20, 3600e3); return send(res, 200, await RV.redeem(body, actor)); }
      if (RV && p === '/me/revival/choose' && req.method === 'POST') return send(res, 200, await RV.choose(body, actor));
      if (RV && p === '/admin/revival' && req.method === 'GET') return send(res, 200, await RV.settings(actor));
      if (RV && p === '/admin/revival' && req.method === 'POST') return send(res, 200, await RV.configure(body || {}, actor));
      if (AB && p === '/me/about-info' && req.method === 'GET') return send(res, 200, await AB.info(null, actor));
      if (AB && p === '/me/about-info' && req.method === 'POST') return send(res, 200, await AB.info(body || {}, actor));
      if (SPN && p === '/me/sponsor' && req.method === 'GET') return send(res, 200, await SPN.portal(actor));
      if (SPN && p === '/me/sponsor' && req.method === 'POST') { limit('spreg:' + (actor && actor.id), 10, 3600e3); return send(res, 200, await SPN.register(body, actor)); }
      if (SPN && p === '/admin/sponsorship/overview' && req.method === 'GET') return send(res, 200, await SPN.manage(actor));
      if (SPN && p === '/admin/sponsorship/plan' && req.method === 'POST') return send(res, 200, await SPN.savePlan(body, actor));
      if (SPN && p === '/admin/sponsorship/review' && req.method === 'POST') return send(res, 200, await SPN.review(body, actor));
      if (SPN && p === '/admin/sponsorship/payment' && req.method === 'POST') return send(res, 200, await SPN.verifyPayment(body, actor));
      if (FD && p === '/finance/dashboard' && req.method === 'GET') return send(res, 200, await FD.dashboard(actor));
      if (FD && p === '/finance/statements' && req.method === 'GET') return send(res, 200, await FD.statements(actor));
      if (FD && p === '/finance/report' && req.method === 'GET') return send(res, 200, await FD.report(actor));
      if (FD && p === '/finance/reconcile' && req.method === 'GET') return send(res, 200, await FD.reconcile(actor));
      if (CF && p === '/me/cafe/find' && req.method === 'GET') return send(res, 200, await CF.find(q.get('id'), actor));
      if (CF && p === '/me/cafe/pay' && req.method === 'POST') { limit('cafe:' + (actor && actor.id), 20, 3600e3); return send(res, 200, await CF.pay(body, actor)); }
      if (CF && p === '/me/cafe/item' && req.method === 'POST') { limit('item:' + (actor && actor.id), 120, 3600e3); return send(res, 200, await CF.saveItem(body || {}, actor)); }
      if (CF && p === '/me/cafe/wallet' && req.method === 'GET') return send(res, 200, await CF.wallet(actor));
      if (CF && p === '/me/cafe/withdraw' && req.method === 'POST') { limit('cafew:' + (actor && actor.id), 10, 3600e3); return send(res, 200, await CF.request(body, actor)); }
      if (CF && p === '/admin/cafe/payouts' && req.method === 'GET') return send(res, 200, await CF.payouts(actor));
      if (CF && p === '/admin/cafe/payouts/decide' && req.method === 'POST') return send(res, 200, await CF.decide(body, actor));
      if (PM && p === '/me/permissions' && req.method === 'GET') return send(res, 200, await PM.mine(actor));
      if (PM && p === '/admin/permissions' && req.method === 'GET') return send(res, 200, await PM.table(actor));
      if (PM && p === '/admin/permissions' && req.method === 'POST') return send(res, 200, await PM.save(body, actor));
      if (CT && p === '/admin/blog' && req.method === 'POST') return send(res, 200, await CT.saveBlog(body, actor));
      if (CT && p === '/admin/content' && req.method === 'POST') return send(res, 200, await CT.add(body, actor));
      if (CT && p === '/admin/content/remove' && req.method === 'POST') return send(res, 200, await CT.remove(body, actor));
      if (p === '/admin/staff' && req.method === 'GET') return send(res, 200, await ACC.listStaff(actor));
      if (p === '/admin/staff/role' && req.method === 'POST') return send(res, 200, await ACC.setStaffRole(body, actor));
      if (SI && p === '/store/info' && req.method === 'GET') return send(res, 200, await SI.list(actor));
        if (SI && p === '/admin/store/info' && req.method === 'POST') return send(res, 200, await SI.set(body, actor));
        if (TY && p === '/payment-accounts' && req.method === 'GET') return send(res, 200, await TY.payTo(actor));
        if (PJ && p === '/admin/projects' && req.method === 'GET') return send(res, 200, await PJ.list(actor));
        if (PJ && p === '/admin/projects' && req.method === 'POST') return send(res, 200, await PJ.save(body, actor));
        if (PJ && p === '/admin/projects/status' && req.method === 'POST') return send(res, 200, await PJ.setStatus(body, actor));
        if (TY && p === '/admin/treasury/banks' && req.method === 'POST') return send(res, 200, await TY.addBank(body, actor));
        if (TY && p === '/admin/treasury' && req.method === 'GET') return send(res, 200, await TY.overview(actor));
        if (TY && p === '/admin/treasury/accounts' && req.method === 'POST') return send(res, 200, await TY.addAccount(body, actor));
        if (TY && (m = /^\/admin\/treasury\/accounts\/([\w-]+)$/.exec(p)) && req.method === 'POST') return send(res, 200, await TY.changeAccount(m[1], body, actor));
        if (TY && p === '/admin/treasury/moves' && req.method === 'POST') return send(res, 200, await TY.move(body, actor));
        if (TY && (m = /^\/admin\/treasury\/moves\/([\w-]+)$/.exec(p)) && req.method === 'POST') return send(res, 200, await TY.decide(m[1], body, actor));
        if (GT && /^\/me\/(gate|profile)(\/skip)?$/.test(p)) {
          if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' });
          if (p === '/me/gate' && req.method === 'GET') return send(res, 200, await GT.status(actor));
          if (p === '/me/gate/skip' && req.method === 'POST') return send(res, 200, await GT.skip(actor));
          if (p === '/me/profile' && req.method === 'POST') { limit('prof:' + actor.id, 20, 60e3); return send(res, 200, await GT.save(body, actor)); }
        }
        if (p === '/manual-payments/info' && req.method === 'GET') return send(res, 200, await MP.settings());
        if (p === '/me/manual-payments' && req.method === 'GET') return send(res, 200, await MP.mine(actor.id));
        if (p === '/me/manual-payments' && req.method === 'POST') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); if (GT) await GT.order(actor, body && body.kind); const cc = GT ? await GT.country(actor.id) : ''; if (cc && cc !== 'ET') return send(res, 400, { error: 'BAD_CURRENCY', message: 'ETB payments are only for members registered in Ethiopia' }); limit('manualpay:' + actor.id, 10, 3600e3); return send(res, 200, await MP.submit({ member: actor.id, kind: body.kind, amount: body.amount, bankReference: body.bankReference, paidOn: body.paidOn, caseId: body.caseId, receipt: body.receipt, idemKey: body.idemKey })); }
        if ((m = /^\/me\/manual-payments\/(\d+)\/cancel$/.exec(p)) && req.method === 'POST') return send(res, 200, await MP.cancel(m[1], actor.id));
        if (p === '/admin/manual-payments' && req.method === 'GET') return send(res, 200, await MP.adminList(actor, q.get('status')));
        if (p === '/admin/manual-payments/config' && req.method === 'POST') return send(res, 200, await MP.configure(body, actor));
        if ((m = /^\/admin\/manual-payments\/(\d+)\/receipt$/.exec(p)) && req.method === 'GET') return send(res, 200, await MP.receipt(m[1], actor));
        if ((m = /^\/admin\/manual-payments\/(\d+)\/verify$/.exec(p)) && req.method === 'POST') return send(res, 200, await MP.verify(m[1], body, actor));
        if ((m = /^\/admin\/manual-payments\/(\d+)\/approve$/.exec(p)) && req.method === 'POST') return send(res, 200, await MP.approve(m[1], actor));
        if ((m = /^\/admin\/manual-payments\/(\d+)\/reject$/.exec(p)) && req.method === 'POST') return send(res, 200, await MP.reject(m[1], body.reason, actor));
      }
      {   // ---- finance foundation: accounts, bank accounts, versioned rates, release gates (role checks live in the functions) ----
        const FN = engine.foundation;
        if (p === '/admin/finance/accounts' && req.method === 'GET') return send(res, 200, await FN.accountsOverview(actor));
        if (p === '/admin/finance/bank-accounts' && req.method === 'GET') return send(res, 200, await FN.bankAccounts(actor));
        if (p === '/admin/finance/bank-accounts' && req.method === 'POST') return send(res, 200, await FN.createBankAccount(body, actor));
        if (p === '/admin/finance/account-home' && req.method === 'POST') return send(res, 200, { ok: await FN.setAccountHome(body.account, body.bank, actor) });
        if (p === '/admin/rules' && req.method === 'GET') return send(res, 200, await FN.rulesHistory(actor, q.get('type') || undefined));
        if (p === '/admin/rules/propose' && req.method === 'POST') return send(res, 200, await FN.proposeRule(body, actor));
        if (p === '/admin/rules/approve' && req.method === 'POST') return send(res, 200, await FN.approveRule(body.ruleId, actor));
        if (p === '/admin/reconciliation/cases' && req.method === 'GET') return send(res, 200, await engine.reconciliationCases(actor, q.get('status') || undefined));
        if (p === '/admin/reconciliation/resolve' && req.method === 'POST') return send(res, 200, await engine.resolveReconciliationCase(body.id, body.note, actor));
        if (p === '/admin/fx-records' && req.method === 'GET') return send(res, 200, await engine.fxRecords(actor));
        if (p === '/admin/payment-settlements' && req.method === 'GET') return send(res, 200, await engine.paymentSettlements(actor));
        if (p === '/admin/release-gates' && req.method === 'GET') return send(res, 200, await FN.releaseGates(actor));
        if (p === '/admin/release-gates/approve' && req.method === 'POST') return send(res, 200, await FN.approveReleaseGate(body.name, body.checklist, body.note, actor));
      }
      if (CP) {
        const P = '/campaigns';
        // identifiers in a campaigns request body: campaign and refund ids are text, challenge, completion and entitlement ids are positive whole numbers (a bad one is a clean 400, never a 500)
        if (p.startsWith(P + '/') && req.method === 'POST' && body) {
          for (const k of ['campaignId', 'refundId']) if (body[k] !== undefined && body[k] !== null && !(typeof body[k] === 'string' && body[k].length >= 1 && body[k].length <= 100)) return send(res, 400, { error: 'BAD_REQUEST', message: k + ' must be text of 1 to 100 characters' });
          for (const k of ['challengeId', 'completionId', 'entitlementId']) if (body[k] !== undefined && body[k] !== null && !(Number.isSafeInteger(body[k]) && body[k] > 0)) return send(res, 400, { error: 'BAD_REQUEST', message: k + ' must be a positive whole number' });
        }
        if (p === P + '/funding-intent' && req.method === 'POST') return send(res, 200, await CP.createFundingIntent(body, actor));
        if (p === P + '/budget' && req.method === 'GET') return send(res, 200, await CP.sponsorSummary(actor));
        if (p === P && req.method === 'GET') return send(res, 200, await CP.listCampaigns(actor));
        if (p === P + '/create' && req.method === 'POST') return send(res, 200, await CP.createCampaign(body, actor));
        if (p === P + '/challenge' && req.method === 'POST') return send(res, 200, await CP.addChallenge(body.campaignId, body, actor));
        if (p === P + '/submit' && req.method === 'POST') return send(res, 200, await CP.submitCampaign(body.campaignId, actor));
        if (p === P + '/decide' && req.method === 'POST') return send(res, 200, await CP.decideCampaign(body.campaignId, body.decision, body.note, actor));
        if (p === P + '/activate' && req.method === 'POST') return send(res, 200, await CP.activateCampaign(body.campaignId, actor));
        if (p === P + '/pause' && req.method === 'POST') return send(res, 200, await CP.pauseResume(body.campaignId, 'PAUSED', actor));
        if (p === P + '/resume' && req.method === 'POST') return send(res, 200, await CP.pauseResume(body.campaignId, 'ACTIVE', actor));
        if (p === P + '/close' && req.method === 'POST') return send(res, 200, await CP.closeCampaign(body.campaignId, actor));
        if (p === P + '/completion' && req.method === 'POST') return send(res, 200, await CP.submitCompletion(body.challengeId, body, actor));
        if (p === P + '/completions/pending' && req.method === 'GET') return send(res, 200, await CP.pendingCompletions(actor));
        if (p === P + '/completions/decide' && req.method === 'POST') return send(res, 200, await CP.decideCompletion(body.completionId, body.decision, body.note, actor));
        if (p === P + '/bonuses' && req.method === 'GET') return send(res, 200, await CP.myEntitlements(actor));
        if (p === P + '/bonuses/choose' && req.method === 'POST') return send(res, 200, await CP.chooseBonus(body.entitlementId, body, actor));
        if (p === P + '/refund' && req.method === 'POST') return send(res, 200, await CP.requestRefund(body, actor));
        if (p === P + '/refund/decide' && req.method === 'POST') return send(res, 200, await CP.decideRefund(body.refundId, body, actor));
      }
      if (WD) {
        if (p === '/withdrawals/quote' && req.method === 'GET') return send(res, 200, await WD.quote(q.get('recipient'), Number(q.get('amountMinor'))));
        if (p === '/withdrawals/request' && req.method === 'POST') return send(res, 200, await WD.request(body, actor));
        if (p === '/withdrawals/document' && req.method === 'POST') return send(res, 200, await WD.addDocument(body.id, body, actor));
        if (p === '/withdrawals/transition' && req.method === 'POST') return send(res, 200, await WD.transition(body.id, body.action, body, actor));
        if (p === '/withdrawals' && req.method === 'GET') return send(res, 200, await WD.list(actor, q.get('status') || undefined));
        if (p === '/withdrawals/detail' && req.method === 'GET') return send(res, 200, await WD.get(q.get('id'), actor));
        if (p === '/withdrawals/bank-details' && req.method === 'GET') return send(res, 200, await WD.bankDetails(q.get('id'), actor));
      }
      if (BN) {
        if (p === '/admin/beneficiaries/balances' && req.method === 'GET') return send(res, 200, await BN.balances(actor));
        if (p === '/admin/beneficiaries/assign' && req.method === 'POST') return send(res, 200, await BN.assignUnallocated(body, actor));
        if (p === '/admin/beneficiaries/reassign' && req.method === 'POST') return send(res, 200, await BN.reassign(body, actor));
      }
      if (MK) {
        if (p === '/me/network' && req.method === 'GET') return send(res, 200, await MK.myNetwork(actor));
        if (p === '/admin/marketplace/report' && req.method === 'GET') return send(res, 200, await MK.adminReport(actor));
        if (p === '/admin/marketplace/settings' && req.method === 'POST') return send(res, 200, await MK.configure(body, actor));
      }
      if (BR) {
        if (p === '/admin/bank-reconciliations' && req.method === 'GET') return send(res, 200, await BR.reconciliations(actor));
        if (p === '/admin/bank-reconciliations' && req.method === 'POST') return send(res, 200, await BR.recordReconciliation(body, actor));
        if ((m = /^\/admin\/bank-reconciliations\/(\d+)\/resolve$/.exec(p)) && req.method === 'POST') return send(res, 200, await BR.resolveReconciliation(m[1], body.note, actor));
        if (p === '/admin/bank-movements' && req.method === 'GET') return send(res, 200, await BR.movements(actor));
        if (p === '/admin/bank-movements' && req.method === 'POST') return send(res, 200, await BR.recordMovement(body, actor));
        if ((m = /^\/admin\/bank-movements\/(\d+)\/(confirm|reject)$/.exec(p)) && req.method === 'POST') return send(res, 200, m[2] === 'confirm' ? await BR.confirmMovement(m[1], body.note, actor) : await BR.rejectMovement(m[1], body.note, actor));
        if (p === '/admin/settlement/position' && req.method === 'GET') return send(res, 200, await BR.position(actor));
      }
      if (TK) {   // Task Center (step T1): OFF until a Super Admin enables it; every amount and status below is decided by the server
        if (p === '/me/tasks/activities' && req.method === 'GET') return send(res, 200, await TK.listActivities(actor, { category: q.get('category') || undefined, lang: q.get('lang') || undefined }));
        if (p === '/me/tasks/submissions' && req.method === 'POST') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); limit('tsub:' + actor.id, 20, 3600e3); return send(res, 200, await TK.submit({ activityId: body.activityId, evidenceIds: body.evidenceIds, note: body.note, idemKey: body.idemKey }, actor)); }
        if (TP && p === '/me/tasks/attempts' && req.method === 'POST') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); limit('tatt:' + actor.id, 40, 3600e3); return send(res, 200, await TP.start({ activityId: body.activityId, idemKey: body.idemKey, lang: body.lang }, actor)); }
        if (TP && (m = /^\/me\/tasks\/attempts\/([\w-]+)\/finish$/.exec(p)) && req.method === 'POST') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); limit('tfin:' + actor.id, 80, 3600e3); return send(res, 200, await TP.finish({ ref: m[1], answers: body.answers, moves: body.moves, score: body.score, passed: body.passed }, actor)); }
        if (TP && p === '/me/tasks/progress' && req.method === 'GET') return send(res, 200, await TP.myProgress(actor));
        if (p === '/me/tasks/submissions' && req.method === 'GET') return send(res, 200, await TK.mySubmissions(actor));
        if (p === '/me/tasks/history' && req.method === 'GET') return send(res, 200, await TK.history(actor));
        if (p === '/admin/tasks/activities' && req.method === 'GET') return send(res, 200, await TK.adminActivities(actor));
        if (p === '/admin/tasks/activities' && req.method === 'POST') return send(res, 200, await TK.createActivity(body, actor));
        if ((m = /^\/admin\/tasks\/activities\/([\w-]+)\/edit$/.exec(p)) && req.method === 'POST') return send(res, 200, await TK.editActivity(m[1], body, actor));
        if ((m = /^\/admin\/tasks\/activities\/([\w-]+)\/submit$/.exec(p)) && req.method === 'POST') return send(res, 200, await TK.submitForApproval(m[1], actor));
        if ((m = /^\/admin\/tasks\/activities\/([\w-]+)\/approve$/.exec(p)) && req.method === 'POST') return send(res, 200, await TK.approveActivity(m[1], actor));
        if ((m = /^\/admin\/tasks\/activities\/([\w-]+)\/reject$/.exec(p)) && req.method === 'POST') return send(res, 200, await TK.rejectActivity(m[1], body.note, actor));
        if ((m = /^\/admin\/tasks\/activities\/([\w-]+)\/suspend$/.exec(p)) && req.method === 'POST') return send(res, 200, await TK.suspendActivity(m[1], actor));
        if ((m = /^\/admin\/tasks\/activities\/([\w-]+)\/resume$/.exec(p)) && req.method === 'POST') return send(res, 200, await TK.resumeActivity(m[1], actor));
        if ((m = /^\/admin\/tasks\/activities\/([\w-]+)\/end$/.exec(p)) && req.method === 'POST') return send(res, 200, await TK.endActivity(m[1], actor));
        if (p === '/admin/tasks/submissions' && req.method === 'GET') return send(res, 200, await TK.queue(actor, { status: q.get('status') || undefined }));
        if ((m = /^\/admin\/tasks\/submissions\/(\d+)\/review$/.exec(p)) && req.method === 'POST') return send(res, 200, await TK.reviewSubmission({ id: Number(m[1]), decision: body.decision, note: body.note }, actor));
        if (p === '/admin/tasks/report' && req.method === 'GET') return send(res, 200, await TK.report(actor));
        if (p === '/admin/tasks/settings' && req.method === 'GET') return send(res, 200, await TK.settings(actor));
        if (p === '/admin/tasks/settings' && req.method === 'POST') return send(res, 200, await TK.configure(body, actor));
        if (p === '/sponsor/tasks/activities' && req.method === 'GET') return send(res, 200, await TK.sponsorActivities(actor));
        if ((m = /^\/sponsor\/tasks\/activities\/([\w-]+)\/fund$/.exec(p)) && req.method === 'POST') { limit('tfund:' + actor.id, 20, 3600e3); return send(res, 200, await TK.fundActivity({ activityId: m[1], points: body.points, idemKey: body.idemKey }, actor)); }
      }
      if (PF) {   // unified wallet: ONE total; send, gift, donate and shop all take from it (OFF until a Super Admin enables it)
        if (p === '/me/wallet/summary' && req.method === 'GET') return send(res, 200, await PF.summary(actor));
        if (p === '/me/wallet/plan' && req.method === 'GET') return send(res, 200, await PF.plan({ actor, kind: q.get('kind'), points: q.get('points'), productId: q.get('productId') }));
        if (p === '/me/wallet/send' && req.method === 'POST') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); limit('wsend:' + actor.id, 10, 3600e3); return send(res, 200, await PF.send({ actor, toMemberNo: body.toMemberNo, points: body.points, password: body.password, idemKey: body.idemKey, kind: body.kind })); }
        if (p === '/me/wallet/donate' && req.method === 'POST') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); limit('wdon:' + actor.id, 20, 3600e3); return send(res, 200, await PF.donate({ actor, recipientId: body.recipientId, points: body.points, idemKey: body.idemKey })); }
        if (p === '/me/wallet/redeem' && req.method === 'POST') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); limit('wshop:' + actor.id, 20, 3600e3); return send(res, 200, await PF.redeem({ actor, productId: body.productId, idemKey: body.idemKey })); }
        if (p === '/admin/wallet-flow/report' && req.method === 'GET') return send(res, 200, await PF.report(actor));
        if (p === '/admin/wallet-flow/settings' && req.method === 'GET') return send(res, 200, await PF.settings(actor));
        if (p === '/admin/wallet-flow/settings' && req.method === 'POST') return send(res, 200, await PF.configure(body, actor));
      }
      if (TR) {
        if (p === '/points/transfer-quote' && req.method === 'GET') return send(res, 200, await TR.quote(q.get('points'), q.get('kind')));
        if (p === '/me/points/send-plan' && req.method === 'GET') return send(res, 200, await TR.plan({ actor, points: q.get('points'), kind: q.get('kind'), category: q.get('category') }));
        if (p === '/me/points/transfers' && req.method === 'GET') return send(res, 200, await TR.myTransfers(actor));
        if (p === '/me/points/transfers' && req.method === 'POST') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); limit('xfer:' + actor.id, 10, 3600e3); return send(res, 200, await TR.transfer({ actor, toMemberNo: body.toMemberNo, points: body.points, password: body.password, idemKey: body.idemKey, category: body.category, kind: body.kind })); }
        if (p === '/admin/transfers/report' && req.method === 'GET') return send(res, 200, await TR.adminReport(actor));
        if (p === '/admin/transfers/settings' && req.method === 'GET') return send(res, 200, await TR.settings(actor));
        if (p === '/admin/transfers/settings' && req.method === 'POST') return send(res, 200, await TR.configure(body, actor));
      }
      if (PU) {
        if (p === '/points/purchase-quote' && req.method === 'GET') return send(res, 200, await PU.quote(q.get('amount')));
        if (p === '/me/points/purchases' && req.method === 'GET') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); return send(res, 200, await PU.myPurchases(actor.id)); }
        if (p === '/me/points/purchase-intents' && req.method === 'POST') { if (actor.role !== 'MEMBER') return send(res, 403, { error: 'FORBIDDEN' }); limit('pi:' + actor.id, 20, 3600e3); return send(res, 200, await PU.createIntent({ member: actor.id, amount: body.amount, idemKey: body.idemKey })); }
        if (p === '/admin/purchases/report' && req.method === 'GET') return send(res, 200, await PU.adminReport(actor));
        if (p === '/admin/purchases/settings' && req.method === 'GET') return send(res, 200, await PU.settings(actor));
        if (p === '/admin/purchases/settings' && req.method === 'POST') return send(res, 200, await PU.configure(body, actor));
      }
      // ---- 30% Mandatory Giving (member id always from the token; recipients, targets and amounts are decided on the server) ----
      if (G) {
        if (p === '/me/giving/pending' && req.method === 'GET') return send(res, 200, await G.myDecisions(actor.id));
        if (p === '/me/giving/allocations' && req.method === 'GET') return send(res, 200, await G.myAllocations(actor.id));
        if (p === '/me/giving/bank' && req.method === 'POST') return send(res, 200, await G.registerBank(actor.id, body.bankAccount, actor));
        if ((m = /^\/me\/giving\/(\d+)\/preview$/.exec(p)) && req.method === 'GET') return send(res, 200, await G.preview(actor.id, +m[1]));
        if ((m = /^\/me\/giving\/(\d+)\/confirm$/.exec(p)) && req.method === 'POST') return send(res, 200, await G.confirm({ member: actor.id, decisionId: +m[1], allocations: body.allocations, allowPartial: body.allowPartial === true, idemKey: body.idemKey }));
        if (p === '/giving/recipients' && req.method === 'GET') return send(res, 200, actor.role === 'MEMBER' ? (await G.eligibleFor(actor.id)) : (await G.listRecipients(actor, q.get('status'))));
        if (p === '/giving/recipients' && req.method === 'POST') return send(res, 200, await G.submitRecipient(body, actor));
        if ((m = /^\/admin\/giving\/recipients\/([\w-]+)\/(approve|reject|suspend|close)$/.exec(p)) && req.method === 'POST') return send(res, 200, await G.decideRecipient(m[1], m[2], body, actor));
        if (p === '/admin/giving/allocations' && req.method === 'GET') return send(res, 200, await G.listAllocations(actor, q.get('status')));
        if ((m = /^\/admin\/giving\/allocations\/(\d+)\/pay$/.exec(p)) && req.method === 'POST') return send(res, 200, await G.recordSupportPayment(+m[1], body, actor));
        if (p === '/admin/giving/adjustments' && req.method === 'POST') return send(res, 200, await G.proposeAdjustment(body, actor));
        if ((m = /^\/admin\/giving\/adjustments\/(\d+)\/(approve|reject)$/.exec(p)) && req.method === 'POST') return send(res, 200, await G.decideAdjustment(+m[1], m[2] === 'approve', actor));
        if (p === '/admin/giving/approve-rate' && req.method === 'POST') return send(res, 200, await G.approveRate(body.name, actor));
      }
      if (LV) {
        if (p === '/admin/live/settings' && req.method === 'GET') return send(res, 200, await LV.settings(actor));
        if (p === '/admin/live/settings' && req.method === 'POST') return send(res, 200, await LV.configure(body, actor));
        if (p === '/admin/live/organizations' && req.method === 'GET') return send(res, 200, { organizations: await LV.listOrganizations(actor) });
        if (p === '/admin/live/organizations' && req.method === 'POST') return send(res, 200, await LV.setOrganization(body, actor));
        if (p === '/admin/live/gifts' && req.method === 'GET') { engine.authorize(actor, 'ADMIN'); return send(res, 200, { gifts: await LV.giftCatalog(true) }); }
        if (p === '/admin/live/gifts' && req.method === 'POST') return send(res, 200, await LV.saveGift(body, actor));
        if (p === '/social/hub' && req.method === 'GET') return send(res, 200, await LV.community.hub(actor));
        if (p === '/social/inbox' && req.method === 'GET') return send(res, 200, await LV.community.inbox(actor));
        if ((m = /^\/social\/saved\/([\w-]+)$/.exec(p)) && req.method === 'POST') return send(res, 200, await LV.community.save(m[1], body, actor));
        if ((m = /^\/social\/joins\/([\w-]+)$/.exec(p)) && req.method === 'GET') return send(res, 200, await LV.community.joins(m[1], actor));
        if ((m = /^\/social\/inbox\/([\w-]+)$/.exec(p)) && req.method === 'GET') return send(res, 200, await LV.community.thread(m[1], actor));
        if ((m = /^\/social\/(inbox|follow|block)\/([\w-]+)$/.exec(p)) && req.method === 'POST') { limit('dm:' + actor.id, 30, 60e3); return send(res, 200, await LV.community[m[1] === 'inbox' ? 'send' : m[1]](m[2], body, actor)); }
        if (p === '/admin/live/ads' && req.method === 'GET') return send(res, 200, await LV.ads.overview(actor));
        if (p === '/admin/live/ads' && req.method === 'POST') return send(res, 200, await LV.ads.createCampaign(body, actor));
        if (p === '/admin/live/ads/beneficiary' && req.method === 'POST') return send(res, 200, await LV.ads.setBeneficiary(body, actor));
        if (p === '/me/live/ads' && req.method === 'GET') return send(res, 200, await LV.ads.mine(actor));
        if (p === '/me/live/ads' && req.method === 'POST') return send(res, 200, await LV.ads.optIn(body, actor));
        if (p === '/admin/live/holds' && req.method === 'GET') return send(res, 200, await LV.holds(actor));
        if ((m = /^\/admin\/live\/holds\/([\w-]+)$/.exec(p)) && req.method === 'POST') return send(res, 200, await LV.decide(m[1], body, actor));
        if (p === '/admin/live/reports' && req.method === 'GET') return send(res, 200, { reports: await LV.reports(q.get('status'), actor) });
        if ((m = /^\/admin\/live\/reports\/(\d+)\/(review|dismiss)$/.exec(p)) && req.method === 'POST') return send(res, 200, await LV.reviewReport(m[1], m[2] === 'dismiss', actor));
      }
      send(res, 404, { error: 'NOT_FOUND' });
    } catch (e) {
      // Only errors the application raised on purpose (or the transport codes mapped above) reach the client; anything else (database, runtime) is logged here and answered with a bare 500.
      // A missing or wrongly typed field that reaches the database layer is the caller's mistake, not a server fault: answer 400 without describing the query.
      if (e instanceof TypeError && /cannot be bound to (SQLite|SQL) parameter/.test(e.message)) return send(res, 400, { error: 'BAD_REQUEST', message: 'a required field is missing or has the wrong type' });
      if (e && e.code === '53300') { console.error('DB_BUSY', req.method, req.url && req.url.split('?')[0], e.message); return send(res, 503, { error: 'DB_BUSY', message: 'the server is busy, please try again in a moment' }, { 'retry-after': '5' }); }
      const known = e.isAppError || (e.code && STATUS[e.code] !== undefined);
      if (!known) console.error('INTERNAL', req.method, req.url && req.url.split('?')[0], e && e.stack || e);
      const status = known ? (STATUS[e.code] || 400) : 500;
      send(res, status, { error: known ? e.code : 'INTERNAL', message: known ? e.message : 'internal error', ...(known && e.reasons ? { reasons: e.reasons } : {}) });
      if (!e.code) console.error(e);
    }
  });
  // Slow or stalled clients are cut off so they cannot hold connections open.
  server.headersTimeout = 15e3; server.requestTimeout = 30e3; server.keepAliveTimeout = 5e3; server.maxHeadersCount = 50;
  return server;
}
module.exports = { buildServer };
