'use strict';

// Built-in Gemini subscription plans integrated with Pay-gpt-Orbit CDK & card pool.
// Aligned with /api/v1/plans (AI plans only; Ultra supports monthly only, not annual).
const GEMINI_PLANS = Object.freeze([
    Object.freeze({
        type: 'gemini_plus',
        id: 'plan_gemini_plus',
        upstreamPlanId: 'GEMINI_PLUS',
        upstreamLabel: 'Google AI Plus',
        short: 'Plus',
        tier: 'PLUS',
        billingPeriod: 'monthly',
        supportsAnnual: true,
        basePlan: 'p1m',
        productId: 'g1.helium.3months_ip_75p.acq',
        referencePrice: 'HK$38.00/月',
        referenceMarket: 'HK',
        supportedOrderModes: Object.freeze(['new']),
        name: 'Google AI Plus 月付',
        label: 'Google AI Plus 月付 (Gemini)',
        shortLabel: 'Gemini Plus 月付',
        category: 'gemini',
        badge: '入门',
        storage: '400 GB 云存储',
        displayPrice: '月付订阅',
        description: 'Google AI Plus 专属权益 + 高性价比入门 AI 体验 + 400 GB Google One 空间',
        defaultCountry: 'HK',
        allowUserCountry: true,
        defaultUsdPrice: '10.00'
    }),
    Object.freeze({
        type: 'gemini_plus_annual',
        id: 'plan_gemini_plus_annual',
        upstreamPlanId: 'GEMINI_PLUS_ANNUAL',
        upstreamLabel: 'Google AI Plus 年付',
        short: 'Plus 年付',
        tier: 'PLUS',
        billingPeriod: 'annual',
        supportsAnnual: true,
        basePlan: 'p1y',
        productId: 'g1.helium.annual.12months_ip_25p.acq',
        referencePrice: '年付套餐',
        referenceMarket: 'JP',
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
        upstreamLabel: 'Google AI Pro',
        short: 'Pro',
        tier: 'PRO',
        billingPeriod: 'monthly',
        supportsAnnual: true,
        basePlan: 'p1m',
        productId: 'g1.2tb.ai',
        referencePrice: 'JP¥2,900/月',
        referenceMarket: 'JP',
        supportedOrderModes: Object.freeze(['new']),
        name: 'Google AI Pro 月付',
        label: 'Google AI Pro 月付 (Gemini)',
        shortLabel: 'Gemini Pro 月付',
        category: 'gemini',
        badge: '热门',
        storage: '5 TB 云存储',
        displayPrice: '月付订阅',
        description: 'Gemini 2.5 Pro 满血模型 + Deep Research 与 Veo 视频 + 5 TB Google One 空间',
        defaultCountry: 'JP',
        allowUserCountry: true,
        defaultUsdPrice: '20.00'
    }),
    Object.freeze({
        type: 'gemini_pro_annual',
        id: 'plan_gemini_pro_annual',
        upstreamPlanId: 'GEMINI_PRO_ANNUAL',
        upstreamLabel: 'Google AI Pro 年付',
        short: 'Pro 年付',
        tier: 'PRO',
        billingPeriod: 'annual',
        supportsAnnual: true,
        basePlan: 'p1y',
        productId: 'g1.2tb.ai.annual',
        referencePrice: 'JP¥29,000/年',
        referenceMarket: 'JP',
        supportedOrderModes: Object.freeze(['new', 'upgrade_annual']),
        name: 'Google AI Pro 年付',
        label: 'Google AI Pro 年付 (Gemini)',
        shortLabel: 'Gemini Pro 年付',
        category: 'gemini',
        badge: '年付推荐',
        storage: '5 TB 云存储',
        displayPrice: '年付订阅',
        description: 'Gemini 2.5 Pro 全年权益 + 支持同套餐月付升级年付 + 5 TB Google One 空间',
        defaultCountry: 'JP',
        allowUserCountry: true,
        defaultUsdPrice: '200.00'
    }),
    Object.freeze({
        type: 'gemini_ultra_5x',
        id: 'plan_gemini_ultra_5x',
        upstreamPlanId: 'GEMINI_ULTRA_5X',
        upstreamLabel: 'Google AI Ultra 5X',
        short: '5X',
        tier: 'ULTRA',
        billingPeriod: 'monthly',
        supportsAnnual: false,
        basePlan: 'p1m',
        productId: 'g1.20tb.v2',
        referencePrice: 'JP¥14,500/月',
        referenceMarket: 'JP',
        supportedOrderModes: Object.freeze(['new', 'upgrade_ultra']),
        name: 'Google AI Ultra 5X',
        label: 'Google AI Ultra 5X (Gemini)',
        shortLabel: 'Gemini Ultra 5X',
        category: 'gemini',
        badge: '旗舰',
        storage: '20 TB 云存储',
        displayPrice: '月付订阅',
        description: 'Ultra 5X 旗舰高额算力 + 支持已绑卡账号升级 Ultra + 20 TB 云端存储空间',
        defaultCountry: 'JP',
        allowUserCountry: true,
        defaultUsdPrice: '125.00'
    }),
    Object.freeze({
        type: 'gemini_ultra_20x',
        id: 'plan_gemini_ultra_20x',
        upstreamPlanId: 'GEMINI_ULTRA_20X',
        upstreamLabel: 'Google AI Ultra 20X',
        short: '20X',
        tier: 'ULTRA',
        billingPeriod: 'monthly',
        supportsAnnual: false,
        basePlan: 'p1m',
        productId: 'g1.ai.pro',
        referencePrice: '￥32,000/月',
        referenceMarket: 'JP',
        supportedOrderModes: Object.freeze(['new', 'upgrade_ultra']),
        name: 'Google AI Ultra 20X',
        label: 'Google AI Ultra 20X (Gemini)',
        shortLabel: 'Gemini Ultra 20X',
        category: 'gemini',
        badge: '尊享',
        storage: '30 TB 云存储',
        displayPrice: '月付订阅',
        description: '顶配 20X 旗舰算力配额 + 支持已绑卡账号升级 Ultra + 30 TB 空间与前沿实验室',
        defaultCountry: 'JP',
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

function normalizeSyncedUpstreamPlans(rawPlans) {
    if (!Array.isArray(rawPlans)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawPlans) {
        if (!item || typeof item !== 'object') continue;
        const upstreamId = String(item.id || item.upstreamPlanId || '').trim().toUpperCase();
        if (!upstreamId || seen.has(upstreamId)) continue;
        const local = GEMINI_PLAN_BY_UPSTREAM[upstreamId];
        if (!local) continue;
        seen.add(upstreamId);
        const market = String(item.referenceMarket || local.referenceMarket || '').trim().toUpperCase();
        const storageRaw = String(item.storage || '').trim();
        out.push({
            id: upstreamId,
            type: local.type,
            label: String(item.label || local.upstreamLabel || local.name).trim().slice(0, 80),
            short: String(item.short || local.short || '').trim().slice(0, 32),
            tier: String(item.tier || local.tier).trim().toUpperCase(),
            billingPeriod: String(item.billingPeriod || local.billingPeriod).trim().toLowerCase() === 'annual' ? 'annual' : 'monthly',
            supportsAnnual: typeof item.supportsAnnual === 'boolean' ? item.supportsAnnual : Boolean(local.supportsAnnual),
            basePlan: String(item.basePlan || local.basePlan || '').trim().slice(0, 16),
            storage: storageRaw ? (/云存储/.test(storageRaw) ? storageRaw : `${storageRaw} 云存储`) : local.storage,
            productId: String(item.productId || local.productId).trim().slice(0, 128),
            referencePrice: String(item.referencePrice || local.referencePrice || '').trim().slice(0, 64),
            referenceMarket: /^[A-Z]{2}$/.test(market) ? market : local.referenceMarket
        });
    }
    return out;
}

function mergeUpstreamPlans(syncedPlans = []) {
    const normalized = normalizeSyncedUpstreamPlans(syncedPlans);
    const byUpstream = new Map(normalized.map(item => [item.id, item]));
    return GEMINI_PLANS.map(base => {
        const up = byUpstream.get(base.upstreamPlanId);
        if (!up) return { ...base, supportedOrderModes: [...base.supportedOrderModes], syncedFromUpstream: false };
        return {
            ...base,
            upstreamLabel: up.label || base.upstreamLabel,
            short: up.short || base.short,
            tier: up.tier || base.tier,
            billingPeriod: up.billingPeriod || base.billingPeriod,
            supportsAnnual: up.supportsAnnual,
            basePlan: up.basePlan || base.basePlan,
            productId: up.productId || base.productId,
            storage: up.storage || base.storage,
            referencePrice: up.referencePrice || base.referencePrice,
            referenceMarket: up.referenceMarket || base.referenceMarket,
            defaultCountry: up.referenceMarket || base.defaultCountry,
            supportedOrderModes: [...base.supportedOrderModes],
            syncedFromUpstream: true
        };
    });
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
    defaultGeminiPlanPrices,
    normalizeSyncedUpstreamPlans,
    mergeUpstreamPlans
};
