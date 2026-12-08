'use strict';

const LOGIN_COOKIES = new Set(['SID', '__Secure-1PSID', '__Secure-3PSID']);
const ALLOWED_SAMESITE = new Set(['Strict', 'Lax', 'None']);

function normalizeOneCookie(c) {
    const name = String(c?.name || '').trim();
    const value = typeof c?.value === 'string' ? c.value : String(c?.value ?? '');
    if (!name) return null;
    let domain = String(c?.domain || '.google.com').trim();
    const host = domain.replace(/^\./, '').toLowerCase();
    if (!(host === 'google.com' || host.endsWith('.google.com'))) return null;
    if (!domain.startsWith('.') && host === 'google.com') domain = '.google.com';
    const cookiePath = String(c?.path || '/').startsWith('/') ? String(c?.path || '/') : '/';
    const rawExp = Number(c?.expires ?? c?.expirationDate);
    const isSession = !Number.isFinite(rawExp) || rawExp <= 0;
    const rawSame = String(c?.sameSite || 'Lax');
    const mappedSame = rawSame.toLowerCase() === 'no_restriction' ? 'None'
        : rawSame.toLowerCase() === 'strict' ? 'Strict'
        : rawSame.toLowerCase() === 'none' ? 'None'
        : 'Lax';
    return {
        name,
        value,
        domain,
        path: cookiePath,
        expires: isSession ? -1 : Math.floor(rawExp),
        httpOnly: Boolean(c?.httpOnly),
        secure: c?.secure !== false,
        sameSite: ALLOWED_SAMESITE.has(mappedSame) ? mappedSame : 'Lax'
    };
}

function parseManualCookies(rawInput) {
    let cookies = [];
    let detectedEmail = null;
    let userAgent = null;

    if (Array.isArray(rawInput)) {
        cookies = rawInput.map(normalizeOneCookie).filter(Boolean);
    } else if (rawInput && typeof rawInput === 'object') {
        if (Array.isArray(rawInput.cookies)) {
            cookies = rawInput.cookies.map(normalizeOneCookie).filter(Boolean);
        }
        if (rawInput.email) detectedEmail = String(rawInput.email).trim().toLowerCase();
        if (rawInput.userAgent) userAgent = String(rawInput.userAgent);
    } else {
        const text = String(rawInput || '').trim();
        if (!text) return { ok: false, error: 'COOKIES_EMPTY', message: '请粘贴 Google Cookie 内容' };
        if (text.startsWith('[') || text.startsWith('{')) {
            try {
                return parseManualCookies(JSON.parse(text));
            } catch (_) {
                return { ok: false, error: 'COOKIES_JSON_INVALID', message: 'Cookie JSON 格式解析失败，请检查完整性' };
            }
        }
        const stripped = text.replace(/^cookie\s*:\s*/i, '');
        for (const part of stripped.split(/;\s*/)) {
            const idx = part.indexOf('=');
            if (idx <= 0) continue;
            const name = part.slice(0, idx).trim();
            const value = part.slice(idx + 1).trim();
            if (!name) continue;
            cookies.push({
                name,
                value,
                domain: '.google.com',
                path: '/',
                expires: -1,
                httpOnly: name.includes('SID'),
                secure: true,
                sameSite: 'Lax'
            });
        }
    }

    const dedup = new Map();
    for (const c of cookies) {
        dedup.set(`${c.name}|${c.domain}|${c.path}`, c);
    }
    const finalList = [...dedup.values()];
    if (!finalList.length) {
        return { ok: false, error: 'NO_VALID_GOOGLE_COOKIE', message: '未识别到有效的 google.com Cookie' };
    }
    const hasLogin = finalList.some(c => LOGIN_COOKIES.has(c.name) && c.value);
    if (!hasLogin) {
        return {
            ok: false,
            error: 'NO_LOGIN_COOKIE',
            message: '缺少关键登录态 Cookie（需包含 SID / __Secure-1PSID / __Secure-3PSID 之一）'
        };
    }
    return { ok: true, cookies: finalList, email: detectedEmail, userAgent };
}

module.exports = { parseManualCookies };
