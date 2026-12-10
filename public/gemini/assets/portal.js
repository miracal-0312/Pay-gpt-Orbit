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

function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '-';
  const sec = Math.max(0, Math.round(Number(ms) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

function orderDurationText(order) {
  let ms = order?.durationMs;
  if ((ms === null || ms === undefined) && order?.createdAt) {
    const start = new Date(order.createdAt).getTime();
    const end = ['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status) && (order.finishedAt || order.updatedAt)
      ? new Date(order.finishedAt || order.updatedAt).getTime()
      : Date.now();
    if (Number.isFinite(start) && Number.isFinite(end)) ms = Math.max(0, end - start);
  }
  const text = fmtDuration(ms);
  return ['PENDING', 'SUBMITTING', 'RUNNING'].includes(order?.status) ? `已用时 ${text}` : text;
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

// ---------- Extension Bridge (KC-GPAY-HH) ----------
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

function renderFailureRecovery(order) {
  if (!order || order.status !== 'FAILED') return '';
  const code = String(order.errorCode || '').toUpperCase();
  const msg = String(order.errorMessage || '');
  const retryBtn = order.cdkRefunded && order.cdkCode
    ? `<div class="recovery-actions"><button class="btn btn-primary btn-sm" type="button" data-retry-cdk="${esc(order.cdkCode)}">使用原 CDK 重新兑换 🐾</button></div>`
    : '';

  if (code === 'VERIFY_IDENTITY' || code === 'CARD_NUMBER_FIELD_NOT_FOUND' || /Verify it'?s you/i.test(msg)) {
    return `
      <div class="recovery-box recovery-warn">
        <div class="recovery-title">🛡️ 如何快速解决 Google 身份验证（Verify it's you）？</div>
        <ol class="recovery-steps">
          <li>在当前浏览器打开 <a href="https://payments.google.com/" target="_blank" rel="noopener">Google 付款中心 ↗</a> 与 <a href="https://myaccount.google.com/security" target="_blank" rel="noopener">账号安全中心 ↗</a>（确认已登录目标 Google 账号）；</li>
          <li>若弹出「验证您的身份 / Verify it's you」或安全提醒，请先手动完成验证并点击「是我本人」；</li>
          <li>确认可正常打开付款中心后，点击下方按钮回到兑换流程，用 <strong>Hajimi</strong> 插件重新推送最新登录态即可。</li>
        </ol>
        ${retryBtn}
      </div>
    `;
  }

  if (code === 'REGION_LOCKED' || /付款资料.*锁|支付资料.*限/.test(msg)) {
    return `
      <div class="recovery-box recovery-warn">
        <div class="recovery-title">🌍 账号付款资料锁区？1 分钟关闭旧付款资料</div>
        <ol class="recovery-steps">
          <li>打开 <a href="https://payments.google.com/gp/w/home/settings" target="_blank" rel="noopener">Google 付款资料设置 ↗</a>，滑到页面最底部点击「关闭付款资料（Close payments profile）」；</li>
          <li>验证密码并任选原因确认关闭（顶部若有多个付款资料，请逐个关闭）；</li>
          <li>完成后访问 <a href="https://play.google.com/" target="_blank" rel="noopener">play.google.com ↗</a> 刷新一下，再点击下方按钮重新推送账号提交。</li>
        </ol>
        ${retryBtn}
      </div>
    `;
  }

  if (code === 'CARD_3DS_REQUIRED' || /\b3DS\b/i.test(msg)) {
    return `
      <div class="recovery-box">
        <div class="recovery-title">💳 触发发卡行 3DS 验证说明</div>
        <p class="recovery-note">自动开通引擎无法代为点击银行 3DS 弹窗，系统已自动退回您的 CDK 且未扣款。您可以直接点击下方重试，或联系客服协助切换免 3DS 通道。</p>
        ${retryBtn}
      </div>
    `;
  }

  if (retryBtn) {
    return `
      <div class="recovery-box">
        <div class="recovery-title">🔄 您的 CDK 已自动退回</div>
        <p class="recovery-note">本次未消耗兑换码，排查完账号状态后可直接点击下方按钮重新发起兑换。</p>
        ${retryBtn}
      </div>
    `;
  }
  return '';
}

function renderOrderCard(order) {
  const statusMap = {
    PENDING: { cls: 'pill-warn', text: '排队等待', pct: 20 },
    SUBMITTING: { cls: 'pill-warn', text: '提交中', pct: 30 },
    RUNNING: { cls: 'pill-accent', text: '自动开通中', pct: 65 },
    SUCCESS: { cls: 'pill-ok', text: '开通成功', pct: 100 },
    FAILED: { cls: 'pill-bad', text: '开通失败', pct: 100 },
    CANCELLED: { cls: 'pill-bad', text: '已取消', pct: 100 }
  };
  const meta = statusMap[order.status] || { cls: 'pill-accent', text: order.status, pct: 50 };
  const eventsHtml = (order.events || []).map((ev) => `
    <div class="tl-item">
      <span class="tl-time">${esc(fmtTime(ev.at))}</span>
      <strong>${esc(ev.detail || ev.stage)}</strong>
    </div>
  `).join('');

  return `
    <div class="order-status-card">
      <div class="order-head">
        <div>
          <span class="pill ${meta.cls}">${esc(meta.text)}</span>
          <strong class="order-stage-title">${esc(order.stageLabel || meta.text)}</strong>
        </div>
        <span class="muted mono">订单号：${esc(order.orderNo)}</span>
      </div>

      <div class="progress-bar-wrap">
        <div class="progress-bar-fill pct-${meta.pct}${order.status === 'FAILED' ? ' fill-bad' : order.status === 'SUCCESS' ? ' fill-ok' : ''}"></div>
      </div>

      <div class="order-grid">
        <div class="order-cell"><span>兑换码</span><strong class="mono">${esc(order.cdkCode)}</strong></div>
        <div class="order-cell"><span>订阅套餐</span><strong>${esc(order.planName)}</strong></div>
        <div class="order-cell"><span>Google 账号</span><strong class="mono">${esc(order.email || '同步中')}</strong></div>
        <div class="order-cell"><span>执行用时</span><strong>${esc(orderDurationText(order))}</strong></div>
      </div>

      ${order.stage === 'CARD_RETRY_NEED_SESSION' ? `
        <div class="notice-bar notice-mb">
          <span class="notice-tag">自动换卡重试</span>
          <span>原支付卡异常，系统正在为您自动切换备用卡重试订阅（如未自动同步，请点开右上角浏览器扩展点击「推送选中账号」即可继续）。</span>
        </div>
      ` : ''}

      ${order.status === 'FAILED' ? `
        <div class="notice-bar notice-mb ${(order.errorCode === 'REGION_LOCKED' || order.errorCode === 'VERIFY_IDENTITY') ? 'notice-warn' : 'notice-bad'}">
          <span class="notice-tag ${(order.errorCode === 'REGION_LOCKED' || order.errorCode === 'VERIFY_IDENTITY') ? 'tag-warn' : 'tag-bad'}">${order.errorCode === 'REGION_LOCKED' ? `锁区拦截${order.lockedRegion ? ` (${esc(order.lockedRegion)})` : ''}` : order.errorCode === 'VERIFY_IDENTITY' ? '需要身份验证' : '失败原因'}</span>
          <span>${esc((order.errorMessage || order.stageLabel || order.errorCode || '执行异常').replace(/[（(]\s*不退(?:还)?次数\s*[）)]/g, '').trim())}${order.cdkRefunded ? ' · 您的 CDK 已自动释放，可重新提交兑换。' : ''}</span>
        </div>
        ${renderFailureRecovery(order)}
      ` : ''}

      ${order.status === 'SUCCESS' ? `
        <div class="notice-bar notice-mb notice-ok">
          <span class="notice-tag tag-ok">开通完成</span>
          <span>Google AI 订阅已成功激活！请前往 <a href="https://gemini.google.com" target="_blank" rel="noopener" class="ok-link">gemini.google.com</a> 或 <a href="https://one.google.com" target="_blank" rel="noopener" class="ok-link">one.google.com</a> 刷新确认会员权益。</span>
        </div>
      ` : ''}

      <div class="timeline">${eventsHtml || '<div class="muted">等待执行事件...</div>'}</div>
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
      endpoint: '',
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
  const btn = $('btn-submit-redeem');
  btn.disabled = true;
  btn.textContent = '正在调度卡池并提交开通...';
  try {
    const res = await api('/api/public/redeem', {
      method: 'POST',
      body: JSON.stringify({
        cdkCode: state.verified.cdk.code,
        slotId: state.slot.id
      })
    });
    toast('订单已提交，正在为您自动开通订阅', 'ok');
    showLiveOrder(res.order);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '立即兑换并开通订阅 🐾';
  }
}

function stopOrderPolling() {
  if (state.orderPollTimer) {
    clearInterval(state.orderPollTimer);
    state.orderPollTimer = null;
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
      endpoint: '',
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
  state.activeOrder = order;
  setStep(3);
  $('live-order-box').innerHTML = renderOrderCard(order);
  maybeAutoSyncCardRetry(order);
  if (['PENDING', 'SUBMITTING', 'RUNNING'].includes(order.status)) {
    startOrderPolling(order.orderNo);
  } else {
    stopOrderPolling();
  }
}

function startOrderPolling(orderNo) {
  stopOrderPolling();
  state.orderPollTimer = setInterval(async () => {
    try {
      const res = await api(orderLookupUrl(orderNo));
      state.activeOrder = res.order;
      $('live-order-box').innerHTML = renderOrderCard(res.order);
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
