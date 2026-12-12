'use strict';

(() => {
    const byId = id => document.getElementById(id);
    if (!byId('geminiConfigForm')) return;

    let cachedCountries = [];
    let active3dsOrderNo = null;
    let active3dsTimer = null;
    let active3dsScreenshotVer = -1;

    function esc(value) {
        return typeof escapeHtml === 'function'
            ? escapeHtml(value)
            : String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    }

    function renderGeminiCountries(countries = []) {
        cachedCountries = Array.isArray(countries) ? countries : [];
        const tbody = byId('geminiCountryRows');
        if (!tbody) return;
        tbody.innerHTML = cachedCountries.map(c => `<tr>
            <td><input type="checkbox" data-gem-country-enabled="${esc(c.code)}"${c.enabled ? ' checked' : ''}></td>
            <td><strong>${esc(c.flag || '')} ${esc(c.name || c.code)}</strong> <code>${esc(c.code)}</code></td>
            <td>${esc(c.currency || '')}</td>
            <td><input type="text" data-gem-country-proxy="${esc(c.code)}" value="${esc(c.proxy || '')}" placeholder="留空使用默认代理"></td>
        </tr>`).join('') || '<tr><td colspan="4">暂无地区配置</td></tr>';
    }

    function renderGeminiConfig(cfg = {}) {
        byId('geminiEnabled').checked = Boolean(cfg.enabled);
        byId('geminiStatusPill').textContent = cfg.enabled ? '已开放兑换' : '已暂停兑换';
        byId('geminiStatusPill').className = `pill ${cfg.enabled ? 'success' : 'failed'}`;
        byId('geminiUpstreamUrl').value = cfg.upstream_url || 'https://gemini.vpss.eu.cc';
        byId('geminiUpstreamKey').value = '';
        byId('geminiKeyState').textContent = cfg.upstream_api_key_configured
            ? `已配置（${cfg.upstream_api_key_masked || '已加密'} · 来源：${cfg.upstream_api_key_source === 'database' ? '后台加密存储' : '环境变量'}，留空保持不变）`
            : '尚未配置上游 API Key';
        byId('geminiFundingMode').value = cfg.funding_mode || 'diff';
        byId('geminiFundingBuffer').value = cfg.funding_buffer_usd ?? '0.00';
        if (byId('geminiPricePlus')) byId('geminiPricePlus').value = cfg.plan_prices?.gemini_plus ?? '10.00';
        if (byId('geminiPricePlusAnnual')) byId('geminiPricePlusAnnual').value = cfg.plan_prices?.gemini_plus_annual ?? '100.00';
        byId('geminiPricePro').value = cfg.plan_prices?.gemini_pro ?? '20.00';
        if (byId('geminiPriceProAnnual')) byId('geminiPriceProAnnual').value = cfg.plan_prices?.gemini_pro_annual ?? '200.00';
        byId('geminiPriceUltra5x').value = cfg.plan_prices?.gemini_ultra_5x ?? '125.00';
        byId('geminiPriceUltra20x').value = cfg.plan_prices?.gemini_ultra_20x ?? '250.00';
        byId('geminiAutoRetry').checked = Boolean(cfg.auto_retry_on_card_fail);
        byId('geminiAutoRefund').checked = Boolean(cfg.auto_refund_cdk_on_fail);
        byId('geminiDefaultProxy').value = cfg.default_proxy || '';
        if (byId('geminiAllowedRegions')) {
            byId('geminiAllowedRegions').value = Array.isArray(cfg.allowed_regions) ? cfg.allowed_regions.join(',') : '';
        }
        if (byId('geminiRegionLockPolicy')) {
            byId('geminiRegionLockPolicy').value = cfg.region_lock_policy || 'confirm';
        }
        if (byId('geminiRegionConfirmTimeoutSec')) {
            byId('geminiRegionConfirmTimeoutSec').value = cfg.region_confirm_timeout_sec ?? 600;
        }
        if (byId('geminiAllowUserRegionConfirm')) {
            byId('geminiAllowUserRegionConfirm').checked = Boolean(cfg.allow_user_region_confirm);
        }
        const site = cfg.site_settings || {};
        byId('geminiSiteName').value = site.siteName || '';
        byId('geminiSiteSubtitle').value = site.siteSubtitle || '';
        byId('geminiAnnouncement').value = site.announcement || '';
        byId('geminiExtDownloadUrl').value = site.extensionDownloadUrl || '';
        byId('geminiSupportContact').value = site.supportContact || '';
        byId('geminiMaintenanceMode').checked = Boolean(site.maintenanceMode);
        byId('geminiMaintenanceMsg').value = site.maintenanceMessage || '';
        renderGeminiCountries(cfg.countries || []);
    }

    function collectGeminiConfigInput() {
        const countries = cachedCountries.map(c => {
            const enabledEl = document.querySelector(`[data-gem-country-enabled="${c.code}"]`);
            const proxyEl = document.querySelector(`[data-gem-country-proxy="${c.code}"]`);
            return {
                ...c,
                enabled: enabledEl ? enabledEl.checked : Boolean(c.enabled),
                proxy: proxyEl ? proxyEl.value.trim() : (c.proxy || '')
            };
        });
        const planPrices = {
            gemini_pro: byId('geminiPricePro').value.trim(),
            gemini_ultra_5x: byId('geminiPriceUltra5x').value.trim(),
            gemini_ultra_20x: byId('geminiPriceUltra20x').value.trim()
        };
        if (byId('geminiPricePlus')) planPrices.gemini_plus = byId('geminiPricePlus').value.trim();
        if (byId('geminiPricePlusAnnual')) planPrices.gemini_plus_annual = byId('geminiPricePlusAnnual').value.trim();
        if (byId('geminiPriceProAnnual')) planPrices.gemini_pro_annual = byId('geminiPriceProAnnual').value.trim();

        const payload = {
            enabled: byId('geminiEnabled').checked,
            upstream_url: byId('geminiUpstreamUrl').value.trim(),
            funding_mode: byId('geminiFundingMode').value,
            funding_buffer_usd: byId('geminiFundingBuffer').value.trim() || '0.00',
            plan_prices: planPrices,
            auto_retry_on_card_fail: byId('geminiAutoRetry').checked,
            auto_refund_cdk_on_fail: byId('geminiAutoRefund').checked,
            default_proxy: byId('geminiDefaultProxy').value.trim(),
            allowed_regions: byId('geminiAllowedRegions') ? byId('geminiAllowedRegions').value.trim() : '',
            ...(byId('geminiRegionLockPolicy') ? { region_lock_policy: byId('geminiRegionLockPolicy').value } : {}),
            ...(byId('geminiRegionConfirmTimeoutSec') ? { region_confirm_timeout_sec: Number(byId('geminiRegionConfirmTimeoutSec').value || 600) } : {}),
            ...(byId('geminiAllowUserRegionConfirm') ? { allow_user_region_confirm: byId('geminiAllowUserRegionConfirm').checked } : {}),
            site_settings: {
                siteName: byId('geminiSiteName').value.trim(),
                siteSubtitle: byId('geminiSiteSubtitle').value.trim(),
                announcement: byId('geminiAnnouncement').value.trim(),
                extensionDownloadUrl: byId('geminiExtDownloadUrl').value.trim(),
                supportContact: byId('geminiSupportContact').value.trim(),
                maintenanceMode: byId('geminiMaintenanceMode').checked,
                maintenanceMessage: byId('geminiMaintenanceMsg').value.trim()
            },
            countries
        };
        const rawKey = byId('geminiUpstreamKey').value.trim();
        if (rawKey) payload.upstream_api_key = rawKey;
        return payload;
    }

    function renderGeminiOrders(orders = [], fundings = []) {
        const statusLabels = {
            PENDING: ['pending', '排队中'],
            RUNNING: ['running', '开通中'],
            SUCCESS: ['success', '成功'],
            FAILED: ['failed', '失败'],
            CANCELLED: ['rejected', '已取消']
        };
        const modeLabels = { diff: '差额补款', fixed: '独立定额', none: '仅校验不补款' };
        const orderModeLabels = { upgrade_annual: '升级年付', upgrade_ultra: '升级 Ultra' };
        byId('geminiOrderRows').innerHTML = orders.map(o => {
            let [cls, text] = statusLabels[o.status] || ['pending', o.status];
            if (o.status === 'RUNNING' && o.stage === 'AWAITING_REGION_CONFIRM') {
                cls = 'pending';
                text = `待锁区确认${o.lockedRegion ? ` (${o.lockedRegion})` : ''}`;
            } else if (o.status === 'RUNNING' && o.stage === 'AWAITING_3DS') {
                cls = 'pending';
                text = '等待 3DS 验证';
            }
            const time = o.createdAt ? new Date(o.createdAt).toLocaleString('zh-CN') : '—';
            const cardInfo = o.useExistingCard
                ? `复用已绑卡${o.cardLast4 ? ` (****${esc(o.cardLast4)})` : ''}`
                : o.orbitcardCardId
                    ? `卡 ${esc(o.orbitcardCardId)}${o.cardLast4 ? ` (****${esc(o.cardLast4)})` : ''}${o.fundingAmount ? `<br><small>${esc(modeLabels[o.fundingMode] || o.fundingMode)} +${esc(o.fundingAmount)} USD</small>` : ''}`
                    : '未分配';
            const payInfo = (o.paymentAmount != null && o.paymentCurrency)
                ? `<br><small class="debug-passed">实扣 ${esc(o.paymentAmount)} ${esc(o.paymentCurrency)}</small>` : '';
            const lockBadge = o.lockedRegion ? ` <span class="pill pending">锁区 ${esc(o.lockedRegion)}</span>` : '';
            const modeBadge = orderModeLabels[o.orderMode] ? ` <span class="pill running">${esc(orderModeLabels[o.orderMode])}</span>` : '';
            const retryInfo = o.retryCount ? `<br><small>换卡重试：${esc(o.retryCount)}/${esc(o.retryMax)}</small>` : '';
            const awaitingRegion = o.status === 'RUNNING' && o.stage === 'AWAITING_REGION_CONFIRM';
            const awaiting3ds = o.status === 'RUNNING' && o.stage === 'AWAITING_3DS';
            const actions = [
                awaitingRegion && o.lockedRegion
                    ? `<button type="button" data-gem-rc-continue="${esc(o.orderNo)}" data-gem-rc-region="${esc(o.lockedRegion)}">按 ${esc(o.lockedRegion)} 继续付款</button>`
                    : '',
                awaitingRegion
                    ? `<button type="button" class="secondary" data-gem-rc-cancel="${esc(o.orderNo)}">拒绝锁区并取消</button>`
                    : '',
                awaiting3ds
                    ? `<button type="button" data-gem-3ds-open="${esc(o.orderNo)}">查看/处理 3DS</button>`
                    : '',
                `<button type="button" class="secondary" data-gem-sync="${esc(o.orderNo)}">同步</button>`,
                ['PENDING', 'RUNNING'].includes(o.status)
                    ? `<button type="button" class="secondary" data-gem-cancel="${esc(o.orderNo)}">取消</button>`
                    : '',
                o.status !== 'SUCCESS'
                    ? `<button type="button" class="secondary" data-gem-release="${esc(o.orderNo)}">退回 CDK</button>`
                    : ''
            ].filter(Boolean).join(' ');
            return `<tr>
                <td>${esc(time)}<br><code>${esc(o.orderNo)}</code>${o.upstreamOrderId ? `<br><small>上游 ${esc(o.upstreamOrderId)}</small>` : ''}</td>
                <td><code>${esc(o.cdkCode)}</code><br>${esc(o.planName || o.planType)} · ${esc(o.countryCode)}${modeBadge}${lockBadge}</td>
                <td>${esc(o.email || '—')}<br>${cardInfo}${payInfo}${retryInfo}</td>
                <td><span class="pill ${cls}">${esc(text)}</span><br>${esc(o.stageLabel || '')}${o.errorMessage ? `<br><small>${esc(o.errorMessage)}</small>` : ''}</td>
                <td>${actions}</td>
            </tr>`;
        }).join('') || '<tr><td colspan="5">暂无 Gemini 订阅订单</td></tr>';

        byId('geminiFundingRows').innerHTML = fundings.map(f => {
            const time = f.created_at ? new Date(f.created_at).toLocaleString('zh-CN') : '—';
            const resolveActions = ['prepared', 'pending', 'unknown'].includes(f.state)
                ? `<br><small>结果未确认，卡片暂停分配</small><br>
                    <button type="button" class="secondary" data-gem-funding="${esc(f.funding_key)}" data-gem-funding-state="ready">核对为已到账</button>
                    <button type="button" class="secondary" data-gem-funding="${esc(f.funding_key)}" data-gem-funding-state="failed">核对为未到账</button>`
                : '';
            return `<tr>
                <td>${esc(time)}<br><code>${esc(f.order_no)}</code></td>
                <td>卡 ${esc(f.card_id)}<br>${esc(modeLabels[f.funding_mode] || f.funding_mode)} · ${esc(f.amount)} USD</td>
                <td>${esc(f.state)} / ${esc(f.provider_status || '—')}<br><code>${esc(f.order_no_provider || f.funding_key)}</code><br><small>${esc(f.message || '')}</small>${resolveActions}</td>
                <td>目标：${esc(f.target_balance)} USD<br>补前：${esc(f.balance_before ?? '—')} → 补后：${esc(f.balance_after ?? '—')}</td>
            </tr>`;
        }).join('') || '<tr><td colspan="4">暂无 Gemini 独立补款记录</td></tr>';
    }

    async function loadGeminiOrders() {
        const data = await request('/api/admin/gemini/orders');
        renderGeminiOrders(data.orders || [], data.fundings || []);
    }

    async function loadGeminiAdmin() {
        const cfgRes = await request('/api/admin/gemini/config');
        renderGeminiConfig(cfgRes.config || {});
        if (typeof SECONDARY_KEY === 'string' && !localStorage.getItem(SECONDARY_KEY)) {
            renderGeminiOrders([], []);
            byId('geminiOrderRows').innerHTML = '<tr><td colspan="5">订单含完整卡密与客户邮箱，请先在「安全」中验证二级密码后查看</td></tr>';
            return;
        }
        const ordersRes = await request('/api/admin/gemini/orders');
        renderGeminiOrders(ordersRes.orders || [], ordersRes.fundings || []);
    }

    window.loadGeminiAdmin = loadGeminiAdmin;

    function close3dsDialog() {
        if (active3dsTimer) {
            clearInterval(active3dsTimer);
            active3dsTimer = null;
        }
        active3dsOrderNo = null;
        active3dsScreenshotVer = -1;
        const dlg = byId('gemini3dsDialog');
        if (dlg && dlg.open) dlg.close();
    }

    async function refreshAdmin3ds(orderNo) {
        if (!orderNo) return;
        try {
            const stateRes = await request(`/api/admin/gemini/orders/${encodeURIComponent(orderNo)}/3ds`);
            const td = stateRes.threeDs || {};
            byId('gemini3dsPhasePill').textContent = td.phase || td.status || 'WAITING';
            byId('gemini3dsMessage').textContent = td.message || td.prompt || '等待 3DS 验证操作';
            byId('gemini3dsOtpRow').hidden = !td.hasCodeInput;
            const dynWrap = byId('gemini3dsDynamicButtons');
            dynWrap.innerHTML = (Array.isArray(td.buttons) ? td.buttons : [])
                .map(lbl => `<button type="button" class="secondary" data-gem-3ds-btn="${esc(lbl)}">${esc(lbl)}</button>`)
                .join('');
            const shotVer = Number(td.screenshotVersion || 0);
            if (td.hasScreenshot && (shotVer !== active3dsScreenshotVer || byId('gemini3dsScreenWrap').hidden)) {
                const shot = await request(`/api/admin/gemini/orders/${encodeURIComponent(orderNo)}/3ds/screenshot?format=base64`).catch(() => null);
                if (shot?.dataUrl) {
                    byId('gemini3dsScreenImg').src = shot.dataUrl;
                    byId('gemini3dsScreenWrap').hidden = false;
                    active3dsScreenshotVer = Number(shot.screenshotVersion ?? shotVer);
                }
            }
        } catch (err) {
            byId('gemini3dsMessage').textContent = err.message || '3DS 状态已结束，请刷新订单列表';
            if (active3dsTimer) {
                clearInterval(active3dsTimer);
                active3dsTimer = null;
            }
            loadGeminiOrders().catch(() => {});
        }
    }

    async function open3dsDialog(orderNo) {
        const dlg = byId('gemini3dsDialog');
        if (!dlg) return;
        active3dsOrderNo = orderNo;
        active3dsScreenshotVer = -1;
        byId('gemini3dsOrderNo').textContent = orderNo;
        byId('gemini3dsScreenWrap').hidden = true;
        byId('gemini3dsOtpInput').value = '';
        dlg.showModal();
        await refreshAdmin3ds(orderNo);
        if (active3dsTimer) clearInterval(active3dsTimer);
        active3dsTimer = setInterval(() => {
            if (active3dsOrderNo && dlg.open) refreshAdmin3ds(active3dsOrderNo);
        }, 2000);
    }

    async function sendAdmin3dsAction(payload) {
        if (!active3dsOrderNo) return;
        await perform(async () => {
            await request(`/api/admin/gemini/orders/${encodeURIComponent(active3dsOrderNo)}/3ds/action`, payload);
            await refreshAdmin3ds(active3dsOrderNo);
        }, '3DS 操作已发送');
    }

    byId('gemini3dsClose')?.addEventListener('click', close3dsDialog);
    byId('gemini3dsDialog')?.addEventListener('close', close3dsDialog);
    byId('gemini3dsClickContinue')?.addEventListener('click', () => sendAdmin3dsAction({ action: 'click_continue' }));
    byId('gemini3dsAppContinue')?.addEventListener('click', () => sendAdmin3dsAction({ action: 'continue' }));
    byId('gemini3dsRefresh')?.addEventListener('click', () => sendAdmin3dsAction({ action: 'refresh' }));
    byId('gemini3dsCancel')?.addEventListener('click', () => {
        if (confirm('确认取消本次 3DS 验证？')) sendAdmin3dsAction({ action: 'cancel' });
    });
    byId('gemini3dsSubmitOtp')?.addEventListener('click', () => {
        const code = byId('gemini3dsOtpInput').value.trim();
        if (!code) return notice('请输入 3DS 验证码', 'error');
        sendAdmin3dsAction({ action: 'submit_code', code });
    });
    byId('gemini3dsScreenImg')?.addEventListener('click', event => {
        const rect = event.currentTarget.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const x = Number(Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)).toFixed(4));
        const y = Number(Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)).toFixed(4));
        sendAdmin3dsAction({ action: 'click_point', x, y });
    });

    byId('geminiConfigForm').addEventListener('submit', async event => {
        event.preventDefault();
        await perform(async () => {
            const res = await request('/api/admin/gemini/config', collectGeminiConfigInput());
            renderGeminiConfig(res.config || {});
            notice(res.message || 'Gemini 配置已保存', 'success');
        });
    });

    byId('testGeminiUpstream').addEventListener('click', async () => {
        const btn = byId('testGeminiUpstream');
        const out = byId('geminiTestOutput');
        btn.disabled = true;
        out.className = 'diagnostic-output';
        out.textContent = '正在连接 Gemini 上游主站检测账号与次数…';
        try {
            const res = await request('/api/admin/gemini/test-upstream', {
                upstream_url: byId('geminiUpstreamUrl').value.trim(),
                upstream_api_key: byId('geminiUpstreamKey').value.trim()
            });
            out.className = 'diagnostic-output success';
            out.textContent = `${res.message} · 支持套餐：${(res.plans || []).map(p => p.id || p.name).join('、') || '已就绪'}`;
            notice(res.message, 'success');
        } catch (error) {
            out.className = 'diagnostic-output error';
            out.textContent = `连接失败：${error.message}`;
            reportError(error);
        } finally {
            btn.disabled = false;
        }
    });

    byId('refreshGeminiOrders').addEventListener('click', () => perform(loadGeminiOrders, 'Gemini 订单已刷新'));

    document.addEventListener('click', event => {
        const dyn3dsBtn = event.target.closest('[data-gem-3ds-btn]');
        if (dyn3dsBtn) {
            sendAdmin3dsAction({ action: 'click_button', label: dyn3dsBtn.dataset.gem3dsBtn || '' });
            return;
        }
        const open3dsBtn = event.target.closest('[data-gem-3ds-open]');
        if (open3dsBtn) {
            open3dsDialog(open3dsBtn.dataset.gem3dsOpen);
            return;
        }
        const rcContBtn = event.target.closest('[data-gem-rc-continue]');
        if (rcContBtn) {
            const orderNo = rcContBtn.dataset.gemRcContinue;
            const region = rcContBtn.dataset.gemRcRegion;
            if (confirm(`确认按账号实际锁定地区 ${region} 继续执行订单 ${orderNo} 付款？`)) {
                perform(async () => {
                    await request(`/api/admin/gemini/orders/${encodeURIComponent(orderNo)}/region-confirm`, {
                        action: 'continue',
                        confirmRegion: region
                    });
                    await loadGeminiOrders();
                }, `已确认按 ${region} 继续付款`);
            }
            return;
        }
        const rcCancelBtn = event.target.closest('[data-gem-rc-cancel]');
        if (rcCancelBtn) {
            const orderNo = rcCancelBtn.dataset.gemRcCancel;
            if (confirm(`确认拒绝锁区订单 ${orderNo} 并取消退回 CDK？`)) {
                perform(async () => {
                    await request(`/api/admin/gemini/orders/${encodeURIComponent(orderNo)}/region-confirm`, { action: 'cancel' });
                    await loadGeminiOrders();
                }, '已拒绝锁区订单并请求取消');
            }
            return;
        }
        const syncBtn = event.target.closest('[data-gem-sync]');
        if (syncBtn) {
            perform(async () => {
                await request(`/api/admin/gemini/orders/${encodeURIComponent(syncBtn.dataset.gemSync)}/sync`, {});
                await loadGeminiOrders();
            }, '已同步最新状态');
            return;
        }
        const cancelBtn = event.target.closest('[data-gem-cancel]');
        if (cancelBtn && confirm(`确认取消 Gemini 订单 ${cancelBtn.dataset.gemCancel}？`)) {
            perform(async () => {
                await request(`/api/admin/gemini/orders/${encodeURIComponent(cancelBtn.dataset.gemCancel)}/cancel`, {});
                await loadGeminiOrders();
            }, '订单已取消');
            return;
        }
        const fundingBtn = event.target.closest('[data-gem-funding]');
        if (fundingBtn) {
            const state = fundingBtn.dataset.gemFundingState;
            const reason = prompt(`已在 Orbitcard 卡台核对补款 ${fundingBtn.dataset.gemFunding} ${state === 'ready' ? '已到账' : '未到账'}？请填写核对说明：`);
            if (reason && reason.trim()) {
                perform(async () => {
                    await request(`/api/admin/gemini/fundings/${encodeURIComponent(fundingBtn.dataset.gemFunding)}/resolve`, { state, reason: reason.trim() });
                    await loadGeminiOrders();
                }, '补款核对结果已保存');
            }
            return;
        }
        const releaseBtn = event.target.closest('[data-gem-release]');
        if (releaseBtn && confirm(`确认退回订单 ${releaseBtn.dataset.gemRelease} 关联的 CDK 为未使用状态？`)) {
            perform(async () => {
                await request(`/api/admin/gemini/orders/${encodeURIComponent(releaseBtn.dataset.gemRelease)}/release-cdk`, {});
                await loadGeminiOrders();
            }, '已退回 CDK');
        }
    });
})();
