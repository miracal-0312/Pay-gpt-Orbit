const $ = (id) => document.getElementById(id);

const state = {
  config: null,
  verified: null,
  selectedCountry: '',
  slot: null,
  sessionEmail: null,
  activeOrder: null,
  activeCdk: null,
  orderPollTimer: null,
  slotPollTimer: null,
  threeDsPollTimer: null,
  threeDsOrderNo: null,
  threeDsScreenshotVersion: -1,
  threeDsImageDataUrl: '',
  extConnected: false,
  extInfo: null,
  extPending: new Map(),
  handledRetrySlots: new Set()
};

const PLAN_CAT_ASSETS = [
  '/assets/cats/cat-plan1.png',
  '/assets/cats/cat-plan2.png',
  '/assets/cats/cat-plan3.png'
];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(iso) {
  if (!iso) return '-';
  try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); } catch { return iso; }
}

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('toast-root').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || data.error || `请求失败 (${res.status})`);
  }
  return data;
}

// ---------- Extension Bridge (Hajimi) ----------
window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.source !== 'gp-platform-ext') return;
  if (e.data.type === 'GP_EXT_READY') {
    markExtConnected(e.data.payload);
  }
  const resolver = state.extPending.get(e.data.requestId);
  if (resolver) {
    state.extPending.delete(e.data.requestId);
    resolver(e.data.payload);
  }
});

function callExt(type, payload = {}, timeout = 8000) {
  return new Promise((resolve) => {
    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const t = setTimeout(() => { state.extPending.delete(requestId); resolve(null); }, timeout);
    state.extPending.set(requestId, (res) => { clearTimeout(t); resolve(res); });
    window.postMessage({ source: 'gp-platform-page', type, requestId, payload }, location.origin);
  });
}

function markExtConnected(info) {
  state.extConnected = true;
  state.extInfo = info || {};
  $('ext-badge').classList.add('connected');
  $('ext-badge-text').textContent = `已连接扩展${info?.version ? ` v${info.version}` : ''}`;
  if ($('ext-card-title')) {
    $('ext-card-title').textContent = `已连接浏览器插件${info?.name ? ` (${info.name})` : ''} · 请点开插件推送账号`;
    $('ext-card-desc').textContent = '请点击浏览器右上角扩展图标，选择要充值的 Google 账号并点击「推送选中账号」，推送后本页自动进入就绪状态。';
  }
}

async function detectExtension() {
  const pong = await callExt('GP_EXT_PING', {}, 1500);
  if (pong?.installed) {
    markExtConnected(pong);
  } else if (!state.extConnected) {
    $('ext-badge-text').textContent = '未检测到插件';
    $('ext-card-title').textContent = '请安装并使用浏览器插件推送登录态';
    $('ext-card-desc').textContent = '请先下载安装配套插件，登录目标 Google 账号后打开浏览器右上角扩展点击「推送选中账号」；或切换右侧「手动粘贴 Cookie」导入。';
  }
}

async function scanExtAccounts() {
  if (!state.extConnected) await detectExtension();
  if (!state.extConnected) {
    toast('未检测到扩展，请安装插件或改用手动粘贴 Cookie', 'bad');
    return;
  }
  const scan = await callExt('GP_EXT_SCAN', {}, 10000);
  const accounts = scan?.accounts || [];
  const box = $('ext-accounts-list');
  if (!box) return;
  box.classList.remove('hidden');
  if (!accounts.length) {
    box.innerHTML = '<div class="account-item"><span class="muted">未在当前浏览器检测到已登录的 Google 账号，请先登录 Google 后点击「重新扫描账号」。</span></div>';
    return;
  }
  box.innerHTML = accounts.map((acc) => {
    const email = typeof acc === 'string' ? acc : (acc.email || acc.name || '');
    return `<div class="account-item">
      <div>
        <strong class="mono">${esc(email)}</strong>
        <div class="muted account-sub">浏览器已登录账号</div>
      </div>
      <button class="btn btn-primary btn-sm" data-sync-email="${esc(email)}" type="button">一键授权此账号</button>
    </div>`;
  }).join('');
}

// ---------- UI Navigation & Stepper ----------
function switchView(view) {
  document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  ['redeem', 'lookup', 'guide'].forEach((v) => $(`view-${v}`).classList.toggle('hidden', v !== view));
}

function setStep(stepNum) {
  [1, 2, 3].forEach((n) => {
    const el = document.querySelector(`.step[data-step="${n}"]`);
    if (el) {
      el.classList.toggle('active', n === stepNum);
      el.classList.toggle('done', n < stepNum);
    }
    $(`panel-step-${n}`).classList.toggle('hidden', n !== stepNum);
  });
  const ws = $('redeem-workspace');
  if (ws) ws.dataset.activeStep = String(stepNum);
  if (stepNum !== 2 && location.search) {
    try { history.replaceState(null, '', location.pathname); } catch { /* ignore */ }
  }
}

// ---------- Render Helpers ----------
function renderPlanCard(p, index) {
  const catImg = PLAN_CAT_ASSETS[index % PLAN_CAT_ASSETS.length];
  const rawFeatures = String(p.description || '')
    .split(/\s*[+＋]\s*|\n+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const featuresHtml = rawFeatures.length
    ? `<ul class="plan-features">${rawFeatures.map((f) => `<li><span class="feat-paw" aria-hidden="true">🐾</span><span>${esc(f)}</span></li>`).join('')}</ul>`
    : `<p class="muted plan-desc-fallback">${esc(p.description || '')}</p>`;

  return `
    <div class="plan-mini">
      <div class="plan-mini-hero">
        <img class="plan-cat-img" src="${catImg}" alt="">
        <div class="plan-mini-top">
          <h3>${esc(p.name)}</h3>
          ${p.badge ? `<span class="pill pill-accent">${esc(p.badge)}</span>` : ''}
        </div>
        <div class="plan-mini-meta">${esc(p.storage || '')}${p.displayPrice ? ` · ${esc(p.displayPrice)}` : ''}</div>
      </div>
      <div class="plan-mini-body">
        ${featuresHtml}
      </div>
    </div>
  `;
}

function briefFailureMessage(order) {
  const code = String(order?.errorCode || '').toUpperCase();
  const msg = String(order?.errorMessage || '');
  if (code === 'VERIFY_IDENTITY' || code === 'CARD_NUMBER_FIELD_NOT_FOUND' || /Verify it'?s you/i.test(msg)) {
    return '订阅未成功：Google 账号需要完成身份验证，请先访问 payments.google.com 验证后重试。';
  }
  if (code === 'REGION_CONFIRM_TIMEOUT') {
    return '订阅未成功：账号锁区等待确认超时已自动中止，请重新提交或先关闭旧付款资料后重试。';
  }
  if (code === 'REGION_LOCKED' || /付款资料.*锁|支付资料.*限/.test(msg)) {
    return '订阅未成功：账号付款资料受地区限制，请按教程关闭旧付款资料后重试。';
  }
  if (code === 'UPGRADE_ANNUAL_NOT_SUPPORTED') {
    return '订阅未成功：Ultra 套餐仅支持月付，不支持升级年付。';
  }
  if (code === 'UPGRADE_PLAN_MISMATCH') {
    return '订阅未成功：账号当前订阅档位与所选年付升级套餐不一致，请确认后重试。';
  }
  if (code === 'ALREADY_ANNUAL') {
    return '订阅未成功：该 Google 账号当前已是年付方案。';
  }
  if (code === 'CHARGE_PENDING_CHECK') {
    return '已提交扣款但未收到最终开通确认。Google Pay「活动」里的「待处理」仅为预授权、不代表已开通，请先核对 one.google.com。';
  }
  if (code === 'SUBSCRIBE_COUNTRY_MISMATCH') {
    return '订阅未成功：Google Play 账号地区与当前通道地区不匹配，请联系客服或稍后重试。';
  }
  if (code === 'PLAY_AUTH_401') {
    return '订阅未成功：Google 结算登录态已失效，请重新推送最新登录态后再提交。';
  }
  if (code === 'WALLET_ACCOUNT_FORBIDDEN') {
    return '订阅未成功：该 Google 账号付款资料受限，请检查 pay.google.com 或更换账号。';
  }
  if (code.startsWith('SUBSCRIBE_REAUTH_') || code === 'SUBSCRIBE_2FA_REQUIRED') {
    return '订阅未成功：Google Play 结账触发二次验密或 2FA，请先在浏览器完成验证或在提交时填写可选密码/2FA 密钥后重试。';
  }
  if (code === 'EMAIL_FAIL_LIMIT_REACHED') {
    return '订阅未成功：该 Google 账号累计失败次数已达上限，请更换其他账号重试。';
  }
  if (code === 'CARD_3DS_REQUIRED') {
    return '订阅未成功：3DS 安全验证未完成或已超时，请重新兑换并在弹出 3DS 验证面板时完成确认。';
  }
  if (code === 'ALREADY_SUBSCRIBED') {
    return '订阅未成功：该 Google 账号当前已有生效中的订阅。';
  }
  return '订阅未成功，请稍后重试或联系客服处理。';
}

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

function renderThreeDsPanel(order) {
  if (!order || order.stage !== 'AWAITING_3DS' || order.status !== 'RUNNING') return '';
  if (order.redacted || !order.threeDs) {
    return `
      <div class="notice-bar notice-mb notice-warn">
        <span class="notice-tag tag-warn">3DS 验证</span>
        <span>发卡行触发 3DS 安全验证，请使用对应 CDK 查询以完成在线验证。</span>
      </div>
    `;
  }
  const td = order.threeDs;
  const phaseMap = {
    VERIFY_PROMPT: '步骤 1：打开银行验证窗',
    CHALLENGE_OPEN: '步骤 2：完成银行安全验证',
    VERIFYING: '步骤 3：等待 Google 确认结果'
  };
  const phaseLabel = phaseMap[td.phase] || td.phase || '3DS 安全验证';
  const cd = fmtCountdown(td.expiresAt);
  const imgHtml = state.threeDsImageDataUrl
    ? `<div class="tds-screen-wrap">
        <img id="tds-screen-img" class="tds-screen-img" src="${esc(state.threeDsImageDataUrl)}" alt="3DS 实时验证画面" data-tds-click-screen="1">
        <div class="tds-screen-tip">提示：可直接点击画面中任意按钮或选项，系统将同步点击对应位置</div>
      </div>`
    : (td.hasScreenshot ? '<div class="field-hint">正在加载实时验证画面...</div>' : '');

  const dynamicBtns = (Array.isArray(td.buttons) ? td.buttons : [])
    .filter((b) => !(td.phase === 'VERIFY_PROMPT' && /^continue$/i.test(String(b).trim())))
    .map((label) => `<button class="btn btn-secondary btn-sm" type="button" data-tds-action="click_button" data-tds-label="${esc(label)}">${esc(label)}</button>`)
    .join('');

  const otpHtml = td.hasCodeInput
    ? `<div class="tds-otp-row">
        <input id="tds-otp-input" class="input mono" type="text" maxlength="32" autocomplete="one-time-code" placeholder="请输入短信 / 邮箱收到的 3DS 验证码">
        <button class="btn btn-primary btn-sm" type="button" data-tds-action="submit_code">提交验证码</button>
      </div>`
    : '';

  return `
    <div class="tds-panel" id="three-ds-panel" data-order-no="${esc(order.orderNo)}">
      <div class="tds-panel-head">
        <div class="tds-meta-row">
          <span class="pill pill-warn">3DS 安全验证</span>
          <strong>${esc(phaseLabel)}</strong>
        </div>
        ${cd ? `<span class="muted mono" id="tds-countdown">${esc(cd)}</span>` : ''}
      </div>
      <p class="tds-prompt">${esc(td.message || td.prompt || '发卡行触发 3DS 安全验证，请按提示完成验证。')}</p>
      ${imgHtml}
      ${otpHtml}
      <div class="tds-actions">
        ${td.phase === 'VERIFY_PROMPT' ? '<button class="btn btn-primary btn-sm" type="button" data-tds-action="click_continue">点击验证（打开银行验证窗）</button>' : ''}
        ${dynamicBtns}
        <button class="btn btn-secondary btn-sm" type="button" data-tds-action="continue">已在银行 App 确认，继续</button>
        <button class="btn btn-ghost btn-sm" type="button" data-tds-action="refresh">刷新画面</button>
        <button class="btn btn-ghost btn-sm" type="button" data-tds-action="cancel">取消验证</button>
      </div>
    </div>
  `;
}

function renderRegionConfirmPanel(order) {
  if (!order || order.stage !== 'AWAITING_REGION_CONFIRM' || order.status !== 'RUNNING') return '';
  const rc = order.regionConfirm;
  const locked = rc?.lockedRegion || order.lockedRegion || '';
  if (order.redacted || !rc) {
    return `
      <div class="notice-bar notice-mb notice-warn">
        <span class="notice-tag tag-warn">锁区待确认</span>
        <span>检测到账号支付资料锁区${locked ? `（${esc(locked)}）` : ''}，正在等待确认。</span>
      </div>
    `;
  }
  const cd = fmtCountdown(rc.expiresAt);
  const canContinue = Boolean(rc.allowUserConfirm && locked);
  return `
    <div class="rc-panel" id="region-confirm-panel" data-order-no="${esc(order.orderNo)}">
      <div class="rc-panel-head">
        <div class="tds-meta-row">
          <span class="pill pill-warn">账号支付锁区</span>
          ${locked ? `<span class="rc-region-badge">锁定地区：${esc(locked)}</span>` : ''}
        </div>
        ${cd ? `<span class="muted mono">${esc(cd)}</span>` : ''}
      </div>
      <p class="tds-prompt">${esc(rc.message || `检测到该 Google 账号支付资料已锁定在 ${locked || '其他地区'}，仅允许按锁定地区继续提交或取消订单。`)}</p>
      ${!canContinue ? '<div class="field-hint">系统已通知管理员审核是否按锁定地区继续扣款；如您希望先关闭旧付款资料再换区重试，可直接点击下方取消订单（不扣款并退回 CDK）。</div>' : ''}
      <div class="rc-actions">
        ${canContinue ? `<button class="btn btn-primary btn-sm" type="button" data-rc-action="continue" data-rc-region="${esc(locked)}">确认按锁定地区 ${esc(locked)} 继续付款</button>` : ''}
        <button class="btn btn-ghost btn-sm" type="button" data-rc-action="cancel">取消本次订单</button>
      </div>
    </div>
  `;
}

function renderOrderCard(order) {
  const statusMap = {
    PENDING: { cls: 'pill-warn', text: '排队等待', title: '正在排队处理订阅...', pct: 20, running: true },
    SUBMITTING: { cls: 'pill-warn', text: '提交中', title: '正在提交订阅请求...', pct: 30, running: true },
    RUNNING: { cls: 'pill-accent', text: '开通中', title: '正在为您开通订阅...', pct: 65, running: true },
    SUCCESS: { cls: 'pill-ok', text: '订阅成功', title: '订阅已成功激活', pct: 100, running: false },
    FAILED: { cls: 'pill-bad', text: '订阅失败', title: '订阅未能成功开通', pct: 100, running: false },
    CANCELLED: { cls: 'pill-bad', text: '已取消', title: '订单已取消', pct: 100, running: false }
  };
  const baseMeta = statusMap[order.status] || { cls: 'pill-accent', text: '处理中', title: '正在处理订阅...', pct: 50, running: true };
  const meta = { ...baseMeta };
  if (order.status === 'RUNNING' && order.stage === 'AWAITING_3DS') {
    meta.cls = 'pill-warn';
    meta.text = '等待 3DS 验证';
    meta.title = '请完成发卡行 3DS 安全验证';
    meta.pct = 80;
  } else if (order.status === 'RUNNING' && order.stage === 'AWAITING_REGION_CONFIRM') {
    meta.cls = 'pill-warn';
    meta.text = '锁区待确认';
    meta.title = order.lockedRegion ? `账号锁区（${order.lockedRegion}）待确认` : '账号锁区待确认';
    meta.pct = 50;
  }
  const fillStateCls = order.status === 'FAILED'
    ? ' fill-bad'
    : order.status === 'SUCCESS'
      ? ' fill-ok'
      : meta.running
        ? ' fill-running'
        : '';

  let resultBannerHtml = '';
  if (order.stage === 'CARD_RETRY_NEED_SESSION') {
    resultBannerHtml = `
      <div class="notice-bar notice-mb">
        <span class="notice-tag">继续开通</span>
        <span>请点开右上角浏览器扩展，点击「推送选中账号」继续完成订阅。</span>
      </div>
    `;
  } else if (order.stage === 'AWAITING_3DS' && order.status === 'RUNNING') {
    resultBannerHtml = renderThreeDsPanel(order);
  } else if (order.stage === 'AWAITING_REGION_CONFIRM' && order.status === 'RUNNING') {
    resultBannerHtml = renderRegionConfirmPanel(order);
  } else if (meta.running) {
    resultBannerHtml = `
      <div class="notice-bar notice-mb">
        <span class="notice-tag">开通中</span>
        <span>正在为您自动开通 Google AI 订阅，请耐心等待，结果将在此自动更新。</span>
      </div>
    `;
  } else if (order.status === 'SUCCESS') {
    resultBannerHtml = `
      <div class="notice-bar notice-mb notice-ok">
        <span class="notice-tag tag-ok">订阅成功</span>
        <span>Google AI 订阅已成功激活！请前往 <a href="https://gemini.google.com" target="_blank" rel="noopener" class="ok-link">gemini.google.com</a> 或 <a href="https://one.google.com" target="_blank" rel="noopener" class="ok-link">one.google.com</a> 刷新确认会员权益。</span>
      </div>
    `;
  } else if (order.status === 'FAILED') {
    const retryBtn = order.cdkRefunded && order.cdkCode
      ? `<div class="order-retry-wrap"><button class="btn btn-primary btn-sm" type="button" data-retry-cdk="${esc(order.cdkCode)}">使用原 CDK 重新兑换 🐾</button></div>`
      : '';
    resultBannerHtml = `
      <div class="notice-bar notice-mb notice-bad">
        <span class="notice-tag tag-bad">订阅失败</span>
        <span>${esc(briefFailureMessage(order))}${order.cdkRefunded ? ' 您的 CDK 已自动退回，可重新兑换。' : ''}</span>
      </div>
      ${retryBtn}
    `;
  } else if (order.status === 'CANCELLED') {
    resultBannerHtml = `
      <div class="notice-bar notice-mb notice-bad">
        <span class="notice-tag tag-bad">已取消</span>
        <span>该订阅订单已取消。</span>
      </div>
    `;
  }

  return `
    <div class="order-status-card">
      <div class="order-head">
        <div>
          <span class="pill ${meta.cls}">${esc(meta.text)}</span>
          <strong class="order-stage-title">${esc(meta.title)}</strong>
        </div>
        <span class="muted mono">订单号：${esc(order.orderNo)}</span>
      </div>

      <div class="progress-bar-wrap">
        <div class="progress-bar-fill pct-${meta.pct}${fillStateCls}"></div>
      </div>

      ${resultBannerHtml}
    </div>
  `;
}

// ---------- Flow Actions ----------
async function loadPublicConfig() {
  try {
    const data = await api('/api/public/config');
    state.config = data;
    const s = data.settings || {};
    document.title = s.siteName || 'Gemini AI 自助兑换中心';
    $('site-name').textContent = s.siteName || 'Gemini AI 自助兑换中心';
    $('site-subtitle').textContent = s.siteSubtitle || '';
    $('footer-copy').textContent = `${s.siteName || 'Gemini AI 自助兑换中心'} · 全自动 CDK 兑换系统`;

    if (s.announcement) {
      $('announcement-text').textContent = s.announcement;
      $('announcement-bar').classList.remove('hidden');
    }
    if (s.extensionDownloadUrl) {
      $('ext-download-btn').href = s.extensionDownloadUrl;
      $('ext-download-btn').classList.remove('hidden');
      $('ext-sep')?.classList.remove('hidden');
    }
    if (s.supportContact) {
      $('support-link').href = s.supportContact.startsWith('http') ? s.supportContact : `https://t.me/${s.supportContact.replace(/^@/, '')}`;
      $('support-link').classList.remove('hidden');
    }
    if (s.maintenanceMode) {
      $('maintenance-text').textContent = s.maintenanceMessage || '系统维护中，请稍后再试。';
      $('maintenance-banner').classList.remove('hidden');
    }

    const plans = data.plans || [];
    $('plans-strip').innerHTML = plans.map((p, idx) => renderPlanCard(p, idx)).join('');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function handleVerifyCdk() {
  const code = $('cdk-input').value.trim().toUpperCase();
  if (!code) return toast('请输入 CDK 兑换码', 'bad');
  const btn = $('btn-verify-cdk');
  btn.disabled = true;
  btn.textContent = '验证中...';
  try {
    const res = await api('/api/public/cdk/verify', {
      method: 'POST',
      body: JSON.stringify({ code })
    });
    state.verified = res;

    if (res.alreadyRedeemed && res.order) {
      toast('检测到该 CDK 已有兑换记录，正在展示实时进度', 'ok');
      showLiveOrder(res.order);
      return;
    }

    $('verified-box').classList.remove('hidden');
    $('v-plan-name').textContent = res.plan.name;
    $('v-cdk-code').textContent = res.cdk.code;
    $('v-plan-desc').textContent = res.plan.description || '';
    $('v-plan-storage').textContent = res.plan.storage || '-';
    $('v-cdk-expires').textContent = res.cdk.expiresAt ? fmtTime(res.cdk.expiresAt) : '长期有效';
    if (res.plan.badge) {
      $('v-plan-badge').textContent = res.plan.badge;
      $('v-plan-badge').classList.remove('hidden');
    } else {
      $('v-plan-badge').classList.add('hidden');
    }

    state.selectedCountry = null;
    toast('CDK 验证通过，请点击下一步授权 Google 账号', 'ok');
  } catch (err) {
    $('verified-box').classList.add('hidden');
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '验证兑换码 🐾';
  }
}

function setupOrderModeUi(plan) {
  const box = $('order-mode-box');
  const select = $('order-mode-select');
  const reuseWrap = $('use-existing-card-wrap');
  const reuseChk = $('use-existing-card');
  const last4Wrap = $('existing-card-last4-wrap');
  const last4Input = $('existing-card-last4');
  if (!box || !select) return;
  const modes = Array.isArray(plan?.supportedOrderModes) && plan.supportedOrderModes.length ? plan.supportedOrderModes : ['new'];
  const labels = {
    new: '新账号开通（默认，自动匹配卡池绑卡）',
    upgrade_annual: '已订阅同套餐升级年付（upgrade_annual）',
    upgrade_ultra: '已订阅账号升级 Ultra（upgrade_ultra）'
  };
  select.innerHTML = modes.map((m) => `<option value="${esc(m)}">${esc(labels[m] || m)}</option>`).join('');
  select.value = 'new';
  if (reuseChk) reuseChk.checked = false;
  if (last4Input) last4Input.value = '';
  last4Wrap?.classList.add('hidden');
  const hasUpgrade = modes.length > 1;
  box.classList.toggle('hidden', !hasUpgrade);
  reuseWrap?.classList.add('hidden');
}

function updateOrderModeControls(modeChanged = false) {
  const mode = $('order-mode-select')?.value || 'new';
  const isUpgrade = mode === 'upgrade_annual' || mode === 'upgrade_ultra';
  const reuseWrap = $('use-existing-card-wrap');
  const reuseChk = $('use-existing-card');
  const last4Wrap = $('existing-card-last4-wrap');
  if (reuseWrap) reuseWrap.classList.toggle('hidden', !isUpgrade);
  if (reuseChk) {
    if (!isUpgrade) reuseChk.checked = false;
    else if (modeChanged) reuseChk.checked = true;
  }
  if (last4Wrap) last4Wrap.classList.toggle('hidden', !(isUpgrade && reuseChk?.checked));
}

async function enterStep2() {
  if (!state.verified) return;
  const btn = $('btn-to-step-2');
  btn.disabled = true;
  btn.textContent = '正在分配专属会话位...';
  try {
    const res = await api('/api/public/session/slot', {
      method: 'POST',
      body: JSON.stringify({ cdkCode: state.verified.cdk.code })
    });
    state.slot = res.slot;
    state.sessionEmail = null;
    $('session-ready-bar').classList.add('hidden');
    $('s2-cdk').textContent = state.verified.cdk.code;
    $('s2-plan').textContent = state.verified.plan.name;
    setupOrderModeUi(state.verified.plan);
    if ($('google-password')) $('google-password').value = '';
    if ($('totp-secret')) $('totp-secret').value = '';

    if (res.slot.sessionId && res.slot.sessionToken) {
      try {
        history.replaceState(null, '', `${location.pathname}?s=${encodeURIComponent(res.slot.sessionId)}&t=${encodeURIComponent(res.slot.sessionToken)}`);
      } catch { /* ignore */ }
      startSlotPolling();
    }

    setStep(2);
    if (state.extConnected) {
      scanExtAccounts().catch(() => {});
    }
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '下一步：授权 Google 账号 →';
  }
}

function stopSlotPolling() {
  if (state.slotPollTimer) {
    clearInterval(state.slotPollTimer);
    state.slotPollTimer = null;
  }
}

function startSlotPolling() {
  stopSlotPolling();
  const pollOnce = async () => {
    if (!state.slot || state.sessionEmail) return;
    try {
      const res = await api(`/api/public/session/${encodeURIComponent(state.slot.id)}`);
      if (res.hasSession) {
        markSessionReady(res.email || '已同步 Google 会话');
      }
    } catch { /* ignore transient */ }
  };
  state.slotPollTimer = setInterval(pollOnce, 2500);
  if (!window.__gpFocusPollBound) {
    window.__gpFocusPollBound = true;
    window.addEventListener('focus', () => {
      if (state.slot && !state.sessionEmail) {
        api(`/api/public/session/${encodeURIComponent(state.slot.id)}`)
          .then((res) => { if (res?.hasSession) markSessionReady(res.email || '已同步 Google 会话'); })
          .catch(() => {});
      }
    });
  }
}

function markSessionReady(email) {
  stopSlotPolling();
  state.sessionEmail = email;
  $('ready-email').textContent = email;
  $('session-ready-bar').classList.remove('hidden');
  toast(`账号 ${email} 授权成功！点击「立即兑换并开通订阅」继续`, 'ok');
}

async function handleExtSync(email, btn) {
  if (!state.slot) return toast('会话位未初始化', 'bad');
  btn.disabled = true;
  btn.textContent = '授权推送中...';
  try {
    const pushed = await callExt('GP_EXT_SYNC_SLOT', {
      sessionId: state.slot.sessionId,
      sessionToken: state.slot.sessionToken,
      endpoint: `${location.origin}/api/session/${encodeURIComponent(state.slot.sessionId)}`,
      email
    }, 25000);
    if (pushed?.ok) {
      const st = await api(`/api/public/session/${encodeURIComponent(state.slot.id)}`);
      if (st.hasSession) {
        markSessionReady(st.email || email);
      } else {
        markSessionReady(email);
      }
    } else {
      toast(pushed?.message || pushed?.error || '扩展推送失败，请重试或改用手动粘贴 Cookie', 'bad');
    }
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '一键授权此账号';
  }
}

async function handleManualCookies() {
  if (!state.slot) return toast('会话位未初始化', 'bad');
  const email = $('manual-email').value.trim();
  const rawCookies = $('manual-cookies').value.trim();
  if (!rawCookies) return toast('请粘贴 Google Cookie 内容', 'bad');
  const btn = $('btn-push-manual-cookies');
  btn.disabled = true;
  btn.textContent = '校验并绑定中...';
  try {
    const res = await api(`/api/public/session/${encodeURIComponent(state.slot.id)}/cookies`, {
      method: 'POST',
      body: JSON.stringify({ email, rawCookies })
    });
    markSessionReady(res.email);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '校验并绑定账号会话';
  }
}

async function handleSubmitRedeem() {
  if (!state.verified || !state.slot) return;
  const orderMode = $('order-mode-select')?.value || 'new';
  const useExistingCard = Boolean($('use-existing-card')?.checked && orderMode !== 'new');
  const cardLast4 = useExistingCard ? String($('existing-card-last4')?.value || '').trim() : '';
  if (useExistingCard && cardLast4 && !/^\d{4}$/.test(cardLast4)) {
    return toast('已绑卡尾号须为 4 位纯数字（或留空）', 'bad');
  }
  const googlePassword = String($('google-password')?.value || '');
  const totpSecret = String($('totp-secret')?.value || '').trim();
  const btn = $('btn-submit-redeem');
  btn.disabled = true;
  btn.textContent = useExistingCard ? '正在提交升级订阅...' : '正在调度卡池并提交开通...';
  try {
    const body = {
      cdkCode: state.verified.cdk.code,
      slotId: state.slot.id,
      orderMode,
      useExistingCard,
      ...(cardLast4 ? { cardLast4 } : {}),
      ...(googlePassword ? { googlePassword } : {}),
      ...(totpSecret ? { totpSecret } : {})
    };
    const res = await api('/api/public/redeem', {
      method: 'POST',
      body: JSON.stringify(body)
    });
    if ($('google-password')) $('google-password').value = '';
    if ($('totp-secret')) $('totp-secret').value = '';
    toast('订单已提交，正在为您自动开通订阅', 'ok');
    showLiveOrder(res.order);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '立即兑换并开通订阅 🐾';
  }
}

function stopThreeDsPolling() {
  if (state.threeDsPollTimer) {
    clearInterval(state.threeDsPollTimer);
    state.threeDsPollTimer = null;
  }
}

function stopOrderPolling() {
  stopThreeDsPolling();
  if (state.orderPollTimer) {
    clearInterval(state.orderPollTimer);
    state.orderPollTimer = null;
  }
}

async function fetchThreeDsScreenshot(orderNo, force = false) {
  if (!state.activeCdk) return;
  const ver = state.activeOrder?.threeDs?.screenshotVersion ?? 0;
  if (!force && state.threeDsOrderNo === orderNo && state.threeDsScreenshotVersion === ver && state.threeDsImageDataUrl) {
    return;
  }
  try {
    const res = await api(`/api/public/orders/${encodeURIComponent(orderNo)}/3ds/screenshot?cdk=${encodeURIComponent(state.activeCdk)}&format=base64`);
    if (res?.dataUrl) {
      state.threeDsOrderNo = orderNo;
      state.threeDsScreenshotVersion = res.screenshotVersion ?? ver;
      state.threeDsImageDataUrl = res.dataUrl;
      const img = $('tds-screen-img');
      if (img) {
        img.src = res.dataUrl;
      } else if (state.activeOrder?.stage === 'AWAITING_3DS') {
        renderLiveOrderPreserveOtp(state.activeOrder);
      }
    }
  } catch { /* ignore transient */ }
}

function renderLiveOrderPreserveOtp(order) {
  const prevOtpEl = $('tds-otp-input');
  const prevOtpVal = prevOtpEl ? prevOtpEl.value : '';
  const hadFocus = Boolean(prevOtpEl && document.activeElement === prevOtpEl);
  $('live-order-box').innerHTML = renderOrderCard(order);
  if (prevOtpVal && $('tds-otp-input')) {
    $('tds-otp-input').value = prevOtpVal;
    if (hadFocus) $('tds-otp-input').focus();
  }
}

function startThreeDsPolling(orderNo) {
  if (!state.activeCdk) return;
  if (state.threeDsPollTimer && state.threeDsOrderNo === orderNo) return;
  stopThreeDsPolling();
  state.threeDsOrderNo = orderNo;
  const pollThreeDs = async () => {
    if (!state.activeOrder || state.activeOrder.orderNo !== orderNo || state.activeOrder.stage !== 'AWAITING_3DS') {
      stopThreeDsPolling();
      return;
    }
    try {
      const res = await api(`/api/public/orders/${encodeURIComponent(orderNo)}/3ds?cdk=${encodeURIComponent(state.activeCdk)}`);
      if (res?.threeDs) {
        const prev = state.activeOrder.threeDs || {};
        const next = res.threeDs;
        state.activeOrder = { ...state.activeOrder, threeDs: next };
        const structureChanged = prev.phase !== next.phase
          || Boolean(prev.hasCodeInput) !== Boolean(next.hasCodeInput)
          || JSON.stringify(prev.buttons || []) !== JSON.stringify(next.buttons || [])
          || prev.message !== next.message;
        if (structureChanged) {
          renderLiveOrderPreserveOtp(state.activeOrder);
        } else if ($('tds-countdown')) {
          $('tds-countdown').textContent = fmtCountdown(next.expiresAt);
        }
        if (next.hasScreenshot && (next.screenshotVersion !== state.threeDsScreenshotVersion || !state.threeDsImageDataUrl)) {
          await fetchThreeDsScreenshot(orderNo, true);
        }
      }
    } catch { /* ignore transient */ }
  };
  pollThreeDs();
  state.threeDsPollTimer = setInterval(pollThreeDs, 2000);
}

async function handleThreeDsAction(orderNo, payload, btn) {
  if (!state.activeCdk) return toast('请使用 CDK 验证后执行 3DS 操作', 'bad');
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/public/orders/${encodeURIComponent(orderNo)}/3ds/action`, {
      method: 'POST',
      body: JSON.stringify({ cdk: state.activeCdk, ...payload })
    });
    if (res?.threeDs && state.activeOrder?.orderNo === orderNo) {
      state.activeOrder = { ...state.activeOrder, threeDs: res.threeDs };
      renderLiveOrderPreserveOtp(state.activeOrder);
    }
    toast(payload.action === 'cancel' ? '已提交取消 3DS 验证' : '操作已发送，正在同步最新验证画面...', 'ok');
    setTimeout(() => fetchThreeDsScreenshot(orderNo, true), 900);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleRegionConfirmAction(orderNo, action, confirmRegion, btn) {
  if (!state.activeCdk) return toast('请使用 CDK 验证后执行操作', 'bad');
  if (btn) btn.disabled = true;
  try {
    await api(`/api/public/orders/${encodeURIComponent(orderNo)}/region-confirm`, {
      method: 'POST',
      body: JSON.stringify({
        cdk: state.activeCdk,
        action,
        ...(action === 'continue' && confirmRegion ? { confirmRegion } : {})
      })
    });
    toast(action === 'continue' ? `已确认按锁定地区 ${confirmRegion} 继续付款` : '已提交取消锁区订单', 'ok');
    const refreshed = await api(orderLookupUrl(orderNo));
    if (refreshed?.order) showLiveOrder(refreshed.order);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function maybeAutoSyncCardRetry(order) {
  if (!order || order.stage !== 'CARD_RETRY_NEED_SESSION' || !order.retrySlot) return;
  const rs = order.retrySlot;
  if (state.handledRetrySlots.has(rs.id)) return;
  state.handledRetrySlots.add(rs.id);

  // 同步地址栏参数，兼容用户手动通过扩展弹窗点击推送
  if (rs.sessionId && rs.sessionToken) {
    try {
      history.replaceState(null, '', `${location.pathname}?s=${encodeURIComponent(rs.sessionId)}&t=${encodeURIComponent(rs.sessionToken)}`);
    } catch { /* ignore */ }
  }

  if (!state.extConnected) {
    await detectExtension().catch(() => {});
  }
  if (!state.extConnected || !rs.email) return;

  toast('原卡支付失败，正在自动同步账号并切换备用卡重试...', 'info');
  try {
    const pushed = await callExt('GP_EXT_SYNC_SLOT', {
      sessionId: rs.sessionId,
      sessionToken: rs.sessionToken,
      endpoint: `${location.origin}/api/session/${encodeURIComponent(rs.sessionId)}`,
      email: rs.email
    }, 25000);
    if (pushed?.ok) {
      const res = await api(`/api/public/orders/${encodeURIComponent(order.orderNo)}/retry-card`, {
        method: 'POST',
        body: JSON.stringify({ slotId: rs.id, cdk: state.activeCdk || '' })
      });
      if (res?.order) {
        state.activeOrder = res.order;
        $('live-order-box').innerHTML = renderOrderCard(res.order);
        toast('已自动切换备用卡并重新提交订阅！', 'ok');
      }
    }
  } catch {
    // 若自动同步失败，用户仍可通过扩展弹窗手动推送，后端轮询会自动接续
  }
}

function orderLookupUrl(orderNo) {
  const cdk = state.activeCdk ? `&cdk=${encodeURIComponent(state.activeCdk)}` : '';
  return `/api/public/orders/lookup?q=${encodeURIComponent(orderNo)}${cdk}`;
}

function showLiveOrder(order) {
  stopSlotPolling();
  if (order?.cdkCode && !order.redacted) state.activeCdk = order.cdkCode;
  if (state.threeDsOrderNo && state.threeDsOrderNo !== order?.orderNo) {
    state.threeDsScreenshotVersion = -1;
    state.threeDsImageDataUrl = '';
  }
  state.activeOrder = order;
  setStep(3);
  renderLiveOrderPreserveOtp(order);
  maybeAutoSyncCardRetry(order);
  if (order.status === 'RUNNING' && order.stage === 'AWAITING_3DS' && !order.redacted) {
    startThreeDsPolling(order.orderNo);
  } else {
    stopThreeDsPolling();
  }
  if (['PENDING', 'SUBMITTING', 'RUNNING'].includes(order.status)) {
    startOrderPolling(order.orderNo);
  } else {
    stopOrderPolling();
  }
}

function startOrderPolling(orderNo) {
  if (state.orderPollTimer) {
    clearInterval(state.orderPollTimer);
    state.orderPollTimer = null;
  }
  state.orderPollTimer = setInterval(async () => {
    try {
      const res = await api(orderLookupUrl(orderNo));
      const prev = state.activeOrder;
      state.activeOrder = res.order;
      const stayingIn3ds = prev?.stage === 'AWAITING_3DS' && res.order.stage === 'AWAITING_3DS' && res.order.status === 'RUNNING';
      if (!stayingIn3ds) {
        renderLiveOrderPreserveOtp(res.order);
      }
      if (res.order.status === 'RUNNING' && res.order.stage === 'AWAITING_3DS' && !res.order.redacted) {
        startThreeDsPolling(res.order.orderNo);
      } else {
        stopThreeDsPolling();
      }
      maybeAutoSyncCardRetry(res.order);
      if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(res.order.status)) {
        stopOrderPolling();
        toast(res.order.status === 'SUCCESS' ? '恭喜，订阅已成功激活！' : '订单执行结束，请查看状态详情', res.order.status === 'SUCCESS' ? 'ok' : 'bad');
      }
    } catch { /* ignore transient */ }
  }, 3000);
}

async function handleLookup() {
  const q = $('lookup-input').value.trim();
  if (!q) return toast('请输入订单号或 CDK 兑换码', 'bad');
  const btn = $('btn-lookup');
  btn.disabled = true;
  btn.textContent = '查询中...';
  try {
    const res = await api(`/api/public/orders/lookup?q=${encodeURIComponent(q)}`);
    $('lookup-result').classList.remove('hidden');
    $('lookup-result').innerHTML = renderOrderCard(res.order);
  } catch (err) {
    $('lookup-result').classList.add('hidden');
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '立即查询 🐾';
  }
}

// ---------- Events ----------
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

document.querySelectorAll('.auth-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.authMode;
    document.querySelectorAll('.auth-tab').forEach((b) => b.classList.toggle('active', b === btn));
    $('auth-panel-ext').classList.toggle('hidden', mode !== 'ext');
    $('auth-panel-cookie').classList.toggle('hidden', mode !== 'cookie');
  });
});

function applyPortalTheme(mode) {
  const resolved = mode === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = resolved;
  const btn = $('theme-toggle');
  if (btn) {
    btn.textContent = resolved === 'dark' ? '切换主题 ☀️' : '切换主题 🌙';
    btn.title = resolved === 'dark' ? '当前：暖棕深色（点击切换浅色）' : '当前：奶霜浅色（点击切换深色）';
  }
}

$('theme-toggle').addEventListener('click', () => {
  const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const next = cur === 'dark' ? 'light' : 'dark';
  localStorage.setItem('portal_theme_v2', next);
  applyPortalTheme(next);
});

$('btn-verify-cdk').addEventListener('click', handleVerifyCdk);
$('cdk-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleVerifyCdk(); });
$('btn-to-step-2').addEventListener('click', enterStep2);
$('btn-back-step-1').addEventListener('click', () => { stopSlotPolling(); setStep(1); });
$('btn-scan-ext-accounts')?.addEventListener('click', async () => {
  const btn = $('btn-scan-ext-accounts');
  btn.disabled = true;
  btn.textContent = '扫描中...';
  try {
    await scanExtAccounts();
  } finally {
    btn.disabled = false;
    btn.textContent = '重新扫描账号';
  }
});
$('btn-check-ext-slot')?.addEventListener('click', async () => {
  if (!state.slot) return toast('会话位未初始化', 'bad');
  try {
    const res = await api(`/api/public/session/${encodeURIComponent(state.slot.id)}`);
    if (res.hasSession) {
      markSessionReady(res.email || '已同步 Google 会话');
    } else {
      toast('暂未收到插件推送，请点开浏览器右上角扩展点击「推送选中账号」', 'bad');
    }
  } catch (err) {
    toast(err.message, 'bad');
  }
});
$('btn-push-manual-cookies').addEventListener('click', handleManualCookies);
$('btn-submit-redeem').addEventListener('click', handleSubmitRedeem);
$('order-mode-select')?.addEventListener('change', () => updateOrderModeControls(true));
$('use-existing-card')?.addEventListener('change', () => updateOrderModeControls(false));
$('btn-refresh-order').addEventListener('click', async () => {
  if (!state.activeOrder) return;
  try {
    const res = await api(orderLookupUrl(state.activeOrder.orderNo));
    showLiveOrder(res.order);
    toast('已刷新最新状态', 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
});
$('btn-new-redeem').addEventListener('click', () => {
  stopOrderPolling();
  stopSlotPolling();
  state.verified = null;
  state.slot = null;
  state.sessionEmail = null;
  state.activeOrder = null;
  state.activeCdk = null;
  $('cdk-input').value = '';
  $('verified-box').classList.add('hidden');
  setStep(1);
});
$('btn-lookup').addEventListener('click', handleLookup);
$('lookup-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleLookup(); });

document.addEventListener('click', (e) => {
  const syncBtn = e.target.closest('[data-sync-email]');
  if (syncBtn) handleExtSync(syncBtn.dataset.syncEmail, syncBtn);
  const tdsBtn = e.target.closest('[data-tds-action]');
  if (tdsBtn) {
    const panel = tdsBtn.closest('[data-order-no]');
    const orderNo = panel?.dataset.orderNo || state.activeOrder?.orderNo;
    const action = tdsBtn.dataset.tdsAction;
    if (orderNo && action) {
      if (action === 'submit_code') {
        const code = String($('tds-otp-input')?.value || '').trim();
        if (!code) return toast('请输入 3DS 验证码', 'bad');
        handleThreeDsAction(orderNo, { action: 'submit_code', code }, tdsBtn);
      } else if (action === 'click_button') {
        handleThreeDsAction(orderNo, { action: 'click_button', label: tdsBtn.dataset.tdsLabel || '' }, tdsBtn);
      } else {
        handleThreeDsAction(orderNo, { action }, tdsBtn);
      }
    }
    return;
  }
  const tdsImg = e.target.closest('[data-tds-click-screen]');
  if (tdsImg) {
    const rect = tdsImg.getBoundingClientRect();
    const orderNo = tdsImg.closest('[data-order-no]')?.dataset.orderNo || state.activeOrder?.orderNo;
    if (orderNo && rect.width > 0 && rect.height > 0) {
      const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
      handleThreeDsAction(orderNo, { action: 'click_point', x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) });
    }
    return;
  }
  const rcBtn = e.target.closest('[data-rc-action]');
  if (rcBtn) {
    const panel = rcBtn.closest('[data-order-no]');
    const orderNo = panel?.dataset.orderNo || state.activeOrder?.orderNo;
    const action = rcBtn.dataset.rcAction;
    const region = rcBtn.dataset.rcRegion || '';
    if (orderNo && action) {
      handleRegionConfirmAction(orderNo, action, region, rcBtn);
    }
    return;
  }
  const retryBtn = e.target.closest('[data-retry-cdk]');
  if (retryBtn) {
    const code = String(retryBtn.dataset.retryCdk || '').trim();
    if (code) {
      stopOrderPolling();
      stopSlotPolling();
      clearUrlSlotParams();
      state.activeOrder = null;
      state.slot = null;
      state.sessionEmail = null;
      switchView('redeem');
      setStep(1);
      $('cdk-input').value = code;
      handleVerifyCdk();
    }
  }
  const copyBtn = e.target.closest('[data-copy]');
  if (copyBtn) {
    const text = $(copyBtn.dataset.copy)?.textContent || '';
    navigator.clipboard?.writeText(text).then(() => toast('已复制到剪贴板', 'ok'));
  }
});

function clearUrlSlotParams() {
  try {
    const params = new URLSearchParams(location.search);
    if (!params.has('s') && !params.has('t')) return;
    params.delete('s');
    params.delete('t');
    const qs = params.toString();
    history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash || ''}`);
  } catch { /* ignore */ }
}

// Init (default to warm cream light theme matching the visual design)
(() => {
  clearUrlSlotParams();
  applyPortalTheme(localStorage.getItem('portal_theme_v2') || 'light');
  loadPublicConfig();
  detectExtension();
  const recheckIfDisconnected = () => {
    if (!state.extConnected && !document.hidden) detectExtension();
  };
  document.addEventListener('visibilitychange', recheckIfDisconnected);
  window.addEventListener('focus', recheckIfDisconnected);
})();
