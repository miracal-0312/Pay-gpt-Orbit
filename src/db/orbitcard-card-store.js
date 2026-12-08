'use strict';
const poolPolicy = require('../orbitcard/orbitcard-pool');
const { CardPreparationError } = require('../orbitcard/orbitcard-card-policy');

const { cardScope, planFor, settlementState } = require('../orbitcard/orbitcard-card-policy');

module.exports = function createCardStore({ runQuery, runExecute, withTransaction, openLockConnection }) {
    const usage = require('./orbitcard-order-usage')({ runQuery, runExecute });
    function methods(baseUrl, connection = null) {
        const scope = cardScope(baseUrl), options = connection ? { connection } : {};
        const query = (sql, args = []) => runQuery(sql, args, options);
        const execute = (sql, args = []) => runExecute(sql, args, options);
        const transaction = fn => withTransaction(fn, connection);
        async function syncCards(cards) {
            for (const card of cards) {
                await execute(`INSERT INTO orbitcard_managed_cards
                    (scope,card_id,provider_status,product_code,card_bin,last4,balance,currency)
                    VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE provider_status=VALUES(provider_status),
                    product_code=IF(VALUES(product_code)='',product_code,VALUES(product_code)),
                    card_bin=IF(VALUES(card_bin)='',card_bin,VALUES(card_bin)),last4=IF(VALUES(last4)='',last4,VALUES(last4)),
                    balance=VALUES(balance),currency=VALUES(currency)`,
                [scope,card.card_id,card.provider_status,card.product_code,card.bin || '',card.last4,card.balance,card.currency]);
            }
        }
        async function saveAuthorizations(cardId, ids) {
            if (!Number.isSafeInteger(Number(cardId)) || Number(cardId) < 1 || !Array.isArray(ids)
                || ids.some(id => typeof id !== 'string' || !id || id.length > 128 || id.trim() !== id || /[\u0000-\u001f\u007f]/.test(id))) {
                throw new CardPreparationError('成功消费授权记录格式无效');
            }
            const uniqueIds = [...new Set(ids)];
            return transaction(async tx => {
                const opts = { connection: tx };
                const [card] = await runQuery('SELECT * FROM orbitcard_managed_cards WHERE scope=? AND card_id=? FOR UPDATE', [scope,cardId], opts);
                if (!card) throw new CardPreparationError('卡片摘要尚未登记，不能保存消费授权记录');
                for (let offset = 0; offset < uniqueIds.length; offset += 100) {
                    const batch = uniqueIds.slice(offset, offset + 100);
                    await runExecute(`INSERT IGNORE INTO orbitcard_card_authorizations (scope,card_id,transaction_id)
                        VALUES ${batch.map(() => '(?,?,?)').join(',')}`, batch.flatMap(id => [scope,cardId,id]), opts);
                }
                const [total] = await runQuery('SELECT COUNT(*) AS total FROM orbitcard_card_authorizations WHERE scope=? AND card_id=?', [scope,cardId], opts);
                const count = Number(total?.total);
                if (!Number.isSafeInteger(count) || count < 0) throw new CardPreparationError('成功消费授权次数无效');
                await runExecute(`UPDATE orbitcard_managed_cards SET authorization_count=?,authorizations_checked_at=UTC_TIMESTAMP(3)
                    WHERE scope=? AND card_id=?`, [count,scope,cardId], opts);
            });
        }
        async function confirmRetirement(cardId, key, card) {
            if (Number(card?.card_id) !== Number(cardId) || card?.provider_status !== 'DELETED') {
                throw new CardPreparationError('删卡确认缺少相符的卡 ID 或 DELETED 状态');
            }
            return transaction(async tx => {
                const opts = { connection: tx };
                const [current] = await runQuery('SELECT * FROM orbitcard_managed_cards WHERE scope=? AND card_id=? FOR UPDATE', [scope,cardId], opts);
                if (!current || current.active_job || current.retirement_key !== key) throw new CardPreparationError('删卡意图已变更，不能确认删除');
                await methods(baseUrl, tx).syncCards([card]);
                await runExecute("UPDATE orbitcard_managed_cards SET retirement_state='confirmed' WHERE scope=? AND card_id=? AND retirement_key=?", [scope,cardId,key], opts);
                return card;
            });
        }
        async function listCards() {
            return query('SELECT * FROM orbitcard_managed_cards WHERE scope = ? ORDER BY successful_order_count DESC, card_id', [scope]);
        }
        function disableExhaustedCards() {
            return usage.disableExhaustedCards(scope, options);
        }
        async function setCardAvailability(cardId, disabled, reason) {
            return transaction(async connection => {
                const opts = { connection };
                const [card] = await runQuery('SELECT * FROM orbitcard_managed_cards WHERE scope=? AND card_id=? FOR UPDATE', [scope, cardId], opts);
                if (!card) throw new CardPreparationError('卡片不存在，请先同步卡片');
                if (card.active_job) throw new CardPreparationError('卡片仍被订单占用，请先核对原订单后修改');
                if (poolPolicy.exhausted(card)) throw new CardPreparationError('卡片已达到成功会员订单上限，不能修改使用状态');
                if (!disabled && card.retirement_key) throw new CardPreparationError('卡片已有退役申请，请先核对原删卡结果');
                if (disabled) await runExecute(`UPDATE orbitcard_managed_cards SET disabled_at = UTC_TIMESTAMP(3),
                    disabled_code = 'manual', disabled_reason = ?, disabled_job_key = NULL WHERE scope=? AND card_id=?`, [reason, scope, cardId], opts);
                else await runExecute(`UPDATE orbitcard_managed_cards SET disabled_at = NULL, disabled_code = NULL,
                    disabled_reason = NULL, disabled_job_key = NULL WHERE scope=? AND card_id=?`, [scope, cardId], opts);
                return { card_id: Number(cardId), disabled, provider_status: card.provider_status };
            });
        }
        async function issueForJob(jobKey) {
            const rows = await query('SELECT * FROM orbitcard_card_issues WHERE scope=? AND job_key=? ORDER BY created_at DESC LIMIT 1', [scope, jobKey]);
            return rows[0] || null;
        }
        // Gemini keeps its own funding table. A recharge whose result is still open can
        // land on the card later, so neither payment path may reserve that card meanwhile.
        async function hasUnresolvedGeminiFunding(cardId, opts) {
            const rows = await runQuery(`SELECT funding_key FROM gemini_card_fundings
                WHERE scope=? AND card_id=? AND state IN ('prepared','pending','unknown') LIMIT 1`, [scope, cardId], opts);
            return rows.length > 0;
        }
        async function reserveCard(cardId, jobKey, planType) {
            const plan = planFor(planType);
            return transaction(async tx => {
                const opts = { connection: tx };
                const tasks = await runQuery('SELECT * FROM task_logs WHERE job_key=? FOR UPDATE', [jobKey], opts);
                const task = tasks[0];
                if (!task || task.manual_result || task.manual_local_released_at || !['preparing','prepared'].includes(task.orbitcard_state) || cardScope(task.orbitcard_base_url) !== scope || planFor(task.orbitcard_plan_type) !== plan) {
                    throw new CardPreparationError('充值任务已变更，不能预占卡片');
                }
                if ([task.orbitcard_retry_first_card_id, task.orbitcard_retry_second_card_id].filter(Boolean).map(Number).includes(Number(cardId))) return null;
                const cards = await runQuery('SELECT * FROM orbitcard_managed_cards WHERE scope=? AND card_id=? FOR UPDATE', [scope,cardId], opts);
                const card = cards[0];
                const uses = await runQuery('SELECT * FROM orbitcard_card_uses WHERE job_key=? FOR UPDATE', [jobKey], opts);
                if (uses[0]) {
                    if (uses[0].state === 'reserved' && Number(uses[0].card_id) === Number(cardId) && card?.active_job === jobKey)
                        return card.provider_status === 'ACTIVE' && poolPolicy.eligible(card) ? card : null;
                    throw new CardPreparationError('本任务已绑定卡片，不允许更换支付卡');
                }
                if (!card || card.active_job || card.provider_status !== 'ACTIVE'
                    || !poolPolicy.eligible(card) || await hasUnresolvedGeminiFunding(cardId, opts)) return null;
                await runExecute('INSERT INTO orbitcard_card_uses (job_key,scope,card_id,plan_type,state) VALUES (?,?,?,?,\'reserved\')', [jobKey,scope,cardId,plan], opts);
                await runExecute('UPDATE orbitcard_managed_cards SET active_job=? WHERE scope=? AND card_id=?', [jobKey,scope,cardId], opts);
                await runExecute('UPDATE task_logs SET orbitcard_card_id=? WHERE job_key=?', [cardId,jobKey], opts);
                return { ...card, active_job: jobKey };
            });
        }
        async function pendingIssue(planType, includeReleased = false) {
            const rows = await query(`SELECT * FROM orbitcard_card_issues WHERE scope=? AND plan_type=?
                AND state IN ('prepared','submitting','pending','unknown')${includeReleased ? " AND (local_released_at IS NULL OR order_no IS NOT NULL AND order_no <> '')" : ' AND local_released_at IS NULL'} ORDER BY updated_at, created_at LIMIT 1`, [scope,planFor(planType)]);
            return rows[0] || null;
        }
        async function listPendingIssues(includeReleased = false) {
            return query(`SELECT * FROM orbitcard_card_issues WHERE scope=?
                AND state IN ('prepared','submitting','pending','unknown')${includeReleased ? " AND (local_released_at IS NULL OR order_no IS NOT NULL AND order_no <> '')" : ' AND local_released_at IS NULL'} ORDER BY updated_at, created_at`, [scope]);
        }
        async function createManualIssue({ issue_key, plan_type, product_code, amount, credential_hash, request_body, replacement_for_card_id = null, replacement_for_job_key = '' }) {
            await execute(`INSERT INTO orbitcard_card_issues (issue_key,scope,job_key,plan_type,product_code,amount,credential_hash,request_body,replacement_for_card_id,replacement_for_job_key,state)
                VALUES (?,?,NULL,?,?,?,?,?,?,?,'prepared')`, [issue_key,scope,plan_type,product_code,amount,credential_hash,request_body,replacement_for_card_id,replacement_for_job_key]);
            return { issue_key, scope, job_key: null, plan_type, product_code, amount, credential_hash, request_body, replacement_for_card_id, replacement_for_job_key, state: 'prepared' };
        }
        async function replacementForCard(cardId, jobKey = '') {
            const [issue] = await query('SELECT * FROM orbitcard_card_issues WHERE scope=? AND replacement_for_card_id=? AND replacement_for_job_key=? LIMIT 1', [scope, cardId, jobKey]);
            return issue || null;
        }
        async function updateIssue(key, { state, order_no, card_id, message, provider_status, completed, fee_snapshot, retry_at }) {
            await execute(`UPDATE orbitcard_card_issues SET state=?,order_no=COALESCE(NULLIF(?,''),order_no),
                card_id=COALESCE(?,card_id),message=?,provider_status=COALESCE(?,provider_status),completed=COALESCE(?,completed),
                fee_snapshot=COALESCE(?,fee_snapshot),retry_at=COALESCE(?,retry_at)
                WHERE issue_key=? AND scope=? AND state NOT IN ('ready','failed')`,
            [state,order_no || null,card_id || null,message || '',provider_status || null,completed ?? null,fee_snapshot || null,retry_at ?? null,key,scope]);
        }
        async function completeIssue(issue, card) {
            // Persist the ready card and issue result together; recovery can safely replay this transaction.
            return transaction(async tx => {
                const opts = { connection: tx };
                const rows = await runQuery('SELECT * FROM orbitcard_managed_cards WHERE scope=? AND card_id=? FOR UPDATE', [scope,card.card_id], opts);
                if (!rows[0]) throw new CardPreparationError('新卡摘要尚未登记');
                await runExecute(`UPDATE orbitcard_managed_cards SET source='issued'
                    WHERE scope=? AND card_id=?`, [scope,card.card_id], opts);
                await runExecute(`UPDATE orbitcard_card_issues SET state='ready',card_id=?,message='开卡成功'
                    WHERE issue_key=? AND scope=?`, [card.card_id,issue.issue_key,scope], opts);
            });
        }
        async function listIssues() { return query('SELECT * FROM orbitcard_card_issues WHERE scope=? ORDER BY created_at DESC LIMIT 100', [scope]); }
        async function fundingForJob(jobKey) {
            const rows = await query('SELECT * FROM orbitcard_card_fundings WHERE scope=? AND job_key=? LIMIT 1', [scope,jobKey]);
            return rows[0] || null;
        }
        async function createFunding(funding) {
            return transaction(async tx => {
                const opts = { connection: tx }, manual = funding.job_key.startsWith('manual-');
                const [owner] = await runQuery(manual
                    ? 'SELECT * FROM orbitcard_admin_orders WHERE client_order_no = ? FOR UPDATE'
                    : 'SELECT * FROM task_logs WHERE job_key=? FOR UPDATE', [funding.job_key], opts);
                if (!owner || owner.manual_result || owner.manual_local_released_at || (manual ? owner.state !== 'preparing' || owner.scope !== scope
                    || Number(owner.card_id) !== Number(funding.card_id) || planFor(owner.plan_type) !== funding.plan_type
                    : !['preparing','prepared'].includes(owner.orbitcard_state) || cardScope(owner.orbitcard_base_url) !== scope
                    || Number(owner.orbitcard_card_id) !== Number(funding.card_id) || planFor(owner.orbitcard_plan_type) !== funding.plan_type)) {
                    throw new CardPreparationError('支付任务已变更，不能创建新的补款意图');
                }
                const [card] = await runQuery('SELECT * FROM orbitcard_managed_cards WHERE scope=? AND card_id=? FOR UPDATE',
                    [scope, funding.card_id], opts);
                if (!card || card.active_job !== funding.job_key) throw new CardPreparationError('补款卡片已不属于当前任务');
                await runExecute(`INSERT INTO orbitcard_card_fundings
                (funding_key,scope,job_key,plan_type,card_id,credential_hash,request_body,amount,target_balance,state)
                VALUES (?,?,?,?,?,?,?,?,?,'prepared')`, [funding.funding_key,scope,funding.job_key,funding.plan_type,funding.card_id,
                funding.credential_hash,funding.request_body,funding.amount,funding.target_balance], opts);
                return {...funding,scope,state:'prepared'};
            });
        }
        async function updateFunding(key, {state,order_no,provider_status,fee_snapshot,retry_at,message}) {
            await execute(`UPDATE orbitcard_card_fundings SET state=?,order_no=COALESCE(NULLIF(?,''),order_no),
                provider_status=COALESCE(?,provider_status),fee_snapshot=COALESCE(?,fee_snapshot),
                retry_at=GREATEST(COALESCE(retry_at,0),COALESCE(?,0)),message=? WHERE funding_key=? AND scope=? AND state NOT IN ('ready','failed')`,
            [state,order_no || null,provider_status || null,fee_snapshot || null,retry_at ?? null,message || '',key,scope]);
        }
        async function deferFunding(key, retryAt) {
            await execute(`UPDATE orbitcard_card_fundings SET retry_at=GREATEST(COALESCE(retry_at,0),?)
                WHERE funding_key=? AND scope=? AND state<>'failed'`, [retryAt,key,scope]);
        }
        async function listFundings(pending = false) {
            return query(`SELECT * FROM orbitcard_card_fundings WHERE scope=?${pending ? " AND state IN ('prepared','submitting','pending','unknown')" : ''}
                ORDER BY updated_at ${pending ? 'ASC' : 'DESC'} LIMIT 100`, [scope]);
        }
        async function reserveCardForExternal(cardId, jobKey, planType, excludeCardIds = []) {
            if (!jobKey || typeof jobKey !== 'string' || jobKey.length > 64) {
                throw new CardPreparationError('外部任务标识无效');
            }
            const excluded = new Set((Array.isArray(excludeCardIds) ? excludeCardIds : []).map(Number).filter(Number.isFinite));
            if (excluded.has(Number(cardId))) return null;
            return transaction(async tx => {
                const opts = { connection: tx };
                const [card] = await runQuery('SELECT * FROM orbitcard_managed_cards WHERE scope=? AND card_id=? FOR UPDATE', [scope, cardId], opts);
                const [existingUse] = await runQuery('SELECT * FROM orbitcard_card_uses WHERE job_key=? FOR UPDATE', [jobKey], opts);
                if (existingUse) {
                    if (existingUse.state === 'reserved' && Number(existingUse.card_id) === Number(cardId) && card?.active_job === jobKey) {
                        return card.provider_status === 'ACTIVE' && poolPolicy.eligible(card) ? card : null;
                    }
                    throw new CardPreparationError('本任务已绑定卡片，不允许重复占卡');
                }
                if (!card || card.active_job || card.provider_status !== 'ACTIVE' || !poolPolicy.eligible(card)
                    || await hasUnresolvedGeminiFunding(cardId, opts)) return null;
                await runExecute("INSERT INTO orbitcard_card_uses (job_key,scope,card_id,plan_type,state) VALUES (?,?,?,?,'reserved')",
                    [jobKey, scope, cardId, String(planType || 'gemini').slice(0, 64)], opts);
                await runExecute('UPDATE orbitcard_managed_cards SET active_job=? WHERE scope=? AND card_id=?', [jobKey, scope, cardId], opts);
                return { ...card, active_job: jobKey };
            });
        }
        return { confirmRetirement, syncCards, listCards, disableExhaustedCards, setCardAvailability, saveAuthorizations, reserveCard, reserveCardForExternal, pendingIssue, listPendingIssues, createManualIssue, replacementForCard, updateIssue, completeIssue, listIssues, issueForJob,
            fundingForJob, createFunding, updateFunding, deferFunding, listFundings };
    }

    async function withCardAllocationLock(baseUrl, fn) {
        const scope = cardScope(baseUrl), name = `oc-card-${scope.slice(0, 48)}`;
        const connection = await openLockConnection();
        try {
            const rows = await runQuery('SELECT GET_LOCK(?, 10) AS acquired', [name], { connection });
            if (Number(rows[0]?.acquired) !== 1) throw Object.assign(new CardPreparationError('支付卡正在分配，请稍后重试'), { code: 'CARD_ALLOCATION_BUSY' });
            return await fn(methods(baseUrl, connection));
        } finally {
            // A dedicated connection cannot starve the query/transaction pool.
            // Disconnect always releases the advisory lock, including error paths.
            connection.destroy();
        }
    }

    // Called inside the same transaction that settles the CDK. Lock order is task -> card -> use.
    async function settleCardUse(jobKey, orbitcardState, options) {
        const [owner] = await runQuery('SELECT manual_local_released_at FROM task_logs WHERE job_key=?', [jobKey], options);
        if (owner?.manual_local_released_at) return;
        const found = await runQuery('SELECT * FROM orbitcard_card_uses WHERE job_key=?', [jobKey], options);
        const initial = found[0];
        if (!initial) return; // Historical orders predate automatic card allocation.
        const [card] = await runQuery('SELECT * FROM orbitcard_managed_cards WHERE scope=? AND card_id=? FOR UPDATE', [initial.scope,initial.card_id], options);
        const uses = await runQuery('SELECT * FROM orbitcard_card_uses WHERE job_key=? FOR UPDATE', [jobKey], options);
        const current = uses[0], next = settlementState(current.state, orbitcardState);
        if (next === current.state) return;
        if (!card || card.active_job !== jobKey || current.scope !== initial.scope || Number(current.card_id) !== Number(initial.card_id)) {
            throw new CardPreparationError('支付卡占用或归属不一致，保留原订单和资金记录，请人工核对');
        }
        if (next === 'consumed' || orbitcardState === 'failed') {
            const [task] = await runQuery('SELECT * FROM task_logs WHERE job_key=?', [jobKey], options);
            let snapshot;
            try { snapshot = JSON.parse(task?.gpt_api_raw); } catch { /* no verified platform result */ }
            if (next === 'consumed') await usage.recordSuccess({ scope: current.scope, cardId: current.card_id,
                clientOrderNo: task?.orbitcard_client_order_no, orderId: task?.gpt_api_order_id || null, snapshot }, options);
            else await require('../orbitcard/orbitcard-card-failure').disableFailedCard({ runExecute, scope: current.scope,
                cardId: current.card_id, jobKey, snapshot, options, expected: {
                    clientOrderNo: task?.orbitcard_client_order_no, orderId: task?.gpt_api_order_id,
                    cardId: current.card_id, email: task?.orbitcard_email,
                    planType: require('../config/plan-registry').providerPlanType(task?.orbitcard_plan_type) } });
        }
        await runExecute('UPDATE orbitcard_card_uses SET state=? WHERE job_key=?', [next,jobKey], options);
        await runExecute('UPDATE orbitcard_managed_cards SET active_job=NULL WHERE scope=? AND card_id=? AND active_job=?',
            [current.scope,current.card_id,jobKey], options);
    }

    async function getCardIssueForTask(jobKey) {
        // The issue intent can commit before its key is attached to the task.
        // Include that durable owner link so a crash cannot hide an unresolved issue.
        const rows = await runQuery(`SELECT i.* FROM orbitcard_card_issues i JOIN task_logs t
            ON (i.job_key=t.job_key OR i.issue_key=t.orbitcard_issue_key)
            WHERE t.job_key=? LIMIT 2`, [jobKey]);
        if (rows.length > 1) throw new CardPreparationError('原任务关联多笔开卡申请，请人工核对，不能自动释放');
        return rows[0] || null;
    }
    async function getCardFundingForTask(jobKey) {
        const rows = await runQuery('SELECT * FROM orbitcard_card_fundings WHERE job_key=? LIMIT 1', [jobKey]);
        return rows[0] || null;
    }
    async function settleExternalCardUse(jobKey, { outcome = 'released', clientOrderNo = null, orderId = null, source = 'gemini', proof = {}, disableCard = false, disableCode = 'gemini_card_failed', disableReason = '' } = {}, options = {}) {
        const runInTx = async opts => {
            const [initial] = await runQuery('SELECT * FROM orbitcard_card_uses WHERE job_key=?', [jobKey], opts);
            if (!initial) return { settled: false };
            const [card] = await runQuery('SELECT * FROM orbitcard_managed_cards WHERE scope=? AND card_id=? FOR UPDATE', [initial.scope, initial.card_id], opts);
            const [current] = await runQuery('SELECT * FROM orbitcard_card_uses WHERE job_key=? FOR UPDATE', [jobKey], opts);
            if (!current || current.state !== 'reserved') return { settled: false, state: current?.state || null };
            const nextState = outcome === 'success' ? 'consumed' : 'released';
            if (nextState === 'consumed') {
                await usage.recordExternalSuccess({
                    scope: current.scope,
                    cardId: current.card_id,
                    clientOrderNo: clientOrderNo || jobKey,
                    orderId: orderId || null,
                    source,
                    proof
                }, opts);
            } else if (disableCard && card && !card.disabled_at) {
                await runExecute(`UPDATE orbitcard_managed_cards SET disabled_at=UTC_TIMESTAMP(3),
                    disabled_code=?, disabled_reason=?, disabled_job_key=?
                    WHERE scope=? AND card_id=? AND disabled_at IS NULL`,
                [String(disableCode || 'gemini_card_failed').slice(0, 128),
                    String(disableReason || 'Gemini 绑卡支付出现卡片相关失败，已自动停用').slice(0, 255),
                    String(jobKey).slice(0, 128), current.scope, current.card_id], opts);
            }
            await runExecute('UPDATE orbitcard_card_uses SET state=? WHERE job_key=?', [nextState, jobKey], opts);
            await runExecute('UPDATE orbitcard_managed_cards SET active_job=NULL WHERE scope=? AND card_id=? AND active_job=?',
                [current.scope, current.card_id, jobKey], opts);
            return { settled: true, state: nextState, cardId: Number(current.card_id) };
        };
        if (options?.connection) return runInTx(options);
        return withTransaction(connection => runInTx({ connection }));
    }

    return { cardMethods: methods, withCardAllocationLock, settleCardUse, settleExternalCardUse, getCardIssueForTask, getCardFundingForTask };
};
