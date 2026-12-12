'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGeminiRedeemService } = require('../src/gemini/gemini-redeem-service');

const CDK = 'YZW-GEMTEST00002-GEMINI_PRO';

function retryWaitingOrder() {
    return {
        orderNo: 'GM20261208ABCDEF', cdkCode: CDK, planType: 'gemini_pro', countryCode: 'JP',
        email: 'buyer@gmail.com', status: 'RUNNING', stage: 'CARD_RETRY_NEED_SESSION', stageLabel: '等待重试',
        retryCount: 1, retryMax: 1, retryWaiting: true, retrySlotId: 's_retry', retrySlotToken: 'tok_secret',
        retryPushUrl: 'https://upstream.example/push', triedCardIds: [101], cardLast4: '1111', authMode: 'extension',
        logs: [{ at: '2026-12-08T00:00:00Z', level: 'warn', message: 'buyer@gmail.com 原卡失败' }],
        createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z'
    };
}

function harness({ sessionDelayMs = 0 } = {}) {
    const orders = new Map([[retryWaitingOrder().orderNo, retryWaitingOrder()]]);
    let allocations = 0;
    let created = 0;
    const store = {
        getGeminiConfig: async () => ({ auto_refund_cdk_on_fail: true, countries: [], default_proxy: '' }),
        getGeminiOrderByNo: async no => orders.get(no) || null,
        getLatestGeminiOrderByCdk: async code => [...orders.values()].find(o => o.cdkCode === code) || null,
        updateGeminiOrder: async (no, patch) => { const next = { ...orders.get(no), ...patch }; orders.set(no, next); return next; },
        updateActiveGeminiOrder: async (no, patch) => {
            if (!['PENDING', 'RUNNING'].includes(orders.get(no)?.status)) return null;
            const next = { ...orders.get(no), ...patch }; orders.set(no, next); return next;
        },
        appendGeminiOrderLog: async () => [],
        settleGeminiOrderFailure: async ({ orderNo }) => orders.get(orderNo),
        settleExternalCardUse: async () => ({ settled: true })
    };
    const upstream = {
        getSessionStatus: async () => {
            if (sessionDelayMs) await new Promise(resolve => setTimeout(resolve, sessionDelayMs));
            return { ok: true, session: { hasSession: true, email: 'buyer@gmail.com' } };
        },
        createOrder: async () => { created += 1; return { ok: true, orderId: `UP_${created}`, order: { id: `UP_${created}`, status: 'QUEUED' } }; },
        getOrderStatus: async id => ({ ok: true, order: { id, status: 'QUEUED' } })
    };
    const cardBridge = {
        allocateAndPrepareCard: async ({ orderNo, attemptNo }) => {
            allocations += 1;
            return { jobKey: `gem-${orderNo}-${attemptNo}`, cardId: 102, last4: '2222', fundingMode: 'diff', fundingKey: null,
                fundingAmount: '0.00', funded: false,
                cardPayload: { number: '4222222222222222', exp: '07/29', cvv: '123', holder: 'TEST USER', country: 'JP' } };
        }
    };
    const svc = createGeminiRedeemService({ store, upstream, cardBridge });
    return { svc, orders, counts: () => ({ allocations, created }) };
}

test('Gemini order lookup by order number alone returns a redacted view without the retry session token', async () => {
    const { svc } = harness();
    const res = await svc.lookupOrder('GM20261208ABCDEF');
    assert.equal(res.ok, true);
    assert.equal(res.order.redacted, true);
    assert.equal(res.order.retrySlot, null);
    assert.deepEqual(res.order.logs, []);
    assert.notEqual(res.order.email, 'buyer@gmail.com');
    assert.notEqual(res.order.cdkCode, CDK);
    const serialized = JSON.stringify(res.order);
    assert.ok(!serialized.includes('tok_secret'));
    assert.ok(!serialized.includes('buyer@gmail.com'));
    assert.ok(!serialized.includes(CDK));

    const wrong = await svc.lookupOrder('GM20261208ABCDEF', { cdk: 'YZW-WRONG' });
    assert.equal(wrong.order.redacted, true);
});

test('Gemini order lookup with the CDK (directly or as proof) returns the full view', async () => {
    const { svc } = harness();
    const byCdk = await svc.lookupOrder(CDK);
    assert.equal(byCdk.order.redacted, undefined);
    assert.equal(byCdk.order.retrySlot.sessionToken, 'tok_secret');

    const withProof = await svc.lookupOrder('GM20261208ABCDEF', { cdk: CDK.toLowerCase() });
    assert.equal(withProof.order.email, 'buyer@gmail.com');
    assert.equal(withProof.order.retrySlot.sessionToken, 'tok_secret');
    // Public views never leak internal execution logs, card last4, or region details
    assert.deepEqual(withProof.order.logs, []);
    assert.deepEqual(withProof.order.events, []);
    assert.equal(withProof.order.cardLast4, '');
    assert.equal(withProof.order.countryCode, '');

    // Admin view explicitly opting in retains full diagnostic details
    const adminView = svc.publicOrderView(retryWaitingOrder(), { includeInternal: true });
    assert.equal(adminView.cardLast4, '1111');
    assert.equal(adminView.countryCode, 'JP');
    assert.equal(adminView.logs.length, 1);
    assert.equal(adminView.events.length, 1);
});

test('Gemini retry-card requires the CDK and never runs twice concurrently for one order', async () => {
    const { svc, counts } = harness({ sessionDelayMs: 30 });
    const denied = await svc.continueCardRetry('GM20261208ABCDEF');
    assert.equal(denied.ok, false);
    assert.equal(denied.error, 'ORDER_NOT_FOUND');
    assert.equal(counts().allocations, 0);

    const [first, second] = await Promise.all([
        svc.continueCardRetry('GM20261208ABCDEF', { cdk: CDK }),
        svc.continueCardRetry('GM20261208ABCDEF', { cdk: CDK })
    ]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, false);
    assert.equal(second.error, 'RETRY_IN_PROGRESS');
    assert.deepEqual(counts(), { allocations: 1, created: 1 });

    // The retry is no longer waiting, so a later call is a harmless no-op.
    const again = await svc.continueCardRetry('GM20261208ABCDEF', { cdk: CDK });
    assert.equal(again.ok, true);
    assert.deepEqual(counts(), { allocations: 1, created: 1 });
});

test('Same-origin extension session relay validates tokens and updates local slot state', async () => {
    const slotId = '0123456789abcdef0123456789abcdef';
    const slotToken = 'A'.repeat(43);
    const pushedCalls = [];
    const store = {
        getGeminiConfig: async () => ({ enabled: true, auto_refund_cdk_on_fail: true, countries: [], default_proxy: '', site_settings: {} }),
        verifyCdkDetails: async () => ({ cdk_code: CDK, plan_type: 'gemini_pro', used: 0 }),
        getLatestGeminiOrderByCdk: async () => null,
        listActiveGeminiOrders: async () => []
    };
    const upstream = {
        createSessionSlot: async () => ({ ok: true, sessionId: slotId, sessionToken: slotToken, expiresAt: Date.now() + 60000 }),
        pushSessionCookies: async payload => {
            pushedCalls.push(payload);
            return { ok: true, session: { hasSession: true, email: payload.email } };
        },
        getSessionStatus: async () => ({ ok: true, session: { hasSession: pushedCalls.length > 0, email: pushedCalls[0]?.email || '' } })
    };
    const svc = createGeminiRedeemService({ store, upstream, cardBridge: {} });
    const created = await svc.createRedeemSlot({ cdkCode: CDK });
    assert.equal(created.ok, true);

    const badToken = await svc.pushExtensionSession({
        sessionId: slotId,
        sessionToken: 'B'.repeat(43),
        email: 'user@gmail.com',
        cookies: [{ name: 'SID', value: 'x', domain: '.google.com', path: '/' }]
    });
    assert.equal(badToken.ok, false);
    assert.equal(badToken.status, 403);
    assert.equal(badToken.error, 'SESSION_TOKEN_INVALID');

    const okPush = await svc.pushExtensionSession({
        sessionId: slotId,
        sessionToken: slotToken,
        email: 'user@gmail.com',
        cookies: [{ name: 'SID', value: 'x', domain: '.google.com', path: '/' }],
        userAgent: 'Mozilla/5.0',
        accountCount: 1,
        authuser: 0
    });
    assert.equal(okPush.ok, true);
    assert.equal(okPush.session.hasSession, true);
    assert.equal(okPush.session.email, 'user@gmail.com');
    assert.equal(pushedCalls.length, 1);

    const probe = await svc.probeExtensionSession({ sessionId: slotId, sessionToken: slotToken });
    assert.equal(probe.ok, true);
    assert.equal(probe.session.hasSession, true);
    assert.equal(probe.session.email, 'user@gmail.com');
});
