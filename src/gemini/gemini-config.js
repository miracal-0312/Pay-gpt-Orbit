'use strict';

const net = require('node:net');
const { GEMINI_PLAN_TYPES, defaultGeminiPlanPrices, normalizeSyncedUpstreamPlans, mergeUpstreamPlans } = require('./gemini-plans');
const { DEFAULT_COUNTRIES } = require('./gemini-address');
const money = require('../orbitcard/orbitcard-money');

const DEFAULT_UPSTREAM_URL = 'https://gemini.vpss.eu.cc';
const GEMINI_EXTENSION_VERSION = '1.4.5';
const DEFAULT_EXTENSION_DOWNLOAD_URL = `https://gemini.yzwai.cc/assets/Hajimi.zip?v=${GEMINI_EXTENSION_VERSION}`;
const FUNDING_MODES = Object.freeze(['diff', 'fixed', 'none']);
const REGION_LOCK_POLICIES = Object.freeze(['confirm', 'confirm_outside_allowed', 'auto', 'reject']);
const DEFAULT_REGION_CONFIRM_TIMEOUT_SEC = 600;

const DEFAULT_SITE_SETTINGS = Object.freeze({
    siteName: 'Google AI 订阅开通平台 · CDK 自助兑换中心',
    siteSubtitle: 'Google AI Plus / Pro / Ultra 专属 CDK 一键自动开通',
    announcement: '支持插件一键授权或粘贴 Cookie 自动开通，全程一单一会话，支持 3DS 在线验证与年付/Ultra 升级。',
    supportContact: '',
    extensionDownloadUrl: DEFAULT_EXTENSION_DOWNLOAD_URL,
    maintenanceMode: false,
    maintenanceMessage: '系统维护升级中，请稍后再试。'
});

const GEMINI_CONFIG_KEYS = Object.freeze([
    'gemini_enabled',
    'gemini_upstream_url',
    'gemini_upstream_api_key_enc',
    'gemini_funding_mode',
    'gemini_plan_prices',
    'gemini_funding_buffer_usd',
    'gemini_min_topup_usd',
    'gemini_auto_retry_on_card_fail',
    'gemini_auto_refund_cdk_on_fail',
    'gemini_default_proxy',
    'gemini_allowed_regions',
    'gemini_region_lock_policy',
    'gemini_region_confirm_timeout_sec',
    'gemini_allow_user_region_confirm',
    'gemini_site_settings',
    'gemini_countries',
    'gemini_synced_plans',
    'gemini_plans_synced_at'
]);

function isPrivateOrLocalHost(hostname) {
    const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
    const ipType = net.isIP(host);
    if (ipType === 4) {
        const parts = host.split('.').map(Number);
        if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
        if (parts[0] === 169 && parts[1] === 254) return true;
        if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
        if (parts[0] === 192 && parts[1] === 168) return true;
        if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    }
    if (ipType === 6) {
        if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true;
    }
    return false;
}

// The upstream receives the Gemini API key plus customer cookies and card data, so admins may only
// point it at known hosts. Extra hosts are configured server-side in GEMINI_ALLOWED_HOSTS.
function allowedUpstreamHosts(env = process.env) {
    const hosts = [new URL(DEFAULT_UPSTREAM_URL).hostname];
    try { if (env.GEMINI_UPSTREAM_URL) hosts.push(new URL(env.GEMINI_UPSTREAM_URL).hostname); } catch (_) {}
    for (const item of String(env.GEMINI_ALLOWED_HOSTS || '').split(',')) if (item.trim()) hosts.push(item.trim());
    return hosts.map(host => host.toLowerCase().replace(/^\.+|\.+$/g, '')).filter(Boolean);
}

function isAllowedUpstreamHost(hostname, env = process.env) {
    const host = String(hostname || '').toLowerCase().replace(/\.+$/, '');
    return allowedUpstreamHosts(env).some(allowed => host === allowed || host.endsWith(`.${allowed}`));
}

function normalizeUpstreamUrl(raw, { allowLocal = false, enforceAllowlist = false, env = process.env } = {}) {
    const text = String(raw || DEFAULT_UPSTREAM_URL).trim().replace(/\/+$/, '');
    let parsed;
    try { parsed = new URL(text); } catch (_) { throw new Error('Gemini 上游地址格式无效'); }
    if (!['https:', ...(allowLocal ? ['http:'] : [])].includes(parsed.protocol)) {
        throw new Error('Gemini 上游地址必须使用 HTTPS');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error('Gemini 上游地址不能包含凭据或查询参数');
    }
    if (!allowLocal && isPrivateOrLocalHost(parsed.hostname)) {
        throw new Error('Gemini 上游地址不允许指向本机或内网地址');
    }
    if (enforceAllowlist && !allowLocal && !isAllowedUpstreamHost(parsed.hostname, env)) {
        throw new Error('Gemini 上游地址必须位于允许的域名白名单内（自定义域名请在服务端配置 GEMINI_ALLOWED_HOSTS）');
    }
    return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
}

function normalizeFundingMode(value) {
    const mode = String(value || 'diff').trim().toLowerCase();
    if (!FUNDING_MODES.includes(mode)) throw new Error('Gemini 补款模式仅支持 diff（差额补款）、fixed（定额补款）或 none（仅校验不补款）');
    return mode;
}

function normalizeRegionLockPolicy(value) {
    const policy = String(value || 'confirm').trim().toLowerCase();
    if (!REGION_LOCK_POLICIES.includes(policy)) {
        throw new Error('锁区处理策略仅支持 confirm、confirm_outside_allowed、auto 或 reject');
    }
    return policy;
}

function normalizeRegionConfirmTimeoutSec(value) {
    if (value == null || value === '') return DEFAULT_REGION_CONFIRM_TIMEOUT_SEC;
    const num = Number(value);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 30 || num > 1200) {
        throw new Error('锁区等待确认超时秒数须为 30–1200 之间的整数');
    }
    return num;
}

// Supports http://, https://, socks5://, socks5h://, sk5://, and host:port:user:pass; rejects loopback/private/metadata IPs.
function normalizeProxyString(raw, label = '代理地址') {
    const text = String(raw || '').trim().slice(0, 512);
    if (!text) return '';
    if (/\s/.test(text)) throw new Error(`${label}格式无效（不能包含空白字符）`);
    let hostname = '';
    if (/^(?:https?|socks5h?|sk5):\/\//i.test(text)) {
        let parsed;
        try {
            parsed = new URL(text.replace(/^sk5:\/\//i, 'socks5://'));
        } catch (_) {
            throw new Error(`${label}格式无效`);
        }
        hostname = parsed.hostname;
    } else {
        const parts = text.split(':');
        if (parts.length !== 4 || !parts[0] || !/^\d{1,5}$/.test(parts[1])) {
            throw new Error(`${label}格式无效（支持 http://、https://、socks5://、socks5h://、sk5:// 或 host:port:user:pass）`);
        }
        const port = Number(parts[1]);
        if (port < 1 || port > 65535) throw new Error(`${label}端口无效`);
        hostname = parts[0];
    }
    if (isPrivateOrLocalHost(hostname)) {
        throw new Error(`${label}禁止指向本机、内网或云元数据 IP`);
    }
    return text;
}

function normalizeUsdDecimal(value, fieldLabel, { allowZero = false, allowEmpty = false } = {}) {
    const text = String(value ?? '').trim();
    if (!text) {
        if (allowEmpty) return '';
        throw new Error(`${fieldLabel} 不能为空`);
    }
    if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
        throw new Error(`${fieldLabel} 须为非负 USD 金额（最多 2 位小数）`);
    }
    const units = money.units(text);
    if (!allowZero && units <= 0n) throw new Error(`${fieldLabel} 必须大于 0`);
    if (units > money.units('10000')) throw new Error(`${fieldLabel} 不能超过 10000 USD`);
    return money.cents(units);
}

function normalizeGeminiPlanPrices(raw) {
    const defaults = defaultGeminiPlanPrices();
    const input = raw && typeof raw === 'object' ? raw : {};
    const result = {};
    for (const type of GEMINI_PLAN_TYPES) {
        const candidate = Object.hasOwn(input, type) ? input[type] : defaults[type];
        result[type] = normalizeUsdDecimal(candidate, `Gemini 套餐 ${type} 目标金额`, { allowZero: false });
    }
    return result;
}

function normalizeAllowedRegions(raw) {
    const rawList = Array.isArray(raw)
        ? raw
        : typeof raw === 'string'
            ? raw.split(/[,，\s]+/)
            : [];
    const cleaned = [];
    for (const item of rawList) {
        const code = String(item || '').trim().toUpperCase();
        if (/^[A-Z]{2}$/.test(code) && !cleaned.includes(code)) cleaned.push(code);
        if (cleaned.length >= 30) break;
    }
    return cleaned;
}

function normalizeCountries(raw) {
    const savedMap = new Map();
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (!item || typeof item !== 'object') continue;
            const code = String(item.code || '').trim().toUpperCase();
            if (!/^[A-Z]{2}$/.test(code)) continue;
            savedMap.set(code, item);
        }
    }
    return DEFAULT_COUNTRIES.map(base => {
        const override = savedMap.get(base.code);
        return {
            ...base,
            enabled: override && typeof override.enabled === 'boolean' ? override.enabled : base.enabled,
            proxy: override && typeof override.proxy === 'string' ? override.proxy.trim().slice(0, 512) : base.proxy,
            note: override && typeof override.note === 'string' ? override.note.trim().slice(0, 128) : base.note
        };
    });
}

function normalizeSiteSettings(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const str = (key, max = 300) => {
        if (typeof input[key] !== 'string') return DEFAULT_SITE_SETTINGS[key];
        return input[key].trim().slice(0, max);
    };
    const extUrl = str('extensionDownloadUrl', 512);
    if (extUrl && !/^https?:\/\/[^\s]+$/i.test(extUrl)) {
        throw new Error('插件下载地址必须为有效的 HTTP(S) 链接');
    }
    return {
        siteName: str('siteName', 120) || DEFAULT_SITE_SETTINGS.siteName,
        siteSubtitle: str('siteSubtitle', 180) || DEFAULT_SITE_SETTINGS.siteSubtitle,
        announcement: str('announcement', 400),
        supportContact: str('supportContact', 200),
        extensionDownloadUrl: extUrl,
        maintenanceMode: typeof input.maintenanceMode === 'boolean' ? input.maintenanceMode : DEFAULT_SITE_SETTINGS.maintenanceMode,
        maintenanceMessage: str('maintenanceMessage', 240) || DEFAULT_SITE_SETTINGS.maintenanceMessage
    };
}

function maskSecret(secret) {
    const text = String(secret || '').trim();
    if (!text) return '';
    if (text.length <= 10) return `${text.slice(0, 2)}***${text.slice(-2)}`;
    return `${text.slice(0, 8)}...${text.slice(-4)}`;
}

function safeJsonParse(raw, fallback) {
    if (!raw || typeof raw !== 'string') return fallback;
    try { return JSON.parse(raw); } catch (_) { return fallback; }
}

module.exports = function createGeminiConfigStore({ getConfigValues, saveConfigValues, encryptConfigSecret, decryptConfigSecret, env = process.env }) {
    async function getGeminiConfig({ includeSecrets = false } = {}) {
        const map = await getConfigValues(GEMINI_CONFIG_KEYS);
        const decryptedKey = map.gemini_upstream_api_key_enc ? decryptConfigSecret(map.gemini_upstream_api_key_enc, env) : '';
        const envKey = String(env.GEMINI_UPSTREAM_API_KEY || '').trim();
        const apiKey = decryptedKey || envKey;
        const planPricesRaw = safeJsonParse(map.gemini_plan_prices, null);
        let planPrices;
        try { planPrices = normalizeGeminiPlanPrices(planPricesRaw); } catch (_) { planPrices = defaultGeminiPlanPrices(); }
        let fundingMode = 'diff';
        try { fundingMode = normalizeFundingMode(map.gemini_funding_mode || 'diff'); } catch (_) { fundingMode = 'diff'; }
        let fundingBufferUsd = '0.00';
        try { fundingBufferUsd = normalizeUsdDecimal(map.gemini_funding_buffer_usd ?? '0.00', '补款预留缓冲', { allowZero: true }); } catch (_) { fundingBufferUsd = '0.00'; }
        let minTopupUsd = '10.00';
        try { minTopupUsd = normalizeUsdDecimal(map.gemini_min_topup_usd ?? '10.00', '单次最低补款下限', { allowZero: true }); } catch (_) { minTopupUsd = '10.00'; }
        let upstreamUrl = DEFAULT_UPSTREAM_URL;
        try { upstreamUrl = normalizeUpstreamUrl(map.gemini_upstream_url || env.GEMINI_UPSTREAM_URL || DEFAULT_UPSTREAM_URL); } catch (_) { upstreamUrl = DEFAULT_UPSTREAM_URL; }
        let siteSettings = { ...DEFAULT_SITE_SETTINGS };
        try { siteSettings = normalizeSiteSettings(safeJsonParse(map.gemini_site_settings, null)); } catch (_) { siteSettings = { ...DEFAULT_SITE_SETTINGS }; }
        const countries = normalizeCountries(safeJsonParse(map.gemini_countries, null));
        const syncedPlans = normalizeSyncedUpstreamPlans(safeJsonParse(map.gemini_synced_plans, []));
        const plansSyncedAt = String(map.gemini_plans_synced_at || '').trim() || null;
        const effectivePlans = mergeUpstreamPlans(syncedPlans);
        const allowedRegions = normalizeAllowedRegions(safeJsonParse(map.gemini_allowed_regions, map.gemini_allowed_regions || []));
        let regionLockPolicy = 'confirm';
        try { regionLockPolicy = normalizeRegionLockPolicy(map.gemini_region_lock_policy || 'confirm'); } catch (_) { regionLockPolicy = 'confirm'; }
        let regionConfirmTimeoutSec = DEFAULT_REGION_CONFIRM_TIMEOUT_SEC;
        try { regionConfirmTimeoutSec = normalizeRegionConfirmTimeoutSec(map.gemini_region_confirm_timeout_sec); } catch (_) { regionConfirmTimeoutSec = DEFAULT_REGION_CONFIRM_TIMEOUT_SEC; }

        const config = {
            enabled: map.gemini_enabled == null ? true : map.gemini_enabled === '1',
            upstream_url: upstreamUrl,
            upstream_api_key_configured: Boolean(apiKey),
            upstream_api_key_source: decryptedKey ? 'database' : envKey ? 'env' : 'none',
            upstream_api_key_masked: maskSecret(apiKey),
            funding_mode: fundingMode,
            plan_prices: planPrices,
            funding_buffer_usd: fundingBufferUsd,
            min_topup_usd: minTopupUsd,
            auto_retry_on_card_fail: map.gemini_auto_retry_on_card_fail == null ? true : map.gemini_auto_retry_on_card_fail === '1',
            auto_refund_cdk_on_fail: map.gemini_auto_refund_cdk_on_fail == null ? true : map.gemini_auto_refund_cdk_on_fail === '1',
            default_proxy: String(map.gemini_default_proxy || '').trim().slice(0, 512),
            allowed_regions: allowedRegions,
            region_lock_policy: regionLockPolicy,
            region_confirm_timeout_sec: regionConfirmTimeoutSec,
            allow_user_region_confirm: map.gemini_allow_user_region_confirm === '1',
            site_settings: siteSettings,
            countries,
            synced_plans: syncedPlans,
            plans_synced_at: plansSyncedAt,
            effective_plans: effectivePlans
        };
        if (includeSecrets) {
            config.upstream_api_key = apiKey;
        }
        return config;
    }

    async function saveGeminiConfig(input = {}) {
        const current = await getGeminiConfig({ includeSecrets: true });
        const values = {};
        if (Object.hasOwn(input, 'enabled')) values.gemini_enabled = input.enabled ? '1' : '0';
        if (Object.hasOwn(input, 'upstream_url')) {
            values.gemini_upstream_url = normalizeUpstreamUrl(input.upstream_url, { enforceAllowlist: true, env });
        }
        if (Object.hasOwn(input, 'clear_upstream_api_key') && input.clear_upstream_api_key) {
            values.gemini_upstream_api_key_enc = '';
        } else if (typeof input.upstream_api_key === 'string' && input.upstream_api_key.trim()) {
            const rawKey = input.upstream_api_key.trim();
            if (rawKey.length < 8 || rawKey.length > 256 || /\s/.test(rawKey)) {
                throw new Error('Gemini 上游 API Key 格式无效');
            }
            values.gemini_upstream_api_key_enc = encryptConfigSecret(rawKey, env);
        }
        if (Object.hasOwn(input, 'funding_mode')) {
            values.gemini_funding_mode = normalizeFundingMode(input.funding_mode);
        }
        if (Object.hasOwn(input, 'plan_prices')) {
            values.gemini_plan_prices = JSON.stringify(normalizeGeminiPlanPrices({ ...current.plan_prices, ...(input.plan_prices || {}) }));
        }
        if (Object.hasOwn(input, 'funding_buffer_usd')) {
            values.gemini_funding_buffer_usd = normalizeUsdDecimal(input.funding_buffer_usd, '补款预留缓冲', { allowZero: true });
        }
        if (Object.hasOwn(input, 'min_topup_usd')) {
            values.gemini_min_topup_usd = normalizeUsdDecimal(input.min_topup_usd, '单次最低补款下限', { allowZero: true });
        }
        if (Object.hasOwn(input, 'auto_retry_on_card_fail')) {
            values.gemini_auto_retry_on_card_fail = input.auto_retry_on_card_fail ? '1' : '0';
        }
        if (Object.hasOwn(input, 'auto_refund_cdk_on_fail')) {
            values.gemini_auto_refund_cdk_on_fail = input.auto_refund_cdk_on_fail ? '1' : '0';
        }
        if (Object.hasOwn(input, 'default_proxy')) {
            values.gemini_default_proxy = normalizeProxyString(input.default_proxy, '默认代理地址');
        }
        if (Object.hasOwn(input, 'allowed_regions') || Object.hasOwn(input, 'allowedRegions')) {
            const rawAllowed = Object.hasOwn(input, 'allowed_regions') ? input.allowed_regions : input.allowedRegions;
            values.gemini_allowed_regions = JSON.stringify(normalizeAllowedRegions(rawAllowed));
        }
        if (Object.hasOwn(input, 'region_lock_policy') || Object.hasOwn(input, 'regionLockPolicy')) {
            const rawPolicy = Object.hasOwn(input, 'region_lock_policy') ? input.region_lock_policy : input.regionLockPolicy;
            values.gemini_region_lock_policy = normalizeRegionLockPolicy(rawPolicy);
        }
        if (Object.hasOwn(input, 'region_confirm_timeout_sec') || Object.hasOwn(input, 'regionConfirmTimeoutSec')) {
            const rawTimeout = Object.hasOwn(input, 'region_confirm_timeout_sec') ? input.region_confirm_timeout_sec : input.regionConfirmTimeoutSec;
            values.gemini_region_confirm_timeout_sec = String(normalizeRegionConfirmTimeoutSec(rawTimeout));
        }
        if (Object.hasOwn(input, 'allow_user_region_confirm')) {
            values.gemini_allow_user_region_confirm = input.allow_user_region_confirm ? '1' : '0';
        }
        if (Object.hasOwn(input, 'site_settings')) {
            values.gemini_site_settings = JSON.stringify(normalizeSiteSettings({ ...current.site_settings, ...(input.site_settings || {}) }));
        }
        if (Object.hasOwn(input, 'countries')) {
            const countries = normalizeCountries(input.countries);
            for (const c of countries) {
                if (c.proxy) {
                    c.proxy = normalizeProxyString(c.proxy, `国家 ${c.code} 的代理地址`);
                }
            }
            values.gemini_countries = JSON.stringify(countries);
        }
        if (Object.hasOwn(input, 'synced_plans')) {
            values.gemini_synced_plans = JSON.stringify(normalizeSyncedUpstreamPlans(input.synced_plans));
            values.gemini_plans_synced_at = String(input.plans_synced_at || new Date().toISOString());
        }
        if (Object.keys(values).length) await saveConfigValues(values);
        return getGeminiConfig({ includeSecrets: false });
    }

    return { getGeminiConfig, saveGeminiConfig };
};

module.exports.DEFAULT_UPSTREAM_URL = DEFAULT_UPSTREAM_URL;
module.exports.GEMINI_EXTENSION_VERSION = GEMINI_EXTENSION_VERSION;
module.exports.DEFAULT_EXTENSION_DOWNLOAD_URL = DEFAULT_EXTENSION_DOWNLOAD_URL;
module.exports.DEFAULT_SITE_SETTINGS = DEFAULT_SITE_SETTINGS;
module.exports.FUNDING_MODES = FUNDING_MODES;
module.exports.REGION_LOCK_POLICIES = REGION_LOCK_POLICIES;
module.exports.DEFAULT_REGION_CONFIRM_TIMEOUT_SEC = DEFAULT_REGION_CONFIRM_TIMEOUT_SEC;
module.exports.normalizeUpstreamUrl = normalizeUpstreamUrl;
module.exports.normalizeFundingMode = normalizeFundingMode;
module.exports.normalizeRegionLockPolicy = normalizeRegionLockPolicy;
module.exports.normalizeRegionConfirmTimeoutSec = normalizeRegionConfirmTimeoutSec;
module.exports.normalizeProxyString = normalizeProxyString;
module.exports.normalizeGeminiPlanPrices = normalizeGeminiPlanPrices;
module.exports.normalizeAllowedRegions = normalizeAllowedRegions;
module.exports.maskSecret = maskSecret;
