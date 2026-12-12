'use strict';

// Built-in Gemini subscription plans integrated with Pay-gpt-Orbit CDK & card pool.
// Aligned with /api/v1/plans (AI plans only; Ultra supports monthly only, not annual).
const GEMINI_PLANS = Object.freeze([
    Object.freeze({
        type: 'gemini_plus',
        id: 'plan_gemini_plus',
        upstreamPlanId: 'GEMINI_PLUS',
        tier: 'PLUS',
        billingPeriod: 'monthly',
        productId: 'g1.helium.3months_ip_75p.acq',
        supportedOrderModes: Object.freeze(['new']),
        name: 'Google AI Plus 月付',
        label: 'Google AI Plus 月付 (Gemini)',
        shortLabel: 'Gemini Plus 月付',
        category: 'gemini',
        badge: '入门',
        storage: '400 GB 云存储',
        displayPrice: '月付订阅',
        description: 'Google AI Plus 专属权益 + 高性价比入门 AI 体验 + 400 GB Google One 空间',
        defaultCountry: 'JP',
        allowUserCountry: true,
        defaultUsdPrice: '10.00'
    }),
    Object.freeze({
        type: 'gemini_plus_annual',
        id: 'plan_gemini_plus_annual',
        upstreamPlanId: 'GEMINI_PLUS_ANNUAL',
        tier: 'PLUS',
        billingPeriod: 'annual',
        productId: 'g1.helium.annual.12months_ip_25p.acq',
        supportedOrderModes: Object.freeze(['new', 'upgrade_annual']),
        name: 'Google AI Plus 年付',
        label: 'Google AI Plus 年付 (Gemini)',
        shortLabel: 'Gemini Plus 年付',
        category: 'gemini',
        badge: '年付特惠',
        storage: '400 GB 云存储',
        displayPrice: '年付订阅',
        description: 'Google AI Plus 全年权益 + 支持同套餐月付升级年付 + 400 GB Google One 空间',
        defaultCountry: 'JP',
        allowUserCountry: true,
        defaultUsdPrice: '100.00'
    }),
    Object.freeze({
        type: 'gemini_pro',
        id: 'plan_gemini_pro',
        upstreamPlanId: 'GEMINI_PRO',
        tier: 'PRO',
        billingPeriod: 'monthly',
        productId: 'g1.2tb.ai',
        supportedOrderModes: Object.freeze(['new']),
        name: 'Google AI Pro 月付',
        label: 'Google AI Pro 月付 (Gemini)',
        shortLabel: 'Gemini Pro 月付',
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
        type: 'gemini_pro_annual',
        id: 'plan_gemini_pro_annual',
        upstreamPlanId: 'GEMINI_PRO_ANNUAL',
        tier: 'PRO',
        billingPeriod: 'annual',
        productId: 'g1.2tb.ai.annual',
        supportedOrderModes: Object.freeze(['new', 'upgrade_annual']),
        name: 'Google AI Pro 年付',
        label: 'Google AI Pro 年付 (Gemini)',
        shortLabel: 'Gemini Pro 年付',
        category: 'gemini',
        badge: '年付推荐',
        storage: '5 TB 云存储',
        displayPrice: '年付订阅',
        description: 'Gemini 2.5 Pro 全年满血权益 + 支持同套餐月付升级年付 + 5 TB Google One 空间',
        defaultCountry: 'JP',
        allowUserCountry: true,
        defaultUsdPrice: '200.00'
    }),
    Object.freeze({
        type: 'gemini_ultra_5x',
        id: 'plan_gemini_ultra_5x',
        upstreamPlanId: 'GEMINI_ULTRA_5X',
        tier: 'ULTRA',
        billingPeriod: 'monthly',
        productId: 'g1.20tb.v2',
        supportedOrderModes: Object.freeze(['new', 'upgrade_ultra']),
        name: 'Google AI Ultra 5X',
        label: 'Google AI Ultra 5X (Gemini)',
        shortLabel: 'Gemini Ultra 5X',
        category: 'gemini',
        badge: '旗舰',
        storage: '20 TB 云存储',
        displayPrice: '月付订阅',
        description: '更高额度 Gemini Ultra 旗舰权益 + 支持已绑卡账号升级 Ultra + 20 TB 云端空间',
        defaultCountry: 'JP',
        allowUserCountry: true,
        defaultUsdPrice: '125.00'
    }),
    Object.freeze({
        type: 'gemini_ultra_20x',
        id: 'plan_gemini_ultra_20x',
        upstreamPlanId: 'GEMINI_ULTRA_20X',
        tier: 'ULTRA',
        billingPeriod: 'monthly',
        productId: 'g1.ai.pro',
        supportedOrderModes: Object.freeze(['new', 'upgrade_ultra']),
        name: 'Google AI Ultra 20X',
        label: 'Google AI Ultra 20X (Gemini)',
        shortLabel: 'Gemini Ultra 20X',
        category: 'gemini',
        badge: '尊享',
        storage: '30 TB 云存储',
        displayPrice: '月付订阅',
        description: '顶配 20X 算力配额 + 支持已绑卡账号升级 Ultra + 30 TB 空间与实验室前沿功能',
        defaultCountry: 'US',
        allowUserCountry: true,
        defaultUsdPrice: '250.00'
    })
]);

const GEMINI_ORDER_MODES = Object.freeze(['new', 'upgrade_annual', 'upgrade_ultra']);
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

function normalizeOrderMode(raw) {
    const mode = String(raw || 'new').trim().toLowerCase();
    return GEMINI_ORDER_MODES.includes(mode) ? mode : null;
}

function validatePlanOrderMode(planInput, rawMode = 'new') {
    const plan = typeof planInput === 'object' && planInput ? planInput : geminiPlanByType(planInput);
    if (!plan) return { ok: false, error: 'INVALID_ORDER_FIELDS', message: '不支持的 Gemini 订阅套餐' };
    const mode = normalizeOrderMode(rawMode);
    if (!mode) {
        return { ok: false, error: 'INVALID_ORDER_FIELDS', message: '办理模式仅支持 new、upgrade_annual 或 upgrade_ultra' };
    }
    if (mode === 'upgrade_annual' && !['GEMINI_PLUS_ANNUAL', 'GEMINI_PRO_ANNUAL'].includes(plan.upstreamPlanId)) {
        const msg = plan.tier === 'ULTRA'
            ? 'Ultra 套餐仅支持月付，不支持升级年付'
            : '同套餐升级年付（upgrade_annual）仅支持 Google AI Plus 年付或 Google AI Pro 年付';
        return { ok: false, error: 'INVALID_ORDER_FIELDS', message: msg };
    }
    if (mode === 'upgrade_ultra' && !['GEMINI_ULTRA_5X', 'GEMINI_ULTRA_20X'].includes(plan.upstreamPlanId)) {
        return { ok: false, error: 'INVALID_ORDER_FIELDS', message: '升级 Ultra（upgrade_ultra）仅支持 Google AI Ultra 5X 或 Ultra 20X' };
    }
    return { ok: true, mode, plan };
}

function defaultGeminiPlanPrices() {
    return Object.fromEntries(GEMINI_PLANS.map(plan => [plan.type, plan.defaultUsdPrice]));
}

module.exports = {
    GEMINI_PLANS,
    GEMINI_PLAN_TYPES,
    GEMINI_ORDER_MODES,
    GEMINI_PLAN_BY_TYPE,
    GEMINI_PLAN_BY_UPSTREAM,
    isGeminiPlanType,
    geminiPlanByType,
    normalizeOrderMode,
    validatePlanOrderMode,
    defaultGeminiPlanPrices
};
