'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPriceSyncService, applyMarkupUp, parseReferencePrice, mapOrbitcardGptPlanId } = require('../src/payments/price-sync-service');

function makeStore(seed = {}) {
    const kv = { ...seed };
    const geminiSaves = [];
    return {
        kv, geminiSaves,
        async getConfigValues(keys) { return Object.fromEntries(keys.filter(k => k in kv).map(k => [k, kv[k]])); },
        async saveConfigValues(values) { Object.assign(kv, values); },
        async getGptApiConfig() {
            return { api_key: 'k', orbitcard_plan_prices: JSON.parse(kv.orbitcard_plan_prices || '{}'), orbitcard_product_codes: ['X4466BD'], orbitcard_bins: [] };
        },
        async getGeminiConfig() { return { upstream_api_key: 'k', plan_prices: { gemini_pro: '20.00' } }; },
        async saveGeminiConfig(input) { geminiSaves.push(input); }
    };
}

test('markup rounds up by 5% to the next cent and rejects out-of-range prices', () => {
    assert.equal(applyMarkupUp('15.34', 5), '16.11');
    assert.equal(applyMarkupUp('84.48', 5), '88.71');
    assert.equal(applyMarkupUp('20.00', 5), '21.00');
    assert.equal(applyMarkupUp('0.01', 5), null);
    assert.equal(applyMarkupUp('999999', 5), null);
    assert.throws(() => applyMarkupUp('10', 99), /0 至 50/);
});

test('reference price parsing handles HK$, JP¥, full-width ￥ and text without numbers', () => {
    assert.deepEqual(parseReferencePrice('HK$38.00/月', 'HK'), { amount: 38, currency: 'HKD' });
    assert.deepEqual(parseReferencePrice('JP¥2,900/月', 'JP'), { amount: 2900, currency: 'JPY' });
    assert.deepEqual(parseReferencePrice('￥32,000/月', 'JP'), { amount: 32000, currency: 'JPY' });
    assert.equal(parseReferencePrice('年付套餐', 'JP'), null);
    assert.equal(mapOrbitcardGptPlanId('pro_20x'), 'pro200');
    assert.equal(mapOrbitcardGptPlanId('pro'), 'pro100');
});

test('manual sync writes GPT and Gemini prices with +5% and keeps plans without numeric price', async () => {
    const store = makeStore({ orbitcard_plan_prices: JSON.stringify({ plus: '16.00' }) });
    const savedGpt = [];
    const origSave = store.saveConfigValues;
    store.saveConfigValues = async v => { if (v.orbitcard_plan_prices) savedGpt.push(JSON.parse(v.orbitcard_plan_prices)); return origSave.call(store, v); };
    const svc = createPriceSyncService({
        store,
        gptApi: { async request() { return { success: true, status: 200, data: { list: [{ product_code: 'X4466BD', bin: '446619', gpt_plan_prices: [
            { id: 'plus', price: '15.34', currency: 'USD', source: 'transaction' },
            { id: 'pro', price: '84.48', currency: 'USD', source: 'transaction' }
        ] }] } }; } },
        geminiUpstream: { async testConnection() { return { ok: true, plans: [
            { id: 'GEMINI_PRO', label: 'Google AI Pro', referencePrice: 'JP¥2,900/月', referenceMarket: 'JP' },
            { id: 'GEMINI_PLUS_ANNUAL', label: 'Plus 年付', referencePrice: '年付套餐', referenceMarket: 'JP' }
        ] }; } },
        fetchFxRates: async () => ({ rates: { JPY: 145 }, source: 'live_fx_api' })
    });
    process.env.ORBITCARD_API_SECRET = process.env.ORBITCARD_API_SECRET || 'test-secret';
    const res = await svc.syncNow({ target: 'all', trigger: 'manual' });
    assert.equal(res.ok, true);
    assert.equal(res.gpt.updatedCount, 2);
    assert.equal(savedGpt[0].plus, '16.11000000');
    assert.equal(savedGpt[0].pro100, '88.71000000');
    // 2900 / 145 = 20.00 -> +5% = 21.00
    assert.equal(store.geminiSaves[0].plan_prices.gemini_pro, '21.00');
    assert.equal(res.gemini.updatedCount, 1);
    assert.equal(res.gemini.items.find(i => i.planType === 'gemini_plus_annual').updated, false);
    assert.ok(JSON.parse(store.kv.auto_price_sync_snapshot).lastSyncedAt);
});

test('scheduled tick respects disabled flag and interval', async () => {
    const store = makeStore({ auto_price_sync_enabled: '0' });
    const svc = createPriceSyncService({ store, gptApi: {}, geminiUpstream: {} });
    assert.deepEqual(await svc.tickScheduled(), { ran: false, reason: 'disabled' });
    store.kv.auto_price_sync_enabled = '1';
    store.kv.auto_price_sync_snapshot = JSON.stringify({ lastSyncedAt: new Date().toISOString() });
    assert.deepEqual(await svc.tickScheduled(), { ran: false, reason: 'interval_not_elapsed' });
});
