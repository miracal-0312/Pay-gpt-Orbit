// Retained admin login, 2FA, CDK and Orbitcard management routes.
'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ADMIN_HTML_PATH = path.resolve(__dirname, '..', '..', 'public', 'admin.html');
const ADMIN_HTML_TEMPLATE = fs.readFileSync(ADMIN_HTML_PATH, 'utf8');
function escapeHtmlAttribute(value) {
    return String(value ?? '').replace(/[&"<>]/g, ch => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[ch]));
}
const adminAuth = require('./admin-auth');
const gptApi = require('../orbitcard/orbitcard-client');
const runtimeLog = require('../logging/runtime-log');
const { buildAdminLoginUrl, buildAdminPanelUrl } = require('./admin-paths');
const { GEMINI_PLANS, isGeminiPlanType, isSupportedCdkPlanType, isDynamicGptPlanType, normalizePlanType, listSupportedCatalogPlans } = require('../config/plan-registry');
const { normalizeBaseUrl } = require('../config/orbitcard-config');
const { notifyAdminSecurityEvent, sendTelegramLoginCode, sendTelegramTest } = require('../integrations/telegram-notify');
function handle(action, errorStatus = 500) {
    return async (req, res, next) => {
        try { return await action(req, res); }
        catch (error) {
            if (res.headersSent) return next(error);
            res.status(typeof errorStatus === 'function' ? errorStatus(error) : errorStatus)
                .json({ success: false, message: error.message });
        }
    };
}
module.exports = function registerAdmin(app, { store, ensureStoreReady, getTotalActiveJobs, cardService, manualService, emailNotifications, priceSyncService = null }) {
    let cachedAdminPaths = null;
    const { ADMIN_REFRESH_AFTER_MS, issueAdminToken, verifyAdminToken } = adminAuth;
    const requireSecondaryAuth = adminAuth.createRequireSecondaryAuth(store, ensureStoreReady);
    const CDK_PREFIX = 'YZW-', CDK_RANDOM_LENGTH = 12, CDK_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
async function getCachedAdminPaths() {
    if (cachedAdminPaths) {
        return cachedAdminPaths;
    }
    await ensureStoreReady();
    cachedAdminPaths = await store.getAdminPaths();
    return cachedAdminPaths;
}

function normalizeRequestPathname(pathname) {
    return String(pathname || '/').replace(/\/+$/, '') || '/';
}

async function attachAdminPaths(payload) {
    const paths = await getCachedAdminPaths();
    return {
        ...payload,
        loginPath: buildAdminLoginUrl(paths),
        panelPath: buildAdminPanelUrl(paths)
    };
}

async function logAdminSecurityEvent(event, meta = {}) {
    try {
        await ensureStoreReady();
        await store.insertAdminLoginLog({
            event,
            adminEmail: meta.email || '',
            ip: meta.ip || '',
            userAgent: meta.userAgent || '',
            fingerprint: meta.fingerprint || '',
            detail: meta.detail || ''
        });
    } catch (error) {
        console.warn(`[AdminAuth] 登录日志写入失败: ${error.message}`);
    }
}

function fireAdminSecurityNotification(event, payload = {}) {
    notifyAdminSecurityEvent(store, event, payload).catch((error) => {
        console.warn(`[AdminAuth] Telegram 通知失败: ${error.message}`);
    });
}

async function finishLogin(authConfig, clientMeta, method) {
    const passwordOnly = method === 'password_only';
    const { token, payload } = issueAdminToken(authConfig.passwordVersion, authConfig.email);
    const meta = { ...clientMeta, email: authConfig.email };
    await logAdminSecurityEvent('login_success', {
        ...meta, detail: passwordOnly ? '密码登录（未启用二次验证）' : `二次验证成功 (${method})`
    });
    fireAdminSecurityNotification('admin_login_success', {
        ...meta, method, message: passwordOnly ? '后台登录成功（尚未启用 2FA）' : '后台登录成功'
    });
    return attachAdminPaths({
        success: true, token, expiresAt: payload.exp, issuedAt: payload.iat,
        permissions: payload.permissions, email: authConfig.email,
        ...(passwordOnly ? { requires2fa: false, setupRequired: true } : {})
    });
}

function getBearerToken(req) {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme === 'Bearer' && token) {
        return token.trim();
    }
    return null;
}

// Every route that checks a stored password or code shares one failure budget per scope and IP.
function beginCredentialAttempt(req, res, scope) {
    const rate = adminAuth.checkLoginRateLimit(`${adminAuth.rateLimitIp(adminAuth.getClientMeta(req).ip)}:${scope}`);
    if (!rate.allowed) {
        res.status(429).json({ success: false, message: `验证尝试过多，请 ${rate.retryAfterSec} 秒后再试` });
        return null;
    }
    return rate;
}
function failCredentialAttempt(rate) { adminAuth.recordLoginFailure(rate.key, rate.entry); }
function passCredentialAttempt(rate) { adminAuth.clearLoginAttempts(rate.key); }

async function authenticateAdmin(req, res, next) {
    const token = getBearerToken(req);
    const payload = verifyAdminToken(token);
    if (!payload) {
        return res.status(401).json({ success: false, message: '未授权，请重新登录' });
    }

    try {
        await ensureStoreReady();
        const authConfig = await store.getAdminAuthConfig();
        if (Number(payload.pv || 0) !== authConfig.passwordVersion) {
            return res.status(401).json({ success: false, message: '登录状态已失效，请重新登录' });
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }

    req.admin = payload;
    req.adminToken = token;
    return next();
}

function randomCdkSuffix(length = CDK_RANDOM_LENGTH) {
    const bytes = crypto.randomBytes(length);
    let out = '';
    for (let i = 0; i < length; i += 1) {
        out += CDK_CHARSET[bytes[i] % CDK_CHARSET.length];
    }
    return out;
}

function cdkPlanTag(planType) {
    const clean = String(planType || 'plus').replace(/[^a-zA-Z0-9_-]/g, '').toUpperCase();
    if (clean.length <= 15) return clean;
    const hash = crypto.createHash('sha256').update(String(planType)).digest('hex').slice(0, 5).toUpperCase();
    return `${clean.replace(/[^A-Z0-9]/g, '').slice(0, 10)}${hash}`;
}

function createCdks(count, planType) {
    const results = new Set();
    const target = Math.max(1, Math.min(Number(count) || 1, 100));
    const tag = cdkPlanTag(planType);
    while (results.size < target) {
        results.add(`${CDK_PREFIX}${randomCdkSuffix()}-${tag}`);
    }

    return [...results];
}
app.use((req, res, next) => {
    if (req.method === 'GET' && ['/admin.html', '/admin-login.html'].includes(req.path)) {
        return res.status(404).type('text/plain').send('Not Found');
    }
    next();
});
app.use(async (req, res, next) => {
    if (req.method !== 'GET') {
        return next();
    }
    try {
        const paths = await getCachedAdminPaths();
        const current = normalizeRequestPathname(req.path);
        const loginUrl = normalizeRequestPathname(buildAdminLoginUrl(paths));
        const panelUrl = normalizeRequestPathname(buildAdminPanelUrl(paths));
        if (current === loginUrl) {
            return res.sendFile(path.resolve(__dirname, '..', '..', 'public', 'admin-login.html'));
        }
        if (current === panelUrl) {
            const metaTag = `<meta name="admin-login-url" content="${escapeHtmlAttribute(loginUrl)}">`;
            const html = ADMIN_HTML_TEMPLATE.includes('</head>')
                ? ADMIN_HTML_TEMPLATE.replace('</head>', `${metaTag}</head>`)
                : `${metaTag}${ADMIN_HTML_TEMPLATE}`;
            res.setHeader('Cache-Control', 'no-store');
            return res.type('html').send(html);
        }
    } catch (_) {
        // DB 尚未就绪时交给后续路由处理
    }
    return next();
});
app.use(express.static(path.resolve(__dirname, '..', '..', 'public')));
app.get(['/admin', '/admin-login', '/admin-login.html'], (req, res) => {
    res.status(404).type('text/plain').send('Not Found');
});
app.post('/api/admin/login', handle(async (req, res) => {
    const email = adminAuth.normalizeEmail(req.body?.email);
    const password = String(req.body?.password || '');
    const clientMeta = adminAuth.getClientMeta(req);

    if (!email || !password) {
        return res.status(400).json({ success: false, message: '请输入管理员邮箱和密码' });
    }

    const rate = adminAuth.checkLoginRateLimit(adminAuth.rateLimitIp(clientMeta.ip));
    if (!rate.allowed) {
        return res.status(429).json({
            success: false,
            message: `登录尝试过多，请 ${rate.retryAfterSec} 秒后再试`
        });
    }

    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    const telegramSettings = await store.getTelegramConfig();
    const emailOk = email === adminAuth.normalizeEmail(authConfig.email);
    const passwordOk = await adminAuth.verifyPasswordAsync(password, authConfig.passwordHash);

    if (!emailOk || !passwordOk) {
        adminAuth.recordLoginFailure(rate.key, rate.entry);
        await logAdminSecurityEvent('login_failed', {
            ...clientMeta,
            email,
            detail: '邮箱或密码错误'
        });
        fireAdminSecurityNotification('admin_login_failed', {
            email,
            ...clientMeta,
            message: '邮箱或密码错误'
        });
        return res.status(401).json({ success: false, message: '邮箱或密码错误' });
    }

    adminAuth.clearLoginAttempts(rate.key);

    const methods = adminAuth.resolveLogin2faMethods(authConfig, telegramSettings);
    if (authConfig.secondFactorUnreadable && (!methods.length || authConfig.totpEnabled && !methods.includes('totp'))) {
        await logAdminSecurityEvent('login_blocked', { ...clientMeta, email, detail: '二次验证密钥无法解密，已拒绝降级为纯密码登录' });
        return res.status(503).json({ success: false, message: '二次验证配置无法读取（请检查 ADMIN_TOKEN_SECRET 是否被更换），已拒绝登录' });
    }
    if (!methods.length) return res.json(await finishLogin(authConfig, clientMeta, 'password_only'));

    const challenge = adminAuth.issueLoginChallenge({
        email: authConfig.email,
        passwordVersion: authConfig.passwordVersion,
        ip: clientMeta.ip,
        fingerprint: clientMeta.fingerprint
    });

    return res.json({
        success: true,
        requires2fa: true,
        challengeToken: challenge.token,
        methods,
        defaultMethod: adminAuth.pickDefaultLogin2faMethod(methods, authConfig.login2faMode === 'either' ? '' : authConfig.login2faMode),
        login2faMode: authConfig.login2faMode,
        email: authConfig.email,
        expiresAt: challenge.payload.exp
    });
}));
app.post('/api/admin/login/send-tg-code', handle(async (req, res) => {
    const challengeToken = String(req.body?.challengeToken || '').trim();
    const challenge = adminAuth.verifyLoginChallenge(challengeToken);
    if (!challenge) {
        return res.status(401).json({ success: false, message: '登录会话已过期，请重新登录' });
    }

    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    const clientMeta = adminAuth.getClientMeta(req);
    if (Number(challenge.pv) !== authConfig.passwordVersion || challenge.ip !== clientMeta.ip) {
        return res.status(401).json({ success: false, message: '登录会话已失效，请重新登录' });
    }
    const code = adminAuth.generateTelegramLoginCode();
    adminAuth.storeTelegramLoginCode(challenge.cid, code);
    const sendResult = await sendTelegramLoginCode(store, code, {
        email: challenge.email,
        ip: clientMeta.ip || challenge.ip
    });
    if (!sendResult.ok) {
        return res.status(400).json({ success: false, message: sendResult.error || 'Telegram 验证码发送失败' });
    }
    return res.json({ success: true, message: '验证码已发送到管理员 Telegram' });
}, error => error.status || 500));
app.post('/api/admin/login/verify-2fa', handle(async (req, res) => {
    const challengeToken = String(req.body?.challengeToken || '').trim();
    const method = String(req.body?.method || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const clientMeta = adminAuth.getClientMeta(req);
    const challenge = adminAuth.verifyLoginChallenge(challengeToken);

    if (!challenge) {
        return res.status(401).json({ success: false, message: '登录会话已过期，请重新登录' });
    }

    if (!code) {
        return res.status(400).json({ success: false, message: '请输入验证码' });
    }

    const rate = adminAuth.checkLoginRateLimit(`${adminAuth.rateLimitIp(clientMeta.ip)}:2fa`);
    if (!rate.allowed) {
        return res.status(429).json({
            success: false,
            message: `验证尝试过多，请 ${rate.retryAfterSec} 秒后再试`
        });
    }

    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    const telegramSettings = await store.getTelegramConfig();
    // The challenge is bound to the password version and client address that passed step one.
    if (Number(challenge.pv) !== authConfig.passwordVersion || challenge.ip !== clientMeta.ip) {
        return res.status(401).json({ success: false, message: '登录会话已失效，请重新登录' });
    }
    const methods = adminAuth.resolveLogin2faMethods(authConfig, telegramSettings);
    if (!methods.includes(method)) {
        return res.status(400).json({ success: false, message: '不支持的验证方式' });
    }

    const telegram = method === 'telegram';
    const verification = telegram ? adminAuth.verifyTelegramLoginCode(challenge.cid, code)
        : { ok: adminAuth.verifyTotpCodeOnce(authConfig.totpSecret, code) };
    if (!verification.ok) {
        adminAuth.recordLoginFailure(rate.key, rate.entry);
        const meta = { ...clientMeta, email: challenge.email };
        await logAdminSecurityEvent('2fa_failed', {
            ...meta, detail: telegram ? `Telegram 验证码错误 (${verification.reason || 'invalid'})` : `${method} 验证码错误`
        });
        fireAdminSecurityNotification('admin_2fa_failed', {
            ...meta, method, message: telegram ? 'Telegram 验证码错误' : '二次验证失败'
        });
        const message = telegram ? verification.reason === 'expired' ? '验证码已过期，请重新获取' : 'Telegram 验证码错误' : '验证码错误';
        return res.status(401).json({ success: false, message });
    }

    adminAuth.clearLoginAttempts(rate.key);
    adminAuth.consumeLoginChallenge(challenge);
    return res.json(await finishLogin(authConfig, clientMeta, method));
}));
app.use('/api/admin', authenticateAdmin);
// Successful sensitive changes are written to the admin security log (and Telegram for the riskiest),
// so CDK, payment and login-security changes leave a trail. Only route names and safe fields are recorded.
const AUDITED_ADMIN_ACTIONS = [
    ['POST', /^\/api\/admin\/cdks\/generate$/, 'cdk_generate', req => `生成 CDK ${Number(req.body?.count) || 1} 个，套餐 ${req.body?.plan_type || 'plus'}`],
    ['POST', /^\/api\/admin\/cdks\/import$/, 'cdk_import', req => `导入 CDK ${Array.isArray(req.body?.cdks) ? req.body.cdks.length : 0} 个，套餐 ${req.body?.plan_type || 'plus'}`],
    ['POST', /^\/api\/admin\/cdks\/export$/, 'cdk_export', req => `导出 CDK，筛选 ${String(req.originalUrl.split('?')[1] || '全部').slice(0, 200)}`, true],
    ['POST', /^\/api\/admin\/cdks\/[^/]+\/status$/, 'cdk_status', req => `修改 CDK ${req.path.split('/')[4]} 状态为 ${req.body?.status ?? '—'}`],
    ['DELETE', /^\/api\/admin\/cdks\/[^/]+$/, 'cdk_delete', req => `删除 CDK ${req.path.split('/')[4]}`],
    ['POST', /^\/api\/admin\/orders\/[^/]+\/status$/, 'order_status', req => `修改订单 ${req.path.split('/')[4]} 结果为 ${req.body?.status ?? '—'}`],
    ['POST', /^\/api\/admin\/gpt-api$/, 'orbitcard_config', () => '修改 Orbitcard 配置', true],
    ['POST', /^\/api\/admin\/telegram$/, 'telegram_config', () => '修改 Telegram 通知配置', true],
    ['POST', /^\/api\/admin\/gemini\/config$/, 'gemini_config', () => '修改 Gemini 上游与补款配置', true],
    ['POST', /^\/api\/admin\/email-notifications$/, 'email_config', () => '修改邮件通知配置', true],
    ['POST', /^\/api\/admin\/config$/, 'service_config', req => `修改接单配置（维护模式 ${req.body?.maintenance_mode ? '开' : '关'}，并发 ${req.body?.max_concurrent_activations ?? '未改'}）`],
    ['POST', /^\/api\/admin\/security\/paths$/, 'admin_paths', req => `修改后台入口为 /${String(req.body?.loginPath || '').slice(0, 40)} 与 /${String(req.body?.panelPath || '').slice(0, 40)}`, true],
    ['POST', /^\/api\/admin\/security\/2fa-mode$/, 'login_2fa_mode', req => `修改登录二次验证方式为 ${String(req.body?.mode || '').slice(0, 20)}`, true],
    ['POST', /^\/api\/admin\/change-secondary-password$/, 'secondary_changed', () => '二级密码已修改', true],
    ['POST', /^\/api\/admin\/gemini\/orders\/[^/]+\/(cancel|release-cdk)$/, 'gemini_order', req => `Gemini 订单 ${req.path.split('/')[5]} 执行 ${req.path.split('/')[6]}`],
    ['POST', /^\/api\/admin\/orbitcard\/cards\/apply$/, 'card_apply', () => '申请 Orbitcard 新卡'],
    ['POST', /^\/api\/admin\/orbitcard\/cards\/[^/]+\/availability$/, 'card_availability', req => `修改卡 ${req.path.split('/')[5]} 可用状态`],
    ['POST', /^\/api\/admin\/manual\/orders$/, 'manual_order', () => '创建管理员代充订单']
];
app.use('/api/admin', (req, res, next) => {
    const fullPath = `/api/admin${req.path}`.replace(/\/+$/, '');
    const match = AUDITED_ADMIN_ACTIONS.find(([method, pattern]) => method === req.method && pattern.test(fullPath));
    if (!match) return next();
    const [, , event, describe, notify] = match;
    let detail = '';
    try { detail = String(describe({ ...req, path: fullPath, body: req.body, originalUrl: req.originalUrl })).slice(0, 500); } catch (_) { detail = fullPath; }
    res.once('finish', () => {
        if (res.statusCode >= 300) return;
        const meta = { ...adminAuth.getClientMeta(req), email: req.admin?.email || '' };
        logAdminSecurityEvent(event, { ...meta, detail });
        if (notify) fireAdminSecurityNotification('admin_sensitive_change', { ...meta, message: detail });
    });
    return next();
});
require('./orbitcard-card-http')(app, { store, cardService, requireSecondaryAuth });
require('./orbitcard-manual-http')(app, { service: manualService, requireSecondaryAuth });
require('./orbitcard-diagnostics-http')(app, { store, requireSecondaryAuth, logs: runtimeLog });
require('./email-notification-http')(app, { store, requireSecondaryAuth, emailNotifications });
require('./order-manual-control-http')(app, { store, requireSecondaryAuth });
app.get('/api/admin/runtime-logs', handle((req, res) => {
    const wantTail = String(req.query.tail || '') === '1' || String(req.query.tail || '') === 'true';
    const after = Math.max(0, parseInt(String(req.query.after || '0'), 10) || 0);
    let limit = parseInt(String(req.query.limit || '500'), 10) || 500;
    limit = Math.min(2000, Math.max(1, limit));

    const entries = wantTail ? runtimeLog.tail(limit) : runtimeLog.after(after, limit);
    const nextAfter = entries.length ? entries[entries.length - 1].id : after;
    res.json({ success: true, entries, nextAfter });
}));
app.post('/api/admin/runtime-logs/clear', handle((req, res) => {
    runtimeLog.clear();
    runtimeLog.push({ jobKey: '', level: 'system', source: 'server', text: '运行日志显示缓存已清空，磁盘日志保留最近 15 天' });
    res.json({ success: true, message: '显示缓存已清空，持久化日志保留' });
}));
app.get('/api/admin/session', handle(async (req, res) => {
    const age = Date.now() - Number(req.admin.iat || 0);
    const shouldRefresh = age >= ADMIN_REFRESH_AFTER_MS;
    let refreshedToken = null;
    let payload = req.admin;

    const refreshed = shouldRefresh ? issueAdminToken(req.admin.pv, req.admin.email, req.admin.auth || req.admin.iat) : null;
    if (refreshed) {
        refreshedToken = refreshed.token;
        payload = refreshed.payload;
    }

    // Entry paths are only disclosed to an authenticated administrator.
    return res.json(await attachAdminPaths({
        success: true,
        refreshed: Boolean(refreshed),
        token: refreshedToken,
        expiresAt: payload.exp,
        issuedAt: payload.iat,
        permissions: payload.permissions,
        email: payload.email || ''
    }));
}));
app.post('/api/admin/logout', handle(async (req, res) => {
    await ensureStoreReady();
    await store.revokeAdminSessions();
    await logAdminSecurityEvent('logout', { ...adminAuth.getClientMeta(req), email: req.admin?.email || '', detail: '退出登录，所有后台会话已失效' });
    res.json({ success: true, message: '已退出，所有后台会话已失效' });
}));
app.get('/api/admin/security/status', handle(async (req, res) => {
    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    const telegramSettings = await store.getTelegramConfig();
    const paths = await store.getAdminPaths();
    res.json({
        success: true,
        email: authConfig.email,
        totpEnabled: authConfig.totpEnabled,
        login2faMode: authConfig.login2faMode,
        availableMethods: adminAuth.getAvailable2faMethods(authConfig, telegramSettings),
        methods: adminAuth.resolveLogin2faMethods(authConfig, telegramSettings),
        notifyAdminLogin: authConfig.notifyAdminLogin,
        loginPath: paths.loginPath,
        panelPath: paths.panelPath,
        loginUrl: buildAdminLoginUrl(paths),
        panelUrl: buildAdminPanelUrl(paths)
    });
}));
app.get('/api/admin/login-logs', handle(async (req, res) => {
    await ensureStoreReady();
    const limit = Number(req.query.limit) || 100;
    const offset = Number(req.query.offset) || 0;
    res.json({ success: true, ...(await store.listAdminLoginLogs(limit, offset)) });
}));
app.post('/api/admin/verify-secondary', handle(async (req, res) => {
    const password = String(req.body?.password || '');
    const clientMeta = adminAuth.getClientMeta(req);
    if (!password) {
        return res.status(400).json({ success: false, message: '请输入二级密码' });
    }
    const rate = beginCredentialAttempt(req, res, 'secondary');
    if (!rate) return;

    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    if (!await adminAuth.verifyPasswordAsync(password, authConfig.secondaryPasswordHash)) {
        failCredentialAttempt(rate);
        await logAdminSecurityEvent('secondary_failed', {
            ...clientMeta,
            email: req.admin?.email || authConfig.email,
            detail: '二级密码错误'
        });
        return res.status(401).json({ success: false, message: '二级密码错误' });
    }
    passCredentialAttempt(rate);

    const { token, payload } = adminAuth.issueSecondaryToken(
        authConfig.secondaryPasswordVersion,
        clientMeta.ip
    );
    await logAdminSecurityEvent('secondary_success', {
        ...clientMeta,
        email: req.admin?.email || authConfig.email,
        detail: '敏感模块解锁'
    });
    fireAdminSecurityNotification('admin_secondary_success', {
        email: req.admin?.email || authConfig.email,
        ...clientMeta,
        message: 'CDK 管理已解锁'
    });
    return res.json({
        success: true,
        secondaryToken: token,
        expiresAt: payload.exp
    });
}));
// Login security settings can redirect or weaken future logins, so they need a fresh secondary token.
app.post('/api/admin/security/2fa-mode', requireSecondaryAuth, handle(async (req, res) => {
    const mode = String(req.body?.mode || '').trim().toLowerCase();
    await ensureStoreReady();
    const saved = await store.saveAdmin2faLoginMode(mode);
    res.json({ success: true, login2faMode: saved, message: '登录验证方式已保存' });
}, 400));
app.post('/api/admin/security/paths', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    const saved = await store.saveAdminPaths({
        loginPath: req.body?.loginPath,
        panelPath: req.body?.panelPath
    });
    cachedAdminPaths = saved;
    return res.json({
        success: true,
        loginPath: saved.loginPath,
        panelPath: saved.panelPath,
        loginUrl: buildAdminLoginUrl(saved),
        panelUrl: buildAdminPanelUrl(saved),
        message: '入口路径已更新，请使用新地址访问并收藏'
    });
}, 400));
app.post('/api/admin/2fa/setup', handle(async (req, res) => {
    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    // An enabled authenticator is only removed through /2fa/disable, which checks password and code.
    if (authConfig.totpEnabled) {
        return res.status(409).json({ success: false, message: 'Authenticator 已启用；如需更换，请先输入登录密码和验证码关闭后再重新绑定' });
    }
    let secret = String(authConfig.totpSecret || '').trim();
    if (!secret) {
        secret = adminAuth.generateTotpSecret();
        await store.saveAdminTotpConfig({ secret, enabled: false });
    }
    const otpauthUrl = adminAuth.getTotpUri(authConfig.email, secret);
    res.json({
        success: true,
        secret,
        otpauthUrl,
        message: '请使用 Google Authenticator 扫码后输入登录密码和验证码确认启用'
    });
}));
app.post('/api/admin/2fa/confirm', handle(async (req, res) => {
    const code = String(req.body?.code || '').trim();
    const currentPassword = String(req.body?.currentPassword || '');
    if (!code || !currentPassword) {
        return res.status(400).json({ success: false, message: '请输入登录密码和 Authenticator 验证码' });
    }
    const rate = beginCredentialAttempt(req, res, 'password');
    if (!rate) return;
    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    if (authConfig.totpEnabled) {
        return res.status(409).json({ success: false, message: 'Authenticator 已启用' });
    }
    if (!authConfig.totpSecret) {
        return res.status(400).json({ success: false, message: '请先发起 2FA 绑定' });
    }
    if (!await adminAuth.verifyPasswordAsync(currentPassword, authConfig.passwordHash)) {
        failCredentialAttempt(rate);
        return res.status(400).json({ success: false, message: '登录密码错误' });
    }
    if (!adminAuth.verifyTotpCodeOnce(authConfig.totpSecret, code)) {
        failCredentialAttempt(rate);
        return res.status(400).json({ success: false, message: '验证码错误，请重试' });
    }
    passCredentialAttempt(rate);
    await store.saveAdminTotpConfig({ secret: authConfig.totpSecret, enabled: true });
    await logAdminSecurityEvent('totp_enabled', { ...adminAuth.getClientMeta(req), email: req.admin?.email || authConfig.email, detail: 'Authenticator 已启用' });
    res.json({ success: true, message: 'Google Authenticator 已启用' });
}));
app.post('/api/admin/2fa/disable', handle(async (req, res) => {
    const currentPassword = String(req.body?.currentPassword || '');
    const code = String(req.body?.code || '').trim();
    const rate = beginCredentialAttempt(req, res, 'password');
    if (!rate) return;
    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    if (!await adminAuth.verifyPasswordAsync(currentPassword, authConfig.passwordHash)) {
        failCredentialAttempt(rate);
        return res.status(400).json({ success: false, message: '登录密码错误' });
    }
    if (authConfig.totpEnabled && !adminAuth.verifyTotpCodeOnce(authConfig.totpSecret, code)) {
        failCredentialAttempt(rate);
        return res.status(400).json({ success: false, message: 'Authenticator 验证码错误' });
    }
    passCredentialAttempt(rate);
    await store.saveAdminTotpConfig({ secret: '', enabled: false });
    await logAdminSecurityEvent('totp_disabled', { ...adminAuth.getClientMeta(req), email: req.admin?.email || authConfig.email, detail: 'Authenticator 已关闭' });
    res.json({ success: true, message: 'Google Authenticator 已关闭' });
}));
app.post('/api/admin/change-secondary-password', handle(async (req, res) => {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '').trim();
    if (!currentPassword) {
        return res.status(400).json({ success: false, message: '请输入当前二级密码' });
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
        return res.status(400).json({ success: false, message: '新二级密码需为 8–128 位' });
    }
    const rate = beginCredentialAttempt(req, res, 'secondary');
    if (!rate) return;
    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    if (!await adminAuth.verifyPasswordAsync(currentPassword, authConfig.secondaryPasswordHash)) {
        failCredentialAttempt(rate);
        return res.status(400).json({ success: false, message: '当前二级密码错误' });
    }
    passCredentialAttempt(rate);
    await store.updateAdminSecondaryPassword(newPassword);
    res.json({ success: true, message: '二级密码已更新，敏感模块需重新验证' });
}));
app.get('/api/admin/task-logs', handle(async (req, res) => {
    await ensureStoreReady();
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const tasks = await store.listAdminTaskLogs(limit);
    res.json({ success: true, tasks });
}));
app.post('/api/admin/telegram', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    const body = req.body || {};
    await store.saveTelegramConfig({
        bot_token: body.bot_token,
        admin_chat_id: body.admin_chat_id,
        group_chat_id: body.group_chat_id,
        notify_admin: Boolean(body.notify_admin),
        notify_group: Boolean(body.notify_group),
        on_success: Boolean(body.on_success),
        on_failure: Boolean(body.on_failure)
    });
    res.json({ success: true, message: 'Telegram 通知配置已保存' });
}, 400));
app.get('/api/admin/task-logs/:jobKey/audit', requireSecondaryAuth, async (req, res) => {
    try {
        await runtimeLog.downloadTask(req.params.jobKey, res);
    } catch (error) {
        if (res.headersSent) return res.destroy(error);
        return res.status(400).json({ success: false, message: '无效的任务日志标识' });
    }
});
app.post('/api/admin/telegram/test', handle(async (req, res) => {
    await ensureStoreReady();
    const result = await sendTelegramTest(store, req.body || {});
    if (!result.success) {
        return res.status(400).json({ success: false, message: result.message });
    }
    res.json({ success: true, message: result.message });
}));
app.get('/api/admin/gpt-api', handle(async (req, res) => {
    await ensureStoreReady();
    const cfg = await store.getGptApiConfig();
    res.json({
        success: true,
        config: {
            provider: cfg.provider,
            orbitcard_max_fee: cfg.orbitcard_max_fee,
            orbitcard_product_code: cfg.orbitcard_product_code,
            orbitcard_max_initial_amount: cfg.orbitcard_max_initial_amount,
            orbitcard_product_codes: cfg.orbitcard_product_codes,
            orbitcard_bins: cfg.orbitcard_bins,
            orbitcard_payment_regions: cfg.orbitcard_payment_regions,
            orbitcard_plan_prices: cfg.orbitcard_plan_prices,
            orbitcard_dynamic_plans: cfg.orbitcard_dynamic_plans || [],
            orbitcard_secret_configured: Boolean(String(process.env.ORBITCARD_API_SECRET || '').trim()),
            enabled: cfg.enabled,
            base_url: cfg.base_url,
            api_key_configured: Boolean(cfg.api_key)
        }
    });
}));
app.post('/api/admin/gpt-api', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    await store.saveGptApiConfig(req.body || {});
    res.json({ success: true, message: 'Orbitcard HMAC 代充配置已保存' });
}, 400));
app.get('/api/admin/price-sync', handle(async (req, res) => {
    await ensureStoreReady();
    if (!priceSyncService) return res.status(503).json({ success: false, message: '自动价格同步服务未就绪' });
    const config = await priceSyncService.getSettings();
    res.json({ success: true, config });
}));
app.post('/api/admin/price-sync/config', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    if (!priceSyncService) return res.status(503).json({ success: false, message: '自动价格同步服务未就绪' });
    const config = await priceSyncService.saveSettings(req.body || {});
    res.json({ success: true, message: '后台自动同步套餐价格策略已保存', config });
}, 400));
app.post('/api/admin/price-sync/run', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    if (!priceSyncService) return res.status(503).json({ success: false, message: '自动价格同步服务未就绪' });
    const rawTarget = String(req.body?.target || 'all').trim().toLowerCase();
    const target = ['all', 'gpt', 'gemini'].includes(rawTarget) ? rawTarget : 'all';
    const result = await priceSyncService.syncNow({
        target,
        trigger: 'manual',
        markupPctOverride: req.body?.markup_pct != null && req.body?.markup_pct !== '' ? req.body.markup_pct : null
    });
    const [gptCfg, geminiCfg] = await Promise.all([
        store.getGptApiConfig(),
        typeof store.getGeminiConfig === 'function' ? store.getGeminiConfig({ includeSecrets: false }) : Promise.resolve(null)
    ]);
    res.json({
        success: true,
        ...result,
        orbitcard_plan_prices: gptCfg?.orbitcard_plan_prices || {},
        gemini_plan_prices: geminiCfg?.plan_prices || {}
    });
}, 400));
app.post('/api/admin/gpt-api/test', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    const body = req.body || {};
    const saved = await store.getGptApiConfig();
    const merged = {
        ...saved,
        base_url: String(body.base_url || '').trim() || saved.base_url
    };
    let target;
    try { target = normalizeBaseUrl(merged.base_url); }
    catch (error) { return res.status(400).json({ success: false, message: error.message }); }
    const result = await gptApi.testConnection({ ...merged, base_url: target });
    if (!result.success) {
        return res.status(400).json({ success: false, message: result.error || '连接失败', target, checks: result.checks || [] });
    }
    res.json({ success: true, message: result.message, plans: result.plans, balance: result.balance,
        balance_error: result.balanceError || null, target, checks: result.checks || [] });
}));
app.get('/api/admin/gpt-api/status', handle(async (req, res) => {
    await ensureStoreReady();
    const cfg = await store.getGptApiConfig();
    if (!cfg.api_key) {
        return res.status(400).json({ success: false, message: '尚未配置第三方代充 API Key' });
    }
    const connection = await gptApi.testConnection(cfg);
    if (!connection.success) {
        return res.status(400).json({ success: false, message: connection.error || '套餐查询失败',
            target: normalizeBaseUrl(cfg.base_url), checks: connection.checks || [] });
    }
    res.json({
        success: true,
        plans: connection.plans,
        balance: connection.balance,
        balance_error: connection.balanceError,
        target: normalizeBaseUrl(cfg.base_url),
        checks: connection.checks || []
    });
}));
app.post('/api/admin/config', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    const nextConfig = { ...(req.body || {}) };
    nextConfig.maintenance_mode_drain = Boolean(nextConfig.maintenance_mode) && getTotalActiveJobs() > 0;
    await store.saveConfig(nextConfig);
    res.json({ success: true, message: '接单配置已保存' });
}));
app.post('/api/admin/change-password', handle(async (req, res) => {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '').trim();

    if (!currentPassword) {
        return res.status(400).json({ success: false, message: '请输入原密码' });
    }

    if (newPassword.length < 8 || newPassword.length > 128) {
        return res.status(400).json({ success: false, message: '新密码需为 8–128 位' });
    }

    const rate = beginCredentialAttempt(req, res, 'password');
    if (!rate) return;

    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();

    if (!await adminAuth.verifyPasswordAsync(currentPassword, authConfig.passwordHash)) {
        failCredentialAttempt(rate);
        return res.status(400).json({ success: false, message: '原密码错误' });
    }

    if (await adminAuth.verifyPasswordAsync(newPassword, authConfig.passwordHash)) {
        return res.status(400).json({ success: false, message: '新密码不能与原密码相同' });
    }
    passCredentialAttempt(rate);

    await store.updateAdminPassword(newPassword);
    await logAdminSecurityEvent('password_changed', {
        ...adminAuth.getClientMeta(req),
        email: req.admin?.email || authConfig.email,
        detail: '登录密码已修改'
    });
    return res.json({ success: true, message: '密码修改成功，请重新登录' });
}));
app.post('/api/admin/change-email', handle(async (req, res) => {
    const email = adminAuth.normalizeEmail(req.body?.email);
    const currentPassword = String(req.body?.currentPassword || '');

    if (!email) {
        return res.status(400).json({ success: false, message: '请输入新的管理员邮箱' });
    }
    if (!currentPassword) {
        return res.status(400).json({ success: false, message: '请输入当前登录密码' });
    }

    const rate = beginCredentialAttempt(req, res, 'password');
    if (!rate) return;

    await ensureStoreReady();
    const authConfig = await store.getAdminAuthConfig();
    if (!await adminAuth.verifyPasswordAsync(currentPassword, authConfig.passwordHash)) {
        failCredentialAttempt(rate);
        return res.status(400).json({ success: false, message: '当前登录密码错误' });
    }
    if (email === authConfig.email) {
        return res.status(400).json({ success: false, message: '新邮箱不能与当前邮箱相同' });
    }
    passCredentialAttempt(rate);

    const updated = await store.updateAdminEmail(email);
    await logAdminSecurityEvent('admin_email_changed', {
        ...adminAuth.getClientMeta(req),
        email: updated.email,
        detail: `管理员登录邮箱已由 ${authConfig.email} 修改为 ${updated.email}`
    });
    return res.json({
        success: true,
        email: updated.email,
        message: '管理员登录邮箱已修改，请使用新邮箱重新登录'
    });
}, 400));
function cdkPlanFilter(req, res) {
    const planType = req.query.plan_type || '';
    if (typeof planType !== 'string' || (planType && !isSupportedCdkPlanType(planType, { allowLegacy: false, allowDynamic: true }))) {
        res.status(400).json({ success: false, message: '无效的 CDK 套餐筛选条件' });
        return null;
    }
    return planType;
}

async function liveCdkPlans() {
    const result = await gptApi.fetchPlans(await store.getGptApiConfig());
    if (!result.success || !Array.isArray(result.plans)) throw new Error(result.error || 'Orbitcard 套餐目录读取失败');
    const plans = listSupportedCatalogPlans(result.plans);
    if (typeof store.saveOrbitcardDynamicPlans === 'function') {
        const dynamicPlans = plans.filter(plan => isDynamicGptPlanType(plan.type));
        await store.saveOrbitcardDynamicPlans(dynamicPlans).catch(() => {});
    }
    return plans;
}

async function verifyLiveCdkPlan(value) {
    const clean = String(value || '').trim().toLowerCase();
    if (isGeminiPlanType(clean)) return clean;
    const type = normalizePlanType(value, { allowLegacy: false, allowDynamic: true });
    if (!(await liveCdkPlans()).some(plan => plan.type === type)) {
        throw new Error('Orbitcard 当前未开放所选套餐，无法生成或导入 CDK');
    }
    return type;
}

const GEMINI_CDK_PLANS = Object.freeze(GEMINI_PLANS.map(plan => ({
    type: plan.type,
    name: plan.name,
    label: plan.label,
    category: 'gemini',
    badge: plan.badge
})));

app.get('/api/admin/orbitcard/plans', async (req, res) => {
    try { await ensureStoreReady(); res.set('Cache-Control', 'no-store'); res.json({ success: true, plans: await liveCdkPlans() }); }
    catch (error) { res.status(503).json({ success: false, message: error.message }); }
});

app.get('/api/admin/cdks/plans', requireSecondaryAuth, async (req, res) => {
    try {
        await ensureStoreReady();
        res.set('Cache-Control', 'no-store');
        let plans = [];
        try { plans = await liveCdkPlans(); }
        catch (error) {
            return res.status(503).json({ success: false, message: error.message, gemini_plans: GEMINI_CDK_PLANS });
        }
        res.json({ success: true, plans, gemini_plans: GEMINI_CDK_PLANS });
    } catch (error) { res.status(503).json({ success: false, message: error.message }); }
});

function csvCell(value) {
    const text = String(value ?? '');
    const safe = /^[\s\x00-\x1f]*[=+\-@]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
}

function cdkCsvLine(code) {
    const state = code.orbitcard_support_locked ? '人工售后锁定' : code.orbitcard_balance_blocked ? '余额不足锁定'
        : code.orbitcard_pending_confirmation ? '结果待确认' : ({ unused: '未使用', redeemed: '已核销', processing: '处理中' }[code.status] || code.status);
    const created = code.created_at instanceof Date ? code.created_at.toISOString() : code.created_at;
    return [code.code, code.plan_label, state, code.shipped ? '已出库' : '未出库', created].map(csvCell).join(',') + '\r\n';
}

function cdkSelection(req, res, exporting = false) {
    const status = req.query.status ?? '', shipped = req.query.shipped ?? '';
    const format = req.query.format ?? 'detail', quantity = req.query.quantity ?? '';
    const markShipped = req.query.mark_shipped ?? 'true';
    if (!['', 'unused', 'processing', 'redeemed'].includes(status)
        || !['', 'true', 'false'].includes(shipped)
        || (exporting && (!['detail', 'secret'].includes(format)
            || !['true', 'false'].includes(markShipped)
            || typeof quantity !== 'string'
            || (quantity !== '' && (!/^[1-9]\d*$/.test(quantity) || Number(quantity) > 100000))))) {
        res.status(400).json({ success: false, message: '无效的卡密筛选或导出配置，数量须为 1–100000 的整数或留空' });
        return null;
    }
    return { status, shipped, format, limit: exporting && quantity ? Number(quantity) : Infinity, markShipped: markShipped === 'true' };
}

function cdkChannelFilter(req, res) {
    const raw = req.query.channel ?? '';
    if (typeof raw !== 'string' || !['', 'gpt', 'gemini'].includes(raw)) {
        res.status(400).json({ success: false, message: '无效的业务线筛选条件（仅支持 gpt 或 gemini）' });
        return null;
    }
    return raw;
}

// Filter mapped states so export and list use the same redemption/occupation rules.
// Advance using the source page, including pages containing no matching cards.
async function* selectedCdkPages(planType, selection, channel = '') {
    let beforeId = null, remaining = selection.limit;
    while (remaining > 0) {
        const page = await store.listCdksExportPage(planType, beforeId, channel);
        if (!page.length) return;
        const matches = page.filter(code => (!selection.status || code.status === selection.status)
            && (!selection.shipped || code.shipped === (selection.shipped === 'true'))).slice(0, remaining);
        if (matches.length) { remaining -= matches.length; yield matches; }
        if (page.length < 500) return;
        beforeId = page.at(-1).id;
    }
}

app.get('/api/admin/cdks', requireSecondaryAuth, handle(async (req, res) => {
    const planType = cdkPlanFilter(req, res);
    if (planType === null) return;
    const channel = cdkChannelFilter(req, res);
    if (channel === null) return;
    const selection = cdkSelection(req, res);
    if (!selection) return;
    await ensureStoreReady();
    res.set('Cache-Control', 'no-store');
    if (!selection.status && !selection.shipped) return res.json(await store.listCdks(planType, channel));
    const codes = [];
    for await (const page of selectedCdkPages(planType, { ...selection, limit: 2000 }, channel)) codes.push(...page);
    res.json(codes);
}));
app.post('/api/admin/cdks/export', requireSecondaryAuth, async (req, res) => {
    const planType = cdkPlanFilter(req, res);
    if (planType === null) return;
    const channel = cdkChannelFilter(req, res);
    if (channel === null) return;
    const selection = cdkSelection(req, res, true);
    if (!selection) return;
    try {
        await ensureStoreReady();
        const exportedIds = [];
        const pages = selectedCdkPages(planType, selection, channel);
        let next = await pages.next();
        if (next.done) return res.status(404).json({ success: false, message: '没有符合当前配置的卡密，请调整筛选条件' });
        const scope = planType || (channel ? `${channel}-all` : 'all');
        const name = `cdks-${scope}-${selection.format}-${new Date().toISOString().slice(0, 10)}.csv`;
        res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="${name}"` });
        res.write('\uFEFF' + (selection.format === 'secret' ? 'secret' : ['卡密', '套餐', '状态', '出库', '创建时间'].map(csvCell).join(',')) + '\r\n');
        while (!next.done && !res.destroyed) {
            const page = next.value;
            exportedIds.push(...page.map(code => code.id));
            const chunk = page.map(code => selection.format === 'secret' ? csvCell(code.code) + '\r\n'
                : cdkCsvLine({ ...code, shipped: selection.markShipped || code.shipped })).join('');
            if (!res.write(chunk)) {
                await new Promise(resolve => {
                    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
                    res.once('drain', done); res.once('close', done);
                });
            }
            if (res.destroyed) break;
            next = await pages.next();
        }
        if (!res.destroyed) {
            if (selection.markShipped) await store.markCdksShipped(exportedIds);
            res.end();
        }
    } catch (error) {
        if (res.headersSent) res.destroy(error);
        else res.status(500).json({ success: false, message: error.message });
    }
});
app.post('/api/admin/cdks/generate', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    const count = req.body?.count;
    const planType = await verifyLiveCdkPlan(req.body?.plan_type || 'plus');
    const newCdks = createCdks(count, planType);
    const result = await store.insertCdks(newCdks, { type: '自助', plan_type: planType });
    res.json({
        success: true,
        message: `成功生成 ${result.insertedCount} 个自助 CDK`,
        cdks: newCdks,
        insertedCount: result.insertedCount,
        plan_type: planType
    });
}));
app.post('/api/admin/cdks/import', requireSecondaryAuth, handle(async (req, res) => {
    const cdks = Array.isArray(req.body?.cdks) ? req.body.cdks : [];
    if (cdks.length === 0) {
        return res.status(400).json({ success: false, message: '请提供要导入的卡密' });
    }

    await ensureStoreReady();
    const planType = await verifyLiveCdkPlan(req.body?.plan_type || 'plus');
    const summary = await store.insertCdks(cdks, { plan_type: planType });
    res.json({
        success: true,
        message: `导入完成，新增 ${summary.insertedCount} 个，重复 ${summary.duplicateCount} 个`,
        ...summary
    });
}));
app.post('/api/admin/orders/:jobKey/status', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    const result = await store.updateOrderStatus({ jobKey: req.params.jobKey, status: req.body?.status,
        expectedStatus: req.body?.expected_status, reason: req.body?.reason, adminEmail: req.admin.email });
    res.json({ success: true, ...result, message: '订单结果已人工修改并记录' });
}, error => error.status || 500));
app.post('/api/admin/cdks/:cdk/status', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    const result = await store.updateCdkStatus({ cdk: req.params.cdk, status: req.body?.status,
        shipped: req.body?.shipped, expectedStatus: req.body?.expected_status, expectedShipped: req.body?.expected_shipped,
        reason: req.body?.reason, adminEmail: req.admin.email });
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, ...result, message: result.redemptionChanged
        ? '卡密状态已保存并核销，商城通知已入队；最多发送 3 次（含首次），失败记录保留'
        : result.changed ? '卡密状态已保存' : '卡密状态未变化，无需重复修改' });
}, error => error.status || 500));
app.delete('/api/admin/cdks/:cdk', requireSecondaryAuth, handle(async (req, res) => {
    await ensureStoreReady();
    await store.deleteCdk(req.params.cdk);
    res.json({ success: true, message: 'CDK 已删除' });
}));
return { authenticateAdmin, requireSecondaryAuth };
};
