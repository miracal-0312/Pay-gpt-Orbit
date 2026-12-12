'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');

const { GEMINI_PLANS, geminiPlanByType, validatePlanOrderMode } = require('../src/gemini/gemini-plans');
const createGeminiConfig = require('../src/gemini/gemini-config');
const { createGeminiUpstreamClient } = require('../src/gemini/gemini-upstream-client');
const { createGeminiRedeemService, classifyUpstreamOrder, isCardRelatedFailure, isValidTotpSecret } = require('../src/gemini/gemini-redeem-service');
const { registerGeminiRoutes } = require('../src/http/gemini-http');
const { encryptConfigSecret, decryptConfigSecret } = require('../src/db/mysql-core');

test('Gemini v1 plans include all 6 AI plans and validate orderMode combinations', () => {
    assert.deepEqual(
        GEMINI_PLANS.map(p => p.upstreamPlanId),
        ['GEMINI_PLUS', 'GEMINI_PLUS_ANNUAL', 'GEMINI_PRO', 'GEMINI_PRO_ANNUAL', 'GEMINI_ULTRA_5X', 'GEMINI_ULTRA_20X']
    );
    assert.equal(geminiPlanByType('gemini_plus').productId, 'g1.helium.3months_ip_75p.acq');
    assert.equal(geminiPlanByType('gemini_plus_annual').billingPeriod, 'annual');
    assert.equal(geminiPlanByType('gemini_pro_annual').productId, 'g1.2tb.ai.annual');
    assert.equal(geminiPlanByType('gemini_ultra_5x').tier, 'ULTRA');

    assert.equal(validatePlanOrderMode('gemini_pro_annual', 'upgrade_annual').ok, true);
    assert.equal(validatePlanOrderMode('gemini_plus_annual', 'upgrade_annual').ok, true);
    assert.equal(validatePlanOrderMode('gemini_pro', 'upgrade_annual').ok, false);
    assert.equal(validatePlanOrderMode('gemini_ultra_5x', 'upgrade_annual').ok, false);
    assert.equal(validatePlanOrderMode('gemini_ultra_5x', 'upgrade_ultra').ok, true);
    assert.equal(validatePlanOrderMode('gemini_ultra_20x', 'upgrade_ultra').ok, true);
    assert.equal(validatePlanOrderMode('gemini_pro', 'upgrade_ultra').ok, false);
});

test('Gemini config supports sk5:// and host:port:user:pass proxies plus regionLockPolicy settings', async () => {
    const env = { ADMIN_TOKEN_SECRET: 'k'.repeat(40) };
    const db = new Map();
    const cfgStore = createGeminiConfig({
        getConfigValues: async keys => Object.fromEntries(keys.filter(k => db.has(k)).map(k => [k, db.get(k)])),
        saveConfigValues: async values => { for (const [k, v] of Object.entries(values)) db.set(k, v); },
        encryptConfigSecret,
        decryptConfigSecret,
        env
    });

    const saved = await cfgStore.saveGeminiConfig({
        default_proxy: '1.2.3.4:1080:user01:pass01',
        region_lock_policy: 'confirm_outside_allowed',
        region_confirm_timeout_sec: 900,
        allow_user_region_confirm: true,
        plan_prices: { gemini_plus: '9.50', gemini_plus_annual: '95.00', gemini_pro_annual: '199.00' },
        countries: [{ code: 'JP', enabled: true, proxy: 'sk5://user:pass@5.6.7.8:1080' }]
    });
    assert.equal(saved.default_proxy, '1.2.3.4:1080:user01:pass01');
    assert.equal(saved.region_lock_policy, 'confirm_outside_allowed');
    assert.equal(saved.region_confirm_timeout_sec, 900);
    assert.equal(saved.allow_user_region_confirm, true);
    assert.equal(saved.plan_prices.gemini_plus, '9.50');
    assert.equal(saved.plan_prices.gemini_pro_annual, '199.00');
    assert.equal(saved.countries.find(c => c.code === 'JP').proxy, 'sk5://user:pass@5.6.7.8:1080');

    await assert.rejects(() => cfgStore.saveGeminiConfig({ default_proxy: 'http://127.0.0.1:8080' }), /本机|内网/);
    await assert.rejects(() => cfgStore.saveGeminiConfig({ default_proxy: '169.254.169.254:80:a:b' }), /本机|内网/);
    await assert.rejects(() => cfgStore.saveGeminiConfig({ region_confirm_timeout_sec: 15 }), /30–1200/);
    await assert.rejects(() => cfgStore.saveGeminiConfig({ region_lock_policy: 'bogus' }), /confirm/);
});

test('Gemini upgrade_annual with useExistingCard skips card pool, forwards memory-only reauth, and never persists secrets', async () => {
    const orders = new Map();
    const sentBodies = [];
    let cardAllocations = 0;
    const cdkRow = { cdk_code: 'YZW-ANNUAL-001', plan_type: 'gemini_pro_annual', type: '自助', is_active: 1, used_at: null, manual_redeemed_at: null };
    const cfg = {
        enabled: true,
        upstream_url: 'https://gemini.vpss.eu.cc',
        funding_mode: 'diff',
        plan_prices: { gemini_pro_annual: '200.00' },
        funding_buffer_usd: '0.00',
        auto_retry_on_card_fail: true,
        auto_refund_cdk_on_fail: true,
        default_proxy: '',
        allowed_regions: ['BO', 'JP'],
        region_lock_policy: 'confirm_outside_allowed',
        region_confirm_timeout_sec: 600,
        allow_user_region_confirm: false,
        site_settings: { maintenanceMode: false },
        countries: [{ code: 'JP', name: '日本', flag: '🇯🇵', enabled: true, proxy: '' }]
    };

    const store = {
        getGeminiConfig: async () => cfg,
        verifyCdkDetails: async code => code === cdkRow.cdk_code ? cdkRow : null,
        getLatestGeminiOrderByCdk: async () => null,
        getGeminiOrderByNo: async no => orders.get(no) || null,
        claimCdkForGeminiOrder: async draft => {
            const full = { ...draft, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
            orders.set(draft.orderNo, full);
            return { ok: true, order: full, cdk: cdkRow };
        },
        updateActiveGeminiOrder: async (no, patch) => {
            const next = { ...orders.get(no), ...patch };
            orders.set(no, next);
            return next;
        },
        appendGeminiOrderLog: async (no, message, level = 'info') => {
            const cur = orders.get(no);
            cur.logs = [...(cur.logs || []), { at: new Date().toISOString(), level, message }];
            return cur.logs;
        }
    };

    const upstream = createGeminiUpstreamClient({
        getConfig: async () => ({ upstream_url: 'https://gemini.vpss.eu.cc', upstream_api_key: 'gp_live_test_key' }),
        fetchImpl: async (url, init) => {
            if (url.endsWith('/api/v1/sessions/slot')) {
                return { ok: true, status: 201, text: async () => JSON.stringify({ sessionId: 'slot1', sessionToken: 'tok1', expiresAt: Date.now() + 1800000 }) };
            }
            if (url.includes('/api/v1/sessions/slot1') && init.method === 'POST') {
                return { ok: true, status: 200, text: async () => JSON.stringify({ session: { email: 'u@gmail.com', hasSession: true } }) };
            }
            if (url.endsWith('/api/v1/orders')) {
                sentBodies.push(JSON.parse(init.body));
                return { ok: true, status: 201, text: async () => JSON.stringify({ order: { id: 'UP-ANN-1', status: 'SESSION_RECEIVED' }, credits: 99 }) };
            }
            return { ok: true, status: 200, text: async () => JSON.stringify({ order: { id: 'UP-ANN-1', status: 'SESSION_RECEIVED' } }) };
        }
    });

    const cardBridge = {
        allocateAndPrepareCard: async () => { cardAllocations += 1; throw new Error('must not allocate card'); }
    };

    const svc = createGeminiRedeemService({ store, upstream, cardBridge });
    assert.equal(isValidTotpSecret('JBSWY3DPEHPK3PXP'), true);
    assert.equal(isValidTotpSecret('otpauth://totp/Google:u@gmail.com?secret=JBSWY3DPEHPK3PXP&issuer=Google'), true);
    assert.equal(isValidTotpSecret('not-valid-secret-!!!'), false);

    const slot = await svc.createRedeemSlot({ cdkCode: cdkRow.cdk_code });
    await svc.uploadManualCookies({ slotId: slot.slot.id, email: 'u@gmail.com', cookiesInput: 'SID=1; HSID=2' });

    // Reject invalid TOTP secret before claiming CDK
    const badTotp = await svc.submitRedemption({
        cdkCode: cdkRow.cdk_code,
        slotId: slot.slot.id,
        orderMode: 'upgrade_annual',
        useExistingCard: true,
        totpSecret: 'bad!!!'
    });
    assert.equal(badTotp.ok, false);
    assert.equal(badTotp.error, 'INVALID_TOTP_SECRET');

    const res = await svc.submitRedemption({
        cdkCode: cdkRow.cdk_code,
        slotId: slot.slot.id,
        orderMode: 'upgrade_annual',
        useExistingCard: true,
        cardLast4: '5508',
        googlePassword: 'SuperSecretPassword!',
        totpSecret: 'JBSWY3DPEHPK3PXP'
    });
    assert.equal(res.ok, true);
    assert.equal(cardAllocations, 0);
    assert.equal(sentBodies.length, 1);
    assert.equal(sentBodies[0].plan, 'GEMINI_PRO_ANNUAL');
    assert.equal(sentBodies[0].orderMode, 'upgrade_annual');
    assert.equal(sentBodies[0].useExistingCard, true);
    assert.equal(sentBodies[0].cardLast4, '5508');
    assert.equal(sentBodies[0].card, undefined);
    assert.equal(sentBodies[0].regionLockPolicy, 'confirm_outside_allowed');
    assert.equal(sentBodies[0].regionConfirmTimeoutSec, 600);
    assert.equal(sentBodies[0].googlePassword, 'SuperSecretPassword!');
    assert.equal(sentBodies[0].totpSecret, 'JBSWY3DPEHPK3PXP');

    const serialized = JSON.stringify([...orders.values()]);
    assert.ok(!serialized.includes('SuperSecretPassword!'));
    assert.ok(!serialized.includes('JBSWY3DPEHPK3PXP'));
});

test('Gemini AWAITING_3DS and AWAITING_REGION_CONFIRM end-to-end service & HTTP routes', async t => {
    const CDK = 'YZW-INTERACT-001';
    const notifications = [];
    const upstreamActions = [];
    const orders = new Map([[
        'GM20261211INT001',
        {
            orderNo: 'GM20261211INT001',
            cdkCode: CDK,
            planType: 'gemini_pro',
            upstreamPlanId: 'GEMINI_PRO',
            orderMode: 'new',
            useExistingCard: false,
            countryCode: 'BO',
            email: 'cust@gmail.com',
            status: 'RUNNING',
            stage: 'BINDING',
            stageLabel: '正在绑卡',
            upstreamOrderId: 'UP-INT-1',
            upstreamStatus: 'BINDING',
            logs: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        }
    ]]);

    let upstreamOrderState = {
        id: 'UP-INT-1',
        status: 'AWAITING_REGION_CONFIRM',
        region: 'BO',
        lockedRegion: 'US',
        regionConfirm: {
            status: 'WAITING',
            lockedRegion: 'US',
            orderRegion: 'BO',
            effectiveRegion: 'US',
            onlyLockedRegionAllowed: true,
            stage: 'CARD_FILL',
            message: '检测到账号锁定在 US',
            allowedActions: ['continue', 'cancel'],
            expiresAt: new Date(Date.now() + 600000).toISOString()
        }
    };

    const cfg = {
        enabled: true,
        allow_user_region_confirm: false,
        auto_refund_cdk_on_fail: true,
        site_settings: { siteName: 'Gemini' },
        countries: []
    };

    const store = {
        getGeminiConfig: async () => cfg,
        getGeminiOrderByNo: async no => orders.get(no) || null,
        getLatestGeminiOrderByCdk: async code => [...orders.values()].find(o => o.cdkCode === code) || null,
        updateGeminiOrder: async (no, patch) => {
            const snap = patch.upstreamSnapshot ?? orders.get(no).upstreamSnapshot;
            const next = {
                ...orders.get(no),
                ...patch,
                lockedRegion: snap?.lockedRegion || snap?.regionConfirm?.lockedRegion || orders.get(no).lockedRegion || null,
                threeDs: snap?.threeDs || null,
                regionConfirm: snap?.regionConfirm || null
            };
            orders.set(no, next);
            return next;
        },
        appendGeminiOrderLog: async (no, message, level = 'info') => {
            orders.get(no).logs.push({ at: new Date().toISOString(), level, message });
            return orders.get(no).logs;
        }
    };

    const upstream = {
        getOrderStatus: async () => ({ ok: true, order: upstreamOrderState }),
        getOrderRegionConfirm: async () => ({ ok: true, status: 'AWAITING_REGION_CONFIRM', lockedRegion: 'US', regionConfirm: upstreamOrderState.regionConfirm }),
        submitOrderRegionConfirm: async (id, payload) => {
            upstreamActions.push({ type: 'region-confirm', id, payload });
            return { ok: true, actionId: 'act_rc_1', action: payload.action, confirmRegion: payload.confirmRegion || null, lockedRegion: 'US', regionConfirm: upstreamOrderState.regionConfirm };
        },
        getOrderThreeDs: async () => ({ ok: true, status: 'AWAITING_3DS', threeDs: upstreamOrderState.threeDs }),
        getOrderThreeDsScreenshot: async (_id, { format }) => (
            format === 'base64'
                ? { ok: true, mimeType: 'image/png', screenshotVersion: 2, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }
                : { ok: true, mimeType: 'image/png', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }
        ),
        submitOrderThreeDsAction: async (id, payload) => {
            upstreamActions.push({ type: '3ds', id, payload });
            return { ok: true, actionId: 'act_3ds_1', action: payload.action, threeDs: upstreamOrderState.threeDs };
        }
    };

    const svc = createGeminiRedeemService({
        store,
        upstream,
        cardBridge: {},
        notify: async (kind, order) => { notifications.push({ kind, orderNo: order.orderNo, lockedRegion: order.lockedRegion }); }
    });

    // 1. Sync enters AWAITING_REGION_CONFIRM and triggers Telegram alert exactly once
    await svc.syncOrderStatus('GM20261211INT001');
    await svc.syncOrderStatus('GM20261211INT001');
    assert.equal(orders.get('GM20261211INT001').stage, 'AWAITING_REGION_CONFIRM');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].kind, 'region_confirm');
    assert.equal(notifications[0].lockedRegion, 'US');

    // Redacted lookup hides interactive regionConfirm
    const redacted = await svc.lookupOrder('GM20261211INT001');
    assert.equal(redacted.order.redacted, true);
    assert.equal(redacted.order.regionConfirm, null);

    // Mount HTTP routes for testing public vs admin access
    const app = express();
    app.use(express.json());
    registerGeminiRoutes(app, { store, ensureStoreReady: async () => {}, geminiService: svc, upstream });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    // Public user cannot click continue when allow_user_region_confirm is false
    const pubDeny = await fetch(`${base}/api/public/orders/GM20261211INT001/region-confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cdk: CDK, action: 'continue', confirmRegion: 'US' })
    });
    assert.equal(pubDeny.status, 403);
    assert.equal((await pubDeny.json()).error, 'REGION_CONFIRM_ADMIN_ONLY');

    // Admin with mismatched confirmRegion gets 400 REGION_CONFIRM_MISMATCH
    const mismatch = await fetch(`${base}/api/admin/gemini/orders/GM20261211INT001/region-confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'continue', confirmRegion: 'JP' })
    });
    assert.equal(mismatch.status, 400);
    assert.equal((await mismatch.json()).error, 'REGION_CONFIRM_MISMATCH');

    // Admin approves locked region US
    const approved = await fetch(`${base}/api/admin/gemini/orders/GM20261211INT001/region-confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'continue', confirmRegion: 'US' })
    });
    assert.equal(approved.status, 200);
    assert.equal(upstreamActions[0].payload.confirmRegion, 'US');

    // 2. Now upstream enters AWAITING_3DS
    upstreamOrderState = {
        id: 'UP-INT-1',
        status: 'AWAITING_3DS',
        threeDs: {
            status: 'WAITING',
            phase: 'CHALLENGE_OPEN',
            prompt: 'Enter OTP',
            challengeUrl: 'https://internal-bank.example/secret',
            hasCodeInput: true,
            buttons: ['Submit', 'Resend'],
            viewport: { width: 1280, height: 800 },
            message: '请输入发卡行 3DS 验证码',
            screenshotVersion: 2,
            hasScreenshot: true,
            expiresAt: new Date(Date.now() + 180000).toISOString()
        }
    };
    await svc.syncOrderStatus('GM20261211INT001');
    assert.equal(orders.get('GM20261211INT001').stage, 'AWAITING_3DS');

    // Public 3DS status requires CDK and strips internal challengeUrl
    const denied3ds = await fetch(`${base}/api/public/orders/GM20261211INT001/3ds?cdk=WRONG`);
    assert.equal(denied3ds.status, 404);

    const ok3ds = await fetch(`${base}/api/public/orders/GM20261211INT001/3ds?cdk=${encodeURIComponent(CDK)}`);
    assert.equal(ok3ds.status, 200);
    const ok3dsBody = await ok3ds.json();
    assert.equal(ok3dsBody.threeDs.phase, 'CHALLENGE_OPEN');
    assert.equal(ok3dsBody.threeDs.challengeUrl, undefined);
    assert.match(ok3dsBody.threeDs.screenshotUrl, /^\/api\/public\/orders\//);

    // Screenshot works in both base64 and binary PNG formats
    const shotB64 = await fetch(`${base}/api/public/orders/GM20261211INT001/3ds/screenshot?cdk=${encodeURIComponent(CDK)}&format=base64`);
    assert.equal(shotB64.status, 200);
    assert.match((await shotB64.json()).dataUrl, /^data:image\/png;base64,/);

    const shotBin = await fetch(`${base}/api/public/orders/GM20261211INT001/3ds/screenshot?cdk=${encodeURIComponent(CDK)}`);
    assert.equal(shotBin.status, 200);
    assert.match(shotBin.headers.get('content-type'), /image\/png/);

    // Submit OTP code -> forwards to upstream, NEVER writes code into order logs
    const otpRes = await fetch(`${base}/api/public/orders/GM20261211INT001/3ds/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cdk: CDK, action: 'submit_code', code: '839201' })
    });
    assert.equal(otpRes.status, 200);
    assert.equal(upstreamActions[1].payload.code, '839201');
    assert.ok(!JSON.stringify(orders.get('GM20261211INT001').logs).includes('839201'));

    // Invalid click_point out of [0, 1] is rejected
    const badPoint = await fetch(`${base}/api/public/orders/GM20261211INT001/3ds/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cdk: CDK, action: 'click_point', x: 1.5, y: 0.5 })
    });
    assert.equal(badPoint.status, 400);
    assert.equal((await badPoint.json()).error, 'INVALID_THREE_DS_ACTION');
});

test('Gemini classifies new v1 outcome tags accurately without falsely disabling Orbitcards', () => {
    const cases = [
        [{ status: 'FAILED', outcome: { code: 'UPGRADE_ANNUAL_NOT_SUPPORTED', tag: 'Ultra 不支持年付' } }, 'UPGRADE_ANNUAL_NOT_SUPPORTED'],
        [{ status: 'FAILED', outcome: { code: 'UPGRADE_PLAN_MISMATCH', tag: '同套餐年付不匹配' } }, 'UPGRADE_PLAN_MISMATCH'],
        [{ status: 'FAILED', outcome: { code: 'ALREADY_ANNUAL', tag: '已是年付方案' } }, 'ALREADY_ANNUAL'],
        [{ status: 'FAILED', outcome: { code: 'SUBSCRIBE_COUNTRY_MISMATCH', tag: 'Play 地区不匹配' } }, 'SUBSCRIBE_COUNTRY_MISMATCH'],
        [{ status: 'FAILED', outcome: { code: 'PLAY_AUTH_401', tag: '结算登录态失效' } }, 'PLAY_AUTH_401'],
        [{ status: 'FAILED', outcome: { code: 'WALLET_ACCOUNT_FORBIDDEN', tag: '付款资料受限' } }, 'WALLET_ACCOUNT_FORBIDDEN'],
        [{ status: 'FAILED', outcome: { code: 'SUBSCRIBE_REAUTH_REQUIRED', tag: 'SUBSCRIBE_REAUTH_REQUIRED' } }, 'SUBSCRIBE_REAUTH_REQUIRED'],
        [{ status: 'FAILED', outcome: { code: 'REGION_CONFIRM_TIMEOUT', tag: '锁区确认超时', lockedRegion: 'US' } }, 'REGION_CONFIRM_TIMEOUT'],
        [{ status: 'FAILED', outcome: { code: 'EMAIL_FAIL_LIMIT_REACHED', tag: 'EMAIL_FAIL_LIMIT_REACHED' } }, 'EMAIL_FAIL_LIMIT_REACHED'],
        [{ status: 'SUBSCRIPTION_PENDING', outcome: { tag: '扣款待确认（请核对订阅）', chargeSubmitted: true } }, 'CHARGE_PENDING_CHECK']
    ];
    for (const [sample, expectedCode] of cases) {
        const res = classifyUpstreamOrder(sample);
        assert.equal(res.state, 'FAILED');
        assert.equal(res.errorCode, expectedCode);
        assert.equal(isCardRelatedFailure(sample, res.errorMessage), false, `must not disable card for ${expectedCode}`);
    }
});

test('Gemini v1 helper routes (/health, /api/public/cdk-portal/version), listOrders, and upgrade default useExistingCard', async t => {
    const requestedUrls = [];
    const client = createGeminiUpstreamClient({
        getConfig: async () => ({ upstream_url: 'https://gemini.vpss.eu.cc', upstream_api_key: 'gp_live_test' }),
        fetchImpl: async url => {
            requestedUrls.push(String(url));
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ orders: [{ id: 'ord_1', status: 'SUBSCRIPTION_ACTIVE' }] })
            };
        }
    });
    const listRes = await client.listOrders({ status: 'SUBSCRIPTION_ACTIVE', limit: 25 });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.orders.length, 1);
    assert.match(requestedUrls[0], /\/api\/v1\/orders\?status=SUBSCRIPTION_ACTIVE&limit=25$/);

    // Upgrade mode omitting useExistingCard defaults to reusing existing card & plan.defaultCountry
    const CDK = 'YZW-GEMUPGDEFAULT-ULTRA5X';
    let createdPayload = null;
    const store = {
        getGeminiConfig: async () => ({
            enabled: true, auto_refund_cdk_on_fail: true, countries: [], default_proxy: '',
            site_settings: { extensionDownloadUrl: 'https://gemini.yzwai.cc/assets/Hajimi.zip?v=1.4.5' }
        }),
        verifyCdkDetails: async () => ({ cdk_code: CDK, plan_type: 'gemini_ultra_5x', used: 0 }),
        getLatestGeminiOrderByCdk: async () => null,
        claimCdkForGeminiOrder: async row => ({ ok: true, order: { ...row, logs: [] } }),
        updateActiveGeminiOrder: async (no, patch) => ({ orderNo: no, cdkCode: CDK, planType: 'gemini_ultra_5x', ...patch, logs: [] }),
        appendGeminiOrderLog: async () => [],
        settleGeminiOrderFailure: async patch => ({ ...patch, status: 'FAILED' })
    };
    const upstream = {
        createSessionSlot: async () => ({ ok: true, sessionId: 'a'.repeat(32), sessionToken: 'b'.repeat(43), expiresAt: Date.now() + 60000 }),
        getSessionStatus: async () => ({ ok: true, session: { hasSession: true, email: 'upg@gmail.com' } }),
        createOrder: async payload => {
            createdPayload = payload;
            return { ok: true, orderId: 'UP_DEF_1', order: { id: 'UP_DEF_1', status: 'SESSION_RECEIVED' } };
        }
    };
    const svc = createGeminiRedeemService({ store, upstream, cardBridge: { allocateAndPrepareCard: async () => { throw new Error('must not allocate card'); } } });
    const slot = await svc.createRedeemSlot({ cdkCode: CDK });
    const submitted = await svc.submitRedemption({ cdkCode: CDK, slotId: slot.slot.id, orderMode: 'upgrade_ultra' });
    assert.equal(submitted.ok, true);
    assert.equal(createdPayload.useExistingCard, true);
    assert.equal(createdPayload.cardPayload, null);
    assert.equal(createdPayload.countryCode, 'JP');

    // Public helper endpoints /health and /api/public/cdk-portal/version
    const app = express();
    app.use(express.json());
    registerGeminiRoutes(app, { store, ensureStoreReady: async () => {}, geminiService: svc, upstream });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const ver = await fetch(`${base}/api/public/cdk-portal/version`);
    assert.equal(ver.status, 200);
    const verData = await ver.json();
    assert.equal(verData.ok, true);
    assert.equal(verData.extensionVersion, '1.4.5');
});
