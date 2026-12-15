'use strict';

function safeJsonParse(raw, fallback) {
    if (!raw || typeof raw !== 'string') return fallback;
    try { return JSON.parse(raw); } catch (_) { return fallback; }
}

// Automatic CDK refunds allowed per CDK before a failure locks the code for support.
const MAX_AUTO_CDK_REFUNDS = 2;

function mapGeminiOrder(row) {
    if (!row) return null;
    const triedCardIds = safeJsonParse(row.tried_card_ids, []);
    const logs = safeJsonParse(row.logs, []);
    const upstreamSnapshot = safeJsonParse(row.upstream_snapshot, null);
    return {
        id: Number(row.id),
        orderNo: row.order_no,
        cdkCode: row.cdk_code,
        planType: row.plan_type,
        upstreamPlanId: row.upstream_plan_id,
        orderMode: row.order_mode || 'new',
        useExistingCard: Number(row.use_existing_card || 0) === 1,
        countryCode: row.country_code,
        email: row.email || '',
        authMode: row.auth_mode || 'extension',
        status: row.status,
        stage: row.stage || row.status,
        stageLabel: row.stage_label || '',
        upstreamOrderId: row.upstream_order_id || null,
        upstreamStatus: row.upstream_status || null,
        orbitcardScope: row.orbitcard_scope || null,
        orbitcardCardId: row.orbitcard_card_id != null ? Number(row.orbitcard_card_id) : null,
        cardJobKey: row.card_job_key || null,
        cardLast4: row.card_last4 || '',
        fundingMode: row.funding_mode || 'diff',
        fundingKey: row.funding_key || null,
        fundingAmount: row.funding_amount != null ? String(row.funding_amount) : null,
        retryCount: Number(row.retry_count || 0),
        retryMax: Number(row.retry_max ?? 1),
        triedCardIds: Array.isArray(triedCardIds) ? triedCardIds.map(Number).filter(Number.isFinite) : [],
        retryWaiting: Boolean(row.retry_waiting),
        retrySlotId: row.retry_slot_id || null,
        retrySlotToken: row.retry_slot_token || null,
        retryPushUrl: row.retry_push_url || null,
        retryReason: row.retry_reason || null,
        errorCode: row.error_code || null,
        errorMessage: row.error_message || null,
        lockedRegion: upstreamSnapshot?.lockedRegion || upstreamSnapshot?.regionConfirm?.lockedRegion || upstreamSnapshot?.outcome?.lockedRegion || null,
        threeDs: upstreamSnapshot?.threeDs || null,
        regionConfirm: upstreamSnapshot?.regionConfirm || null,
        paymentAmount: upstreamSnapshot?.payment_amount ?? null,
        paymentCurrency: upstreamSnapshot?.payment_currency || null,
        upstreamSnapshot,
        logs: Array.isArray(logs) ? logs : [],
        durationMs: row.duration_ms != null ? Number(row.duration_ms) : null,
        cdkRefunded: Number(row.cdk_refunded || 0) === 1,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
        finishedAt: row.finished_at instanceof Date ? row.finished_at.toISOString() : (row.finished_at || null)
    };
}

module.exports = function createGeminiStore({ runQuery, runExecute, withTransaction, settleExternalCardUse, enqueueRedemption }) {
    async function createGeminiOrder(order, options = {}) {
        const logs = Array.isArray(order.logs) ? order.logs : [];
        const tried = Array.isArray(order.triedCardIds) ? order.triedCardIds : [];
        await runExecute(`INSERT INTO gemini_orders (
            order_no, cdk_code, plan_type, upstream_plan_id, order_mode, use_existing_card, country_code, email, auth_mode,
            status, stage, stage_label, upstream_order_id, upstream_status,
            orbitcard_scope, orbitcard_card_id, card_job_key, card_last4,
            funding_mode, funding_key, funding_amount,
            retry_count, retry_max, tried_card_ids,
            retry_waiting, retry_slot_id, retry_slot_token, retry_push_url, retry_reason,
            error_code, error_message, upstream_snapshot, logs, duration_ms
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
            order.orderNo,
            order.cdkCode,
            order.planType,
            order.upstreamPlanId,
            order.orderMode || 'new',
            order.useExistingCard ? 1 : 0,
            order.countryCode,
            order.email || '',
            order.authMode || 'extension',
            order.status || 'PENDING',
            order.stage || 'PENDING',
            order.stageLabel || '准备提交订阅',
            order.upstreamOrderId || null,
            order.upstreamStatus || null,
            order.orbitcardScope || null,
            order.orbitcardCardId ?? null,
            order.cardJobKey || null,
            order.cardLast4 || '',
            order.fundingMode || 'diff',
            order.fundingKey || null,
            order.fundingAmount ?? null,
            Number(order.retryCount || 0),
            Number(order.retryMax ?? 1),
            JSON.stringify(tried),
            order.retryWaiting ? 1 : 0,
            order.retrySlotId || null,
            order.retrySlotToken || null,
            order.retryPushUrl || null,
            order.retryReason || null,
            order.errorCode || null,
            order.errorMessage || null,
            order.upstreamSnapshot ? JSON.stringify(order.upstreamSnapshot) : null,
            JSON.stringify(logs.slice(-80)),
            order.durationMs ?? null
        ], options);
        return getGeminiOrderByNo(order.orderNo, options);
    }

    async function getGeminiOrderByNo(orderNo, options = {}) {
        const rows = await runQuery('SELECT * FROM gemini_orders WHERE order_no = ? LIMIT 1', [String(orderNo)], options);
        return mapGeminiOrder(rows[0]);
    }

    async function getLatestGeminiOrderByCdk(cdkCode, options = {}) {
        const rows = await runQuery('SELECT * FROM gemini_orders WHERE cdk_code = ? ORDER BY id DESC LIMIT 1', [String(cdkCode)], options);
        return mapGeminiOrder(rows[0]);
    }

    async function getActiveGeminiOrderByCdk(cdkCode, options = {}) {
        const rows = await runQuery(`SELECT * FROM gemini_orders WHERE cdk_code = ?
            AND status IN ('PENDING', 'RUNNING', 'SUCCESS') ORDER BY id DESC LIMIT 1`, [String(cdkCode)], options);
        return mapGeminiOrder(rows[0]);
    }

    async function listGeminiOrders({ status = '', query = '', limit = 100 } = {}) {
        const clauses = [];
        const params = [];
        if (status) {
            clauses.push('status = ?');
            params.push(String(status).toUpperCase());
        }
        if (query) {
            const like = `%${String(query).trim()}%`;
            clauses.push('(order_no LIKE ? OR cdk_code LIKE ? OR email LIKE ? OR upstream_order_id LIKE ?)');
            params.push(like, like, like, like);
        }
        params.push(Math.min(200, Math.max(1, Number(limit) || 100)));
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        const rows = await runQuery(`SELECT * FROM gemini_orders ${where} ORDER BY id DESC LIMIT ?`, params);
        return rows.map(mapGeminiOrder);
    }

    async function listActiveGeminiOrders(limit = 50) {
        const rows = await runQuery(`SELECT * FROM gemini_orders
            WHERE status IN ('PENDING', 'RUNNING')
            ORDER BY updated_at ASC LIMIT ?`, [Math.min(200, Math.max(1, Number(limit) || 50))]);
        return rows.map(mapGeminiOrder);
    }

    async function updateGeminiOrder(orderNo, patch = {}, options = {}) {
        const fieldMap = {
            email: 'email',
            status: 'status',
            stage: 'stage',
            stageLabel: 'stage_label',
            upstreamOrderId: 'upstream_order_id',
            upstreamStatus: 'upstream_status',
            orbitcardScope: 'orbitcard_scope',
            orbitcardCardId: 'orbitcard_card_id',
            cardJobKey: 'card_job_key',
            cardLast4: 'card_last4',
            fundingMode: 'funding_mode',
            fundingKey: 'funding_key',
            fundingAmount: 'funding_amount',
            retryCount: 'retry_count',
            retryMax: 'retry_max',
            retryWaiting: 'retry_waiting',
            retrySlotId: 'retry_slot_id',
            retrySlotToken: 'retry_slot_token',
            retryPushUrl: 'retry_push_url',
            retryReason: 'retry_reason',
            errorCode: 'error_code',
            errorMessage: 'error_message',
            durationMs: 'duration_ms',
            finishedAt: 'finished_at'
        };
        const sets = [];
        const params = [];
        for (const [key, col] of Object.entries(fieldMap)) {
            if (!Object.hasOwn(patch, key)) continue;
            sets.push(`${col} = ?`);
            if (key === 'retryWaiting') params.push(patch[key] ? 1 : 0);
            else if (key === 'finishedAt' && patch[key] instanceof Date) params.push(patch[key]);
            else params.push(patch[key] === undefined ? null : patch[key]);
        }
        if (Object.hasOwn(patch, 'triedCardIds')) {
            sets.push('tried_card_ids = ?');
            params.push(JSON.stringify(Array.isArray(patch.triedCardIds) ? patch.triedCardIds : []));
        }
        if (Object.hasOwn(patch, 'upstreamSnapshot')) {
            sets.push('upstream_snapshot = ?');
            params.push(patch.upstreamSnapshot ? JSON.stringify(patch.upstreamSnapshot) : null);
        }
        if (Object.hasOwn(patch, 'logs')) {
            sets.push('logs = ?');
            params.push(JSON.stringify(Array.isArray(patch.logs) ? patch.logs.slice(-80) : []));
        }
        if (!sets.length) return getGeminiOrderByNo(orderNo, options);
        params.push(String(orderNo));
        await runExecute(`UPDATE gemini_orders SET ${sets.join(', ')} WHERE order_no = ?`, params, options);
        return getGeminiOrderByNo(orderNo, options);
    }

    // Update only while the order is still PENDING/RUNNING. Returns null when an admin
    // cancel or another settlement finished the order in the meantime.
    async function updateActiveGeminiOrder(orderNo, patch = {}) {
        return withTransaction(async connection => {
            const opts = { connection };
            const rows = await runQuery('SELECT status FROM gemini_orders WHERE order_no = ? FOR UPDATE', [String(orderNo)], opts);
            if (!rows[0] || !['PENDING', 'RUNNING'].includes(rows[0].status)) return null;
            return updateGeminiOrder(orderNo, patch, opts);
        });
    }

    // Every card attempt of one order uses the job key gem-<orderNo>-<attempt>.
    function orderJobKeyPattern(orderNo) {
        const no = String(orderNo || '');
        if (!/^[A-Za-z0-9]{4,32}$/.test(no)) throw new Error('Gemini 订单号无效');
        return `gem-${no}-%`;
    }

    async function listGeminiOrderCardUses(orderNo, options = {}) {
        return runQuery("SELECT * FROM orbitcard_card_uses WHERE job_key LIKE ? AND state = 'reserved'",
            [orderJobKeyPattern(orderNo)], options);
    }

    async function listUnresolvedGeminiFundings(orderNo = null, options = {}) {
        if (orderNo) {
            return runQuery(`SELECT * FROM gemini_card_fundings WHERE order_no = ?
                AND state IN ('prepared','pending','unknown') ORDER BY created_at ASC`, [String(orderNo)], options);
        }
        return runQuery(`SELECT * FROM gemini_card_fundings WHERE state IN ('prepared','pending','unknown')
            ORDER BY updated_at ASC LIMIT 50`, [], options);
    }

    // Manual reconciliation by an administrator who checked the Orbitcard funding flow.
    async function resolveGeminiFunding(fundingKey, { state, reason, adminEmail = '' }) {
        if (!['ready', 'failed'].includes(state)) throw new Error('补款核对结果只能是 ready 或 failed');
        const text = String(reason || '').trim();
        if (!text || text.length > 200) throw new Error('请填写 1–200 字的核对说明');
        return withTransaction(async connection => {
            const opts = { connection };
            const [row] = await runQuery('SELECT * FROM gemini_card_fundings WHERE funding_key = ? FOR UPDATE', [String(fundingKey)], opts);
            if (!row) throw new Error('补款记录不存在');
            if (!['prepared', 'pending', 'unknown'].includes(row.state)) throw new Error('该补款已有结果，无需人工核对');
            await runExecute('UPDATE gemini_card_fundings SET state = ?, message = ? WHERE funding_key = ?',
                [state, `人工核对：${text}`.slice(0, 255), row.funding_key], opts);
            await runExecute('INSERT INTO admin_login_logs (event, admin_email, detail) VALUES (?, ?, ?)',
                ['gemini_funding_resolved', String(adminEmail).slice(0, 128),
                    `补款 ${row.funding_key}（卡 ${row.card_id}，订单 ${row.order_no}）：${row.state} → ${state}；说明：${text}`.slice(0, 1000)], opts);
            return { ...row, state };
        });
    }

    async function appendGeminiOrderLog(orderNo, message, level = 'info') {
        return withTransaction(async connection => {
            const opts = { connection };
            const rows = await runQuery('SELECT logs FROM gemini_orders WHERE order_no = ? FOR UPDATE', [String(orderNo)], opts);
            if (!rows[0]) return null;
            const current = safeJsonParse(rows[0].logs, []);
            const next = [...(Array.isArray(current) ? current : []), {
                at: new Date().toISOString(),
                level,
                message: String(message || '').slice(0, 400)
            }].slice(-80);
            await runExecute('UPDATE gemini_orders SET logs = ? WHERE order_no = ?', [JSON.stringify(next), String(orderNo)], opts);
            return next;
        });
    }

    // Atomically lock CDK and create initial Gemini order so two concurrent requests
    // cannot redeem the same CDK twice.
    async function claimCdkForGeminiOrder(orderDraft) {
        return withTransaction(async connection => {
            const opts = { connection };
            const [cdk] = await runQuery('SELECT * FROM cdk_codes WHERE cdk_code = ? AND is_active = 1 FOR UPDATE', [orderDraft.cdkCode], opts);
            if (!cdk) return { ok: false, error: 'CDK_NOT_FOUND', message: 'CDK 不存在或已停用' };
            if (cdk.used_at || cdk.manual_redeemed_at) {
                const existing = await getLatestGeminiOrderByCdk(cdk.cdk_code, opts);
                return { ok: false, error: 'CDK_ALREADY_USED', message: '该 CDK 已核销使用', existingOrder: existing };
            }
            const active = await getActiveGeminiOrderByCdk(cdk.cdk_code, opts);
            if (active) {
                return { ok: false, error: 'CDK_IN_USE', message: '该 CDK 正在开通中，请等待当前订单完成', existingOrder: active };
            }
            const created = await createGeminiOrder({ ...orderDraft, cdkCode: cdk.cdk_code }, opts);
            return { ok: true, order: created, cdk };
        });
    }

    // Atomically settle a confirmed Gemini SUBSCRIPTION_ACTIVE order:
    // 1) Mark gemini_orders = SUCCESS
    // 2) Mark cdk_codes.used_at = NOW()
    // 3) Count card success into orbitcard_successful_orders & orbitcard_managed_cards (shared 3-cap!)
    // 4) Enqueue dujiao-next redemption webhook in cdk_redemption_outbox
    async function settleGeminiOrderSuccess({ orderNo, upstreamOrderId, upstreamStatus = 'SUBSCRIPTION_ACTIVE', upstreamSnapshot = null, durationMs = null, logMessage = '' }) {
        return withTransaction(async connection => {
            const opts = { connection };
            const rows = await runQuery('SELECT * FROM gemini_orders WHERE order_no = ? FOR UPDATE', [String(orderNo)], opts);
            const current = mapGeminiOrder(rows[0]);
            if (!current) return null;
            if (current.status === 'SUCCESS') return current;

            const nextLogs = [...current.logs];
            if (logMessage) nextLogs.push({ at: new Date().toISOString(), level: 'success', message: logMessage });

            await runExecute(`UPDATE gemini_orders
                SET status = 'SUCCESS', stage = 'SUBSCRIBED', stage_label = '订阅开通成功',
                    upstream_order_id = COALESCE(?, upstream_order_id),
                    upstream_status = ?, upstream_snapshot = COALESCE(?, upstream_snapshot),
                    retry_waiting = 0, retry_slot_id = NULL, retry_slot_token = NULL, retry_push_url = NULL,
                    error_code = NULL, error_message = NULL,
                    duration_ms = COALESCE(?, duration_ms),
                    finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
                    logs = ?
                WHERE order_no = ?`, [
                upstreamOrderId || null,
                upstreamStatus,
                upstreamSnapshot ? JSON.stringify(upstreamSnapshot) : null,
                durationMs,
                JSON.stringify(nextLogs.slice(-80)),
                current.orderNo
            ], opts);

            await runQuery('SELECT cdk_code FROM cdk_codes WHERE cdk_code = ? FOR UPDATE', [current.cdkCode], opts);
            await runExecute('UPDATE cdk_codes SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP) WHERE cdk_code = ?', [current.cdkCode], opts);

            if (current.cardJobKey && typeof settleExternalCardUse === 'function') {
                await settleExternalCardUse(current.cardJobKey, {
                    outcome: 'success',
                    clientOrderNo: current.cardJobKey,
                    orderId: upstreamOrderId || current.upstreamOrderId || current.orderNo,
                    source: 'gemini',
                    proof: {
                        order_no: current.orderNo,
                        upstream_order_id: upstreamOrderId || current.upstreamOrderId || null,
                        upstream_status: upstreamStatus,
                        plan_type: current.planType
                    }
                }, opts);
            }

            if (typeof enqueueRedemption === 'function') {
                await enqueueRedemption({ cdk: current.cdkCode, orderId: current.orderNo }, opts);
            }

            return getGeminiOrderByNo(current.orderNo, opts);
        });
    }

    // Atomically settle a failed or cancelled Gemini order and release/disable its reserved card.
    async function settleGeminiOrderFailure({ orderNo, status = 'FAILED', stage = 'FAILED', stageLabel = '开通失败', upstreamStatus = null, upstreamSnapshot = null, errorCode = 'ORDER_FAILED', errorMessage = '开通失败', durationMs = null, disableCard = false, disableCode = 'gemini_card_failed', disableReason = '', releaseCdk = true, manual = false, logMessage = '' }) {
        return withTransaction(async connection => {
            const opts = { connection };
            const rows = await runQuery('SELECT * FROM gemini_orders WHERE order_no = ? FOR UPDATE', [String(orderNo)], opts);
            const current = mapGeminiOrder(rows[0]);
            if (!current) return null;
            if (current.status === 'SUCCESS') return current;

            const nextLogs = [...current.logs];
            if (logMessage) nextLogs.push({ at: new Date().toISOString(), level: 'error', message: logMessage });

            // Automatic CDK refunds are capped per CDK: otherwise one code can be resubmitted
            // forever with a failing account, each attempt using upstream credits and top-ups.
            // An administrator's cancel is a human decision and is not counted.
            let refund = Boolean(releaseCdk);
            let countRefund = false;
            if (refund && !manual && ['PENDING', 'RUNNING'].includes(current.status)) {
                await runQuery('SELECT cdk_code FROM cdk_codes WHERE cdk_code = ? FOR UPDATE', [current.cdkCode], opts);
                const [used] = await runQuery(`SELECT COUNT(*) AS total FROM gemini_orders
                    WHERE cdk_code = ? AND cdk_refunded = 1 AND order_no <> ?`, [current.cdkCode, current.orderNo], opts);
                if (Number(used?.total || 0) >= MAX_AUTO_CDK_REFUNDS) {
                    refund = false;
                    errorMessage = `${errorMessage || '开通失败'}；该 CDK 已连续失败多次，已暂停自动退回，请联系客服处理`;
                    nextLogs.push({ at: new Date().toISOString(), level: 'warn',
                        message: `该 CDK 已自动退回 ${MAX_AUTO_CDK_REFUNDS} 次，本次失败不再自动退回，CDK 已锁定等待人工处理` });
                } else countRefund = true;
            }

            await runExecute(`UPDATE gemini_orders
                SET status = ?, stage = ?, stage_label = ?,
                    upstream_status = COALESCE(?, upstream_status),
                    upstream_snapshot = COALESCE(?, upstream_snapshot),
                    retry_waiting = 0, retry_slot_id = NULL, retry_slot_token = NULL, retry_push_url = NULL,
                    error_code = ?, error_message = ?,
                    duration_ms = COALESCE(?, duration_ms),
                    finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
                    cdk_refunded = ?,
                    logs = ?
                WHERE order_no = ?`, [
                status,
                stage,
                stageLabel,
                upstreamStatus || null,
                upstreamSnapshot ? JSON.stringify(upstreamSnapshot) : null,
                String(errorCode || 'ORDER_FAILED').slice(0, 64),
                String(errorMessage || '开通失败').slice(0, 500),
                durationMs,
                countRefund ? 1 : (current.cdkRefunded ? 1 : 0),
                JSON.stringify(nextLogs.slice(-80)),
                current.orderNo
            ], opts);

            if (!refund) {
                await runExecute('UPDATE cdk_codes SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP) WHERE cdk_code = ?', [current.cdkCode], opts);
            }

            await releaseOrderCards(current, { disableCard, disableCode, disableReason: disableReason || errorMessage }, opts);

            return getGeminiOrderByNo(current.orderNo, opts);
        });
    }

    // Release the current card (optionally disabling it) and any other reservation an
    // interrupted attempt of the same order left behind.
    async function releaseOrderCards(order, { disableCard = false, disableCode, disableReason } = {}, opts) {
        if (typeof settleExternalCardUse !== 'function') return;
        if (order.cardJobKey) {
            await settleExternalCardUse(order.cardJobKey, { outcome: 'failed', disableCard, disableCode, disableReason }, opts);
        }
        for (const use of await listGeminiOrderCardUses(order.orderNo, opts)) {
            if (use.job_key === order.cardJobKey) continue;
            await settleExternalCardUse(use.job_key, { outcome: 'released', disableCard: false }, opts);
        }
    }

    // Independent Gemini card funding persistence (separate from ChatGPT orbitcard_card_fundings).
    async function createGeminiFunding(record) {
        await runExecute(`INSERT INTO gemini_card_fundings (
            funding_key, scope, order_no, plan_type, card_id, funding_mode,
            amount, target_balance, balance_before, state, message
        ) VALUES (?,?,?,?,?,?,?,?,?,'prepared',?)`, [
            record.funding_key,
            record.scope,
            record.order_no,
            record.plan_type,
            record.card_id,
            record.funding_mode,
            record.amount,
            record.target_balance,
            record.balance_before ?? null,
            record.message || '准备执行 Gemini 独立补款'
        ]);
        const rows = await runQuery('SELECT * FROM gemini_card_fundings WHERE funding_key = ? LIMIT 1', [record.funding_key]);
        return rows[0] || record;
    }

    async function updateGeminiFunding(fundingKey, patch = {}) {
        await runExecute(`UPDATE gemini_card_fundings
            SET state = COALESCE(?, state),
                order_no_provider = COALESCE(NULLIF(?, ''), order_no_provider),
                provider_status = COALESCE(?, provider_status),
                balance_after = COALESCE(?, balance_after),
                message = COALESCE(?, message)
            WHERE funding_key = ?`, [
            patch.state || null,
            patch.order_no_provider || null,
            patch.provider_status || null,
            patch.balance_after ?? null,
            patch.message || null,
            fundingKey
        ]);
    }

    async function listGeminiOrdersByCdk(cdkCode, limit = 30) {
        const rows = await runQuery(
            'SELECT * FROM gemini_orders WHERE cdk_code = ? ORDER BY id DESC LIMIT ?',
            [String(cdkCode || '').trim(), Math.min(100, Math.max(1, Number(limit) || 30))]
        );
        return rows.map(mapGeminiOrder);
    }

    async function listGeminiFundingsByOrders(orderNos = []) {
        const list = (Array.isArray(orderNos) ? orderNos : []).map(s => String(s || '').trim()).filter(Boolean);
        if (!list.length) return [];
        const placeholders = list.map(() => '?').join(',');
        return runQuery(`SELECT * FROM gemini_card_fundings WHERE order_no IN (${placeholders}) ORDER BY created_at DESC`, list);
    }

    async function listGeminiFundings(limit = 50) {
        return runQuery('SELECT * FROM gemini_card_fundings ORDER BY created_at DESC LIMIT ?', [Math.min(200, Math.max(1, Number(limit) || 50))]);
    }

    async function getGeminiStats() {
        const [[ord], [cdks]] = await Promise.all([
            runQuery(`SELECT
                COUNT(*) AS total,
                COALESCE(SUM(status = 'SUCCESS'), 0) AS success,
                COALESCE(SUM(status = 'FAILED'), 0) AS failed,
                COALESCE(SUM(status = 'CANCELLED'), 0) AS cancelled,
                COALESCE(SUM(status IN ('PENDING', 'RUNNING')), 0) AS pending,
                COALESCE(SUM(status = 'RUNNING' AND stage IN ('AWAITING_3DS', 'AWAITING_REGION_CONFIRM')), 0) AS awaiting_confirm
                FROM gemini_orders`),
            runQuery(`SELECT
                COUNT(*) AS total,
                COALESCE(SUM(used_at IS NOT NULL), 0) AS used
                FROM cdk_codes WHERE is_active = 1 AND plan_type LIKE 'gemini%'`)
        ]);
        return {
            total: Number(ord?.total || 0),
            success: Number(ord?.success || 0),
            failed: Number(ord?.failed || 0),
            cancelled: Number(ord?.cancelled || 0),
            pending: Number(ord?.pending || 0),
            awaiting_confirm: Number(ord?.awaiting_confirm || 0),
            cdk_total: Number(cdks?.total || 0),
            cdk_used: Number(cdks?.used || 0)
        };
    }

    async function releaseGeminiOrderCdk(orderNo) {
        return withTransaction(async connection => {
            const opts = { connection };
            const rows = await runQuery('SELECT * FROM gemini_orders WHERE order_no = ? FOR UPDATE', [String(orderNo)], opts);
            const order = mapGeminiOrder(rows[0]);
            if (!order) throw new Error('Gemini 订单不存在');
            if (order.status === 'SUCCESS') throw new Error('已成功的订单不可退回 CDK');
            await runExecute('UPDATE cdk_codes SET used_at = NULL WHERE cdk_code = ? AND manual_redeemed_at IS NULL', [order.cdkCode], opts);
            if (order.status === 'PENDING' || order.status === 'RUNNING') {
                await runExecute(`UPDATE gemini_orders SET status = 'CANCELLED', stage = 'CANCELLED', stage_label = '管理员已手动取消并退回 CDK',
                    retry_waiting = 0, finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP) WHERE order_no = ?`, [order.orderNo], opts);
                await releaseOrderCards(order, { disableCard: false }, opts);
            }
            return getGeminiOrderByNo(order.orderNo, opts);
        });
    }

    return {
        createGeminiOrder,
        getGeminiOrderByNo,
        getLatestGeminiOrderByCdk,
        getActiveGeminiOrderByCdk,
        listGeminiOrders,
        listGeminiOrdersByCdk,
        listGeminiFundingsByOrders,
        listActiveGeminiOrders,
        updateGeminiOrder,
        updateActiveGeminiOrder,
        listGeminiOrderCardUses,
        listUnresolvedGeminiFundings,
        resolveGeminiFunding,
        appendGeminiOrderLog,
        claimCdkForGeminiOrder,
        settleGeminiOrderSuccess,
        settleGeminiOrderFailure,
        createGeminiFunding,
        updateGeminiFunding,
        listGeminiFundings,
        getGeminiStats,
        releaseGeminiOrderCdk
    };
};
module.exports.MAX_AUTO_CDK_REFUNDS = MAX_AUTO_CDK_REFUNDS;
