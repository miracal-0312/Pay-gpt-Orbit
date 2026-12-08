'use strict';

const BUILTIN_PLANS = Object.freeze([
    Object.freeze({ type: 'go', providerType: 'gpt-go', label: 'ChatGPT GO', shortLabel: 'GO', category: 'subscription', badge: 'GO' }),
    Object.freeze({ type: 'plus', providerType: 'gpt-plus', label: 'ChatGPT Plus', shortLabel: 'Plus', category: 'subscription', badge: 'PLUS' }),
    Object.freeze({ type: 'plus_50off', providerType: 'chatgptplusplan-50pct-off', label: 'ChatGPT Plus 半价', shortLabel: 'Plus 半价', category: 'subscription', badge: 'PLUS 50%' }),
    Object.freeze({ type: 'pro100', providerType: 'gpt-pro-5x', label: 'ChatGPT Pro 100', shortLabel: 'Pro 100', category: 'subscription', badge: 'PRO' }),
    Object.freeze({ type: 'pro200', providerType: 'gpt-pro-20x', label: 'ChatGPT Pro 200', shortLabel: 'Pro 200', category: 'subscription', badge: 'PRO' }),
    Object.freeze({ type: 'pro500', providerType: 'gpt-pro-25x', label: 'ChatGPT Pro 500', shortLabel: 'Pro 500', category: 'subscription', badge: 'PRO' }),
    Object.freeze({ type: 'credits250', providerType: 'gpt-credits-250', label: 'ChatGPT 点数 250', shortLabel: '点数 250', category: 'credits', badge: 'CREDITS' }),
    Object.freeze({ type: 'credits500', providerType: 'gpt-credits-500', label: 'ChatGPT 点数 500', shortLabel: '点数 500', category: 'credits', badge: 'CREDITS' }),
    Object.freeze({ type: 'credits1000', providerType: 'gpt-credits-1000', label: 'ChatGPT 点数 1000', shortLabel: '点数 1000', category: 'credits', badge: 'CREDITS' }),
    Object.freeze({ type: 'credits2500', providerType: 'gpt-credits-2500', label: 'ChatGPT 点数 2500', shortLabel: '点数 2500', category: 'credits', badge: 'CREDITS' })
]);

const { GEMINI_PLANS, GEMINI_PLAN_TYPES, isGeminiPlanType, geminiPlanByType } = require('../gemini/gemini-plans');

const PLAN_TYPES = Object.freeze(BUILTIN_PLANS.map(plan => plan.type));
const PROVIDER_PLANS = Object.freeze(Object.fromEntries(BUILTIN_PLANS.map(plan => [plan.type, plan.providerType])));
const PROVIDER_TO_PLAN = Object.freeze(Object.fromEntries(BUILTIN_PLANS.map(plan => [plan.providerType, plan.type])));
const LEGACY_PLAN_ALIASES = Object.freeze({ pro_5x: 'pro100', pro_20x: 'pro200' });
const PLAN_LABELS = Object.freeze({
    ...Object.fromEntries(BUILTIN_PLANS.map(plan => [plan.type, plan.label])),
    pro_5x: 'ChatGPT Pro 5x（历史）',
    pro_20x: 'ChatGPT Pro 20x（历史）'
});
const PLAN_SHORT_LABELS = Object.freeze(Object.fromEntries(BUILTIN_PLANS.map(plan => [plan.type, plan.shortLabel])));
const PLAN_BY_TYPE = Object.freeze(Object.fromEntries(BUILTIN_PLANS.map(plan => [plan.type, plan])));

// Standard GPT plans newly added on Orbitcard use raw provider identifiers
// (`gpt-*` or `chatgpt*`). Seat-quantity plans (e.g. Team) are excluded until
// seat-quantity checkout is explicitly supported.
const DYNAMIC_GPT_PLAN_ID = /^(?:gpt-[a-z0-9][a-z0-9_-]{0,59}|chatgpt[a-z0-9][a-z0-9_-]{0,55})$/;
const EXCLUDED_PROVIDER_PLANS = new Set(['chatgptteamplan-month', 'chatgptteamplan-year']);

function isDynamicGptPlanType(value) {
    const type = String(value || '').trim().toLowerCase();
    return Boolean(type && DYNAMIC_GPT_PLAN_ID.test(type)
        && !EXCLUDED_PROVIDER_PLANS.has(type)
        && !Object.hasOwn(PROVIDER_TO_PLAN, type));
}

function isSupportedCatalogPlan(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.requires_seat_quantity === true) return false;
    if (item.fee_configured === false) return false;
    const service = String(item.service_code || 'chatgpt').trim().toLowerCase();
    if (service && service !== 'chatgpt') return false;
    const raw = String(item.type || '').trim().toLowerCase();
    if (!raw || EXCLUDED_PROVIDER_PLANS.has(raw)) return false;
    return Object.hasOwn(PROVIDER_TO_PLAN, raw) || isDynamicGptPlanType(raw);
}

function normalizePlanType(value, { allowLegacy = true, allowDynamic = true } = {}) {
    const type = String(value || '').trim().toLowerCase();
    if (PLAN_TYPES.includes(type)) return type;
    if (allowLegacy && Object.hasOwn(LEGACY_PLAN_ALIASES, type)) return LEGACY_PLAN_ALIASES[type];
    if (allowDynamic && isDynamicGptPlanType(type)) return type;
    throw new Error(`不支持的套餐: ${type || '空值'}`);
}

function isSupportedPlanType(value, options = {}) {
    try {
        normalizePlanType(value, options);
        return true;
    } catch (_) {
        return false;
    }
}

function paymentPlan(value) {
    const raw = String(value || '').trim().toLowerCase();
    return normalizePlanType(Object.hasOwn(PROVIDER_TO_PLAN, raw) ? PROVIDER_TO_PLAN[raw] : raw, {
        allowLegacy: true,
        allowDynamic: true
    });
}

function providerPlanType(value) {
    const plan = paymentPlan(value);
    return Object.hasOwn(PROVIDER_PLANS, plan) ? PROVIDER_PLANS[plan] : plan;
}

function isSupportedCdkPlanType(value, options = {}) {
    if (isGeminiPlanType(value)) return true;
    return isSupportedPlanType(value, options);
}

function normalizeCdkPlanType(value, options = {}) {
    const type = String(value || '').trim().toLowerCase();
    if (isGeminiPlanType(type)) return type;
    return normalizePlanType(type, options);
}

function planLabel(value, fallbackName = '') {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const lower = raw.toLowerCase();
    if (Object.hasOwn(PLAN_LABELS, lower)) return PLAN_LABELS[lower];
    if (Object.hasOwn(PROVIDER_TO_PLAN, lower)) return PLAN_LABELS[PROVIDER_TO_PLAN[lower]];
    const gemini = geminiPlanByType(raw);
    if (gemini) return gemini.label;
    const fallback = String(fallbackName || '').trim();
    return (fallback || raw).slice(0, 128);
}

function normalizeCatalogPlan(item) {
    if (!isSupportedCatalogPlan(item)) return null;
    const raw = String(item.type).trim().toLowerCase();
    const type = Object.hasOwn(PROVIDER_TO_PLAN, raw) ? PROVIDER_TO_PLAN[raw] : raw;
    const builtin = PLAN_BY_TYPE[type];
    const providerName = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 128) : '';
    const category = item.category === 'credits' ? 'credits' : builtin?.category || 'subscription';
    const label = builtin ? builtin.label
        : providerName ? (/chatgpt/i.test(providerName) ? providerName : `ChatGPT ${providerName}`).slice(0, 128) : raw;
    return {
        type,
        provider_type: Object.hasOwn(PROVIDER_PLANS, type) ? PROVIDER_PLANS[type] : raw,
        name: providerName || (builtin ? builtin.shortLabel : raw),
        label,
        category,
        badge: builtin ? builtin.badge : (category === 'credits' ? 'CREDITS' : 'GPT')
    };
}

function listSupportedCatalogPlans(plans = []) {
    const seen = new Map();
    for (const item of Array.isArray(plans) ? plans : []) {
        const normalized = normalizeCatalogPlan(item);
        if (normalized && !seen.has(normalized.type)) seen.set(normalized.type, normalized);
    }
    const ordered = [];
    for (const type of PLAN_TYPES) {
        if (seen.has(type)) {
            ordered.push(seen.get(type));
            seen.delete(type);
        }
    }
    for (const extra of seen.values()) ordered.push(extra);
    return ordered;
}

module.exports = {
    BUILTIN_PLANS,
    GEMINI_PLANS,
    GEMINI_PLAN_TYPES,
    PLAN_TYPES,
    PLAN_LABELS,
    PLAN_SHORT_LABELS,
    LEGACY_PLAN_ALIASES,
    PROVIDER_PLANS,
    PROVIDER_TO_PLAN,
    isGeminiPlanType,
    geminiPlanByType,
    isSupportedCdkPlanType,
    normalizeCdkPlanType,
    isDynamicGptPlanType,
    isSupportedCatalogPlan,
    isSupportedPlanType,
    normalizePlanType,
    paymentPlan,
    providerPlanType,
    planLabel,
    normalizeCatalogPlan,
    listSupportedCatalogPlans
};
