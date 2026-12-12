'use strict';

const money = require('../orbitcard/orbitcard-money');
const poolPolicy = require('../orbitcard/orbitcard-pool');
const { cardScope } = require('../orbitcard/orbitcard-card-policy');
const { generateBillingAddress } = require('./gemini-address');
const { computeGeminiTarget, GeminiFundingError } = require('./gemini-funding-service');

// Shared card pool bridge for Gemini orders:
// 1. Acquires the SAME MySQL allocation lock & orbitcard_managed_cards table as ChatGPT
//    so ChatGPT + Gemini strictly share the 3-successful-orders cap and concurrency lock.
// 2. Runs Gemini's INDEPENDENT funding strategy (diff / fixed / none).
// 3. Fetches plaintext PAN/exp/CVV via single-card cardDetail(reveal_sensitive: true)
//    strictly in memory right before submitting to gemini.vpss.eu.cc.
const ALLOCATION_BUSY_ATTEMPTS = 3;
const ALLOCATION_BUSY_DELAY_MS = 2000;

function createGeminiCardBridge({ store, cardsApi, fundingService, audit = () => {},
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    function buildUpstreamCardPayload(sensitive, countryCode) {
        const fallback = generateBillingAddress(countryCode);
        const billing = sensitive.billing && typeof sensitive.billing === 'object' ? sensitive.billing : {};
        const cardCountry = String(countryCode || billing.country || fallback.country || 'JP').toUpperCase();
        const address2 = String(billing.address2 || billing.address_line_two || billing.addressLine2 || billing.line2 || '').trim().slice(0, 160);
        const phone = String(billing.phone || fallback.phone || '').trim().slice(0, 32);
        return {
            number: sensitive.number,
            exp: sensitive.exp,
            cvv: sensitive.cvv,
            holder: (sensitive.holder || fallback.holder).slice(0, 80),
            country: cardCountry,
            address1: String(billing.address1 || billing.address_line_one || billing.addressLine1 || billing.street || billing.line1 || fallback.address1).slice(0, 160),
            ...(address2 ? { address2 } : {}),
            city: String(billing.city || fallback.city).slice(0, 80),
            region: String(billing.region || billing.state || billing.province || fallback.region).slice(0, 64),
            postal: String(billing.postal || billing.postal_code || billing.post_code || billing.postCode || billing.zip || billing.zip_code || fallback.postal).slice(0, 24),
            ...(phone ? { phone } : {})
        };
    }

    async function syncLiveCardsIfPossible(orbitCfg, locked, jobKey) {
        const listed = await cardsApi.listCards({ ...orbitCfg, auditJobKey: jobKey });
        const activeIds = listed.filter(c => c.provider_status === 'ACTIVE').map(c => c.card_id);
        let detailed = [];
        if (activeIds.length) {
            detailed = await cardsApi.cardDetailsInBatches({ ...orbitCfg, auditJobKey: jobKey }, activeIds, { allowPartial: true });
        }
        const byId = new Map(listed.map(c => [c.card_id, c]));
        for (const item of detailed) byId.set(item.card_id, { ...byId.get(item.card_id), ...item });
        const merged = [...byId.values()];
        if (merged.length) await locked.syncCards(merged);
        await locked.disableExhaustedCards();
        return byId;
    }

    function rankCandidates(managedCards, liveMap, { excludeSet, targetUnits, fundingMode }) {
        const eligible = [];
        for (const row of managedCards) {
            const id = Number(row.card_id);
            if (excludeSet.has(id)) continue;
            if (row.active_job) continue;
            if (!poolPolicy.eligible(row)) continue;
            const live = liveMap.get(id);
            const status = String(live?.provider_status || row.provider_status || '').toUpperCase();
            const currency = String(live?.currency || row.currency || '').toUpperCase();
            const rawBal = live?.balance_amount ?? (row.balance != null ? String(row.balance) : null);
            if (status !== 'ACTIVE' || currency !== 'USD' || rawBal == null) continue;
            let balUnits;
            try { balUnits = money.units(rawBal); } catch (_) { continue; }
            const hasEnough = balUnits >= targetUnits;
            if (!hasEnough && fundingMode === 'none') continue;
            eligible.push({
                card_id: id,
                last4: live?.last4 || row.last4 || '',
                provider_status: status,
                currency,
                balance_amount: rawBal,
                balUnits,
                hasEnough,
                successCount: Number(row.successful_order_count || 0)
            });
        }
        // Prefer cards that already meet target balance (zero top-up needed);
        // within each tier reuse higher-count cards first (matching Pay-gpt-Orbit pool policy).
        eligible.sort((a, b) => {
            if (a.hasEnough !== b.hasEnough) return a.hasEnough ? -1 : 1;
            if (a.successCount !== b.successCount) return b.successCount - a.successCount;
            if (a.hasEnough) return a.balUnits < b.balUnits ? -1 : a.balUnits > b.balUnits ? 1 : a.card_id - b.card_id;
            return a.balUnits > b.balUnits ? -1 : a.balUnits < b.balUnits ? 1 : a.card_id - b.card_id;
        });
        return eligible;
    }

    async function allocateAndPrepareCard({ orderNo, attemptNo = 1, planType, countryCode, excludeCardIds = [], geminiCfg }) {
        const orbitCfg = await store.getGptApiConfig();
        if (!orbitCfg?.api_key) {
            throw new GeminiFundingError('尚未配置 Orbitcard API Key，无法自动分配支付卡', 'ORBITCARD_NOT_CONFIGURED');
        }
        const target = computeGeminiTarget(geminiCfg, planType);
        const scope = cardScope(orbitCfg.base_url);
        const jobKey = `gem-${orderNo}-${attemptNo}`;
        const excludeSet = new Set((Array.isArray(excludeCardIds) ? excludeCardIds : []).map(Number).filter(Number.isFinite));

        // Phase 1: Acquire shared card allocation lock, sync live cards, pick & reserve one card.
        // ChatGPT holds the same allocation lock while it syncs and reserves. Wait a
        // little instead of failing the order (and refunding its CDK) on a busy lock.
        const withAllocationLock = async fn => {
            for (let attempt = 1; ; attempt++) {
                try { return await store.withCardAllocationLock(orbitCfg.base_url, fn); }
                catch (error) {
                    if (error?.code !== 'CARD_ALLOCATION_BUSY' || attempt >= ALLOCATION_BUSY_ATTEMPTS) throw error;
                    await sleep(ALLOCATION_BUSY_DELAY_MS);
                }
            }
        };
        const reserved = await withAllocationLock(async locked => {
            const liveMap = await syncLiveCardsIfPossible(orbitCfg, locked, jobKey);
            const managed = await locked.listCards();
            const candidates = rankCandidates(managed, liveMap, {
                excludeSet,
                targetUnits: target.targetUnits,
                fundingMode: target.fundingMode
            });
            for (const candidate of candidates) {
                const lockedCard = await locked.reserveCardForExternal(candidate.card_id, jobKey, planType, [...excludeSet]);
                if (lockedCard) {
                    return {
                        ...candidate,
                        balance_amount: candidate.balance_amount
                    };
                }
            }
            return null;
        });

        if (!reserved) {
            const reason = target.fundingMode === 'none'
                ? `卡池暂无可用且余额 >= ${target.targetDecimal} USD 的未满额卡片（当前 Gemini 策略为仅校验不补款）`
                : 'Orbitcard 共享卡池暂无可用卡片（可能已全部达到 3 次成功上限或正在被其他订单占用）';
            throw new GeminiFundingError(reason, 'NO_ELIGIBLE_CARD');
        }

        // Phase 2: Outside allocation lock, verify cards:sensitive permission & read plaintext card
        // details in memory FIRST, then run independent Gemini funding only after card data is obtained.
        try {
            const sensitiveDetail = await cardsApi.cardDetailSensitive({ ...orbitCfg, auditJobKey: jobKey }, reserved.card_id);
            if (sensitiveDetail.provider_status !== 'ACTIVE') {
                throw new GeminiFundingError('卡片状态已变更为不可用，停止提交支付', 'GEMINI_CARD_INACTIVE');
            }
            const cardPayload = buildUpstreamCardPayload(sensitiveDetail.sensitive, countryCode);
            const cardForFunding = {
                ...reserved,
                last4: sensitiveDetail.last4 || reserved.last4 || '',
                provider_status: sensitiveDetail.provider_status,
                balance_amount: sensitiveDetail.balance_amount ?? reserved.balance_amount
            };
            const funding = await fundingService.ensureCardFunded({
                orbitCfg,
                geminiCfg,
                orderNo,
                jobKey,
                planType,
                card: cardForFunding
            });
            audit({
                jobKey,
                source: 'gemini',
                event: 'gemini_card_prepared',
                text: `Gemini 订单 ${orderNo} 已分配共享卡 ${reserved.card_id}（****${sensitiveDetail.last4 || reserved.last4}）`,
                data: {
                    order_no: orderNo,
                    card_id: reserved.card_id,
                    last4: sensitiveDetail.last4 || reserved.last4 || '',
                    funding_mode: funding.fundingMode,
                    funded: funding.funded,
                    funding_amount: funding.amount
                }
            });
            return {
                scope,
                jobKey,
                cardId: Number(reserved.card_id),
                last4: sensitiveDetail.last4 || reserved.last4 || '',
                fundingMode: funding.fundingMode,
                fundingKey: funding.fundingKey,
                fundingAmount: funding.amount,
                funded: funding.funded,
                cardPayload
            };
        } catch (error) {
            if (error?.unresolved) {
                // A recharge may still land on this card. Keep the reservation so neither
                // ChatGPT nor another Gemini order can pick it until the funding is reconciled.
                error.cardJobKey = jobKey;
                error.cardId = Number(reserved.card_id);
                error.cardLast4 = reserved.last4 || '';
                error.scope = scope;
                throw error;
            }
            // Release reservation cleanly if preparation/funding/sensitive-read failed BEFORE upstream submission.
            if (typeof store.settleExternalCardUse === 'function') {
                await store.settleExternalCardUse(jobKey, { outcome: 'released', disableCard: false }).catch(() => {});
            }
            throw error;
        }
    }

    return { allocateAndPrepareCard, buildUpstreamCardPayload, rankCandidates };
}

module.exports = { createGeminiCardBridge };
