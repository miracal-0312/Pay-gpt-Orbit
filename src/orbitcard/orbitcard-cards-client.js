'use strict';
const { CardPreparationError, CardDataError } = require('./orbitcard-card-policy');

// API shapes and funding strategy adapted from jiangdengke/KC-PAY-GPT
// orbitcard-client.js (MIT, Copyright (c) 2026 KC). No sensitive card details needed.
const api = require('./orbitcard-client');
const money = require('./orbitcard-money');

function nonnegativeInteger(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
function positiveId(value) { const n = nonnegativeInteger(value); return n > 0 ? n : null; }
function requestFailure(result, fallback) {
    const message = result.status === 429
        ? `Orbitcard 请求频率受限，请稍后重试（约 ${Math.ceil((result.retryAfterMs || 5000) / 1000)} 秒）`
        : [401, 403].includes(result.status) ? 'Orbitcard 密钥、出口 IP 或接口权限不足，请联系管理员检查配置' : fallback;
    return Object.assign(new CardPreparationError(message), { status: result.status, retryAfterMs: result.retryAfterMs,
        transient: result.status == null || result.status === 429 || result.status >= 500 });
}
function normalizeCard(row = {}) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) row = {};
    const source = row.card && typeof row.card === 'object' && !Array.isArray(row.card) ? { ...row, ...row.card } : row;
    const values = [source.available_amount, source.availableAmount, source.available_balance, source.availableBalance,
        source.card_balance, source.cardBalance, source.current_balance, source.currentBalance, source.balance,
        source.remaining_balance, source.remainingBalance, source.balance_info?.available_balance,
        source.balance_info?.balance, source.funds?.available_balance, source.funds?.balance];
    const rawBalance = values.find(value => (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)
        || typeof value === 'number') && Number.isFinite(Number(value)));
    const last4 = String(source.last4 || source.card_last4 || source.cardLast4 || source.masked_card_number
        || source.card_number_masked || source.card_number || source.cardNumber || '').slice(-4);
    // V1 save cards expose available_amount in USD without a currency field.
    // Restrict this compatibility default to that shape; explicit currencies win.
    const currency = source.currency || source.balance_currency || source.balanceCurrency || source.balance_info?.currency;
    const saveUsd = source.card_type === 'save' && source.available_amount != null && source.product_code;
    return { card_id: positiveId(source.card_id ?? source.cardId ?? source.id),
        provider_status: String(source.status || source.card_status || '').trim().toUpperCase(),
        product_code: String(source.product_code || source.productCode || '').trim().slice(0, 128),
        bin: String(source.bin || source.card_bin || source.cardBin || '').replace(/\D/g, '').slice(0, 8),
        last4: /^\d{4}$/.test(last4) ? last4 : '',
        balance: rawBalance === undefined ? null : Number(rawBalance), balance_amount: rawBalance === undefined ? null : String(rawBalance),
        currency: String(currency || (saveUsd ? 'USD' : '')).trim().toUpperCase().slice(0, 8) };
}

function detailRows(data) {
    if (Array.isArray(data)) return data;
    for (const key of ['list', 'items', 'cards']) if (Array.isArray(data?.[key])) return data[key];
    return null;
}

// Batch item success is independent of the outer HTTP/code success. Never use
// an item's position or its wrapper status as evidence of a usable payment card.
function detailItem(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new CardDataError('卡片详情条目格式无效');
    if (Object.hasOwn(row, 'success') && typeof row.success !== 'boolean') throw new CardDataError('卡片详情条目成功标记无效');
    if (row.success === false) return { card: normalizeCard({ card_id: row.card_id ?? row.cardId }), failed: true };
    if (Object.hasOwn(row, 'data')) {
        if (!row.data || typeof row.data !== 'object' || Array.isArray(row.data)) throw new CardDataError('卡片详情条目缺少有效 data');
        const card = normalizeCard(row.data), outerId = row.card_id ?? row.cardId;
        if (outerId != null && (!positiveId(outerId) || card.card_id && card.card_id !== positiveId(outerId))) {
            throw new CardDataError('卡片详情条目内外卡 ID 不一致');
        }
        card.card_id ||= positiveId(outerId);
        return { card, failed: false };
    }
    return { card: normalizeCard(row), failed: false };
}

async function listCards(cfg) {
    const cards = new Map();
    const pageSize = 100;
    let expectedTotal;
    for (let page = 1; page <= 100; page++) {
        const result = await api.request(cfg, 'getCardList', { page, page_size: pageSize });
        if (!result.success) throw requestFailure(result, '卡片列表读取失败，已停止选卡');
        const data = result.data;
        const rows = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.cards) ? data.cards : null;
        if (!rows) throw new CardPreparationError('卡片列表响应格式无效，已停止选卡');
        if (rows.length > pageSize || data?.page != null && nonnegativeInteger(data.page) !== page
            || data?.page_size != null && nonnegativeInteger(data.page_size) !== pageSize) {
            throw new CardPreparationError('卡片列表分页参数不一致，已停止卡池维护');
        }
        const total = data?.total == null ? null : nonnegativeInteger(data.total);
        if (data?.total != null && (total === null || total > 100 * pageSize)) {
            throw new CardPreparationError('卡片列表总数无效，已停止选卡');
        }
        if (page === 1) expectedTotal = total;
        else if (total !== expectedTotal) throw new CardPreparationError('卡片列表分页总数变化，请重新同步后维护卡池');
        for (const row of rows) {
            const card = normalizeCard(row);
            if (!card.card_id) throw new CardPreparationError('卡片列表包含无效卡 ID');
            if (cards.has(card.card_id)) throw new CardPreparationError('卡片列表包含重复卡 ID，请重新同步后维护卡池');
            cards.set(card.card_id, card);
        }
        if (total !== null && (!Number.isSafeInteger(total) || total < cards.size)) {
            throw new CardPreparationError('卡片列表总数无效，已停止选卡');
        }
        if (!rows.length) {
            if (Number.isFinite(total) && cards.size < total) throw new CardPreparationError('卡片列表缺页，已停止选卡');
            return [...cards.values()];
        }
        if (Number.isFinite(total) ? cards.size >= total : rows.length < pageSize) return [...cards.values()];
    }
    throw new CardPreparationError('卡片分页超过上限，已停止选卡');
}

async function cardDetail(cfg, cardId) {
    const id = positiveId(cardId);
    if (!id) throw new CardPreparationError('无效的平台卡 ID');
    const result = await api.request(cfg, 'cardDetail', { card_id: id, reveal_sensitive: false });
    if (!result.success) throw requestFailure(result, '卡片详情读取失败，已停止选卡');
    const { card, failed } = detailItem(result.data || {});
    if (failed) throw new CardDataError('卡片详情查询失败，不能使用旧记录付款');
    if (card.card_id && card.card_id !== id) throw new CardDataError('卡片详情归属不一致');
    if (!card.provider_status) throw new CardDataError('卡片详情缺少状态');
    return { ...card, card_id: id };
}

async function cardDetails(cfg, cardIds, { allowPartial = false } = {}) {
    if (!Array.isArray(cardIds) || cardIds.length<1 || cardIds.length>20
        || cardIds.some(id => positiveId(id)!==Number(id)) || new Set(cardIds.map(Number)).size!==cardIds.length) {
        throw new CardPreparationError('批量卡片详情 ID 无效');
    }
    if(cardIds.length===1) return [await cardDetail(cfg,cardIds[0])];
    const result=await api.request(cfg,'cardDetail',{card_ids:cardIds.map(Number),reveal_sensitive:false});
    if(!result.success) throw requestFailure(result, '批量卡片详情读取失败，已停止选卡');
    const rows=detailRows(result.data);
    if(!rows) throw new CardDataError('批量卡片详情响应缺少数组/list/items/cards，请检查 cardDetail 响应结构日志');
    if(rows.length>cardIds.length || (!allowPartial && rows.length!==cardIds.length))
        throw new CardDataError(`批量卡片详情数量异常：请求 ${cardIds.length} 张，返回 ${rows.length} 项，已停止选卡`);
    const expected=new Set(cardIds.map(Number)),seen=new Set(),cards=[];
    for(const row of rows) {
        const { card, failed }=detailItem(row);
        if(!card.card_id || !expected.has(card.card_id) || seen.has(card.card_id)) {
            throw new CardDataError('批量卡片详情归属无效或重复，已停止选卡');
        }
        seen.add(card.card_id);
        if (failed || !card.provider_status) {
            if (allowPartial) continue;
            throw new CardDataError(`卡片 ${card.card_id} 详情查询失败或缺少状态，已停止选卡`);
        }
        cards.push(card);
    }
    return cards;
}

async function cardDetailsInBatches(cfg,cardIds,options) {
    const cards=[];
    for(let offset=0;offset<cardIds.length;offset+=20) cards.push(...await cardDetails(cfg,cardIds.slice(offset,offset+20),options));
    return cards;
}

function productAmount(value) {
    try { return money.decimal(money.units(value)); } catch { return null; }
}
function normalizeProducts(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.list)) {
        throw new CardPreparationError('产品目录响应缺少 data.list，已停止开卡');
    }
    const seen = new Set();
    return data.list.map(row => {
        if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.product_code !== 'string') {
            throw new CardPreparationError('产品目录条目缺少有效 product_code，已停止开卡');
        }
        const code = row.product_code.trim();
        if (!code || code.length > 128 || /[\x00-\x1f\x7f]/.test(code)) {
            throw new CardPreparationError('产品目录包含无效产品码，已停止开卡');
        }
        if (seen.has(code)) throw new CardPreparationError('产品目录包含重复产品码，无法确认库存和最低金额');
        seen.add(code);
        return { product_code: code,
            bin: String(row.bin || '').replace(/\D/g, '').slice(0, 8),
            ...Object.fromEntries(['card_type','network','media','issuing_area'].map(key => [key,String(row[key] || '').slice(0,64)])),
            min_initial_amount: productAmount(row.min_initial_amount),
            min_retained_balance: productAmount(row.min_retained_balance),
            remaining: nonnegativeInteger(row.remaining_open_card_num),
            inventory_mode: String(row.open_card_inventory_mode || '') };
    });
}

async function products(cfg) {
    const result = await api.request(cfg, 'getProductCode');
    if (!result.success) throw requestFailure(result, '开卡产品目录读取失败');
    const rows = normalizeProducts(result.data);
    if (!rows.length) throw new CardPreparationError('产品目录为空或格式无效');
    return rows;
}

function openingSelection(product) {
    if (!product || typeof product.product_code!=='string' || !product.product_code.trim() || product.product_code.length>128 || /[\x00-\x1f]/.test(product.product_code)) return null;
    if (product.remaining == null && product.inventory_mode !== 'provider_validated') return null;
    if (product.remaining != null && !Number.isSafeInteger(product.remaining)) return null;
    if (product.remaining != null && product.remaining <= 0 && product.inventory_mode !== 'provider_validated') return null;
    try {
        if (money.units(product.min_initial_amount) > money.units('20')) return null;
        money.units(product.min_retained_balance);
    } catch { return null; }
    const amount = 20;
    return { product_code: product.product_code,
        amount: amount.toFixed(2), min_retained_balance: product.min_retained_balance };
}
function chooseOpeningProduct(rows, cfg = {}, previousProductCode = '') {
    const codes = cfg.orbitcard_product_codes ?? (cfg.orbitcard_product_code ? [cfg.orbitcard_product_code] : []);
    const bins = cfg.orbitcard_bins || [];
    const candidates = rows.filter(row => (!codes.length || codes.includes(row.product_code))
            && (!bins.length || bins.includes(row.bin)))
        .map(openingSelection).filter(Boolean).sort((a, b) => a.product_code.localeCompare(b.product_code));
    const previousIndex = candidates.findIndex(product => product.product_code === previousProductCode);
    const selected = candidates[(previousIndex + 1) % candidates.length];
    if (!selected) throw new CardPreparationError('没有符合条件的开卡产品，请检查库存及产品最低首充是否不高于 20 USD');
    if (cfg.orbitcard_max_initial_amount && Number(selected.amount) > Number(cfg.orbitcard_max_initial_amount)) throw new CardPreparationError('所需首充超过后台设置的单卡金额上限');
    return selected;
}
function createCardBody(selected) {
    if (!selected || typeof selected.product_code!=='string' || !selected.product_code.trim() || selected.product_code.length>128
        || /[\x00-\x1f]/.test(selected.product_code) || selected.amount!=='20.00') throw new CardPreparationError('开卡参数无效：需要实时产品码和固定 20.00 USD 首充');
    // Open API rejects unknown fields. Plan, region, BIN and card details are not createCard parameters.
    return {product_code:selected.product_code,amount:'20.00',quantity:1};
}

function issueResult(data) {
    const source = data && typeof data === 'object' ? data : {};
    const fees = {};
    for (const key of ['initial_amount','open_card_fee','recharge_fee','total_fee_amount','total_debit_amount']) {
        if (typeof source[key] === 'string' && /^\d+(?:\.\d+)?$/.test(source[key]) && source[key].length <= 64) fees[key] = source[key];
    }
    return { card_id: typeof source.card_id === 'number' ? positiveId(source.card_id) : null,
        order_no: typeof source.order_no === 'string' ? source.order_no.slice(0, 128) : '',
        status: typeof source.status === 'string' ? source.status.slice(0, 32) : '',
        completed: typeof source.completed === 'boolean' ? source.completed : source.completed == null ? undefined : false,
        product_code: typeof source.product_code === 'string' ? source.product_code : '', fees,
        retryAfterMs: Number.isFinite(Number(source.retry_after_seconds)) ? Math.max(0, Number(source.retry_after_seconds) * 1000) : 0 };
}

function extractSensitiveFields(row = {}) {
    const wrapped = row?.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : row;
    const source = wrapped?.card && typeof wrapped.card === 'object' && !Array.isArray(wrapped.card)
        ? { ...wrapped, ...wrapped.card }
        : (wrapped || {});
    const numberCandidates = [
        source.card_number, source.cardNumber, source.pan, source.card_pan, source.number, source.full_card_number
    ];
    let number = '';
    for (const candidate of numberCandidates) {
        const digits = String(candidate || '').replace(/\D/g, '');
        if (digits.length >= 13 && digits.length <= 19) { number = digits; break; }
    }
    const cvvCandidates = [
        source.cvv, source.cvc, source.cvv2, source.security_code, source.securityCode, source.card_cvv
    ];
    let cvv = '';
    for (const candidate of cvvCandidates) {
        const digits = String(candidate || '').replace(/\D/g, '');
        if (digits.length >= 3 && digits.length <= 4) { cvv = digits; break; }
    }
    let exp = '';
    const monthRaw = source.expiry_month ?? source.exp_month ?? source.expire_month ?? source.expiration_month ?? source.expMonth ?? source.month;
    const yearRaw = source.expiry_year ?? source.exp_year ?? source.expire_year ?? source.expiration_year ?? source.expYear ?? source.year;
    if (monthRaw != null && yearRaw != null && String(monthRaw).trim() && String(yearRaw).trim()) {
        const mm = String(monthRaw).replace(/\D/g, '').padStart(2, '0').slice(-2);
        const yy = String(yearRaw).replace(/\D/g, '').slice(-2);
        if (/^(?:0[1-9]|1[0-2])$/.test(mm) && /^\d{2}$/.test(yy)) exp = `${mm}/${yy}`;
    }
    if (!exp) {
        const expCandidates = [
            source.expire, source.expiry, source.exp, source.expire_date, source.expiration_date, source.expiry_date, source.valid_thru, source.expDate
        ];
        for (const candidate of expCandidates) {
            const text = String(candidate || '').trim();
            if (!text) continue;
            const m1 = text.match(/^(\d{1,2})\s*[\/\-]\s*(\d{2,4})$/);
            if (m1) {
                const mm = m1[1].padStart(2, '0');
                const yy = m1[2].slice(-2);
                if (/^(?:0[1-9]|1[0-2])$/.test(mm)) { exp = `${mm}/${yy}`; break; }
            }
            const m2 = text.match(/^(\d{4})\s*[\/\-]\s*(\d{1,2})$/);
            if (m2) {
                const mm = m2[2].padStart(2, '0');
                const yy = m2[1].slice(-2);
                if (/^(?:0[1-9]|1[0-2])$/.test(mm)) { exp = `${mm}/${yy}`; break; }
            }
        }
    }
    const combinedName = [source.first_name ?? source.firstName, source.last_name ?? source.lastName]
        .map(v => String(v || '').trim()).filter(Boolean).join(' ');
    const holder = String(
        source.cardholder_name || source.cardholderName || source.holder_name || source.holder || source.name_on_card || combinedName || ''
    ).trim();
    const billing = source.billing_address && typeof source.billing_address === 'object' ? source.billing_address
        : source.billingAddress && typeof source.billingAddress === 'object' ? source.billingAddress
        : source.address && typeof source.address === 'object' ? source.address : null;
    return { number, exp, cvv, holder, billing };
}

// Transient in-memory sensitive read used exclusively for Gemini upstream checkout.
// Returned PAN/CVV must NEVER be written to MySQL, files, or logs.
async function cardDetailSensitive(cfg, cardId) {
    const id = positiveId(cardId);
    if (!id) throw new CardPreparationError('无效的平台卡 ID');
    const result = await api.request(cfg, 'cardDetail', { card_id: id, reveal_sensitive: true });
    if (!result.success) throw requestFailure(result, '卡片敏感信息读取失败，请确认 API Key 已开通 cards:sensitive 权限');
    const { card, failed } = detailItem(result.data || {});
    if (failed) throw new CardDataError('卡片敏感详情查询失败，无法使用该卡付款');
    if (card.card_id && card.card_id !== id) throw new CardDataError('卡片详情归属不一致');
    if (!card.provider_status) throw new CardDataError('卡片详情缺少状态');
    const sensitive = extractSensitiveFields(result.data || {});
    if (!sensitive.number || !sensitive.exp || !sensitive.cvv) {
        throw new CardDataError('卡台未返回完整明文卡号/有效期/CVV，请检查 cards:sensitive 权限');
    }
    return {
        ...card,
        card_id: id,
        last4: card.last4 || sensitive.number.slice(-4),
        sensitive
    };
}

module.exports = { normalizeCard, positiveId, listCards, cardDetail, cardDetailSensitive, cardDetails, cardDetailsInBatches, normalizeProducts, products,
    chooseOpeningProduct, createCardBody, issueResult };
