'use strict';

// Presentation + admin API wiring for automatic plan price sync. No payment logic here.
(() => {
    const byId = id => document.getElementById(id);
    if (!byId('priceSyncSection') || typeof request !== 'function') return;

    const GEMINI_INPUTS = {
        gemini_plus: 'geminiPricePlus',
        gemini_plus_annual: 'geminiPricePlusAnnual',
        gemini_pro: 'geminiPricePro',
        gemini_pro_annual: 'geminiPriceProAnnual',
        gemini_ultra_5x: 'geminiPriceUltra5x',
        gemini_ultra_20x: 'geminiPriceUltra20x'
    };
    const GPT_LABELS = { go: 'GO', plus: 'Plus', plus_50off: 'Plus 半价', pro100: 'Pro 100', pro200: 'Pro 200', pro500: 'Pro 500' };
    const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const fmtTime = iso => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(); };

    function renderRows(snapshot) {
        const rows = [];
        for (const it of snapshot?.gpt?.items || []) {
            rows.push(`<tr><td>GPT</td><td>${esc(GPT_LABELS[it.planType] || it.name || it.planType)}</td><td>${esc(it.rawPrice ? `${it.rawPrice} USD（${it.source || ''}）` : '—')}</td><td>${esc(it.rawUsd || '—')}</td><td><strong>${esc(it.bufferedUsd || '—')}</strong></td><td>${esc(it.previousUsd || '—')}</td><td>${it.updated ? '已更新' : esc(it.reason || '未更新')}</td></tr>`);
        }
        for (const it of snapshot?.gemini?.items || []) {
            rows.push(`<tr><td>Gemini</td><td>${esc(it.name || it.planType)}</td><td>${esc(it.referencePrice || '—')}${it.fxRate ? `<br><small>汇率 ${esc(it.fxRate)} ${esc(it.currency)}/USD</small>` : ''}</td><td>${esc(it.rawUsd || '—')}</td><td><strong>${esc(it.bufferedUsd || '—')}</strong></td><td>${esc(it.previousUsd || '—')}</td><td>${it.updated ? '已更新' : esc(it.reason || '未更新')}</td></tr>`);
        }
        byId('priceSyncRows').innerHTML = rows.join('') || '<tr><td colspan="7">暂无同步记录</td></tr>';
    }

    function renderConfig(config = {}) {
        byId('priceSyncEnabled').checked = Boolean(config.enabled);
        byId('priceSyncMarkup').value = config.markup_pct ?? 5;
        byId('priceSyncInterval').value = config.interval_min ?? 360;
        const pill = byId('priceSyncState');
        pill.textContent = config.enabled ? `自动同步中 · +${config.markup_pct}%` : '自动同步已关闭';
        pill.className = `pill ${config.enabled ? 'success' : ''}`;
        const snap = config.snapshot;
        const parts = [];
        if (snap?.lastSyncedAt) {
            parts.push(`上次同步：${fmtTime(snap.lastSyncedAt)}（${snap.lastTrigger === 'scheduled' ? '定时' : '手动'}，+${snap.markupPct}%）`);
            if (snap.gpt?.message) parts.push(`GPT：${snap.gpt.message}`);
            if (snap.gemini?.message) parts.push(`Gemini：${snap.gemini.message}`);
        } else {
            parts.push('尚未同步，开启后将自动运行；也可点击“立即同步全部价格”。');
        }
        byId('priceSyncSummary').textContent = parts.join('　|　');
        renderRows(snap);
    }

    function applyPricesToForms(result) {
        for (const [plan, price] of Object.entries(result?.orbitcard_plan_prices || {})) {
            const el = byId(`planPrice_${plan}`);
            if (el && price) el.value = price;
        }
        for (const [plan, price] of Object.entries(result?.gemini_plan_prices || {})) {
            const el = byId(GEMINI_INPUTS[plan] || '');
            if (el && price) el.value = price;
        }
    }

    async function load() {
        try {
            const res = await request('/api/admin/price-sync');
            renderConfig(res.config);
        } catch (error) {
            byId('priceSyncState').textContent = '读取失败';
            byId('priceSyncSummary').textContent = error.message;
        }
    }

    function collect() {
        return {
            enabled: byId('priceSyncEnabled').checked,
            markup_pct: byId('priceSyncMarkup').value.trim() || '5',
            interval_min: byId('priceSyncInterval').value.trim() || '360'
        };
    }

    byId('priceSyncSave').addEventListener('click', async () => {
        const btn = byId('priceSyncSave');
        btn.disabled = true;
        try {
            const res = await request('/api/admin/price-sync/config', collect());
            renderConfig(res.config);
            notice(res.message || '已保存', 'success');
        } catch (error) { notice(error.message, 'error'); }
        finally { btn.disabled = false; }
    });

    byId('priceSyncRun').addEventListener('click', async () => {
        const btn = byId('priceSyncRun');
        btn.disabled = true;
        btn.textContent = '同步中…';
        try {
            const settings = collect();
            await request('/api/admin/price-sync/config', settings);
            const res = await request('/api/admin/price-sync/run', { target: 'all' });
            renderConfig(res.settings);
            applyPricesToForms(res);
            notice(`价格同步完成：GPT ${res.gpt?.ok ? `${res.gpt.updatedCount} 项` : (res.gpt?.message || '未执行')}；Gemini ${res.gemini?.ok ? `${res.gemini.updatedCount} 项` : (res.gemini?.message || '未执行')}`, res.ok ? 'success' : 'error');
        } catch (error) { notice(error.message, 'error'); }
        finally { btn.disabled = false; btn.textContent = '立即同步全部价格'; }
    });

    load();
})();
