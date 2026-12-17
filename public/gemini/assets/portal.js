const $ = (id) => document.getElementById(id);

const state = {
  config: null,
  verified: null,
  selectedCountry: '',
  slot: null,
  slotExpired: false,
  slotCountdownTimer: null,
  sessionEmail: null,
  sessionCookieCount: 0,
  activeOrder: null,
  activeCdk: null,
  orderPollTimer: null,
  slotPollTimer: null,
  threeDsPollTimer: null,
  uiCountdownTimer: null,
  threeDsOrderNo: null,
  threeDsScreenshotVersion: -1,
  threeDsImageDataUrl: '',
  extConnected: false,
  extInfo: null,
  extPending: new Map(),
  handledRetrySlots: new Set(),
  allPlans: [],
  planFilter: 'all',
  userTouchedCdk: false
};

const PLAN_CAT_ASSETS = [
  '/assets/cats/cat-plan1.png',
  '/assets/cats/cat-plan2.png',
  '/assets/cats/cat-plan3.png'
];

const PLAN_TIER_CAT = {
  PLUS: '/assets/cats/cat-plan1.png',
  PRO: '/assets/cats/cat-plan2.png',
  ULTRA: '/assets/cats/cat-plan3.png'
};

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

function fmtDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const sec = Math.max(1, Math.round(n / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

function isValidTotpSecretClient(raw) {
  const text = String(raw || '').trim();
  if (!text) return true;
  if (/^otpauth:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      const secret = String(parsed.searchParams.get('secret') || '').replace(/[\s-]+/g, '').toUpperCase();
      return /^[A-Z2-7]{8,128}=*$/.test(secret);
    } catch {
      return false;
    }
  }
  const cleaned = text.replace(/[\s-]+/g, '').toUpperCase();
  return /^[A-Z2-7]{8,128}=*$/.test(cleaned);
}

function formatPlanModesSummary(plan) {
  const modes = Array.isArray(plan?.supportedOrderModes) ? plan.supportedOrderModes : ['new'];
  if (modes.includes('upgrade_annual')) return '新号开通 / 同套餐升级年付';
  if (modes.includes('upgrade_ultra')) return '新号开通 / 已绑卡升级 Ultra';
  return '新号绑卡开通';
}

function formatPlanBillingSummary(plan) {
  if (!plan) return '-';
  if (plan.billingPeriod === 'annual') return '年付订阅';
  if (String(plan.tier || '').toUpperCase() === 'ULTRA') return '月付订阅（仅支持月付）';
  return '月付订阅';
}

function markExtConnected(info) {
  state.extConnected = true;
  state.extInfo = info || {};
  const latestVer = state.config?.extension?.version || '';
  const curVer = info?.version || '';
  const needsUpdate = Boolean(latestVer && curVer && compareSemver(curVer, latestVer) < 0);
  $('ext-badge').classList.add('connected');
  $('ext-badge-text').textContent = needsUpdate
    ? `已连接 v${curVer}（有新版 v${latestVer}）`
    : `已连接扩展${curVer ? ` v${curVer}` : ''}`;
  if ($('ext-card-title')) {
    $('ext-card-title').textContent = `已连接浏览器插件${info?.name ? ` (${info.name})` : ''} · 请点开插件推送账号`;
    $('ext-card-desc').textContent = needsUpdate
      ? `当前插件版本 v${curVer} 低于推荐版本 v${latestVer}，建议右上角下载更新以获得最佳兼容性；您仍可直接点击「扫描已登录账号」或点开扩展「推送选中账号」。`
      : '请点击浏览器右上角扩展图标，选择要充值的 Google 账号并点击「推送选中账号」，推送后本页自动进入就绪状态。';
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

const TUTORIAL_VIDEOS = {
  redeem: {
    src: '/assets/videos/tutorial-redeem.mp4?v=2.11.0',
    poster: '/assets/videos/tutorial-redeem-poster.jpg?v=2.11.0',
    chapters: [
      { t: 0, label: '00:00 1. 安装插件' },
      { t: 6, label: '00:06 2. 验证 CDK' },
      { t: 13, label: '00:13 3. 推送登录态' },
      { t: 21, label: '00:21 4. 选办理模式' },
      { t: 28, label: '00:28 5. 3DS / 锁区' },
      { t: 36, label: '00:36 6. 开通成功' }
    ]
  },
  unlock: {
    src: '/assets/videos/tutorial-unlock-region.mp4?v=2.11.0',
    poster: '/assets/videos/tutorial-unlock-region-poster.jpg?v=2.11.0',
    chapters: [
      { t: 0, label: '00:00 1. 活动 → 设置' },
      { t: 9, label: '00:09 2. 查付款资料 ID' },
      { t: 16, label: '00:16 3. 关闭付款资料' },
      { t: 24, label: '00:24 4. 排查有效订阅' },
      { t: 36, label: '00:36 5. 刷新与提醒' }
    ]
  }
};

let activeVideoKey = 'redeem';

function renderVideoChapters(key, currentTime = 0) {
  const wrap = $('guide-video-chapters');
  const spec = TUTORIAL_VIDEOS[key];
  if (!wrap || !spec) return;
  let activeIdx = 0;
  for (let i = 0; i < spec.chapters.length; i += 1) {
    if (currentTime >= spec.chapters[i].t - 0.15) activeIdx = i;
  }
  wrap.innerHTML = spec.chapters.map((ch, idx) => (
    `<button class="video-chapter-btn${idx === activeIdx ? ' active' : ''}" type="button" data-seek-sec="${ch.t}">${esc(ch.label)}</button>`
  )).join('');
}

function selectTutorialVideo(key, { autoPlay = false } = {}) {
  const spec = TUTORIAL_VIDEOS[key];
  if (!spec) return;
  activeVideoKey = key;
  document.querySelectorAll('.video-tab').forEach((btn) => {
    const isAct = btn.dataset.videoKey === key;
    btn.classList.toggle('active', isAct);
    btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
  });
  const player = $('guide-video-player');
  const srcEl = $('guide-video-src');
  if (player) {
    player.pause();
    player.poster = spec.poster;
    if (srcEl) {
      srcEl.src = spec.src;
    } else {
      player.src = spec.src;
    }
    player.load();
    if (autoPlay) {
      player.play().catch(() => {});
    }
  }
  renderVideoChapters(key, 0);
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
  const tier = String(p.tier || '').toUpperCase();
  const catImg = PLAN_TIER_CAT[tier] || PLAN_CAT_ASSETS[index % PLAN_CAT_ASSETS.length];
  const tierCls = tier === 'ULTRA' ? ' tier-ultra' : tier === 'PRO' ? ' tier-pro' : ' tier-plus';
  const badgeCls = tier === 'ULTRA' ? 'pill pill-ultra' : 'pill pill-accent';
  const rawFeatures = String(p.description || '')
    .split(/\s*[+＋]\s*|\n+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const featuresHtml = rawFeatures.length
    ? `<ul class="plan-features">${rawFeatures.map((f) => `<li><span class="feat-paw" aria-hidden="true">🐾</span><span>${esc(f)}</span></li>`).join('')}</ul>`
    : `<p class="muted plan-desc-fallback">${esc(p.description || '')}</p>`;

  const modes = Array.isArray(p.supportedOrderModes) ? p.supportedOrderModes : ['new'];
  const capTags = [];
  if (modes.includes('upgrade_annual')) capTags.push('支持同套餐升级年付');
  else if (modes.includes('upgrade_ultra')) capTags.push('支持已绑卡升级 Ultra');
  if (tier === 'ULTRA') capTags.push('仅支持月付');
  capTags.push('自动关续费');
  const capHtml = `<div class="plan-cap-tags">${capTags.map((t) => `<span class="plan-cap-tag">${esc(t)}</span>`).join('')}</div>`;

  return `
    <div class="plan-mini${tierCls}">
      <div class="plan-mini-hero">
        ${p.badge ? `<span class="${badgeCls} plan-mini-badge">${esc(p.badge)}</span>` : ''}
        <img class="plan-cat-img" src="${catImg}" alt="">
        <div class="plan-mini-top">
          <h3>${esc(p.name)}</h3>
        </div>
        <div class="plan-mini-meta">${esc(p.storage || '')}${p.displayPrice ? ` · ${esc(p.displayPrice)}` : ''}</div>
      </div>
      <div class="plan-mini-body">
        ${featuresHtml}
        ${capHtml}
      </div>
    </div>
  `;
}

function renderFilteredPlans() {
  const strip = $('plans-strip');
  if (!strip) return;
  const filter = state.planFilter || 'all';
  const list = (state.allPlans || []).filter((p) => {
    if (filter === 'monthly') return p.billingPeriod !== 'annual';
    if (filter === 'annual') return p.billingPeriod === 'annual';
    return true;
  });
  strip.innerHTML = list.map((p, idx) => renderPlanCard(p, idx)).join('');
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
  if (code === 'SUBSCRIBE_REAUTH_BAD_PASSWORD') {
    return '订阅未成功：Google Play 结账二次验证密码不正确，请核对后重试。';
  }
  if (code === 'SUBSCRIBE_2FA_REQUIRED') {
    return '订阅未成功：Google Play 结账触发两步验证（2FA），请在提交时填写可选 2FA 密钥或先在浏览器完成验证后重试。';
  }
  if (code === 'SUBSCRIBE_REAUTH_CHALLENGE') {
    return '订阅未成功：Google Play 结账触发安全验证挑战，请先在当前浏览器完成验证并重新推送最新登录态后重试。';
  }
  if (code.startsWith('SUBSCRIBE_REAUTH_')) {
    return '订阅未成功：Google Play 结账触发二次验密或 2FA，请先在浏览器完成验证或在提交时填写可选密码/2FA 密钥后重试。';
  }
  if (code === 'REGION_LOCKED_CANCELLED') {
    return '已取消本次锁区订单，未扣款。';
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

function renderRecoveryBox(order) {
  if (!order || !['FAILED', 'CANCELLED'].includes(order.status)) return '';
  const code = String(order.errorCode || '').toUpperCase();
  const locked = order.lockedRegion || '';

  if (code === 'CHARGE_PENDING_CHECK' || order.chargeSubmitted) {
    return `
      <div class="recovery-box recovery-warn">
        <div class="recovery-title">⚠️ 扣款待确认处理指引（请勿重复下单）</div>
        <ol class="recovery-steps">
          <li>Google Pay「活动」里显示的「待处理 / Pending」仅为银行预授权，<strong>不代表订阅已开通</strong>。</li>
          <li>请先登录 <a href="https://one.google.com/" target="_blank" rel="noopener">one.google.com ↗</a> 或 Google Play「订阅及服务」核对会员是否生效。</li>
          <li>为避免重复扣款，系统已暂存本次 CDK；若核对确认未开通，请将订单号 <code>${esc(order.orderNo)}</code> 发给客服核查。</li>
        </ol>
      </div>
    `;
  }
  if (code === 'REGION_LOCKED' || code === 'REGION_CONFIRM_TIMEOUT' || code === 'REGION_LOCKED_CANCELLED') {
    return `
      <div class="recovery-box recovery-warn">
        <div class="recovery-title">🌍 账号锁区${locked ? `（${esc(locked)}）` : ''} 查看与关闭付款资料指南</div>
        <ol class="recovery-steps">
          <li>打开 <a href="https://payments.google.com/gp/w/home/settings" target="_blank" rel="noopener">Google 付款资料设置 ↗</a>（若打开 <a href="https://payments.google.com/" target="_blank" rel="noopener">payments.google.com ↗</a> 默认停留在「活动」页，点击顶部最右侧<strong>「设置」</strong>，位于「地址」右侧，URL 会从 <code>/activity</code> 变为 <code>/settings</code>）。</li>
          <li>在「设置」页第一栏「付款资料」中核对<strong>付款资料 ID</strong> 与当前绑定的<strong>国家/地区</strong>，然后一直滑至页面最底部点击<strong>「关闭付款资料（Close payments profile）」</strong>并确认（如有多个请逐个关闭）。</li>
          <li>关闭成功后重新访问 <a href="https://play.google.com/" target="_blank" rel="noopener">play.google.com ↗</a> 刷新以清除原地区绑定，再点击下方按钮重新推送账号兑换即可。</li>
        </ol>
        <p class="recovery-warn-note">⚠️ 关闭付款资料会永久删除该资料的历史交易记录，关联的自动续费订阅将在当前计费周期结束后停止续费，且 Google Play 余额无法跨账号转移。</p>
        <details class="recovery-details">
          <summary>关闭付款资料时提示「仍有有效订阅」无法关闭？展开 3 步排查 ▾</summary>
          <ol class="recovery-steps">
            <li>在 <a href="https://payments.google.com/" target="_blank" rel="noopener">payments.google.com ↗</a> 顶部进入「订阅及服务」，取消所有有效/免费试用中的自动续费订阅，确认状态变为「已取消」或「将于某日到期」。</li>
            <li>打开 <a href="https://play.google.com/store/account/subscriptions" target="_blank" rel="noopener">Play 订阅列表 ↗</a>（或手机 Play 商店「付款和订阅」→「订阅」），确认无漏掉的有效循环扣费项目。</li>
            <li>如仍被拦截，排查 Google One、YouTube 会员、Google Ads、Google Cloud 结算账号或 AdSense 等关联付费服务并取消或解绑，再返回设置页关闭付款资料。</li>
          </ol>
        </details>
        <div class="recovery-actions">
          <button class="btn btn-secondary btn-sm" type="button" data-open-video="unlock">🎬 观看「查看/关闭付款资料」视频演示</button>
        </div>
      </div>
    `;
  }
  if (code === 'VERIFY_IDENTITY' || code === 'CARD_NUMBER_FIELD_NOT_FOUND') {
    return `
      <div class="recovery-box recovery-warn">
        <div class="recovery-title">🛡️ 完成 Google 身份验证后重试</div>
        <ol class="recovery-steps">
          <li>先在当前浏览器访问 <a href="https://payments.google.com/" target="_blank" rel="noopener">payments.google.com ↗</a> 与 <a href="https://myaccount.google.com/security" target="_blank" rel="noopener">Google 账号安全中心 ↗</a>。</li>
          <li>完成「Verify it's you / 验证您的身份」或安全告警中点击 <strong>「是我本人」</strong>。</li>
          <li>验证通过后回到本页，使用原 CDK 重新推送最新登录态提交即可。</li>
        </ol>
      </div>
    `;
  }
  if (code === 'SUBSCRIBE_REAUTH_REQUIRED' || code === 'SUBSCRIBE_2FA_REQUIRED' || code === 'SUBSCRIBE_REAUTH_BAD_PASSWORD' || code === 'SUBSCRIBE_REAUTH_CHALLENGE' || code.startsWith('SUBSCRIBE_REAUTH_')) {
    return `
      <div class="recovery-box recovery-warn">
        <div class="recovery-title">🔐 Google Play 结账二次验证处理建议</div>
        <p class="recovery-note">您的账号在 Google Play 结账时触发了二次验密或 2FA（本次未扣款，CDK 已退回）。建议先在浏览器完成一次安全确认再重推登录态；也可在第 2 步展开「可选：Google Play 结账二次验证」填入密码或 2FA 密钥（仅内存一次性使用、用完即毁）。</p>
      </div>
    `;
  }
  if (code === 'PLAY_AUTH_401' || code === 'EXPIRED') {
    return `
      <div class="recovery-box">
        <div class="recovery-title">🔄 登录态已过期，重新推送即可</div>
        <p class="recovery-note">Google 结算登录态或会话位已失效。请重新刷新 <a href="https://play.google.com/" target="_blank" rel="noopener">play.google.com ↗</a> 确认账号处于登录状态后，点击下方按钮重新验证 CDK 并推送最新 Cookie。</p>
      </div>
    `;
  }
  if (code === 'WALLET_ACCOUNT_FORBIDDEN') {
    return `
      <div class="recovery-box recovery-warn">
        <div class="recovery-title">🚫 Google 付款资料受限</div>
        <p class="recovery-note">Google Wallet 返回付款资料受限。请访问 <a href="https://pay.google.com/" target="_blank" rel="noopener">pay.google.com ↗</a> 检查账号是否有未解除的停用/验证通知，或更换其他正常的 Google 账号重新兑换。</p>
      </div>
    `;
  }
  if (code === 'UPGRADE_ANNUAL_NOT_SUPPORTED' || code === 'UPGRADE_PLAN_MISMATCH' || code === 'ALREADY_ANNUAL') {
    return `
      <div class="recovery-box">
        <div class="recovery-title">📋 升级条件核对说明</div>
        <p class="recovery-note">同套餐升级年付（<code>upgrade_annual</code>）仅支持当前已订阅同档位月付的 Plus / Pro 账号；Ultra 仅支持月付、不支持年付。请核对账号当前订阅状态，或改选正确的办理模式重试。</p>
      </div>
    `;
  }
  if (code === 'EMAIL_FAIL_LIMIT_REACHED') {
    return `
      <div class="recovery-box recovery-warn">
        <div class="recovery-title">⚠️ 该 Google 账号已触发失败保护上限</div>
        <p class="recovery-note">为保护通道与账号安全，单个 Google 账号累计失败达上限（默认 5 次）后将暂停再次提交。请更换其他正常的 Google 账号使用原 CDK 重试。</p>
      </div>
    `;
  }
  return '';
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
  const phaseIdx = td.phase === 'VERIFYING' ? 3 : td.phase === 'CHALLENGE_OPEN' ? 2 : 1;
  const phaseLabel = phaseMap[td.phase] || td.phase || '3DS 安全验证';
  const cd = fmtCountdown(td.expiresAt);
  const phaseStepsHtml = `
    <div class="tds-phase-steps">
      <span class="tds-phase-chip${phaseIdx === 1 ? ' active' : phaseIdx > 1 ? ' done' : ''}">1. 触发提示</span>
      <span class="tds-phase-chip${phaseIdx === 2 ? ' active' : phaseIdx > 2 ? ' done' : ''}">2. 银行验证窗</span>
      <span class="tds-phase-chip${phaseIdx === 3 ? ' active' : ''}">3. 等待确认</span>
    </div>
  `;
  const lastActionHtml = td.lastActionStatus
    ? `<div class="tds-action-status">最近操作状态：<code>${esc(td.lastActionStatus)}</code></div>`
    : '';
  const imgHtml = state.threeDsImageDataUrl
    ? `<div class="tds-screen-wrap">
        <img id="tds-screen-img" class="tds-screen-img" src="${esc(state.threeDsImageDataUrl)}" alt="3DS 实时验证画面" data-tds-click-screen="1">
        <div class="tds-screen-tip">提示：可直接点击画面中任意按钮或选项，系统将按坐标同步点击对应位置</div>
      </div>`
    : (td.hasScreenshot ? '<div class="field-hint">正在加载实时验证画面...</div>' : '');

  const dynamicBtns = (Array.isArray(td.buttons) ? td.buttons : [])
    .filter((b) => !(td.phase === 'VERIFY_PROMPT' && /^continue$/i.test(String(b).trim())))
    .map((label) => `<button class="btn btn-secondary btn-sm" type="button" data-tds-action="click_button" data-tds-label="${esc(label)}">${esc(label)}</button>`)
    .join('');

  const otpHtml = td.hasCodeInput
    ? `<div class="tds-otp-row">
        <input id="tds-otp-input" class="input mono" type="text" maxlength="32" autocomplete="one-time-code" placeholder="请输入短信 / 邮箱收到的 3DS 验证码，按回车提交">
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
      ${phaseStepsHtml}
      <p class="tds-prompt">${esc(td.message || td.prompt || '发卡行触发 3DS 安全验证，请按提示完成验证。')}</p>
      ${lastActionHtml}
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
          ${rc.planLabel ? `<span class="pill pill-accent">${esc(rc.planLabel)}</span>` : ''}
        </div>
        ${cd ? `<span class="muted mono" id="rc-countdown">${esc(cd)}</span>` : ''}
      </div>
      <p class="tds-prompt">${esc(rc.message || `检测到该 Google 账号支付资料已锁定在 ${locked || '其他地区'}，Google 仅允许按锁定地区继续提交订阅或取消订单。`)}</p>
      <div class="field-hint">${canContinue
        ? 'Google 严格限制仅支持按账号锁定地区继续扣款，不可强制切换其他地区；如需换区，请先取消订单并前往 <a href="https://payments.google.com/gp/w/home/settings" target="_blank" rel="noopener">付款资料设置 ↗</a> 关闭旧资料。'
        : '系统已通知管理员审核是否按锁定地区继续扣款；如您希望先前往 <a href="https://payments.google.com/gp/w/home/settings" target="_blank" rel="noopener">付款资料设置 ↗</a> 关闭旧付款资料再重试，可直接点击下方取消订单（不扣款并退回 CDK）。'}</div>
      <div class="rc-actions">
        ${canContinue ? `<button class="btn btn-primary btn-sm" type="button" data-rc-action="continue" data-rc-region="${esc(locked)}">确认按锁定地区 ${esc(locked)} 继续付款</button>` : ''}
        <button class="btn btn-ghost btn-sm" type="button" data-rc-action="cancel">取消本次订单（不扣款退码）</button>
      </div>
    </div>
  `;
}

function renderOrderStageTrack(order) {
  const isTerminalFail = order.status === 'FAILED' || order.status === 'CANCELLED';
  const isSuccess = order.status === 'SUCCESS';
  const stage = String(order.stage || order.status || '').toUpperCase();
  let activeStep = 1;
  if (isSuccess) activeStep = 4;
  else if (stage === 'SUBSCRIBING' || stage === 'AWAITING_3DS' || stage === 'SUBSCRIPTION_PENDING') activeStep = 3;
  else if (stage === 'BINDING' || stage === 'AWAITING_REGION_CONFIRM' || stage === 'CARD_RETRY_NEED_SESSION') activeStep = 2;
  else if (stage === 'SESSION_RECEIVED' || order.status === 'PENDING' || order.status === 'SUBMITTING') activeStep = 1;
  else if (order.status === 'RUNNING') activeStep = 2;

  const items = [
    { n: 1, label: '会话就绪' },
    { n: 2, label: order.useExistingCard ? '核验已绑卡' : '自动绑卡' },
    { n: 3, label: '提交订阅' },
    { n: 4, label: '激活完成' }
  ];
  return `
    <div class="order-stage-track" aria-label="订单执行阶段">
      ${items.map((it) => {
        let cls = 'ost-item';
        if (isSuccess || it.n < activeStep) cls += ' done';
        else if (it.n === activeStep) cls += isTerminalFail ? ' fail' : ' active';
        return `<div class="${cls}"><span class="ost-dot">${isSuccess || it.n < activeStep ? '✓' : it.n}</span><span class="ost-label">${esc(it.label)}</span></div>`;
      }).join('')}
    </div>
  `;
}

function renderOrderCard(order) {
  const statusMap = {
    PENDING: { cls: 'pill-warn', text: '排队等待', title: '正在排队处理订阅...', pct: 20, running: true },
    SUBMITTING: { cls: 'pill-warn', text: '提交中', title: '正在提交订阅请求...', pct: 30, running: true },
    RUNNING: { cls: 'pill-accent', text: '开通中', title: order.stageLabel || '正在为您开通订阅...', pct: 65, running: true },
    SUCCESS: { cls: 'pill-ok', text: '订阅成功', title: '订阅已成功激活', pct: 100, running: false },
    FAILED: { cls: 'pill-bad', text: '订阅失败', title: '订阅未能成功开通', pct: 100, running: false },
    CANCELLED: { cls: 'pill-bad', text: '已取消', title: '订单已取消', pct: 100, running: false }
  };
  const baseMeta = statusMap[order.status] || { cls: 'pill-accent', text: '处理中', title: '正在处理订阅...', pct: 50, running: true };
  const meta = { ...baseMeta };
  if (order.status === 'RUNNING') {
    if (order.stage === 'SESSION_RECEIVED') {
      meta.text = '会话就绪';
      meta.title = '会话已就绪，排队执行中...';
      meta.pct = 25;
    } else if (order.stage === 'BINDING') {
      meta.text = order.useExistingCard ? '核验已绑卡' : '自动绑卡中';
      meta.title = order.useExistingCard ? '正在登录并核验账号内已绑卡...' : '正在自动登录并绑定付款卡...';
      meta.pct = 45;
    } else if (order.stage === 'AWAITING_REGION_CONFIRM') {
      meta.cls = 'pill-warn';
      meta.text = '锁区待确认';
      meta.title = order.lockedRegion ? `账号锁区（${order.lockedRegion}）待确认` : '账号锁区待确认';
      meta.pct = 50;
    } else if (order.stage === 'SUBSCRIBING') {
      meta.text = '提交订阅中';
      meta.title = '正在提交 Google AI 订阅开通...';
      meta.pct = 75;
    } else if (order.stage === 'AWAITING_3DS') {
      meta.cls = 'pill-warn';
      meta.text = '等待 3DS 验证';
      meta.title = '请完成发卡行 3DS 安全验证';
      meta.pct = 80;
    } else if (order.stage === 'SUBSCRIPTION_PENDING') {
      meta.text = '等待生效';
      meta.title = '已提交订阅，等待最终开通确认...';
      meta.pct = 88;
    }
  }
  const fillStateCls = (order.status === 'FAILED' || order.status === 'CANCELLED')
    ? ' fill-bad'
    : order.status === 'SUCCESS'
      ? ' fill-ok'
      : meta.running
        ? ' fill-running'
        : '';

  const modeLabels = { new: '新号开通', upgrade_annual: '同套餐升级年付', upgrade_ultra: '升级 Ultra' };
  const modeText = modeLabels[order.orderMode] || '新号开通';
  const durationText = fmtDuration(order.durationMs);
  const metaCells = [
    `<div class="order-cell"><span>兑换套餐</span><strong>${esc(order.planName || order.planType || '-')}</strong></div>`,
    `<div class="order-cell"><span>办理方式</span><strong>${esc(modeText)}${order.useExistingCard ? ' · 复用已绑卡' : ''}</strong></div>`,
    `<div class="order-cell"><span>Google 账号</span><strong class="mono">${esc(order.email || '-')}</strong></div>`,
    order.lockedRegion
      ? `<div class="order-cell"><span>识别锁区</span><strong>${esc(order.lockedRegion)}</strong></div>`
      : `<div class="order-cell"><span>提交时间</span><strong>${esc(fmtTime(order.createdAt))}${durationText ? `（耗时 ${esc(durationText)}）` : ''}</strong></div>`
  ];
  const orderGridHtml = `<div class="order-grid">${metaCells.join('')}</div>`;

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
        <span>${esc(order.stageLabel || '正在为您自动开通 Google AI 订阅，请耐心等待，结果将在此自动更新。')}</span>
      </div>
    `;
  } else if (order.status === 'SUCCESS') {
    resultBannerHtml = `
      <div class="notice-bar notice-mb notice-ok">
        <span class="notice-tag tag-ok">订阅成功</span>
        <span>Google AI 订阅已成功激活，<strong>系统已自动关闭该订阅的自动续费</strong>！请前往 <a href="https://gemini.google.com" target="_blank" rel="noopener" class="ok-link">gemini.google.com ↗</a> 或 <a href="https://one.google.com" target="_blank" rel="noopener" class="ok-link">one.google.com ↗</a> 刷新确认会员权益。</span>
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
      ${renderRecoveryBox(order)}
      ${retryBtn}
    `;
  } else if (order.status === 'CANCELLED') {
    const cancelReason = order.errorCode === 'REGION_LOCKED_CANCELLED'
      ? '已取消锁区订单（未扣款）。'
      : (order.errorMessage ? `${order.errorMessage}。` : '该订阅订单已取消。');
    const retryBtn = order.cdkRefunded && order.cdkCode
      ? `<div class="order-retry-wrap"><button class="btn btn-primary btn-sm" type="button" data-retry-cdk="${esc(order.cdkCode)}">使用原 CDK 重新兑换 🐾</button></div>`
      : '';
    resultBannerHtml = `
      <div class="notice-bar notice-mb notice-bad">
        <span class="notice-tag tag-bad">已取消</span>
        <span>${esc(cancelReason)}${order.cdkRefunded ? ' 您的 CDK 已自动退回，可重新兑换。' : ''}</span>
      </div>
      ${renderRecoveryBox(order)}
      ${retryBtn}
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

      ${renderOrderStageTrack(order)}

      <div class="progress-bar-wrap">
        <div class="progress-bar-fill pct-${meta.pct}${fillStateCls}"></div>
      </div>

      ${orderGridHtml}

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

    state.allPlans = data.plans || [];
    renderFilteredPlans();
    if (state.extConnected && state.extInfo) {
      markExtConnected(state.extInfo);
    }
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
    if ($('v-plan-billing')) $('v-plan-billing').textContent = formatPlanBillingSummary(res.plan);
    if ($('v-plan-modes')) $('v-plan-modes').textContent = formatPlanModesSummary(res.plan);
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
  const hint = $('order-mode-hint');
  if (reuseWrap) reuseWrap.classList.toggle('hidden', !isUpgrade);
  if (reuseChk) {
    if (!isUpgrade) reuseChk.checked = false;
    else if (modeChanged) reuseChk.checked = true;
  }
  if (last4Wrap) last4Wrap.classList.toggle('hidden', !(isUpgrade && reuseChk?.checked));
  if (hint) {
    if (mode === 'upgrade_annual') {
      hint.textContent = '仅限当前已订阅同档位月付（Plus/Pro）且已绑卡的账号升级年付；系统自动校验当前档位一致，默认复用已绑卡。';
    } else if (mode === 'upgrade_ultra') {
      hint.textContent = '仅限已绑卡账号升级 Ultra 5X / 20X（Ultra 仅支持月付、不支持年付）；默认复用账号内已绑定的付款卡。';
    } else {
      hint.textContent = '新账号自动匹配共享卡池绑卡并开通订阅；开通成功后自动关闭自动续费。';
    }
  }
}

function stopSlotCountdown() {
  if (state.slotCountdownTimer) {
    clearInterval(state.slotCountdownTimer);
    state.slotCountdownTimer = null;
  }
}

function updateSlotStatusUi() {
  const bar = $('slot-status-bar');
  const pill = $('slot-state-pill');
  const text = $('slot-status-text');
  const cdEl = $('slot-countdown');
  const renewBtn = $('btn-renew-slot');
  if (!bar || !state.slot) return;

  const expMs = typeof state.slot.expiresAt === 'number'
    ? state.slot.expiresAt
    : Date.parse(state.slot.expiresAt || '');
  const remainMs = Number.isFinite(expMs) ? expMs - Date.now() : 30 * 60 * 1000;
  const expired = remainMs <= 0;
  state.slotExpired = expired;

  if (expired) {
    stopSlotPolling();
    stopSlotCountdown();
    bar.classList.add('slot-expired');
    bar.classList.remove('slot-ready');
    if (pill) { pill.className = 'pill pill-bad'; pill.textContent = '会话已过期'; }
    if (text) text.textContent = '本次专属会话位已超过 30 分钟有效期，请点击右侧重新申请。';
    if (cdEl) cdEl.textContent = '00:00';
    renewBtn?.classList.remove('hidden');
    if ($('btn-submit-redeem')) $('btn-submit-redeem').disabled = true;
    return;
  }

  const totalSec = Math.ceil(remainMs / 1000);
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  if (cdEl) cdEl.textContent = `有效剩余 ${mm}:${ss}`;
  renewBtn?.classList.add('hidden');
  bar.classList.remove('slot-expired');

  if (state.sessionEmail) {
    bar.classList.add('slot-ready');
    if (pill) { pill.className = 'pill pill-ok'; pill.textContent = '已同步登录态'; }
    const cnt = state.sessionCookieCount > 0 ? `（${state.sessionCookieCount} 条 Cookie）` : '';
    if (text) text.textContent = `已接收 ${state.sessionEmail} 登录态${cnt} · 建单后自动销毁`;
    if ($('btn-submit-redeem')) $('btn-submit-redeem').disabled = false;
  } else {
    bar.classList.remove('slot-ready');
    if (pill) { pill.className = 'pill pill-accent'; pill.textContent = '等待推送'; }
    if (text) text.textContent = '已分配一次性会话位，请用插件推送 Google 登录态或手动粘贴 Cookie';
  }
}

function startSlotCountdown() {
  stopSlotCountdown();
  updateSlotStatusUi();
  state.slotCountdownTimer = setInterval(updateSlotStatusUi, 1000);
}

async function enterStep2() {
  if (!state.verified) return;
  const btn = $('btn-to-step-2');
  const renewBtn = $('btn-renew-slot');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '正在分配专属会话位...';
  }
  if (renewBtn) {
    renewBtn.disabled = true;
    renewBtn.textContent = '申请中...';
  }
  try {
    const res = await api('/api/public/session/slot', {
      method: 'POST',
      body: JSON.stringify({ cdkCode: state.verified.cdk.code })
    });
    state.slot = res.slot;
    state.slotExpired = false;
    state.sessionEmail = null;
    state.sessionCookieCount = 0;
    $('session-ready-bar').classList.add('hidden');
    if ($('btn-submit-redeem')) $('btn-submit-redeem').disabled = false;
    $('s2-cdk').textContent = state.verified.cdk.code;
    $('s2-plan').textContent = state.verified.plan.name;
    setupOrderModeUi(state.verified.plan);
    updateOrderModeControls(false);
    if ($('google-password')) $('google-password').value = '';
    if ($('totp-secret')) $('totp-secret').value = '';
    $('totp-secret-err')?.classList.add('hidden');

    if (res.slot.sessionId && res.slot.sessionToken) {
      try {
        history.replaceState(null, '', `${location.pathname}?s=${encodeURIComponent(res.slot.sessionId)}&t=${encodeURIComponent(res.slot.sessionToken)}`);
      } catch { /* ignore */ }
      startSlotPolling();
    }
    startSlotCountdown();

    setStep(2);
    if (state.extConnected) {
      scanExtAccounts().catch(() => {});
    }
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '下一步：授权 Google 账号 →';
    }
    if (renewBtn) {
      renewBtn.disabled = false;
      renewBtn.textContent = '重新申请会话位';
    }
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
    if (!state.slot || state.sessionEmail || state.slotExpired) return;
    try {
      const res = await api(`/api/public/session/${encodeURIComponent(state.slot.id)}`);
      if (res.hasSession) {
        markSessionReady(res.email || '已同步 Google 会话', res.cookieCount || res.slot?.cookieCount || 0);
      }
    } catch { /* ignore transient */ }
  };
  state.slotPollTimer = setInterval(pollOnce, 2500);
  if (!window.__gpFocusPollBound) {
    window.__gpFocusPollBound = true;
    window.addEventListener('focus', () => {
      if (state.slot && !state.sessionEmail && !state.slotExpired) {
        api(`/api/public/session/${encodeURIComponent(state.slot.id)}`)
          .then((res) => { if (res?.hasSession) markSessionReady(res.email || '已同步 Google 会话', res.cookieCount || res.slot?.cookieCount || 0); })
          .catch(() => {});
      }
    });
  }
}

function markSessionReady(email, cookieCount = 0) {
  stopSlotPolling();
  state.sessionEmail = email;
  state.sessionCookieCount = Number(cookieCount) || state.sessionCookieCount || 0;
  $('ready-email').textContent = email;
  if ($('ready-meta')) {
    const cntText = state.sessionCookieCount > 0 ? `已同步 ${state.sessionCookieCount} 条 Cookie` : '已同步登录态';
    $('ready-meta').textContent = `${cntText} · 建单后立即销毁会话 · 开通成功后自动关闭自动续费`;
  }
  $('session-ready-bar').classList.remove('hidden');
  updateSlotStatusUi();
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
        markSessionReady(st.email || email, st.cookieCount || st.slot?.cookieCount || pushed.cookieCount || 0);
      } else {
        markSessionReady(email, pushed.cookieCount || 0);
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
    markSessionReady(res.email, res.cookieCount || res.slot?.cookieCount || 0);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '校验并绑定账号会话';
  }
}

async function handleSubmitRedeem() {
  if (!state.verified || !state.slot) return;
  if (state.slotExpired) {
    return toast('当前会话位已过期，请先点击「重新申请会话位」后再推送授权', 'bad');
  }
  const orderMode = $('order-mode-select')?.value || 'new';
  const useExistingCard = Boolean($('use-existing-card')?.checked && orderMode !== 'new');
  const cardLast4 = useExistingCard ? String($('existing-card-last4')?.value || '').trim() : '';
  if (useExistingCard && cardLast4 && !/^\d{4}$/.test(cardLast4)) {
    return toast('已绑卡尾号须为 4 位纯数字（或留空）', 'bad');
  }
  const googlePassword = String($('google-password')?.value || '');
  const totpSecret = String($('totp-secret')?.value || '').trim();
  if (totpSecret && !isValidTotpSecretClient(totpSecret)) {
    const errEl = $('totp-secret-err');
    if (errEl) {
      errEl.textContent = '2FA 密钥格式无效：需为 Base32 字符串（如 JBSWY3DPEHPK3PXP）或 otpauth:// URI';
      errEl.classList.remove('hidden');
    }
    return toast('2FA 密钥格式无效（需为 Base32 或 otpauth:// URI）', 'bad');
  }
  $('totp-secret-err')?.classList.add('hidden');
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

function stopUiCountdownTimer() {
  if (state.uiCountdownTimer) {
    clearInterval(state.uiCountdownTimer);
    state.uiCountdownTimer = null;
  }
}

function startUiCountdownTimer() {
  stopUiCountdownTimer();
  state.uiCountdownTimer = setInterval(() => {
    const o = state.activeOrder;
    if (!o || o.status !== 'RUNNING') {
      stopUiCountdownTimer();
      return;
    }
    if (o.stage === 'AWAITING_3DS' && o.threeDs?.expiresAt && $('tds-countdown')) {
      $('tds-countdown').textContent = fmtCountdown(o.threeDs.expiresAt);
    }
    if (o.stage === 'AWAITING_REGION_CONFIRM' && o.regionConfirm?.expiresAt && $('rc-countdown')) {
      $('rc-countdown').textContent = fmtCountdown(o.regionConfirm.expiresAt);
    }
  }, 1000);
}

function stopThreeDsPolling() {
  if (state.threeDsPollTimer) {
    clearInterval(state.threeDsPollTimer);
    state.threeDsPollTimer = null;
  }
}

function stopOrderPolling() {
  stopThreeDsPolling();
  stopUiCountdownTimer();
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
  stopSlotCountdown();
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
  if (order.status === 'RUNNING' && (order.stage === 'AWAITING_3DS' || order.stage === 'AWAITING_REGION_CONFIRM') && !order.redacted) {
    startUiCountdownTimer();
  } else {
    stopUiCountdownTimer();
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
      if (res.order.status === 'RUNNING' && (res.order.stage === 'AWAITING_3DS' || res.order.stage === 'AWAITING_REGION_CONFIRM') && !res.order.redacted) {
        if (!state.uiCountdownTimer) startUiCountdownTimer();
      } else {
        stopUiCountdownTimer();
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
    const order = res.order;
    if (order && !order.redacted && order.cdkCode) {
      state.activeCdk = order.cdkCode;
    }
    if (order && !order.redacted && ['PENDING', 'SUBMITTING', 'RUNNING'].includes(order.status)) {
      $('lookup-result').classList.add('hidden');
      switchView('redeem');
      showLiveOrder(order);
      toast('已定位到进行中的订单，正在实时同步进度', 'ok');
      return;
    }
    $('lookup-result').classList.remove('hidden');
    $('lookup-result').innerHTML = renderOrderCard(order);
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

const PORTAL_THEME_KEY = 'portal_theme_v3';
const PORTAL_THEME_MODES = ['auto', 'light', 'dark'];
const portalDarkMq = window.matchMedia('(prefers-color-scheme: dark)');

function readPortalThemeMode() {
  try {
    const raw = localStorage.getItem(PORTAL_THEME_KEY);
    return PORTAL_THEME_MODES.includes(raw) ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

function updatePortalThemeColorMeta(resolved) {
  const color = resolved === 'dark' ? '#1e1612' : '#fff8ee';
  let meta = document.querySelector('meta[name="theme-color"]:not([media])');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  meta.content = color;
}

function applyPortalTheme(mode) {
  const safe = PORTAL_THEME_MODES.includes(mode) ? mode : 'auto';
  const resolved = safe === 'auto' ? (portalDarkMq.matches ? 'dark' : 'light') : safe;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themeMode = safe;
  updatePortalThemeColorMeta(resolved);
  const btn = $('theme-toggle');
  if (btn) {
    if (safe === 'auto') {
      btn.textContent = resolved === 'dark' ? '跟随浏览器 🌙' : '跟随浏览器 ☀️';
      btn.title = `当前：跟随浏览器模式（${resolved === 'dark' ? '暖棕深色' : '奶霜浅色'}），点击切换浅色 / 深色`;
    } else if (safe === 'light') {
      btn.textContent = '浅色模式 ☀️';
      btn.title = '当前：固定奶霜浅色模式，点击切换深色模式';
    } else {
      btn.textContent = '深色模式 🌙';
      btn.title = '当前：固定暖棕深色模式，点击恢复跟随浏览器模式';
    }
  }
}

const onPortalBrowserThemeChange = () => {
  if (readPortalThemeMode() === 'auto') applyPortalTheme('auto');
};
if (typeof portalDarkMq.addEventListener === 'function') {
  portalDarkMq.addEventListener('change', onPortalBrowserThemeChange);
} else if (typeof portalDarkMq.addListener === 'function') {
  portalDarkMq.addListener(onPortalBrowserThemeChange);
}
window.addEventListener('storage', (e) => {
  if (e.key === PORTAL_THEME_KEY) applyPortalTheme(readPortalThemeMode());
});

$('theme-toggle').addEventListener('click', () => {
  const cur = readPortalThemeMode();
  const next = PORTAL_THEME_MODES[(PORTAL_THEME_MODES.indexOf(cur) + 1) % PORTAL_THEME_MODES.length];
  try { localStorage.setItem(PORTAL_THEME_KEY, next); } catch { /* ignore */ }
  applyPortalTheme(next);
});

$('btn-verify-cdk').addEventListener('click', handleVerifyCdk);
$('cdk-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleVerifyCdk(); });
$('cdk-input').addEventListener('input', () => {
  state.userTouchedCdk = true;
  $('btn-clear-cdk')?.classList.toggle('hidden', !$('cdk-input').value.trim());
});
$('btn-clear-cdk')?.addEventListener('click', () => {
  $('cdk-input').value = '';
  $('btn-clear-cdk').classList.add('hidden');
  $('cdk-input').focus();
});
document.querySelectorAll('.plan-filter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.planFilter = btn.dataset.planFilter || 'all';
    document.querySelectorAll('.plan-filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderFilteredPlans();
  });
});
$('btn-jump-guide')?.addEventListener('click', () => switchView('guide'));
$('btn-to-step-2').addEventListener('click', enterStep2);
$('btn-renew-slot')?.addEventListener('click', enterStep2);
$('btn-back-step-1').addEventListener('click', () => { stopSlotPolling(); stopSlotCountdown(); setStep(1); });
$('btn-toggle-pwd')?.addEventListener('click', () => {
  const input = $('google-password');
  const btn = $('btn-toggle-pwd');
  if (!input || !btn) return;
  const hidden = input.classList.toggle('input-secret');
  btn.textContent = hidden ? '显示' : '隐藏';
});
$('totp-secret')?.addEventListener('input', () => {
  const val = String($('totp-secret')?.value || '').trim();
  const errEl = $('totp-secret-err');
  if (!errEl) return;
  if (!val || isValidTotpSecretClient(val)) {
    errEl.classList.add('hidden');
  } else {
    errEl.textContent = '2FA 密钥格式无效：需为 Base32 字符串或 otpauth:// URI';
    errEl.classList.remove('hidden');
  }
});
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
      markSessionReady(res.email || '已同步 Google 会话', res.cookieCount || res.slot?.cookieCount || 0);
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
  stopSlotCountdown();
  clearUrlSlotParams();
  state.verified = null;
  state.slot = null;
  state.slotExpired = false;
  state.sessionEmail = null;
  state.sessionCookieCount = 0;
  state.activeOrder = null;
  state.activeCdk = null;
  state.userTouchedCdk = false;
  resetSensitiveInputs();
  $('verified-box').classList.add('hidden');
  setStep(1);
});
$('btn-lookup').addEventListener('click', handleLookup);
$('lookup-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleLookup(); });

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target?.id === 'tds-otp-input') {
    e.preventDefault();
    const panel = e.target.closest('[data-order-no]');
    const orderNo = panel?.dataset.orderNo || state.activeOrder?.orderNo;
    const code = String(e.target.value || '').trim();
    if (!code) return toast('请输入 3DS 验证码', 'bad');
    if (orderNo) handleThreeDsAction(orderNo, { action: 'submit_code', code });
  }
});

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
  const vTab = e.target.closest('[data-video-key]');
  if (vTab) {
    selectTutorialVideo(vTab.dataset.videoKey, { autoPlay: false });
    return;
  }
  const openVid = e.target.closest('[data-open-video]');
  if (openVid) {
    const key = openVid.dataset.openVideo || 'redeem';
    switchView('guide');
    selectTutorialVideo(key, { autoPlay: true });
    $('guide-video-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  const seekBtn = e.target.closest('[data-seek-sec]');
  if (seekBtn) {
    const sec = Number(seekBtn.dataset.seekSec || 0);
    const player = $('guide-video-player');
    if (player && Number.isFinite(sec)) {
      player.currentTime = sec;
      player.play().catch(() => {});
      renderVideoChapters(activeVideoKey, sec);
    }
  }
});

$('guide-video-player')?.addEventListener('timeupdate', (e) => {
  const cur = Number(e.target?.currentTime || 0);
  const spec = TUTORIAL_VIDEOS[activeVideoKey];
  if (!spec) return;
  let activeIdx = 0;
  for (let i = 0; i < spec.chapters.length; i += 1) {
    if (cur >= spec.chapters[i].t - 0.15) activeIdx = i;
  }
  document.querySelectorAll('#guide-video-chapters .video-chapter-btn').forEach((btn, idx) => {
    btn.classList.toggle('active', idx === activeIdx);
  });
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

function clearStalePageHistory() {
  try {
    const keepKeys = new Set([PORTAL_THEME_KEY]);
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const k = localStorage.key(i);
      if (k && !keepKeys.has(k)) localStorage.removeItem(k);
    }
    sessionStorage.clear();
  } catch { /* ignore */ }
}

function resetSensitiveInputs() {
  const ids = ['cdk-input', 'lookup-input', 'manual-email', 'manual-cookies', 'google-password', 'totp-secret', 'existing-card-last4'];
  for (const id of ids) {
    const el = $(id);
    if (el) el.value = '';
  }
  $('btn-clear-cdk')?.classList.add('hidden');
}

// Init (default to tracking browser prefers-color-scheme mode)
(() => {
  clearStalePageHistory();
  clearUrlSlotParams();
  resetSensitiveInputs();
  applyPortalTheme(readPortalThemeMode());
  renderVideoChapters(activeVideoKey, 0);
  loadPublicConfig();
  detectExtension();
  // Guard against late browser autofill injecting a saved site email into the CDK field.
  setTimeout(() => {
    const el = $('cdk-input');
    if (el && !state.userTouchedCdk && el.value.includes('@')) {
      el.value = '';
      $('btn-clear-cdk')?.classList.add('hidden');
    }
  }, 180);
  window.addEventListener('pageshow', () => {
    if (!state.userTouchedCdk && !state.verified) resetSensitiveInputs();
  });
  const recheckIfDisconnected = () => {
    if (!state.extConnected && !document.hidden) detectExtension();
  };
  document.addEventListener('visibilitychange', recheckIfDisconnected);
  window.addEventListener('focus', recheckIfDisconnected);
})();
