'use strict';

// Limits that stop one CDK from being replayed or from holding shared resources.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const createGeminiStore = require('../src/db/gemini-store');
const { MAX_AUTO_CDK_REFUNDS } = require('../src/db/gemini-store');
const { createPaymentWaitingQueue, PaymentQueueCooldownError, PaymentQueueTimeoutError, queueFeedback } = require('../src/payments/payment-waiting-queue');
const { createGeminiRedeemService } = require('../src/gemini/gemini-redeem-service');

const CDK = 'YZW-ABUSE000001-GEMINI_PRO';

function geminiDb() {
    const db = { orders: [], cdks: [{ cdk_code: CDK, used_at: null, manual_redeemed_at: null, is_active: 1 }] };
    const clean = sql => sql.replace(/\s+/g, ' ').trim();
    async function runQuery(sql, p = []) {
        const q = clean(sql);
        if (q.startsWith('SELECT COUNT(*) AS total FROM gemini_orders')) {
            return [{ total: db.orders.filter(o => o.cdk_code === p[0] && o.cdk_refunded === 1 && o.order_no !== p[1]).length }];
        }
        if (q.includes('FROM gemini_orders WHERE order_no')) return db.orders.filter(o => o.order_no === p[0]).map(o => ({ ...o }));
        if (q.includes('FROM cdk_codes')) return db.cdks.filter(c => c.cdk_code === p[0]).map(c => ({ ...c }));
        if (q.includes('FROM orbitcard_card_uses')) return [];
        throw new Error(`Unexpected query: ${q}`);
    }
    async function runExecute(sql, p = []) {
        const q = clean(sql);
        if (q.startsWith('UPDATE gemini_orders SET status')) {
            const order = db.orders.find(o => o.order_no === p[p.length - 1]);
            Object.assign(order, { status: p[0], stage: p[1], error_code: p[5], error_message: p[6], cdk_refunded: p[8], logs: p[9] });
            return { affectedRows: 1 };
        }
        if (q.startsWith('UPDATE cdk_codes SET used_at')) {
            db.cdks.find(c => c.cdk_code === p[0]).used_at = 'now';
            return { affectedRows: 1 };
        }
        throw new Error(`Unexpected execute: ${q}`);
    }
    const store = createGeminiStore({ runQuery, runExecute, withTransaction: fn => fn({}), settleExternalCardUse: async () => ({}) });
    const addOrder = no => db.orders.push({ id: db.orders.length + 1, order_no: no, cdk_code: CDK, status: 'RUNNING', cdk_refunded: 0, logs: '[]' });
    return { db, store, addOrder };
}

test('Gemini auto-refunds a failing CDK at most twice, then locks it for support', async () => {
    const { db, store, addOrder } = geminiDb();
    assert.equal(MAX_AUTO_CDK_REFUNDS, 2);
    for (let i = 1; i <= MAX_AUTO_CDK_REFUNDS; i++) {
        addOrder(`GM20261208A${i}`);
        const order = await store.settleGeminiOrderFailure({ orderNo: `GM20261208A${i}`, errorMessage: '已有订阅', releaseCdk: true });
        assert.equal(order.cdkRefunded, true);
        assert.equal(db.cdks[0].used_at, null, `failure ${i} still refunds the CDK`);
    }
    addOrder("GM20261208A3");
    const locked = await store.settleGeminiOrderFailure({ orderNo: "GM20261208A3", errorMessage: '已有订阅', releaseCdk: true });
    assert.equal(locked.cdkRefunded, false);
    assert.equal(db.cdks[0].used_at, 'now');
    assert.match(locked.errorMessage, /暂停自动退回/);
});

test('an administrator cancel is not capped and does not use up the automatic refunds', async () => {
    const { db, store, addOrder } = geminiDb();
    for (let i = 1; i <= 3; i++) {
        addOrder(`GM20261208B${i}`);
        await store.settleGeminiOrderFailure({ orderNo: `GM20261208B${i}`, status: 'CANCELLED', releaseCdk: true, manual: true });
        assert.equal(db.cdks[0].used_at, null);
    }
    assert.ok(db.orders.every(o => o.cdk_refunded === 0));
});

function waitingQueue(clock) {
    const store = {
        acquirePaymentLock: async () => ({ release: async () => {}, assertOwned: async () => {} }),
        getMaxConcurrentActivations: async () => 1
    };
    return createPaymentWaitingQueue({ store, activeJobs: new Set(['busy']), now: () => clock.t, sleep: async () => { clock.t += 5000; } });
}

test('a CDK whose wait timed out cannot take the shared waiting slot again for 30 minutes', async () => {
    const clock = { t: 0 };
    const queue = waitingQueue(clock);
    const input = { session: { user: { email: 'a@example.test' }, account: {}, accessToken: 'x' }, cfg: {} };
    const ticket = await queue.acquire('accept-1', { owner: 'CODE-A' });
    clock.t += 31 * 60 * 1000;
    await assert.rejects(queue.waitForCapacity(ticket, input), PaymentQueueTimeoutError);
    await ticket.release();

    const blocked = await queue.acquire('accept-2', { owner: 'code-a' }).catch(error => error);
    assert.ok(blocked instanceof PaymentQueueCooldownError);
    assert.equal(queueFeedback(blocked).error_code, 'PAYMENT_QUEUE_COOLDOWN');
    assert.equal(queue.isFull(), false, 'the slot stays free for other customers');

    const other = await queue.acquire('accept-3', { owner: 'CODE-B' });
    await other.release();
    clock.t += 30 * 60 * 1000;
    const again = await queue.acquire('accept-4', { owner: 'CODE-A' });
    await again.release();
});

test('administrator waits without an owner are never put on cooldown', async () => {
    const clock = { t: 0 };
    const queue = waitingQueue(clock);
    const input = { session: { user: { email: 'a@example.test' }, account: {}, accessToken: 'x' }, cfg: {} };
    const ticket = await queue.acquire('manual-1');
    clock.t += 31 * 60 * 1000;
    await assert.rejects(queue.waitForCapacity(ticket, input), PaymentQueueTimeoutError);
    await ticket.release();
    const next = await queue.acquire('manual-1');
    await next.release();
});

test('one CDK can open at most three Gemini authorization slots per 15 minutes, keeping only the newest', async () => {
    let created = 0;
    const cdkRow = { cdk_code: CDK, plan_type: 'gemini_pro', type: '自助', is_active: 1, used_at: null, manual_redeemed_at: null };
    const store = {
        getGeminiConfig: async () => ({ enabled: true, site_settings: { maintenanceMode: false }, countries: [{ code: 'JP', enabled: true }] }),
        verifyCdkDetails: async code => code === CDK ? cdkRow : null,
        getLatestGeminiOrderByCdk: async () => null
    };
    const upstream = {
        createSessionSlot: async () => { created += 1; return { ok: true, sessionId: `s_${created}`, sessionToken: `t_${created}` }; },
        pushSessionCookies: async ({ email }) => ({ ok: true, session: { email, hasSession: true } })
    };
    const svc = createGeminiRedeemService({ store, upstream, cardBridge: {} });
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await svc.createRedeemSlot({ cdkCode: CDK, countryCode: 'JP' }));
    assert.deepEqual(results.map(r => r.ok), [true, true, true, false]);
    assert.equal(results[3].error, 'SLOT_RATE_LIMITED');
    assert.equal(created, 3);
    const old = await svc.uploadManualCookies({ slotId: results[0].slot.id, email: 'a@gmail.com', cookiesInput: 'SID=a; HSID=b' });
    assert.equal(old.error, 'SLOT_NOT_FOUND');
    const newest = await svc.uploadManualCookies({ slotId: results[2].slot.id, email: 'a@gmail.com', cookiesInput: 'SID=a; HSID=b' });
    assert.equal(newest.ok, true);
});
