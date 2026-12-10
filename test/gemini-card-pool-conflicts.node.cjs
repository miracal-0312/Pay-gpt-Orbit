'use strict';

// Gemini shares the Orbitcard card pool with ChatGPT. These tests cover the
// cases where an unknown Gemini result used to release a card or refund a CDK
// that the upstream or Orbitcard might still be using.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./helpers/card-db.cjs');
const { createGeminiFundingService, rechargeDefinitelyRejected } = require('../src/gemini/gemini-funding-service');
const { createGeminiCardBridge } = require('../src/gemini/gemini-card-bridge');
const { createGeminiRedeemService } = require('../src/gemini/gemini-redeem-service');
const { cardScope } = require('../src/orbitcard/orbitcard-card-policy');

const CDK = 'YZW-GEMPOOL0001-GEMINI_PRO';
const SCOPE = cardScope('https://orbitcard.cc');
const OLD = '2026-01-01T00:00:00.000Z';

function geminiCfg(overrides = {}) {
    return {
        enabled: true, funding_mode: 'diff', funding_buffer_usd: '0.00',
        plan_prices: { gemini_pro: '20.00' }, auto_retry_on_card_fail: true, auto_refund_cdk_on_fail: true,
        default_proxy: '', site_settings: { maintenanceMode: false },
        countries: [{ code: 'JP', name: '日本', flag: 'JP', enabled: true, proxy: '' }], ...overrides
    };
}

function preparedCard(orderNo, attemptNo = 1, cardId = 101) {
    return {
        scope: SCOPE, jobKey: `gem-${orderNo}-${attemptNo}`, cardId, last4: String(cardId).padStart(4, '0'),
        fundingMode: 'diff', fundingKey: null, fundingAmount: '0.00', funded: false,
        cardPayload: { number: '4111111111111111', exp: '07/29', cvv: '123', holder: 'T', country: 'JP', address1: 'a', city: 'b', region: 'c', postal: 'd' }
    };
}

// In-memory Gemini store that records what would happen to the card and the CDK.
function harness({ createOrder, allocate, cfg = geminiCfg(), orders: seed = [], fundings = [], extra = {} } = {}) {
    const orders = new Map(seed.map(o => [o.orderNo, { logs: [], triedCardIds: [], ...o }]));
    const cdk = { cdk_code: CDK, plan_type: 'gemini_pro', type: '自助', is_active: 1, used_at: null, manual_redeemed_at: null };
    const events = { released: [], settledFailures: [], upstreamCancels: [], reconciled: [] };
    const store = {
        getGeminiConfig: async () => cfg,
        getGptApiConfig: async () => ({ base_url: 'https://orbitcard.cc', api_key: 'k' }),
        verifyCdkDetails: async code => code === CDK ? cdk : null,
        getLatestGeminiOrderByCdk: async () => null,
        getGeminiOrderByNo: async no => orders.get(no) || null,
        claimCdkForGeminiOrder: async draft => {
            const order = { ...draft, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
            orders.set(draft.orderNo, order);
            return { ok: true, order, cdk };
        },
        updateGeminiOrder: async (no, patch) => { const next = { ...orders.get(no), ...patch }; orders.set(no, next); return next; },
        updateActiveGeminiOrder: async (no, patch) => {
            if (!['PENDING', 'RUNNING'].includes(orders.get(no)?.status)) return null;
            const next = { ...orders.get(no), ...patch }; orders.set(no, next); return next;
        },
        appendGeminiOrderLog: async (no, message) => { orders.get(no)?.logs.push({ message }); },
        settleExternalCardUse: async jobKey => { events.released.push(jobKey); return { settled: true }; },
        settleGeminiOrderFailure: async input => {
            events.settledFailures.push(input);
            const next = { ...orders.get(input.orderNo), status: input.status || 'FAILED', stage: input.stage, errorCode: input.errorCode };
            orders.set(input.orderNo, next);
            return next;
        },
        releaseGeminiOrderCdk: async no => orders.get(no),
        listActiveGeminiOrders: async () => [...orders.values()].filter(o => ['PENDING', 'RUNNING'].includes(o.status)),
        listUnresolvedGeminiFundings: async no => fundings.filter(f => f.order_no === no && ['prepared', 'pending', 'unknown'].includes(f.state)),
        ...extra
    };
    const upstream = {
        createSessionSlot: async () => ({ ok: true, sessionId: 's1', sessionToken: 't1', pushUrl: 'https://u.example/push' }),
        pushSessionCookies: async ({ email }) => ({ ok: true, session: { email, hasSession: true } }),
        getSessionStatus: async () => ({ ok: true, session: { hasSession: true, email: 'buyer@gmail.com' } }),
        createOrder: createOrder || (async () => ({ ok: true, orderId: 'UP_1', order: { id: 'UP_1', status: 'QUEUED' } })),
        getOrderStatus: async id => ({ ok: true, order: { id, status: 'QUEUED' } }),
        cancelOrder: async id => { events.upstreamCancels.push(id); return { ok: true }; }
    };
    const cardBridge = { allocateAndPrepareCard: allocate || (async ({ orderNo, attemptNo }) => preparedCard(orderNo, attemptNo)) };
    const fundingService = {
        reconcileFunding: async (_cfg, funding) => {
            events.reconciled.push(funding.funding_key);
            if (funding.order_no_provider) funding.state = funding.flowResult || 'unknown';
            return { state: funding.state };
        }
    };
    const svc = createGeminiRedeemService({ store, upstream, cardBridge, fundingService, getOrbitConfig: store.getGptApiConfig });
    return { svc, orders, events, cdk, upstream };
}

async function submit(h) {
    const slot = await h.svc.createRedeemSlot({ cdkCode: CDK, countryCode: 'JP' });
    await h.svc.uploadManualCookies({ slotId: slot.slot.id, email: 'buyer@gmail.com', cookiesInput: 'SID=abc; HSID=def' });
    return h.svc.submitRedemption({ cdkCode: CDK, slotId: slot.slot.id, countryCode: 'JP' });
}

test('a createOrder timeout keeps the card and CDK for review instead of failing the order', async () => {
    for (const answer of [
        { ok: false, status: 0, error: 'UPSTREAM_UNREACHABLE', detail: 'The operation was aborted due to timeout' },
        { ok: false, status: 502, error: 'HTTP_502', detail: 'bad gateway' },
        { ok: true, orderId: undefined, order: null }
    ]) {
        const h = harness({ createOrder: async () => answer });
        const res = await submit(h);
        assert.equal(res.ok, false);
        assert.equal(res.error, 'UPSTREAM_SUBMIT_UNKNOWN');
        const order = [...h.orders.values()][0];
        assert.equal(order.status, 'PENDING');
        assert.equal(order.stage, 'SUBMIT_UNKNOWN');
        assert.equal(order.cardJobKey, `gem-${order.orderNo}-1`);
        assert.equal(h.events.settledFailures.length, 0, 'no failure settlement, so no CDK refund');
        assert.deepEqual(h.events.released, [], 'card stays reserved');
    }
});

test('a definite 4xx createOrder rejection still fails the order and releases the card', async () => {
    const h = harness({ createOrder: async () => ({ ok: false, status: 400, error: 'INVALID_SESSION', detail: 'session invalid' }) });
    const res = await submit(h);
    assert.equal(res.error, 'INVALID_SESSION');
    assert.equal(h.events.settledFailures.length, 1);
    assert.equal(h.events.settledFailures[0].stage, 'SUBMIT_FAILED');
});

test('an unresolved top-up keeps the card reserved and the order in funding review', async () => {
    const h = harness({
        allocate: async ({ orderNo }) => {
            throw Object.assign(new Error('补款请求结果未知'), {
                code: 'GEMINI_FUNDING_UNKNOWN', unresolved: true, cardJobKey: `gem-${orderNo}-1`, cardId: 101, cardLast4: '0101', scope: SCOPE
            });
        }
    });
    const res = await submit(h);
    assert.equal(res.error, 'GEMINI_FUNDING_UNKNOWN');
    const order = [...h.orders.values()][0];
    assert.equal(order.stage, 'FUNDING_UNKNOWN');
    assert.equal(order.orbitcardCardId, 101);
    assert.equal(h.events.settledFailures.length, 0);
});

test('cancel and release-CDK are refused while the order is preparing or submitting', async () => {
    let finish;
    const h = harness({ createOrder: () => new Promise(resolve => { finish = resolve; }) });
    const pending = submit(h);
    while (!finish) await new Promise(resolve => setImmediate(resolve));
    const orderNo = [...h.orders.keys()][0];
    const cancelled = await h.svc.cancelOrder(orderNo);
    assert.equal(cancelled.error, 'ORDER_BUSY');
    await assert.rejects(h.svc.releaseCdk(orderNo), /正在分配支付卡或提交上游/);
    finish({ ok: true, orderId: 'UP_9', order: { id: 'UP_9', status: 'QUEUED' } });
    const res = await pending;
    assert.equal(res.ok, true);
    assert.equal(h.orders.get(orderNo).upstreamOrderId, 'UP_9');
});

test('an upstream order that arrives after the order was closed is cancelled, not revived', async () => {
    let h;
    h = harness({
        createOrder: async () => {
            const [orderNo, order] = [...h.orders.entries()][0];
            h.orders.set(orderNo, { ...order, status: 'CANCELLED' });
            return { ok: true, orderId: 'UP_LATE', order: { id: 'UP_LATE', status: 'QUEUED' } };
        }
    });
    const res = await submit(h);
    assert.equal(res.error, 'ORDER_ALREADY_CLOSED');
    assert.equal([...h.orders.values()][0].status, 'CANCELLED');
    assert.deepEqual(h.events.upstreamCancels, ['UP_LATE']);
});

test('cancel keeps the card when the upstream does not confirm cancellation', async () => {
    const h = harness({ orders: [{ orderNo: 'GM1', cdkCode: CDK, status: 'RUNNING', upstreamOrderId: 'UP_1', cardJobKey: 'gem-GM1-1', updatedAt: OLD }] });
    h.upstream.cancelOrder = async () => ({ ok: false, status: 0 });
    const res = await h.svc.cancelOrder('GM1');
    assert.equal(res.error, 'UPSTREAM_CANCEL_UNCONFIRMED');
    assert.equal(h.events.settledFailures.length, 0);
    await assert.rejects(h.svc.releaseCdk('GM1'), /先取消订单/);
});

test('recovery settles interrupted orders without an upstream id by what may have happened', async () => {
    const fundings = [
        { funding_key: 'gfund-gem-GM3-1', order_no: 'GM3', state: 'pending', order_no_provider: 'RC-3', flowResult: 'ready' },
        { funding_key: 'gfund-gem-GM4-1', order_no: 'GM4', state: 'unknown', order_no_provider: null }
    ];
    const h = harness({
        fundings,
        orders: [
            { orderNo: 'GM1', cdkCode: CDK, status: 'PENDING', stage: 'ALLOCATING_CARD', updatedAt: OLD },
            { orderNo: 'GM2', cdkCode: CDK, status: 'PENDING', stage: 'SUBMITTING', cardJobKey: 'gem-GM2-1', updatedAt: OLD },
            { orderNo: 'GM3', cdkCode: CDK, status: 'PENDING', stage: 'FUNDING_UNKNOWN', cardJobKey: 'gem-GM3-1', updatedAt: OLD },
            { orderNo: 'GM4', cdkCode: CDK, status: 'PENDING', stage: 'FUNDING_UNKNOWN', cardJobKey: 'gem-GM4-1', updatedAt: OLD },
            { orderNo: 'GM5', cdkCode: CDK, status: 'PENDING', stage: 'ALLOCATING_CARD', updatedAt: new Date().toISOString() }
        ]
    });
    await h.svc.recoverActiveOrders();
    // Never submitted: fail and release.
    assert.equal(h.orders.get('GM1').status, 'FAILED');
    assert.equal(h.orders.get('GM1').errorCode, 'PREPARATION_INTERRUPTED');
    // May have been submitted: keep for review.
    assert.equal(h.orders.get('GM2').status, 'PENDING');
    assert.equal(h.orders.get('GM2').stage, 'SUBMIT_UNKNOWN');
    // Funding reconciled from the provider flow: now safe to release.
    assert.equal(h.orders.get('GM3').status, 'FAILED');
    assert.equal(h.orders.get('GM3').errorCode, 'GEMINI_FUNDING_RECONCILED');
    // Funding without a provider order number stays reserved until an admin resolves it.
    assert.equal(h.orders.get('GM4').status, 'PENDING');
    assert.equal(h.orders.get('GM4').stage, 'FUNDING_UNKNOWN');
    // Fresh orders are left alone.
    assert.equal(h.orders.get('GM5').status, 'PENDING');
    assert.deepEqual(h.events.settledFailures.map(s => s.orderNo).sort(), ['GM1', 'GM3']);
});

test('Gemini funding: only a 4xx answer proves the recharge was refused', () => {
    assert.equal(rechargeDefinitelyRejected({ status: 400 }), true);
    assert.equal(rechargeDefinitelyRejected({ status: 422 }), true);
    assert.equal(rechargeDefinitelyRejected({ status: 408 }), false);
    assert.equal(rechargeDefinitelyRejected({ status: 502 }), false);
    assert.equal(rechargeDefinitelyRejected({ success: false, requestError: { submission_outcome: 'unknown' } }), false);
});

test('Gemini funding uses a fixed key per attempt and marks a transport failure unknown, not failed', async () => {
    const fundings = new Map();
    const keys = [];
    const service = createGeminiFundingService({
        api: { request: async (_cfg, op, _body, key) => {
            if (op === 'getAccountBalance') return { success: true, status: 200, data: { available_balance: '500.00' } };
            keys.push(key);
            return { success: false, requestError: { submission_outcome: 'unknown' }, error: 'network' };
        } },
        cardsApi: {},
        store: {
            createGeminiFunding: async rec => { fundings.set(rec.funding_key, { ...rec, state: 'prepared' }); },
            updateGeminiFunding: async (key, patch) => Object.assign(fundings.get(key), patch)
        },
        sleep: async () => {}
    });
    await assert.rejects(service.ensureCardFunded({
        orbitCfg: { base_url: 'https://orbitcard.cc' }, geminiCfg: geminiCfg(), orderNo: 'GM7', jobKey: 'gem-GM7-1', planType: 'gemini_pro',
        card: { card_id: 101, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '5.00' }
    }), error => error.unresolved === true && error.code === 'GEMINI_FUNDING_UNKNOWN');
    assert.deepEqual(keys, ['gfund-gem-GM7-1']);
    assert.equal(fundings.get('gfund-gem-GM7-1').state, 'unknown');
});

test('the card bridge keeps the reservation on an unresolved top-up and waits on a busy allocation lock', async () => {
    const released = [];
    let lockCalls = 0;
    const card = { card_id: 101, provider_status: 'ACTIVE', currency: 'USD', balance_amount: '5.00', last4: '0101' };
    const store = {
        getGptApiConfig: async () => ({ base_url: 'https://orbitcard.cc', api_key: 'k' }),
        withCardAllocationLock: async (_base, fn) => {
            lockCalls += 1;
            if (lockCalls === 1) throw Object.assign(new Error('支付卡正在分配'), { code: 'CARD_ALLOCATION_BUSY' });
            return fn({
                syncCards: async () => {}, disableExhaustedCards: async () => {},
                listCards: async () => [{ ...card, scope: SCOPE, successful_order_count: 0, active_job: null, balance: 5 }],
                reserveCardForExternal: async () => card
            });
        },
        settleExternalCardUse: async jobKey => { released.push(jobKey); }
    };
    const bridge = createGeminiCardBridge({
        store,
        cardsApi: {
            listCards: async () => [card],
            cardDetailsInBatches: async () => [card],
            cardDetailSensitive: async () => ({
                ...card,
                sensitive: { number: '4111111111110101', exp: '08/29', cvv: '123', holder: 'TEST', billing: null }
            })
        },
        fundingService: { ensureCardFunded: async () => { throw Object.assign(new Error('unknown'), { code: 'GEMINI_FUNDING_UNKNOWN', unresolved: true }); } },
        sleep: async () => {}
    });
    await assert.rejects(bridge.allocateAndPrepareCard({ orderNo: 'GM8', planType: 'gemini_pro', countryCode: 'JP', geminiCfg: geminiCfg() }),
        error => error.unresolved && error.cardJobKey === 'gem-GM8-1' && error.cardId === 101);
    assert.equal(lockCalls, 2);
    assert.deepEqual(released, []);
});

test('neither ChatGPT nor Gemini can reserve a card while a Gemini top-up on it is unresolved', async () => {
    const f = fixture();
    await f.addCard(42);
    const methods = f.store.cardMethods(f.base);
    f.db.geminiFundings.push({ funding_key: 'gfund-gem-GM9-1', scope: f.scope, card_id: 42, state: 'unknown' });
    const task = await f.claim();
    assert.equal(await methods.reserveCard(42, task.jobKey, 'plus'), null);
    assert.equal(await methods.reserveCardForExternal(42, 'gem-GM10-1', 'gemini_pro'), null);
    f.db.geminiFundings[0].state = 'ready';
    assert.ok(await methods.reserveCard(42, task.jobKey, 'plus'));
});
