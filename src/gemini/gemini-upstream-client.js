'use strict';

const { normalizeUpstreamUrl } = require('./gemini-config');

// HTTP client for https://gemini.vpss.eu.cc/api/v1/*
// Never logs card numbers, CVV, cookies, passwords, TOTP secrets, or Bearer tokens.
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

    async function request(pathname, { method = 'GET', body = null, extraHeaders = null, timeoutMs = 25000, override = {}, binary = false } = {}) {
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
            Accept: binary ? 'image/png, application/json' : 'application/json',
            Authorization: `Bearer ${cfg.apiKey}`,
            'X-API-Key': cfg.apiKey,
            ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {})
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

        if (binary && res.ok) {
            const contentType = String(res.headers?.get?.('content-type') || 'image/png');
            if (!contentType.includes('application/json')) {
                const buf = Buffer.from(await res.arrayBuffer());
                return { ok: true, status: res.status, contentType, buffer: buf };
            }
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
        const plans = plansRes.ok
            ? (Array.isArray(plansRes.data) ? plansRes.data : (plansRes.data?.plans || []))
            : [];
        return {
            ok: true,
            baseUrl: cfg.baseUrl,
            user: me.data?.user || null,
            credits: me.data?.user?.credits ?? null,
            creditCostPerOrder: me.data?.creditCostPerOrder ?? 1,
            refundOnFail: me.data?.refundOnFail ?? true,
            plans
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

    async function pushSessionCookies({ sessionId, sessionToken, email, cookies, userAgent, accountCount, authuser, gaia }) {
        const body = {
            sessionToken,
            email,
            cookies,
            ...(userAgent ? { userAgent } : {}),
            ...(Number.isInteger(accountCount) && accountCount > 0 ? { accountCount } : {}),
            ...(Number.isInteger(authuser) && authuser >= 0 ? { authuser } : {}),
            ...(typeof gaia === 'string' && gaia.trim() ? { gaia: gaia.trim() } : {})
        };
        const r = await request(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'POST',
            extraHeaders: sessionToken ? { 'X-Session-Token': sessionToken } : null,
            body,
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

    async function createOrder({
        planId,
        orderMode = 'new',
        useExistingCard = false,
        cardLast4 = '',
        countryCode = '',
        regionLockPolicy = '',
        regionConfirmTimeoutSec = null,
        allowedRegions,
        sessionId,
        sessionToken,
        cardPayload = null,
        proxy = '',
        googlePassword = '',
        totpSecret = ''
    }) {
        const body = {
            plan: planId,
            ...(orderMode ? { orderMode } : {}),
            ...(useExistingCard ? { useExistingCard: true } : {}),
            ...(useExistingCard && cardLast4 ? { cardLast4 } : {}),
            ...(countryCode ? { region: countryCode } : {}),
            ...(regionLockPolicy ? { regionLockPolicy } : {}),
            ...(Number.isInteger(regionConfirmTimeoutSec) ? { regionConfirmTimeoutSec } : {}),
            ...(Array.isArray(allowedRegions) && allowedRegions.length ? { allowedRegions } : {}),
            sessionId,
            sessionToken,
            ...(!useExistingCard && cardPayload ? { card: cardPayload } : {}),
            ...(proxy ? { proxy } : {}),
            ...(googlePassword ? { googlePassword } : {}),
            ...(totpSecret ? { totpSecret } : {})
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

    async function listOrders({ status = '', limit = 50 } = {}) {
        const params = new URLSearchParams();
        if (status && String(status).trim()) params.set('status', String(status).trim());
        const lim = Number(limit);
        if (Number.isInteger(lim) && lim > 0) params.set('limit', String(Math.min(lim, 200)));
        const qs = params.toString();
        const r = await request(`/api/v1/orders${qs ? `?${qs}` : ''}`, { timeoutMs: 15000 });
        if (!r.ok) return r;
        const orders = Array.isArray(r.data) ? r.data : (Array.isArray(r.data?.orders) ? r.data.orders : []);
        return { ok: true, orders };
    }

    async function cancelOrder(upstreamOrderId) {
        const r = await request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/cancel`, { method: 'POST', timeoutMs: 15000 });
        if (!r.ok) return r;
        return { ok: true, order: r.data?.order };
    }

    async function getOrderThreeDs(upstreamOrderId) {
        const r = await request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/3ds`, { timeoutMs: 15000 });
        if (!r.ok) return r;
        return {
            ok: true,
            status: r.data?.status || null,
            threeDs: r.data?.threeDs || r.data?.order?.threeDs || r.data
        };
    }

    async function getOrderThreeDsScreenshot(upstreamOrderId, { format = 'base64' } = {}) {
        const isBase64 = format === 'base64';
        const qs = isBase64 ? '?format=base64' : '';
        const r = await request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/3ds/screenshot${qs}`, {
            timeoutMs: 15000,
            binary: !isBase64
        });
        if (!r.ok) return r;
        if (!isBase64 && r.buffer) {
            return { ok: true, mimeType: r.contentType || 'image/png', buffer: r.buffer };
        }
        return {
            ok: true,
            mimeType: r.data?.mimeType || 'image/png',
            screenshotVersion: r.data?.screenshotVersion ?? null,
            dataUrl: r.data?.dataUrl || ''
        };
    }

    async function submitOrderThreeDsAction(upstreamOrderId, payload) {
        const r = await request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/3ds/action`, {
            method: 'POST',
            body: payload,
            timeoutMs: 20000
        });
        if (!r.ok) return r;
        return {
            ok: true,
            actionId: r.data?.actionId || null,
            action: r.data?.action || payload?.action || null,
            threeDs: r.data?.threeDs || null
        };
    }

    async function getOrderRegionConfirm(upstreamOrderId) {
        const r = await request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/region-confirm`, { timeoutMs: 15000 });
        if (!r.ok) return r;
        return {
            ok: true,
            orderId: r.data?.orderId || upstreamOrderId,
            status: r.data?.status || null,
            lockedRegion: r.data?.lockedRegion || r.data?.regionConfirm?.lockedRegion || null,
            regionConfirm: r.data?.regionConfirm || null
        };
    }

    async function submitOrderRegionConfirm(upstreamOrderId, payload) {
        const r = await request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/region-confirm`, {
            method: 'POST',
            body: payload,
            timeoutMs: 20000
        });
        if (!r.ok) return r;
        return {
            ok: true,
            actionId: r.data?.actionId || null,
            action: r.data?.action || payload?.action || null,
            confirmRegion: r.data?.confirmRegion || null,
            lockedRegion: r.data?.lockedRegion || null,
            regionConfirm: r.data?.regionConfirm || null
        };
    }

    async function probeReadOnlyEndpoints() {
        const checks = [
            { id: 'health', method: 'GET', path: '/health', label: '上游存活探针' },
            { id: 'me', method: 'GET', path: '/api/v1/me', label: '账号信息与剩余次数' },
            { id: 'plans', method: 'GET', path: '/api/v1/plans', label: '可用 AI 订阅套餐目录' },
            { id: 'orders', method: 'GET', path: '/api/v1/orders?limit=5', label: '上游最近订单列表' },
            { id: 'ext_version', method: 'GET', path: '/api/public/extension/version', label: '浏览器扩展版本查询' },
            { id: 'portal_version', method: 'GET', path: '/api/public/cdk-portal/version', label: 'CDK 兑换站版本查询' }
        ];
        let baseUrl = '';
        try { baseUrl = (await resolveCfg()).baseUrl; } catch (_) { baseUrl = ''; }
        const results = [];
        for (const item of checks) {
            const started = Date.now();
            const r = await request(item.path, { method: item.method, timeoutMs: 10000 });
            const elapsed_ms = Date.now() - started;
            let summary = '';
            if (r.ok) {
                if (item.id === 'health') summary = r.data?.ok ? '服务在线 (ok: true)' : '已响应';
                else if (item.id === 'me') summary = `账号 ${r.data?.user?.username || r.data?.user?.email || '已认证'} · 剩余 ${r.data?.user?.credits ?? '—'} 次 · 失败退次 ${r.data?.refundOnFail !== false ? '开启' : '关闭'}`;
                else if (item.id === 'plans') {
                    const list = Array.isArray(r.data) ? r.data : (r.data?.plans || []);
                    summary = `返回 ${list.length} 个 AI 套餐（${list.map(p => p.id || p.name).slice(0, 6).join('、')}）`;
                } else if (item.id === 'orders') {
                    const list = Array.isArray(r.data) ? r.data : (r.data?.orders || []);
                    summary = `最近 ${list.length} 笔上游订单可读`;
                } else if (item.id === 'ext_version') summary = `推荐扩展版本 v${r.data?.version || '—'}`;
                else if (item.id === 'portal_version') summary = `门户版本 v${r.data?.version || '—'}`;
            } else {
                summary = `${r.error || 'FAILED'}${r.detail ? `：${String(r.detail).slice(0, 140)}` : ''}`;
            }
            results.push({
                id: item.id,
                label: item.label,
                method: item.method,
                path: item.path,
                mode: 'read_only',
                ok: Boolean(r.ok),
                status: r.status ?? null,
                elapsed_ms,
                summary
            });
        }
        return {
            ok: results.every(x => x.ok),
            baseUrl,
            passed: results.filter(x => x.ok).length,
            total: results.length,
            results
        };
    }

    return {
        testConnection,
        probeReadOnlyEndpoints,
        createSessionSlot,
        pushSessionCookies,
        getSessionStatus,
        createOrder,
        getOrderStatus,
        listOrders,
        cancelOrder,
        getOrderThreeDs,
        getOrderThreeDsScreenshot,
        submitOrderThreeDsAction,
        getOrderRegionConfirm,
        submitOrderRegionConfirm
    };
}

module.exports = { createGeminiUpstreamClient };
