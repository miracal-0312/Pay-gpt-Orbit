'use strict';

const crypto = require('crypto');
const net = require('net');
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);

const BASE32_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const ADMIN_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const ADMIN_REFRESH_AFTER_MS = 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const SECONDARY_TOKEN_TTL_MS = 30 * 60 * 1000;
const TG_CODE_TTL_MS = 5 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCK_MS = 30 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const TG_CODE_MAX_ATTEMPTS = 5;
const TG_CODE_RESEND_MS = 60 * 1000;
const TG_CODE_MAX_SENDS = 3;
// An in-flight attempt counts against the budget until it records a result, so concurrent
// requests cannot all pass the check before the first failure is written.
const LOGIN_PENDING_TTL_MS = 30 * 1000;
// Hard ceiling on a session: hourly refresh cannot extend a token beyond this since login.
const ADMIN_SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;

const loginAttempts = new Map();
const tgLoginCodes = new Map();
// Login challenges are single use: a verified challenge cannot mint a second token.
const consumedChallenges = new Map();
// The last accepted TOTP time step per secret prevents replay inside the drift window.
const usedTotpSteps = new Map();
const MAX_AUTH_ENTRIES = 10000;
let nextCacheCleanupAt = 0;
function pruneAuthCaches(now = Date.now()) {
    if (now < nextCacheCleanupAt) return;
    nextCacheCleanupAt = now + 60000;
    for (const [key, entry] of loginAttempts) {
        if (now >= Math.max(entry.firstAt + LOGIN_WINDOW_MS, entry.lockedUntil || 0)) loginAttempts.delete(key);
    }
    for (const [key, entry] of tgLoginCodes) if (now >= entry.exp) tgLoginCodes.delete(key);
    for (const [key, exp] of consumedChallenges) if (now >= exp) consumedChallenges.delete(key);
    for (const [key, entry] of usedTotpSteps) if (now >= entry.exp) usedTotpSteps.delete(key);
}

function authError(message, status = 429) {
    return Object.assign(new Error(message), { status });
}

function resolveAdminTokenSecret() {
    const secret = process.env.ADMIN_TOKEN_SECRET || '';
    if (Buffer.byteLength(secret) < 32) throw new Error('请配置至少 32 字节的随机 ADMIN_TOKEN_SECRET');
    return secret;
}

function signPayload(encodedPayload, secret = resolveAdminTokenSecret()) {
    return crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
}

function safeEqualString(left, right) {
    const leftBuffer = Buffer.from(String(left));
    const rightBuffer = Buffer.from(String(right));
    if (leftBuffer.length !== rightBuffer.length) {
        return false;
    }
    return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function createPasswordHash(password, salt = crypto.randomBytes(16).toString('hex')) {
    const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, storedHash) {
    const parts = String(storedHash || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
        return false;
    }
    const [, salt, expectedHash] = parts;
    const actualHash = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return safeEqualString(actualHash, expectedHash);
}

// Non-blocking variant for request handlers, so password checks do not stall the event loop.
async function verifyPasswordAsync(password, storedHash) {
    const parts = String(storedHash || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
        return false;
    }
    const [, salt, expectedHash] = parts;
    const actualHash = (await scryptAsync(String(password), salt, 64)).toString('hex');
    return safeEqualString(actualHash, expectedHash);
}

// IPv6 clients usually control a whole /64, so credential budgets are shared across it.
function rateLimitIp(ip) {
    const text = String(ip || '').replace(/^::ffff:/i, '');
    if (net.isIP(text) !== 6) return text;
    const [head, tail = ''] = text.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    if (right.length && net.isIP(right[right.length - 1]) === 4) right.splice(-1, 1, '0', '0');
    const groups = text.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
    return `${groups.slice(0, 4).map(group => (parseInt(group, 16) || 0).toString(16)).join(':')}::/64`;
}

function issueSignedToken(payload, ttlMs, secret = resolveAdminTokenSecret()) {
    const now = Date.now();
    const body = {
        ...payload,
        iat: now,
        exp: now + ttlMs
    };
    const encodedPayload = Buffer.from(JSON.stringify(body)).toString('base64url');
    const signature = signPayload(encodedPayload, secret);
    return {
        token: `${encodedPayload}.${signature}`,
        payload: body
    };
}

function verifySignedToken(token, { expectedSub, secret = resolveAdminTokenSecret() } = {}) {
    if (!token || typeof token !== 'string') {
        return null;
    }
    const [encodedPayload, signature] = token.split('.');
    if (!encodedPayload || !signature) {
        return null;
    }
    const expectedSignature = signPayload(encodedPayload, secret);
    if (!safeEqualString(signature, expectedSignature)) {
        return null;
    }
    try {
        const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
        if (!payload || !payload.exp || Date.now() >= Number(payload.exp)) {
            return null;
        }
        if (expectedSub && payload.sub !== expectedSub) {
            return null;
        }
        return payload;
    } catch (_) {
        return null;
    }
}

function issueAdminToken(passwordVersion, email = '', authTime = Date.now()) {
    const auth = Number(authTime) || Date.now();
    const ttl = Math.min(ADMIN_TOKEN_TTL_MS, auth + ADMIN_SESSION_MAX_MS - Date.now());
    if (ttl <= 0) return null;
    return issueSignedToken({
        sub: 'admin',
        permissions: ['admin'],
        pv: Math.max(1, Number(passwordVersion || 1)),
        email: String(email || '').trim().toLowerCase(),
        auth
    }, ttl);
}

function verifyAdminToken(token) {
    const payload = verifySignedToken(token, { expectedSub: 'admin' });
    if (!payload || !Array.isArray(payload.permissions) || !payload.permissions.includes('admin')) {
        return null;
    }
    // Tokens without a login time predate the session ceiling; treat their issue time as login time.
    if (Date.now() >= (Number(payload.auth || payload.iat) || 0) + ADMIN_SESSION_MAX_MS) return null;
    return payload;
}

function issueLoginChallenge({ email, passwordVersion, ip, fingerprint }) {
    const challengeId = crypto.randomBytes(16).toString('hex');
    return issueSignedToken({
        sub: 'admin_login_challenge',
        cid: challengeId,
        email: String(email || '').trim().toLowerCase(),
        pv: Math.max(1, Number(passwordVersion || 1)),
        ip: String(ip || '').slice(0, 45),
        fp: String(fingerprint || '').slice(0, 128)
    }, CHALLENGE_TTL_MS);
}

function verifyLoginChallenge(token) {
    const payload = verifySignedToken(token, { expectedSub: 'admin_login_challenge' });
    if (!payload || consumedChallenges.has(String(payload.cid || ''))) return null;
    return payload;
}

function consumeLoginChallenge(challenge) {
    const cid = String(challenge?.cid || '');
    if (!cid) return;
    pruneAuthCaches();
    consumedChallenges.set(cid, Math.max(Date.now() + 1000, Number(challenge.exp) || Date.now() + CHALLENGE_TTL_MS));
    tgLoginCodes.delete(cid);
}

function issueSecondaryToken(secondaryPasswordVersion, ip = '') {
    return issueSignedToken({
        sub: 'admin_secondary',
        sv: Math.max(1, Number(secondaryPasswordVersion || 1)),
        ip: String(ip || '').slice(0, 45)
    }, SECONDARY_TOKEN_TTL_MS);
}

function verifySecondaryToken(token) {
    return verifySignedToken(token, { expectedSub: 'admin_secondary' });
}

function getClientMeta(req) {
    // Express resolves req.ip using the server's explicit trusted proxy policy.
    const ip = req.ip || req.socket?.remoteAddress || '';
    return {
        ip: ip.replace(/^::ffff:/, ''),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 512),
        fingerprint: String(req.body?.fingerprint || req.headers['x-client-fingerprint'] || '').slice(0, 128)
    };
}

function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
}

function checkLoginRateLimit(ip) {
    // Scoped keys such as "<ipv6>:secondary" must not be truncated into another scope.
    const key = String(ip || 'unknown').slice(0, 80);
    const now = Date.now();
    pruneAuthCaches(now);
    if (!loginAttempts.has(key) && loginAttempts.size >= MAX_AUTH_ENTRIES) return { allowed: false, retryAfterSec: 60, reason: 'busy' };
    const entry = loginAttempts.get(key) || { count: 0, firstAt: now, lockedUntil: 0, pending: [] };
    entry.pending = (entry.pending || []).filter(at => now - at < LOGIN_PENDING_TTL_MS);
    loginAttempts.set(key, entry);
    if (entry.lockedUntil && now < entry.lockedUntil) {
        const retryAfterSec = Math.ceil((entry.lockedUntil - now) / 1000);
        return { allowed: false, retryAfterSec, reason: 'locked' };
    }
    if (now - entry.firstAt > LOGIN_WINDOW_MS) {
        entry.count = 0;
        entry.firstAt = now;
        entry.lockedUntil = 0;
    }
    if (entry.count >= LOGIN_MAX_ATTEMPTS) {
        entry.lockedUntil = now + LOGIN_LOCK_MS;
        loginAttempts.set(key, entry);
        return { allowed: false, retryAfterSec: Math.ceil(LOGIN_LOCK_MS / 1000), reason: 'locked' };
    }
    if (entry.count + entry.pending.length >= LOGIN_MAX_ATTEMPTS) {
        return { allowed: false, retryAfterSec: Math.ceil(LOGIN_PENDING_TTL_MS / 1000), reason: 'pending' };
    }
    const token = now;
    entry.pending.push(token);
    return { allowed: true, entry, key, token };
}

function recordLoginFailure(key, entry) {
    const now = Date.now();
    pruneAuthCaches(now);
    if (!loginAttempts.has(key) && loginAttempts.size >= MAX_AUTH_ENTRIES) return;
    const next = loginAttempts.get(key) || entry || { count: 0, firstAt: now, lockedUntil: 0, pending: [] };
    if (Array.isArray(next.pending)) next.pending.shift();
    next.count += 1;
    if (next.count >= LOGIN_MAX_ATTEMPTS) {
        next.lockedUntil = now + LOGIN_LOCK_MS;
    }
    loginAttempts.set(key, next);
}

function clearLoginAttempts(key) {
    loginAttempts.delete(String(key || 'unknown'));
}

function base32Encode(buffer) {
    let bits = 0;
    let value = 0;
    let output = '';
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32_CHARS[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) {
        output += BASE32_CHARS[(value << (5 - bits)) & 31];
    }
    return output;
}

function base32Decode(input) {
    const cleaned = String(input || '').toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
    let bits = 0;
    let value = 0;
    const output = [];
    for (const char of cleaned) {
        const idx = BASE32_CHARS.indexOf(char);
        if (idx === -1) continue;
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            output.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(output);
}

function generateTotpToken(secret, counter) {
    const key = base32Decode(secret);
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(counter));
    const digest = crypto.createHmac('sha1', key).update(buf).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    const binary = ((digest[offset] & 0x7f) << 24)
        | ((digest[offset + 1] & 0xff) << 16)
        | ((digest[offset + 2] & 0xff) << 8)
        | (digest[offset + 3] & 0xff);
    return String(binary % 1_000_000).padStart(6, '0');
}

function generateTotpSecret() {
    return base32Encode(crypto.randomBytes(20));
}

function matchTotpStep(secret, token, window = 1) {
    const normalizedSecret = String(secret || '').replace(/\s+/g, '').toUpperCase();
    const normalizedToken = String(token || '').trim();
    if (!normalizedSecret || !/^\d{6}$/.test(normalizedToken)) {
        return null;
    }
    const counter = Math.floor(Date.now() / 1000 / 30);
    for (let w = -window; w <= window; w += 1) {
        const candidate = generateTotpToken(normalizedSecret, counter + w);
        if (safeEqualString(candidate, normalizedToken)) {
            return counter + w;
        }
    }
    return null;
}

function verifyTotpCode(secret, token, window = 1) {
    return matchTotpStep(secret, token, window) !== null;
}

// Accept each time step at most once per secret, so an observed code cannot be replayed.
function verifyTotpCodeOnce(secret, token, window = 1) {
    const step = matchTotpStep(secret, token, window);
    if (step === null) return false;
    pruneAuthCaches();
    const key = crypto.createHash('sha256').update(String(secret || '').replace(/\s+/g, '').toUpperCase()).digest('hex');
    const previous = usedTotpSteps.get(key);
    if (previous && step <= previous.step) return false;
    usedTotpSteps.set(key, { step, exp: Date.now() + (window * 2 + 2) * 30000 });
    return true;
}

function getTotpUri(email, secret, issuer = 'PlusPapay') {
    const normalizedSecret = String(secret || '').replace(/\s+/g, '').toUpperCase();
    const accountName = `${issuer}:${String(email || 'admin').trim()}`;
    const encodedAccount = encodeURIComponent(accountName);
    const encodedIssuer = encodeURIComponent(issuer);
    return `otpauth://totp/${encodedAccount}?secret=${normalizedSecret}&issuer=${encodedIssuer}&algorithm=SHA1&digits=6&period=30`;
}

function storeTelegramLoginCode(challengeId, code) {
    const key = String(challengeId || '').trim();
    if (!key) return;
    pruneAuthCaches();
    const now = Date.now();
    const previous = tgLoginCodes.get(key);
    if (!previous && tgLoginCodes.size >= MAX_AUTH_ENTRIES) throw authError('验证码请求过多，请稍后重试');
    if (previous) {
        const wait = previous.sentAt + TG_CODE_RESEND_MS - now;
        if (wait > 0) throw authError(`验证码发送过于频繁，请 ${Math.ceil(wait / 1000)} 秒后再试`);
        if (previous.sends >= TG_CODE_MAX_SENDS) throw authError('本次登录的验证码发送次数已达上限，请重新登录');
    }
    tgLoginCodes.set(key, {
        code: String(code),
        exp: now + TG_CODE_TTL_MS,
        sentAt: now,
        sends: (previous?.sends || 0) + 1,
        // Resending must not reset the wrong-code budget of this challenge.
        attempts: previous?.attempts || 0
    });
}

function verifyTelegramLoginCode(challengeId, inputCode) {
    const key = String(challengeId || '').trim();
    const entry = tgLoginCodes.get(key);
    if (!entry) {
        return { ok: false, reason: 'expired' };
    }
    if (Date.now() >= entry.exp) {
        tgLoginCodes.delete(key);
        return { ok: false, reason: 'expired' };
    }
    entry.attempts += 1;
    if (entry.attempts > TG_CODE_MAX_ATTEMPTS) {
        tgLoginCodes.delete(key);
        return { ok: false, reason: 'too_many_attempts' };
    }
    if (!safeEqualString(String(inputCode || '').trim(), entry.code)) {
        tgLoginCodes.set(key, entry);
        return { ok: false, reason: 'invalid' };
    }
    tgLoginCodes.delete(key);
    return { ok: true };
}

function generateTelegramLoginCode() {
    return String(crypto.randomInt(100000, 1000000));
}

function getAvailable2faMethods(authConfig = {}, telegramSettings = {}) {
    const methods = [];
    const totpSecret = String(authConfig.totpSecret || '').trim();
    if (authConfig.totpEnabled && totpSecret) {
        methods.push('totp');
    }
    const botToken = String(telegramSettings.bot_token || '').trim();
    const adminChatId = String(telegramSettings.admin_chat_id || '').trim();
    if (botToken && adminChatId) {
        methods.push('telegram');
    }
    return methods;
}

function resolveLogin2faMethods(authConfig = {}, telegramSettings = {}) {
    const available = getAvailable2faMethods(authConfig, telegramSettings);
    const mode = String(authConfig.login2faMode || 'either').trim().toLowerCase();
    return available.includes(mode) ? [mode] : available;
}

function pickDefaultLogin2faMethod(methods = [], preferred = '') {
    const list = Array.isArray(methods) ? methods : [];
    const pref = String(preferred || '').trim().toLowerCase();
    if (pref && list.includes(pref)) {
        return pref;
    }
    if (list.includes('totp')) {
        return 'totp';
    }
    return list[0] || '';
}

function createRequireSecondaryAuth(store, ensureStoreReady) {
    return async function requireSecondaryAuth(req, res, next) {
        try {
            const payload = verifySecondaryToken(String(req.headers['x-admin-secondary-token'] || '').trim());
            if (!payload) return res.status(403).json({ success: false, secondaryRequired: true, message: '请先验证二级密码' });
            await ensureStoreReady();
            const config = await store.getAdminAuthConfig();
            if (Number(payload.sv) !== config.secondaryPasswordVersion || payload.ip !== getClientMeta(req).ip) {
                return res.status(403).json({ success: false, secondaryRequired: true, message: '二级验证已失效，请重新验证' });
            }
            req.secondaryAuth = payload;
            return next();
        } catch (_) { return res.status(503).json({ success: false, message: '二级验证暂不可用' }); }
    };
}

module.exports = {
    ADMIN_REFRESH_AFTER_MS,
    resolveAdminTokenSecret,
    createPasswordHash,
    verifyPassword,
    issueAdminToken,
    verifyAdminToken,
    issueLoginChallenge,
    verifyLoginChallenge,
    consumeLoginChallenge,
    issueSecondaryToken,
    getClientMeta,
    rateLimitIp,
    verifyPasswordAsync,
    ADMIN_SESSION_MAX_MS,
    normalizeEmail,
    checkLoginRateLimit,
    recordLoginFailure,
    clearLoginAttempts,
    generateTotpSecret,
    verifyTotpCode,
    verifyTotpCodeOnce,
    getTotpUri,
    storeTelegramLoginCode,
    verifyTelegramLoginCode,
    generateTelegramLoginCode,
    getAvailable2faMethods,
    resolveLogin2faMethods,
    pickDefaultLogin2faMethod,
    createRequireSecondaryAuth
};
