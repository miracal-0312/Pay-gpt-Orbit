'use strict';

// Only request identifiers persist in the tab. Session remains in the textarea until submission.
const DIAG_REQUEST_KEY = 'orbitcard_debug_request_id';
let diagLogCursor = 0, diagLogKey = '', diagLogLines = [], diagLogSequence = 0, diagReading = false;
let diagLogChars = 0;
let diagLogRevision = '';
let diagFollowCurrentOrder = false;
const DIAG_LOG_CHAR_LIMIT = 1024 * 1024;
let diagOrder = null, diagPayBusy = false, diagQueryBusy = false;
let diagSubmissionRejected = false;
let diagOrderQueued = false;
function diagTrackingBudget() { return (diagOrderQueued ? 45 : 15) * 60 * 1000; }
let diagTrackingStarted = 0, diagPollFailures = 0, diagNextPollAt = 0, diagPolling = false, diagPreflightBusy = false;
try { $('diagRequestId').value = sessionStorage.getItem(DIAG_REQUEST_KEY) || ''; } catch (_) { /* storage unavailable */ }
function diagSetRequestId(id) {
    if (id !== $('diagRequestId').value) { diagOrderQueued = false; diagTrackingStarted = 0; }
    $('diagRequestId').value = id;
    try { if (id) sessionStorage.setItem(DIAG_REQUEST_KEY, id); else sessionStorage.removeItem(DIAG_REQUEST_KEY); } catch (_) { /* keep current page identity */ }
}
function diagFollow(key, followOrder = false, restartTracking = true) {
    diagFollowCurrentOrder = followOrder;
    if (restartTracking || !diagTrackingStarted) diagTrackingStarted = Date.now();
    diagPollFailures = 0; diagNextPollAt = 0;
    diagLogRevision = '';
    $('diagTraceId').value = key; diagLogSequence++; diagLogKey = key; diagLogCursor = 0; diagLogLines = []; diagLogChars = 0;
    if (typeof diagResetTraceEntries === 'function') diagResetTraceEntries(key);
    $('diagTraceLog').textContent = '正在读取持久化日志…';
    $('diagLogState').textContent = `${key} · 等待读取`;
}
async function diagReadLogs(reset = false) {
    const key = $('diagTraceId').value.trim();
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(key)) throw new Error('请填写有效的预检编号或任务日志编号');
    if (reset || key !== diagLogKey) diagFollow(key);
    const sequence = diagLogSequence;
    if (diagReading) return;
    diagReading = true;
    const isGeminiTrace = /^(?:GM[A-Za-z0-9]+|gem-GM[A-Za-z0-9]+(?:-\d+)?)$/i.test(key);
    try {
        const data = isGeminiTrace
            ? await request(`/api/admin/gemini/orders/${encodeURIComponent(key)}/trace`)
            : await request(`/api/admin/orbitcard/diagnostics/logs/${encodeURIComponent(key)}?cursor=${diagLogCursor}&revision=${encodeURIComponent(diagLogRevision)}`);
        if (sequence !== diagLogSequence) return;
        diagLogCursor = data.next_cursor;
        diagLogRevision = data.revision || '';
        if (data.reset || isGeminiTrace) { diagLogLines = []; diagLogChars = 0; }
        for (const entry of data.entries || []) {
            const full = `[${new Date(entry.ts).toLocaleString('zh-CN')}] ${entry.event || 'log'} · ${entry.text || ''}${entry.data ? '\n' + JSON.stringify(entry.data, null, 2) : ''}`;
            const line = full.length > 32768 ? full.slice(0, 32768) + '\n[预览已缩短，完整内容请下载日志]' : full;
            diagLogLines.push(line); diagLogChars += line.length;
            while (diagLogLines.length > 1000 || diagLogChars > DIAG_LOG_CHAR_LIMIT) diagLogChars -= diagLogLines.shift().length;
        }
        const metaBar = typeof $ === 'function' ? $('diagGeminiTraceMeta') : null;
        if (metaBar) {
            if (isGeminiTrace && data.order) {
                const o = data.order;
                const escFn = typeof diagEscape === 'function' ? diagEscape : (v => String(v ?? ''));
                const pay = (o.paymentAmount != null && o.paymentCurrency) ? ` · 实扣 ${escFn(o.paymentAmount)} ${escFn(o.paymentCurrency)}` : '';
                const card = o.useExistingCard ? `复用已绑卡${o.cardLast4 ? ` (****${escFn(o.cardLast4)})` : ''}` : o.orbitcardCardId ? `共享卡 #${escFn(o.orbitcardCardId)}${o.cardLast4 ? ` (****${escFn(o.cardLast4)})` : ''}` : '未分配卡片';
                metaBar.hidden = false;
                metaBar.innerHTML = `<div><strong>Gemini 订单链路：<code>${escFn(o.orderNo)}</code></strong> · CDK <code>${escFn(o.cdkCode)}</code> · ${escFn(o.planName || o.planType)} · ${escFn(o.email || '—')} · ${card}${pay} · 状态 ${escFn(o.status)} (${escFn(o.stage)})</div><div class="row"><button type="button" class="secondary" data-gem-cdk-track="${escFn(o.cdkCode)}">追踪此卡密</button><button type="button" class="secondary" data-jump-gemini-orders="1">返回 Gemini 订单</button></div>`;
            } else {
                metaBar.hidden = true;
                metaBar.innerHTML = '';
            }
        }
        $('diagTraceLog').textContent = diagLogLines.join('\n\n') || '尚无持久化记录。';
        $('diagLogState').textContent = isGeminiTrace
            ? `${data.trace_id || key}（Gemini 合并链路）· ${data.exists ? `共合并 ${(data.entries || []).length} 条订单/补款/共享卡池日志` : '未找到该 Gemini 订单或链路日志'}`
            : `${key} · ${data.has_more ? '还有后续记录，点击“读取后续记录”或等待自动跟踪' : data.exists ? '已读到当前末尾' : '日志尚未生成'} · 页面保留容量范围内最近 1000 条预览，完整历史可下载`;
        if (typeof diagOnLogsUpdated === 'function') diagOnLogsUpdated(key, isGeminiTrace ? { ...data, reset: true } : data);
    } catch (error) { if (sequence === diagLogSequence) $('diagLogState').textContent = `日志读取失败：${error.message}`; throw error; }
    finally { diagReading = false; }
}
function diagShowConcurrency(simulation) {
    $('diagConcurrency').hidden = !simulation;
    $('diagConcurrencyRows').replaceChildren();
    if (!simulation) return;
    const summary = simulation.summary;
    const contention = simulation.initial_contention;
    $('diagConcurrencySummary').textContent = `${simulation.task_count} 个任务：分配现有卡 ${summary.assigned} 个（直接支付 ${summary.pay}、需补款 ${summary.fund}），等待 ${summary.waiting} 个（最多 1 个），未分配 ${summary.blocked} 个。模型内重复分配 ${summary.duplicate_assignments} 次。${contention ? `初始有 ${contention.tasks} 个任务同时首选卡 ${contention.card_id}，分配时会重新检查占用。` : ''}`;
    $('diagConcurrencyBudget').textContent = `账户快照 ${simulation.budget.available} USD；模拟预留预算 ${simulation.budget.reserved} USD；剩余 ${simulation.budget.remaining} USD。预算仅包含预计补款。停用卡补开由实际订单和后台处理；此处展示现有卡的快照模拟结果。`;
    const actions = { pay: '可直接支付', fund: '分配后需补款', wait: '等待', blocked: '未分配' };
    const reasons = { reserved_in_simulation: '仅在模拟中占用', busy: '卡片已被其他任务占用',
        authorizations_unconfirmed: '授权次数未确认', status_unconfirmed: '卡片状态未确认', account_balance: '共享账户预算不足', card_balance: '套餐全额补款后仍不满足最低留存，请联系客服', queue_full: '等待队列已满，请 10 分钟后再下单',
        no_available_card: '快照中没有可用支付卡', card_error_disabled: '订阅卡片错误，已停用', multiple_waiting: '多项等待条件' };
    $('diagConcurrencyRows').innerHTML = simulation.tasks.map(row => {
        const reason = row.reasons?.map(value => reasons[value] || value).join('、') || row.message || reasons[row.reason] || row.reason;
        return `<tr><td>${escapeHtml(row.task)}</td><td>${escapeHtml(row.initial_card_id ?? '—')}</td><td>${escapeHtml(actions[row.action] || row.action)}</td><td>${escapeHtml(row.card_id ?? '—')}</td><td>${escapeHtml(row.funding_amount)}</td><td>${escapeHtml(reason)}</td></tr>`;
    }).join('');
}
function diagPlanRequired() {
    const plan = $('diagPlan').value;
    if (!plan) throw new Error('请先读取并选择卡台开放的套餐');
    return plan;
}
async function diagPreflight(stage) {
    if (diagPreflightBusy) return;
    const input = { stage, request_id: crypto.randomUUID() };
    if (!['plans','balance','session'].includes(stage)) input.plan_type = diagPlanRequired();
    if (stage === 'concurrency') {
        input.concurrent_tasks = Number($('diagConcurrentTasks').value);
        if (!Number.isSafeInteger(input.concurrent_tasks) || input.concurrent_tasks < 2 || input.concurrent_tasks > 100) {
            throw new Error('并发模拟任务数必须为 2 到 100 的整数');
        }
    }
    if (['session','full'].includes(stage)) input.session = $('diagSession').value;
    const buttons = [...document.querySelectorAll('[data-diag-stage]')];
    diagPreflightBusy = true;
    buttons.forEach(button => { button.disabled = true; });
    diagFollow(`debug-${input.request_id}`);
    diagShowConcurrency(null);
    $('diagSteps').textContent = '预检进行中，只调用读取接口…';
    $('diagResult').textContent = '等待本次预检结果…';
    try {
        const data = await diagnosticFetch('/api/admin/orbitcard/diagnostics/preflight', input);
        diagFollow(data.trace_id);
        $('diagSteps').innerHTML = data.steps.map(step => {
            const passed = step.state === 'passed';
            const label = passed ? step.step === 'concurrency' ? '完成模拟' : step.simulated ? '模拟通过' : '通过'
                : step.state === 'waiting' ? '等待' : '未通过';
            const colorClass = passed ? 'debug-passed' : step.state === 'waiting' ? 'muted' : 'debug-failed';
            return `<li class="${colorClass}"><strong>${label}</strong> · ${escapeHtml(step.message)} <small>${step.elapsed_ms} ms</small></li>`;
        }).join('');
        $('diagResult').textContent = JSON.stringify({ read_only: data.read_only, ready: data.ready, ...data.result }, null, 2);
        diagShowConcurrency(data.result.concurrency);
        if (Array.isArray(data.result.plans)) {
            const selectedPlan = $('diagPlan').value;
            $('diagPlan').replaceChildren(new Option('请选择平台已开放套餐', ''));
            for (const plan of data.result.plans) $('diagPlan').add(new Option(`${plan.name}（${plan.type}）`, plan.type));
            if (data.result.plans.some(plan => plan.type === selectedPlan)) $('diagPlan').value = selectedPlan;
        }
        const completed = stage === 'full' ? '完整流程模拟成功，未创建订单或扣款。'
            : stage === 'concurrency' ? '并发模拟完成，请查看分配与等待结果。' : '只读预检完成。';
        const waiting = data.steps.at(-1)?.state === 'waiting';
        notice(data.passed ? completed : waiting ? '模拟停在等待步骤，请查看原因。' : '预检未通过，请查看具体步骤及日志。', data.passed ? 'success' : waiting ? '' : 'error');
        await diagReadLogs();
    } catch (error) { $('diagSteps').textContent = `预检失败：${error.message}`; await diagReadLogs().catch(() => {}); throw error; }
    finally { diagPreflightBusy = false; buttons.forEach(button => { button.disabled = false; }); }
}
document.querySelectorAll('[data-diag-stage]').forEach(button => {
    button.onclick = () => perform(() => diagPreflight(button.dataset.diagStage));
});
$('diagSessionFile').addEventListener('change', async event => {
    const file = event.target.files?.[0]; if (!file) return;
    if (file.size > 200 * 1024) { notice('Session 文件超过 200 KB', 'error'); return; }
    try { const text = await file.text(); JSON.parse(text); $('diagSession').value = text; }
    catch (_) { $('diagSession').value = ''; notice('Session 文件不是有效 JSON', 'error'); }
});
function diagShowOrder(order) {
    diagOrderQueued = diagOrder?.request_id === order.request_id ? diagOrderQueued || Boolean(order.queued) : Boolean(order.queued);
    diagOrder = order;
    diagSubmissionRejected = false;
    showPaymentQueueFull(order, order.request_id);
    if (diagFollowCurrentOrder && order.client_order_no && diagLogKey !== order.client_order_no) {
        diagFollow(order.client_order_no, true, false);
    }
    const terminal = !order.queued && ['success','failed','rejected'].includes(order.state);
    $('diagNewTest').disabled = !terminal;
    $('diagPay').disabled = Boolean(order.queued) || !['preparing','prepared','retry_waiting'].includes(order.state);
    $('diagPay').textContent = order.queued ? '排队等待，系统会自动继续' : order.state === 'retry_waiting' ? '提交 Session 换卡重试 · 真实扣款' : ['preparing','prepared'].includes(order.state) ? '继续原测试订单准备 · 可能真实扣款'
        : ['funding_waiting','funding_review'].includes(order.state) ? '补款正在核对，请查询原任务' : '当前订单已结束或已提交，请查询原单';
    $('diagOrderState').textContent = `${order.client_order_no} · 第 ${order.attempt || 1} / 3 次尝试 · ${order.plan_name || order.plan_type} · ${order.card_id ? `卡 ${order.card_id}` : '待选卡'} · ${order.queued ? '排队等待' : order.state} · ${order.message || ''}`;
    $('diagCaptcha').replaceChildren();
    if (order.captcha?.url) {
        try {
            const url = new URL(order.captcha.url);
            if (url.protocol === 'https:') { const link = document.createElement('a'); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = '打开平台验证页面'; $('diagCaptcha').append(link); }
        } catch (_) { /* malformed challenge */ }
    }
}
async function diagResumeOrder(order) {
    await selectView('diagnostics/payment');
    diagSetRequestId(order.request_id);
    // Resume the persisted plan even before the optional catalog preflight has run.
    if (![...$('diagPlan').options].some(option => option.value === order.plan_type)) {
        $('diagPlan').add(new Option(order.plan_name || order.plan_type, order.plan_type));
    }
    $('diagPlan').value = order.plan_type;
    $('diagSession').value = ''; $('diagSessionFile').value = ''; $('diagAuthorized').checked = false;
    diagFollow(order.client_order_no, true); diagShowOrder(order);
    notice(`已载入原测试请求 ${order.request_id}；重新上传该账号 Session 后继续。`, 'success');
    $('diagSession').focus();
}
async function diagQueryOrder(refresh = true) {
    const id = $('diagRequestId').value.trim();
    if (!id) throw new Error('尚无测试请求编号');
    if (diagQueryBusy) return;
    diagQueryBusy = true;
    try {
        const data = await request(`/api/admin/manual/orders/${encodeURIComponent(id)}${refresh ? '/refresh' : ''}`, refresh ? {} : undefined);
        if (!diagLogKey && selectedDiagnostic === 'payment') diagFollowCurrentOrder = true;
        diagShowOrder(data.order);
        return data.order;
    } finally { diagQueryBusy = false; }
}
$('diagPay').onclick = () => perform(async () => {
    if (diagPayBusy) return;
    if (diagOrder?.queued) throw new Error('当前测试订单正在排队，请查询原订单，系统会自动继续。');
    if (!$('diagAuthorized').checked) throw new Error('请确认目标账号授权及真实扣款');
    const plan = diagPlanRequired();
    try { JSON.parse($('diagSession').value); } catch (_) { throw new Error('请填写完整 Session JSON'); }
    let id = $('diagRequestId').value.trim();
    if (!id) { id = crypto.randomUUID(); diagSetRequestId(id); }
    diagPayBusy = true; diagSubmissionRejected = false; $('diagPay').disabled = true;
    diagFollow(`manual-${id}`, true);
    $('diagOrderState').textContent = '正在处理原请求；请勿创建新的付款请求。';
    try {
        const data = await diagnosticFetch('/api/admin/manual/orders', {
            request_id: id, mode: 'test', plan_type: plan, cdk_code: '', session: $('diagSession').value, authorized: true
        });
        $('diagSession').value = ''; $('diagSessionFile').value = ''; $('diagAuthorized').checked = false;
        diagShowOrder(data.order);
        notice('测试订单已保存；请查看链路日志及原订单结果。', 'success');
    } catch (error) {
        if (error.httpStatus === 429 || error.error_code === 'PAYMENT_QUEUE_FULL') {
            diagSubmissionRejected = true;
            $('diagOrderState').textContent = error.error_code === 'PAYMENT_QUEUE_FULL' ? PAYMENT_QUEUE_FULL_MESSAGE : error.message;
            throw error;
        }
        $('diagOrderState').textContent = `请求结果待核对：${error.message}。保留原编号；如继续提交，仍使用同一请求。`;
        await diagQueryOrder(false).catch(() => {});
        throw error;
    } finally {
        diagPayBusy = false;
        if (diagSubmissionRejected || !diagOrder || (!diagOrder.queued && ['preparing','prepared','retry_waiting'].includes(diagOrder.state))) $('diagPay').disabled = false;
        if (!diagSubmissionRejected) await diagReadLogs().catch(() => {});
    }
});
$('diagQueryOrder').onclick = () => perform(async () => {
    const id = $('diagRequestId').value.trim(); if (id) diagFollow(`manual-${id}`, true);
    await diagQueryOrder(); await diagReadLogs();
});
$('diagNewTest').onclick = () => {
    if (!diagOrder || !['success','failed','rejected'].includes(diagOrder.state)) return;
    diagSetRequestId(''); diagOrder = null; $('diagNewTest').disabled = true;
    $('diagPay').disabled = false; $('diagPay').textContent = '真实扣款测试开通';
    $('diagAuthorized').checked = false; $('diagSession').value = ''; $('diagSessionFile').value = '';
    $('diagOrderState').textContent = '已结束上一笔测试；新的测试需要重新上传 Session 并确认授权。';
};
$('diagReadLogs').onclick = () => perform(() => diagReadLogs(true));
$('diagMoreLogs').onclick = () => perform(() => diagReadLogs());
$('diagDownload').onclick = () => perform(async () => {
    const key = $('diagTraceId').value.trim();
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(key)) throw new Error('请填写有效的任务日志编号');
    if (/^(?:GM[A-Za-z0-9]+|gem-GM[A-Za-z0-9]+(?:-\d+)?)$/i.test(key)) {
        const data = await request(`/api/admin/gemini/orders/${encodeURIComponent(key)}/trace`);
        const ndjson = (data.entries || []).map(e => JSON.stringify(e)).join('\n') + '\n';
        downloadBlob(new Blob([ndjson], { type: 'application/x-ndjson;charset=utf-8' }), `gemini-trace-${data.trace_id || key}.jsonl`);
        return;
    }
    await downloadAudit(key, 'trace');
});
document.addEventListener('click', event => {
    const recent = event.target?.closest?.('[data-recent-trace]');
    if (recent && recent.dataset.recentTrace) {
        diagFollow(recent.dataset.recentTrace);
        perform(() => diagReadLogs());
        return;
    }
    const button = event.target.closest('[data-debug-trace]'); if (!button) return;
    const trackDlg = $('geminiCdkTrackDialog');
    if (trackDlg && trackDlg.open) trackDlg.close();
    selectView('diagnostics/trace');
    diagFollow(button.dataset.debugTrace);
    perform(async () => { await diagReadLogs(); $('diagTraceId').scrollIntoView({ behavior: 'smooth', block: 'center' }); });
});
$('diagAutoLogs').addEventListener('change', () => {
    diagTrackingStarted = Date.now(); diagPollFailures = 0; diagNextPollAt = 0;
});
setInterval(async () => {
    if (document.hidden || selected !== 'diagnostics' || !['payment','trace'].includes(selectedDiagnostic) || !$('diagAutoLogs').checked || !localStorage.getItem(SECONDARY_KEY) || diagPolling || (diagSubmissionRejected && diagFollowCurrentOrder)) return;
    if (!diagTrackingStarted) diagTrackingStarted = Date.now();
    if (Date.now() - diagTrackingStarted >= diagTrackingBudget() || diagPollFailures >= 5) {
        $('diagAutoLogs').checked = false;
        $('diagLogState').textContent = '自动跟踪已暂停；需要继续时，请重新勾选自动跟踪。';
        return;
    }
    if (Date.now() < diagNextPollAt) return;
    diagPolling = true;
    try {
        if ($('diagTraceId').value.trim()) await diagReadLogs();
        if ($('diagRequestId').value && !diagPayBusy && !diagSubmissionRejected && (!diagOrder || diagOrder.queued || ['retry_waiting','funding_waiting','funding_review','submitting','pending','manual'].includes(diagOrder.state))) await diagQueryOrder();
        diagPollFailures = 0;
    } catch (_) { diagPollFailures++; }
    finally {
        diagNextPollAt = Date.now() + Math.min(60000, 10000 * 2 ** diagPollFailures);
        diagPolling = false;
    }
}, 10000);

// ================= TraceQueryToolbar & TraceOutputViewer =================
const DIAG_RECENT_TRACES_KEY = 'orbit_diag_recent_traces';
const DIAG_RECENT_MAX = 8;
let diagLogEntries = [];
let diagTraceFilter = 'all';
let diagTracePlainMode = false;

function diagEscape(value) {
    if (typeof escapeHtml === 'function') return escapeHtml(value);
    return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function diagLoadRecentTraces() {
    try {
        const raw = localStorage.getItem(DIAG_RECENT_TRACES_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id)).slice(0, DIAG_RECENT_MAX) : [];
    } catch (_) { return []; }
}

function diagSaveRecentTrace(key) {
    if (!key || !/^[a-zA-Z0-9_-]{1,80}$/.test(key)) return;
    const next = [key, ...diagLoadRecentTraces().filter(item => item !== key)].slice(0, DIAG_RECENT_MAX);
    try { localStorage.setItem(DIAG_RECENT_TRACES_KEY, JSON.stringify(next)); } catch (_) { /* storage unavailable */ }
    diagRenderRecentTraces();
}

function diagRenderRecentTraces() {
    const bar = $('diagRecentBar'), container = $('diagRecentChips');
    if (!bar || !container) return;
    const items = diagLoadRecentTraces();
    bar.hidden = !items.length;
    const active = $('diagTraceId')?.value?.trim() || diagLogKey;
    container.innerHTML = items.map(id => `<button type="button" class="secondary trace-chip${id === active ? ' active' : ''}" data-recent-trace="${diagEscape(id)}" title="读取 ${diagEscape(id)}">${diagEscape(id)}</button>`).join('');
}

function diagClassifyEntry(entry) {
    const event = String(entry?.event || 'log');
    const text = String(entry?.text || '');
    const data = entry?.data && typeof entry.data === 'object' ? entry.data : null;
    const order = data?.order && typeof data.order === 'object' ? data.order : null;
    const failureCode = String(order?.failureCode || data?.error_code || '');
    const isError = entry?.level === 'error' || entry?.level === 'warn'
        || data?.success === false
        || order?.status === 'failed' || order?.upstream_status === 'failed'
        || /(?:fail|error|mismatch|lock|timeout|rejected|blocked|denied|lost|stopped)/i.test(event)
        || Boolean(failureCode);
    const isCaptcha = order?.stage === 'awaiting_captcha' || order?.stage === 'captcha_submitted'
        || Boolean(data?.captcha_meta)
        || /captcha|人机验证|安全验证/i.test(`${event} ${text} ${failureCode}`);
    const isCard = /(?:card|fund|balance)/i.test(event) || entry?.source === 'gemini_funding' || ['getCardList', 'cardDetail'].includes(data?.operation);
    const isApi = ['request_started', 'request_finished', 'request_deferred', 'request_failed'].includes(event);
    const isKey = isError || isCaptcha || [
        'execution_lock_acquired', 'task', 'payment_plan_selected', 'payment_region_selected',
        'card_payment_decision', 'card_reserved', 'card_funds_before_subscription',
        'subscription_submission_started', 'subscription_submission_returned',
        'reconciled', 'payment_attempt_failed', 'worker_error', 'ownership_mismatch',
        'card_selection_support_locked', 'preflight_completed',
        'gemini_order', 'gemini_order_warn', 'gemini_order_error', 'gemini_card_funding', 'gemini_order_review'
    ].includes(event) || (event === 'request_finished' && data?.operation === 'createSubscription');
    const level = isError ? 'error' : isCaptcha ? 'captcha' : isCard ? 'cards' : isApi ? 'api' : isKey ? 'key' : 'info';
    return { isError, isCaptcha, isCard, isApi, isKey, level };
}

function diagEntryMatches(entry, filter, term) {
    const meta = diagClassifyEntry(entry);
    if (filter === 'key' && !meta.isKey) return false;
    if (filter === 'error' && !meta.isError) return false;
    if (filter === 'captcha' && !meta.isCaptcha) return false;
    if (filter === 'cards' && !meta.isCard) return false;
    if (filter === 'api' && !meta.isApi) return false;
    if (!term) return true;
    const hay = `${entry.event || ''} ${entry.text || ''} ${entry.data ? JSON.stringify(entry.data) : ''}`.toLocaleLowerCase();
    return hay.includes(term);
}

function diagPollCycleSignature(entries, start) {
    const first = entries[start];
    if (!first || first.event !== 'request_started' || first.data?.operation !== 'getSubscription') return null;
    const finished = entries[start + 1];
    if (!finished || finished.event !== 'request_finished' || finished.data?.operation !== 'getSubscription') return null;
    let end = start + 2;
    let checked = null, state = null;
    if (entries[end]?.event === 'subscription_result_checked') { checked = entries[end]; end++; }
    if (entries[end]?.event === 'task_state' && entries[end]?.data?.orbitcard_state === 'pending') { state = entries[end]; end++; }
    const order = finished.data?.order || checked?.data?.order || {};
    const status = String(order.status || '');
    const upstream = String(order.upstream_status || '');
    if (finished.data?.success !== true || !['pending', 'processing', 'running'].includes(status) || order.failureCode) return null;
    const sig = JSON.stringify([
        finished.data?.http_status, finished.data?.platform_code, status, upstream,
        order.stage || '', order.error_code || '', order.payment?.amount ?? null, order.payment?.currency || '',
        state?.text || ''
    ]);
    return { end, sig, summary: `status=${status}${order.stage ? ` · stage=${order.stage}` : ''}${order.payment?.amount ? ` · ${order.payment.amount} ${order.payment.currency || ''}` : ''}` };
}

function diagFoldTraceEntries(entries) {
    const items = [];
    let i = 0;
    while (i < entries.length) {
        // 1. Fold consecutive identical getSubscription polling rounds (keep 1st round visible, fold rounds 2..N).
        const cycle = diagPollCycleSignature(entries, i);
        if (cycle) {
            const firstEntries = entries.slice(i, cycle.end);
            let cursor = cycle.end;
            const repeated = [];
            while (cursor < entries.length) {
                const next = diagPollCycleSignature(entries, cursor);
                if (!next || next.sig !== cycle.sig) break;
                repeated.push(...entries.slice(cursor, next.end));
                cursor = next.end;
            }
            for (const entry of firstEntries) items.push({ kind: 'entry', entry });
            if (repeated.length) {
                const roundCount = repeated.filter(e => e.event === 'request_started').length;
                items.push({
                    kind: 'fold',
                    label: `已折叠 ${roundCount} 轮相同 getSubscription 轮询`,
                    meta: `${cycle.summary} · ${diagFormatTime(repeated[0].ts)} → ${diagFormatTime(repeated[repeated.length - 1].ts)}`,
                    entries: repeated
                });
            }
            i = cursor;
            continue;
        }
        // 2. Fold consecutive identical card_unavailable entries with the same reason.
        if (entries[i]?.event === 'card_unavailable') {
            const reason = String(entries[i].data?.reason || 'unavailable');
            let j = i + 1;
            while (j < entries.length && entries[j]?.event === 'card_unavailable' && String(entries[j].data?.reason || 'unavailable') === reason) j++;
            if (j - i >= 3) {
                items.push({
                    kind: 'fold',
                    label: `已折叠 ${j - i} 条同类排除记录：card_unavailable`,
                    meta: `reason=${reason}`,
                    entries: entries.slice(i, j)
                });
                i = j;
                continue;
            }
        }
        items.push({ kind: 'entry', entry: entries[i] });
        i++;
    }
    return items;
}

function diagFormatTime(ts) {
    const date = new Date(ts);
    if (!Number.isFinite(date.getTime())) return '—';
    return date.toLocaleString('zh-CN');
}

function diagFormatLine(entry) {
    const full = `[${diagFormatTime(entry.ts)}] ${entry.event || 'log'} · ${entry.text || ''}${entry.data ? '\n' + JSON.stringify(entry.data, null, 2) : ''}`;
    return full.length > 32768 ? full.slice(0, 32768) + '\n[预览已缩短，完整内容请下载日志]' : full;
}

function diagRenderEntryCard(entry) {
    const meta = diagClassifyEntry(entry);
    const badgeLabels = { error: '异常', captcha: '验证', cards: '卡池', api: '接口', key: '关键', info: '记录' };
    const event = String(entry.event || 'log');
    const text = String(entry.text || '');
    const hasData = entry.data && typeof entry.data === 'object' && Object.keys(entry.data).length > 0;
    const jsonText = hasData ? JSON.stringify(entry.data, null, 2) : '';
    const trimmedJson = jsonText.length > 32768 ? jsonText.slice(0, 32768) + '\n[预览已缩短，完整内容请下载日志]' : jsonText;
    const openByDefault = meta.isError || meta.isCaptcha ? ' open' : '';
    const payloadHtml = hasData
        ? `<details class="trace-payload"${openByDefault}><summary>查看字段详情</summary><pre class="trace-json">${diagEscape(trimmedJson)}</pre></details>`
        : '';
    return `<article class="trace-entry trace-level-${meta.level}"><header class="trace-entry-head"><time class="trace-ts">${diagEscape(diagFormatTime(entry.ts))}</time><span class="trace-badge trace-badge-${meta.level}">${badgeLabels[meta.level]}</span><code class="trace-event">${diagEscape(event)}</code><span class="trace-text">${diagEscape(text)}</span></header>${payloadHtml}</article>`;
}

function diagRenderTraceViewer() {
    const rich = $('diagTraceRich'), empty = $('diagTraceEmpty'), pre = $('diagTraceLog'), toggle = $('diagTraceViewToggle');
    const foldEnabled = $('diagFoldPolling') ? Boolean($('diagFoldPolling').checked) : true;
    const term = ($('diagTraceSearch')?.value || '').trim().toLocaleLowerCase();
    const filtered = diagLogEntries.filter(entry => diagEntryMatches(entry, diagTraceFilter, term));
    const filteredPlain = filtered.map(diagFormatLine).join('\n\n');
    if (diagLogEntries.length) {
        if (pre) pre.textContent = filteredPlain || '当前筛选条件下没有匹配的日志记录。';
    }
    const logTools = pre?.previousElementSibling?.classList?.contains?.('log-tools') ? pre.previousElementSibling : null;
    if (!diagLogEntries.length) {
        if (empty) {
            empty.hidden = false;
            empty.innerHTML = diagLogKey
                ? `<strong>尚无持久化记录</strong><p>编号 <code>${diagEscape(diagLogKey)}</code> 暂未生成日志，可稍后点击「读取后续记录」或保持自动跟踪。</p>`
                : '<strong>尚未加载链路日志</strong><p>在上方输入 <code>debug-…</code>、<code>manual-…</code> 或订单的任务日志编号并点击「读取持久化日志」，也可以直接点击下方管理员订单或总览中的「链路日志」按钮。</p>';
        }
        if (rich) { rich.hidden = true; rich.innerHTML = ''; }
        if (pre) pre.hidden = !diagTracePlainMode;
        if (logTools) logTools.hidden = !diagTracePlainMode;
        return;
    }
    if (empty) empty.hidden = true;
    if (toggle) {
        toggle.textContent = diagTracePlainMode ? '切换结构化视图' : '切换纯文本视图';
        toggle.setAttribute?.('aria-pressed', String(diagTracePlainMode));
    }
    if (diagTracePlainMode) {
        if (rich) rich.hidden = true;
        if (pre) pre.hidden = false;
        if (logTools) logTools.hidden = false;
        return;
    }
    if (pre) pre.hidden = true;
    if (logTools) logTools.hidden = true;
    if (!rich) return;
    rich.hidden = false;
    if (!filtered.length) {
        rich.innerHTML = '<div class="trace-empty-inline">当前筛选条件下暂无匹配日志，请切换阶段过滤或清空关键词。</div>';
        return;
    }
    const rendered = foldEnabled ? diagFoldTraceEntries(filtered) : filtered.map(entry => ({ kind: 'entry', entry }));
    rich.innerHTML = rendered.map(item => {
        if (item.kind === 'fold') {
            return `<details class="trace-fold-group"><summary><span class="trace-fold-title">${diagEscape(item.label)}</span><span class="trace-fold-meta">${diagEscape(item.meta)}</span></summary><div class="trace-fold-body">${item.entries.map(diagRenderEntryCard).join('')}</div></details>`;
        }
        return diagRenderEntryCard(item.entry);
    }).join('');
}

function diagResetTraceEntries(key) {
    diagLogEntries = [];
    diagRenderRecentTraces();
    diagRenderTraceViewer();
}

function diagOnLogsUpdated(key, data) {
    if (data?.reset) diagLogEntries = [];
    for (const entry of data?.entries || []) {
        diagLogEntries.push(entry);
        while (diagLogEntries.length > 1000) diagLogEntries.shift();
    }
    diagSaveRecentTrace(key);
    diagRenderTraceViewer();
}

function diagSetTraceFilter(filter) {
    diagTraceFilter = filter || 'all';
    (document.querySelectorAll?.('[data-trace-filter]') || []).forEach(item => {
        const active = (item.dataset?.traceFilter || 'all') === diagTraceFilter;
        item.classList?.toggle('active', active);
        item.setAttribute?.('aria-pressed', String(active));
    });
    diagRenderTraceViewer();
}

(document.querySelectorAll?.('[data-trace-filter]') || []).forEach(button => {
    button.addEventListener('click', () => diagSetTraceFilter(button.dataset?.traceFilter || 'all'));
});
if ($('diagTraceSearch')) $('diagTraceSearch').addEventListener('input', diagRenderTraceViewer);
if ($('diagFoldPolling')) $('diagFoldPolling').addEventListener('change', diagRenderTraceViewer);
if ($('diagTraceViewToggle')) {
    $('diagTraceViewToggle').addEventListener('click', () => {
        diagTracePlainMode = !diagTracePlainMode;
        diagRenderTraceViewer();
    });
}
if ($('diagClearRecent')) {
    $('diagClearRecent').addEventListener('click', () => {
        try { localStorage.removeItem(DIAG_RECENT_TRACES_KEY); } catch (_) { /* storage unavailable */ }
        diagRenderRecentTraces();
    });
}
diagRenderRecentTraces();
diagRenderTraceViewer();
