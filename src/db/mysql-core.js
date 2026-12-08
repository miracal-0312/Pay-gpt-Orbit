// Database transport, administrator security and Orbitcard configuration.
'use strict';
const crypto = require('node:crypto');
const { createPasswordHash } = require('../http/admin-auth');
const mysql = require('mysql2/promise');
const orbitcardConfig = require('../config/orbitcard-config');
const { normalizeAdminPaths } = require('../http/admin-paths');
const SECRET_AAD = Buffer.from('Pay-gpt-Orbit:app_config_secret:v1');

function secretEncryptionKey(env = process.env) {
    const secret = String(env.ADMIN_TOKEN_SECRET || '');
    if (Buffer.byteLength(secret) < 32) return null;
    return crypto.hkdfSync('sha256', Buffer.from(secret), SECRET_AAD, Buffer.from('AES-256-GCM'), 32);
}

function encryptConfigSecret(value, env = process.env) {
    const text = String(value || '');
    if (!text) return '';
    const key = secretEncryptionKey(env);
    if (!key) return text;
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(SECRET_AAD);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return ['gcm1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}

function decryptConfigSecret(value, env = process.env) {
    const text = String(value || '');
    if (!text) return '';
    if (!/^gcm1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(text)) return text;
    const key = secretEncryptionKey(env);
    if (!key) return '';
    try {
        const [, ivText, tagText, contentText] = text.split('.');
        const iv = Buffer.from(ivText, 'base64url'), tag = Buffer.from(tagText, 'base64url'), content = Buffer.from(contentText, 'base64url');
        if (iv.length !== 12 || tag.length !== 16 || content.length > 4096) return '';
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(SECRET_AAD); decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(content), decipher.final()]).toString('utf8');
    } catch (_) {
        return '';
    }
}
let pool = null;
let lockConnections = 0;
function boundedInteger(value, fallback, maximum) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= maximum ? parsed : fallback;
}
const DB_POOL_LIMIT = boundedInteger(process.env.DB_POOL_LIMIT, 20, 200);
const DB_QUEUE_LIMIT = boundedInteger(process.env.DB_QUEUE_LIMIT, 100, 10000);
const DB_LOCK_LIMIT = boundedInteger(process.env.DB_LOCK_LIMIT, 32, 256);
const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = Number(process.env.DB_PORT || 3306);
const DB_NAME = process.env.DB_NAME || 'plus_papay';
const DB_USER = process.env.DB_USER || 'root';
const DB_PASSWORD = process.env.DB_PASSWORD || '';
const DEFAULT_ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'admin@vru.cc').trim().toLowerCase();
const DEFAULT_ADMIN_LOGIN_PATH = String(process.env.ADMIN_LOGIN_PATH || 'admin-login').trim().toLowerCase();
const DEFAULT_ADMIN_PANEL_PATH = String(process.env.ADMIN_PANEL_PATH || 'admin').trim().toLowerCase();
const GPT_API_CONFIG_KEYS = [
    'gpt_api_enabled', 'gpt_api_base_url', 'gpt_api_protocol_version',
    'orbitcard_max_fee', 'orbitcard_product_code', 'orbitcard_product_codes', 'orbitcard_bins', 'orbitcard_max_initial_amount', 'orbitcard_payment_regions', 'orbitcard_plan_prices', 'orbitcard_dynamic_plans'
];

function getPool() {
    if (!pool) {
        pool = mysql.createPool({
            host: DB_HOST,
            port: DB_PORT,
            user: DB_USER,
            password: DB_PASSWORD,
            database: DB_NAME,
            charset: 'utf8mb4',
            waitForConnections: true,
            connectionLimit: DB_POOL_LIMIT,
            maxIdle: Math.min(DB_POOL_LIMIT, boundedInteger(process.env.DB_MAX_IDLE, 5, 200)),
            idleTimeout: 60000,
            maxPreparedStatements: boundedInteger(process.env.DB_STATEMENT_CACHE_LIMIT, 256, 16000),
            queueLimit: DB_QUEUE_LIMIT,
            namedPlaceholders: false,
            multipleStatements: false,
            enableKeepAlive: true,
            keepAliveInitialDelay: 10000
        });
    }

    return pool;
}

// Multi-statement execution is isolated to startup schema initialization.
async function runSchemaScript(sql) {
    const connection = await mysql.createConnection({
        host: DB_HOST, port: DB_PORT, user: DB_USER, password: DB_PASSWORD,
        database: DB_NAME, charset: 'utf8mb4', multipleStatements: true, connectTimeout: 10000
    });
    try {
        const [result] = await connection.query(sql);
        return result;
    } catch (error) {
        throw queryError(error);
    } finally {
        await connection.end().catch(() => connection.destroy());
    }
}

async function openLockConnection() {
    // Reserve before connecting: concurrent connection handshakes count too.
    // Never queue or evict an existing payment owner to admit another request.
    if (lockConnections >= DB_LOCK_LIMIT) throw Object.assign(new Error('支付执行连接已满，请稍后重试'), { code: 'DB_LOCK_BUSY', status: 503 });
    lockConnections++;
    let released = false;
    const release = () => { if (!released) { released = true; lockConnections--; } };
    try {
        const connection = await mysql.createConnection({ host: DB_HOST, port: DB_PORT, user: DB_USER, password: DB_PASSWORD,
            database: DB_NAME, charset: 'utf8mb4', enableKeepAlive: true, keepAliveInitialDelay: 10000,
            connectTimeout: 10000 });
        const destroy = connection.destroy.bind(connection);
        connection.destroy = () => { try { return destroy(); } finally { release(); } };
        connection.once('end', release);
        // Idle transport failures must free the slot and terminate its locks.
        connection.on('error', () => connection.destroy());
        return connection;
    } catch (error) { release(); throw error; }
}

function queryError(error) {
    return Object.assign(new Error(`MySQL 执行失败: ${error?.message || String(error)}`, { cause: error }),
        { code: error?.code, errno: error?.errno });
}

async function executeSql(method, sql, params, options) {
    try {
        const [result] = await (options.connection || getPool())[method](sql, params);
        return result;
    } catch (error) {
        throw queryError(error);
    }
}
const runQuery = (sql, params = [], options = {}) => executeSql('query', sql, params, options);
const runExecute = (sql, params = [], options = {}) => executeSql('execute', sql, params, options);

const withTransaction = require('./mysql-transaction')({ getPool });

async function getConfigValues(keys) {
    if (!keys.length) return {};
    const rows = await runQuery(`SELECT config_key, config_value FROM app_config
        WHERE config_key IN (${keys.map(() => '?').join(', ')})`, keys);
    return Object.fromEntries(rows.map(row => [row.config_key, row.config_value]));
}

async function saveConfigValues(values) {
    const entries = Object.entries(values);
    if (!entries.length) return;
    // Related settings and credential versions are committed in one write.
    await withTransaction(connection => runExecute(`INSERT INTO app_config (config_key, config_value)
        VALUES ${entries.map(() => '(?, ?)').join(', ')}
        ON DUPLICATE KEY UPDATE config_value = VALUES(config_value)`, entries.flat(), { connection }));
}

async function ensureGptApiConfigDefaults() {
    await withTransaction(async connection => {
        const options = { connection };
        const keys = [...GPT_API_CONFIG_KEYS, ...orbitcardConfig.RETIRED_CONFIG_KEYS];
        const rows = await runQuery(`SELECT config_key, config_value FROM app_config WHERE config_key IN (${keys.map(() => '?').join(', ')}) FOR UPDATE`, keys, options);
        const saved = Object.fromEntries(rows.map(row => [row.config_key, row.config_value]));
        const defaults = { gpt_api_enabled: '0', gpt_api_base_url: orbitcardConfig.DEFAULT_BASE_URL,
            orbitcard_max_fee: '',
            orbitcard_product_code: '', orbitcard_max_initial_amount: '',
            orbitcard_product_codes: JSON.stringify(saved.orbitcard_product_code ? [saved.orbitcard_product_code] : []),
            orbitcard_bins: '[]',
            orbitcard_payment_regions: '{}',
            orbitcard_plan_prices: '{}',
            orbitcard_dynamic_plans: '[]',
        };
        for (const [key, value] of Object.entries(defaults)) {
            if (saved[key] == null) await runExecute('INSERT IGNORE INTO app_config (config_key, config_value) VALUES (?, ?)', [key, value], options);
        }
        for (const [key, value] of Object.entries(orbitcardConfig.migrationValues(saved))) {
            await runExecute(`INSERT INTO app_config (config_key, config_value) VALUES (?, ?)
                ON DUPLICATE KEY UPDATE config_value = VALUES(config_value)`, [key, value], options);
        }
        const retired = orbitcardConfig.RETIRED_CONFIG_KEYS;
        await runExecute(`DELETE FROM app_config WHERE config_key IN (${retired.map(() => '?').join(', ')})`, retired, options);
        // Keep legacy credentials until both environment values are present, then remove
        // them from the database. They are never used for requests in either case.
        if (String(process.env.ORBITCARD_API_KEY || '').trim() && String(process.env.ORBITCARD_API_SECRET || '').trim()) {
            await runExecute('DELETE FROM app_config WHERE config_key IN (?, ?)',
                ['gpt_api_key', 'orbitcard_api_secret_ciphertext'], options);
        }
    });
}

async function getGptApiConfig() {
    const map = await getConfigValues(GPT_API_CONFIG_KEYS);
    return {
        provider: 'orbitcard',
        enabled: map.gpt_api_enabled === '1',
        base_url: String(map.gpt_api_base_url || orbitcardConfig.DEFAULT_BASE_URL).trim(),
        api_key: String(process.env.ORBITCARD_API_KEY || '').trim(),
        orbitcard_max_fee: String(map.orbitcard_max_fee || ''),
        orbitcard_product_code: String(map.orbitcard_product_code || ''),
        orbitcard_max_initial_amount: String(map.orbitcard_max_initial_amount || ''),
        orbitcard_product_codes: orbitcardConfig.openingChoices(JSON.parse(map.orbitcard_product_codes
            || JSON.stringify(map.orbitcard_product_code ? [map.orbitcard_product_code] : [])), 'product'),
        orbitcard_bins: orbitcardConfig.openingChoices(JSON.parse(map.orbitcard_bins || '[]'), 'bin'),
        orbitcard_payment_regions: orbitcardConfig.normalizePaymentRegions(JSON.parse(map.orbitcard_payment_regions || '{}')),
        orbitcard_plan_prices: orbitcardConfig.normalizePlanPrices(JSON.parse(map.orbitcard_plan_prices || '{}')),
        orbitcard_dynamic_plans: orbitcardConfig.normalizeDynamicPlans(JSON.parse(map.orbitcard_dynamic_plans || '[]'))
    };
}

async function saveOrbitcardDynamicPlans(plans = []) {
    const normalized = orbitcardConfig.normalizeDynamicPlans(plans);
    await saveConfigValues({ orbitcard_dynamic_plans: JSON.stringify(normalized) });
    return normalized;
}

async function saveGptApiConfig(input = {}) {
    if (Object.hasOwn(input, 'api_key') || Object.hasOwn(input, 'api_secret')) {
        throw new Error('API Key 和 API Secret 只能在服务器环境变量中配置');
    }
    if (Object.keys(input).some(key => key === 'orbitcard_region' || /^orbitcard_(?:price|region)_(?:plus|pro100|pro200|pro500)$/.test(key))) {
        throw new Error('旧版金额或地区字段已停用，请使用 orbitcard_plan_prices 和套餐默认充值地区配置');
    }
    const existing = await getGptApiConfig();
    const cfg = orbitcardConfig.prepareConfig(input, existing, Boolean(String(process.env.ORBITCARD_API_SECRET || '').trim()));
    const values = { gpt_api_enabled: cfg.enabled ? '1' : '0', gpt_api_base_url: cfg.base_url,
        gpt_api_protocol_version: orbitcardConfig.PROTOCOL_VERSION,
        orbitcard_max_fee: cfg.orbitcard_max_fee,
        orbitcard_product_code: cfg.orbitcard_product_code,
        orbitcard_max_initial_amount: cfg.orbitcard_max_initial_amount,
        orbitcard_product_codes: JSON.stringify(cfg.orbitcard_product_codes),
        orbitcard_bins: JSON.stringify(cfg.orbitcard_bins),
        orbitcard_payment_regions: JSON.stringify(cfg.orbitcard_payment_regions),
        orbitcard_plan_prices: JSON.stringify(cfg.orbitcard_plan_prices) };
    await saveConfigValues(values);
}

async function hasColumn(tableName, columnName) {
    const rows = await runQuery(
        `SELECT COUNT(*) AS count
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ?
           AND TABLE_NAME = ?
           AND COLUMN_NAME = ?`,
        [DB_NAME, tableName, columnName]
    );

    return Number(rows[0]?.count || 0) > 0;
}

async function ensureColumn(tableName, columnName, columnDefinition) {
    if (await hasColumn(tableName, columnName)) {
        return;
    }

    await runQuery(`ALTER TABLE \`${tableName}\` ADD COLUMN \`${columnName}\` ${columnDefinition}`);
}

async function getAppConfigValue(configKey, fallbackValue = '') {
    const key = String(configKey), values = await getConfigValues([key]);
    return Object.hasOwn(values, key) ? values[key] ?? fallbackValue : fallbackValue;
}

async function getTelegramConfig() {
    const keys = [
        'telegram_bot_token',
        'telegram_admin_chat_id',
        'telegram_group_chat_id',
        'telegram_notify_admin',
        'telegram_notify_group',
        'telegram_on_success',
        'telegram_on_failure'
    ];
    const map = await getConfigValues(keys);
    return {
        bot_token: decryptConfigSecret(map.telegram_bot_token || '').trim(),
        admin_chat_id: String(map.telegram_admin_chat_id || '').trim(),
        group_chat_id: String(map.telegram_group_chat_id || '').trim(),
        notify_admin: String(map.telegram_notify_admin || '0') === '1',
        notify_group: String(map.telegram_notify_group || '0') === '1',
        on_success: String(map.telegram_on_success || '0') === '1',
        on_failure: String(map.telegram_on_failure || '0') === '1'
    };
}

async function saveTelegramConfig(config = {}) {
    const existing = await getTelegramConfig();
    const rawToken = String(config.bot_token || '').trim();
    if (rawToken && (!/^[A-Za-z0-9:_-]{1,256}$/.test(rawToken) || rawToken.includes('..'))) {
        throw new Error('Telegram Bot Token 格式无效');
    }
    const nextToken = rawToken || existing.bot_token;
    const values = { telegram_bot_token: encryptConfigSecret(nextToken),
        telegram_admin_chat_id: String(config.admin_chat_id || '').trim(), telegram_group_chat_id: String(config.group_chat_id || '').trim(),
        telegram_notify_admin: config.notify_admin ? '1' : '0', telegram_notify_group: config.notify_group ? '1' : '0',
        telegram_on_success: config.on_success ? '1' : '0', telegram_on_failure: config.on_failure ? '1' : '0' };
    await saveConfigValues(values);
}

async function getMaintenanceModeState() {
    const configMap = await getConfigValues(['maintenance_mode', 'maintenance_mode_drain']);
    return {
        enabled: String(configMap.maintenance_mode || '0') === '1',
        drain: String(configMap.maintenance_mode_drain || '0') === '1'
    };
}

async function getAdminAuthConfig() {
    const map = await getConfigValues([
        'admin_password_hash', 'admin_password_version', 'admin_email',
        'admin_secondary_password_hash', 'admin_secondary_password_version',
        'admin_totp_secret', 'admin_totp_enabled', 'telegram_on_admin_login', 'admin_2fa_login_mode', 'telegram_bot_token'
    ]);
    const totpSecret = decryptConfigSecret(map.admin_totp_secret || '');
    const totpEnabled = String(map.admin_totp_enabled || '0') === '1';

    return {
        email: String(map.admin_email || DEFAULT_ADMIN_EMAIL).trim().toLowerCase(),
        passwordHash: String(map.admin_password_hash || ''),
        passwordVersion: Math.max(1, Number(map.admin_password_version || 1)),
        secondaryPasswordHash: String(map.admin_secondary_password_hash || ''),
        secondaryPasswordVersion: Math.max(1, Number(map.admin_secondary_password_version || 1)),
        totpSecret,
        totpEnabled,
        // A stored 2FA secret that no longer decrypts (e.g. ADMIN_TOKEN_SECRET was rotated) must not
        // silently downgrade login to password only.
        secondFactorUnreadable: (totpEnabled && !totpSecret)
            || Boolean(String(map.telegram_bot_token || '').trim() && !decryptConfigSecret(map.telegram_bot_token)),
        notifyAdminLogin: String(map.telegram_on_admin_login || '1') !== '0',
        login2faMode: ['either', 'totp', 'telegram'].includes(String(map.admin_2fa_login_mode || '').trim().toLowerCase())
            ? String(map.admin_2fa_login_mode || 'either').trim().toLowerCase()
            : 'either'
    };
}

async function saveAdmin2faLoginMode(mode) {
    const normalized = String(mode || '').trim().toLowerCase();
    if (!['either', 'totp', 'telegram'].includes(normalized)) {
        throw new Error('无效的登录验证方式');
    }
    await saveConfigValues({ admin_2fa_login_mode: normalized });
    return normalized;
}

async function getAdminPaths() {
    const map = await getConfigValues(['admin_login_path', 'admin_panel_path']);
    return normalizeAdminPaths({
        loginPath: map.admin_login_path || DEFAULT_ADMIN_LOGIN_PATH,
        panelPath: map.admin_panel_path || DEFAULT_ADMIN_PANEL_PATH
    });
}

async function saveAdminPaths({ loginPath, panelPath }) {
    const normalized = normalizeAdminPaths({ loginPath, panelPath });
    await saveConfigValues({ admin_login_path: normalized.loginPath, admin_panel_path: normalized.panelPath });
    return normalized;
}

async function updateAdminEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) || normalized.length > 254) {
        throw new Error('管理员邮箱格式无效');
    }
    const authConfig = await getAdminAuthConfig();
    const nextVersion = Math.max(1, Number(authConfig.passwordVersion || 1)) + 1;
    await saveConfigValues({ admin_email: normalized, admin_password_version: String(nextVersion) });
    return { email: normalized, passwordVersion: nextVersion };
}

async function updateAdminSecondaryPassword(password) {
    const nextHash = createPasswordHash(password);
    const authConfig = await getAdminAuthConfig();
    const nextVersion = Math.max(1, Number(authConfig.secondaryPasswordVersion || 1)) + 1;
    await saveConfigValues({ admin_secondary_password_hash: nextHash, admin_secondary_password_version: String(nextVersion) });
    return { secondaryPasswordVersion: nextVersion };
}

async function saveAdminTotpConfig({ secret, enabled }) {
    await saveConfigValues({ admin_totp_secret: encryptConfigSecret(String(secret || '')), admin_totp_enabled: enabled ? '1' : '0' });
}

async function insertAdminLoginLog({
    event,
    adminEmail = '',
    ip = '',
    userAgent = '',
    fingerprint = '',
    detail = ''
}) {
    await runExecute(
        `INSERT INTO admin_login_logs (event, admin_email, ip, user_agent, fingerprint, detail)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
            String(event || 'unknown').slice(0, 32),
            String(adminEmail || '').slice(0, 128) || null,
            String(ip || '').slice(0, 45) || null,
            String(userAgent || '').slice(0, 512) || null,
            String(fingerprint || '').slice(0, 128) || null,
            String(detail || '').slice(0, 512) || null
        ]
    );
}

async function listAdminLoginLogs(limit = 100, offset = 0) {
    const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const rows = await runQuery(
        `SELECT id, event, admin_email, ip, user_agent, fingerprint, detail, created_at
         FROM admin_login_logs
         ORDER BY id DESC
         LIMIT ? OFFSET ?`,
        [safeLimit, safeOffset]
    );
    const countRows = await runQuery(`SELECT COUNT(*) AS total FROM admin_login_logs`);
    return {
        logs: rows,
        total: Number(countRows[0]?.total || 0),
        limit: safeLimit,
        offset: safeOffset
    };
}

// Ends every admin session without changing credentials (server-side logout for the single admin).
async function revokeAdminSessions() {
    const authConfig = await getAdminAuthConfig();
    const nextVersion = Math.max(1, Number(authConfig.passwordVersion || 1)) + 1;
    await saveConfigValues({ admin_password_version: String(nextVersion) });
    return { passwordVersion: nextVersion };
}

async function updateAdminPassword(password) {
    const nextHash = createPasswordHash(password);
    const authConfig = await getAdminAuthConfig();
    const nextVersion = Math.max(1, Number(authConfig.passwordVersion || 1)) + 1;

    await saveConfigValues({ admin_password_hash: nextHash, admin_password_version: String(nextVersion) });

    return {
        passwordHash: nextHash,
        passwordVersion: nextVersion
    };
}
module.exports = { getPool, openLockConnection, runSchemaScript, createPasswordHash, encryptConfigSecret, decryptConfigSecret, runQuery, runExecute, withTransaction, ensureGptApiConfigDefaults, getGptApiConfig, saveGptApiConfig, saveOrbitcardDynamicPlans, ensureColumn, getAppConfigValue, getConfigValues, saveConfigValues, getTelegramConfig, saveTelegramConfig, getMaintenanceModeState, getAdminAuthConfig, saveAdmin2faLoginMode, getAdminPaths, saveAdminPaths, updateAdminEmail, updateAdminSecondaryPassword, saveAdminTotpConfig, insertAdminLoginLog, listAdminLoginLogs, updateAdminPassword, revokeAdminSessions, close: async () => { if (pool) await pool.end(); }, connectionInfo: { host: DB_HOST, port: DB_PORT, database: DB_NAME, user: DB_USER } };
