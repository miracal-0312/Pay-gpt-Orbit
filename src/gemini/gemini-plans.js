'use strict';

// Built-in Gemini subscription plans integrated with Pay-gpt-Orbit CDK & card pool.
// Display metadata intentionally matches gemini.yzwai.cc public presentation.
const GEMINI_PLANS = Object.freeze([
    Object.freeze({
        type: 'gemini_pro',
        id: 'plan_gemini_pro',
        upstreamPlanId: 'GEMINI_PRO',
        name: 'Google AI Pro',
        label: 'Google AI Pro (Gemini)',
        shortLabel: 'Gemini Pro',
        category: 'gemini',
        badge: '热门',
        storage: '5 TB 云存储',
        displayPrice: '月付订阅',
        description: 'Gemini 2.5 Pro 满血模型 + Deep Research + Veo 视频生成 + 5 TB Google One 空间',
        defaultCountry: 'JP',
        allowUserCountry: true,
        defaultUsdPrice: '20.00'
    }),
    Object.freeze({
        type: 'gemini_ultra_5x',
        id: 'plan_gemini_ultra_5x',
        upstreamPlanId: 'GEMINI_ULTRA_5X',
        name: 'Google AI Ultra 5X',
        label: 'Google AI Ultra 5X (Gemini)',
        shortLabel: 'Gemini Ultra 5X',
        category: 'gemini',
        badge: '旗舰',
        storage: '20 TB 云存储',
        displayPrice: '月付订阅',
        description: '更高额度 Gemini Ultra 旗舰权益 + 20 TB 超大云端空间 + 优先算力通道',
        defaultCountry: 'JP',
        allowUserCountry: true,
        defaultUsdPrice: '125.00'
    }),
    Object.freeze({
        type: 'gemini_ultra_20x',
        id: 'plan_gemini_ultra_20x',
        upstreamPlanId: 'GEMINI_ULTRA_20X',
        name: 'Google AI Ultra 20X',
        label: 'Google AI Ultra 20X (Gemini)',
        shortLabel: 'Gemini Ultra 20X',
        category: 'gemini',
        badge: '尊享',
        storage: '30 TB 云存储',
        displayPrice: '月付订阅',
        description: '顶配 20X 算力配额 + 30 TB 空间 + 全系 Google AI 实验室前沿功能',
        defaultCountry: 'US',
        allowUserCountry: true,
        defaultUsdPrice: '250.00'
    })
]);

const GEMINI_PLAN_TYPES = Object.freeze(GEMINI_PLANS.map(plan => plan.type));
const GEMINI_PLAN_BY_TYPE = Object.freeze(Object.fromEntries(GEMINI_PLANS.map(plan => [plan.type, plan])));
const GEMINI_PLAN_BY_UPSTREAM = Object.freeze(Object.fromEntries(GEMINI_PLANS.map(plan => [plan.upstreamPlanId, plan])));
const GEMINI_PLAN_BY_ID = Object.freeze(Object.fromEntries(GEMINI_PLANS.map(plan => [plan.id, plan])));

function isGeminiPlanType(value) {
    const type = String(value || '').trim().toLowerCase();
    return Object.hasOwn(GEMINI_PLAN_BY_TYPE, type);
}

function geminiPlanByType(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();
    if (Object.hasOwn(GEMINI_PLAN_BY_TYPE, lower)) return GEMINI_PLAN_BY_TYPE[lower];
    if (Object.hasOwn(GEMINI_PLAN_BY_ID, lower)) return GEMINI_PLAN_BY_ID[lower];
    const upper = raw.toUpperCase();
    if (Object.hasOwn(GEMINI_PLAN_BY_UPSTREAM, upper)) return GEMINI_PLAN_BY_UPSTREAM[upper];
    return null;
}

function defaultGeminiPlanPrices() {
    return Object.fromEntries(GEMINI_PLANS.map(plan => [plan.type, plan.defaultUsdPrice]));
}

module.exports = {
    GEMINI_PLANS,
    GEMINI_PLAN_TYPES,
    GEMINI_PLAN_BY_TYPE,
    GEMINI_PLAN_BY_UPSTREAM,
    isGeminiPlanType,
    geminiPlanByType,
    defaultGeminiPlanPrices
};
