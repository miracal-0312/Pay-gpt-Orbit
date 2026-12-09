'use strict';

const { normalizeUpstreamUrl } = require('./gemini-config');

// HTTP client for https://gemini.vpss.eu.cc/api/v1/*
// Never logs card numbers, CVV, cookies, or Bearer tokens.
function createGeminiUpstreamClient({ getConfig, fetchImpl = globalThis.fetch, allowLocal = false }) {
    async function resolveCfg(override = {}) {
        const saved = await getConfig({ includeSecrets: true });
        const rawUrl = override.upstream_url || saved.upstream_url;
        const baseUrl = normalizeUpstreamUrl(rawUrl, { allowLocal, enforceAllowlist: Boolean(override.upstream_url) });
        const overrideKey = typeof override.upstream_api_key === 'string' ? override.upstream_api_key.trim() : '';
        // The saved key is only ever sent to the saved upstream; testing another address needs its own key.
        if (!overrideKey && override.upstream_url && baseUrl !== normalizeUpstreamUrl(saved.upstream_url, { allowLocal })) {
            throw new Error('测试新的上游地址时请同时填写该地址的 API Key；已保存的 Key 只会发送到已保存的地址');
        }
        const apiKey = overrideKey || saved.upstream_api_key;
        return { baseUrl, apiKey };
    }

    async function request(pathname, { method = 'GET', body = null, timeoutMs = 25000, override = {} } = {}) {
        let cfg;
        try {
            cfg = await resolveCfg(override);
        } catch (error) {
            return { ok: false, status: 400, error: 'INVALID_UPSTREAM_CONFIG', detail: error.message };
        }
        if (!cfg.apiKey) {
            return { ok: false, status: 401, error: 'UPSTREAM_KEY_MISSING', detail: '尚未配置 Gemini 上游 API Key' };
        }
        const headers = {
            Accept: 'application/json',
            Authorization: `Bearer ${cfg.apiKey}`,
            'X-API-Key': cfg.apiKey
        };
        if (body !== null) headers['Content-Type'] = 'application/json';
        const url = `${cfg.baseUrl}${pathname}`;
        let res;
        try {
            res = await fetchImpl(url, {
                method,
                headers,
                body: body !== null ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(timeoutMs),
                redirect: 'manual'
            });
        } catch (error) {
            return {
                ok: false,
                status: 0,
                error: 'UPSTREAM_UNREACHABLE',
                detail: `无法连接 Gemini 上游接口 (${cfg.baseUrl}): ${error?.message || 'network_error'}`
            };
        }
        const text = await res.text();
        let data = {};
        try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { raw: text.slice(0, 300) }; }
        if (!res.ok) {
            return {
                ok: false,
                status: res.status,
                error: data?.error || `HTTP_${res.status}`,
                detail: data?.detail || data?.message || (Array.isArray(data?.errors) ? data.errors.join(', ') : `上游返回 HTTP ${res.status}`),
                data
            };
        }
        return { ok: true, status: res.status, data };
    }

    async function testConnection(override = {}) {
        const me = await request('/api/v1/me', { override, timeoutMs: 10000 });
        if (!me.ok) return me;
        const plansRes = await request('/api/v1/plans', { override, timeoutMs: 10000 });
        const cfg = await resolveCfg(override);
        return {
            ok: true,
            baseUrl: cfg.baseUrl,
            user: me.data?.user || null,
            credits: me.data?.user?.credits ?? null,
            creditCostPerOrder: me.data?.creditCostPerOrder ?? 1,
            refundOnFail: me.data?.refundOnFail ?? true,
            plans: plansRes.ok ? (plansRes.data?.plans || []) : []
        };
    }

    async function createSessionSlot() {
        const r = await request('/api/v1/sessions/slot', { method: 'POST', timeoutMs: 15000 });
        if (!r.ok) return r;
        return {
            ok: true,
            sessionId: r.data.sessionId,
            sessionToken: r.data.sessionToken,
            pushUrl: r.data.pushUrl,
            expiresAt: r.data.expiresAt
        };
    }

    async function pushSessionCookies({ sessionId, sessionToken, email, cookies, userAgent }) {
        const r = await request(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'POST',
            body: {
                sessionToken,
                email,
                cookies,
                ...(userAgent ? { userAgent } : {})
            },
            timeoutMs: 20000
        });
        if (!r.ok) return r;
        return { ok: true, session: r.data.session };
    }

    async function getSessionStatus({ sessionId, sessionToken }) {
        const r = await request(`/api/v1/sessions/${encodeURIComponent(sessionId)}?sessionToken=${encodeURIComponent(sessionToken)}`, {
            timeoutMs: 15000
        });
        if (!r.ok) return r;
        return { ok: true, session: r.data.session };
    }

    async function createOrder({ planId, countryCode, allowedRegions, sessionId, sessionToken, cardPayload, proxy }) {
        const body = {
            plan: planId,
            region: countryCode,
            ...(Array.isArray(allowedRegions) && allowedRegions.length ? { allowedRegions } : {}),
            sessionId,
            sessionToken,
            card: cardPayload,
            ...(proxy ? { proxy } : {})
        };
        const r = await request('/api/v1/orders', { method: 'POST', body, timeoutMs: 30000 });
        if (!r.ok) return r;
        return {
            ok: true,
            orderId: r.data?.order?.id,
            orderToken: r.data?.token || null,
            order: r.data?.order,
            remainingCredits: r.data?.credits ?? null
        };
    }

    async function getOrderStatus(upstreamOrderId) {
        const r = await request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}`, { timeoutMs: 15000 });
        if (!r.ok) return r;
        return { ok: true, order: r.data?.order };
    }

    async function cancelOrder(upstreamOrderId) {
        const r = await request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/cancel`, { method: 'POST', timeoutMs: 15000 });
        if (!r.ok) return r;
        return { ok: true, order: r.data?.order };
    }

    return {
        testConnection,
        createSessionSlot,
        pushSessionCookies,
        getSessionStatus,
        createOrder,
        getOrderStatus,
        cancelOrder
    };
}

module.exports = { createGeminiUpstreamClient };
