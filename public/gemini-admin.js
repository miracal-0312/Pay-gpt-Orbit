'use strict';

(() => {
    const byId = id => document.getElementById(id);
    if (!byId('geminiConfigForm')) return;

    let cachedCountries = [];
    let active3dsOrderNo = null;
    let active3dsTimer = null;
    let active3dsCountdownTimer = null;
    let active3dsExpiresAt = null;
    let active3dsScreenshotVer = -1;
    let activeTrackCdk = null;

    function fmtCountdown(expiresAt) {
        if (!expiresAt) return '';
        const ms = Date.parse(expiresAt) - Date.now();
        if (!Number.isFinite(ms)) return '';
        if (ms <= 0) return '即将超时';
        const sec = Math.ceil(ms / 1000);
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return m > 0 ? `剩余 ${m} 分 ${s} 秒` : `剩余 ${s} 秒`;
    }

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

    function renderGeminiPlanCatalog(plans = [], planPrices = {}, syncedAt = null) {
        const tbody = byId('geminiPlanCatalogRows');
        const stateEl = byId('geminiPlansSyncState');
        if (stateEl) {
            stateEl.textContent = syncedAt
                ? `最近从上游 /api/v1/plans 同步：${new Date(syncedAt).toLocaleString('zh-CN')}（已同步 ${plans.filter(p => p.syncedFromUpstream).length}/${plans.length} 个套餐）`
                : '使用本地内置同步快照（点击右侧按钮实时拉取上游 /api/v1/plans 更新）';
        }
        if (!tbody) return;
        tbody.innerHTML = (Array.isArray(plans) ? plans : []).map(p => {
            const usd = planPrices?.[p.type] ?? p.defaultUsdPrice ?? '—';
            const periodText = p.billingPeriod === 'annual' ? '年付 (p1y)' : `月付 (${esc(p.basePlan || 'p1m')})`;
            const annTag = p.supportsAnnual ? '支持年付' : '仅月付';
            return `<tr>
                <td><strong>${esc(p.name)}</strong><br><code>${esc(p.type)}</code></td>
                <td><code>${esc(p.upstreamPlanId)}</code><br><small>${esc(p.productId || '—')}</small></td>
                <td>${esc(p.storage || '—')}<br><small>${periodText} · ${annTag}</small></td>
                <td><strong>${esc(p.referenceMarket || p.defaultCountry || '—')}</strong><br><small>${esc(p.referencePrice || '—')}</small></td>
                <td><strong>${esc(usd)} USD</strong></td>
            </tr>`;
        }).join('') || '<tr><td colspan="5">暂无套餐目录</td></tr>';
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
        if (byId('geminiMinTopupUsd')) byId('geminiMinTopupUsd').value = cfg.min_topup_usd ?? '10.00';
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
        renderGeminiPlanCatalog(cfg.effective_plans || [], cfg.plan_prices || {}, cfg.plans_synced_at || null);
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
            ...(byId('geminiMinTopupUsd') ? { min_topup_usd: byId('geminiMinTopupUsd').value.trim() || '10.00' } : {}),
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
            const creditInfo = o.creditsCharged != null
                ? `<br><small>${o.creditsRefunded ? '上游次数已退回' : `上游扣次 ${esc(o.creditsCharged)}`}</small>` : '';
            const lockBadge = o.lockedRegion ? ` <span class="pill pending">锁区 ${esc(o.lockedRegion)}</span>` : '';
            const modeBadge = orderModeLabels[o.orderMode] ? ` <span class="pill running">${esc(orderModeLabels[o.orderMode])}</span>` : '';
            const chargeBadge = o.chargeSubmitted ? ' <span class="pill failed">扣款待确认</span>' : '';
            const outcomeTagInfo = o.outcomeTag ? `<br><small>结果标签：${esc(o.outcomeTag)}</small>` : '';
            const rcCountdown = (o.status === 'RUNNING' && o.stage === 'AWAITING_REGION_CONFIRM' && o.regionConfirm?.expiresAt)
                ? `<br><small>锁区确认：${esc(o.regionConfirm.orderRegion || o.countryCode || '?')} → ${esc(o.lockedRegion || '?')} · ${esc(fmtCountdown(o.regionConfirm.expiresAt))}</small>` : '';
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
                `<button type="button" class="secondary" data-debug-trace="${esc(o.orderNo)}">链路日志</button>`,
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
                <td><code>${esc(o.cdkCode)}</code> <button type="button" class="secondary" data-gem-cdk-track="${esc(o.cdkCode)}">追踪</button><br>${esc(o.planName || o.planType)} · ${esc(o.countryCode)}${modeBadge}${lockBadge}</td>
                <td>${esc(o.email || '—')}<br>${cardInfo}${payInfo}${creditInfo}${retryInfo}</td>
                <td><span class="pill ${cls}">${esc(text)}</span>${chargeBadge}<br>${esc(o.stageLabel || '')}${outcomeTagInfo}${rcCountdown}${o.errorMessage ? `<br><small>${esc(o.errorMessage)}</small>` : ''}</td>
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

    function buildGeminiOrdersUrl() {
        const params = new URLSearchParams();
        const status = byId('geminiOrderStatusFilter')?.value || '';
        const q = (byId('geminiOrderSearch')?.value || '').trim();
        if (status) params.set('status', status);
        if (q) params.set('q', q);
        const qs = params.toString();
        return `/api/admin/gemini/orders${qs ? `?${qs}` : ''}`;
    }

    async function loadGeminiOrders() {
        const data = await request(buildGeminiOrdersUrl());
        if (data.stats && typeof window.renderGeminiOverviewStats === 'function') {
            window.renderGeminiOverviewStats(data.stats);
        }
        renderGeminiOrders(data.orders || [], data.fundings || []);
    }

    async function loadGeminiAdmin() {
        const cfgRes = await request('/api/admin/gemini/config');
        renderGeminiConfig(cfgRes.config || {});
    }

    window.loadGeminiAdmin = loadGeminiAdmin;
    window.loadGeminiOrders = loadGeminiOrders;

    function close3dsDialog() {
        if (active3dsTimer) {
            clearInterval(active3dsTimer);
            active3dsTimer = null;
        }
        if (active3dsCountdownTimer) {
            clearInterval(active3dsCountdownTimer);
            active3dsCountdownTimer = null;
        }
        active3dsOrderNo = null;
        active3dsExpiresAt = null;
        active3dsScreenshotVer = -1;
        const dlg = byId('gemini3dsDialog');
        if (dlg && dlg.open) dlg.close();
    }

    async function refreshAdmin3ds(orderNo) {
        if (!orderNo) return;
        const phaseLabels = {
            VERIFY_PROMPT: '阶段 1：验证提示 (VERIFY_PROMPT)',
            CHALLENGE_OPEN: '阶段 2：银行挑战窗 (CHALLENGE_OPEN)',
            VERIFYING: '阶段 3：等待结果 (VERIFYING)'
        };
        try {
            const stateRes = await request(`/api/admin/gemini/orders/${encodeURIComponent(orderNo)}/3ds`);
            const td = stateRes.threeDs || {};
            byId('gemini3dsPhasePill').textContent = phaseLabels[td.phase] || td.phase || td.status || 'WAITING';
            byId('gemini3dsMessage').textContent = td.message || td.prompt || '等待 3DS 验证操作';
            active3dsExpiresAt = td.expiresAt || null;
            if (byId('gemini3dsCountdown')) {
                byId('gemini3dsCountdown').textContent = fmtCountdown(active3dsExpiresAt);
            }
            const statusEl = byId('gemini3dsActionStatus');
            if (statusEl) {
                if (td.lastActionStatus) {
                    statusEl.textContent = `最近操作状态：${td.lastActionStatus}`;
                    statusEl.hidden = false;
                } else {
                    statusEl.hidden = true;
                }
            }
            const linkEl = byId('gemini3dsChallengeLink');
            if (linkEl) {
                if (td.challengeUrl) {
                    linkEl.href = td.challengeUrl;
                    linkEl.hidden = false;
                } else {
                    linkEl.hidden = true;
                }
            }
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
        if (active3dsCountdownTimer) clearInterval(active3dsCountdownTimer);
        active3dsCountdownTimer = setInterval(() => {
            if (byId('gemini3dsCountdown')) {
                byId('gemini3dsCountdown').textContent = fmtCountdown(active3dsExpiresAt);
            }
        }, 1000);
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
    byId('gemini3dsOtpInput')?.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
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

    byId('syncGeminiPlans')?.addEventListener('click', async () => {
        const btn = byId('syncGeminiPlans');
        btn.disabled = true;
        try {
            await perform(async () => {
                const res = await request('/api/admin/gemini/plans/sync', {});
                if (res.config) renderGeminiConfig(res.config);
                notice(res.message || '已从上游同步 Gemini 套餐目录', 'success');
            });
        } finally {
            btn.disabled = false;
        }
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
            const spent = res.user?.totalSpentCredits != null ? ` · 累计消耗 ${res.user.totalSpentCredits}` : '';
            const cost = res.creditCostPerOrder != null ? ` · 每单消耗 ${res.creditCostPerOrder} 次` : '';
            const refund = typeof res.refundOnFail === 'boolean' ? ` · 失败退次：${res.refundOnFail ? '开启' : '关闭'}` : '';
            out.textContent = `${res.message}${spent}${cost}${refund} · 支持套餐：${(res.plans || []).map(p => p.id || p.name).join('、') || '已就绪'}`;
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
    byId('geminiOrderStatusFilter')?.addEventListener('change', () => perform(loadGeminiOrders));
    byId('geminiOrderSearch')?.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            perform(loadGeminiOrders);
        }
    });

    async function renderGeminiCdkTrack(cdkCode) {
        if (!cdkCode) return;
        const attemptsEl = byId('geminiCdkTrackAttempts');
        const metaEl = byId('geminiCdkTrackMeta');
        const lcEl = byId('geminiCdkTrackLifecycle');
        const pillEl = byId('geminiCdkTrackStatusPill');
        if (attemptsEl) attemptsEl.textContent = '正在加载追踪记录…';
        try {
            const data = await request(`/api/admin/gemini/cdks/${encodeURIComponent(cdkCode)}/history`);
            const cdk = data.cdk || {};
            const attempts = Array.isArray(data.attempts) ? data.attempts : [];
            const statusMap = {
                unused: ['pending', '未使用'],
                processing: ['running', '占用中 / 锁定'],
                redeemed: ['success', '已核销']
            };
            const [pillCls, pillText] = statusMap[cdk.status] || ['pending', cdk.status || '未知'];
            if (pillEl) {
                pillEl.className = `pill ${pillCls}`;
                pillEl.textContent = pillText;
            }
            const createdText = cdk.created_at ? new Date(cdk.created_at).toLocaleString('zh-CN') : '—';
            const usedText = cdk.used_at ? new Date(cdk.used_at).toLocaleString('zh-CN') : '未占用';
            const hasActive = attempts.some(a => ['PENDING', 'RUNNING'].includes(a.status));
            const hasSuccess = cdk.status === 'redeemed' || attempts.some(a => a.status === 'SUCCESS');
            if (lcEl) {
                lcEl.innerHTML = [
                    `<div class="gem-lc-step done"><strong>1. 卡密已生成</strong><span>${esc(createdText)}</span></div>`,
                    `<div class="gem-lc-step ${cdk.shipped ? 'done' : ''}"><strong>2. 出库状态</strong><span>${cdk.shipped ? '已出库' : '未出库'}</span></div>`,
                    `<div class="gem-lc-step ${hasActive ? 'active' : attempts.length ? (cdk.gemini_refund_capped ? 'warn' : 'done') : ''}"><strong>3. 兑换尝试</strong><span>${attempts.length ? `累计 ${attempts.length} 次` : '尚未兑换'}</span></div>`,
                    `<div class="gem-lc-step ${hasSuccess ? 'done' : cdk.gemini_refund_capped ? 'warn' : ''}"><strong>4. 核销结果</strong><span>${hasSuccess ? '已核销激活' : cdk.gemini_refund_capped ? '失败锁定中' : hasActive ? '开通处理中' : '待核销'}</span></div>`
                ].join('');
            }
            if (metaEl) {
                metaEl.innerHTML = [
                    `<div class="gem-cdk-meta-cell"><span>绑定套餐</span><strong>${esc(cdk.plan_label || cdk.plan_type || attempts[0]?.planName || '—')}</strong></div>`,
                    `<div class="gem-cdk-meta-cell"><span>占用时间</span><strong>${esc(usedText)}</strong></div>`,
                    `<div class="gem-cdk-meta-cell"><span>累计尝试</span><strong>${attempts.length} 次</strong></div>`,
                    cdk.manual_redeemed_at
                        ? `<div class="gem-cdk-meta-cell"><span>人工核销</span><strong>${esc(cdk.manual_redeemed_by || '管理员')} · ${esc(cdk.manual_redemption_reason || '')}</strong></div>`
                        : `<div class="gem-cdk-meta-cell"><span>最近账号</span><strong>${esc(attempts[0]?.email || '—')}</strong></div>`
                ].join('');
            }
            if (attemptsEl) {
                if (!attempts.length) {
                    attemptsEl.innerHTML = '<div class="gem-attempt-card"><span class="muted">该 Gemini 卡密尚未发起任何兑换尝试。</span></div>';
                } else {
                    const stMap = {
                        PENDING: ['pending', '排队中'],
                        RUNNING: ['running', '开通中'],
                        SUCCESS: ['success', '开通成功'],
                        FAILED: ['failed', '失败'],
                        CANCELLED: ['rejected', '已取消']
                    };
                    const modeLabels = { new: '新号开通', upgrade_annual: '升级年付', upgrade_ultra: '升级 Ultra' };
                    attemptsEl.innerHTML = attempts.map((a, idx) => {
                        const [cls, txt] = stMap[a.status] || ['pending', a.status];
                        const tm = a.createdAt ? new Date(a.createdAt).toLocaleString('zh-CN') : '—';
                        const payTxt = (a.paymentAmount != null && a.paymentCurrency) ? ` · 实扣 ${esc(a.paymentAmount)} ${esc(a.paymentCurrency)}` : '';
                        const cardTxt = a.useExistingCard
                            ? `复用已绑卡${a.cardLast4 ? ` (****${esc(a.cardLast4)})` : ''}`
                            : a.orbitcardCardId ? `共享卡 #${esc(a.orbitcardCardId)}${a.cardLast4 ? ` (****${esc(a.cardLast4)})` : ''}${a.fundingAmount ? ` · 补款 +${esc(a.fundingAmount)} USD` : ''}` : '未分配卡片';
                        const refundTag = a.status === 'SUCCESS'
                            ? '<span class="pill success">已核销</span>'
                            : a.cdkRefunded
                                ? '<span class="pill pending">CDK 已退回</span>'
                                : (a.status === 'FAILED' ? '<span class="pill failed">CDK 未退回/锁定</span>' : '');
                        const logs = Array.isArray(a.logs) && a.logs.length
                            ? `<details><summary>查看执行日志（${a.logs.length} 条）</summary><pre class="gem-attempt-logs">${esc(a.logs.map(l => `[${l.at || ''}] ${l.level || 'info'}: ${l.message || ''}`).join('\n'))}</pre></details>`
                            : '';
                        const actBtns = [
                            `<button type="button" class="secondary" data-debug-trace="${esc(a.orderNo)}">链路日志</button>`,
                            `<button type="button" class="secondary" data-gem-sync="${esc(a.orderNo)}">同步状态</button>`,
                            a.status !== 'SUCCESS' ? `<button type="button" class="secondary" data-gem-release="${esc(a.orderNo)}">手动退回 CDK</button>` : ''
                        ].filter(Boolean).join(' ');
                        return `<div class="gem-attempt-card">
                            <div class="gem-attempt-head">
                                <div><strong>#${attempts.length - idx} · <code>${esc(a.orderNo)}</code></strong> ${a.upstreamOrderId ? `<small class="muted">上游 ${esc(a.upstreamOrderId)}</small>` : ''}</div>
                                <div><span class="pill ${cls}">${esc(txt)}</span> ${refundTag}</div>
                            </div>
                            <div><small>${esc(tm)} · ${esc(modeLabels[a.orderMode] || '新号开通')} · 地区 ${esc(a.countryCode || '—')}${a.lockedRegion ? ` → 锁区 ${esc(a.lockedRegion)}` : ''} · 账号 ${esc(a.email || '—')}</small></div>
                            <div><small>${cardTxt}${payTxt}${a.outcomeTag ? ` · 结果：${esc(a.outcomeTag)}` : ''}</small></div>
                            <div><small>${esc(a.stageLabel || '')}${a.errorMessage ? ` — ${esc(a.errorMessage)}` : ''}</small></div>
                            <div class="row">${actBtns}</div>
                            ${logs}
                        </div>`;
                    }).join('');
                }
            }
        } catch (err) {
            if (attemptsEl) attemptsEl.innerHTML = `<div class="gem-attempt-card"><span class="muted">加载追踪失败：${esc(err.message)}</span></div>`;
        }
    }

    async function openGeminiCdkTrackDialog(cdkCode) {
        const dlg = byId('geminiCdkTrackDialog');
        if (!dlg || !cdkCode) return;
        activeTrackCdk = cdkCode;
        if (byId('geminiCdkTrackCode')) byId('geminiCdkTrackCode').textContent = cdkCode;
        if (!dlg.open) dlg.showModal();
        await renderGeminiCdkTrack(cdkCode);
    }

    async function loadDiagGeminiOrders() {
        const tbody = byId('diagGeminiOrderRows');
        const countEl = byId('diagGeminiOrdersCount');
        if (!tbody) return;
        const data = await request('/api/admin/gemini/orders?limit=25');
        const orders = Array.isArray(data.orders) ? data.orders : [];
        if (countEl) countEl.textContent = `${orders.length} 条`;
        const stMap = { PENDING: ['pending', '排队中'], RUNNING: ['running', '开通中'], SUCCESS: ['success', '成功'], FAILED: ['failed', '失败'], CANCELLED: ['rejected', '已取消'] };
        tbody.innerHTML = orders.map(o => {
            const [cls, txt] = stMap[o.status] || ['pending', o.status];
            const tm = o.createdAt ? new Date(o.createdAt).toLocaleString('zh-CN') : '—';
            const card = o.useExistingCard ? `复用卡${o.cardLast4 ? ` ****${esc(o.cardLast4)}` : ''}` : o.orbitcardCardId ? `卡 ${esc(o.orbitcardCardId)}${o.cardLast4 ? ` (****${esc(o.cardLast4)})` : ''}` : '未分配';
            return `<tr>
                <td>${esc(tm)}<br><code>${esc(o.orderNo)}</code></td>
                <td><code>${esc(o.cdkCode)}</code><br>${esc(o.planName || o.planType)} · ${esc(o.countryCode || '—')}</td>
                <td>${esc(o.email || '—')}<br><small>${card}</small></td>
                <td><span class="pill ${cls}">${esc(txt)}</span><br><small>${esc(o.stageLabel || o.stage || '')}</small></td>
                <td><button type="button" class="secondary" data-debug-trace="${esc(o.orderNo)}">链路日志</button> <button type="button" class="secondary" data-gem-cdk-track="${esc(o.cdkCode)}">追踪卡密</button></td>
            </tr>`;
        }).join('') || '<tr><td colspan="5">暂无 Gemini 订单链路</td></tr>';
    }
    window.loadDiagGeminiOrders = loadDiagGeminiOrders;

    byId('refreshDiagGeminiOrders')?.addEventListener('click', () => perform(loadDiagGeminiOrders, 'Gemini 订单链路列表已刷新'));

    byId('testGeminiInterfaces')?.addEventListener('click', async () => {
        const btn = byId('testGeminiInterfaces');
        const sum = byId('geminiInterfaceSummary');
        const rows = byId('geminiInterfaceRows');
        if (!btn || !sum || !rows) return;
        btn.disabled = true;
        sum.className = 'diagnostic-output';
        sum.textContent = '正在执行 Gemini 上游 6 项只读接口体检…';
        try {
            const res = await request('/api/admin/gemini/diagnostics/interfaces', {});
            const list = Array.isArray(res.results) ? res.results : [];
            rows.innerHTML = list.map(item => `<tr>
                <td><strong>${esc(item.label)}</strong><br><code>${esc(item.method)} ${esc(item.path)}</code></td>
                <td>只读探测</td>
                <td><span class="pill ${item.ok ? 'success' : 'failed'}">${item.ok ? '通过' : '失败'}</span><br><small>HTTP ${esc(item.status ?? '—')} · ${esc(item.elapsed_ms)} ms</small></td>
                <td>${esc(item.summary || '')}</td>
            </tr>`).join('') || '<tr><td colspan="4">未返回接口体检结果</td></tr>';
            sum.className = `diagnostic-output ${res.ok ? 'success' : 'error'}`;
            sum.textContent = `Gemini 上游 (${res.baseUrl || '默认地址'}) 体检完成：${res.passed}/${res.total} 项通过 · ${new Date(res.checkedAt || Date.now()).toLocaleTimeString('zh-CN')}`;
            notice(res.ok ? 'Gemini 上游只读接口体检全部通过' : 'Gemini 上游部分接口异常，请查看明细', res.ok ? 'success' : 'error');
        } catch (err) {
            sum.className = 'diagnostic-output error';
            sum.textContent = `Gemini 接口体检失败：${err.message}`;
            reportError(err);
        } finally {
            btn.disabled = false;
        }
    });

    byId('runGeminiPreflight')?.addEventListener('click', async () => {
        const btn = byId('runGeminiPreflight');
        const sum = byId('geminiPreflightSummary');
        const stepsEl = byId('geminiPreflightSteps');
        if (!btn || !sum || !stepsEl) return;
        btn.disabled = true;
        sum.className = 'diagnostic-output';
        sum.textContent = '正在执行 Gemini 只读就绪预检（不占卡、不补款、不建单）…';
        try {
            const res = await request('/api/admin/gemini/diagnostics/preflight', {});
            const steps = Array.isArray(res.steps) ? res.steps : [];
            stepsEl.innerHTML = steps.map(s => {
                const cls = s.state === 'passed' ? 'debug-passed' : s.state === 'waiting' ? 'muted' : 'debug-failed';
                const lbl = s.state === 'passed' ? '通过' : s.state === 'waiting' ? '待关注' : '未通过';
                return `<li class="${cls}"><strong>${lbl}</strong> · ${esc(s.message)} <small>${esc(s.elapsed_ms)} ms</small></li>`;
            }).join('');
            sum.className = `diagnostic-output ${res.ready ? 'success' : 'error'}`;
            sum.textContent = res.ready
                ? `Gemini 通道就绪（只读核验通过 · ${new Date(res.checkedAt || Date.now()).toLocaleTimeString('zh-CN')}）`
                : `Gemini 通道存在待处理项，请核对上方步骤（未执行任何扣款或写操作）`;
            notice(res.ready ? 'Gemini 只读预检通过' : 'Gemini 只读预检发现待关注项', res.ready ? 'success' : '');
        } catch (err) {
            sum.className = 'diagnostic-output error';
            sum.textContent = `Gemini 只读预检失败：${err.message}`;
            reportError(err);
        } finally {
            btn.disabled = false;
        }
    });

    byId('geminiCdkTrackClose')?.addEventListener('click', () => {
        const dlg = byId('geminiCdkTrackDialog');
        if (dlg && dlg.open) dlg.close();
        activeTrackCdk = null;
    });
    byId('geminiCdkTrackRefresh')?.addEventListener('click', () => {
        if (activeTrackCdk) renderGeminiCdkTrack(activeTrackCdk);
    });
    byId('geminiCdkTrackJumpOrders')?.addEventListener('click', () => {
        const code = activeTrackCdk;
        const dlg = byId('geminiCdkTrackDialog');
        if (dlg && dlg.open) dlg.close();
        if (code && byId('geminiOrderSearch')) byId('geminiOrderSearch').value = code;
        if (byId('geminiOrderStatusFilter')) byId('geminiOrderStatusFilter').value = '';
        if (typeof selectView === 'function') selectView('overview/gemini');
    });

    document.addEventListener('click', event => {
        const trackBtn = event.target.closest('[data-gem-cdk-track]');
        if (trackBtn) {
            openGeminiCdkTrackDialog(trackBtn.dataset.gemCdkTrack);
            return;
        }
        const jumpOrdBtn = event.target.closest('[data-gem-cdk-orders]');
        if (jumpOrdBtn) {
            const code = jumpOrdBtn.dataset.gemCdkOrders;
            if (code && byId('geminiOrderSearch')) byId('geminiOrderSearch').value = code;
            if (byId('geminiOrderStatusFilter')) byId('geminiOrderStatusFilter').value = '';
            if (typeof selectView === 'function') selectView('overview/gemini');
            return;
        }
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
                if (activeTrackCdk && byId('geminiCdkTrackDialog')?.open) await renderGeminiCdkTrack(activeTrackCdk);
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
                if (activeTrackCdk && byId('geminiCdkTrackDialog')?.open) await renderGeminiCdkTrack(activeTrackCdk);
                if (typeof loadCdks === 'function' && localStorage.getItem(SECONDARY_KEY) && !byId('cdks')?.hidden) await loadCdks();
            }, '已退回 CDK');
        }
    });
})();
