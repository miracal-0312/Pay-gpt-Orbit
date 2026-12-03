'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const registry = require('../src/config/plan-registry');
test('built-in GPT plans remain distinct, old plan names are read-only aliases, and dynamic standard GPT plans are supported', () => {
    assert.deepEqual(registry.PLAN_TYPES, [
        'go', 'plus', 'plus_50off', 'pro100', 'pro200', 'pro500',
        'credits250', 'credits500', 'credits1000', 'credits2500'
    ]);
    assert.equal(registry.normalizePlanType('pro_5x'), 'pro100');
    assert.equal(registry.normalizePlanType('pro_20x'), 'pro200');
    assert.equal(registry.paymentPlan('gpt-go'), 'go');
    assert.equal(registry.paymentPlan('chatgptplusplan-50pct-off'), 'plus_50off');
    assert.equal(registry.paymentPlan('gpt-credits-250'), 'credits250');
    assert.equal(registry.providerPlanType('go'), 'gpt-go');
    assert.equal(registry.providerPlanType('plus_50off'), 'chatgptplusplan-50pct-off');
    assert.equal(registry.providerPlanType('credits2500'), 'gpt-credits-2500');
    assert.equal(registry.normalizePlanType('gpt-credits-5000', { allowLegacy: false }), 'gpt-credits-5000');
    assert.equal(registry.providerPlanType('gpt-credits-5000'), 'gpt-credits-5000');
    assert.equal(registry.isSupportedCatalogPlan({ type: 'chatgptteamplan-month', name: 'Team 月付', requires_seat_quantity: true }), false);
    assert.equal(registry.isSupportedCatalogPlan({ type: 'grok-super-monthly', service_code: 'grok', name: 'Grok' }), false);
    assert.equal(registry.isSupportedCatalogPlan({ type: 'gpt-credits-5000', category: 'credits', name: '点数 5000' }), true);
    assert.throws(() => registry.normalizePlanType('pro_5x', { allowLegacy: false }));
    assert.throws(() => registry.normalizePlanType('pro'));
    assert.throws(() => registry.normalizePlanType('chatgptteamplan-month'));
    assert.throws(() => registry.normalizePlanType('grok-super-monthly'));
    assert.equal(registry.PLAN_NAME_MAP, undefined);
});
test('listSupportedCatalogPlans orders built-in GPT plans, keeps new dynamic GPT plans, and filters seat-quantity/non-GPT plans', () => {
    const listed = registry.listSupportedCatalogPlans([
        { type: 'gpt-credits-5000', name: '点数 5000', category: 'credits' },
        { type: 'chatgptteamplan-month', name: 'Team 月付', requires_seat_quantity: true },
        { type: 'grok-super-monthly', name: 'Grok', service_code: 'grok' },
        { type: 'gpt-plus', name: 'Plus' },
        { type: 'gpt-go', name: 'GO' },
        { type: 'chatgptplusplan-50pct-off', name: 'Plus 半价' },
        { type: 'gpt-credits-250', name: '点数 250', category: 'credits' },
        { type: 'gpt-credits-unpriced', name: '未定价', fee_configured: false }
    ]);
    assert.deepEqual(listed.map(item => item.type), ['go', 'plus', 'plus_50off', 'credits250', 'gpt-credits-5000']);
    assert.equal(listed.at(-1).label, 'ChatGPT 点数 5000');
    assert.equal(listed.at(-1).category, 'credits');
});

test('public/admin pages offer all built-in GPT plans and their JavaScript compiles', () => {
    for (const page of ['index', 'admin']) {
        const html = fs.readFileSync(require.resolve(`../public/${page}.html`), 'utf8');
        for (const plan of registry.PLAN_TYPES) assert.ok(html.includes(plan));
    }
    for (const file of ['app.js', 'admin.js', 'admin-login.js']) new vm.Script(fs.readFileSync(require.resolve(`../public/${file}`), 'utf8'));
    const login = fs.readFileSync(require.resolve('../public/admin-login.html'), 'utf8');
    assert.ok(login.includes('/admin-login.js'));
    for (const match of login.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) if (!/\bsrc=/.test(match[1])) new vm.Script(match[2]);
});
