'use strict';

const crypto = require('node:crypto');
const money = require('../orbitcard/orbitcard-money');
const { cardScope } = require('../orbitcard/orbitcard-card-policy');

class GeminiFundingError extends Error {
    constructor(message, code = 'GEMINI_FUNDING_FAILED', { unresolved = false } = {}) {
        super(message);
        this.name = 'GeminiFundingError';
        this.code = code;
        // unresolved: a recharge may have reached Orbitcard and its result is not
        // known yet. The card must stay reserved until the original funding is reconciled.
        this.unresolved = Boolean(unresolved);
    }
}

// Only an HTTP 4xx answer (other than 408) proves Orbitcard did not accept the
// recharge. Transport errors, timeouts and 5xx answers leave the outcome unknown.
function rechargeDefinitelyRejected(res) {
    const status = Number(res?.status);
    if (res?.requestError?.submission_outcome === 'unknown') return false;
    return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408;
}

const UNRESOLVED_FUNDING_STATES = Object.freeze(['prepared', 'pending', 'unknown']);

// Round a positive micro-unit amount UP to the nearest cent (10^6 units = $0.01)
// so differential top-ups never leave a card $0.001 short of targetBalance.
const CENT_UNITS = 1000000n;
function ceilCents(units) {
    if (units <= 0n) return '0.00';
    const cents = (units + CENT_UNITS - 1n) / CENT_UNITS;
    const dollars = cents / 100n;
    const rem = cents % 100n;
    return `${dollars}.${String(rem).padStart(2, '0')}`;
}

function computeGeminiTarget(geminiCfg, planType) {
    const rawPrice = geminiCfg?.plan_prices?.[planType];
    if (!rawPrice) throw new GeminiFundingError(`Gemini 套餐 ${planType} 未配置目标补款金额`, 'GEMINI_PLAN_PRICE_MISSING');
    const planUnits = money.units(rawPrice);
    const bufferUnits = money.units(geminiCfg?.funding_buffer_usd || '0.00');
    const minTopupUnits = money.units(geminiCfg?.min_topup_usd || '0.00');
    const targetUnits = planUnits + bufferUnits;
    return {
        fundingMode: geminiCfg?.funding_mode || 'diff',
        planUnits,
        bufferUnits,
        minTopupUnits,
        targetUnits,
        targetDecimal: money.cents(targetUnits)
    };
}

function computeTopupPlan({ fundingMode, balanceUnits, planUnits, targetUnits, minTopupUnits = 0n }) {
    if (balanceUnits >= targetUnits) {
        return { needed: false, amountStr: '0.00', amountUnits: 0n };
    }
    if (fundingMode === 'none') {
        throw new GeminiFundingError(
            `卡片余额不足（当前 ${money.cents(balanceUnits)} USD，需至少 ${money.cents(targetUnits)} USD），且 Gemini 补款策略设为「仅校验不补款」`,
            'GEMINI_CARD_BALANCE_INSUFFICIENT'
        );
    }
    const floorUnits = typeof minTopupUnits === 'bigint' && minTopupUnits > 0n ? minTopupUnits : 0n;
    if (fundingMode === 'diff') {
        const shortfall = targetUnits - balanceUnits;
        const rawAmountStr = ceilCents(shortfall);
        const rawAmountUnits = money.units(rawAmountStr);
        if (floorUnits > rawAmountUnits) {
            const amountStr = ceilCents(floorUnits);
            return { needed: true, amountStr, amountUnits: money.units(amountStr), raisedToMin: true, rawShortfallStr: rawAmountStr };
        }
        return { needed: true, amountStr: rawAmountStr, amountUnits: rawAmountUnits };
    }
    if (fundingMode === 'fixed') {
        const baseStr = money.cents(planUnits);
        const baseUnits = money.units(baseStr);
        const raised = floorUnits > baseUnits;
        const amountStr = raised ? ceilCents(floorUnits) : baseStr;
        const amountUnits = money.units(amountStr);
        if (balanceUnits + amountUnits < targetUnits) {
            throw new GeminiFundingError(
                `卡片余额 ${money.cents(balanceUnits)} USD 加上固定补款 ${amountStr} USD 仍低于目标余额 ${money.cents(targetUnits)} USD`,
                'GEMINI_FIXED_TOPUP_SHORT'
            );
        }
        return raised
            ? { needed: true, amountStr, amountUnits, raisedToMin: true, rawShortfallStr: baseStr }
            : { needed: true, amountStr, amountUnits };
    }
    throw new GeminiFundingError(`不支持的 Gemini 补款策略: ${fundingMode}`, 'GEMINI_INVALID_FUNDING_MODE');
}

// Completely independent funding service for Gemini orders.
// Does NOT read ChatGPT orbitcard_plan_prices or write to ChatGPT orbitcard_card_fundings.
function createGeminiFundingService({
    api,
    cardsApi,
    store,
    audit = () => {},
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    maxConfirmPolls = 12,
    pollDelayMs = 3000
}) {
    const PENDING_STATUSES = new Set(['created', 'validating', 'balance_locked', 'processing', 'pending_confirm', 'pending']);

    async function queryRechargeFlow(orbitCfg, cardId, providerOrderNo, jobKey) {
        for (let page = 1; page <= 20; page++) {
            const res = await api.request({ ...orbitCfg, auditJobKey: jobKey }, 'getCardFlow', {
                card_id: Number(cardId),
                type: 'recharge',
                page,
                page_size: 100
            });
            if (!res.success || res.status !== 200 || !res.data || !Array.isArray(res.data.list)) {
                return { ok: false, transient: true, error: res.error || '流水查询暂不可用' };
            }
            const match = res.data.list.find(row => row?.order_no === providerOrderNo);
            if (match) return { ok: true, row: match };
            if (res.data.list.length < 100) return { ok: true, row: null };
        }
        return { ok: true, row: null };
    }

    async function ensureCardFunded({ orbitCfg, geminiCfg, orderNo, jobKey, planType, card }) {
        const target = computeGeminiTarget(geminiCfg, planType);
        const currentCard = card.balance_amount != null ? card : await cardsApi.cardDetail(orbitCfg, card.card_id);
        if (currentCard.provider_status !== 'ACTIVE' || currentCard.currency !== 'USD' || currentCard.balance_amount == null) {
            throw new GeminiFundingError('卡片状态或币种异常，无法执行 Gemini 补款', 'GEMINI_CARD_INVALID');
        }
        const balanceUnits = money.units(currentCard.balance_amount);
        const plan = computeTopupPlan({
            fundingMode: target.fundingMode,
            balanceUnits,
            planUnits: target.planUnits,
            targetUnits: target.targetUnits,
            minTopupUnits: target.minTopupUnits
        });

        if (!plan.needed) {
            return {
                funded: false,
                fundingMode: target.fundingMode,
                fundingKey: null,
                amount: '0.00',
                targetBalance: target.targetDecimal,
                card: currentCard
            };
        }

        // 1. Check Orbitcard account available balance before sending rechargeCard.
        const acct = await api.request({ ...orbitCfg, auditJobKey: jobKey }, 'getAccountBalance');
        if (!acct.success || acct.data?.available_balance == null) {
            throw new GeminiFundingError(`Orbitcard 账户余额查询失败: ${acct.error || '未知错误'}`, 'ORBITCARD_BALANCE_CHECK_FAILED');
        }
        const accountAvailable = money.units(acct.data.available_balance);
        if (accountAvailable < plan.amountUnits) {
            throw new GeminiFundingError(
                `Orbitcard 账户可用余额不足（可用 ${money.cents(accountAvailable)} USD，Gemini ${target.fundingMode === 'diff' ? '差额' : '定额'}补款需要 ${plan.amountStr} USD）`,
                'ORBITCARD_ACCOUNT_INSUFFICIENT'
            );
        }

        // 2. Persist independent Gemini funding intent with its own idempotency key.
        const scope = cardScope(orbitCfg.base_url);
        // One fixed key per card attempt: a repeated run of the same attempt reuses
        // the same key, and the primary key on gemini_card_fundings refuses a second intent.
        const fundingKey = jobKey ? `gfund-${jobKey}` : `gfund-${crypto.randomUUID()}`;
        const fundingNote = plan.raisedToMin
            ? `Gemini ${target.fundingMode === 'diff' ? '差额' : '定额'}补款：原需 ${plan.rawShortfallStr} USD 低于单次最低补款下限，已按最低补款 ${plan.amountStr} USD 提交`
            : `Gemini ${target.fundingMode === 'diff' ? '差额' : '定额'}补款 ${plan.amountStr} USD`;
        if (typeof store.createGeminiFunding === 'function') {
            await store.createGeminiFunding({
                funding_key: fundingKey,
                scope,
                order_no: orderNo,
                plan_type: planType,
                card_id: currentCard.card_id,
                funding_mode: target.fundingMode,
                amount: plan.amountStr,
                target_balance: target.targetDecimal,
                balance_before: money.cents(balanceUnits),
                message: fundingNote
            });
        }
        audit({
            jobKey,
            source: 'gemini',
            event: 'gemini_funding_started',
            text: `${fundingNote} -> 卡 ${currentCard.card_id}`,
            data: { order_no: orderNo, card_id: currentCard.card_id, funding_key: fundingKey, funding_mode: target.fundingMode, amount: plan.amountStr, raw_shortfall: plan.rawShortfallStr || null, raised_to_min: Boolean(plan.raisedToMin), target_balance: target.targetDecimal }
        });

        // 3. Submit rechargeCard with idempotency key.
        const recharge = await api.request(
            { ...orbitCfg, auditJobKey: jobKey },
            'rechargeCard',
            { card_id: Number(currentCard.card_id), amount: plan.amountStr },
            fundingKey
        );
        if (!recharge.success || recharge.status !== 200) {
            const rawMsg = recharge.error || 'Orbitcard 卡片补款请求失败';
            const msg = Number(recharge.code) === 50009
                ? `Orbitcard 拒绝补款 ${plan.amountStr} USD（错误码 50009，可能低于卡台单次最低充值限额，请在「Gemini · 上游配置」调高单次最低补款下限）`
                : rawMsg;
            if (rechargeDefinitelyRejected(recharge)) {
                if (typeof store.updateGeminiFunding === 'function') {
                    await store.updateGeminiFunding(fundingKey, { state: 'failed', message: msg });
                }
                throw new GeminiFundingError(msg, 'ORBITCARD_RECHARGE_FAILED');
            }
            const unknownMsg = `补款请求结果未知（${msg}），保留卡片占用，等待核对原补款`;
            if (typeof store.updateGeminiFunding === 'function') {
                await store.updateGeminiFunding(fundingKey, { state: 'unknown', message: unknownMsg.slice(0, 255) });
            }
            throw new GeminiFundingError(unknownMsg, 'GEMINI_FUNDING_UNKNOWN', { unresolved: true });
        }

        let providerOrderNo = typeof recharge.data?.order_no === 'string' ? recharge.data.order_no : '';
        let providerStatus = String(recharge.data?.status || '').toLowerCase();
        let completed = recharge.data?.completed == null || recharge.data.completed === true;

        if (typeof store.updateGeminiFunding === 'function') {
            await store.updateGeminiFunding(fundingKey, {
                state: 'pending',
                order_no_provider: providerOrderNo,
                provider_status: providerStatus || 'pending',
                message: '已提交补款，正在确认到账余额'
            });
        }

        // 4. Confirm recharge completion and verify card balance reached targetUnits.
        try {
            let latestCard = currentCard;
            for (let attempt = 0; attempt < maxConfirmPolls; attempt++) {
                if (['failed', 'refunded'].includes(providerStatus) && completed) {
                    if (typeof store.updateGeminiFunding === 'function') {
                        await store.updateGeminiFunding(fundingKey, { state: 'failed', provider_status: providerStatus, message: 'Orbitcard 返回补款失败' });
                    }
                    throw new GeminiFundingError('Orbitcard 返回卡片补款失败，请检查卡台资金流水', 'ORBITCARD_RECHARGE_FAILED');
                }

                if (providerStatus === 'success' && completed) {
                    latestCard = await cardsApi.cardDetail(orbitCfg, currentCard.card_id);
                    if (latestCard.balance_amount != null && money.units(latestCard.balance_amount) >= target.targetUnits) {
                        if (typeof store.cardMethods === 'function') {
                            await store.cardMethods(orbitCfg.base_url).syncCards([latestCard]).catch(() => {});
                        }
                        if (typeof store.updateGeminiFunding === 'function') {
                            await store.updateGeminiFunding(fundingKey, {
                                state: 'ready',
                                order_no_provider: providerOrderNo,
                                provider_status: 'success',
                                balance_after: money.cents(money.units(latestCard.balance_amount)),
                                message: 'Gemini 独立补款已到账并校验通过'
                            });
                        }
                        audit({
                            jobKey,
                            source: 'gemini',
                            event: 'gemini_funding_ready',
                            text: `Gemini 补款到账：卡 ${currentCard.card_id} 余额 ${latestCard.balance_amount} USD`,
                            data: { order_no: orderNo, card_id: currentCard.card_id, funding_key: fundingKey, balance_after: latestCard.balance_amount }
                        });
                        return {
                            funded: true,
                            fundingMode: target.fundingMode,
                            fundingKey,
                            providerOrderNo,
                            amount: plan.amountStr,
                            targetBalance: target.targetDecimal,
                            card: latestCard
                        };
                    }
                }

                if (attempt < maxConfirmPolls - 1) {
                    await sleep(pollDelayMs);
                    if (providerOrderNo && (PENDING_STATUSES.has(providerStatus) || !completed)) {
                        const flowRes = await queryRechargeFlow(orbitCfg, currentCard.card_id, providerOrderNo, jobKey);
                        if (flowRes.ok && flowRes.row) {
                            providerStatus = String(flowRes.row.status || providerStatus).toLowerCase();
                            completed = flowRes.row.completed == null || flowRes.row.completed === true;
                        }
                    } else {
                        latestCard = await cardsApi.cardDetail(orbitCfg, currentCard.card_id);
                        if (latestCard.balance_amount != null && money.units(latestCard.balance_amount) >= target.targetUnits) {
                            providerStatus = 'success';
                            completed = true;
                        }
                    }
                }
            }
        } catch (error) {
            if (error instanceof GeminiFundingError) throw error;
            // The recharge was already sent: a read failure here does not prove anything.
            if (typeof store.updateGeminiFunding === 'function') {
                await store.updateGeminiFunding(fundingKey, { state: 'unknown', message: '补款已提交，核对到账时出错，保留卡片等待后台核对' }).catch(() => {});
            }
            throw new GeminiFundingError('补款已提交但核对到账时出错，已保留卡片占用等待核对', 'GEMINI_FUNDING_UNKNOWN', { unresolved: true });
        }

        const timeoutMsg = '补款已提交但余额尚未同步到位，已停止重复补款，请稍后核对卡台余额';
        if (typeof store.updateGeminiFunding === 'function') {
            await store.updateGeminiFunding(fundingKey, { state: 'unknown', provider_status: providerStatus || 'pending', message: timeoutMsg });
        }
        throw new GeminiFundingError(timeoutMsg, 'GEMINI_FUNDING_TIMEOUT', { unresolved: true });
    }

    // Read-only check of an unresolved Gemini funding. Never re-sends rechargeCard.
    // Returns 'ready', 'failed' or 'unknown' (no provider order number, or still processing).
    async function reconcileFunding(orbitCfg, funding) {
        if (!funding || !UNRESOLVED_FUNDING_STATES.includes(funding.state)) return { state: funding?.state || 'unknown' };
        const providerOrderNo = String(funding.order_no_provider || '');
        if (!providerOrderNo) return { state: 'unknown' };
        const jobKey = funding.funding_key;
        const flow = await queryRechargeFlow(orbitCfg, funding.card_id, providerOrderNo, jobKey);
        if (!flow.ok || !flow.row) return { state: 'unknown' };
        const status = String(flow.row.status || '').toLowerCase();
        const completed = flow.row.completed == null || flow.row.completed === true;
        if (!completed || PENDING_STATUSES.has(status)) return { state: 'unknown' };
        if (status === 'success') {
            await store.updateGeminiFunding?.(funding.funding_key, { state: 'ready', provider_status: 'success', message: '后台核对：原补款已到账' });
            return { state: 'ready' };
        }
        if (['failed', 'refunded'].includes(status)) {
            await store.updateGeminiFunding?.(funding.funding_key, { state: 'failed', provider_status: status, message: '后台核对：原补款失败' });
            return { state: 'failed' };
        }
        return { state: 'unknown' };
    }

    return { ensureCardFunded, reconcileFunding, computeGeminiTarget, computeTopupPlan, ceilCents };
}

module.exports = {
    createGeminiFundingService,
    GeminiFundingError,
    computeGeminiTarget,
    computeTopupPlan,
    ceilCents,
    rechargeDefinitelyRejected,
    UNRESOLVED_FUNDING_STATES
};
