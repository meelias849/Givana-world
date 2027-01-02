 
'use strict';
const { createEngine } = require('./engine');
const { attachBenefits } = require('./benefits');
const { attachGiving } = require('./giving');
const { attachAccounts } = require('./accounts');
const { attachWallet } = require('./wallet');
const { attachReferrals } = require('./referrals');
const { attachPurchases } = require('./purchases');
const { attachTransfers } = require('./transfers');
const { attachManualPayments } = require('./manualpay');
const { attachBankRecon } = require('./bankrecon');
const { attachMarketplace } = require('./marketplace');
const { attachUnifiedWallet } = require('./unified');
const { attachShop } = require('./shop');
const { attachPointsFlow } = require('./pointsflow');
const { attachTasks } = require('./tasks');
const { attachTaskPlay } = require('./taskplay');
const { attachBeneficiaries } = require('./beneficiaries');
const { attachWithdrawals } = require('./withdrawals');
const { attachCampaigns } = require('./campaigns');
const { buildServer } = require('./app');
const M = require('./money');
const { createChapaAdapter } = require('./chapa');
const { attachBackup } = require('./backup');
const { createLiveKit } = require('./livekit');
const { attachLive } = require('./live');
const { attachLiveGames } = require('./livegames');
const { attachLiveAds } = require('./liveads');
const { attachSocial } = require('./social');
const { attachGate } = require('./gate');
const { attachTreasury } = require('./treasury');
const { attachStoreInfo } = require('./storeinfo');
const { attachIdCard } = require('./idcard');
const { attachMedia } = require('./media');
const { attachSponsorHub } = require('./sponsorhub');
const { attachCafe } = require('./cafe');
const { attachRevival } = require('./revival');
const { attachAbout } = require('./aboutstats');
const { attachSponsorPortal } = require('./sponsorportal');
const { attachFinanceDash } = require('./financedash');
const { attachContent } = require('./content');
const { attachProjects } = require('./projects');
const { attachPermissions } = require('./permissions');
const { attachGiftBox } = require('./giftbox');

// The one place that builds the whole application from its modules.
// The real server and the tests both use it.
async function assemble(o) {
    const ENV = o.env || 'sandbox';

    let handle = o.dbHandle;
    if (!handle && o.databaseUrl) {
        const { openPostgres } = require('./db-postgres');
        handle = await openPostgres({
            connectionString: o.databaseUrl,
            serialize: o.pgSerialize !== false
        });
    }

    const engine = await createEngine({
        path: o.dbPath,
        env: ENV,
        clock: o.clock,
        handle
    });

    const benefits = await attachBenefits(engine, {
        storageDir: o.storageDir
    });

    const giving = attachGiving(engine, {
        hashKey: o.dataKey
    });

    const accounts = attachAccounts(engine, benefits, {
        exposeTokens: ENV === 'sandbox' && !o.mailer,
        mailer: o.mailer,
        scryptN: o.scryptN,
        mfaKey: o.mfaKey || o.dataKey ||
            (ENV === 'production' ? null : o.secret),
        mfaEnforce: !!o.mfaEnforce
    });

    const wallet = attachWallet(engine);
    const beneficiaries = await attachBeneficiaries(engine);

    const withdrawals = await attachWithdrawals(engine, {
        storageDir: o.storageDir
    });

    const campaigns = await attachCampaigns(engine, wallet);

    const referrals = await attachReferrals(engine, wallet, {
        baseUrl: o.publicUrl || ''
    });

    const purchases = await attachPurchases(engine, wallet);
    const marketplace = await attachMarketplace(engine, wallet);
    const manualPay = await attachManualPayments(engine, {
        purchases,
        pay: ev => (ev.kind === 'POINT_PURCHASE' ? purchases.ingest(ev) : engine.ingestPaymentEvent(ev))
    });
    const unified = await attachUnifiedWallet(engine, wallet);
    const shop = await attachShop(engine);
    const bankRecon = await attachBankRecon(engine);

    const transfers = await attachTransfers(engine, wallet, accounts);
    const tasks = await attachTasks(engine, wallet);   // Task Center core: OFF until a Super Admin switches it on
    const taskPlay = await attachTaskPlay(engine, wallet, tasks);   // quizzes, games and ads: server-graded attempts
    const pointsFlow = await attachPointsFlow(engine, wallet, accounts, transfers);   // unified wallet: one total, OFF until a Super Admin turns it on
    const livekit = createLiveKit({ env: o.liveEnv || process.env, client: o.livekitClient || null });   // credentials only from LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET
    const live = await attachLive(engine, { livekit, pointsFlow, accounts });   // Givana Live: OFF until a Super Admin turns it on and LiveKit credentials exist
    const liveGames = await attachLiveGames(engine, live);
    live.ads = await attachLiveAds(engine, live, { wallet });
    live.community = await attachSocial(engine, live);
    const giftBox = await attachGiftBox(engine, live, pointsFlow);

    const adapters = {};

    if (ENV !== 'production') {
        adapters.sandbox = body => ({
            provider: 'SANDBOX',
            providerRef: body.ref,
            status: body.status,
            kind: body.kind,
            intentRef: body.intentRef,
            member: body.member,
            sponsor: body.sponsor,
            productRef: body.productRef,
            caseId: body.caseId,
            amountMinor: M.toMinor(body.amount),
            currency: body.currency,
            providerFeeMinor: body.providerFee == null
                ? undefined : M.toMinor(body.providerFee),
            settlementMinor: body.settlement == null
                ? undefined : M.toMinor(body.settlement),
            fx: body.fx ? {
                rate: body.fx.rate,
                rateTsMs: body.fx.rateTsMs,
                settlementEtbMinor: body.fx.settlementEtb == null
                    ? undefined : M.toMinor(body.fx.settlementEtb),
                feeCurrency: body.fx.feeCurrency
            } : undefined,
            registrationComplete: body.registrationComplete,
            sandbox: true
        });
    }

    // Chapa is exposed only when all production secrets are configured.
    // Basic Auth and signature checks happen before provider API verification.
    const chapa = createChapaAdapter({
        env: o.paymentEnv || process.env
    });

    if (chapa.configured) {
        adapters.chapa = chapa;
    }

    const backup = attachBackup(engine, accounts, {
        dialect: (handle && handle.dialect) || 'sqlite',
        clock: o.clock
    });

    const gate = await attachGate(engine, manualPay);
    live.photoOf = gate.photo;
    const treasury = await attachTreasury(engine);
    const storeInfo = await attachStoreInfo(engine);
    const content = await attachContent(engine);
    const perms = await attachPermissions(engine);
    const hub = await attachSponsorHub(engine);
    const cafe = await attachCafe(engine, pointsFlow);
    const about = await attachAbout(engine);
    const portal = await attachSponsorPortal(engine, hub);
    const revival = await attachRevival(engine, pointsFlow, giving);
    const media = await attachMedia(engine);
    const idCard = await attachIdCard(engine, o.secret);
    const server = buildServer({ finance: attachFinanceDash(engine), storeInfo, content, projects: attachProjects(engine), portal, about, revival, cafe, hub, media, perms, idCard, gate, treasury,
        engine,
        benefits,
        giving,
        accounts,
        referrals,
        purchases,
        transfers,
        pointsFlow,
        live,
        liveGames,
        giftBox,
        tasks,
        taskPlay,
        marketplace,
        unified,
        shop,
        bankRecon,
        beneficiaries,
        withdrawals,
        campaigns,
        manualPay,
        wallet,
        backup,
        secret: o.secret,
        env: ENV,
        origin: o.origin || '',
        adapters
    });

    return {
        server,
        engine,
        benefits,
        giving,
        accounts,
        referrals,
        purchases,
        transfers,
        pointsFlow,
        tasks,
        taskPlay,
        marketplace,
        unified,
        shop,
        bankRecon,
        beneficiaries,
        withdrawals,
        campaigns,
        manualPay,
        wallet,
        backup,
        livekit,
        live,
        liveGames,
        giftBox
    };
}

module.exports = { assemble };
