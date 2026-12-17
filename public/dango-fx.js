'use strict';

(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const PLAN_STYLES = {
    go:          { theme: 'pink',   fill: '#FFCCD7', eye: 'dot' },
    plus:        { theme: 'blue',   fill: '#BFE2FF', eye: 'smile' },
    plus_50off:  { theme: 'yellow', fill: '#FCE2A6', eye: 'happy' },
    pro100:      { theme: 'green',  fill: '#C4EBC8', eye: 'dot' },
    pro200:      { theme: 'pink',   fill: '#FFD6DF', eye: 'sleep' },
    pro500:      { theme: 'purple', fill: '#D7CCFA', eye: 'wink' },
    credits250:  { theme: 'yellow', fill: '#FFF0C2', eye: 'happy' },
    credits500:  { theme: 'pink',   fill: '#FFCCD7', eye: 'smile' },
    credits1000: { theme: 'blue',   fill: '#BFE2FF', eye: 'dot' },
    credits2500: { theme: 'green',  fill: '#C4EBC8', eye: 'happy' }
  };

  const FALLBACK_CYCLE = [
    { theme: 'pink',   fill: '#FFCCD7', eye: 'dot' },
    { theme: 'blue',   fill: '#BFE2FF', eye: 'smile' },
    { theme: 'yellow', fill: '#FCE2A6', eye: 'happy' },
    { theme: 'green',  fill: '#C4EBC8', eye: 'dot' },
    { theme: 'purple', fill: '#D7CCFA', eye: 'wink' }
  ];

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  }

  function createDangoSvg(fill, eyeType) {
    const svg = svgEl('svg', { class: 'plan-dango', viewBox: '0 0 52 44', fill: 'none', 'aria-hidden': 'true' });
    svg.appendChild(svgEl('path', {
      d: 'M6 31C6 16 14 9 26 9C38 9 46 16 46 31C46 38 38 40 26 40C14 40 6 38 6 31Z',
      fill,
      stroke: '#684F48',
      'stroke-width': '2.3'
    }));

    if (eyeType === 'dot') {
      svg.appendChild(svgEl('circle', { cx: 19, cy: 24, r: 2.2, fill: '#684F48' }));
      svg.appendChild(svgEl('circle', { cx: 33, cy: 24, r: 2.2, fill: '#684F48' }));
    } else if (eyeType === 'smile') {
      svg.appendChild(svgEl('circle', { cx: 19, cy: 23, r: 2.2, fill: '#684F48' }));
      svg.appendChild(svgEl('circle', { cx: 33, cy: 23, r: 2.2, fill: '#684F48' }));
      svg.appendChild(svgEl('path', { d: 'M24 26Q26 28.5 28 26', stroke: '#684F48', 'stroke-width': '2', 'stroke-linecap': 'round' }));
    } else if (eyeType === 'happy') {
      svg.appendChild(svgEl('path', { d: 'M16 24Q19 20 22 24M30 24Q33 20 36 24', stroke: '#684F48', 'stroke-width': '2.2', 'stroke-linecap': 'round' }));
    } else if (eyeType === 'sleep') {
      svg.appendChild(svgEl('path', { d: 'M16 23Q19 26 22 23M30 23Q33 26 36 23', stroke: '#684F48', 'stroke-width': '2.2', 'stroke-linecap': 'round' }));
    } else {
      svg.appendChild(svgEl('path', { d: 'M16 22L21 24L16 26M36 22L31 24L36 26', stroke: '#684F48', 'stroke-width': '2.1', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    }

    svg.appendChild(svgEl('ellipse', { cx: 14, cy: 29, rx: 3.2, ry: 1.8, fill: '#F2859B', opacity: '0.55' }));
    svg.appendChild(svgEl('ellipse', { cx: 38, cy: 29, rx: 3.2, ry: 1.8, fill: '#F2859B', opacity: '0.55' }));
    return svg;
  }

  function decoratePlanGrid() {
    const grid = document.getElementById('planGrid');
    if (!grid) return;
    const cards = grid.querySelectorAll('.plan');
    cards.forEach((card, idx) => {
      const planKey = card.dataset?.plan || '';
      const style = PLAN_STYLES[planKey] || FALLBACK_CYCLE[idx % FALLBACK_CYCLE.length];
      card.classList.add(style.theme);
      if (card.querySelector('.plan-dango')) return;

      const textWrap = document.createElement('div');
      textWrap.className = 'plan-text';
      while (card.firstChild) {
        textWrap.appendChild(card.firstChild);
      }
      card.appendChild(textWrap);
      card.appendChild(createDangoSvg(style.fill, style.eye));
    });
  }

  // 1. Decorate initial plans & re-decorate whenever app.js refreshes #planGrid
  decoratePlanGrid();
  const grid = document.getElementById('planGrid');
  if (grid && typeof MutationObserver === 'function') {
    const observer = new MutationObserver(() => {
      observer.disconnect();
      decoratePlanGrid();
      observer.observe(grid, { childList: true });
    });
    observer.observe(grid, { childList: true });
  }

  // 2. Click-to-copy support QQ
  const copyQqBtn = document.getElementById('copyQq');
  const copiedHint = document.getElementById('qqCopiedHint');
  if (copyQqBtn) {
    copyQqBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText('2244527967');
        if (copiedHint) {
          copiedHint.textContent = '已复制';
          setTimeout(() => { copiedHint.textContent = ''; }, 2200);
        }
      } catch (_) {
        if (copiedHint) {
          copiedHint.textContent = '请手动复制';
          setTimeout(() => { copiedHint.textContent = ''; }, 2200);
        }
      }
    });
  }

  // 3. Automatic browser color-scheme tracking (auto / light / dark — defaults to 'auto')
  const THEME_KEY = 'orbit_dango_theme';
  const THEME_MODES = ['auto', 'light', 'dark'];
  const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
  const themeToggleBtn = document.getElementById('dangoThemeToggle');

  function readThemeMode() {
    try {
      const raw = localStorage.getItem(THEME_KEY);
      return THEME_MODES.includes(raw) ? raw : 'auto';
    } catch (_) {
      return 'auto';
    }
  }

  function updateThemeColorMeta(resolved) {
    const color = resolved === 'dark' ? '#1b1417' : '#fdf8f2';
    let meta = document.querySelector('meta[name="theme-color"]:not([media])');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = color;
  }

  function applyDangoTheme(mode) {
    const safe = THEME_MODES.includes(mode) ? mode : 'auto';
    const resolved = safe === 'auto' ? (darkMq.matches ? 'dark' : 'light') : safe;
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themeMode = safe;
    updateThemeColorMeta(resolved);
    if (themeToggleBtn) {
      if (safe === 'auto') {
        themeToggleBtn.textContent = resolved === 'dark' ? '跟随浏览器 🌙' : '跟随浏览器 ☀️';
        themeToggleBtn.title = `当前：跟随浏览器模式（${resolved === 'dark' ? '夜樱深色' : '奶油浅色'}），点击切换浅色 / 深色`;
      } else if (safe === 'light') {
        themeToggleBtn.textContent = '浅色模式 ☀️';
        themeToggleBtn.title = '当前：固定奶油浅色模式，点击切换深色模式';
      } else {
        themeToggleBtn.textContent = '深色模式 🌙';
        themeToggleBtn.title = '当前：固定夜樱深色模式，点击恢复跟随浏览器模式';
      }
    }
  }

  const onBrowserSchemeChange = () => {
    if (readThemeMode() === 'auto') applyDangoTheme('auto');
  };
  if (typeof darkMq.addEventListener === 'function') darkMq.addEventListener('change', onBrowserSchemeChange);
  else if (typeof darkMq.addListener === 'function') darkMq.addListener(onBrowserSchemeChange);

  window.addEventListener('storage', (event) => {
    if (event.key === THEME_KEY) applyDangoTheme(readThemeMode());
  });

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener('click', () => {
      const cur = readThemeMode();
      const next = THEME_MODES[(THEME_MODES.indexOf(cur) + 1) % THEME_MODES.length];
      try { localStorage.setItem(THEME_KEY, next); } catch (_) { /* ignore */ }
      applyDangoTheme(next);
    });
  }

  applyDangoTheme(readThemeMode());
})();
