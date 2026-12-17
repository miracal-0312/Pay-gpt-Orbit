'use strict';

const axios = require('axios');
const money = require('../orbitcard/orbitcard-money');
const orbitcardConfig = require('../config/orbitcard-config');
const { isSupportedPlanType } = require('../config/plan-registry');
const { GEMINI_PLAN_BY_UPSTREAM, GEMINI_PLAN_TYPES } = require('../gemini/gemini-plans');

function resolveGeminiPlan(upstreamId) {
    const id = String(upstreamId || '').trim();
    if (!id) return null;
    const hit = GEMINI_PLAN_BY_UPSTREAM?.[id] || GEMINI_PLAN_BY_UPSTREAM?.[id.toUpperCase()];
    if (hit?.type) return hit;
    const lower = id.toLowerCase();
    return GEMINI_PLAN_TYPES.includes(lower) ? { type: lower } : null;
}

const CONFIG_KEYS = Object.freeze([
    'auto_price_sync_enabled',
    'auto_price_sync_markup_pct',
    'auto_price_sync_interval_min',
    'auto_price_sync_snapshot'
]);

const DEFAULT_MARKUP_PCT = 5;
const DEFAULT_INTERVAL_MIN = 360;
const MIN_SANITY_USD = 0.5;
const MAX_SANITY_USD = 2000;
const CENT_UNITS = 1000000n;
const FX_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FX_API_URL = 'https://open.er-api.com/v6/latest/USD';

// Conservative fallback rates (units of local currency per 1 USD) used only if live FX fetch fails.
const FALLBACK_FX_RATES = Object.freeze({
    USD: 1,
    HKD: 7.78,
    JPY: 152,
    TWD: 32.2,
    TRY: 34.5,
    IDR: 15800,
    INR: 84.5,
    PHP: 58.2,
    BDT: 119.5,
    EGP: 49.5,
    BOB: 6.91,
    EUR: 0.94,
    GBP: 0.79,
    SGD: 1.34,
    MYR: 4.45,
    THB: 34.5,
    KRW: 1395,
    CAD: 1.40,
    AUD: 1.54,
    CNY: 7.24
});

const MARKET_CURRENCY_MAP = Object.freeze({
    US: 'USD',
    HK: 'HKD',
    JP: 'JPY',
    TW: 'TWD',
    TR: 'TRY',
    ID: 'IDR',
    IN: 'INR',
    PH: 'PHP',
    BD: 'BDT',
    EG: 'EGP',
    BO: 'BOB',
    EU: 'EUR',
    GB: 'GBP',
    UK: 'GBP',
    SG: 'SGD',
    MY: 'MYR',
    TH: 'THB',
    KR: 'KRW',
    CA: 'CAD',
    AU: 'AUD',
    CN: 'CNY'
});

const ORBITCARD_GPT_PRICE_MAP = Object.freeze({
    go: 'go',
    'gpt-go': 'go',
    plus: 'plus',
    'gpt-plus': 'plus',
    plus_50off: 'plus_50off',
    'chatgptplusplan-50pct-off': 'plus_50off',
    pro: 'pro100',
    pro100: 'pro100',
    'gpt-pro-5x': 'pro100',
    pro_20x: 'pro200',
    pro200: 'pro200',
    'gpt-pro-20x': 'pro200',
    pro_max: 'pro500',
    pro500: 'pro500',
    'gpt-pro-25x': 'pro500'
});

function safeJsonParse(raw, fallback) {
    if (!raw || typeof raw !== 'string') return fallback;
    try { return JSON.parse(raw); } catch (_) { return fallback; }
}

function normalizeMarkupPct(raw, fallback = DEFAULT_MARKUP_PCT) {
    if (raw == null || raw === '') return fallback;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > 50) {
        throw new Error('价格向上浮动比例必须为 0 至 50 之间的数字');
    }
    return Math.round(num * 100) / 100;
}

function normalizeIntervalMin(raw, fallback = DEFAULT_INTERVAL_MIN) {
    if (raw == null || raw === '') return fallback;
    const num = Math.round(Number(raw));
    if (!Number.isFinite(num) || num < 15 || num > 10080) {
        throw new Error('自动同步间隔必须为 15 至 10080 分钟（7 天）之间');
    }
    return num;
}

function ceilCentsFromUnits(units) {
    if (typeof units !== 'bigint' || units <= 0n) return '0.00';
    const cents = (units + CENT_UNITS - 1n) / CENT_UNITS;
    const dollars = cents / 100n;
    const rem = cents % 100n;
    return `${dollars}.${String(rem).padStart(2, '0')}`;
}

function applyMarkupUp(rawUsd, markupPct = DEFAULT_MARKUP_PCT) {
    const pct = normalizeMarkupPct(markupPct, DEFAULT_MARKUP_PCT);
    const str = typeof rawUsd === 'number' ? rawUsd.toFixed(6) : String(rawUsd ?? '').trim();
    if (!str || !/^\d+(?:\.\d+)?$/.test(str)) return null;
    const rawNum = Number(str);
    if (!Number.isFinite(rawNum) || rawNum < MIN_SANITY_USD || rawNum > MAX_SANITY_USD) return null;
    const rawUnits = money.units(str);
    const factorBps = BigInt(Math.round((100 + pct) * 100));
    const markedUnits = (rawUnits * factorBps + 9999n) / 10000n;
    const buffered = ceilCentsFromUnits(markedUnits);
    const bufferedNum = Number(buffered);
    if (!Number.isFinite(bufferedNum) || bufferedNum < MIN_SANITY_USD || bufferedNum > MAX_SANITY_USD * 1.6) {
        return null;
    }
    return buffered;
}

function mapOrbitcardGptPlanId(rawId) {
    const key = String(rawId || '').trim().toLowerCase();
    if (!key) return null;
    if (Object.hasOwn(ORBITCARD_GPT_PRICE_MAP, key)) return ORBITCARD_GPT_PRICE_MAP[key];
    if (isSupportedPlanType(key, { allowLegacy: false, allowDynamic: true })) return key;
    return null;
}

function parseReferencePrice(referencePrice, referenceMarket = '') {
    const text = String(referencePrice || '').trim();
    if (!text) return null;
    const numMatch = text.match(/(\d[\d,]*(?:\.\d+)?)/);
    if (!numMatch) return null;
    const amount = Number(numMatch[1].replace(/,/g, ''));
    if (!Number.isFinite(amount) || amount <= 0) return null;

    const market = String(referenceMarket || '').trim().toUpperCase();
    const upper = text.toUpperCase();
    let currency = null;

    if (/HK\$|\bHKD\b/.test(upper)) currency = 'HKD';
    else if (/NT\$|\bTWD\b/.test(upper)) currency = 'TWD';
    else if (/US\$|\bUSD\b/.test(upper)) currency = 'USD';
    else if (/JP¥|JP￥|\bJPY\b/.test(upper)) currency = 'JPY';
    else if (/S\$|\bSGD\b/.test(upper)) currency = 'SGD';
    else if (/A\$|\bAUD\b/.test(upper)) currency = 'AUD';
    else if (/C\$|\bCAD\b/.test(upper)) currency = 'CAD';
    else if (/₺|\bTRY\b/.test(upper)) currency = 'TRY';
    else if (/₹|\bINR\b/.test(upper)) currency = 'INR';
    else if (/₱|\bPHP\b/.test(upper)) currency = 'PHP';
    else if (/€|\bEUR\b/.test(upper)) currency = 'EUR';
    else if (/£|\bGBP\b/.test(upper)) currency = 'GBP';
    else if (/₩|\bKRW\b/.test(upper)) currency = 'KRW';
    else if (/฿|\bTHB\b/.test(upper)) currency = 'THB';
    else if (/RP\b|\bIDR\b/.test(upper)) currency = 'IDR';
    else if (/\bCNY\b|\bRMB\b/.test(upper)) currency = 'CNY';
    else if (/[¥￥]/.test(text)) currency = MARKET_CURRENCY_MAP[market] === 'CNY' ? 'CNY' : 'JPY';
    else if (/\$/.test(text)) currency = MARKET_CURRENCY_MAP[market] || 'USD';
    else if (MARKET_CURRENCY_MAP[market]) currency = MARKET_CURRENCY_MAP[market];

    if (!currency) return null;
    return { amount, currency };
}

function createPriceSyncService({
    store,
    gptApi,
    geminiUpstream,
    fetchFxRates = null,
    log = () => {}
}) {
    let fxCache = null;
    let inFlight = null;
    let lastAutoAttemptAt = 0;

    async function loadFxRates() {
        const now = Date.now();
        if (fxCache && fxCache.expiresAt > now) {
            return fxCache.value;
        }
        if (typeof fetchFxRates === 'function') {
            const custom = await fetchFxRates();
            if (custom?.rates && typeof custom.rates === 'object') {
                const value = {
                    rates: { ...FALLBACK_FX_RATES, ...custom.rates },
                    source: custom.source || 'custom',
                    updatedAt: custom.updatedAt || new Date().toISOString()
                };
                fxCache = { value, expiresAt: now + FX_CACHE_TTL_MS };
                return value;
            }
        }
        try {
            const res = await axios.get(FX_API_URL, {
                timeout: 8000,
                maxRedirects: 2,
                validateStatus: () => true
            });
            if (res.status === 200 && res.data?.rates && typeof res.data.rates === 'object' && Number(res.data.rates.JPY) > 10) {
                const value = {
                    rates: { ...FALLBACK_FX_RATES, ...res.data.rates, USD: 1 },
                    source: 'live_fx_api',
                    updatedAt: res.data.time_last_update_utc || new Date().toISOString()
                };
                fxCache = { value, expiresAt: now + FX_CACHE_TTL_MS };
                return value;
            }
        } catch (_) {
            // Fall through to conservative built-in rates.
        }
        return {
            rates: { ...FALLBACK_FX_RATES },
            source: 'fallback_rates',
            updatedAt: new Date().toISOString()
        };
    }

    async function getSettings() {
        const map = await store.getConfigValues(CONFIG_KEYS);
        const enabled = map.auto_price_sync_enabled == null ? true : map.auto_price_sync_enabled === '1';
        let markupPct = DEFAULT_MARKUP_PCT;
        try { markupPct = normalizeMarkupPct(map.auto_price_sync_markup_pct, DEFAULT_MARKUP_PCT); } catch (_) {}
        let intervalMin = DEFAULT_INTERVAL_MIN;
        try { intervalMin = normalizeIntervalMin(map.auto_price_sync_interval_min, DEFAULT_INTERVAL_MIN); } catch (_) {}
        const snapshot = safeJsonParse(map.auto_price_sync_snapshot, null);
        return {
            enabled,
            markup_pct: markupPct,
            interval_min: intervalMin,
            snapshot
        };
    }

    async function saveSettings(input = {}) {
        const current = await getSettings();
        const updates = {};
        if (Object.hasOwn(input, 'enabled')) {
            updates.auto_price_sync_enabled = input.enabled ? '1' : '0';
        }
        if (Object.hasOwn(input, 'markup_pct')) {
            updates.auto_price_sync_markup_pct = String(normalizeMarkupPct(input.markup_pct, current.markup_pct));
        }
        if (Object.hasOwn(input, 'interval_min')) {
            updates.auto_price_sync_interval_min = String(normalizeIntervalMin(input.interval_min, current.interval_min));
        }
        if (Object.keys(updates).length) {
            await store.saveConfigValues(updates);
        }
        return getSettings();
    }

    async function syncGpt(markupPct) {
        const syncedAt = new Date().toISOString();
        const orbitCfg = await store.getGptApiConfig();
        const secretReady = Boolean(String(process.env.ORBITCARD_API_SECRET || '').trim());
        if (!orbitCfg?.api_key || (!secretReady && !orbitCfg?.allowMissingSecretForTest)) {
            return { ok: false, skipped: true, syncedAt, message: '未配置 Orbitcard API 凭据，跳过 GPT 自动同步', items: [] };
        }
        const res = await gptApi.request(orbitCfg, 'getProductCode', {});
        if (!res?.success || !Array.isArray(res.data?.list)) {
            return { ok: false, skipped: false, syncedAt, message: res?.error || 'Orbitcard 产品目录读取失败', items: [] };
        }
        const list = res.data.list;
        const preferredCodes = new Set(orbitCfg.orbitcard_product_codes?.length
            ? orbitCfg.orbitcard_product_codes
            : (orbitCfg.orbitcard_product_code ? [orbitCfg.orbitcard_product_code] : []));
        const preferredBins = new Set(orbitCfg.orbitcard_bins || []);
        const withPrices = list.filter(item => Array.isArray(item?.gpt_plan_prices) && item.gpt_plan_prices.length > 0);
        const selected = withPrices.find(item => (!preferredCodes.size || preferredCodes.has(item.product_code))
                && (!preferredBins.size || preferredBins.has(String(item.bin || '').replace(/\D/g, ''))))
            || withPrices.find(item => !preferredCodes.size || preferredCodes.has(item.product_code))
            || withPrices[0];

        if (!selected) {
            return { ok: false, skipped: false, syncedAt, message: '卡台产品目录中未返回 gpt_plan_prices 参考价格', items: [] };
        }

        const existingPrices = { ...(orbitCfg.orbitcard_plan_prices || {}) };
        const nextPrices = { ...existingPrices };
        const items = [];
        let updatedCount = 0;

        for (const entry of selected.gpt_plan_prices) {
            const planType = mapOrbitcardGptPlanId(entry?.id);
            if (!planType) continue;
            const currency = String(entry?.currency || 'USD').trim().toUpperCase();
            if (currency !== 'USD') continue;
            const buffered = applyMarkupUp(entry?.price, markupPct);
            const prevRaw = existingPrices[planType] || '';
            const prevFormatted = prevRaw ? money.cents(money.units(prevRaw)) : '';
            if (!buffered) {
                items.push({
                    planType,
                    upstreamId: String(entry?.id || ''),
                    name: String(entry?.name || planType),
                    source: String(entry?.source || 'unknown'),
                    rawPrice: String(entry?.price || ''),
                    currency: 'USD',
                    bufferedUsd: prevFormatted || null,
                    previousUsd: prevFormatted || null,
                    updated: false,
                    reason: '上游价格超出安全范围，保留原值'
                });
                continue;
            }
            nextPrices[planType] = buffered;
            updatedCount++;
            items.push({
                planType,
                upstreamId: String(entry?.id || ''),
                name: String(entry?.name || planType),
                source: String(entry?.source || 'unknown'),
                rawPrice: String(entry?.price || ''),
                currency: 'USD',
                rawUsd: money.cents(money.units(String(entry.price))),
                bufferedUsd: buffered,
                previousUsd: prevFormatted || null,
                updated: true
            });
        }

        if (updatedCount > 0) {
            const normalized = orbitcardConfig.normalizePlanPrices(nextPrices, existingPrices);
            await store.saveConfigValues({ orbitcard_plan_prices: JSON.stringify(normalized) });
        }

        return {
            ok: true,
            skipped: false,
            syncedAt,
            productCode: selected.product_code,
            markupPct,
            updatedCount,
            message: `已从卡台 ${selected.product_code} 读取 ${updatedCount} 个 GPT 套餐价格（+${markupPct}% 浮动）`,
            items
        };
    }

    async function syncGemini(markupPct) {
        const syncedAt = new Date().toISOString();
        if (typeof store.getGeminiConfig !== 'function' || typeof geminiUpstream?.testConnection !== 'function') {
            return { ok: false, skipped: true, syncedAt, message: 'Gemini 模块未启用', items: [] };
        }
        const geminiCfg = await store.getGeminiConfig({ includeSecrets: true });
        if (!geminiCfg?.upstream_api_key) {
            return { ok: false, skipped: true, syncedAt, message: '未配置 Gemini 上游 API Key，跳过自动同步', items: [] };
        }
        const up = await geminiUpstream.testConnection();
        if (!up?.ok || !Array.isArray(up.plans) || !up.plans.length) {
            return { ok: false, skipped: false, syncedAt, message: up?.detail || 'Gemini 上游套餐读取失败', items: [] };
        }

        const fx = await loadFxRates();
        const existingPrices = { ...(geminiCfg.plan_prices || {}) };
        const nextPrices = { ...existingPrices };
        const items = [];
        let updatedCount = 0;

        for (const plan of up.plans) {
            const resolved = resolveGeminiPlan(plan?.id);
            const planType = resolved?.type;
            if (!planType) continue;
            const prevUsd = existingPrices[planType] || null;
            const parsed = parseReferencePrice(plan?.referencePrice, plan?.referenceMarket);
            if (!parsed) {
                items.push({
                    planType,
                    upstreamId: String(plan?.id || ''),
                    name: String(plan?.label || planType),
                    referencePrice: String(plan?.referencePrice || ''),
                    referenceMarket: String(plan?.referenceMarket || ''),
                    rawUsd: null,
                    bufferedUsd: prevUsd,
                    previousUsd: prevUsd,
                    updated: false,
                    reason: '上游未提供数字参考价，保留本地配置'
                });
                continue;
            }
            const rate = Number(fx.rates?.[parsed.currency]);
            if (!Number.isFinite(rate) || rate <= 0) {
                items.push({
                    planType,
                    upstreamId: String(plan?.id || ''),
                    name: String(plan?.label || planType),
                    referencePrice: String(plan?.referencePrice || ''),
                    referenceMarket: String(plan?.referenceMarket || ''),
                    currency: parsed.currency,
                    rawUsd: null,
                    bufferedUsd: prevUsd,
                    previousUsd: prevUsd,
                    updated: false,
                    reason: `缺少 ${parsed.currency} 汇率，保留本地配置`
                });
                continue;
            }
            const rawUsdNum = parsed.amount / rate;
            const rawUsdStr = rawUsdNum.toFixed(4);
            const buffered = applyMarkupUp(rawUsdStr, markupPct);
            if (!buffered) {
                items.push({
                    planType,
                    upstreamId: String(plan?.id || ''),
                    name: String(plan?.label || planType),
                    referencePrice: String(plan?.referencePrice || ''),
                    referenceMarket: String(plan?.referenceMarket || ''),
                    currency: parsed.currency,
                    rawUsd: rawUsdNum.toFixed(2),
                    bufferedUsd: prevUsd,
                    previousUsd: prevUsd,
                    updated: false,
                    reason: '换算价格超出安全范围，保留本地配置'
                });
                continue;
            }
            nextPrices[planType] = buffered;
            updatedCount++;
            items.push({
                planType,
                upstreamId: String(plan?.id || ''),
                name: String(plan?.label || planType),
                referencePrice: String(plan?.referencePrice || ''),
                referenceMarket: String(plan?.referenceMarket || ''),
                localAmount: parsed.amount,
                currency: parsed.currency,
                fxRate: rate,
                rawUsd: rawUsdNum.toFixed(2),
                bufferedUsd: buffered,
                previousUsd: prevUsd,
                updated: true
            });
        }

        await store.saveGeminiConfig({
            plan_prices: nextPrices,
            synced_plans: up.plans,
            plans_synced_at: syncedAt
        });

        return {
            ok: true,
            skipped: false,
            syncedAt,
            markupPct,
            fxSource: fx.source,
            fxUpdatedAt: fx.updatedAt,
            updatedCount,
            keptCount: items.length - updatedCount,
            message: `已同步 Gemini ${updatedCount} 个套餐价格（+${markupPct}% 浮动，${fx.source === 'live_fx_api' ? '实时汇率' : '兜底汇率'}；${items.length - updatedCount} 个无数字参考价保留原值）`,
            items
        };
    }

    async function syncNow({ target = 'all', trigger = 'manual', markupPctOverride = null } = {}) {
        if (inFlight) return inFlight;
        inFlight = (async () => {
            const settings = await getSettings();
            const markupPct = markupPctOverride != null
                ? normalizeMarkupPct(markupPctOverride, settings.markup_pct)
                : settings.markup_pct;
            const prev = settings.snapshot || {};
            const nowIso = new Date().toISOString();
            const runGpt = target === 'all' || target === 'gpt';
            const runGemini = target === 'all' || target === 'gemini';

            const [gptRes, geminiRes] = await Promise.all([
                runGpt ? syncGpt(markupPct).catch(err => ({ ok: false, skipped: false, syncedAt: nowIso, message: err.message || 'GPT 同步异常', items: [] })) : Promise.resolve(prev.gpt || null),
                runGemini ? syncGemini(markupPct).catch(err => ({ ok: false, skipped: false, syncedAt: nowIso, message: err.message || 'Gemini 同步异常', items: [] })) : Promise.resolve(prev.gemini || null)
            ]);

            const snapshot = {
                lastSyncedAt: nowIso,
                lastTrigger: trigger,
                markupPct,
                gpt: gptRes,
                gemini: geminiRes
            };
            await store.saveConfigValues({ auto_price_sync_snapshot: JSON.stringify(snapshot) });
            log('', `套餐价格同步完成（${trigger} / +${markupPct}%）：GPT ${gptRes?.ok ? `${gptRes.updatedCount} 项` : (gptRes?.message || '未执行')}；Gemini ${geminiRes?.ok ? `${geminiRes.updatedCount} 项` : (geminiRes?.message || '未执行')}`, 'price_sync');
            return {
                ok: Boolean((!runGpt || gptRes?.ok) && (!runGemini || geminiRes?.ok)),
                settings: { ...settings, snapshot },
                gpt: gptRes,
                gemini: geminiRes
            };
        })();
        try {
            return await inFlight;
        } finally {
            inFlight = null;
        }
    }

    async function tickScheduled() {
        const settings = await getSettings();
        if (!settings.enabled) return { ran: false, reason: 'disabled' };
        const now = Date.now();
        const intervalMs = settings.interval_min * 60 * 1000;
        const lastSnapshotMs = Date.parse(settings.snapshot?.lastSyncedAt || '') || 0;
        const lastMs = Math.max(lastSnapshotMs, lastAutoAttemptAt);
        if (lastMs > 0 && now - lastMs < intervalMs) {
            return { ran: false, reason: 'interval_not_elapsed' };
        }
        lastAutoAttemptAt = now;
        const result = await syncNow({ target: 'all', trigger: 'scheduled' });
        return { ran: true, result };
    }

    return {
        getSettings,
        saveSettings,
        syncNow,
        tickScheduled
    };
}

module.exports = {
    createPriceSyncService,
    applyMarkupUp,
    parseReferencePrice,
    mapOrbitcardGptPlanId,
    normalizeMarkupPct,
    normalizeIntervalMin,
    DEFAULT_MARKUP_PCT,
    DEFAULT_INTERVAL_MIN,
    FALLBACK_FX_RATES
};
