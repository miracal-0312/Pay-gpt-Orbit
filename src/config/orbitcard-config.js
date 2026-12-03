'use strict';
const net = require('node:net');
const { PLAN_TYPES, isSupportedPlanType, isDynamicGptPlanType, paymentPlan } = require('./plan-registry');
const money = require('../orbitcard/orbitcard-money');

const DEFAULT_BASE_URL = 'https://orbitcard.cc';
const DEFAULT_ALLOWED_HOSTS = ['orbitcard.cc'];
const PROTOCOL_VERSION = 'orbitcard-hmac-v1';
const RETIRED_CONFIG_KEYS = ['gpt_api_provider', 'gpt_api_plan_key', 'gpt_api_country', 'gpt_api_currency'];

function allowedHosts(env = process.env) {
    const configured = String(env.ORBITCARD_ALLOWED_HOSTS || '').split(',')
        .map(item => item.trim().toLowerCase().replace(/^\.+|\.+$/g, '')).filter(Boolean);
    return [...new Set([...DEFAULT_ALLOWED_HOSTS, ...configured])];
}

function isAllowedOrbitcardHost(hostname, env = process.env) {
    const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!host || net.isIP(host) || host === 'localhost' || /\.(?:localhost|local|internal|home\.arpa)$/.test(host)) {
        return false;
    }
    if (env.NODE_ENV !== 'production' && host.endsWith('.test')) return true;
    return allowedHosts(env).some(allowed => host === allowed || host.endsWith(`.${allowed}`));
}

function openingChoices(value, kind) {
    if (!Array.isArray(value) || value.length > 200 || value.some(item => typeof item !== 'string'
        || !item.trim() || item.length > 128 || /[\x00-\x1f\x7f]/.test(item)
        || kind === 'bin' && !/^\d{6,8}$/.test(item))) throw new Error('开卡渠道和卡段必须是有效的多选列表');
    return [...new Set(value.map(item => item.trim()))];
}

function normalizePaymentRegions(input = {}, existing = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some(key => !isSupportedPlanType(key, { allowLegacy: false, allowDynamic: true }))) {
        throw new Error('请选择各 GPT 套餐各自的默认充值地区');
    }
    const keys = new Set(PLAN_TYPES);
    for (const source of [existing, input]) {
        if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
        for (const key of Object.keys(source)) {
            if (isDynamicGptPlanType(key)) keys.add(key);
        }
    }
    const entries = [];
    for (const plan of keys) {
        const raw = Object.hasOwn(input, plan) ? input[plan] : existing[plan] ?? '';
        if (typeof raw !== 'string') throw new Error('充值地区必须是两位地区代码或留空使用平台默认');
        const code = raw.trim().toUpperCase();
        if (code && !/^[A-Z]{2}$/.test(code)) throw new Error('充值地区必须是两位地区代码或留空使用平台默认');
        if (PLAN_TYPES.includes(plan) || code) entries.push([plan, code]);
    }
    return Object.fromEntries(entries);
}

function paymentRegion(cfg, planType) {
    return normalizePaymentRegions(cfg.orbitcard_payment_regions)[paymentPlan(planType)] || '';
}

function normalizePlanPrices(input = {}, existing = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some(key => !isSupportedPlanType(key, { allowLegacy: false, allowDynamic: true }))) {
        throw new Error('请配置各 GPT 套餐各自的 USD 卡支付金额');
    }
    const keys = new Set(PLAN_TYPES);
    for (const source of [existing, input]) {
        if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
        for (const key of Object.keys(source)) {
            if (isDynamicGptPlanType(key)) keys.add(key);
        }
    }
    const entries = [];
    for (const plan of keys) {
        const raw = Object.hasOwn(input, plan) ? input[plan] : existing[plan] ?? '';
        if (typeof raw !== 'string') throw new Error('套餐 USD 卡支付金额必须为正数金额字符串，或留空暂停该套餐');
        const value = raw.trim();
        if (!value) {
            if (PLAN_TYPES.includes(plan)) entries.push([plan, '']);
            continue;
        }
        let amount;
        try { amount = money.units(value); } catch (_) { throw new Error('套餐 USD 卡支付金额格式无效，最多 14 位整数和 8 位小数'); }
        if (amount <= 0n) throw new Error('套餐 USD 卡支付金额必须大于零，或留空暂停该套餐');
        entries.push([plan, money.decimal(amount)]);
    }
    return Object.fromEntries(entries);
}

function planPrice(cfg, planType) {
    try { return normalizePlanPrices(cfg?.orbitcard_plan_prices)[paymentPlan(planType)] || null; }
    catch (_) { return null; }
}

function normalizeDynamicPlans(input = []) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const out = [];
    for (const item of input) {
        if (!item || typeof item !== 'object') continue;
        const type = String(item.type || '').trim().toLowerCase();
        if (!isDynamicGptPlanType(type) || seen.has(type)) continue;
        seen.add(type);
        const name = String(item.name || type).trim().slice(0, 128) || type;
        const label = String(item.label || name).trim().slice(0, 128) || name;
        const category = item.category === 'credits' ? 'credits' : 'subscription';
        const badge = String(item.badge || (category === 'credits' ? 'CREDITS' : 'GPT')).trim().slice(0, 24) || 'GPT';
        out.push({ type, provider_type: type, name, label, category, badge });
        if (out.length >= 50) break;
    }
    return out;
}

function normalizeBaseUrl(raw, env = process.env) {
    const url = new URL(String(raw || DEFAULT_BASE_URL).trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) {
        throw new Error('Orbitcard Base URL 必须为 HTTPS 根域名，例如 https://orbitcard.cc');
    }
    // Never forward server-side Orbitcard API credentials to arbitrary or internal hosts.
    if (!isAllowedOrbitcardHost(url.hostname, env)) {
        throw new Error('Orbitcard Base URL 必须位于允许的域名白名单内（默认 orbitcard.cc，自定义域名请在服务端配置 ORBITCARD_ALLOWED_HOSTS）');
    }
    return url.origin;
}

function migrationValues(saved) {
    if (saved.gpt_api_protocol_version === PROTOCOL_VERSION) return {};
    const changes = { gpt_api_protocol_version: PROTOCOL_VERSION };
    if (saved.gpt_api_provider !== 'orbitcard') {
        // A credential for the retired service must never be forwarded to Orbitcard.
        Object.assign(changes, { gpt_api_enabled: '0', gpt_api_base_url: DEFAULT_BASE_URL });
    }
    return changes;
}

function prepareConfig(input, existing = {}, secretAvailable = false) {
    if (input.enabled != null && typeof input.enabled !== 'boolean') throw new Error('启用开关必须为布尔值');
    if (input.provider && input.provider !== 'orbitcard') throw new Error('第三方代充仅支持 Orbitcard HMAC V1');
    const cfg = {
        enabled: input.enabled == null ? Boolean(existing.enabled) : Boolean(input.enabled),
        base_url: normalizeBaseUrl(input.base_url || existing.base_url || DEFAULT_BASE_URL),
        api_key: String(process.env.ORBITCARD_API_KEY || '').trim(),
        orbitcard_max_fee: String(input.orbitcard_max_fee ?? existing.orbitcard_max_fee ?? '').trim(),
        orbitcard_product_code: String(input.orbitcard_product_code ?? existing.orbitcard_product_code ?? '').trim(),
        orbitcard_product_codes: openingChoices(Object.hasOwn(input, 'orbitcard_product_codes') ? input.orbitcard_product_codes
            : Object.hasOwn(input, 'orbitcard_product_code') ? (input.orbitcard_product_code ? [input.orbitcard_product_code] : [])
                : existing.orbitcard_product_codes ?? (existing.orbitcard_product_code ? [existing.orbitcard_product_code] : []), 'product'),
        orbitcard_bins: openingChoices(Object.hasOwn(input, 'orbitcard_bins') ? input.orbitcard_bins : existing.orbitcard_bins ?? [], 'bin'),
        orbitcard_max_initial_amount: String(input.orbitcard_max_initial_amount ?? existing.orbitcard_max_initial_amount ?? '').trim(),
        orbitcard_payment_regions: normalizePaymentRegions(input.orbitcard_payment_regions, existing.orbitcard_payment_regions),
        orbitcard_plan_prices: normalizePlanPrices(input.orbitcard_plan_prices, existing.orbitcard_plan_prices)
    };
    if (cfg.orbitcard_max_fee && !/^\d+(?:\.\d+)?$/.test(cfg.orbitcard_max_fee)) throw new Error('最高服务费必须为非负十进制金额');
    if (cfg.orbitcard_product_code.length > 128 || /[\x00-\x1f]/.test(cfg.orbitcard_product_code)) throw new Error('开卡产品代码无效');
    if (cfg.orbitcard_max_initial_amount && (!/^\d+(?:\.\d{1,2})?$/.test(cfg.orbitcard_max_initial_amount) || Number(cfg.orbitcard_max_initial_amount) <= 0 || Number(cfg.orbitcard_max_initial_amount) > 99999999)) throw new Error('单卡首充上限必须为正数，最多两位小数');
    if (cfg.enabled && (!cfg.api_key || !secretAvailable)) {
        throw new Error('启用 Orbitcard 前请在服务器环境变量配置 ORBITCARD_API_KEY 和 ORBITCARD_API_SECRET');
    }
    return cfg;
}

module.exports = { DEFAULT_BASE_URL, PROTOCOL_VERSION, RETIRED_CONFIG_KEYS, normalizeBaseUrl, migrationValues, prepareConfig,
    normalizePaymentRegions, paymentRegion, normalizePlanPrices, planPrice, normalizeDynamicPlans, openingChoices };
