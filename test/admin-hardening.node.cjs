'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const express = require('express');

function freshAuth() {
    const file = path.resolve(__dirname, '../src/http/admin-auth.js');
    delete require.cache[file];
    return require(file);
}

function withSecret(t) {
    const previous = process.env.ADMIN_TOKEN_SECRET;
    process.env.ADMIN_TOKEN_SECRET = 'h'.repeat(32);
    t.after(() => { if (previous === undefined) delete process.env.ADMIN_TOKEN_SECRET; else process.env.ADMIN_TOKEN_SECRET = previous; });
}

test('credential rate limits share one budget per IPv6 /64 and keep IPv4 addresses distinct', () => {
    const auth = freshAuth();
    assert.equal(auth.rateLimitIp('2001:db8:1:2:aaaa::1'), auth.rateLimitIp('2001:db8:1:2:ffff:1:2:3'));
    assert.equal(auth.rateLimitIp('2001:db8:1:2::'), '2001:db8:1:2::/64');
    assert.notEqual(auth.rateLimitIp('2001:db8:1:2::1'), auth.rateLimitIp('2001:db8:1:3::1'));
    assert.equal(auth.rateLimitIp('::ffff:203.0.113.5'), '203.0.113.5');
    assert.equal(auth.rateLimitIp('203.0.113.5'), '203.0.113.5');
    assert.equal(auth.rateLimitIp('::1'), '0:0:0:0::/64');
});

test('concurrent credential checks cannot exceed the failure budget before results are recorded', () => {
    const auth = freshAuth();
    const admitted = Array.from({ length: 8 }, () => auth.checkLoginRateLimit('race-ip'));
    assert.equal(admitted.filter(rate => rate.allowed).length, 5);
    assert.equal(admitted[5].reason, 'pending');
    for (const rate of admitted.filter(item => item.allowed)) auth.recordLoginFailure(rate.key, rate.entry);
    assert.equal(auth.checkLoginRateLimit('race-ip').reason, 'locked');
});

test('async password verification matches the stored scrypt hash', async () => {
    const auth = freshAuth();
    const hash = auth.createPasswordHash('CorrectPass123');
    assert.equal(await auth.verifyPasswordAsync('CorrectPass123', hash), true);
    assert.equal(await auth.verifyPasswordAsync('wrong', hash), false);
    assert.equal(await auth.verifyPasswordAsync('x', 'plain'), false);
});

test('admin sessions cannot be refreshed past the absolute ceiling', t => {
    withSecret(t);
    const auth = freshAuth();
    const fresh = auth.issueAdminToken(1, 'a@example.test');
    assert.ok(auth.verifyAdminToken(fresh.token));
    const nearlyExpired = Date.now() - auth.ADMIN_SESSION_MAX_MS + 60 * 1000;
    const late = auth.issueAdminToken(1, 'a@example.test', nearlyExpired);
    assert.ok(late.payload.exp - Date.now() <= 60 * 1000);
    assert.equal(auth.issueAdminToken(1, 'a@example.test', Date.now() - auth.ADMIN_SESSION_MAX_MS - 1), null);
});

test('Gemini upstream changes are limited to allowed hosts and the saved key never goes elsewhere', async () => {
    const { normalizeUpstreamUrl } = require('../src/gemini/gemini-config');
    const env = { GEMINI_ALLOWED_HOSTS: 'partner.example' };
    assert.equal(normalizeUpstreamUrl('https://gemini.vpss.eu.cc', { enforceAllowlist: true, env }), 'https://gemini.vpss.eu.cc');
    assert.equal(normalizeUpstreamUrl('https://api.partner.example', { enforceAllowlist: true, env }), 'https://api.partner.example');
    assert.throws(() => normalizeUpstreamUrl('https://evil.example', { enforceAllowlist: true, env }), /白名单/);
    assert.throws(() => normalizeUpstreamUrl('https://gemini.vpss.eu.cc.evil.example', { enforceAllowlist: true, env }), /白名单/);

    const { createGeminiUpstreamClient } = require('../src/gemini/gemini-upstream-client');
    const calls = [];
    const client = createGeminiUpstreamClient({
        getConfig: async () => ({ upstream_url: 'https://gemini.vpss.eu.cc', upstream_api_key: 'saved-secret' }),
        fetchImpl: async (url, init) => { calls.push({ url, key: init.headers['X-API-Key'] }); return new Response('{"user":{}}', { status: 200, headers: { 'Content-Type': 'application/json' } }); }
    });
    const refused = await client.testConnection({ upstream_url: 'https://evil.example' });
    assert.equal(refused.ok, false);
    const otherAllowedHost = await client.testConnection({ upstream_url: 'https://gemini.vpss.eu.cc/v2' });
    assert.equal(otherAllowedHost.ok, false);
    assert.match(otherAllowedHost.detail, /API Key/);
    assert.equal(calls.length, 0);
    await client.testConnection({ upstream_url: 'https://gemini.vpss.eu.cc/v2', upstream_api_key: 'new-key' });
    assert.ok(calls.every(call => call.key === 'new-key'));
});

async function startAdmin(t, config, extraStore = {}) {
    withSecret(t);
    const logs = [];
    const store = {
        getAdminPaths: async () => ({ loginPath: 'secret-login', panelPath: 'secret-panel' }),
        getAdminAuthConfig: async () => config,
        getTelegramConfig: async () => ({}),
        insertAdminLoginLog: async entry => { logs.push(entry); },
        saveConfig: async () => {},
        revokeAdminSessions: async () => { config.passwordVersion += 1; },
        ...extraStore
    };
    const app = express();
    app.use(express.json());
    require('../src/http/admin-http')(app, { store, ensureStoreReady: async () => {}, getTotalActiveJobs: () => 0 });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (route, body, headers = {}) => {
        const res = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
        return { status: res.status, data: await res.json() };
    };
    return { post, logs, base };
}

test('login refuses to fall back to password only when the stored 2FA secret cannot be decrypted', async t => {
    const auth = require('../src/http/admin-auth');
    const config = { email: 'admin@example.test', passwordVersion: 1, secondaryPasswordVersion: 1,
        passwordHash: auth.createPasswordHash('CorrectPass123'), secondaryPasswordHash: auth.createPasswordHash('SecondaryPass123'),
        totpSecret: '', totpEnabled: true, secondFactorUnreadable: true, login2faMode: 'either' };
    const { post, logs } = await startAdmin(t, config);
    const login = await post('/api/admin/login', { email: config.email, password: 'CorrectPass123' });
    assert.equal(login.status, 503);
    assert.equal(login.data.token, undefined);
    assert.ok(logs.some(entry => entry.event === 'login_blocked'));
});

test('logout revokes the session server-side and sensitive changes need the secondary token and are audited', async t => {
    const auth = require('../src/http/admin-auth');
    const config = { email: 'admin@example.test', passwordVersion: 1, secondaryPasswordVersion: 1,
        passwordHash: auth.createPasswordHash('CorrectPass123'), secondaryPasswordHash: auth.createPasswordHash('SecondaryPass123'),
        totpSecret: '', totpEnabled: false, login2faMode: 'either' };
    const { post, logs } = await startAdmin(t, config);
    const token = auth.issueAdminToken(1, config.email).token;
    const bearer = { Authorization: `Bearer ${token}` };

    assert.equal((await post('/api/admin/config', { maintenance_mode: true }, bearer)).status, 403);
    const secondary = auth.issueSecondaryToken(1, '127.0.0.1').token;
    const saved = await post('/api/admin/config', { maintenance_mode: true }, { ...bearer, 'x-admin-secondary-token': secondary });
    assert.equal(saved.status, 200);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(logs.some(entry => entry.event === 'service_config' && /维护模式 开/.test(entry.detail)));

    assert.equal((await post('/api/admin/logout', {}, bearer)).status, 200);
    assert.equal((await post('/api/admin/logout', {}, bearer)).status, 401);
});
