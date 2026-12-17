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

function registerGeminiRoutes(app, { store, ensureStoreReady, geminiService, upstream, logs = null, authenticateAdmin, requireSecondaryAuth, mountPortalRoute = true }) {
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
            version: '2.10.0',
            extensionVersion: GEMINI_EXTENSION_VERSION,
            extensionDownloadUrl: cfg?.site_settings?.extensionDownloadUrl || DEFAULT_EXTENSION_DOWNLOAD_URL,
            changelog: '前后端全面对齐 /api/v1/* 协议：30 分钟会话位倒计时与续期、套餐升级能力展示、4 阶段实时进度、订单元数据与分场景自救指南、3DS/锁区交互倒计时、管理端筛选与上游账务面板'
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

    app.post('/api/admin/gemini/plans/sync', ...adminAuthMw, ...secondaryMw, handle(async (req, res) => {
        await ensureStoreReady();
        const result = await upstream.testConnection();
        if (!result.ok) {
            return res.status(400).json({ success: false, message: result.detail || result.error || '连接 Gemini 上游失败，无法同步套餐' });
        }
        const upstreamPlans = Array.isArray(result.plans) ? result.plans : [];
        if (!upstreamPlans.length) {
            return res.status(400).json({ success: false, message: '上游 /api/v1/plans 未返回有效套餐列表' });
        }
        const config = await store.saveGeminiConfig({
            synced_plans: upstreamPlans,
            plans_synced_at: new Date().toISOString()
        });
        return res.json({
            success: true,
            syncedCount: (config.synced_plans || []).length,
            plans_synced_at: config.plans_synced_at,
            plans: config.effective_plans || [],
            config,
            message: `已从上游同步 ${(config.synced_plans || []).length} 个 Gemini AI 套餐目录到本地`
        });
    }, 400));

    app.get('/api/admin/gemini/orders', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const [orders, fundings, stats] = await Promise.all([
            store.listGeminiOrders({
                status: req.query.status || '',
                query: req.query.q || '',
                limit: Number(req.query.limit) || 100
            }),
            typeof store.listGeminiFundings === 'function' ? store.listGeminiFundings(50) : [],
            typeof store.getGeminiStats === 'function' ? store.getGeminiStats() : null
        ]);
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            stats,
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
                creditsCharged: o.upstreamSnapshot?.creditsCharged ?? null,
                creditsRefunded: typeof o.upstreamSnapshot?.creditsRefunded === 'boolean' ? o.upstreamSnapshot.creditsRefunded : null,
                authMode: o.authMode,
                triedCardIds: o.triedCardIds
            })),
            fundings
        });
    }));

    app.get('/api/admin/gemini/cdks/:cdkCode/history', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const code = String(req.params.cdkCode || '').trim();
        if (!code) return res.status(400).json({ success: false, message: '请提供卡密' });
        const cdkRows = typeof store.listCdks === 'function' ? await store.listCdks('', 'gemini') : [];
        const cdk = cdkRows.find(item => String(item.code || '').toUpperCase() === code.toUpperCase()) || null;
        const attempts = typeof store.listGeminiOrdersByCdk === 'function'
            ? await store.listGeminiOrdersByCdk(cdk?.code || code, 30)
            : [];
        if (!cdk && !attempts.length) {
            return res.status(404).json({ success: false, message: '未找到该 Gemini 卡密或关联订单' });
        }
        const fundings = typeof store.listGeminiFundingsByOrders === 'function'
            ? await store.listGeminiFundingsByOrders(attempts.map(o => o.orderNo))
            : [];
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            cdk,
            attempts: attempts.map(o => ({
                ...geminiService.publicOrderView(o, { includeInternal: true }),
                upstreamOrderId: o.upstreamOrderId,
                upstreamStatus: o.upstreamStatus,
                orbitcardCardId: o.orbitcardCardId,
                fundingMode: o.fundingMode,
                fundingAmount: o.fundingAmount,
                paymentAmount: o.paymentAmount ?? o.upstreamSnapshot?.payment_amount ?? null,
                paymentCurrency: o.paymentCurrency || o.upstreamSnapshot?.payment_currency || null,
                creditsCharged: o.upstreamSnapshot?.creditsCharged ?? null,
                creditsRefunded: typeof o.upstreamSnapshot?.creditsRefunded === 'boolean' ? o.upstreamSnapshot.creditsRefunded : null,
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

    // Read-only Gemini diagnostics, readiness preflight, and unified order trace (never mutates cards/orders).
    app.post('/api/admin/gemini/diagnostics/interfaces', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const report = typeof upstream?.probeReadOnlyEndpoints === 'function'
            ? await upstream.probeReadOnlyEndpoints()
            : { ok: false, baseUrl: '', passed: 0, total: 0, results: [] };
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            checkedAt: new Date().toISOString(),
            ...report
        });
    }));

    app.post('/api/admin/gemini/diagnostics/preflight', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const cfg = await store.getGeminiConfig({ includeSecrets: false });
        const steps = [];
        const addStep = (step, state, message, detail = null, elapsed_ms = 0) => {
            steps.push({ step, state, message, ...(detail ? { detail } : {}), elapsed_ms });
        };

        // 1. Config & plan target prices
        const t1 = Date.now();
        const missingPrices = Object.entries(cfg.plan_prices || {}).filter(([, v]) => !Number.isFinite(Number(v)) || Number(v) <= 0).map(([k]) => k);
        const cfgOk = Boolean(cfg.enabled && cfg.upstream_api_key_configured && missingPrices.length === 0);
        addStep('config', cfgOk ? 'passed' : 'failed',
            cfgOk
                ? `Gemini 通道已开放 · 上游 ${cfg.upstream_url} · 补款模式 ${cfg.funding_mode}（6 个套餐金额已就绪）`
                : `${!cfg.enabled ? '通道未开放；' : ''}${!cfg.upstream_api_key_configured ? '未配置上游 API Key；' : ''}${missingPrices.length ? `缺少套餐金额：${missingPrices.join(',')}` : ''}`,
            { enabled: Boolean(cfg.enabled), upstream_url: cfg.upstream_url, funding_mode: cfg.funding_mode, funding_buffer_usd: cfg.funding_buffer_usd, min_topup_usd: cfg.min_topup_usd },
            Date.now() - t1);

        // 2. Upstream /api/v1/me & /api/v1/plans (read-only)
        const t2 = Date.now();
        let up = { ok: false, detail: '上游客户端不可用' };
        if (typeof upstream?.testConnection === 'function') {
            up = await upstream.testConnection();
        }
        const credits = Number(up.credits ?? 0);
        const upOk = Boolean(up.ok && credits > 0);
        addStep('upstream', upOk ? 'passed' : (up.ok ? 'waiting' : 'failed'),
            up.ok
                ? `上游连通正常：账号 ${up.user?.username || up.user?.email || '已认证'} · 剩余 ${up.credits ?? 0} 次 · 返回 ${(up.plans || []).length} 个套餐`
                : `上游连通失败：${up.detail || up.error || '连接错误'}`,
            up.ok ? { credits: up.credits ?? 0, totalSpentCredits: up.user?.totalSpentCredits ?? null, creditCostPerOrder: up.creditCostPerOrder ?? 1, refundOnFail: up.refundOnFail ?? true, planCount: (up.plans || []).length } : null,
            Date.now() - t2);

        // 3. Shared Orbitcard card pool local snapshot (read-only)
        const t3 = Date.now();
        let poolDetail = null;
        try {
            const gptCfg = typeof store.getGptApiConfig === 'function' ? await store.getGptApiConfig() : null;
            const rawCards = gptCfg?.base_url && typeof store.cardMethods === 'function'
                ? await store.cardMethods(gptCfg.base_url).listCards()
                : [];
            const present = rawCards.filter(c => !['DELETED', 'UNAVAILABLE'].includes(c.provider_status));
            const exhausted = present.filter(c => Number(c.successful_order_count || 0) >= 3);
            const disabled = present.filter(c => Number(c.successful_order_count || 0) < 3 && Boolean(c.disabled_at));
            const activeUsable = present.filter(c => c.provider_status === 'ACTIVE' && Number(c.successful_order_count || 0) < 3 && !c.disabled_at && !c.active_job);
            poolDetail = {
                present: present.length,
                usable: activeUsable.length,
                exhausted: exhausted.length,
                disabled: disabled.length,
                usableCards: activeUsable.map(c => ({ card_id: Number(c.card_id), last4: c.last4, balance: c.balance, used: Number(c.successful_order_count || 0) }))
            };
            addStep('card_pool', activeUsable.length > 0 ? 'passed' : 'waiting',
                `共享卡池快照：在线 ${present.length} 张（可用 ${activeUsable.length} 张 · 满 3 次停用 ${exhausted.length} 张 · 其他停用 ${disabled.length} 张）`,
                poolDetail, Date.now() - t3);
        } catch (err) {
            addStep('card_pool', 'failed', `共享卡池快照读取失败：${err.message}`, null, Date.now() - t3);
        }

        // 4. Regions, proxy & region-lock policy
        const t4 = Date.now();
        const enabledCountries = (cfg.countries || []).filter(c => c.enabled !== false);
        const routingOk = enabledCountries.length > 0;
        addStep('routing', routingOk ? 'passed' : 'failed',
            `已启用 ${enabledCountries.length} 个地区（${enabledCountries.map(c => c.code).join('/')}）· 锁区策略 ${cfg.region_lock_policy || 'confirm'} · 超时 ${cfg.region_confirm_timeout_sec ?? 600}s · 默认代理${cfg.default_proxy ? '已配置' : '未配置'}`,
            {
                enabledRegions: enabledCountries.map(c => c.code),
                allowedRegions: cfg.allowed_regions || [],
                regionLockPolicy: cfg.region_lock_policy || 'confirm',
                regionConfirmTimeoutSec: cfg.region_confirm_timeout_sec ?? 600,
                allowUserRegionConfirm: Boolean(cfg.allow_user_region_confirm),
                hasDefaultProxy: Boolean(cfg.default_proxy)
            },
            Date.now() - t4);

        const ready = steps.every(s => s.state === 'passed');
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            read_only: true,
            ready,
            checkedAt: new Date().toISOString(),
            steps
        });
    }));

    app.get('/api/admin/gemini/orders/:orderNo/trace', ...adminAuthMw, handle(async (req, res) => {
        await ensureStoreReady();
        const rawKey = String(req.params.orderNo || '').trim();
        const gemMatch = /^gem-(GM[A-Za-z0-9]+)(?:-\d+)?$/i.exec(rawKey);
        const orderNo = gemMatch ? gemMatch[1].toUpperCase() : rawKey.toUpperCase();
        const order = typeof store.getGeminiOrderByNo === 'function' ? await store.getGeminiOrderByNo(orderNo) : null;
        const entries = [];

        if (order) {
            const dbLogs = Array.isArray(order.logs) ? order.logs : [];
            for (const item of dbLogs) {
                const ts = Date.parse(item?.at || '') || Date.parse(order.createdAt || '') || Date.now();
                entries.push({
                    ts,
                    source: 'gemini',
                    level: item?.level || 'info',
                    event: item?.level === 'error' ? 'gemini_order_error' : item?.level === 'warn' ? 'gemini_order_warn' : 'gemini_order',
                    text: String(item?.message || ''),
                    data: { order_no: order.orderNo, stage: order.stage }
                });
            }
            if (typeof store.listGeminiFundingsByOrders === 'function') {
                const fundings = await store.listGeminiFundingsByOrders([order.orderNo]);
                for (const f of fundings) {
                    const ts = Date.parse(f.created_at || '') || Date.now();
                    entries.push({
                        ts,
                        source: 'gemini_funding',
                        level: ['failed', 'unknown'].includes(f.state) ? 'warn' : 'info',
                        event: 'gemini_card_funding',
                        text: `Gemini 独立补款 卡 ${f.card_id} · ${f.funding_mode} · ${f.amount} USD → ${f.state}`,
                        data: {
                            funding_key: f.funding_key,
                            card_id: f.card_id,
                            amount: f.amount,
                            target_balance: f.target_balance,
                            balance_before: f.balance_before,
                            balance_after: f.balance_after,
                            state: f.state,
                            provider_status: f.provider_status,
                            order_no_provider: f.order_no_provider,
                            message: f.message || ''
                        }
                    });
                }
            }
        }

        // Merge any persisted disk runtime-log task files (gem-<orderNo>-1/2 and <orderNo>)
        const diskKeys = [...new Set([rawKey, orderNo, `gem-${orderNo}-1`, `gem-${orderNo}-2`, order?.cardJobKey].filter(Boolean))];
        if (logs && typeof logs.readTask === 'function') {
            for (const dk of diskKeys) {
                try {
                    const read = await logs.readTask(dk, '0', '');
                    if (read?.exists && Array.isArray(read.entries)) {
                        for (const e of read.entries) {
                            entries.push({
                                ...e,
                                data: { ...(e.data || {}), trace_file_key: dk }
                            });
                        }
                    }
                } catch (_) { /* ignore missing disk task file */ }
            }
        }

        entries.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
        const view = order ? {
            ...geminiService.publicOrderView(order, { includeInternal: true }),
            upstreamOrderId: order.upstreamOrderId,
            upstreamStatus: order.upstreamStatus,
            orbitcardCardId: order.orbitcardCardId,
            fundingMode: order.fundingMode,
            fundingAmount: order.fundingAmount,
            paymentAmount: order.paymentAmount ?? order.upstreamSnapshot?.payment_amount ?? null,
            paymentCurrency: order.paymentCurrency || order.upstreamSnapshot?.payment_currency || null
        } : null;

        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            channel: 'gemini',
            trace_id: order?.orderNo || rawKey,
            exists: Boolean(order || entries.length),
            next_cursor: entries.length,
            has_more: false,
            revision: String(entries.length),
            order: view,
            entries
        });
    }));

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
