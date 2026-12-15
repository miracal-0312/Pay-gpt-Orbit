'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./mysql-core');
const { normalizeCdkPlanType, planLabel } = require('../config/plan-registry');
const { summary } = require('../orbitcard/orbitcard-client');
const { projectBusinessOrder } = require('../payments/order-business-status');
const { runQuery, runExecute, withTransaction, ensureColumn } = core;

async function initializeBaseData() {
    const rows = await runQuery('SELECT config_key, config_value FROM app_config');
    const saved = Object.fromEntries(rows.map(row => [row.config_key, row.config_value]));
    const defaults = {
        admin_email: process.env.ADMIN_EMAIL || 'admin@vru.cc', admin_password_version: '1',
        admin_secondary_password_version: '1', admin_totp_secret: '', admin_totp_enabled: '0',
        admin_2fa_login_mode: 'either', telegram_on_admin_login: '1',
        admin_login_path: process.env.ADMIN_LOGIN_PATH || 'admin-login',
        admin_panel_path: process.env.ADMIN_PANEL_PATH || 'admin',
        max_concurrent_activations: '1', maintenance_mode: '0', maintenance_mode_drain: '0',
        telegram_bot_token: '', telegram_admin_chat_id: '', telegram_group_chat_id: '',
        telegram_notify_admin: '0', telegram_notify_group: '0', telegram_on_success: '0', telegram_on_failure: '0'
    };
    for (const [key, env] of [['admin_password_hash', 'ADMIN_PASSWORD'], ['admin_secondary_password_hash', 'ADMIN_SECONDARY_PASSWORD']]) {
        if (!saved[key]) {
            if (String(process.env[env] || '').length < 8) throw new Error(`首次安装请配置至少 8 位的 ${env}`);
            defaults[key] = core.createPasswordHash(process.env[env]);
        }
    }
    await withTransaction(async connection => {
        for (const [key, value] of Object.entries(defaults)) {
            const sql = key.endsWith('_password_hash')
                ? "INSERT INTO app_config (config_key, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value = IF(config_value IS NULL OR config_value = '', VALUES(config_value), config_value)"
                : 'INSERT IGNORE INTO app_config (config_key, config_value) VALUES (?, ?)';
            await runExecute(sql, [key, value], { connection });
        }
    });
}

async function ensureLegacyColumns() {
    // Add only fields needed by this service. Existing historical tables are never dropped.
    const manualColumns = { manual_result: 'VARCHAR(16) NULL', manual_result_reason: 'VARCHAR(255) NULL',
        manual_result_by: 'VARCHAR(128) NULL', manual_result_at: 'DATETIME(3) NULL',
        manual_local_released_at: 'DATETIME(3) NULL', manual_local_released_by: 'VARCHAR(128) NULL',
        manual_local_release_reason: 'VARCHAR(255) NULL' };
    const localReleaseColumns = { local_released_at: 'DATETIME(3) NULL', local_released_by: 'VARCHAR(128) NULL',
        local_release_reason: 'VARCHAR(255) NULL' };
    const columns = {
        orbitcard_managed_cards: { successful_order_count: 'INT UNSIGNED NOT NULL DEFAULT 0', authorization_count: 'INT UNSIGNED NULL', authorizations_checked_at: 'DATETIME(3) NULL',
            retirement_key: 'VARCHAR(80) NULL', retirement_state: 'VARCHAR(16) NULL',
            disabled_at: 'DATETIME(3) NULL', disabled_code: 'VARCHAR(128) NULL',
            disabled_reason: 'VARCHAR(255) NULL', disabled_job_key: 'VARCHAR(128) NULL' },
        orbitcard_card_issues: { ...localReleaseColumns, replacement_for_card_id: 'BIGINT UNSIGNED NULL', replacement_for_job_key: "VARCHAR(128) NOT NULL DEFAULT ''" },
        orbitcard_card_fundings: localReleaseColumns,
        order_manual_actions: { release_local_hold: 'TINYINT(1) NOT NULL DEFAULT 0' },
        app_config: { created_at: 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP', updated_at: 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP' },
        cdk_codes: { is_active: 'TINYINT(1) NOT NULL DEFAULT 1', shipped_at: 'TIMESTAMP NULL', used_at: 'TIMESTAMP NULL',
            manual_redeemed_at: 'TIMESTAMP NULL', manual_redeemed_by: 'VARCHAR(255) NULL', manual_redemption_reason: 'VARCHAR(255) NULL',
            type: "VARCHAR(16) NOT NULL DEFAULT '自助'", plan_type: "VARCHAR(16) NOT NULL DEFAULT 'plus'", created_at: 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP',
            updated_at: 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP' },
        gemini_orders: {
            cdk_refunded: 'TINYINT(1) NOT NULL DEFAULT 0',
            order_mode: "VARCHAR(24) NOT NULL DEFAULT 'new'",
            use_existing_card: 'TINYINT(1) NOT NULL DEFAULT 0'
        },
        orbitcard_admin_orders: { ...manualColumns, issue_key: 'VARCHAR(80) NULL', retry_history: 'MEDIUMTEXT NULL' },
        task_logs: { ...manualColumns, token_preview: "VARCHAR(64) NOT NULL DEFAULT ''", session_payload: 'MEDIUMTEXT NULL', cdk_code: 'VARCHAR(32) NULL',
            status: "VARCHAR(32) NOT NULL DEFAULT 'running'", message: 'VARCHAR(255) NULL', progress: 'INT NOT NULL DEFAULT 0',
            display_time: "VARCHAR(64) NOT NULL DEFAULT ''",
            orbitcard_client_order_no: 'VARCHAR(128) NULL', orbitcard_state: 'VARCHAR(32) NULL', orbitcard_plan_type: 'VARCHAR(64) NULL',
            orbitcard_retry_root_job_key: 'VARCHAR(64) NULL', orbitcard_retry_attempt_no: 'TINYINT UNSIGNED NOT NULL DEFAULT 1',
            orbitcard_retry_first_card_id: 'BIGINT UNSIGNED NULL', orbitcard_retry_second_card_id: 'BIGINT UNSIGNED NULL',
            orbitcard_api_key_hash: 'CHAR(64) NULL',
            orbitcard_email: 'VARCHAR(255) NULL', orbitcard_base_url: 'VARCHAR(255) NULL', orbitcard_card_id: 'BIGINT UNSIGNED NULL', orbitcard_issue_key: 'VARCHAR(80) NULL', orbitcard_required_balance: 'DECIMAL(22,8) NULL',
            gpt_api_order_id: 'VARCHAR(128) NULL', gpt_api_raw: 'MEDIUMTEXT NULL',
            created_at: 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP', updated_at: 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP' }
    };
    for (const [table, fields] of Object.entries(columns)) for (const [name, definition] of Object.entries(fields)) await ensureColumn(table, name, definition);
    const [replacementIndex] = await runQuery('SELECT COUNT(*) AS total FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?', ['orbitcard_card_issues', 'idx_oc_issue_replacement']);
    if (!Number(replacementIndex?.total)) await runQuery('ALTER TABLE orbitcard_card_issues ADD UNIQUE INDEX idx_oc_issue_replacement (scope, replacement_for_card_id, replacement_for_job_key)');
    // Authorization records remain independent from confirmed subscription usage.
    const planColumnSpecs = [
        ['cdk_codes', "VARCHAR(64) NOT NULL DEFAULT 'plus' COMMENT 'Self-service canonical type or manual Orbitcard plan ID'"],
        ['orbitcard_card_uses', 'VARCHAR(64) NOT NULL'],
        ['orbitcard_card_fundings', 'VARCHAR(64) NOT NULL'],
        ['orbitcard_card_issues', 'VARCHAR(64) NOT NULL']
    ];
    for (const [tableName, definition] of planColumnSpecs) {
        const [planColumn] = await runQuery(`SELECT CHARACTER_MAXIMUM_LENGTH AS length FROM information_schema.columns
            WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'plan_type'`, [tableName]);
        if (planColumn && Number(planColumn.length) < 64) {
            await runQuery(`ALTER TABLE \`${tableName}\` MODIFY plan_type ${definition}`);
        }
    }
    for (const [name, fields] of [['idx_task_cdk_id', 'cdk_code, id'], ['idx_task_orbit_recovery', 'orbitcard_state, updated_at']]) {
        const [index] = await runQuery('SELECT COUNT(*) AS total FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?', ['task_logs', name]);
        if (!Number(index?.total)) await runQuery(`ALTER TABLE task_logs ADD INDEX ${name} (${fields})`);
    }
}

async function recoverHistoricalTasks() {
    // Retired tasks have no safe provider identity. Preserve reservations for manual reconciliation.
    return withTransaction(async connection => {
        const options = { connection };
        const rows = await runQuery("SELECT cdk_code FROM task_logs WHERE status = 'running' AND orbitcard_client_order_no IS NULL AND manual_local_released_at IS NULL", [], options);
        for (const code of new Set(rows.map(row => row.cdk_code).filter(Boolean))) {
            await runQuery('SELECT cdk_code FROM cdk_codes WHERE cdk_code = ? FOR UPDATE', [code], options);
            await runExecute('UPDATE cdk_codes SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP) WHERE cdk_code = ?', [code], options);
        }
        await runExecute("UPDATE task_logs SET status = 'manual', message = '历史非 Orbitcard 任务已停止，请人工核对原支付；CDK 保持占用' WHERE status = 'running' AND orbitcard_client_order_no IS NULL AND manual_local_released_at IS NULL", [], options);
        return rows.length;
    });
}

async function ensureReady() {
    const executeSchema = core.runSchemaScript || runQuery;
    await executeSchema(fs.readFileSync(path.resolve(__dirname, '..', '..', 'database', 'mysql-schema.sql'), 'utf8'));
    await ensureLegacyColumns();
    await initializeBaseData();
    await core.ensureGptApiConfigDefaults();
    await recoverHistoricalTasks();
}

async function createTaskLog({ tokenPreview, cdkCode, status = 'running', progress = 3 }, options = {}) {
    const jobKey = `${Date.now()}-${crypto.randomBytes(16).toString('hex')}`;
    const displayTime = new Date().toLocaleString('zh-CN', { hour12: false });
    await runExecute(`INSERT INTO task_logs (job_key, token_preview, cdk_code, status, message, progress, display_time)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, [jobKey, String(tokenPreview || '').slice(0, 64), cdkCode || null, status, '等待提交 Orbitcard 订单', progress, displayTime], options);
    return { jobKey, displayTime };
}

async function getTaskStatus(jobKey) {
    const rows = await runQuery(`SELECT job_key, cdk_code, status, message, progress, display_time, updated_at,
        manual_result, manual_result_reason, manual_result_by, manual_result_at,
        manual_local_released_at, manual_local_released_by, manual_local_release_reason,
        orbitcard_client_order_no, orbitcard_state, orbitcard_plan_type, orbitcard_email, orbitcard_base_url, orbitcard_card_id, orbitcard_issue_key, orbitcard_required_balance,
        orbitcard_retry_root_job_key, orbitcard_retry_attempt_no, orbitcard_retry_first_card_id, orbitcard_retry_second_card_id, orbitcard_api_key_hash,
        gpt_api_order_id, gpt_api_raw,
        (SELECT c.manual_redeemed_at FROM cdk_codes c WHERE c.cdk_code = task_logs.cdk_code) AS manual_redeemed_at
        FROM task_logs WHERE job_key = ? LIMIT 1`, [String(jobKey)]);
    return rows[0] || null;
}

async function getRunningTaskByCdk(cdk) {
    const rows = await runQuery(`SELECT job_key, status, message, progress, orbitcard_client_order_no, orbitcard_state,
        manual_result, manual_result_at,
        orbitcard_retry_root_job_key, orbitcard_retry_attempt_no, orbitcard_retry_first_card_id, orbitcard_retry_second_card_id, orbitcard_api_key_hash, orbitcard_email, orbitcard_base_url,
        gpt_api_order_id, gpt_api_raw, orbitcard_card_id, orbitcard_plan_type
        FROM task_logs WHERE cdk_code = ? AND manual_local_released_at IS NULL AND (status IN ('running','manual')
        OR orbitcard_state IN ('preparing','prepared','funding_waiting','funding_review','retry_waiting','support_locked','balance_blocked','funding_pending','submitting','pending','manual','success')) ORDER BY id DESC LIMIT 1`, [String(cdk)]);
    return rows[0] || null;
}

async function verifyCdkDetails(cdk) {
    const rows = await runQuery('SELECT * FROM cdk_codes WHERE cdk_code = ? AND is_active = 1', [String(cdk)]);
    return rows[0] || null;
}

function mapCdkRow(row) {
    const manualResult = (!row.task_local_released_at && ['success', 'failed'].includes(row.task_manual_result) && row.task_manual_result)
        || (['success', 'failed'].includes(row.admin_manual_result) && row.admin_manual_result) || null;
    const redeemed = Boolean(row.manual_redeemed_at) || row.manual_state === 'success'
        || row.gemini_order_status === 'SUCCESS'
        || (!row.task_local_released_at && row.task_status === 'success' && (row.orbitcard_state === 'success' || !row.orbitcard_state));
    const occupied = Boolean(row.used_at) || ['PENDING', 'RUNNING'].includes(row.gemini_order_status)
        || (!row.task_local_released_at && (['running', 'manual'].includes(row.task_status)
        || ['preparing', 'prepared', 'funding_waiting', 'funding_review', 'balance_blocked', 'support_locked'].includes(row.orbitcard_state)));
    const geminiAttemptCount = Number(row.gemini_attempt_count || 0);
    const geminiRefundCapped = !redeemed && Boolean(row.used_at)
        && row.gemini_order_status === 'FAILED' && !row.gemini_cdk_refunded;
    return { code: row.cdk_code, plan_type: row.plan_type, plan_label: planLabel(row.plan_type),
        type: row.type, shipped: Boolean(row.shipped_at), created_at: row.created_at, jobKey: row.job_key,
        used_at: row.used_at || null,
        manual_redeemed_at: row.manual_redeemed_at || null, manual_redeemed_by: row.manual_redeemed_by || '',
        manual_redemption_reason: row.manual_redemption_reason || '',
        order_business_status: manualResult ? 'closed' : null, order_business_result: manualResult,
        orbitcard_pending_confirmation: !redeemed && !manualResult && !row.task_local_released_at && row.task_status === 'manual',
        orbitcard_balance_blocked: !redeemed && !row.task_local_released_at && row.orbitcard_state==='balance_blocked',
        orbitcard_support_locked: !redeemed && (manualResult === 'failed' || !row.task_local_released_at && row.orbitcard_state==='support_locked'),
        gemini_attempt_count: geminiAttemptCount,
        gemini_order_no: row.gemini_order_no || null,
        gemini_order_status: row.gemini_order_status || null,
        gemini_order_stage: row.gemini_order_stage || null,
        gemini_stage_label: row.gemini_stage_label || '',
        gemini_email: row.gemini_email || '',
        gemini_order_mode: row.gemini_order_mode || '',
        gemini_error_code: row.gemini_error_code || null,
        gemini_error_message: row.gemini_error_message || '',
        gemini_cdk_refunded: Boolean(row.gemini_cdk_refunded),
        gemini_refund_capped: geminiRefundCapped,
        gemini_order_updated_at: row.gemini_order_updated_at || null,
        status: redeemed ? 'redeemed' : occupied ? 'processing' : 'unused' };
}

const CDK_LIST_SELECT = `SELECT c.*, t.job_key, t.status AS task_status, t.orbitcard_state, t.orbitcard_client_order_no,
        t.manual_local_released_at AS task_local_released_at, t.manual_result AS task_manual_result,
        (SELECT m.manual_result FROM orbitcard_admin_orders m WHERE m.cdk_code = c.cdk_code AND m.manual_local_released_at IS NULL ORDER BY m.created_at DESC LIMIT 1) AS admin_manual_result,
        (SELECT m.state FROM orbitcard_admin_orders m WHERE m.cdk_code = c.cdk_code AND m.manual_local_released_at IS NULL ORDER BY m.created_at DESC LIMIT 1) AS manual_state,
        (SELECT COUNT(*) FROM gemini_orders g2 WHERE g2.cdk_code = c.cdk_code) AS gemini_attempt_count,
        g.order_no AS gemini_order_no,
        g.status AS gemini_order_status,
        g.stage AS gemini_order_stage,
        g.stage_label AS gemini_stage_label,
        g.email AS gemini_email,
        g.order_mode AS gemini_order_mode,
        g.error_code AS gemini_error_code,
        g.error_message AS gemini_error_message,
        g.cdk_refunded AS gemini_cdk_refunded,
        g.updated_at AS gemini_order_updated_at
    FROM cdk_codes c
    LEFT JOIN task_logs t ON t.id = (SELECT MAX(id) FROM task_logs WHERE cdk_code = c.cdk_code)
    LEFT JOIN gemini_orders g ON g.id = (SELECT MAX(id) FROM gemini_orders WHERE cdk_code = c.cdk_code)
    WHERE c.is_active = 1`;

async function listCdks(planType = '', channel = '') {
    const clauses = [];
    const params = [];
    if (planType) { clauses.push('c.plan_type = ?'); params.push(planType); }
    if (channel === 'gemini') clauses.push("c.plan_type LIKE 'gemini%'");
    else if (channel === 'gpt') clauses.push("c.plan_type NOT LIKE 'gemini%'");
    const filtered = clauses.length ? ` AND ${clauses.join(' AND ')}` : '';
    const rows = await runQuery(`${CDK_LIST_SELECT}${filtered} ORDER BY c.id DESC LIMIT 2000`, params);
    return rows.map(mapCdkRow);
}

async function getCdkRedemptionStatus(cdk) {
    const rows = await runQuery(`${CDK_LIST_SELECT} AND c.cdk_code = ? LIMIT 1`, [cdk]);
    if (!rows[0]) return null;
    const { status } = mapCdkRow(rows[0]);
    return { status, redeemed: status === 'redeemed' };
}

async function listCdksExportPage(planType = '', beforeId = null, channel = '') {
    const params = [], clauses = [];
    if (planType) { clauses.push('c.plan_type = ?'); params.push(planType); }
    if (channel === 'gemini') clauses.push("c.plan_type LIKE 'gemini%'");
    else if (channel === 'gpt') clauses.push("c.plan_type NOT LIKE 'gemini%'");
    if (beforeId !== null) { clauses.push('c.id < ?'); params.push(beforeId); }
    const rows = await runQuery(`${CDK_LIST_SELECT}${clauses.length ? ` AND ${clauses.join(' AND ')}` : ''} ORDER BY c.id DESC LIMIT 500`, params);
    return rows.map(row => ({ id: Number(row.id), ...mapCdkRow(row) }));
}

async function insertCdks(cdks, options = {}) {
    if (options.type && options.type !== '自助') throw new Error('只支持 Orbitcard 自助 CDK');
    const planType = normalizeCdkPlanType(options.plan_type || 'plus', { allowLegacy: false });
    const values = [...new Set(cdks.map(value => String(value).trim()).filter(Boolean))];
    if (values.length > 1000 || values.some(value => !/^[a-zA-Z0-9_-]{4,32}$/.test(value))) throw new Error('卡密须为 4-32 位字母、数字、下划线或连字符，单次最多 1000 个');
    let insertedCount = 0;
    await withTransaction(async connection => {
        for (const value of values) {
            const result = await runExecute("INSERT IGNORE INTO cdk_codes (cdk_code, is_active, type, plan_type) VALUES (?, 1, '自助', ?)", [value, planType], { connection });
            insertedCount += Number(result.affectedRows || 0);
        }
    });
    return { insertedCount, duplicateCount: values.length - insertedCount, totalCount: values.length };
}

async function markCdksShipped(ids) {
    if (!Array.isArray(ids) || ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
        throw new Error('导出卡密 ID 无效');
    }
    if (!ids.length) return;
    await withTransaction(async connection => {
        for (let offset = 0; offset < ids.length; offset += 500) {
            const batch = ids.slice(offset, offset + 500);
            const placeholders = batch.map(() => '?').join(',');
            const rows = await runQuery(`SELECT id FROM cdk_codes WHERE id IN (${placeholders}) AND is_active = 1 FOR UPDATE`, batch, { connection });
            if (rows.length !== batch.length) throw new Error('导出期间卡密状态发生变化，请重新导出');
            await runExecute(`UPDATE cdk_codes SET shipped_at = COALESCE(shipped_at, CURRENT_TIMESTAMP) WHERE id IN (${placeholders}) AND is_active = 1`, batch, { connection });
        }
    });
}

async function deleteCdk(cdk) {
    return withTransaction(async connection => {
        const options = { connection };
        const [code] = await runQuery('SELECT * FROM cdk_codes WHERE cdk_code = ? FOR UPDATE', [String(cdk)], options);
        if (!code) return;
        const tasks = await runQuery('SELECT job_key FROM task_logs WHERE cdk_code = ? LIMIT 1', [String(cdk)], options);
        const manualOrders = await runQuery('SELECT request_id FROM orbitcard_admin_orders WHERE cdk_code = ? LIMIT 1', [String(cdk)], options);
        const geminiOrders = await runQuery('SELECT order_no FROM gemini_orders WHERE cdk_code = ? LIMIT 1', [String(cdk)], options);
        if (code.shipped_at || code.used_at || tasks.length || manualOrders.length || geminiOrders.length) throw new Error('已出库或有使用记录的 CDK 不允许删除');
        await runExecute('DELETE FROM cdk_codes WHERE cdk_code = ? AND shipped_at IS NULL AND used_at IS NULL', [String(cdk)], options);
    });
}

async function listAdminTaskLogs(limit = 200) {
    const rows = await runQuery(`SELECT job_key, display_time, cdk_code, token_preview, status, message, progress, updated_at,
        manual_result, manual_result_reason, manual_result_by, manual_result_at,
        manual_local_released_at, manual_local_released_by, manual_local_release_reason,
        orbitcard_client_order_no, orbitcard_state, orbitcard_plan_type, orbitcard_card_id, gpt_api_order_id, gpt_api_raw
        FROM task_logs ORDER BY id DESC LIMIT ?`, [Math.min(500, Math.max(1, Number(limit) || 200))]);
    return rows.map(row => ({ id: row.job_key, jobKey: row.job_key, time: row.display_time, cdk: row.cdk_code,
        ...projectBusinessOrder(row),
        token: row.token_preview, status: row.status, message: row.message, progress: Number(row.progress),
        provider: row.orbitcard_client_order_no ? 'orbitcard' : 'history', order_id: row.gpt_api_order_id,
        client_order_no: row.orbitcard_client_order_no, orbitcard_state: row.orbitcard_state, card_id: row.orbitcard_card_id,
        manual_result: row.manual_result || null, manual_result_reason: row.manual_result_reason || '',
        manual_result_by: row.manual_result_by || '', manual_result_at: row.manual_result_at || null,
        manual_local_released_at: row.manual_local_released_at || null,
        manual_local_released_by: row.manual_local_released_by || '', manual_local_release_reason: row.manual_local_release_reason || '',
        order: safeOrder(row.gpt_api_raw) }));
}

function safeOrder(raw) {
    try { return summary(JSON.parse(raw || '{}')); } catch (_) { return {}; }
}

async function listRecoverableOrbitcardTasks(limit = 50) {
    return runQuery(`SELECT t.* FROM task_logs t JOIN cdk_codes c ON c.cdk_code = t.cdk_code
        WHERE t.orbitcard_client_order_no IS NOT NULL
          AND (c.is_active = 1 OR t.manual_local_released_at IS NOT NULL OR t.orbitcard_state IN ('funding_waiting','funding_review','funding_pending','card_pending'))
          AND t.orbitcard_state IN ('preparing','prepared','funding_waiting','funding_review','funding_pending','card_pending','balance_blocked','submitting','pending','manual','success','retry_waiting')
          AND (t.status <> 'manual' OR t.orbitcard_state IN ('funding_waiting','funding_review','funding_pending','card_pending','submitting','pending','manual','success'))
          AND (t.manual_local_released_at IS NOT NULL OR t.id = (SELECT MAX(id) FROM task_logs WHERE cdk_code = t.cdk_code))
          AND (t.orbitcard_state <> 'success' OR JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(t.gpt_api_raw), t.gpt_api_raw, '{}'), '$.fee_status')) = 'charge_pending')
        ORDER BY t.updated_at ASC LIMIT ?`, [Math.min(200, Math.max(1, Number(limit) || 50))]);
}

async function noteQueryAttempt(jobKey) {
    await runExecute('UPDATE task_logs SET updated_at = CURRENT_TIMESTAMP WHERE job_key = ?', [jobKey]);
}

async function getMaxConcurrentActivations() {
    return Math.min(100, Math.max(1, Number(await core.getAppConfigValue('max_concurrent_activations', '1')) || 1));
}

async function saveConfig(config = {}) {
    const values = {};
    if (Object.hasOwn(config, 'max_concurrent_activations')) {
        const count = Number(config.max_concurrent_activations);
        if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('并发数必须为 1-100 的整数');
        values.max_concurrent_activations = String(count);
    }
    if (Object.hasOwn(config, 'maintenance_mode')) values.maintenance_mode = config.maintenance_mode ? '1' : '0';
    if (Object.hasOwn(config, 'maintenance_mode_drain')) values.maintenance_mode_drain = config.maintenance_mode_drain ? '1' : '0';
    await core.saveConfigValues(values);
}

async function getAdminData() {
    const [[stats], [cdks], logs, maintenance, max, telegram] = await Promise.all([
        runQuery(`SELECT COUNT(*) AS total, COALESCE(SUM(business_state = 'success'),0) AS success,
            COALESCE(SUM(business_state IN ('failed','rejected','balance_blocked','support_locked')),0) AS failed,
            COALESCE(SUM(business_state IN ('preparing','prepared','funding_waiting','funding_review','retry_waiting','funding_pending','card_pending','submitting','pending','manual')),0) AS pending
            FROM (SELECT CASE WHEN manual_result IN ('success','failed') THEN manual_result ELSE orbitcard_state END AS business_state
                FROM task_logs WHERE orbitcard_client_order_no IS NOT NULL) AS order_results`),
        runQuery("SELECT COUNT(*) AS total, COALESCE(SUM(used_at IS NOT NULL),0) AS used FROM cdk_codes WHERE is_active = 1 AND plan_type NOT LIKE 'gemini%'"),
        listAdminTaskLogs(), core.getMaintenanceModeState(), getMaxConcurrentActivations(), core.getTelegramConfig()
    ]);
    return { config: { max_concurrent_activations: max, maintenance_mode: maintenance.enabled, maintenance_mode_drain: maintenance.drain },
        stats: { ...stats, cdk_total: Number(cdks.total || 0), cdk_used: Number(cdks.used || 0) }, logs,
        telegram: { ...telegram, bot_token: '', bot_token_saved: Boolean(telegram.bot_token) } };
}

const cardStore = require('./orbitcard-card-store')({ withTransaction, runQuery, runExecute, openLockConnection: core.openLockConnection });
const paymentAutomation = require('../payments/payment-automation')({ runQuery });
const redemptionWebhook = require('../integrations/cdk-redemption-webhook')({ runQuery, runExecute });
const orbitcardCdkStore = require('./orbitcard-cdk-store')({ withTransaction, runQuery, runExecute, createTaskLog,
    settleCardUse: cardStore.settleCardUse, enqueueRedemption: redemptionWebhook.enqueue });
const manualStore = require('./orbitcard-manual-store')({ runQuery, runExecute, withTransaction, enqueueRedemption: redemptionWebhook.enqueue });
const acquirePaymentLock = require('../payments/payment-execution-lock').createExecutionLocks({
    openConnection: core.openLockConnection, namespace: core.connectionInfo?.database || '' });
const updateCdkStatus = require('../payments/cdk-status-service')({ runQuery, runExecute, withTransaction,
    acquirePaymentLock, enqueueRedemption: redemptionWebhook.enqueue });
const orderManualControl = require('../payments/order-manual-control')({ runQuery, runExecute, withTransaction,
    acquirePaymentLock, enqueueRedemption: redemptionWebhook.enqueue });
const updateOrderStatus = require('../payments/order-status-service')(orderManualControl);
const emailConfig = require('../integrations/email-config')({ getConfigValues: core.getConfigValues, saveConfigValues: core.saveConfigValues });
const emailNotifications = require('./email-notification-store')({ runQuery, runExecute, withTransaction });
const geminiConfig = require('../gemini/gemini-config')({
    getConfigValues: core.getConfigValues,
    saveConfigValues: core.saveConfigValues,
    encryptConfigSecret: core.encryptConfigSecret,
    decryptConfigSecret: core.decryptConfigSecret
});
const geminiStore = require('./gemini-store')({
    runQuery,
    runExecute,
    withTransaction,
    settleExternalCardUse: cardStore.settleExternalCardUse,
    enqueueRedemption: redemptionWebhook.enqueue
});
module.exports = { ...core, ...cardStore, ...orbitcardCdkStore, ...manualStore, ...paymentAutomation, ...emailConfig, ...emailNotifications, ...geminiConfig, ...geminiStore, ...orderManualControl, acquirePaymentLock, ensureReady, createTaskLog, getTaskStatus,
    updateCdkStatus, updateOrderStatus,
    deliverRedemptionNotifications: redemptionWebhook.deliverPending,
    getRunningTaskByCdk, verifyCdkDetails, getCdkRedemptionStatus, listCdks, listCdksExportPage, insertCdks, markCdksShipped, deleteCdk,
    listAdminTaskLogs, listRecoverableOrbitcardTasks, noteQueryAttempt, getMaxConcurrentActivations, saveConfig, getAdminData, safeOrder };
