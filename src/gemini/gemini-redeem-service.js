'use strict';

const crypto = require('node:crypto');
const { GEMINI_PLANS, isGeminiPlanType, geminiPlanByType, validatePlanOrderMode, mergeUpstreamPlans } = require('./gemini-plans');
const { DEFAULT_COUNTRIES } = require('./gemini-address');
const { GEMINI_EXTENSION_VERSION, DEFAULT_EXTENSION_DOWNLOAD_URL } = require('./gemini-config');
const { parseManualCookies } = require('./gemini-cookies');
const { isSupportedPlanType } = require('../config/plan-registry');

const COUNTRY_NAME_BY_CODE = Object.freeze(Object.fromEntries(DEFAULT_COUNTRIES.map(c => [c.code, `${c.flag} ${c.name}`])));
const THREE_DS_ACTIONS = Object.freeze(['click_continue', 'submit_code', 'click_button', 'click_point', 'continue', 'refresh', 'cancel']);
const REGION_CONFIRM_ACTIONS = Object.freeze(['continue', 'cancel']);

function isValidTotpSecret(raw) {
    const text = String(raw || '').trim();
    if (!text) return true;
    if (/^otpauth:\/\//i.test(text)) {
        try {
            const parsed = new URL(text);
            const secret = String(parsed.searchParams.get('secret') || '').replace(/[\s-]+/g, '').toUpperCase();
            return /^[A-Z2-7]{8,128}=*$/.test(secret);
        } catch (_) {
            return false;
        }
    }
    const cleaned = text.replace(/[\s-]+/g, '').toUpperCase();
    return /^[A-Z2-7]{8,128}=*$/.test(cleaned);
}

function normalizeCardLast4(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    return /^\d{4}$/.test(text) ? text : null;
}

const NON_CARD_EXCLUSION_PATTERNS = [
    /SESSION_EXPIRED/i,
    /SESSION_NOT_READY/i,
    /COOKIE/i,
    /UNAUTHORIZED/i,
    /ALREADY_SUBSCRIBED/i,
    /CLOSE_PAYMENTS_PROFILE/i,
    /REGION_LOCKED/i,
    /REGION_CONFIRM_TIMEOUT/i,
    /VERIFY_IDENTITY/i,
    /CARD_NUMBER_FIELD_NOT_FOUND/i,
    /INSUFFICIENT_CREDITS/i,
    /UPGRADE_ANNUAL_NOT_SUPPORTED/i,
    /UPGRADE_PLAN_MISMATCH/i,
    /ALREADY_ANNUAL/i,
    /SUBSCRIBE_COUNTRY_MISMATCH/i,
    /PLAY_AUTH_401/i,
    /WALLET_ACCOUNT_FORBIDDEN/i,
    /SUBSCRIBE_REAUTH_/i,
    /SUBSCRIBE_2FA_REQUIRED/i,
    /EMAIL_FAIL_LIMIT_REACHED/i,
    /CHARGE_PENDING_CHECK/i,
    /会话已过期/,
    /登录态/,
    /已有.*(?:订阅|会员)/,
    /(?:支付|付款)资料.*(?:限制|关闭|锁定|受限)/,
    /账号付款资料锁/,
    /账号锁区/,
    /锁区确认超时/,
    /已取消锁区订单/,
    /Ultra\s*不支持年付/i,
    /同套餐年付不匹配/,
    /已是年付方案/,
    /Play\s*地区不匹配/i,
    /扣款待确认/,
    /Verify it's you/i,
    /次数不足/,
    /积分不足/
];

const CARD_FAILURE_PATTERNS = [
    /DECLIN/i,
    /INSUFFICIENT/i,
    /NO_REFUND_DECLINED/i,
    /NO_REFUND_INSUFFICIENT/i,
    /CARD_INVALID/i,
    /INVALID_CARD/i,
    /CARD_ERROR/i,
    /CARD_EXPIRED/i,
    /EXPIRED_CARD/i,
    /CARD_BLOCKED/i,
    /CARD_RESTRICTED/i,
    /CARD_NOT_SUPPORTED/i,
    /CARD_UNAVAILABLE/i,
    /DO_NOT_HONOR/i,
    /INCORRECT_CVC/i,
    /INVALID_CVC/i,
    /INVALID_CVV/i,
    /PAYMENT_METHOD_DECLINED/i,
    /TRANSACTION_NOT_ALLOWED/i,
    /CARD_LIMIT/i,
    /余额不足/,
    /拒付/,
    /扣款失败/,
    /付款方式无效/,
    /交易被拒绝/,
    /卡号无效/,
    /卡片(?:无效|过期|被拒|受限|冻结)/,
    /绑卡失败/,
    /安全码|CVV|CVC/i
];

function isCardRelatedFailure(upstreamOrder, errText = '') {
    const hay = [
        upstreamOrder?.refundPolicy,
        upstreamOrder?.error,
        upstreamOrder?.errorDetail,
        upstreamOrder?.outcome?.code,
        upstreamOrder?.outcome?.tag,
        upstreamOrder?.outcome?.reason,
        upstreamOrder?.outcome?.summary,
        upstreamOrder?.outcome?.detail,
        upstreamOrder?.worker?.result?.error,
        upstreamOrder?.worker?.result?.detail,
        upstreamOrder?.worker?.result?.subscribeError,
        upstreamOrder?.worker?.result?.subscribeDetail,
        errText
    ].filter(Boolean).join(' | ');
    if (!hay) return false;
    if (NON_CARD_EXCLUSION_PATTERNS.some(re => re.test(hay))) return false;
    return CARD_FAILURE_PATTERNS.some(re => re.test(hay));
}

function sanitizeCustomerReason(raw) {
    return String(raw || '')
        .replace(/[（(]\s*不退(?:还)?次数\s*[）)]/g, '')
        .replace(/[，,。；;]?\s*(?:本次)?不退(?:还)?次数/g, '')
        .replace(/上游执行失败/g, '开通失败')
        .replace(/\s+/g, ' ')
        .trim();
}

function mapUpstreamErrorForCustomer(errorCode, rawDetail = '') {
    const code = String(errorCode || '').trim().toUpperCase();
    const clean = sanitizeCustomerReason(rawDetail);
    switch (code) {
        case 'INVALID_ORDER_FIELDS':
            return clean || '订单参数校验未通过，请检查套餐、办理模式或已绑卡尾号后重试';
        case 'INVALID_PROXY':
            return '出口代理配置无效，请联系管理员检查代理设置';
        case 'API_KEY_REQUIRED':
        case 'INVALID_API_KEY':
            return '开通服务鉴权配置异常，请联系客服处理';
        case 'EMAIL_FAIL_LIMIT_REACHED':
            return '该 Google 账号累计失败次数已达上限，暂无法再次提交，请更换其他 Google 账号后重试';
        case 'INSUFFICIENT_CREDITS':
            return '开通服务当前繁忙，请稍后再试或联系客服';
        case 'ORDER_NOT_FOUND':
            return '未找到对应的上游订单记录，请刷新后重试';
        case 'SESSION_NOT_FOUND':
            return '授权会话不存在，请返回重新验证 CDK 获取新会话';
        case 'SESSION_EMPTY':
            return '尚未收到 Google 账号登录态，请先点击插件「推送选中账号」后重试';
        case 'SESSION_EXPIRED':
            return '授权会话已超过 30 分钟有效期，请刷新页面重新验证 CDK 并授权';
        case 'REQUEST_BLOCKED':
        case 'IP_TEMP_BANNED':
            return '触发安全风控拦截，请稍后再试或联系客服';
        case 'API_RATE_LIMITED':
            return '当前请求过于频繁，请稍等片刻后重试';
        case 'INVALID_TOTP_SECRET':
            return '2FA 密钥格式无效（需为 Base32 字符串或 otpauth:// URI）';
        case 'INVALID_THREE_DS_ACTION':
            return clean || '3DS 验证操作参数无效，请检查验证码或操作后重试';
        case 'THREE_DS_SCREENSHOT_NOT_FOUND':
            return '当前暂未生成 3DS 验证画面，请稍后点击刷新画面';
        case 'INVALID_REGION_CONFIRM_ACTION':
            return '锁区确认操作仅支持继续或取消';
        case 'REGION_CONFIRM_MISMATCH':
            return clean || '确认地区与账号实际支付锁区不一致，只能按锁定地区继续';
        case 'THREE_DS_NOT_ACTIVE':
            return '3DS 安全验证已结束，请刷新订单状态';
        case 'REGION_CONFIRM_NOT_ACTIVE':
            return '锁区确认状态已结束，请刷新订单状态';
        default:
            return clean || code || '提交订阅订单失败';
    }
}

function safeHttpsUrl(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    try {
        const parsed = new URL(text);
        return parsed.protocol === 'https:' ? parsed.href : null;
    } catch (_) {
        return null;
    }
}

function classifyUpstreamOrder(upstreamOrder) {
    if (!upstreamOrder) return { state: 'RUNNING', stage: 'POLLING', label: '等待上游同步状态' };
    const st = String(upstreamOrder.status || '').toUpperCase();
    const lockedRegion = upstreamOrder.lockedRegion
        || upstreamOrder.regionConfirm?.lockedRegion
        || upstreamOrder.outcome?.lockedRegion
        || null;

    if (st === 'SUBSCRIPTION_ACTIVE') {
        return { state: 'SUCCESS', stage: 'SUBSCRIBED', label: '订阅开通成功', lockedRegion };
    }
    if (st === 'AWAITING_3DS') {
        const msg = sanitizeCustomerReason(upstreamOrder.threeDs?.message) || '发卡行触发 3DS 安全验证，请在页面完成验证';
        return {
            state: 'RUNNING',
            stage: 'AWAITING_3DS',
            label: msg,
            lockedRegion
        };
    }
    if (st === 'AWAITING_REGION_CONFIRM') {
        const msg = sanitizeCustomerReason(upstreamOrder.regionConfirm?.message)
            || (lockedRegion ? `检测到账号支付资料锁定在 ${lockedRegion}，等待确认按锁定地区继续或取消` : '检测到账号锁区，等待确认继续或取消');
        return {
            state: 'RUNNING',
            stage: 'AWAITING_REGION_CONFIRM',
            label: msg,
            lockedRegion
        };
    }
    if (st === 'CANCELLED') {
        const reason = sanitizeCustomerReason(upstreamOrder.outcome?.reason) || '订单已被取消';
        const code = String(upstreamOrder.outcome?.code || '').trim() || (/锁区/.test(upstreamOrder.outcome?.tag || '') ? 'REGION_LOCKED_CANCELLED' : 'CANCELLED');
        return { state: 'CANCELLED', stage: 'CANCELLED', label: upstreamOrder.outcome?.tag || '订单已取消', errorCode: code, errorMessage: reason, lockedRegion };
    }
    if (st === 'EXPIRED') {
        return { state: 'FAILED', stage: 'EXPIRED', label: '会话已过期', errorCode: 'EXPIRED', errorMessage: '授权会话已过期，请重新授权', lockedRegion };
    }

    const subStatus = upstreamOrder.worker?.subscription?.status;
    const subErr = upstreamOrder.worker?.result?.subscribeError
        || (subStatus && !['ACTIVE', 'PENDING_ADAPTER', 'PENDING_SUBSCRIBE'].includes(subStatus) ? subStatus : null);
    const outcomeTag = String(upstreamOrder.outcome?.tag || '').trim();
    const outcomeCode = String(upstreamOrder.outcome?.code || '').trim();
    const outcomeKind = String(upstreamOrder.outcome?.kind || '').trim().toLowerCase();
    const chargeSubmitted = Boolean(upstreamOrder.outcome?.chargeSubmitted);
    const pendingTerminal = st === 'SUBSCRIPTION_PENDING' && (
        Boolean(subErr)
        || chargeSubmitted
        || outcomeKind === 'bad'
        || Boolean(outcomeCode)
        || (Boolean(outcomeTag) && !['PENDING_ADAPTER', 'PENDING_SUBSCRIBE'].includes(subStatus))
        || /扣款待确认|不支持年付|不匹配|已是年付|失败|受限|失效|已达上限/.test(outcomeTag)
    );

    if (st === 'FAILED' || pendingTerminal) {
        const rawDetail = upstreamOrder.outcome?.reason
            || upstreamOrder.outcome?.detail
            || upstreamOrder.outcome?.summary
            || upstreamOrder.worker?.result?.subscribeDetail
            || upstreamOrder.worker?.result?.detail
            || upstreamOrder.worker?.error
            || outcomeTag
            || subErr
            || '开通失败';
        const workerStage = String(upstreamOrder.worker?.stage || '').trim().toUpperCase();
        const combined = `${outcomeCode} | ${outcomeTag} | ${rawDetail}`;

        if (chargeSubmitted || /扣款待确认/.test(outcomeTag)) {
            return {
                state: 'FAILED',
                stage: 'CHARGE_PENDING_CHECK',
                label: '扣款待确认（请核对订阅）',
                errorCode: outcomeCode || 'CHARGE_PENDING_CHECK',
                errorMessage: sanitizeCustomerReason(rawDetail) || '已提交扣款但未收到最终开通确认，请先前往 one.google.com 核对订阅状态（Google Pay「待处理」仅为预授权）。',
                lockedRegion,
                chargeSubmitted: true
            };
        }

        if (outcomeTag === 'REGION_LOCKED' || outcomeTag === '账号锁区' || outcomeTag === '锁区确认超时' || outcomeTag === '已取消锁区订单'
            || outcomeCode === 'REGION_LOCKED' || outcomeCode === 'REGION_CONFIRM_TIMEOUT') {
            const isTimeout = outcomeCode === 'REGION_CONFIRM_TIMEOUT' || outcomeTag === '锁区确认超时';
            const msg = isTimeout
                ? (lockedRegion ? `账号支付资料锁定在 ${lockedRegion}，等待确认超时已自动中止，请重新提交或关闭旧付款资料后重试` : '锁区等待确认超时已自动中止，请重新提交')
                : (lockedRegion
                    ? `账号付款资料锁定在 ${lockedRegion}，不在允许的地区白名单内，请关闭付款资料或更换谷歌账号后重试`
                    : '账号付款资料锁区不在允许的地区白名单内，请关闭付款资料或更换谷歌账号后重试');
            return {
                state: 'FAILED',
                stage: 'REGION_LOCKED',
                label: isTimeout ? '锁区确认超时' : (lockedRegion ? `账号锁区（${lockedRegion}）` : '账号锁区不在白名单内'),
                errorCode: isTimeout ? 'REGION_CONFIRM_TIMEOUT' : 'REGION_LOCKED',
                errorMessage: msg,
                lockedRegion
            };
        }

        if (outcomeCode === 'UPGRADE_ANNUAL_NOT_SUPPORTED' || /Ultra\s*不支持年付/i.test(combined)) {
            return {
                state: 'FAILED',
                stage: 'UPGRADE_INVALID',
                label: 'Ultra 不支持年付',
                errorCode: 'UPGRADE_ANNUAL_NOT_SUPPORTED',
                errorMessage: sanitizeCustomerReason(rawDetail) || 'Ultra 套餐仅支持月付，不支持升级年付',
                lockedRegion
            };
        }
        if (outcomeCode === 'UPGRADE_PLAN_MISMATCH' || /同套餐年付不匹配/.test(combined)) {
            return {
                state: 'FAILED',
                stage: 'UPGRADE_INVALID',
                label: '同套餐年付不匹配',
                errorCode: 'UPGRADE_PLAN_MISMATCH',
                errorMessage: sanitizeCustomerReason(rawDetail) || '账号当前订阅档位与所选升级年付套餐不一致',
                lockedRegion
            };
        }
        if (outcomeCode === 'ALREADY_ANNUAL' || /已是年付方案/.test(combined)) {
            return {
                state: 'FAILED',
                stage: 'UPGRADE_INVALID',
                label: '已是年付方案',
                errorCode: 'ALREADY_ANNUAL',
                errorMessage: sanitizeCustomerReason(rawDetail) || '该 Google 账号当前已是年付订阅方案',
                lockedRegion
            };
        }
        if (outcomeCode === 'SUBSCRIBE_COUNTRY_MISMATCH' || /Play\s*地区不匹配/i.test(combined)) {
            return {
                state: 'FAILED',
                stage: 'COUNTRY_MISMATCH',
                label: 'Play 地区不匹配',
                errorCode: 'SUBSCRIBE_COUNTRY_MISMATCH',
                errorMessage: sanitizeCustomerReason(rawDetail) || 'Google Play 账号地区与当前出口代理地区不一致',
                lockedRegion
            };
        }
        if (outcomeCode === 'PLAY_AUTH_401' || /结算登录态失效/.test(combined)) {
            return {
                state: 'FAILED',
                stage: 'PLAY_AUTH_401',
                label: '结算登录态失效',
                errorCode: 'PLAY_AUTH_401',
                errorMessage: sanitizeCustomerReason(rawDetail) || 'Google 结算登录态已失效，请重新推送最新登录态后重试',
                lockedRegion
            };
        }
        if (outcomeCode === 'EMAIL_FAIL_LIMIT_REACHED' || /EMAIL_FAIL_LIMIT_REACHED|累计失败次数已达上限/i.test(combined)) {
            return {
                state: 'FAILED',
                stage: 'EMAIL_FAIL_LIMIT',
                label: '账号失败次数已达上限',
                errorCode: 'EMAIL_FAIL_LIMIT_REACHED',
                errorMessage: mapUpstreamErrorForCustomer('EMAIL_FAIL_LIMIT_REACHED', rawDetail),
                lockedRegion
            };
        }
        if (outcomeCode === 'WALLET_ACCOUNT_FORBIDDEN' || /付款资料受限/.test(combined)) {
            return {
                state: 'FAILED',
                stage: 'WALLET_FORBIDDEN',
                label: '付款资料受限',
                errorCode: 'WALLET_ACCOUNT_FORBIDDEN',
                errorMessage: sanitizeCustomerReason(rawDetail) || 'Google 付款资料受限，请前往 pay.google.com 检查或更换账号',
                lockedRegion
            };
        }
        if (/^SUBSCRIBE_(?:REAUTH|2FA)_/i.test(outcomeCode) || /SUBSCRIBE_(?:REAUTH|2FA)_/i.test(outcomeTag)) {
            const reauthCode = outcomeCode || outcomeTag;
            return {
                state: 'FAILED',
                stage: 'REAUTH_REQUIRED',
                label: '需要 Google 二次验密或 2FA',
                errorCode: reauthCode,
                errorMessage: sanitizeCustomerReason(rawDetail) || 'Google Play 结账触发二次验密或两步验证，可在兑换时填写可选密码/2FA 密钥或先在浏览器完成验证后重试',
                lockedRegion
            };
        }

        const isGoogleIdentityVerify = outcomeCode === 'CARD_NUMBER_FIELD_NOT_FOUND'
            || (workerStage === 'CARD_FILL' && /Verify it'?s you|身份验证|3DS/i.test(combined));
        if (isGoogleIdentityVerify) {
            return {
                state: 'FAILED',
                stage: 'VERIFY_IDENTITY',
                label: '需要完成 Google 身份验证',
                errorCode: 'VERIFY_IDENTITY',
                errorMessage: 'Google 账号在进入绑卡页前触发了身份验证（Verify it\'s you）。请先在浏览器打开 payments.google.com 和 myaccount.google.com/security 完成一次身份确认，再刷新本页重新推送账号提交。',
                lockedRegion
            };
        }
        const isTrue3ds = /\b3DS\b|THREE_?DS/i.test(combined) && workerStage !== 'CARD_FILL';
        if (isTrue3ds) {
            const isTimeout = /超时|TIMEOUT/i.test(combined);
            const isCancelled = /取消|CANCEL/i.test(combined);
            return {
                state: 'FAILED',
                stage: 'CARD_3DS_REQUIRED',
                label: isTimeout ? '3DS 验证超时' : isCancelled ? '已取消 3DS 验证' : '发卡行触发 3DS 验证',
                errorCode: 'CARD_3DS_REQUIRED',
                errorMessage: isTimeout
                    ? '发卡行 3DS 安全验证超时未完成，请重新兑换并在页面弹出 3DS 验证窗时及时完成确认。'
                    : isCancelled
                        ? '已取消本次 3DS 安全验证，订单已中止。'
                        : '发卡行触发了 3DS 安全验证但未完成，请重新兑换并在页面实时 3DS 验证面板中点击确认或输入验证码。',
                lockedRegion
            };
        }
        return {
            state: 'FAILED',
            stage: 'FAILED',
            label: upstreamOrder.display?.label || outcomeTag || '开通失败',
            errorCode: outcomeCode || outcomeTag || subErr || 'ORDER_FAILED',
            errorMessage: sanitizeCustomerReason(rawDetail) || '开通失败',
            lockedRegion
        };
    }
    if (st === 'SUBSCRIPTION_PENDING') {
        return {
            state: 'RUNNING',
            stage: 'SUBSCRIPTION_PENDING',
            label: upstreamOrder.display?.label || '卡已绑定，等待订阅生效',
            lockedRegion
        };
    }
    return {
        state: 'RUNNING',
        stage: upstreamOrder.display?.phase || upstreamOrder.worker?.stage || st || 'RUNNING',
        label: upstreamOrder.display?.label || '正在处理账号与绑卡订阅...',
        lockedRegion
    };
}

function maskMiddle(value, head, tail) {
    const text = String(value || '');
    if (text.length <= head + tail) return text ? '*'.repeat(text.length) : '';
    return `${text.slice(0, head)}${'*'.repeat(Math.min(8, text.length - head - tail))}${text.slice(-tail)}`;
}

function maskEmail(email) {
    const text = String(email || '');
    const at = text.indexOf('@');
    if (at < 1) return text ? '***' : '';
    return `${text.slice(0, 1)}***${text.slice(at)}`;
}

function generateOrderNo() {
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const rnd = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `GM${ymd}${rnd}`;
}

function computeDurationMs(order) {
    if (!order) return null;
    if (order.durationMs != null && order.durationMs !== '' && Number.isFinite(Number(order.durationMs)) && Number(order.durationMs) >= 0) {
        return Math.round(Number(order.durationMs));
    }
    const startMs = order.createdAt ? Date.parse(order.createdAt) : NaN;
    if (!Number.isFinite(startMs)) return null;
    const settled = ['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status);
    const endRaw = settled ? (order.finishedAt || order.updatedAt) : null;
    const endMs = endRaw ? Date.parse(endRaw) : Date.now();
    if (!Number.isFinite(endMs)) return null;
    return Math.max(0, Math.round(endMs - startMs));
}

function createGeminiRedeemService({ store, upstream, cardBridge, fundingService = null, getOrbitConfig = null,
    notify = async () => {}, audit = () => {} }) {
    const slots = new Map();
    const retryCookies = new Map(); // orderNo -> { email, cookies, userAgent, expiresAt } (in-memory only!)
    const activePollers = new Map();
    const syncingOrders = new Set();
    // Orders whose card preparation or upstream submission is running in this process.
    // Cancel / release-CDK / recovery must not touch them until the request returns.
    const inFlight = new Set();
    const isBusy = orderNo => inFlight.has(String(orderNo)) || syncingOrders.has(String(orderNo));
    const STALE_SUBMIT_MS = 2 * 60 * 1000;

    // createOrder answers that do not prove the upstream refused the order: transport
    // errors, timeouts, 5xx, or a 2xx answer without an order id.
    function submitOutcomeUnknown(created) {
        if (created?.ok) return !(created.orderId || created.order?.id);
        const status = Number(created?.status);
        return !Number.isInteger(status) || status === 0 || status === 408 || status >= 500;
    }

    async function holdForReview(orderNo, { stage, label, errorCode, errorMessage, card = null, logMessage }) {
        const patch = { stage, stageLabel: label, errorCode, errorMessage: String(errorMessage || '').slice(0, 500) };
        if (card) Object.assign(patch, {
            orbitcardScope: card.scope, orbitcardCardId: card.cardId, cardJobKey: card.jobKey, cardLast4: card.last4 || ''
        });
        const updated = await store.updateActiveGeminiOrder(orderNo, patch);
        if (updated && logMessage) await store.appendGeminiOrderLog(orderNo, logMessage, 'warn');
        audit({ jobKey: card?.jobKey || orderNo, source: 'gemini', event: 'gemini_order_review', text: `Gemini 订单 ${orderNo} 转人工核对：${label}`,
            data: { order_no: orderNo, stage, error_code: errorCode } });
        return updated || store.getGeminiOrderByNo(orderNo);
    }

    function fundingUnresolvedReview(orderNo, error) {
        return holdForReview(orderNo, {
            stage: 'FUNDING_UNKNOWN',
            label: '补款结果待核对，已保留支付卡和 CDK',
            errorCode: error.code || 'GEMINI_FUNDING_UNKNOWN',
            errorMessage: error.message,
            card: { scope: error.scope, cardId: error.cardId, jobKey: error.cardJobKey, last4: error.cardLast4 },
            logMessage: `补款结果未知（${error.message}），保留卡片 ****${error.cardLast4 || ''} 与 CDK，后台继续只读核对原补款`
        });
    }

    function submitUnknownReview(orderNo, created, card) {
        const detail = created?.ok ? '上游未返回订单号' : (created?.detail || created?.error || '网络超时');
        return holdForReview(orderNo, {
            stage: 'SUBMIT_UNKNOWN',
            label: '提交结果未知，已保留支付卡和 CDK，等待人工核对',
            errorCode: created?.error || 'UPSTREAM_SUBMIT_UNKNOWN',
            errorMessage: sanitizeCustomerReason(detail),
            card,
            logMessage: `提交订阅结果未知（${sanitizeCustomerReason(detail)}），上游可能已建单，保留卡片与 CDK 等待人工核对`
        });
    }

    // Each authorization slot is created on the upstream and kept in memory for up to
    // 15 minutes. Cap new slots per CDK and in total so one code cannot spam the upstream.
    const slotCreations = new Map(); // normalized CDK -> creation timestamps within the window
    const SLOT_WINDOW_MS = 15 * 60 * 1000;
    const MAX_SLOTS_PER_CDK = 3;
    const MAX_LIVE_SLOTS = 500;

    function cleanupEphemeral() {
        const now = Date.now();
        for (const [id, slot] of slots) {
            if (slot.expiresAtMs <= now) slots.delete(id);
        }
        for (const [cdk, times] of slotCreations) {
            const recent = times.filter(at => now - at < SLOT_WINDOW_MS);
            if (recent.length) slotCreations.set(cdk, recent); else slotCreations.delete(cdk);
        }
        for (const [orderNo, item] of retryCookies) {
            if (item.expiresAt <= now) retryCookies.delete(orderNo);
        }
    }

    function publicConfigPayload(cfg) {
        const enabledCountries = (cfg.countries || []).filter(c => c.enabled !== false).map(c => ({
            code: c.code,
            name: c.name,
            enName: c.enName,
            flag: c.flag,
            currency: c.currency
        }));
        return {
            settings: {
                siteName: cfg.site_settings.siteName,
                siteSubtitle: cfg.site_settings.siteSubtitle,
                announcement: cfg.site_settings.announcement,
                supportContact: cfg.site_settings.supportContact,
                extensionDownloadUrl: cfg.site_settings.extensionDownloadUrl || DEFAULT_EXTENSION_DOWNLOAD_URL,
                maintenanceMode: Boolean(cfg.site_settings.maintenanceMode || !cfg.enabled),
                maintenanceMessage: cfg.site_settings.maintenanceMessage,
                upstreamMode: 'platform_v1',
                autoRefundCdkOnFail: Boolean(cfg.auto_refund_cdk_on_fail)
            },
            extension: {
                version: GEMINI_EXTENSION_VERSION,
                downloadUrl: cfg.site_settings.extensionDownloadUrl || DEFAULT_EXTENSION_DOWNLOAD_URL
            },
            plans: mergeUpstreamPlans(cfg.synced_plans).map(p => ({
                id: p.id,
                type: p.type,
                name: p.name,
                upstreamPlanId: p.upstreamPlanId,
                tier: p.tier,
                billingPeriod: p.billingPeriod,
                supportsAnnual: Boolean(p.supportsAnnual),
                basePlan: p.basePlan || '',
                productId: p.productId,
                supportedOrderModes: [...p.supportedOrderModes],
                badge: p.badge,
                storage: p.storage,
                displayPrice: p.displayPrice,
                description: p.description,
                defaultCountry: p.defaultCountry,
                allowUserCountry: p.allowUserCountry
            })),
            countries: enabledCountries
        };
    }

    function resolvePublicStage(order) {
        if (!order) return '';
        if (order.stage === 'CARD_RETRY_NEED_SESSION' || order.stage === 'AWAITING_3DS' || order.stage === 'AWAITING_REGION_CONFIRM') {
            return order.stage;
        }
        if (order.status === 'RUNNING') {
            const up = String(order.upstreamStatus || order.upstreamSnapshot?.status || order.stage || '').toUpperCase();
            if (up === 'SESSION_RECEIVED' || up === 'BINDING' || up === 'SUBSCRIBING' || up === 'SUBSCRIPTION_PENDING') {
                return up;
            }
        }
        return order.status;
    }

    function publicStageLabel(order) {
        if (!order) return '';
        const pubStage = resolvePublicStage(order);
        if (pubStage === 'CARD_RETRY_NEED_SESSION') return '等待重新推送账号';
        if (pubStage === 'AWAITING_3DS') return '发卡行触发 3DS 安全验证，请在页面完成验证';
        if (pubStage === 'AWAITING_REGION_CONFIRM') {
            const lr = order.lockedRegion || order.regionConfirm?.lockedRegion || order.upstreamSnapshot?.lockedRegion || '';
            return lr ? `账号支付资料锁定在 ${lr}，等待确认` : '账号锁区，等待确认';
        }
        if (pubStage === 'SESSION_RECEIVED') return '会话已就绪，排队执行中';
        if (pubStage === 'BINDING') return order.useExistingCard ? '正在登录并核验账号已绑卡' : '正在自动登录并绑定付款卡';
        if (pubStage === 'SUBSCRIBING') return '正在提交 Google AI 订阅开通';
        if (pubStage === 'SUBSCRIPTION_PENDING') return '已提交订阅，正在等待最终生效确认';
        switch (order.status) {
            case 'PENDING': return '排队等待中';
            case 'SUBMITTING': return '正在提交订阅';
            case 'RUNNING': return '正在为您开通订阅';
            case 'SUCCESS': return '订阅已开通成功（已自动关闭自动续费）';
            case 'FAILED': return '订阅未成功';
            case 'CANCELLED': return '订单已取消';
            default: return '正在处理中';
        }
    }

    function sanitizeThreeDsView(order, rawThreeDs, { isAdmin = false } = {}) {
        const td = rawThreeDs && typeof rawThreeDs === 'object' ? rawThreeDs : null;
        if (!td) return null;
        const prefix = isAdmin
            ? `/api/admin/gemini/orders/${encodeURIComponent(order.orderNo)}/3ds`
            : `/api/public/orders/${encodeURIComponent(order.orderNo)}/3ds`;
        return {
            status: td.status || 'WAITING',
            phase: td.phase || 'VERIFY_PROMPT',
            prompt: td.prompt || '',
            ...(isAdmin ? { challengeUrl: safeHttpsUrl(td.challengeUrl) } : {}),
            hasCodeInput: Boolean(td.hasCodeInput),
            buttons: Array.isArray(td.buttons) ? td.buttons.map(b => String(b || '').slice(0, 80)).filter(Boolean) : [],
            viewport: td.viewport && typeof td.viewport === 'object'
                ? { width: Number(td.viewport.width) || 1280, height: Number(td.viewport.height) || 800 }
                : { width: 1280, height: 800 },
            message: sanitizeCustomerReason(td.message) || '发卡行触发 3DS 安全验证，请点击验证或按画面提示完成验证。',
            lastActionId: td.lastActionId || null,
            lastActionStatus: td.lastActionStatus || null,
            screenshotVersion: Number(td.screenshotVersion || 0),
            hasScreenshot: Boolean(td.hasScreenshot),
            expiresAt: td.expiresAt || null,
            updatedAt: td.updatedAt || null,
            screenshotUrl: `${prefix}/screenshot`,
            actionUrl: `${prefix}/action`
        };
    }

    function sanitizeRegionConfirmView(order, rawConfirm, { includeInternal = false, allowUserRegionConfirm = false } = {}) {
        const rc = rawConfirm && typeof rawConfirm === 'object' ? rawConfirm : null;
        if (!rc) return null;
        const lockedRegion = rc.lockedRegion || order.lockedRegion || order.upstreamSnapshot?.lockedRegion || null;
        const prefix = includeInternal
            ? `/api/admin/gemini/orders/${encodeURIComponent(order.orderNo)}/region-confirm`
            : `/api/public/orders/${encodeURIComponent(order.orderNo)}/region-confirm`;
        return {
            status: rc.status || 'WAITING',
            lockedRegion,
            orderRegion: includeInternal ? (rc.orderRegion || order.countryCode || '') : '',
            effectiveRegion: rc.effectiveRegion || lockedRegion || '',
            onlyLockedRegionAllowed: rc.onlyLockedRegionAllowed !== false,
            stage: rc.stage || 'CARD_FILL',
            planId: rc.planId || order.upstreamPlanId,
            planLabel: rc.planLabel || '',
            message: sanitizeCustomerReason(rc.message)
                || (lockedRegion ? `检测到该 Google 账号支付资料已锁定在 ${lockedRegion}，仅允许按锁定地区继续提交或取消订单。` : '检测到账号支付资料锁区，等待确认继续或取消。'),
            allowedActions: includeInternal || allowUserRegionConfirm ? ['continue', 'cancel'] : ['cancel'],
            allowUserConfirm: Boolean(allowUserRegionConfirm),
            expiresAt: rc.expiresAt || null,
            updatedAt: rc.updatedAt || null,
            actionUrl: prefix
        };
    }

    function publicOrderView(order, { autoRefund = true, includeInternal = false, allowUserRegionConfirm = false } = {}) {
        if (!order) return null;
        const plan = geminiPlanByType(order.planType) || geminiPlanByType(order.upstreamPlanId);
        const logs = includeInternal && Array.isArray(order.logs) ? order.logs.slice(-40) : [];
        const isInteractive3ds = order.status === 'RUNNING' && order.stage === 'AWAITING_3DS';
        const isInteractiveRegion = order.status === 'RUNNING' && order.stage === 'AWAITING_REGION_CONFIRM';
        const publicStage = resolvePublicStage(order);
        return {
            orderNo: order.orderNo,
            cdkCode: order.cdkCode,
            planType: order.planType,
            planName: plan?.name || order.planType,
            upstreamPlanId: order.upstreamPlanId,
            orderMode: order.orderMode || 'new',
            useExistingCard: Boolean(order.useExistingCard),
            countryCode: includeInternal ? order.countryCode : '',
            countryName: includeInternal ? (COUNTRY_NAME_BY_CODE[order.countryCode] || order.countryCode) : '',
            email: order.email || '',
            status: order.status,
            stage: includeInternal ? order.stage : publicStage,
            stageLabel: includeInternal ? order.stageLabel : publicStageLabel(order),
            cardLast4: includeInternal ? (order.cardLast4 || '') : '',
            retryCount: includeInternal ? order.retryCount : 0,
            retryMax: includeInternal ? order.retryMax : 0,
            retryWaiting: Boolean(order.retryWaiting),
            retryReason: includeInternal ? (order.retryReason || null) : null,
            retrySlot: order.retryWaiting && order.retrySlotId ? {
                id: order.retrySlotId,
                sessionId: order.retrySlotId,
                sessionToken: order.retrySlotToken,
                pushUrl: order.retryPushUrl,
                email: order.email || ''
            } : null,
            threeDs: isInteractive3ds
                ? sanitizeThreeDsView(order, order.threeDs || order.upstreamSnapshot?.threeDs || {}, { isAdmin: includeInternal })
                : null,
            regionConfirm: isInteractiveRegion
                ? sanitizeRegionConfirmView(order, order.regionConfirm || order.upstreamSnapshot?.regionConfirm || {}, { includeInternal, allowUserRegionConfirm })
                : null,
            errorCode: order.errorCode,
            errorMessage: order.errorMessage,
            ...(includeInternal ? { outcomeTag: order.upstreamSnapshot?.outcome?.tag || '' } : {}),
            chargeSubmitted: Boolean(order.upstreamSnapshot?.outcome?.chargeSubmitted),
            lockedRegion: order.lockedRegion || order.upstreamSnapshot?.lockedRegion || order.upstreamSnapshot?.regionConfirm?.lockedRegion || order.upstreamSnapshot?.outcome?.lockedRegion || null,
            cdkRefunded: Boolean((order.status === 'FAILED' || order.status === 'CANCELLED') && order.cdkRefunded),
            events: includeInternal ? logs.map(l => ({ at: l.at, stage: l.level || 'info', detail: l.message || '' })) : [],
            logs,
            durationMs: computeDurationMs(order),
            createdAt: order.createdAt,
            updatedAt: order.updatedAt,
            finishedAt: order.finishedAt
        };
    }

    function cdkMatches(order, cdk) {
        const expected = Buffer.from(String(order?.cdkCode || '').trim().toUpperCase());
        const given = Buffer.from(String(cdk || '').trim().toUpperCase());
        return expected.length > 0 && expected.length === given.length && crypto.timingSafeEqual(expected, given);
    }

    function redactedOrderView(order) {
        const view = publicOrderView(order);
        return {
            ...view,
            cdkCode: maskMiddle(view.cdkCode, 4, 4),
            email: maskEmail(view.email),
            retrySlot: null,
            threeDs: null,
            regionConfirm: null,
            events: [],
            logs: [],
            redacted: true
        };
    }

    function resolveProxy(cfg, countryCode) {
        const country = (cfg.countries || []).find(c => c.code === countryCode);
        return (country?.proxy || cfg.default_proxy || '').trim();
    }

    function resolveAutoCountry(cfg, plan, requestedCode = '') {
        const enabled = (cfg.countries || []).filter(c => c.enabled !== false);
        const enabledSet = new Set(enabled.map(c => c.code));
        const allowed = Array.isArray(cfg.allowed_regions) && cfg.allowed_regions.length ? cfg.allowed_regions : [];
        const allowedSet = new Set(allowed);
        const req = String(requestedCode || '').trim().toUpperCase();
        if (req && enabledSet.has(req) && (!allowedSet.size || allowedSet.has(req))) {
            return req;
        }
        for (const code of allowed) {
            if (!enabledSet.size || enabledSet.has(code)) return code;
        }
        if (allowed.length) return allowed[0];
        if (plan?.defaultCountry && enabledSet.has(plan.defaultCountry)) return plan.defaultCountry;
        return enabled[0]?.code || plan?.defaultCountry || 'JP';
    }

    async function verifyCdk(rawCode) {
        const cdkCode = String(rawCode || '').trim();
        if (!cdkCode || !/^[a-zA-Z0-9_-]{4,32}$/.test(cdkCode)) {
            return { ok: false, error: 'INVALID_CDK', message: '请输入有效的 CDK 兑换码' };
        }
        const cfg = await store.getGeminiConfig();
        if (!cfg.enabled || cfg.site_settings.maintenanceMode) {
            return { ok: false, error: 'MAINTENANCE', message: cfg.site_settings.maintenanceMessage || '系统维护中，暂不可兑换' };
        }
        const row = await store.verifyCdkDetails(cdkCode);
        if (!row) {
            return { ok: false, error: 'CDK_NOT_FOUND', message: 'CDK 不存在或已停用，请核对后重试' };
        }
        if (!isGeminiPlanType(row.plan_type)) {
            if (isSupportedPlanType(row.plan_type, { allowLegacy: true, allowDynamic: true })) {
                return { ok: false, error: 'WRONG_SITE_CDK', message: '此卡密为 ChatGPT 套餐，请前往 pay.yzwai.cc 兑换' };
            }
            return { ok: false, error: 'UNSUPPORTED_PLAN', message: `该 CDK 所属套餐（${row.plan_type}）不支持在此兑换` };
        }
        const plan = geminiPlanByType(row.plan_type);
        const enabledCountries = (cfg.countries || []).filter(c => c.enabled !== false).map(c => ({
            code: c.code, name: c.name, enName: c.enName, flag: c.flag, currency: c.currency
        }));
        const latestOrder = await store.getLatestGeminiOrderByCdk(row.cdk_code);
        if (latestOrder && ['PENDING', 'RUNNING', 'SUCCESS'].includes(latestOrder.status)) {
            const view = publicOrderView(latestOrder, {
                autoRefund: Boolean(cfg.auto_refund_cdk_on_fail),
                allowUserRegionConfirm: Boolean(cfg.allow_user_region_confirm)
            });
            return {
                ok: true,
                alreadyRedeemed: true,
                order: view,
                existingOrder: view,
                cdk: { code: row.cdk_code, status: latestOrder.status === 'SUCCESS' ? 'USED' : 'IN_USE', expiresAt: null },
                plan: {
                    id: plan.id,
                    type: plan.type,
                    name: plan.name,
                    upstreamPlanId: plan.upstreamPlanId,
                    tier: plan.tier,
                    billingPeriod: plan.billingPeriod,
                    supportedOrderModes: [...plan.supportedOrderModes],
                    badge: plan.badge,
                    storage: plan.storage,
                    displayPrice: plan.displayPrice,
                    description: plan.description,
                    defaultCountry: plan.defaultCountry,
                    allowUserCountry: plan.allowUserCountry
                },
                countries: enabledCountries
            };
        }
        if (row.used_at || row.manual_redeemed_at) {
            return {
                ok: false,
                error: 'CDK_USED',
                // A failed latest order with a used CDK means support locked it (auto-refund cap or refund off).
                message: !row.manual_redeemed_at && ['FAILED', 'CANCELLED'].includes(latestOrder?.status)
                    ? '该 CDK 兑换失败后已锁定，请联系客服处理' : '该 CDK 已被核销使用',
                existingOrder: latestOrder ? publicOrderView(latestOrder, { autoRefund: Boolean(cfg.auto_refund_cdk_on_fail) }) : null
            };
        }
        return {
            ok: true,
            cdk: { code: row.cdk_code, status: 'UNUSED', expiresAt: null },
            plan: {
                id: plan.id,
                type: plan.type,
                name: plan.name,
                upstreamPlanId: plan.upstreamPlanId,
                tier: plan.tier,
                billingPeriod: plan.billingPeriod,
                supportedOrderModes: [...plan.supportedOrderModes],
                badge: plan.badge,
                storage: plan.storage,
                displayPrice: plan.displayPrice,
                description: plan.description,
                defaultCountry: plan.defaultCountry,
                allowUserCountry: plan.allowUserCountry
            },
            countries: enabledCountries
        };
    }

    async function createRedeemSlot({ cdkCode, countryCode }) {
        cleanupEphemeral();
        const check = await verifyCdk(cdkCode);
        if (!check.ok) return check;
        if (check.existingOrder) {
            return { ok: false, error: 'ORDER_EXISTS', message: '该 CDK 已有进行中或已完成的订单', existingOrder: check.existingOrder };
        }
        const cdkKey = String(check.cdk.code).toUpperCase();
        const recent = slotCreations.get(cdkKey) || [];
        if (recent.length >= MAX_SLOTS_PER_CDK) {
            const waitMinutes = Math.max(1, Math.ceil((SLOT_WINDOW_MS - (Date.now() - recent[0])) / 60000));
            return { ok: false, error: 'SLOT_RATE_LIMITED', message: `该 CDK 申请授权会话过于频繁，请 ${waitMinutes} 分钟后再试` };
        }
        if (slots.size >= MAX_LIVE_SLOTS) {
            return { ok: false, error: 'SLOT_CAPACITY', message: '当前授权请求较多，请稍后再试' };
        }
        // Count the attempt before calling the upstream, so failed calls are limited too.
        slotCreations.set(cdkKey, [...recent, Date.now()]);
        const created = await upstream.createSessionSlot();
        if (!created.ok) {
            return { ok: false, error: created.error || 'SLOT_CREATE_FAILED', message: created.detail || '申请专属会话位失败，请稍后重试' };
        }
        const slotId = created.sessionId;
        const parsedExp = typeof created.expiresAt === 'number'
            ? created.expiresAt
            : (created.expiresAt ? Date.parse(created.expiresAt) : NaN);
        const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : Date.now() + 30 * 60 * 1000;
        const slot = {
            slotId,
            sessionId: created.sessionId,
            sessionToken: created.sessionToken,
            pushUrl: created.pushUrl || '',
            cdkCode: check.cdk.code,
            planType: check.plan.type,
            countryCode: resolveAutoCountry(await store.getGeminiConfig(), check.plan, countryCode),
            authMode: 'extension',
            email: '',
            hasSession: false,
            manualCookies: null,
            userAgent: null,
            expiresAt: created.expiresAt || new Date(expiresAtMs).toISOString(),
            expiresAtMs
        };
        // Only the newest slot of a CDK stays usable.
        for (const [id, other] of slots) if (String(other.cdkCode).toUpperCase() === cdkKey) slots.delete(id);
        slots.set(slotId, slot);
        return {
            ok: true,
            slot: {
                id: slot.slotId,
                slotId: slot.slotId,
                sessionId: slot.sessionId,
                sessionToken: slot.sessionToken,
                pushUrl: slot.pushUrl,
                expiresAt: slot.expiresAt
            }
        };
    }

    async function uploadManualCookies({ slotId, email, cookiesInput }) {
        cleanupEphemeral();
        const slot = slots.get(String(slotId || ''));
        if (!slot) return { ok: false, error: 'SLOT_NOT_FOUND', message: '授权会话位不存在或已过期，请返回刷新' };
        const parsed = parseManualCookies(cookiesInput);
        if (!parsed.ok) return parsed;
        const targetEmail = String(email || parsed.email || '').trim().toLowerCase();
        if (!targetEmail || !targetEmail.includes('@')) {
            return { ok: false, error: 'EMAIL_INVALID', message: '请填写有效的 Google 账号邮箱' };
        }
        const pushed = await upstream.pushSessionCookies({
            sessionId: slot.sessionId,
            sessionToken: slot.sessionToken,
            email: targetEmail,
            cookies: parsed.cookies,
            userAgent: parsed.userAgent
        });
        if (!pushed.ok) {
            return { ok: false, error: pushed.error || 'PUSH_COOKIES_FAILED', message: pushed.detail || '推送 Cookie 到上游会话失败' };
        }
        slot.authMode = 'manual';
        slot.email = pushed.session?.email || targetEmail;
        slot.hasSession = true;
        slot.cookieCount = parsed.cookies.length;
        // Retain parsed cookies transiently in RAM only for 1x automatic card-failure retry.
        slot.manualCookies = parsed.cookies;
        slot.userAgent = parsed.userAgent || null;
        return {
            ok: true,
            hasSession: true,
            email: slot.email,
            cookieCount: parsed.cookies.length,
            slot: {
                id: slot.slotId,
                slotId: slot.slotId,
                hasSession: true,
                email: slot.email,
                cookieCount: parsed.cookies.length,
                expiresAt: slot.expiresAt
            }
        };
    }

    async function getSlotStatus(slotId) {
        cleanupEphemeral();
        const slot = slots.get(String(slotId || ''));
        if (!slot) return { ok: false, error: 'SLOT_NOT_FOUND', message: '会话位不存在或已过期' };
        if (slot.hasSession && slot.authMode === 'manual') {
            return {
                ok: true,
                hasSession: true,
                email: slot.email,
                cookieCount: slot.cookieCount || (Array.isArray(slot.manualCookies) ? slot.manualCookies.length : 0),
                slot: {
                    id: slot.slotId,
                    slotId: slot.slotId,
                    hasSession: true,
                    email: slot.email,
                    cookieCount: slot.cookieCount || (Array.isArray(slot.manualCookies) ? slot.manualCookies.length : 0),
                    expiresAt: slot.expiresAt
                }
            };
        }
        const statusRes = await upstream.getSessionStatus({
            sessionId: slot.sessionId,
            sessionToken: slot.sessionToken
        });
        if (!statusRes.ok) {
            return { ok: false, error: statusRes.error || 'SLOT_CHECK_FAILED', message: statusRes.detail || '检查授权状态失败' };
        }
        const session = statusRes.data?.session || statusRes.session || {};
        const hasSession = Boolean(session.hasSession || session.email);
        const cookieCount = Number.isFinite(Number(session.cookieCount)) ? Number(session.cookieCount) : (slot.cookieCount || 0);
        if (hasSession) {
            slot.hasSession = true;
            slot.email = session.email || slot.email || '';
            if (cookieCount > 0) slot.cookieCount = cookieCount;
        }
        return {
            ok: true,
            hasSession: slot.hasSession,
            email: slot.email,
            cookieCount: slot.cookieCount || cookieCount || 0,
            slot: {
                id: slot.slotId,
                slotId: slot.slotId,
                hasSession: slot.hasSession,
                email: slot.email,
                cookieCount: slot.cookieCount || cookieCount || 0,
                expiresAt: slot.expiresAt
            }
        };
    }

    function tokensMatch(expectedToken, providedToken) {
        const expected = Buffer.from(String(expectedToken || '').trim());
        const provided = Buffer.from(String(providedToken || '').trim());
        return expected.length > 0 && expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
    }

    async function resolveAuthorizedSlot(sessionId, sessionToken) {
        cleanupEphemeral();
        const id = String(sessionId || '').trim();
        const token = String(sessionToken || '').trim();
        if (!/^[a-f0-9]{32}$/.test(id)) {
            return { ok: false, status: 400, error: 'SESSION_NOT_FOUND', message: '无效的会话位 ID' };
        }
        const localSlot = slots.get(id);
        if (localSlot) {
            if (!tokensMatch(localSlot.sessionToken, token)) {
                return { ok: false, status: 403, error: 'SESSION_TOKEN_INVALID', message: '会话位令牌无效，请刷新兑换页重试' };
            }
            return { ok: true, kind: 'slot', slot: localSlot, sessionId: localSlot.sessionId, sessionToken: localSlot.sessionToken };
        }
        if (typeof store.listActiveGeminiOrders === 'function') {
            const activeOrders = await store.listActiveGeminiOrders(50);
            const matchedOrder = activeOrders.find(order => order && order.retryWaiting && String(order.retrySlotId || '') === id);
            if (matchedOrder) {
                if (!tokensMatch(matchedOrder.retrySlotToken, token)) {
                    return { ok: false, status: 403, error: 'SESSION_TOKEN_INVALID', message: '重试会话位令牌无效，请刷新兑换页重试' };
                }
                return { ok: true, kind: 'retry', order: matchedOrder, sessionId: matchedOrder.retrySlotId, sessionToken: matchedOrder.retrySlotToken };
            }
        }
        return { ok: false, status: 410, error: 'SESSION_EXPIRED', message: '授权会话位不存在或已过期，请刷新兑换页重新验证 CDK' };
    }

    async function pushExtensionSession({ sessionId, sessionToken, email, cookies, userAgent, accountCount, authuser, gaia }) {
        const auth = await resolveAuthorizedSlot(sessionId, sessionToken);
        if (!auth.ok) return auth;
        const targetEmail = String(email || '').trim().toLowerCase();
        if (!targetEmail || !targetEmail.includes('@')) {
            return { ok: false, status: 400, error: 'EMAIL_INVALID', message: '未能识别有效的 Google 账号邮箱，请先在浏览器登录 Google' };
        }
        if (!Array.isArray(cookies) || !cookies.length) {
            return { ok: false, status: 400, error: 'NO_COOKIES', message: '未读取到 Google Cookie，请先登录 Google 后重试' };
        }
        const pushed = await upstream.pushSessionCookies({
            sessionId: auth.sessionId,
            sessionToken: auth.sessionToken,
            email: targetEmail,
            cookies,
            userAgent: typeof userAgent === 'string' ? userAgent : '',
            accountCount: Number.isInteger(accountCount) && accountCount > 0 ? accountCount : undefined,
            authuser: Number.isInteger(authuser) && authuser >= 0 ? authuser : undefined,
            gaia: typeof gaia === 'string' ? gaia : undefined
        });
        if (!pushed.ok) {
            const status = pushed.status && pushed.status >= 400 && pushed.status < 600 ? pushed.status : 502;
            return { ok: false, status, error: pushed.error || 'PUSH_COOKIES_FAILED', message: pushed.detail || '推送登录态失败，请稍后重试' };
        }
        const confirmedEmail = pushed.session?.email || targetEmail;
        if (auth.kind === 'slot' && auth.slot) {
            auth.slot.authMode = 'extension';
            auth.slot.email = confirmedEmail;
            auth.slot.hasSession = true;
            auth.slot.cookieCount = cookies.length;
        }
        return {
            ok: true,
            email: confirmedEmail,
            cookieCount: cookies.length,
            session: {
                id: auth.sessionId,
                hasSession: true,
                email: confirmedEmail,
                cookieCount: cookies.length
            }
        };
    }

    async function probeExtensionSession({ sessionId, sessionToken }) {
        const auth = await resolveAuthorizedSlot(sessionId, sessionToken);
        if (!auth.ok) return auth;
        const statusRes = await upstream.getSessionStatus({
            sessionId: auth.sessionId,
            sessionToken: auth.sessionToken
        });
        if (!statusRes.ok) {
            const status = statusRes.status && statusRes.status >= 400 && statusRes.status < 600 ? statusRes.status : 502;
            return { ok: false, status, error: statusRes.error || 'SLOT_CHECK_FAILED', message: statusRes.detail || '检查会话位状态失败' };
        }
        const session = statusRes.data?.session || statusRes.session || {};
        const hasSession = Boolean(session.hasSession || session.email);
        const email = session.email || (auth.slot?.email || auth.order?.email || '');
        if (auth.kind === 'slot' && auth.slot && hasSession) {
            auth.slot.hasSession = true;
            auth.slot.email = email;
        }
        return {
            ok: true,
            session: {
                id: auth.sessionId,
                hasSession,
                email
            }
        };
    }

    function startPolling(orderNo) {
        if (activePollers.has(orderNo)) return;
        let ticks = 0;
        const maxTicks = 450; // ~22.5 minutes max active polling (covers 1200s region confirm + 180s 3DS)
        const timer = setInterval(async () => {
            ticks++;
            try {
                const latest = await syncOrderStatus(orderNo);
                if (!latest || ['SUCCESS', 'FAILED', 'CANCELLED'].includes(latest.status) || latest.retryWaiting || ticks >= maxTicks) {
                    clearInterval(timer);
                    activePollers.delete(orderNo);
                }
            } catch (_) {
                if (ticks >= maxTicks) {
                    clearInterval(timer);
                    activePollers.delete(orderNo);
                }
            }
        }, 3000);
        if (typeof timer.unref === 'function') timer.unref();
        activePollers.set(orderNo, timer);
    }

    function stopPolling(orderNo) {
        const timer = activePollers.get(orderNo);
        if (timer) {
            clearInterval(timer);
            activePollers.delete(orderNo);
        }
    }

    function resolveRegionLockOptions(cfg) {
        const allowedRegions = Array.isArray(cfg.allowed_regions) && cfg.allowed_regions.length ? cfg.allowed_regions : undefined;
        const regionLockPolicy = cfg.region_lock_policy || undefined;
        const regionConfirmTimeoutSec = Number.isInteger(cfg.region_confirm_timeout_sec) ? cfg.region_confirm_timeout_sec : undefined;
        return { allowedRegions, regionLockPolicy, regionConfirmTimeoutSec };
    }

    async function submitRedemption({
        cdkCode,
        slotId,
        countryCode,
        orderMode = 'new',
        useExistingCard = undefined,
        cardLast4 = '',
        googlePassword = '',
        totpSecret = ''
    }) {
        cleanupEphemeral();
        const cfg = await store.getGeminiConfig();
        if (!cfg.enabled || cfg.site_settings.maintenanceMode) {
            return { ok: false, error: 'MAINTENANCE', message: cfg.site_settings.maintenanceMessage || '系统维护中' };
        }
        const slot = slots.get(String(slotId || ''));
        if (!slot) {
            return { ok: false, error: 'SLOT_NOT_FOUND', message: '授权会话已过期，请重新授权 Google 账号' };
        }
        const check = await verifyCdk(cdkCode || slot.cdkCode);
        if (!check.ok) return check;
        if (check.existingOrder) {
            return { ok: true, order: check.existingOrder, reused: true };
        }

        const plan = geminiPlanByType(check.plan.type);
        const modeCheck = validatePlanOrderMode(plan, orderMode);
        if (!modeCheck.ok) {
            return { ok: false, error: modeCheck.error, message: modeCheck.message };
        }
        const normalizedMode = modeCheck.mode;
        // Per API v1 Section 6: upgrade_annual / upgrade_ultra defaults to reusing existing card unless explicitly disabled.
        const reuseCard = useExistingCard === undefined ? normalizedMode !== 'new' : Boolean(useExistingCard);
        const normalizedLast4 = reuseCard ? normalizeCardLast4(cardLast4) : '';
        if (reuseCard && normalizedLast4 === null) {
            return { ok: false, error: 'INVALID_ORDER_FIELDS', message: '已绑卡尾号必须为 4 位纯数字（或留空自动使用默认卡）' };
        }
        let secretPwd = typeof googlePassword === 'string' ? googlePassword : '';
        let secretTotp = typeof totpSecret === 'string' ? totpSecret.trim() : '';
        if (secretPwd.length > 256) {
            return { ok: false, error: 'INVALID_ORDER_FIELDS', message: 'Google 账号密码长度超出限制' };
        }
        if (secretTotp && !isValidTotpSecret(secretTotp)) {
            return { ok: false, error: 'INVALID_TOTP_SECRET', message: '2FA 密钥格式无效（需为 Base32 字符串或 otpauth:// URI）' };
        }

        // Verify upstream session is ready before locking a card or topping up!
        if (!slot.hasSession) {
            const checked = await getSlotStatus(slot.slotId);
            if (!checked.ok || !checked.slot?.hasSession) {
                return { ok: false, error: 'SESSION_NOT_READY', message: '尚未检测到 Google 账号授权，请先点击插件推送或手动粘贴 Cookie' };
            }
        }

        const finalCountry = reuseCard && !String(countryCode || '').trim()
            ? (plan.defaultCountry || 'US')
            : resolveAutoCountry(cfg, plan, countryCode || slot.countryCode);
        const orderNo = generateOrderNo();
        const modeText = normalizedMode === 'upgrade_annual' ? '升级年付' : normalizedMode === 'upgrade_ultra' ? '升级 Ultra' : '新开通';

        const claim = await store.claimCdkForGeminiOrder({
            orderNo,
            cdkCode: check.cdk.code,
            planType: plan.type,
            upstreamPlanId: plan.upstreamPlanId,
            orderMode: normalizedMode,
            useExistingCard: reuseCard,
            countryCode: finalCountry,
            email: slot.email || '',
            authMode: slot.authMode,
            status: 'PENDING',
            stage: reuseCard ? 'SUBMITTING' : 'ALLOCATING_CARD',
            stageLabel: reuseCard ? '正在复用账号已绑卡提交 Google AI 订阅...' : '正在匹配共享支付卡与核验余额...',
            cardLast4: normalizedLast4 || '',
            fundingMode: reuseCard ? 'none' : cfg.funding_mode,
            retryCount: 0,
            retryMax: (!reuseCard && cfg.auto_retry_on_card_fail) ? 1 : 0,
            triedCardIds: [],
            logs: [{
                at: new Date().toISOString(),
                level: 'info',
                message: reuseCard
                    ? `开始兑换 ${plan.name}（${modeText} · 复用已绑卡${normalizedLast4 ? ` ****${normalizedLast4}` : ''}）`
                    : `开始兑换 ${plan.name}（${modeText} · 地区 ${finalCountry}），正在从共享卡池分配支付卡`
            }]
        });
        if (!claim.ok) {
            secretPwd = '';
            secretTotp = '';
            return { ok: false, error: claim.error, message: claim.message, existingOrder: claim.existingOrder ? publicOrderView(claim.existingOrder) : null };
        }

        inFlight.add(orderNo);
        try {
            if (!reuseCard && slot.authMode === 'manual' && slot.manualCookies) {
                retryCookies.set(orderNo, {
                    email: slot.email,
                    cookies: slot.manualCookies,
                    userAgent: slot.userAgent,
                    expiresAt: Date.now() + 15 * 60 * 1000
                });
            }
            slots.delete(slot.slotId);

            let prepared = null;
            if (!reuseCard) {
                try {
                    prepared = await cardBridge.allocateAndPrepareCard({
                        orderNo,
                        attemptNo: 1,
                        planType: plan.type,
                        countryCode: finalCountry,
                        excludeCardIds: [],
                        geminiCfg: cfg
                    });
                } catch (error) {
                    secretPwd = '';
                    secretTotp = '';
                    if (error?.unresolved) {
                        retryCookies.delete(orderNo);
                        const held = await fundingUnresolvedReview(orderNo, error);
                        return { ok: false, error: error.code || 'GEMINI_FUNDING_UNKNOWN', message: '补款结果待核对，CDK 已保留，请稍后查询订单或联系客服', order: publicOrderView(held) };
                    }
                    const failedOrder = await store.settleGeminiOrderFailure({
                        orderNo,
                        status: 'FAILED',
                        stage: 'CARD_PREP_FAILED',
                        stageLabel: '支付卡准备失败',
                        errorCode: error.code || 'CARD_PREP_FAILED',
                        errorMessage: error.message || '支付卡分配或补款失败',
                        disableCard: false,
                        releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
                        logMessage: `选卡/补款失败：${error.message}`
                    });
                    retryCookies.delete(orderNo);
                    return { ok: false, error: error.code || 'CARD_PREP_FAILED', message: error.message, order: publicOrderView(failedOrder) };
                }

                const submittingOrder = await store.updateActiveGeminiOrder(orderNo, {
                    orbitcardScope: prepared.scope,
                    orbitcardCardId: prepared.cardId,
                    cardJobKey: prepared.jobKey,
                    cardLast4: prepared.last4,
                    fundingMode: prepared.fundingMode,
                    fundingKey: prepared.fundingKey,
                    fundingAmount: prepared.funded ? prepared.fundingAmount : null,
                    triedCardIds: [prepared.cardId],
                    stage: 'SUBMITTING',
                    stageLabel: '支付卡已就绪，正在提交 Google AI 订阅...'
                });
                if (!submittingOrder) {
                    prepared.cardPayload = null;
                    secretPwd = '';
                    secretTotp = '';
                    retryCookies.delete(orderNo);
                    await store.settleExternalCardUse?.(prepared.jobKey, { outcome: 'released', disableCard: false }).catch(() => {});
                    const closed = await store.getGeminiOrderByNo(orderNo);
                    return { ok: false, error: 'ORDER_ALREADY_CLOSED', message: '订单已被取消或结束', order: publicOrderView(closed) };
                }
                await store.appendGeminiOrderLog(orderNo,
                    prepared.funded
                        ? `已分配共享卡 ****${prepared.last4}，完成 Gemini 独立补款 ${prepared.fundingAmount} USD（策略：${prepared.fundingMode}），正在提交订阅`
                        : `已分配共享卡 ****${prepared.last4}（余额充足，免补款），正在提交订阅`
                );
            }

            const proxy = resolveProxy(cfg, finalCountry);
            const lockOpts = resolveRegionLockOptions(cfg);
            const created = await upstream.createOrder({
                planId: plan.upstreamPlanId,
                orderMode: normalizedMode,
                useExistingCard: reuseCard,
                cardLast4: normalizedLast4,
                countryCode: finalCountry,
                ...lockOpts,
                sessionId: slot.sessionId,
                sessionToken: slot.sessionToken,
                cardPayload: prepared ? prepared.cardPayload : null,
                proxy,
                googlePassword: secretPwd,
                totpSecret: secretTotp
            });
            // Drop sensitive card payload and optional credentials immediately after HTTP submission.
            if (prepared) prepared.cardPayload = null;
            secretPwd = '';
            secretTotp = '';

            if (submitOutcomeUnknown(created)) {
                retryCookies.delete(orderNo);
                const held = await submitUnknownReview(orderNo, created, prepared);
                return { ok: false, error: 'UPSTREAM_SUBMIT_UNKNOWN', message: '提交结果未知，CDK 已保留，请稍后查询订单或联系客服', order: publicOrderView(held) };
            }
            if (!created.ok) {
                const rawErr = sanitizeCustomerReason(created.detail || created.error || '提交上游订阅订单失败');
                const errMsg = mapUpstreamErrorForCustomer(created.error, rawErr);
                const cardFail = !reuseCard && isCardRelatedFailure(created.data, `${created.error || ''} ${rawErr}`);
                const failedOrder = await store.settleGeminiOrderFailure({
                    orderNo,
                    status: 'FAILED',
                    stage: 'SUBMIT_FAILED',
                    stageLabel: '提交订阅失败',
                    errorCode: created.error || 'UPSTREAM_CREATE_FAILED',
                    errorMessage: errMsg,
                    disableCard: cardFail,
                    disableReason: `Gemini 建单阶段卡片失败：${rawErr}`,
                    releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
                    logMessage: `提交订阅失败（${created.error || 'UPSTREAM_CREATE_FAILED'}）：${rawErr}`
                });
                retryCookies.delete(orderNo);
                return { ok: false, error: created.error || 'UPSTREAM_CREATE_FAILED', message: errMsg, order: publicOrderView(failedOrder) };
            }

            const classified = classifyUpstreamOrder(created.order);
            const runningOrder = await store.updateActiveGeminiOrder(orderNo, {
                status: 'RUNNING',
                stage: classified.stage,
                stageLabel: classified.label,
                upstreamOrderId: created.orderId || created.order?.id || null,
                upstreamStatus: created.order?.status || 'SESSION_RECEIVED',
                upstreamSnapshot: created.order || null
            });
            if (!runningOrder) return cancelLateUpstreamOrder(orderNo, created);
            await store.appendGeminiOrderLog(orderNo, `已提交至开通引擎（单号 ${created.orderId || '-'}），正在自动执行订阅`);
            startPolling(orderNo);
            return { ok: true, order: publicOrderView(runningOrder, { allowUserRegionConfirm: Boolean(cfg.allow_user_region_confirm) }) };
        } finally {
            inFlight.delete(orderNo);
        }
    }

    // The order was cancelled or settled while createOrder was in flight. Cancel the
    // late upstream order and keep its id on the record for the administrator.
    async function cancelLateUpstreamOrder(orderNo, created) {
        const upstreamOrderId = created.orderId || created.order?.id || null;
        const cancelled = upstreamOrderId ? await upstream.cancelOrder(upstreamOrderId).catch(() => ({ ok: false })) : { ok: false };
        await store.appendGeminiOrderLog(orderNo, `订单已结束，但上游随后返回新单 ${upstreamOrderId || '-'}；${cancelled.ok ? '已请求上游取消' : '上游取消未确认，请人工核对是否扣次或绑卡'}`, 'warn');
        audit({ jobKey: orderNo, source: 'gemini', event: 'gemini_late_upstream_order', text: `Gemini 订单 ${orderNo} 结束后收到上游新单 ${upstreamOrderId || '-'}`,
            data: { order_no: orderNo, upstream_order_id: upstreamOrderId, cancel_confirmed: Boolean(cancelled.ok) } });
        const orderRecord = await store.getGeminiOrderByNo(orderNo);
        return { ok: false, error: 'ORDER_ALREADY_CLOSED', message: '订单已被取消或结束，本次提交已撤回', order: publicOrderView(orderRecord), orderRecord };
    }

    async function handleCardFailureRetry(order, cfg, errMessage) {
        const nextRetry = Number(order.retryCount || 0) + 1;
        const tried = [...new Set([...(order.triedCardIds || []), ...(order.orbitcardCardId ? [Number(order.orbitcardCardId)] : [])])];

        // First disable & release the failed card so it won't be selected again (by ChatGPT or Gemini).
        if (order.cardJobKey && typeof store.settleExternalCardUse === 'function') {
            await store.settleExternalCardUse(order.cardJobKey, {
                outcome: 'failed',
                disableCard: true,
                disableCode: 'gemini_card_failed',
                disableReason: `Gemini 绑卡支付失败：${errMessage}`
            });
        }

        const cachedManual = retryCookies.get(order.orderNo);
        if (order.authMode === 'manual' && cachedManual && cachedManual.expiresAt > Date.now()) {
            // Manual Cookie mode: automatically create a fresh upstream slot, re-push cookies, pick a new card, and resubmit!
            await store.appendGeminiOrderLog(order.orderNo, `原卡 ****${order.cardLast4} 出现卡片支付失败（${errMessage}），已停用原卡并自动换卡重试（第 ${nextRetry} 次）`, 'warn');
            const newSlot = await upstream.createSessionSlot();
            if (!newSlot.ok) {
                return store.settleGeminiOrderFailure({
                    orderNo: order.orderNo,
                    errorCode: 'RETRY_SLOT_FAILED',
                    errorMessage: `自动换卡重试申请新会话失败：${newSlot.detail || newSlot.error}`,
                    disableCard: false,
                    releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
                    logMessage: `换卡重试申请新会话失败：${newSlot.detail || newSlot.error}`
                });
            }
            const pushed = await upstream.pushSessionCookies({
                sessionId: newSlot.sessionId,
                sessionToken: newSlot.sessionToken,
                email: cachedManual.email,
                cookies: cachedManual.cookies,
                userAgent: cachedManual.userAgent
            });
            if (!pushed.ok) {
                return store.settleGeminiOrderFailure({
                    orderNo: order.orderNo,
                    errorCode: 'RETRY_COOKIE_PUSH_FAILED',
                    errorMessage: `自动换卡重试同步登录态失败：${pushed.detail || pushed.error}`,
                    disableCard: false,
                    releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
                    logMessage: `换卡重试推送 Cookie 失败：${pushed.detail || pushed.error}`
                });
            }
            return executeRetryWithSlot(order, {
                cfg,
                nextRetry,
                triedCardIds: tried,
                sessionId: newSlot.sessionId,
                sessionToken: newSlot.sessionToken
            });
        }

        // Browser extension mode: allocate a fresh upstream slot and ask portal.js to auto-sync via GP_EXT_SYNC_SLOT!
        const retrySlot = await upstream.createSessionSlot();
        if (!retrySlot.ok) {
            return store.settleGeminiOrderFailure({
                orderNo: order.orderNo,
                errorCode: 'RETRY_SLOT_FAILED',
                errorMessage: `检测到卡片失败，但申请重试会话位失败：${retrySlot.detail || retrySlot.error}`,
                disableCard: false,
                releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
                logMessage: `换卡重试会话位申请失败：${retrySlot.detail || retrySlot.error}`
            });
        }

        stopPolling(order.orderNo);
        const updated = await store.updateGeminiOrder(order.orderNo, {
            status: 'RUNNING',
            stage: 'CARD_RETRY_NEED_SESSION',
            stageLabel: '原卡支付失败，正在自动换卡并重新同步授权...',
            cardJobKey: null,
            retryCount: nextRetry,
            triedCardIds: tried,
            retryWaiting: true,
            retrySlotId: retrySlot.sessionId,
            retrySlotToken: retrySlot.sessionToken,
            retryPushUrl: retrySlot.pushUrl || '',
            retryReason: errMessage
        });
        await store.appendGeminiOrderLog(order.orderNo, `原卡 ****${order.cardLast4} 支付失败并已停用，等待扩展自动重新推送会话以换卡重试（第 ${nextRetry} 次）`, 'warn');
        return updated;
    }

    async function executeRetryWithSlot(order, { cfg, nextRetry, triedCardIds, sessionId, sessionToken }) {
        let prepared;
        try {
            prepared = await cardBridge.allocateAndPrepareCard({
                orderNo: order.orderNo,
                attemptNo: nextRetry + 1,
                planType: order.planType,
                countryCode: order.countryCode,
                excludeCardIds: triedCardIds,
                geminiCfg: cfg
            });
        } catch (error) {
            retryCookies.delete(order.orderNo);
            if (error?.unresolved) {
                await store.updateActiveGeminiOrder(order.orderNo, { retryWaiting: false, retryCount: nextRetry, triedCardIds });
                return fundingUnresolvedReview(order.orderNo, error);
            }
            return store.settleGeminiOrderFailure({
                orderNo: order.orderNo,
                errorCode: error.code || 'RETRY_NO_CARD',
                errorMessage: `自动换卡失败：${error.message}`,
                disableCard: false,
                releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
                logMessage: `换卡选卡/补款失败：${error.message}`
            });
        }

        // Record the new attempt before sending it, so a crash or late answer can be
        // reconciled from the database instead of re-reading the previous failed order.
        const attemptCard = { scope: prepared.scope, cardId: prepared.cardId, jobKey: prepared.jobKey, last4: prepared.last4 };
        const submitting = await store.updateActiveGeminiOrder(order.orderNo, {
            stage: 'SUBMITTING',
            stageLabel: '已更换支付卡，正在重新提交订阅...',
            upstreamOrderId: null,
            orbitcardScope: prepared.scope,
            orbitcardCardId: prepared.cardId,
            cardJobKey: prepared.jobKey,
            cardLast4: prepared.last4,
            retryCount: nextRetry,
            triedCardIds: [...new Set([...triedCardIds, prepared.cardId])],
            retryWaiting: false,
            retrySlotId: null,
            retrySlotToken: null,
            retryPushUrl: null
        });
        if (!submitting) {
            prepared.cardPayload = null;
            await store.settleExternalCardUse?.(prepared.jobKey, { outcome: 'released', disableCard: false }).catch(() => {});
            return store.getGeminiOrderByNo(order.orderNo);
        }

        const proxy = resolveProxy(cfg, order.countryCode);
        const lockOpts = resolveRegionLockOptions(cfg);
        const created = await upstream.createOrder({
            planId: order.upstreamPlanId,
            orderMode: order.orderMode || 'new',
            useExistingCard: false,
            countryCode: order.countryCode,
            ...lockOpts,
            sessionId,
            sessionToken,
            cardPayload: prepared.cardPayload,
            proxy
        });
        prepared.cardPayload = null;

        if (submitOutcomeUnknown(created)) {
            retryCookies.delete(order.orderNo);
            return submitUnknownReview(order.orderNo, created, attemptCard);
        }
        if (!created.ok) {
            const errMsg = sanitizeCustomerReason(created.detail || created.error || '换卡重试提交失败');
            const cardFail = isCardRelatedFailure(created.data, `${created.error || ''} ${errMsg}`);
            await store.updateGeminiOrder(order.orderNo, {
                orbitcardCardId: prepared.cardId,
                cardJobKey: prepared.jobKey,
                cardLast4: prepared.last4,
                triedCardIds: [...new Set([...triedCardIds, prepared.cardId])]
            });
            retryCookies.delete(order.orderNo);
            return store.settleGeminiOrderFailure({
                orderNo: order.orderNo,
                errorCode: created.error || 'RETRY_SUBMIT_FAILED',
                errorMessage: errMsg,
                disableCard: cardFail,
                disableReason: `Gemini 换卡重试建单失败：${errMsg}`,
                releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
                logMessage: `换卡重试提交失败：${errMsg}`
            });
        }

        const classified = classifyUpstreamOrder(created.order);
        const updated = await store.updateActiveGeminiOrder(order.orderNo, {
            status: 'RUNNING',
            stage: classified.stage,
            stageLabel: classified.label,
            upstreamOrderId: created.orderId || created.order?.id || null,
            upstreamStatus: created.order?.status || 'QUEUED',
            upstreamSnapshot: created.order || null,
            orbitcardScope: prepared.scope,
            orbitcardCardId: prepared.cardId,
            cardJobKey: prepared.jobKey,
            cardLast4: prepared.last4,
            fundingMode: prepared.fundingMode,
            fundingKey: prepared.fundingKey,
            fundingAmount: prepared.funded ? prepared.fundingAmount : order.fundingAmount,
            retryCount: nextRetry,
            triedCardIds: [...new Set([...triedCardIds, prepared.cardId])],
            retryWaiting: false,
            retrySlotId: null,
            retrySlotToken: null,
            retryPushUrl: null,
            retryReason: null,
            errorCode: null,
            errorMessage: null
        });
        if (!updated) return (await cancelLateUpstreamOrder(order.orderNo, created)).orderRecord;
        await store.appendGeminiOrderLog(order.orderNo, `已更换共享卡 ****${prepared.last4} 并重新提交订单（单号 ${created.orderId || '-'}）`, 'info');
        startPolling(order.orderNo);
        return updated;
    }

    async function continueCardRetry(orderNo, { cdk = '' } = {}) {
        const key = String(orderNo || '');
        // Share the per-order lock with syncOrderStatus so concurrent clicks or polls
        // can never allocate, fund, or submit a second card for the same retry.
        if (syncingOrders.has(key)) {
            return { ok: false, error: 'RETRY_IN_PROGRESS', message: '换卡重试正在处理中，请稍后刷新订单状态' };
        }
        syncingOrders.add(key);
        try {
            const order = await store.getGeminiOrderByNo(key);
            if (!order || !cdkMatches(order, cdk)) return { ok: false, error: 'ORDER_NOT_FOUND', message: '订单不存在' };
            if (!order.retryWaiting || !order.retrySlotId || !order.retrySlotToken) {
                return { ok: true, order: publicOrderView(order) };
            }
            const statusRes = await upstream.getSessionStatus({
                sessionId: order.retrySlotId,
                sessionToken: order.retrySlotToken
            });
            const session = statusRes.ok ? (statusRes.data?.session || statusRes.session || {}) : {};
            if (!session.hasSession && !session.email) {
                return { ok: false, error: 'RETRY_SESSION_NOT_READY', message: '重试会话尚未收到账号授权，请先点击扩展推送' };
            }
            const cfg = await store.getGeminiConfig();
            const updated = await executeRetryWithSlot(order, {
                cfg,
                nextRetry: Number(order.retryCount || 1),
                triedCardIds: order.triedCardIds || [],
                sessionId: order.retrySlotId,
                sessionToken: order.retrySlotToken
            });
            return { ok: true, order: publicOrderView(updated) };
        } finally {
            syncingOrders.delete(key);
        }
    }

    async function syncOrderStatus(orderNo) {
        if (isBusy(orderNo)) return store.getGeminiOrderByNo(orderNo);
        syncingOrders.add(orderNo);
        try {
            const order = await store.getGeminiOrderByNo(orderNo);
            if (!order) return null;
            if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status)) return order;
            if (order.retryWaiting) return order;
            if (!order.upstreamOrderId) return order;

            const res = await upstream.getOrderStatus(order.upstreamOrderId);
            if (!res.ok) return order;
            const upstreamOrder = res.order || res.data?.order;
            if (!upstreamOrder) return order;

            const classified = classifyUpstreamOrder(upstreamOrder);
            const cfg = await store.getGeminiConfig();

            if (classified.state === 'SUCCESS') {
                stopPolling(order.orderNo);
                retryCookies.delete(order.orderNo);
                const payNote = upstreamOrder?.payment_amount != null && upstreamOrder?.payment_currency
                    ? `，实扣 ${upstreamOrder.payment_amount} ${upstreamOrder.payment_currency}` : '';
                const cardNote = order.useExistingCard || !order.orbitcardCardId
                    ? `复用账号已绑卡${payNote}`
                    : `共享卡 ****${order.cardLast4} 已计入 3 次共享上限${payNote}`;
                const settled = await store.settleGeminiOrderSuccess({
                    orderNo: order.orderNo,
                    upstreamOrderId: upstreamOrder.id || order.upstreamOrderId,
                    upstreamStatus: upstreamOrder.status || 'SUBSCRIPTION_ACTIVE',
                    upstreamSnapshot: upstreamOrder,
                    durationMs: computeDurationMs({ ...order, status: 'SUCCESS', finishedAt: new Date().toISOString() }),
                    logMessage: `Google AI 订阅已成功激活（${cardNote}）`
                });
                audit({
                    jobKey: order.cardJobKey || order.orderNo,
                    source: 'gemini',
                    event: 'gemini_order_success',
                    text: `Gemini 订阅开通成功：${order.orderNo} (${order.planType})`,
                    data: { order_no: order.orderNo, cdk: order.cdkCode, card_id: order.orbitcardCardId }
                });
                notify('success', settled).catch(() => {});
                return settled;
            }

            if (classified.state === 'CANCELLED') {
                stopPolling(order.orderNo);
                retryCookies.delete(order.orderNo);
                const cancelCode = classified.errorCode || 'CANCELLED';
                const cancelMsg = classified.errorMessage || '订单已取消';
                const cancelLabel = classified.label || '订单已取消';
                return store.settleGeminiOrderFailure({
                    orderNo: order.orderNo,
                    status: 'CANCELLED',
                    stage: 'CANCELLED',
                    stageLabel: cancelLabel,
                    upstreamStatus: upstreamOrder.status || 'CANCELLED',
                    upstreamSnapshot: upstreamOrder,
                    errorCode: cancelCode,
                    errorMessage: cancelMsg,
                    durationMs: computeDurationMs({ ...order, status: 'CANCELLED', finishedAt: new Date().toISOString() }),
                    disableCard: false,
                    releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
                    logMessage: `${cancelLabel}（${cancelMsg}），已释放卡片占用`
                });
            }

            if (classified.state === 'FAILED') {
                const errMsg = classified.errorMessage || '开通失败';
                const cardFail = !order.useExistingCard && Boolean(order.orbitcardCardId) && isCardRelatedFailure(upstreamOrder, errMsg);
                const canRetry = cardFail && cfg.auto_retry_on_card_fail && Number(order.retryCount || 0) < Number(order.retryMax ?? 1);
                if (canRetry) {
                    return handleCardFailureRetry(order, cfg, errMsg);
                }
                stopPolling(order.orderNo);
                retryCookies.delete(order.orderNo);
                // When upstream already submitted a charge (chargeSubmitted === true), hold CDK for verification instead of auto-refunding.
                const shouldReleaseCdk = !classified.chargeSubmitted && Boolean(cfg.auto_refund_cdk_on_fail);
                const settled = await store.settleGeminiOrderFailure({
                    orderNo: order.orderNo,
                    status: 'FAILED',
                    stage: classified.stage || 'FAILED',
                    stageLabel: classified.label || '开通失败',
                    upstreamStatus: upstreamOrder.status || 'FAILED',
                    upstreamSnapshot: upstreamOrder,
                    errorCode: classified.errorCode || 'ORDER_FAILED',
                    errorMessage: errMsg,
                    durationMs: computeDurationMs({ ...order, status: 'FAILED', finishedAt: new Date().toISOString() }),
                    disableCard: cardFail,
                    disableCode: 'gemini_card_failed',
                    disableReason: `Gemini 绑卡支付失败：${errMsg}`,
                    releaseCdk: shouldReleaseCdk,
                    logMessage: classified.chargeSubmitted
                        ? `扣款待确认（${errMsg}），CDK 已暂留待核对`
                        : cardFail
                            ? `卡片相关失败（${errMsg}），已停用卡片 ****${order.cardLast4}`
                            : `开通失败：${errMsg}`
                });
                notify('failure', settled).catch(() => {});
                return settled;
            }

            // Still running (including interactive AWAITING_3DS / AWAITING_REGION_CONFIRM)
            const prevThreeDsVer = order.threeDs?.screenshotVersion ?? order.upstreamSnapshot?.threeDs?.screenshotVersion ?? null;
            const nextThreeDsVer = upstreamOrder.threeDs?.screenshotVersion ?? null;
            const prevThreeDsPhase = order.threeDs?.phase ?? order.upstreamSnapshot?.threeDs?.phase ?? null;
            const nextThreeDsPhase = upstreamOrder.threeDs?.phase ?? null;
            const prevRc = order.regionConfirm || order.upstreamSnapshot?.regionConfirm || null;
            const nextRc = upstreamOrder.regionConfirm || null;
            const prevRcKey = prevRc ? `${prevRc.status || ''}|${prevRc.lockedRegion || ''}|${prevRc.updatedAt || ''}` : '';
            const nextRcKey = nextRc ? `${nextRc.status || ''}|${nextRc.lockedRegion || ''}|${nextRc.updatedAt || ''}` : '';
            const changed = order.stage !== classified.stage
                || order.stageLabel !== classified.label
                || order.upstreamStatus !== upstreamOrder.status
                || prevThreeDsVer !== nextThreeDsVer
                || prevThreeDsPhase !== nextThreeDsPhase
                || prevRcKey !== nextRcKey;
            if (!changed) return order;
            const enteredRegionConfirm = order.stage !== 'AWAITING_REGION_CONFIRM' && classified.stage === 'AWAITING_REGION_CONFIRM';
            const enteredThreeDs = order.stage !== 'AWAITING_3DS' && classified.stage === 'AWAITING_3DS';
            const updated = await store.updateGeminiOrder(order.orderNo, {
                stage: classified.stage,
                stageLabel: classified.label,
                upstreamStatus: upstreamOrder.status || order.upstreamStatus,
                upstreamSnapshot: upstreamOrder
            });
            if (order.stage !== classified.stage || order.stageLabel !== classified.label) {
                await store.appendGeminiOrderLog(order.orderNo, classified.label, enteredRegionConfirm || enteredThreeDs ? 'warn' : 'info');
            }
            if (enteredRegionConfirm) {
                notify('region_confirm', updated).catch(() => {});
            }
            return updated;
        } finally {
            syncingOrders.delete(orderNo);
        }
    }

    // Order numbers are short and partly predictable, so they only unlock a redacted view.
    // The full view (email, CDK, retry session token, logs) requires proof of the CDK.
    async function lookupOrder(query, { cdk = '' } = {}) {
        const key = String(query || '').trim();
        if (!key) return { ok: false, error: 'QUERY_EMPTY', message: '请输入订单号或 CDK 兑换码' };
        let order = await store.getGeminiOrderByNo(key);
        let authorized = false;
        if (order) {
            authorized = cdkMatches(order, cdk);
        } else {
            order = await store.getLatestGeminiOrderByCdk(key);
            authorized = Boolean(order) && cdkMatches(order, key);
        }
        if (!order) return { ok: false, error: 'NOT_FOUND', message: '未找到对应的 Gemini 订单记录' };
        if (['PENDING', 'RUNNING'].includes(order.status) && !order.retryWaiting) {
            const refreshed = await syncOrderStatus(order.orderNo).catch(() => order);
            if (refreshed) order = refreshed;
        }
        const cfg = authorized ? await store.getGeminiConfig() : null;
        return {
            ok: true,
            order: authorized
                ? publicOrderView(order, { allowUserRegionConfirm: Boolean(cfg?.allow_user_region_confirm) })
                : redactedOrderView(order)
        };
    }

    async function authorizeOrderAccess(orderNo, { cdk = '', isAdmin = false } = {}) {
        const order = await store.getGeminiOrderByNo(String(orderNo || '').trim());
        if (!order) return { ok: false, status: 404, error: 'ORDER_NOT_FOUND', message: '订单不存在' };
        if (!isAdmin && !cdkMatches(order, cdk)) {
            return { ok: false, status: 404, error: 'ORDER_NOT_FOUND', message: '订单不存在或 CDK 校验不匹配' };
        }
        return { ok: true, order };
    }

    async function getThreeDsState(orderNo, { cdk = '', isAdmin = false } = {}) {
        const auth = await authorizeOrderAccess(orderNo, { cdk, isAdmin });
        if (!auth.ok) return auth;
        const order = auth.order;
        if (order.status !== 'RUNNING' || !order.upstreamOrderId) {
            return { ok: false, status: 409, error: 'THREE_DS_NOT_ACTIVE', message: '当前订单未处于 3DS 验证状态', order: publicOrderView(order, { includeInternal: isAdmin }) };
        }
        const res = await upstream.getOrderThreeDs(order.upstreamOrderId);
        if (!res.ok) {
            if (res.status === 409 || res.error === 'THREE_DS_NOT_ACTIVE') {
                const synced = await syncOrderStatus(order.orderNo).catch(() => order);
                return { ok: false, status: 409, error: 'THREE_DS_NOT_ACTIVE', message: mapUpstreamErrorForCustomer('THREE_DS_NOT_ACTIVE', res.detail), order: publicOrderView(synced || order, { includeInternal: isAdmin }) };
            }
            return { ok: false, status: res.status || 400, error: res.error || 'THREE_DS_QUERY_FAILED', message: mapUpstreamErrorForCustomer(res.error, res.detail || '查询 3DS 状态失败') };
        }
        const sanitized = sanitizeThreeDsView(order, res.threeDs, { isAdmin });
        return { ok: true, status: res.status || order.upstreamStatus, threeDs: sanitized };
    }

    async function getThreeDsScreenshot(orderNo, { cdk = '', isAdmin = false, format = 'base64' } = {}) {
        const auth = await authorizeOrderAccess(orderNo, { cdk, isAdmin });
        if (!auth.ok) return auth;
        const order = auth.order;
        if (order.status !== 'RUNNING' || !order.upstreamOrderId) {
            return { ok: false, status: 409, error: 'THREE_DS_NOT_ACTIVE', message: '当前订单未处于 3DS 验证状态' };
        }
        const res = await upstream.getOrderThreeDsScreenshot(order.upstreamOrderId, { format });
        if (!res.ok) {
            return { ok: false, status: res.status || 404, error: res.error || 'THREE_DS_SCREENSHOT_NOT_FOUND', message: mapUpstreamErrorForCustomer(res.error || 'THREE_DS_SCREENSHOT_NOT_FOUND', res.detail) };
        }
        return res;
    }

    async function submitThreeDsAction(orderNo, { cdk = '', isAdmin = false, action, code, label, x, y } = {}) {
        const auth = await authorizeOrderAccess(orderNo, { cdk, isAdmin });
        if (!auth.ok) return auth;
        const order = auth.order;
        if (order.status !== 'RUNNING' || !order.upstreamOrderId) {
            return { ok: false, status: 409, error: 'THREE_DS_NOT_ACTIVE', message: '当前订单未处于 3DS 验证状态' };
        }
        const act = String(action || '').trim();
        if (!THREE_DS_ACTIONS.includes(act)) {
            return { ok: false, status: 400, error: 'INVALID_THREE_DS_ACTION', message: '不支持的 3DS 操作类型' };
        }
        const payload = { action: act };
        if (act === 'submit_code') {
            const cleanCode = String(code ?? '').trim();
            if (!cleanCode || cleanCode.length > 32) {
                return { ok: false, status: 400, error: 'INVALID_THREE_DS_ACTION', message: '请输入 1–32 位 3DS 验证码' };
            }
            payload.code = cleanCode;
        } else if (act === 'click_button') {
            const cleanLabel = String(label ?? '').trim();
            if (!cleanLabel || cleanLabel.length > 80) {
                return { ok: false, status: 400, error: 'INVALID_THREE_DS_ACTION', message: '按钮名称须为 1–80 字符' };
            }
            payload.label = cleanLabel;
        } else if (act === 'click_point') {
            const nx = Number(x);
            const ny = Number(y);
            if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) {
                return { ok: false, status: 400, error: 'INVALID_THREE_DS_ACTION', message: '点击坐标 x、y 须为 0 到 1 之间的数值' };
            }
            payload.x = nx;
            payload.y = ny;
        }

        const res = await upstream.submitOrderThreeDsAction(order.upstreamOrderId, payload);
        if (!res.ok) {
            return { ok: false, status: res.status || 400, error: res.error || 'THREE_DS_ACTION_FAILED', message: mapUpstreamErrorForCustomer(res.error, res.detail || '提交 3DS 验证操作失败') };
        }
        const actor = isAdmin ? '管理员' : '用户';
        // Never log OTP verification code!
        const actionDesc = act === 'submit_code' ? '提交了 3DS 验证码' : act === 'click_point' ? '点击了 3DS 验证画面' : `执行了 3DS 操作（${act}）`;
        await store.appendGeminiOrderLog(order.orderNo, `${actor}${actionDesc}`, 'info');
        startPolling(order.orderNo);
        return {
            ok: true,
            actionId: res.actionId,
            action: res.action || act,
            threeDs: res.threeDs ? sanitizeThreeDsView(order, res.threeDs, { isAdmin }) : null
        };
    }

    async function getRegionConfirmState(orderNo, { cdk = '', isAdmin = false } = {}) {
        const auth = await authorizeOrderAccess(orderNo, { cdk, isAdmin });
        if (!auth.ok) return auth;
        const order = auth.order;
        if (order.status !== 'RUNNING' || !order.upstreamOrderId) {
            return { ok: false, status: 409, error: 'REGION_CONFIRM_NOT_ACTIVE', message: '当前订单未处于锁区等待确认状态', order: publicOrderView(order, { includeInternal: isAdmin }) };
        }
        const cfg = await store.getGeminiConfig();
        const res = await upstream.getOrderRegionConfirm(order.upstreamOrderId);
        if (!res.ok) {
            if (res.status === 409 || res.error === 'REGION_CONFIRM_NOT_ACTIVE') {
                const synced = await syncOrderStatus(order.orderNo).catch(() => order);
                return { ok: false, status: 409, error: 'REGION_CONFIRM_NOT_ACTIVE', message: res.detail || '锁区确认状态已结束', order: publicOrderView(synced || order, { includeInternal: isAdmin }) };
            }
            return { ok: false, status: res.status || 400, error: res.error || 'REGION_CONFIRM_QUERY_FAILED', message: res.detail || '查询锁区确认状态失败' };
        }
        return {
            ok: true,
            orderId: order.orderNo,
            status: res.status || order.upstreamStatus,
            lockedRegion: res.lockedRegion || order.lockedRegion,
            regionConfirm: sanitizeRegionConfirmView(order, res.regionConfirm, {
                includeInternal: isAdmin,
                allowUserRegionConfirm: Boolean(cfg.allow_user_region_confirm)
            })
        };
    }

    async function submitRegionConfirmAction(orderNo, { cdk = '', isAdmin = false, action, confirmRegion = '' } = {}) {
        const auth = await authorizeOrderAccess(orderNo, { cdk, isAdmin });
        if (!auth.ok) return auth;
        const order = auth.order;
        if (order.status !== 'RUNNING' || !order.upstreamOrderId) {
            return { ok: false, status: 409, error: 'REGION_CONFIRM_NOT_ACTIVE', message: '当前订单未处于锁区等待确认状态' };
        }
        const act = String(action || '').trim().toLowerCase();
        if (!REGION_CONFIRM_ACTIONS.includes(act)) {
            return { ok: false, status: 400, error: 'INVALID_REGION_CONFIRM_ACTION', message: '锁区确认操作仅支持 continue 或 cancel' };
        }
        const cfg = await store.getGeminiConfig();
        if (!isAdmin && act === 'continue' && !cfg.allow_user_region_confirm) {
            return { ok: false, status: 403, error: 'REGION_CONFIRM_ADMIN_ONLY', message: '该锁区订单需由管理员确认按锁定地区继续，您也可以选择取消订单' };
        }
        const lockedRegion = String(order.lockedRegion || order.regionConfirm?.lockedRegion || order.upstreamSnapshot?.lockedRegion || '').trim().toUpperCase();
        const reqRegion = String(confirmRegion || '').trim().toUpperCase();
        if (act === 'continue' && reqRegion && lockedRegion && reqRegion !== lockedRegion) {
            return { ok: false, status: 400, error: 'REGION_CONFIRM_MISMATCH', message: `只能按账号实际锁定地区 ${lockedRegion} 继续，不能指定为 ${reqRegion}` };
        }
        const finalRegion = act === 'continue' ? (reqRegion || lockedRegion || undefined) : undefined;
        const payload = act === 'continue'
            ? { action: 'continue', ...(finalRegion ? { confirmRegion: finalRegion } : {}) }
            : { action: 'cancel' };

        const res = await upstream.submitOrderRegionConfirm(order.upstreamOrderId, payload);
        if (!res.ok) {
            return { ok: false, status: res.status || 400, error: res.error || 'REGION_CONFIRM_FAILED', message: mapUpstreamErrorForCustomer(res.error, res.detail || '提交锁区确认操作失败') };
        }
        const actor = isAdmin ? '管理员' : '用户';
        await store.appendGeminiOrderLog(
            order.orderNo,
            act === 'continue'
                ? `${actor}已确认按锁定地区 ${res.confirmRegion || finalRegion || lockedRegion || ''} 继续执行付款`
                : `${actor}已拒绝锁区订单并请求取消`,
            act === 'continue' ? 'info' : 'warn'
        );
        startPolling(order.orderNo);
        return {
            ok: true,
            actionId: res.actionId,
            action: act,
            confirmRegion: res.confirmRegion || finalRegion || null,
            lockedRegion: res.lockedRegion || lockedRegion || null,
            regionConfirm: res.regionConfirm
                ? sanitizeRegionConfirmView(order, res.regionConfirm, {
                    includeInternal: isAdmin,
                    allowUserRegionConfirm: Boolean(cfg.allow_user_region_confirm)
                })
                : null
        };
    }

    async function cancelOrder(orderNo) {
        const order = await store.getGeminiOrderByNo(orderNo);
        if (!order) return { ok: false, error: 'ORDER_NOT_FOUND', message: '订单不存在' };
        if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status)) {
            return { ok: true, order: publicOrderView(order) };
        }
        if (isBusy(order.orderNo)) {
            return { ok: false, error: 'ORDER_BUSY', message: '订单正在分配支付卡或提交上游，请稍后再取消' };
        }
        if (order.upstreamOrderId) {
            // Releasing the card while the upstream order may still bind it would let
            // ChatGPT or another Gemini order use the same card at the same time.
            const cancelled = await upstream.cancelOrder(order.upstreamOrderId).catch(() => ({ ok: false }));
            if (!cancelled?.ok) {
                return { ok: false, error: 'UPSTREAM_CANCEL_UNCONFIRMED', message: '上游未确认取消，已保留支付卡；请先同步订单状态后再处理' };
            }
        }
        stopPolling(order.orderNo);
        retryCookies.delete(order.orderNo);
        const cfg = await store.getGeminiConfig();
        const settled = await store.settleGeminiOrderFailure({
            orderNo: order.orderNo,
            status: 'CANCELLED',
            stage: 'CANCELLED',
            stageLabel: '已取消',
            errorCode: 'CANCELLED',
            errorMessage: '管理员已取消订单',
            disableCard: false,
            releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
            manual: true,
            logMessage: '管理员手动取消订单并释放卡片占用'
        });
        return { ok: true, order: publicOrderView(settled) };
    }

    async function releaseCdk(orderNo) {
        const order = await store.getGeminiOrderByNo(orderNo);
        if (!order) throw new Error('Gemini 订单不存在');
        if (isBusy(order.orderNo)) throw new Error('订单正在分配支付卡或提交上游，请稍后再退回 CDK');
        if (['PENDING', 'RUNNING'].includes(order.status) && order.upstreamOrderId) {
            throw new Error('订单已提交上游，请先取消订单（确认上游取消）后再退回 CDK');
        }
        stopPolling(order.orderNo);
        retryCookies.delete(order.orderNo);
        return store.releaseGeminiOrderCdk(order.orderNo);
    }

    // Orders without an upstream order id are not polled. After a restart (or a failed
    // final write) they would hold their card and CDK forever, so settle them here:
    // - unresolved funding: read-only reconcile; release once every funding has a result
    // - may have been submitted: keep card and CDK for manual review
    // - never submitted: fail and release the card like any preparation failure
    async function recoverInterruptedOrder(order, cfg) {
        const updatedMs = Date.parse(order.updatedAt || order.createdAt || '');
        if (Number.isFinite(updatedMs) && Date.now() - updatedMs < STALE_SUBMIT_MS) return;
        if (order.stage === 'SUBMIT_UNKNOWN') return;
        const unresolved = typeof store.listUnresolvedGeminiFundings === 'function'
            ? await store.listUnresolvedGeminiFundings(order.orderNo) : [];
        if (unresolved.length && fundingService && getOrbitConfig) {
            const orbitCfg = await getOrbitConfig();
            for (const funding of unresolved) await fundingService.reconcileFunding(orbitCfg, funding).catch(() => ({ state: 'unknown' }));
        }
        const stillOpen = unresolved.length && typeof store.listUnresolvedGeminiFundings === 'function'
            ? await store.listUnresolvedGeminiFundings(order.orderNo) : [];
        if (stillOpen.length) {
            if (order.stage !== 'FUNDING_UNKNOWN') {
                await holdForReview(order.orderNo, { stage: 'FUNDING_UNKNOWN', label: '补款结果待核对，已保留支付卡和 CDK',
                    errorCode: 'GEMINI_FUNDING_UNKNOWN', errorMessage: '补款结果未知，等待核对原补款',
                    logMessage: '服务中断后发现未结束的补款，保留卡片与 CDK，后台继续只读核对' });
            }
            return;
        }
        if (order.stage === 'SUBMITTING') {
            await holdForReview(order.orderNo, { stage: 'SUBMIT_UNKNOWN', label: '提交结果未知，已保留支付卡和 CDK，等待人工核对',
                errorCode: 'UPSTREAM_SUBMIT_INTERRUPTED', errorMessage: '提交上游时服务中断，上游可能已建单',
                logMessage: '提交上游时服务中断，无法确认上游是否已建单，保留卡片与 CDK 等待人工核对' });
            return;
        }
        const fundingWasOpen = unresolved.length > 0 || order.stage === 'FUNDING_UNKNOWN';
        retryCookies.delete(order.orderNo);
        await store.settleGeminiOrderFailure({
            orderNo: order.orderNo,
            status: 'FAILED',
            stage: 'CARD_PREP_FAILED',
            stageLabel: '支付卡准备中断',
            errorCode: fundingWasOpen ? 'GEMINI_FUNDING_RECONCILED' : 'PREPARATION_INTERRUPTED',
            errorMessage: fundingWasOpen ? '原补款已核对，本次未提交订阅，请重新兑换' : '准备支付时服务中断，本次未提交订阅，请重新兑换',
            disableCard: false,
            releaseCdk: Boolean(cfg.auto_refund_cdk_on_fail),
            logMessage: fundingWasOpen ? '原补款已有结果，本次未提交订阅，已释放卡片' : '准备支付时服务中断，未提交订阅，已释放卡片'
        });
    }

    async function recoverActiveOrders() {
        cleanupEphemeral();
        if (typeof store.listActiveGeminiOrders !== 'function') return;
        const active = await store.listActiveGeminiOrders(50);
        let cfg = null;
        for (const order of active) {
            if (order.retryWaiting || isBusy(order.orderNo)) continue;
            if (order.upstreamOrderId) {
                await syncOrderStatus(order.orderNo).catch(() => {});
                continue;
            }
            cfg = cfg || await store.getGeminiConfig();
            syncingOrders.add(order.orderNo);
            try { await recoverInterruptedOrder(order, cfg); }
            catch (_) { /* retried on the next tick */ }
            finally { syncingOrders.delete(order.orderNo); }
        }
    }

    function inFlightCount() { return inFlight.size; }

    return {
        publicConfigPayload,
        publicOrderView,
        verifyCdk,
        createRedeemSlot,
        uploadManualCookies,
        pushExtensionSession,
        probeExtensionSession,
        getSlotStatus,
        submitRedemption,
        syncOrderStatus,
        continueCardRetry,
        lookupOrder,
        getThreeDsState,
        getThreeDsScreenshot,
        submitThreeDsAction,
        getRegionConfirmState,
        submitRegionConfirmAction,
        cancelOrder,
        releaseCdk,
        recoverActiveOrders,
        inFlightCount,
        isCardRelatedFailure
    };
}

module.exports = {
    createGeminiRedeemService,
    isCardRelatedFailure,
    classifyUpstreamOrder,
    isValidTotpSecret
};
