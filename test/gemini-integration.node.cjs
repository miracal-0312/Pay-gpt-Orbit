'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const express = require('express');

const money = require('../src/orbitcard/orbitcard-money');
const createOrderUsage = require('../src/db/orbitcard-order-usage');
const createCardStore = require('../src/db/orbitcard-card-store');
const createGeminiConfig = require('../src/gemini/gemini-config');
const { createGeminiFundingService, computeTopupPlan, ceilCents } = require('../src/gemini/gemini-funding-service');
const { createGeminiCardBridge } = require('../src/gemini/gemini-card-bridge');
const { createGeminiRedeemService, isCardRelatedFailure, classifyUpstreamOrder } = require('../src/gemini/gemini-redeem-service');
const { createGeminiUpstreamClient } = require('../src/gemini/gemini-upstream-client');
const { registerGeminiRoutes, isGeminiHost } = require('../src/http/gemini-http');
const { cardScope } = require('../src/orbitcard/orbitcard-card-policy');
const { encryptConfigSecret, decryptConfigSecret } = require('../src/db/mysql-core');

test('Gemini independent funding policy computes diff, fixed, and none modes cleanly', () => {
    assert.equal(ceilCents(money.units('7.65')), '7.65');
    assert.equal(ceilCents(money.units('7.651')), '7.66');

    const diffPlan = computeTopupPlan({
        fundingMode: 'diff',
        balanceUnits: money.units('12.35'),
        planUnits: money.units('20.00'),
        targetUnits: money.units('20.00')
    });
    assert.deepEqual(diffPlan, { needed: true, amountStr: '7.65', amountUnits: money.units('7.65') });

    const fixedPlan = computeTopupPlan({
        fundingMode: 'fixed',
        balanceUnits: money.units('5.00'),
        planUnits: money.units('20.00'),
        targetUnits: money.units('20.00')
    });
    assert.deepEqual(fixedPlan, { needed: true, amountStr: '20.00', amountUnits: money.units('20.00') });

    const sufficient = computeTopupPlan({
        fundingMode: 'none',
        balanceUnits: money.units('25.00'),
        planUnits: money.units('20.00'),
        targetUnits: money.units('20.00')
    });
    assert.deepEqual(sufficient, { needed: false, amountStr: '0.00', amountUnits: 0n });

    assert.throws(() => computeTopupPlan({
        fundingMode: 'none',
        balanceUnits: money.units('12.00'),
        planUnits: money.units('20.00'),
        targetUnits: money.units('20.00')
    }), /仅校验不补款/);
});

test('Gemini funding service executes diff top-up once with idempotency key and verifies balance', async () => {
    const scope = cardScope('https://orbitcard.cc');
    const calls = [];
    const fundings = new Map();
    let cardBalance = '12.35';
    const api = {
        request: async (_cfg, op, body, idem) => {
            calls.push({ op, body, idem });
            if (op === 'getAccountBalance') return { success: true, status: 200, data: { available_balance: '500.00' } };
            if (op === 'rechargeCard') {
                cardBalance = '20.00';
                return { success: true, status: 200, data: { order_no: 'RC-GEM-1', status: 'success', completed: true, amount: body.amount } };
            }
            return { success: false, status: 404 };
        }
    };
    const cardsApi = {
        cardDetail: async (_cfg, cardId) => ({
            card_id: cardId, provider_status: 'ACTIVE', currency: 'USD', balance: Number(cardBalance), balance_amount: cardBalance, last4: '4242'
        })
    };
    const store = {
        createGeminiFunding: async rec => { fundings.set(rec.funding_key, { ...rec, state: 'prepared' }); return rec; },
        updateGeminiFunding: async (key, patch) => { fundings.set(key, { ...fundings.get(key), ...patch }); }
    };
    const svc = createGeminiFundingService({ api, cardsApi, store, sleep: async () => {} });
    const res = await svc.ensureCardFunded({
        orbitCfg: { base_url: 'https://orbitcard.cc', api_key: 'k' },
        geminiCfg: { funding_mode: 'diff', plan_prices: { gemini_pro: '20.00' }, funding_buffer_usd: '0.00' },
        orderNo: 'GM20261208001',
        jobKey: 'gem-GM20261208001-1',
        planType: 'gemini_pro',
        card: { card_id: 101, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '12.35', last4: '4242' }
    });
    assert.equal(res.funded, true);
    assert.equal(res.amount, '7.65');
    assert.equal(calls.find(c => c.op === 'rechargeCard').body.amount, '7.65');
    assert.match(calls.find(c => c.op === 'rechargeCard').idem, /^gfund-/);
    assert.equal(fundings.get(res.fundingKey).state, 'ready');
    assert.equal(fundings.get(res.fundingKey).scope, scope);
});

test('Gemini shares the 3-successful-orders card cap with ChatGPT and auto-disables exhausted cards', async () => {
    const scope = cardScope('https://orbitcard.cc');
    const managedCards = new Map([[101, {
        scope, card_id: 101, provider_status: 'ACTIVE', successful_order_count: 2, active_job: 'gem-GM1-1', disabled_at: null, disabled_code: null
    }]]);
    const successfulOrders = [];
    const cardUses = new Map([['gem-GM1-1', { job_key: 'gem-GM1-1', scope, card_id: 101, plan_type: 'gemini_pro', state: 'reserved' }]]);

    const runQuery = async (sql, params = []) => {
        if (sql.includes('FROM orbitcard_card_uses')) {
            const row = cardUses.get(params[0]);
            return row ? [{ ...row }] : [];
        }
        if (sql.includes('FROM orbitcard_managed_cards')) {
            const row = managedCards.get(Number(params[1]));
            return row ? [{ ...row }] : [];
        }
        if (sql.includes('FROM orbitcard_successful_orders')) {
            return successfulOrders.filter(r => r.scope === params[0] && (r.client_order_no === params[1] || (params[2] && r.order_no === params[3])));
        }
        return [];
    };
    const runExecute = async (sql, params = []) => {
        if (sql.startsWith('INSERT INTO orbitcard_successful_orders')) {
            successfulOrders.push({ scope: params[0], client_order_no: params[1], order_no: params[2], card_id: params[3], result_snapshot: params[4] });
            return { affectedRows: 1 };
        }
        if (sql.includes('successful_order_count=successful_order_count+1')) {
            const c = managedCards.get(Number(params[1]));
            c.successful_order_count += 1;
            return { affectedRows: 1 };
        }
        if (sql.includes("disabled_code='success_limit_reached'")) {
            const c = managedCards.get(Number(params[3]));
            if (c && !c.disabled_at && c.successful_order_count >= params[2]) {
                c.disabled_at = new Date().toISOString();
                c.disabled_code = 'success_limit_reached';
                return { affectedRows: 1 };
            }
            return { affectedRows: 0 };
        }
        if (sql.startsWith('UPDATE orbitcard_card_uses')) {
            const u = cardUses.get(params[1]);
            if (u) u.state = params[0];
            return { affectedRows: 1 };
        }
        if (sql.includes('SET active_job=NULL')) {
            const c = managedCards.get(Number(params[1]));
            if (c && c.active_job === params[2]) c.active_job = null;
            return { affectedRows: 1 };
        }
        return { affectedRows: 1 };
    };
    const cardStore = createCardStore({
        runQuery,
        runExecute,
        withTransaction: async fn => fn({ mockTx: true }),
        openLockConnection: async () => ({ destroy() {} })
    });

    const settled = await cardStore.settleExternalCardUse('gem-GM1-1', {
        outcome: 'success',
        clientOrderNo: 'gem-GM1-1',
        orderId: 'UP-ORD-99',
        source: 'gemini',
        proof: { status: 'SUBSCRIPTION_ACTIVE' }
    });
    assert.equal(settled.settled, true);
    assert.equal(settled.state, 'consumed');
    const card = managedCards.get(101);
    assert.equal(card.successful_order_count, 3);
    assert.equal(card.disabled_code, 'success_limit_reached');
    assert.equal(card.active_job, null);
    assert.equal(successfulOrders.length, 1);

    // Verify usage helper rejects missing connection
    const usage = createOrderUsage({ runQuery, runExecute });
    await assert.rejects(() => usage.recordExternalSuccess({ scope, cardId: 101, clientOrderNo: 'x' }, {}), /结算事务/);
});

test('Gemini config encrypts upstream API key at rest and never leaks plaintext', async () => {
    const env = { ADMIN_TOKEN_SECRET: 's'.repeat(40) };
    const db = new Map();
    const cfgStore = createGeminiConfig({
        getConfigValues: async keys => Object.fromEntries(keys.filter(k => db.has(k)).map(k => [k, db.get(k)])),
        saveConfigValues: async values => { for (const [k, v] of Object.entries(values)) db.set(k, v); },
        encryptConfigSecret,
        decryptConfigSecret,
        env
    });
    const saved = await cfgStore.saveGeminiConfig({
        upstream_url: 'https://gemini.vpss.eu.cc',
        upstream_api_key: 'gp_live_test_secret_1234567890',
        funding_mode: 'diff',
        plan_prices: { gemini_pro: '21.50', gemini_ultra_5x: '125.00', gemini_ultra_20x: '250.00' }
    });
    assert.equal(saved.upstream_api_key, undefined);
    assert.equal(saved.upstream_api_key_configured, true);
    assert.equal(saved.upstream_api_key_source, 'database');
    assert.match(db.get('gemini_upstream_api_key_enc'), /^gcm1\./);
    assert.ok(!db.get('gemini_upstream_api_key_enc').includes('gp_live_test_secret'));
    const withSecrets = await cfgStore.getGeminiConfig({ includeSecrets: true });
    assert.equal(withSecrets.upstream_api_key, 'gp_live_test_secret_1234567890');
    assert.equal(withSecrets.plan_prices.gemini_pro, '21.50');
    await assert.rejects(() => cfgStore.saveGeminiConfig({ upstream_url: 'https://127.0.0.1:8080' }), /内网|本机/);
});

test('Gemini manual-cookie redemption auto-retries once with a second card on card failure and enqueues redemption webhook on success', async () => {
    const orders = new Map();
    const disabledCards = [];
    const settledSuccesses = [];
    const webhooks = [];
    const submittedCards = [];
    const upstreamOrders = new Map();
    let slotSeq = 0;
    let orderSeq = 0;

    const cdkRow = { cdk_code: 'YZW-GEMTEST00001-GEMINI_PRO', plan_type: 'gemini_pro', type: '自助', is_active: 1, used_at: null, manual_redeemed_at: null };
    const geminiCfg = {
        enabled: true,
        upstream_url: 'https://gemini.vpss.eu.cc',
        funding_mode: 'diff',
        plan_prices: { gemini_pro: '20.00', gemini_ultra_5x: '125.00', gemini_ultra_20x: '250.00' },
        funding_buffer_usd: '0.00',
        auto_retry_on_card_fail: true,
        auto_refund_cdk_on_fail: true,
        default_proxy: '',
        site_settings: { maintenanceMode: false, siteName: 'Gemini' },
        countries: [{ code: 'JP', name: '日本', flag: '🇯🇵', enabled: true, proxy: '' }]
    };

    const store = {
        getGeminiConfig: async () => geminiCfg,
        verifyCdkDetails: async code => code === cdkRow.cdk_code ? cdkRow : null,
        getLatestGeminiOrderByCdk: async code => [...orders.values()].reverse().find(o => o.cdkCode === code) || null,
        getGeminiOrderByNo: async no => orders.get(no) || null,
        claimCdkForGeminiOrder: async draft => {
            const full = { ...draft, id: orders.size + 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), finishedAt: null };
            orders.set(draft.orderNo, full);
            return { ok: true, order: full, cdk: cdkRow };
        },
        updateGeminiOrder: async (no, patch) => {
            const next = { ...orders.get(no), ...patch, updatedAt: new Date().toISOString() };
            orders.set(no, next);
            return next;
        },
        updateActiveGeminiOrder: async (no, patch) => {
            if (!['PENDING', 'RUNNING'].includes(orders.get(no)?.status)) return null;
            const next = { ...orders.get(no), ...patch, updatedAt: new Date().toISOString() };
            orders.set(no, next);
            return next;
        },
        appendGeminiOrderLog: async (no, message, level = 'info') => {
            const cur = orders.get(no);
            cur.logs = [...(cur.logs || []), { at: new Date().toISOString(), level, message }];
            return cur.logs;
        },
        settleExternalCardUse: async (jobKey, opts) => {
            if (opts.disableCard) disabledCards.push({ jobKey, code: opts.disableCode });
            if (opts.outcome === 'success') settledSuccesses.push({ jobKey, orderId: opts.orderId });
            return { settled: true };
        },
        settleGeminiOrderSuccess: async ({ orderNo, upstreamOrderId }) => {
            const cur = orders.get(orderNo);
            cur.status = 'SUCCESS';
            cur.stage = 'SUBSCRIBED';
            cdkRow.used_at = new Date().toISOString();
            settledSuccesses.push({ jobKey: cur.cardJobKey, orderId: upstreamOrderId });
            webhooks.push({ cdk: cur.cdkCode, orderId: orderNo });
            return cur;
        },
        settleGeminiOrderFailure: async ({ orderNo, errorMessage }) => {
            const cur = orders.get(orderNo);
            cur.status = 'FAILED';
            cur.errorMessage = errorMessage;
            return cur;
        }
    };

    const upstream = {
        createSessionSlot: async () => ({ ok: true, sessionId: `s_${++slotSeq}`, sessionToken: `tok_${slotSeq}`, pushUrl: 'https://gemini.vpss.eu.cc/push' }),
        pushSessionCookies: async ({ email }) => ({ ok: true, session: { email, hasSession: true } }),
        getSessionStatus: async () => ({ ok: true, session: { hasSession: true, email: 'buyer@gmail.com' } }),
        createOrder: async ({ cardPayload }) => {
            const id = `UP_${++orderSeq}`;
            submittedCards.push({ id, number: cardPayload.number });
            const initialStatus = orderSeq === 1
                ? { id, status: 'FAILED', outcome: { code: 'PAYMENT_METHOD_DECLINED', reason: '卡余额不足或拒付' } }
                : { id, status: 'SUBSCRIPTION_ACTIVE' };
            upstreamOrders.set(id, initialStatus);
            return { ok: true, orderId: id, order: { id, status: 'QUEUED' } };
        },
        getOrderStatus: async id => ({ ok: true, order: upstreamOrders.get(id) })
    };

    const cardBridge = {
        allocateAndPrepareCard: async ({ orderNo, attemptNo, excludeCardIds }) => {
            const pool = [
                { cardId: 101, last4: '1111', pan: '4111111111111111' },
                { cardId: 102, last4: '2222', pan: '4222222222222222' }
            ];
            const picked = pool.find(c => !excludeCardIds.includes(c.cardId));
            return {
                scope: cardScope('https://orbitcard.cc'),
                jobKey: `gem-${orderNo}-${attemptNo}`,
                cardId: picked.cardId,
                last4: picked.last4,
                fundingMode: 'diff',
                fundingKey: null,
                fundingAmount: '0.00',
                funded: false,
                cardPayload: { number: picked.pan, exp: '07/29', cvv: '123', holder: 'TEST USER', country: 'JP', address1: 'St 1', city: 'Tokyo', region: 'Tokyo', postal: '100-0001' }
            };
        }
    };

    const svc = createGeminiRedeemService({ store, upstream, cardBridge });
    assert.equal(isCardRelatedFailure({ outcome: { code: 'PAYMENT_METHOD_DECLINED' } }), true);
    assert.equal(isCardRelatedFailure({ outcome: { code: 'ALREADY_SUBSCRIBED' } }), false);

    const slotRes = await svc.createRedeemSlot({ cdkCode: cdkRow.cdk_code, countryCode: 'JP' });
    assert.equal(slotRes.ok, true);
    const pushRes = await svc.uploadManualCookies({
        slotId: slotRes.slot.id,
        email: 'buyer@gmail.com',
        cookiesInput: 'SID=abc123; HSID=def456'
    });
    assert.equal(pushRes.ok, true);
    const subRes = await svc.submitRedemption({ cdkCode: cdkRow.cdk_code, slotId: slotRes.slot.id, countryCode: 'JP' });
    assert.equal(subRes.ok, true);
    const orderNo = subRes.order.orderNo;

    // Poll 1: upstream order #1 fails with PAYMENT_METHOD_DECLINED -> disables card 101 & auto-retries with card 102!
    const afterRetry = await svc.syncOrderStatus(orderNo);
    assert.equal(afterRetry.status, 'RUNNING');
    assert.equal(afterRetry.retryCount, 1);
    assert.equal(afterRetry.orbitcardCardId, 102);
    assert.equal(disabledCards.length, 1);
    assert.equal(submittedCards.length, 2);
    assert.equal(submittedCards[0].number, '4111111111111111');
    assert.equal(submittedCards[1].number, '4222222222222222');

    // Poll 2: upstream order #2 succeeds -> marks CDK redeemed & enqueues dujiao-next webhook!
    const finalOrder = await svc.syncOrderStatus(orderNo);
    assert.equal(finalOrder.status, 'SUCCESS');
    assert.ok(cdkRow.used_at);
    assert.equal(settledSuccesses.length, 1);
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0].cdk, cdkRow.cdk_code);
    // Ensure PAN/CVV never leaked into stored order JSON
    const serialized = JSON.stringify([...orders.values()]);
    assert.ok(!serialized.includes('4111111111111111'));
    assert.ok(!serialized.includes('4222222222222222'));
});

test('Dual-domain routing serves Kawaii Cat Gemini UI on gemini.yzwai.cc with strict CSP compliance', async t => {
    assert.equal(isGeminiHost({ headers: { host: 'gemini.yzwai.cc' } }), true);
    assert.equal(isGeminiHost({ headers: { host: 'pay.yzwai.cc' } }), false);

    const geminiHtml = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'gemini', 'index.html'), 'utf8');
    assert.doesNotMatch(geminiHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.doesNotMatch(geminiHtml, /\sstyle\s*=/i);
    assert.doesNotMatch(geminiHtml, /\/admin\b/i);
    assert.match(geminiHtml, /cat-logo\.png/);
    assert.match(geminiHtml, /兑换必读/);

    const portalJs = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'gemini', 'assets', 'portal.js'), 'utf8');
    assert.doesNotMatch(portalJs, /\sstyle\s*=/i);
    new vm.Script(portalJs);
    new vm.Script(fs.readFileSync(path.resolve(__dirname, '..', 'public', 'gemini-admin.js'), 'utf8'));

    // Also test Express route serves Gemini index for gemini.yzwai.cc and /gemini
    const app = express();
    app.use(express.json());
    const dummyStore = { getGeminiConfig: async () => ({ enabled: true, site_settings: { siteName: 'Gemini Test', extensionDownloadUrl: 'https://gemini.vpss.eu.cc/dl' }, countries: [], auto_refund_cdk_on_fail: true }) };
    const dummyService = createGeminiRedeemService({ store: dummyStore, upstream: {}, cardBridge: {} });
    registerGeminiRoutes(app, { store: dummyStore, ensureStoreReady: async () => {}, geminiService: dummyService, upstream: {} });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const gemRoot = await fetch(base + '/', { headers: { 'X-Forwarded-Host': 'gemini.yzwai.cc' } });
    assert.equal(gemRoot.status, 200);
    assert.match(await gemRoot.text(), /Gemini AI 自助兑换中心/);

    const gemPath = await fetch(base + '/gemini');
    assert.equal(gemPath.status, 200);
    assert.match(await gemPath.text(), /cat-logo\.png/);

    const payRedirect = await fetch(base + '/gemini?s=abc', {
        headers: { 'X-Forwarded-Host': 'pay.yzwai.cc' },
        redirect: 'manual'
    });
    assert.equal(payRedirect.status, 301);
    assert.equal(payRedirect.headers.get('location'), 'https://gemini.yzwai.cc/?s=abc');

    const gemCanonical = await fetch(base + '/gemini', {
        headers: { 'X-Forwarded-Host': 'gemini.yzwai.cc' },
        redirect: 'manual'
    });
    assert.equal(gemCanonical.status, 301);
    assert.equal(gemCanonical.headers.get('location'), '/');

    const cfgRes = await fetch(base + '/api/public/config');
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.plans.length, 6);
    assert.equal(cfg.settings.extensionDownloadUrl, 'https://gemini.vpss.eu.cc/dl');
});

test('Gemini card bridge picks sufficient-balance cards before top-up cards', () => {
    const bridge = createGeminiCardBridge({ store: {}, cardsApi: {}, fundingService: {} });
    const ranked = bridge.rankCandidates([
        { card_id: 1, provider_status: 'ACTIVE', currency: 'USD', balance: 5, successful_order_count: 2, active_job: null, disabled_at: null, retirement_key: null },
        { card_id: 2, provider_status: 'ACTIVE', currency: 'USD', balance: 25, successful_order_count: 1, active_job: null, disabled_at: null, retirement_key: null },
        { card_id: 3, provider_status: 'ACTIVE', currency: 'USD', balance: 22, successful_order_count: 2, active_job: null, disabled_at: null, retirement_key: null },
        { card_id: 4, provider_status: 'ACTIVE', currency: 'USD', balance: 50, successful_order_count: 3, active_job: null, disabled_at: null, retirement_key: null }
    ], new Map(), { excludeSet: new Set(), targetUnits: money.units('20.00'), fundingMode: 'diff' });
    // Card 4 is excluded (reached 3-order cap); Card 3 wins (enough balance + higher count 2), then Card 2, then Card 1.
    assert.deepEqual(ranked.map(c => c.card_id), [3, 2, 1]);
});

test('Gemini allowedRegions config, upstream forwarding, and REGION_LOCKED classification work without disabling cards', async () => {
    assert.deepEqual(createGeminiConfig.normalizeAllowedRegions('bo, ph, JP, invalid, jp，US'), ['BO', 'PH', 'JP', 'US']);
    assert.deepEqual(createGeminiConfig.normalizeAllowedRegions(['tr', 'TR', '12', 'id']), ['TR', 'ID']);

    const sent = [];
    const client = createGeminiUpstreamClient({
        getConfig: async () => ({ upstream_url: 'https://gemini.vpss.eu.cc', upstream_api_key: 'gp_live_test_123456' }),
        fetchImpl: async (url, init) => {
            sent.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 201, text: async () => JSON.stringify({ order: { id: 'UP-1', status: 'SESSION_RECEIVED' } }) };
        }
    });
    const created = await client.createOrder({
        planId: 'GEMINI_PRO',
        countryCode: 'JP',
        allowedRegions: ['BO', 'PH', 'JP'],
        sessionId: 'sid',
        sessionToken: 'stok',
        cardPayload: { number: '4111' }
    });
    assert.equal(created.ok, true);
    assert.deepEqual(sent[0].body.allowedRegions, ['BO', 'PH', 'JP']);

    const regionLockedOrder = {
        status: 'FAILED',
        outcome: { tag: 'REGION_LOCKED', lockedRegion: 'BR', reason: 'REGION_LOCKED' }
    };
    const classified = classifyUpstreamOrder(regionLockedOrder);
    assert.equal(classified.state, 'FAILED');
    assert.equal(classified.stage, 'REGION_LOCKED');
    assert.equal(classified.errorCode, 'REGION_LOCKED');
    assert.equal(classified.lockedRegion, 'BR');
    assert.match(classified.errorMessage, /BR/);
    assert.equal(isCardRelatedFailure(regionLockedOrder, classified.errorMessage), false);
});

test('Gemini card bridge reads cards:sensitive BEFORE funding and aborts without funding on permission error', async () => {
    const geminiCfg = { funding_mode: 'diff', plan_prices: { gemini_pro: '20.00' }, funding_buffer_usd: '0.00' };
    const orbitCfg = { base_url: 'https://orbitcard.cc', api_key: 'k' };
    const managedRow = {
        card_id: 20639848, last4: '4321', provider_status: 'ACTIVE', currency: 'USD',
        balance: '9.15', successful_order_count: 1, active_job: null, disabled_at: null, retirement_key: null
    };

    // Case 1: Happy path — cardDetailSensitive MUST run before ensureCardFunded, and billing_address/holder map cleanly
    const callOrder = [];
    const bridgeOk = createGeminiCardBridge({
        store: {
            getGptApiConfig: async () => orbitCfg,
            withCardAllocationLock: async (_baseUrl, fn) => fn({
                syncCards: async () => {},
                disableExhaustedCards: async () => {},
                listCards: async () => [managedRow],
                reserveCardForExternal: async () => ({ ...managedRow })
            }),
            settleExternalCardUse: async () => {}
        },
        cardsApi: {
            listCards: async () => [{ card_id: 20639848, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '9.15', last4: '4321' }],
            cardDetailsInBatches: async () => [{ card_id: 20639848, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '9.15', last4: '4321' }],
            cardDetailSensitive: async () => {
                callOrder.push('cardDetailSensitive');
                return {
                    card_id: 20639848,
                    last4: '4321',
                    provider_status: 'ACTIVE',
                    balance_amount: '9.15',
                    sensitive: {
                        number: '4111111111114321',
                        exp: '08/29',
                        cvv: '321',
                        holder: 'ALICE SMITH',
                        billing: {
                            address_line_one: '123 Orbit Way',
                            city: 'Tokyo',
                            state: 'TY',
                            country: 'JP',
                            post_code: '10001'
                        }
                    }
                };
            }
        },
        fundingService: {
            ensureCardFunded: async ({ card }) => {
                callOrder.push('ensureCardFunded');
                assert.equal(card.balance_amount, '9.15');
                return { funded: true, fundingMode: 'diff', fundingKey: 'gf-1', amount: '10.85', targetBalance: '20.00', card };
            }
        }
    });

    const prepared = await bridgeOk.allocateAndPrepareCard({
        orderNo: 'GM-ORDER-1', attemptNo: 1, planType: 'gemini_pro', countryCode: 'JP', geminiCfg
    });
    assert.deepEqual(callOrder, ['cardDetailSensitive', 'ensureCardFunded']);
    assert.equal(prepared.cardPayload.holder, 'ALICE SMITH');
    assert.equal(prepared.cardPayload.address1, '123 Orbit Way');
    assert.equal(prepared.cardPayload.postal, '10001');

    // Case 2: cardDetailSensitive fails (e.g. 403 missing scope) -> ensureCardFunded MUST NOT run, lock released
    let fundingCalls = 0;
    const releasedJobs = [];
    const bridgeFail = createGeminiCardBridge({
        store: {
            getGptApiConfig: async () => orbitCfg,
            withCardAllocationLock: async (_baseUrl, fn) => fn({
                syncCards: async () => {},
                disableExhaustedCards: async () => {},
                listCards: async () => [managedRow],
                reserveCardForExternal: async () => ({ ...managedRow })
            }),
            settleExternalCardUse: async (jobKey, opts) => { releasedJobs.push({ jobKey, opts }); }
        },
        cardsApi: {
            listCards: async () => [{ card_id: 20639848, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '9.15', last4: '4321' }],
            cardDetailsInBatches: async () => [{ card_id: 20639848, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '9.15', last4: '4321' }],
            cardDetailSensitive: async () => {
                const err = new Error('Orbitcard 密钥、出口 IP 或接口权限不足，请联系管理员检查配置');
                err.status = 403;
                throw err;
            }
        },
        fundingService: {
            ensureCardFunded: async () => { fundingCalls++; }
        }
    });

    await assert.rejects(
        () => bridgeFail.allocateAndPrepareCard({ orderNo: 'GM-ORDER-2', attemptNo: 1, planType: 'gemini_pro', countryCode: 'JP', geminiCfg }),
        /权限不足/
    );
    assert.equal(fundingCalls, 0);
    assert.equal(releasedJobs.length, 1);
    assert.equal(releasedJobs[0].opts.outcome, 'released');
    assert.equal(releasedJobs[0].opts.disableCard, false);
});

test('Gemini classifies CARD_FILL Verify it\'s you separately from bank 3DS without disabling healthy cards', () => {
    const verifyOrder = {
        status: 'FAILED',
        outcome: {
            code: 'CARD_NUMBER_FIELD_NOT_FOUND',
            tag: '需要 3DS 验证',
            reason: '发卡行触发 3DS 身份验证弹窗（Verify it\'s you），无法自动通过'
        },
        worker: { stage: 'CARD_FILL' }
    };
    const vClass = classifyUpstreamOrder(verifyOrder);
    assert.equal(vClass.state, 'FAILED');
    assert.equal(vClass.stage, 'VERIFY_IDENTITY');
    assert.equal(vClass.errorCode, 'VERIFY_IDENTITY');
    assert.match(vClass.errorMessage, /payments\.google\.com/);
    assert.equal(isCardRelatedFailure(verifyOrder, vClass.errorMessage), false);

    const bank3dsOrder = {
        status: 'FAILED',
        outcome: {
            code: 'THREE_DS_REQUIRED',
            tag: '需要 3DS 验证',
            reason: '发卡行触发 3DS 验证'
        },
        worker: { stage: 'SUBMIT_PAYMENT' }
    };
    const bClass = classifyUpstreamOrder(bank3dsOrder);
    assert.equal(bClass.state, 'FAILED');
    assert.equal(bClass.stage, 'CARD_3DS_REQUIRED');
    assert.equal(bClass.errorCode, 'CARD_3DS_REQUIRED');
});

test('Gemini diff top-up enforces configured min_topup_usd floor and surfaces 50009 guidance', async () => {
    const raised = computeTopupPlan({
        fundingMode: 'diff',
        balanceUnits: money.units('19.66'),
        planUnits: money.units('20.00'),
        targetUnits: money.units('20.00'),
        minTopupUnits: money.units('10.00')
    });
    assert.equal(raised.needed, true);
    assert.equal(raised.amountStr, '10.00');
    assert.equal(raised.raisedToMin, true);
    assert.equal(raised.rawShortfallStr, '0.34');

    const exact = computeTopupPlan({
        fundingMode: 'diff',
        balanceUnits: money.units('4.66'),
        planUnits: money.units('20.00'),
        targetUnits: money.units('20.00'),
        minTopupUnits: money.units('10.00')
    });
    assert.deepEqual(exact, { needed: true, amountStr: '15.34', amountUnits: money.units('15.34') });

    const sufficient = computeTopupPlan({
        fundingMode: 'diff',
        balanceUnits: money.units('20.00'),
        planUnits: money.units('20.00'),
        targetUnits: money.units('20.00'),
        minTopupUnits: money.units('10.00')
    });
    assert.deepEqual(sufficient, { needed: false, amountStr: '0.00', amountUnits: 0n });

    // Ensure ensureCardFunded submits 10.00 USD instead of 0.34 USD when min_topup_usd = 10.00
    const calls = [];
    const createdFundings = [];
    const svc = createGeminiFundingService({
        api: {
            async request(_cfg, op, body, idem) {
                calls.push({ op, body, idem });
                if (op === 'getAccountBalance') return { success: true, status: 200, data: { available_balance: '100.00' } };
                if (op === 'rechargeCard') return { success: true, status: 200, data: { order_no: 'OR-MIN-1', status: 'success', completed: true } };
                return { success: false, status: 400 };
            }
        },
        cardsApi: {
            async cardDetail() {
                return { card_id: 20757639, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '29.66' };
            }
        },
        store: {
            async createGeminiFunding(row) { createdFundings.push(row); },
            async updateGeminiFunding() {}
        },
        sleep: async () => {}
    });
    const res = await svc.ensureCardFunded({
        orbitCfg: { base_url: 'https://api.orbitcard.test' },
        geminiCfg: { funding_mode: 'diff', plan_prices: { gemini_pro: '20.00' }, funding_buffer_usd: '0.00', min_topup_usd: '10.00' },
        orderNo: 'GM-MIN-TEST',
        jobKey: 'gem-GM-MIN-TEST-1',
        planType: 'gemini_pro',
        card: { card_id: 20757639, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '19.66' }
    });
    assert.equal(res.funded, true);
    assert.equal(res.amount, '10.00');
    assert.equal(calls.find(c => c.op === 'rechargeCard').body.amount, '10.00');
    assert.match(createdFundings[0].message, /0\.34 USD.*10\.00 USD/);

    // Verify 50009 rejection surfaces clear actionable message
    const svc50009 = createGeminiFundingService({
        api: {
            async request(_cfg, op) {
                if (op === 'getAccountBalance') return { success: true, status: 200, data: { available_balance: '100.00' } };
                if (op === 'rechargeCard') return { success: false, status: 400, code: 50009, error: '请求参数无效' };
                return { success: false, status: 400 };
            }
        },
        cardsApi: {},
        store: { async createGeminiFunding() {}, async updateGeminiFunding() {} },
        sleep: async () => {}
    });
    await assert.rejects(
        () => svc50009.ensureCardFunded({
            orbitCfg: { base_url: 'https://api.orbitcard.test' },
            geminiCfg: { funding_mode: 'diff', plan_prices: { gemini_pro: '20.00' }, funding_buffer_usd: '0.00', min_topup_usd: '1.00' },
            orderNo: 'GM-50009-TEST',
            jobKey: 'gem-GM-50009-TEST-1',
            planType: 'gemini_pro',
            card: { card_id: 20757639, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '19.66' }
        }),
        /50009.*单次最低补款下限/
    );
});
