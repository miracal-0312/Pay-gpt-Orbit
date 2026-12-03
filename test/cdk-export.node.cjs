'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { once } = require('node:events');

function load(name, mocks = {}) {
    if (name === 'src/server.js') mocks = { './config/load-env': () => false, ...mocks };
    const filename = path.resolve(__dirname, '..', name);
    const module = { exports: {} }, real = createRequire(filename);
    new Function('require', 'module', 'exports', '__dirname', fs.readFileSync(filename, 'utf8'))(
        id => Object.hasOwn(mocks, id) ? mocks[id] : real(id), module, module.exports, path.dirname(filename));
    return module.exports;
}

test('CDK queries filter in SQL and export advances past the list cap by ID', async () => {
    const calls = [];
    const core = { runQuery: async (sql, params) => { calls.push({ sql, params }); return [{ id: 50, cdk_code: 'KC-TEST', plan_type: 'pro200', task_status: null, orbitcard_state: null }]; } };
    const store = load('src/db/mysql-store.js', {
        './mysql-core': core,
        './orbitcard-card-store': () => ({}),
        './orbitcard-cdk-store': () => ({})
    });
    const list = await store.listCdks('pro200');
    assert.equal(list[0].plan_type, 'pro200');
    assert.match(calls[0].sql, /c\.plan_type = \?\s+ORDER BY c\.id DESC LIMIT 2000/);
    assert.deepEqual(calls[0].params, ['pro200']);
    const page = await store.listCdksExportPage('pro200', 51);
    assert.equal(page[0].id, 50);
    assert.match(calls[1].sql, /c\.plan_type = \? AND c\.id < \? ORDER BY c\.id DESC LIMIT 500/);
    assert.deepEqual(calls[1].params, ['pro200', 51]);
});

test('CDK is redeemed only after confirmed success; export marks exact IDs in one transaction', async () => {
    const queries = [], writes = [];
    let taskState = 'pending', missing = false;
    const core = {
        runQuery: async (sql, params) => {
            queries.push([sql, params]);
            if (sql.startsWith('SELECT id FROM cdk_codes')) return missing ? [] : params.map(id => ({ id }));
            if (sql.startsWith('SELECT * FROM cdk_codes') && sql.includes('FOR UPDATE')) {
                return [{ cdk_code: 'KC-TEST', shipped_at: '2026-01-01 00:00:00', used_at: null }];
            }
            return [{ id: 7, cdk_code: 'KC-TEST', plan_type: 'plus', used_at: 'reserved',
                task_status: taskState === 'success' ? 'success' : 'running', orbitcard_state: taskState }];
        },
        runExecute: async (sql, params) => { writes.push([sql, params]); return { affectedRows: params.length }; },
        withTransaction: async callback => callback({ testConnection: true })
    };
    const store = load('src/db/mysql-store.js', {
        './mysql-core': core,
        './orbitcard-card-store': () => ({}),
        './orbitcard-cdk-store': () => ({})
    });
    assert.equal((await store.listCdks())[0].status, 'processing');
    taskState = 'success';
    assert.equal((await store.listCdks())[0].status, 'redeemed');
    await store.markCdksShipped([7, 8]);
    assert.match(queries.at(-1)[0], /SELECT id FROM cdk_codes.*FOR UPDATE/);
    assert.match(writes[0][0], /shipped_at = COALESCE\(shipped_at, CURRENT_TIMESTAMP\)/);
    assert.deepEqual(writes[0][1], [7, 8]);
    await assert.rejects(store.markCdksShipped([7, 7]), /ID/);
    missing = true;
    await assert.rejects(store.markCdksShipped([9]), /状态发生变化/);
    await assert.rejects(store.deleteCdk('KC-TEST'), /已出库/);
    assert.equal(writes.length, 1);
});

test('admin CSV export requires both tokens, filters plans and includes rows beyond 2000', async t => {
    const originalSecret = process.env.ADMIN_TOKEN_SECRET;
    process.env.ADMIN_TOKEN_SECRET = 'c'.repeat(32);
    t.after(() => { if (originalSecret === undefined) delete process.env.ADMIN_TOKEN_SECRET; else process.env.ADMIN_TOKEN_SECRET = originalSecret; });
    const rows = Array.from({ length: 2101 }, (_, i) => ({ id: 2202 - i, code: `KC-PLUS-${i}`, plan_type: 'plus',
        plan_label: 'ChatGPT Plus', status: 'unused', shipped: false, created_at: new Date('2026-01-01T00:00:00Z') }));
    rows.push({ id: 1, code: '=HYPERLINK("bad")', plan_type: 'pro100', plan_label: 'ChatGPT Pro 100', status: 'redeemed',
        shipped: false, created_at: new Date('2026-01-01T00:00:00Z') });
    const requests = [], shippedBatches = [];
    const store = {
        ensureReady: async () => {},
        getAdminPaths: async () => ({ loginPath: 'admin-login', panelPath: 'admin' }),
        getAdminAuthConfig: async () => ({ passwordVersion: 1, secondaryPasswordVersion: 1 }),
        getMaxConcurrentActivations: async () => 1,
        listCdks: async plan => rows.filter(row => !plan || row.plan_type === plan).slice(0, 2000),
        listCdksExportPage: async (plan, beforeId) => {
            requests.push([plan, beforeId]);
            return rows.filter(row => (!plan || row.plan_type === plan) && (beforeId === null || row.id < beforeId)).slice(0, 500);
        },
        markCdksShipped: async ids => {
            shippedBatches.push([...ids]);
            for (const row of rows.filter(row => ids.includes(row.id))) row.shipped = true;
        }
    };
    const { app } = load('src/server.js', { './db/mysql-store': store, './logging/runtime-log': { push() {}, initialize() {} } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const auth = require('../src/http/admin-auth');
    const bearer = auth.issueAdminToken(1, 'admin@example.test').token;
    const secondary = auth.issueSecondaryToken(1, '127.0.0.1').token;
    const headers = { Authorization: `Bearer ${bearer}`, 'x-admin-secondary-token': secondary };
    assert.equal((await fetch(base + '/api/admin/cdks/export', { method: 'POST' })).status, 401);
    assert.equal((await fetch(base + '/api/admin/cdks/export', { method: 'POST', headers: { Authorization: headers.Authorization } })).status, 403);
    assert.equal((await fetch(base + '/api/admin/cdks/export?plan_type=other', { method: 'POST', headers })).status, 400);
    assert.equal((await fetch(base + '/api/admin/cdks/export', { headers })).status, 404);
    assert.equal((await fetch(base + '/api/admin/cdks/KC-PLUS-0/ship', { method: 'POST', headers })).status, 404);
    assert.equal((await fetch(base + '/api/admin/cdks?plan_type=other', { headers })).status, 400);
    const list = await (await fetch(base + '/api/admin/cdks?plan_type=plus', { headers })).json();
    assert.equal(list.length, 2000);
    assert.ok(list.every(row => row.plan_type === 'plus'));
    assert.equal(shippedBatches.length, 0);
    const exported = await fetch(base + '/api/admin/cdks/export?plan_type=plus', { method: 'POST', headers });
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get('content-disposition'), /\.csv"$/);
    assert.equal(exported.headers.get('cache-control'), 'no-store');
    const bytes = Buffer.from(await exported.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const csv = bytes.toString('utf8');
    assert.ok(csv.startsWith('\uFEFF"卡密","套餐","状态","出库","创建时间"\r\n'));
    assert.equal(csv.trim().split('\r\n').length, 2102);
    assert.ok(csv.includes('KC-PLUS-2100'));
    assert.ok(!csv.includes('HYPERLINK'));
    assert.ok(csv.includes('"已出库"'));
    assert.equal(shippedBatches.length, 1);
    assert.equal(shippedBatches[0].length, 2101);
    assert.ok(rows.filter(row => row.plan_type === 'plus').every(row => row.shipped));
    assert.equal(rows.at(-1).shipped, false);
    assert.deepEqual(requests.map(([plan]) => plan), Array(5).fill('plus'));
    const pro = await (await fetch(base + '/api/admin/cdks/export?plan_type=pro100', { method: 'POST', headers })).text();
    assert.match(pro, /"'=HYPERLINK\(""bad""\)"/);
    assert.ok(pro.includes('"已核销"'));
    assert.equal(rows.at(-1).shipped, true);
    assert.equal(pro.trim().split('\r\n').length, 2);

    // Sparse matches must advance past empty source pages, even beyond the UI cap.
    rows[505].shipped = false;
    rows[2100].shipped = false;
    rows[1700].shipped = false;
    rows[1700].status = 'processing';
    const criteria = 'plan_type=plus&status=unused&shipped=false';
    const matching = await (await fetch(base + '/api/admin/cdks?' + criteria, { headers })).json();
    assert.deepEqual(matching.map(row => row.id), [rows[505].id, rows[2100].id]);
    const beforeExport = shippedBatches.length;
    const preview = await fetch(base + '/api/admin/cdks/export?' + criteria + '&format=secret&quantity=1&mark_shipped=false', { method: 'POST', headers });
    assert.equal(preview.status, 200);
    assert.equal(await preview.text(), `secret\r\n"${rows[505].code}"\r\n`);
    assert.equal(shippedBatches.length, beforeExport);
    assert.equal(rows[505].shipped, false);
    const detail = await (await fetch(base + '/api/admin/cdks/export?' + criteria + '&format=detail&quantity=1&mark_shipped=false', { method: 'POST', headers })).text();
    assert.ok(detail.includes('"未出库"'));
    assert.ok(!detail.includes('"已出库"'));

    for (const row of [rows[505], rows[2100]]) {
        const selected = await fetch(base + '/api/admin/cdks/export?' + criteria + '&format=secret&quantity=1&mark_shipped=true', { method: 'POST', headers });
        assert.equal(selected.status, 200);
        assert.equal(await selected.text(), `secret\r\n"${row.code}"\r\n`);
        assert.deepEqual(shippedBatches.at(-1), [row.id]);
    }
    assert.equal(rows[1700].shipped, false, 'occupied cards must not be exported as unused');
    const empty = await fetch(base + '/api/admin/cdks/export?' + criteria, { method: 'POST', headers });
    assert.equal(empty.status, 404);
    assert.match((await empty.json()).message, /没有符合/);
    assert.equal(shippedBatches.length, beforeExport + 2);

    const occupied = await (await fetch(base + '/api/admin/cdks/export?plan_type=plus&status=processing&shipped=false&quantity=100&mark_shipped=false', { method: 'POST', headers })).text();
    assert.equal(occupied.trim().split('\r\n').length, 2, 'export available matches when fewer than the requested count');
    assert.ok(occupied.includes(rows[1700].code));
    const redeemed = await (await fetch(base + '/api/admin/cdks?status=redeemed&shipped=true', { headers })).json();
    assert.deepEqual(redeemed.map(row => row.id), [1]);
    const escaped = await (await fetch(base + '/api/admin/cdks/export?plan_type=pro100&format=secret&mark_shipped=false', { method: 'POST', headers })).text();
    assert.match(escaped, /"'=HYPERLINK\(""bad""\)"/);

    const pageReads = requests.length;
    for (const invalid of ['status=bad', 'shipped=0', 'format=txt', 'mark_shipped=yes', 'quantity=0', 'quantity=-1',
        'quantity=1.5', 'quantity=100001', 'quantity=1e2', 'quantity=abc', 'quantity=1&quantity=2', 'status=unused&status=redeemed']) {
        assert.equal((await fetch(base + '/api/admin/cdks/export?' + invalid, { method: 'POST', headers })).status, 400, invalid);
    }
    assert.equal((await fetch(base + '/api/admin/cdks?status=bad', { headers })).status, 400);
    assert.equal(requests.length, pageReads, 'invalid options must not read or modify cards');
    assert.equal(shippedBatches.length, beforeExport + 2);
});

test('CDK catalog and generation accept live standard GPT plans (including dynamic plans) and exclude seat-quantity/non-GPT plans', async t => {
    const oldSecret = process.env.ADMIN_TOKEN_SECRET;
    process.env.ADMIN_TOKEN_SECRET = 'd'.repeat(32);
    t.after(() => { if (oldSecret === undefined) delete process.env.ADMIN_TOKEN_SECRET; else process.env.ADMIN_TOKEN_SECRET = oldSecret; });
    const orbitcard = require('../src/orbitcard/orbitcard-client');
    const oldFetchPlans = orbitcard.fetchPlans;
    orbitcard.fetchPlans = async () => ({ success: true, plans: [
        { type: 'gpt-go', name: 'GO' },
        { type: 'gpt-plus', name: 'Plus' },
        { type: 'chatgptplusplan-50pct-off', name: 'Plus 半价' },
        { type: 'gpt-pro-5x', name: 'Pro 100' },
        { type: 'chatgptteamplan-month', name: 'Team 月付', requires_seat_quantity: true },
        { type: 'grok-super-monthly', name: 'Grok', service_code: 'grok' },
        { type: 'gpt-credits-250', name: '点数 250', category: 'credits' },
        { type: 'chatgptplusplan-annual-promo-2027', name: 'Plus 年付特惠' }
    ] });
    t.after(() => { orbitcard.fetchPlans = oldFetchPlans; });
    const inserted = [];
    const savedDynamic = [];
    const store = {
        ensureReady: async () => {},
        getAdminPaths: async () => ({ loginPath: 'admin-login', panelPath: 'admin' }),
        getAdminAuthConfig: async () => ({ passwordVersion: 1, secondaryPasswordVersion: 1 }),
        getMaxConcurrentActivations: async () => 1,
        getGptApiConfig: async () => ({ base_url: 'https://orbitcard.cc', api_key: 'test' }),
        saveOrbitcardDynamicPlans: async plans => { savedDynamic.push(plans); return plans; },
        insertCdks: async (codes, options) => { inserted.push({ codes, options }); return { insertedCount: codes.length }; }
    };
    const { app } = load('src/server.js', { './db/mysql-store': store, './logging/runtime-log': { push() {}, initialize() {} } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const auth = require('../src/http/admin-auth');
    const headers = { Authorization: `Bearer ${auth.issueAdminToken(1, 'admin@example.test').token}`,
        'x-admin-secondary-token': auth.issueSecondaryToken(1, '127.0.0.1').token,
        'Content-Type': 'application/json' };
    const catalog = await (await fetch(base + '/api/admin/cdks/plans', { headers })).json();
    assert.deepEqual(catalog.plans.map(plan => plan.type), ['go', 'plus', 'plus_50off', 'pro100', 'credits250', 'chatgptplusplan-annual-promo-2027']);
    assert.deepEqual(savedDynamic.at(-1).map(plan => plan.type), ['chatgptplusplan-annual-promo-2027']);
    for (const bad of ['gpt-go', 'chatgptteamplan-month', 'grok-super-monthly', 'pro200']) {
        const rejected = await fetch(base + '/api/admin/cdks/generate', { method: 'POST', headers,
            body: JSON.stringify({ count: 1, plan_type: bad }) });
        assert.notEqual(rejected.status, 200, bad);
    }
    assert.equal(inserted.length, 0);
    const accepted = await (await fetch(base + '/api/admin/cdks/generate', { method: 'POST', headers,
        body: JSON.stringify({ count: 1, plan_type: 'pro100' }) })).json();
    assert.equal(accepted.success, true);
    assert.deepEqual(inserted[0].options, { type: '自助', plan_type: 'pro100' });
    assert.match(inserted[0].codes[0], /^YZW-[A-Z2-9]{12}-PRO100$/);
    const acceptedGo = await (await fetch(base + '/api/admin/cdks/generate', { method: 'POST', headers,
        body: JSON.stringify({ count: 1, plan_type: 'go' }) })).json();
    assert.equal(acceptedGo.success, true);
    assert.match(inserted[1].codes[0], /^YZW-[A-Z2-9]{12}-GO$/);
    const acceptedDynamic = await (await fetch(base + '/api/admin/cdks/generate', { method: 'POST', headers,
        body: JSON.stringify({ count: 1, plan_type: 'chatgptplusplan-annual-promo-2027' }) })).json();
    assert.equal(acceptedDynamic.success, true);
    assert.ok(inserted[2].codes[0].length <= 32);
    assert.match(inserted[2].codes[0], /^YZW-[A-Z2-9]{12}-[A-Z0-9_-]{1,15}$/);
});
