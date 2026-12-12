'use strict';

const path = require('node:path');
const express = require('express');
const { GEMINI_EXTENSION_VERSION, DEFAULT_EXTENSION_DOWNLOAD_URL } = require('../gemini/gemini-config');

const GEMINI_PUBLIC_DIR = path.resolve(__dirname, '..', '..', 'public', 'gemini');

function extractBearerToken(req) {
    const auth = String(req.headers.authorization || '').trim();
    const bearer = /^Bearer\s+([A-Za-z0-9_-]{43})$/i.exec(auth);
    if (bearer) return bearer[1];
    const headerTok = String(req.headers['x-session-token'] || '').trim();
    if (headerTok) return headerTok;
    const bodyTok = String(req.body?.sessionToken || '').trim();
    if (bodyTok) return bodyTok;
    return String(req.query?.sessionToken || '').trim();
}

function configuredGeminiHosts() {
    return String(process.env.GEMINI_HOSTS || 'gemini.yzwai.cc')
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
}

function requestHostname(req) {
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    return rawHost.replace(/:\d+$/, '');
}

function primaryGeminiHost() {
    return configuredGeminiHosts()[0] || 'gemini.yzwai.cc';
}

function isGeminiHost(req) {
    return configuredGeminiHosts().includes(requestHostname(req));
}

function isLocalDebugHost(req) {
    const hostname = requestHostname(req);
    return !hostname || hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

function handleGeminiPortalPage(req, res, next) {
    const queryIdx = String(req.originalUrl || '').indexOf('?');
    const qs = queryIdx >= 0 ? String(req.originalUrl).slice(queryIdx) : '';
    if (req.path === '/') {
        if (!isGeminiHost(req)) return next();
        res.setHeader('Cache-Control', 'no-cache');
        return res.sendFile(path.join(GEMINI_PUBLIC_DIR, 'index.html'));
    }
    if (isGeminiHost(req)) {
        return res.redirect(301, `/${qs}`);
    }
    if (!isLocalDebugHost(req)) {
        return res.redirect(301, `https://${primaryGeminiHost()}/${qs}`);
    }
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(GEMINI_PUBLIC_DIR, 'index.html'));
}

function registerGeminiRoutes(app, { store, ensureStoreReady, geminiService, upstream, authenticateAdmin, requireSecondaryAuth, mountPortalRoute = true }) {
    function handle(action, errorStatus = 500) {
        return async (req, res, next) => {
            try { return await action(req, res); }
            catch (error) {
                if (res.headersSent) return next(error);
                const status = typeof errorStatus === 'function' ? errorStatus(error) : errorStatus;
                return res.status(status).json({ ok: false, success: false, message: error.message || '请求失败' });
            }
        };
    }

    // 1. Static Gemini portal assets (Kawaii Cat UI)
    app.use('/assets', (req, res, next) => {
        // Serve Gemini portal /assets/* (portal.css, portal.js, cats/*, Hajimi.zip) for gemini.yzwai.cc.
        return express.static(path.join(GEMINI_PUBLIC_DIR, 'assets'), { maxAge: '1h' })(req, res, next);
    });

    // Host-based root routing for gemini.yzwai.cc; redirect /gemini & /redeem to https://gemini.yzwai.cc/.
    if (mountPortalRoute) {
        app.get(['/', '/gemini', '/redeem'], handleGeminiPortalPage);
    }

    // 2. Public Gemini Redemption API (exact contract expected by public/gemini/assets/portal.js)
    app.get('/health', (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ ok: true });
    });

    app.get('/api/public/config', handle(async (req, res) => {
        await ensureStoreReady();
        const cfg = await store.getGeminiConfig();
        res.set('Cache-Control', 'no-store');
        res.json(geminiService.publicConfigPayload(cfg));
    }));

    app.get('/api/public/extension/version', handle(async (req, res) => {
        await ensureStoreReady();
        const cfg = await store.getGeminiConfig();
        const downloadUrl = cfg?.site_settings?.extensionDownloadUrl || DEFAULT_EXTENSION_DOWNLOAD_URL;
        res.set('Cache-Control', 'no-store');
        res.json({
            ok: true,
            version: GEMINI_EXTENSION_VERSION,
            downloadUrl,
            description: 'Hajimi 专属版（同源安全推送 + 无痕模式隔离）'
        });
    }));

    app.get('/api/public/cdk-portal/version', handle(async (req, res) => {
        await ensureStoreReady();
        const cfg = await store.getGeminiConfig();
        res.set('Cache-Control', 'no-store');
        res.json({
            ok: true,
            version: '2.6.0',
            extensionVersion: GEMINI_EXTENSION_VERSION,
            extensionDownloadUrl: cfg?.site_settings?.extensionDownloadUrl || DEFAULT_EXTENSION_DOWNLOAD_URL,
            changelog: '支持 API v1 全部 6 个 AI 套餐、同源插件推送、3DS 在线验证、锁区交互确认与年付/Ultra 升级'
        });
    }));

    // Same-origin session relay for Hajimi extension so the browser only talks to this redemption portal.
    app.post('/api/session/:sessionId', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.pushExtensionSession({
            sessionId: req.params.sessionId,
            sessionToken: extractBearerToken(req),
            email: req.body?.email,
            cookies: req.body?.cookies,
            userAgent: req.body?.userAgent,
            accountCount: req.body?.accountCount,
            authuser: req.body?.authuser,
            gaia: req.body?.gaia
        });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) return res.status(result.status || 400).json(result);
        return res.json(result);
    }));

    app.get('/api/session/:sessionId', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.probeExtensionSession({
            sessionId: req.params.sessionId,
            sessionToken: extractBearerToken(req)
        });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) return res.status(result.status || 400).json(result);
        return res.json(result);
    }));

    app.post('/api/public/cdk/verify', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.verifyCdk(req.body?.code || req.body?.cdk || '');
        if (!result.ok) {
            const status = result.error === 'MAINTENANCE' ? 503 : result.error === 'CDK_NOT_FOUND' ? 404 : 400;
            return res.status(status).json(result);
        }
        return res.json(result);
    }));

    app.post('/api/public/session/slot', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.createRedeemSlot({
            cdkCode: req.body?.cdkCode || req.body?.code,
            countryCode: req.body?.countryCode
        });
        if (!result.ok) return res.status(400).json(result);
        return res.json(result);
    }));

    app.post('/api/public/session/:slotId/cookies', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.uploadManualCookies({
            slotId: req.params.slotId,
            email: req.body?.email,
            cookiesInput: req.body?.cookies ?? req.body?.rawCookies ?? ''
        });
        if (!result.ok) return res.status(400).json(result);
        return res.json(result);
    }));

    app.get('/api/public/session/:slotId', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.getSlotStatus(req.params.slotId);
        if (!result.ok) return res.status(result.error === 'SLOT_NOT_FOUND' ? 404 : 400).json(result);
        return res.json(result);
    }));

    app.post('/api/public/redeem', handle(async (req, res) => {
        await ensureStoreReady();
        const hasUseExisting = Object.hasOwn(req.body || {}, 'useExistingCard');
        const result = await geminiService.submitRedemption({
            cdkCode: req.body?.cdkCode || req.body?.code,
            slotId: req.body?.slotId,
            countryCode: req.body?.countryCode,
            orderMode: req.body?.orderMode,
            ...(hasUseExisting ? { useExistingCard: Boolean(req.body.useExistingCard) } : {}),
            cardLast4: req.body?.cardLast4,
            googlePassword: req.body?.googlePassword,
            totpSecret: req.body?.totpSecret
        });
        if (!result.ok) return res.status(result.error === 'MAINTENANCE' ? 503 : 400).json(result);
        return res.json(result);
    }));

    app.get('/api/public/orders/lookup', handle(async (req, res) => {
        await ensureStoreReady();
        const q = req.query.q || req.query.orderNo || req.query.cdk || '';
        const result = await geminiService.lookupOrder(q, { cdk: req.query.cdk || '' });
        if (!result.ok) return res.status(result.error === 'NOT_FOUND' ? 404 : 400).json(result);
        return res.json(result);
    }));

    app.post('/api/public/orders/:orderNo/retry-card', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.continueCardRetry(req.params.orderNo, { cdk: req.body?.cdk || req.body?.cdkCode || '' });
        if (!result.ok) {
            const status = result.error === 'ORDER_NOT_FOUND' ? 404 : result.error === 'RETRY_IN_PROGRESS' ? 409 : 400;
            return res.status(status).json(result);
        }
        return res.json(result);
    }));

    app.get('/api/public/orders/:orderNo/3ds', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.getThreeDsState(req.params.orderNo, { cdk: req.query.cdk || '' });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) return res.status(result.status || 400).json(result);
        return res.json(result);
    }));

    app.get('/api/public/orders/:orderNo/3ds/screenshot', handle(async (req, res) => {
        await ensureStoreReady();
        const format = String(req.query.format || '').toLowerCase() === 'base64' ? 'base64' : 'binary';
        const result = await geminiService.getThreeDsScreenshot(req.params.orderNo, { cdk: req.query.cdk || '', format });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) return res.status(result.status || 404).json(result);
        if (format === 'binary' && result.buffer) {
            res.type(result.mimeType || 'image/png');
            return res.send(result.buffer);
        }
        return res.json(result);
    }));

    app.post('/api/public/orders/:orderNo/3ds/action', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.submitThreeDsAction(req.params.orderNo, {
            cdk: req.body?.cdk || req.body?.cdkCode || '',
            action: req.body?.action,
            code: req.body?.code,
            label: req.body?.label,
            x: req.body?.x,
            y: req.body?.y
        });
        if (!result.ok) return res.status(result.status || 400).json(result);
        return res.json(result);
    }));

    app.get('/api/public/orders/:orderNo/region-confirm', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.getRegionConfirmState(req.params.orderNo, { cdk: req.query.cdk || '' });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) return res.status(result.status || 400).json(result);
        return res.json(result);
    }));

    app.post('/api/public/orders/:orderNo/region-confirm', handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.submitRegionConfirmAction(req.params.orderNo, {
            cdk: req.body?.cdk || req.body?.cdkCode || '',
            action: req.body?.action,
            confirmRegion: req.body?.confirmRegion
        });
        if (!result.ok) return res.status(result.status || 400).json(result);
        return res.json(result);
    }));

    // 3. Admin Gemini Management API (protected by Pay-gpt-Orbit authenticateAdmin + requireSecondaryAuth)
    const adminAuthMw = authenticateAdmin ? [authenticateAdmin] : [];
    const secondaryMw = requireSecondaryAuth ? [requireSecondaryAuth] : [];

    app.get('/api/admin/gemini/config', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const config = await store.getGeminiConfig({ includeSecrets: false });
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, config });
    }));

    app.post('/api/admin/gemini/config', ...adminAuthMw, ...secondaryMw, handle(async (req, res) => {
        await ensureStoreReady();
        const config = await store.saveGeminiConfig(req.body || {});
        res.json({ success: true, config, message: 'Gemini 订阅与独立补款配置已保存' });
    }, 400));

    app.post('/api/admin/gemini/test-upstream', ...adminAuthMw, ...secondaryMw, handle(async (req, res) => {
        await ensureStoreReady();
        const override = {};
        if (typeof req.body?.upstream_url === 'string' && req.body.upstream_url.trim()) {
            override.upstream_url = req.body.upstream_url.trim();
        }
        if (typeof req.body?.upstream_api_key === 'string' && req.body.upstream_api_key.trim()) {
            override.upstream_api_key = req.body.upstream_api_key.trim();
        }
        const result = await upstream.testConnection(override);
        if (!result.ok) {
            return res.status(400).json({ success: false, message: result.detail || result.error || 'Gemini 上游连接失败' });
        }
        return res.json({
            success: true,
            message: `连接成功：账号 ${result.user?.username || result.user?.email || '已认证'}，剩余次数 ${result.credits ?? '—'}`,
            ...result
        });
    }, 400));

    app.get('/api/admin/gemini/orders', ...adminAuthMw, ...secondaryMw, handle(async (req, res) => {
        await ensureStoreReady();
        const orders = await store.listGeminiOrders({
            status: req.query.status || '',
            query: req.query.q || '',
            limit: Number(req.query.limit) || 100
        });
        const fundings = typeof store.listGeminiFundings === 'function' ? await store.listGeminiFundings(50) : [];
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            orders: orders.map(o => ({
                ...geminiService.publicOrderView(o, { includeInternal: true }),
                upstreamOrderId: o.upstreamOrderId,
                upstreamStatus: o.upstreamStatus,
                orbitcardCardId: o.orbitcardCardId,
                fundingMode: o.fundingMode,
                fundingKey: o.fundingKey,
                fundingAmount: o.fundingAmount,
                paymentAmount: o.paymentAmount ?? o.upstreamSnapshot?.payment_amount ?? null,
                paymentCurrency: o.paymentCurrency || o.upstreamSnapshot?.payment_currency || null,
                authMode: o.authMode,
                triedCardIds: o.triedCardIds
            })),
            fundings
        });
    }));

    app.post('/api/admin/gemini/orders/:orderNo/sync', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const order = await geminiService.syncOrderStatus(req.params.orderNo);
        if (!order) return res.status(404).json({ success: false, message: 'Gemini 订单不存在' });
        res.json({ success: true, order: geminiService.publicOrderView(order, { includeInternal: true }), message: '已同步最新状态' });
    }));

    app.get('/api/admin/gemini/orders/:orderNo/3ds', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.getThreeDsState(req.params.orderNo, { isAdmin: true });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) return res.status(result.status || 400).json({ success: false, ...result });
        return res.json({ success: true, ...result });
    }));

    app.get('/api/admin/gemini/orders/:orderNo/3ds/screenshot', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const format = String(req.query.format || 'base64').toLowerCase() === 'binary' ? 'binary' : 'base64';
        const result = await geminiService.getThreeDsScreenshot(req.params.orderNo, { isAdmin: true, format });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) return res.status(result.status || 404).json({ success: false, ...result });
        if (format === 'binary' && result.buffer) {
            res.type(result.mimeType || 'image/png');
            return res.send(result.buffer);
        }
        return res.json({ success: true, ...result });
    }));

    app.post('/api/admin/gemini/orders/:orderNo/3ds/action', ...adminAuthMw, ...secondaryMw, handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.submitThreeDsAction(req.params.orderNo, {
            isAdmin: true,
            action: req.body?.action,
            code: req.body?.code,
            label: req.body?.label,
            x: req.body?.x,
            y: req.body?.y
        });
        if (!result.ok) return res.status(result.status || 400).json({ success: false, ...result });
        return res.json({ success: true, ...result, message: '3DS 操作已提交' });
    }));

    app.get('/api/admin/gemini/orders/:orderNo/region-confirm', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.getRegionConfirmState(req.params.orderNo, { isAdmin: true });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) return res.status(result.status || 400).json({ success: false, ...result });
        return res.json({ success: true, ...result });
    }));

    app.post('/api/admin/gemini/orders/:orderNo/region-confirm', ...adminAuthMw, ...secondaryMw, handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.submitRegionConfirmAction(req.params.orderNo, {
            isAdmin: true,
            action: req.body?.action,
            confirmRegion: req.body?.confirmRegion
        });
        if (!result.ok) return res.status(result.status || 400).json({ success: false, ...result });
        const message = result.action === 'continue'
            ? `已确认按锁定地区 ${result.confirmRegion || result.lockedRegion || ''} 继续执行付款`
            : '已拒绝锁区订单并请求取消';
        return res.json({ success: true, ...result, message });
    }));

    app.post('/api/admin/gemini/orders/:orderNo/cancel', ...adminAuthMw, ...secondaryMw, handle(async (req, res) => {
        await ensureStoreReady();
        const result = await geminiService.cancelOrder(req.params.orderNo);
        if (!result.ok) return res.status(400).json({ success: false, message: result.message });
        res.json({ success: true, order: result.order, message: '订单已取消' });
    }));

    app.post('/api/admin/gemini/orders/:orderNo/release-cdk', ...adminAuthMw, ...secondaryMw, handle(async (req, res) => {
        await ensureStoreReady();
        const order = await geminiService.releaseCdk(req.params.orderNo);
        res.json({ success: true, order: geminiService.publicOrderView(order, { includeInternal: true }), message: '已退回 CDK 为未使用状态' });
    }, 400));

    // Manual reconciliation of a Gemini top-up whose result Orbitcard never confirmed
    // (no provider order number). Until resolved, the card stays out of both payment paths.
    app.post('/api/admin/gemini/fundings/:fundingKey/resolve', ...adminAuthMw, ...secondaryMw, handle(async (req, res) => {
        await ensureStoreReady();
        const funding = await store.resolveGeminiFunding(req.params.fundingKey, {
            state: req.body?.state, reason: req.body?.reason, adminEmail: req.admin?.email || ''
        });
        res.json({ success: true, funding, message: '补款核对结果已保存，后台会据此释放订单占用' });
    }, 400));
}

module.exports = { registerGeminiRoutes, isGeminiHost, handleGeminiPortalPage, GEMINI_PUBLIC_DIR };
