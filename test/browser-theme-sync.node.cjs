'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('all portal and admin HTML pages declare browser color-scheme and omit hardcoded data-theme', () => {
  const pages = [
    'public/index.html',
    'public/gemini/index.html',
    'public/admin.html',
    'public/admin-login.html'
  ];
  for (const page of pages) {
    const html = read(page);
    assert.doesNotMatch(html, /<html[^>]*data-theme=/i, `${page} must not hardcode data-theme on <html>`);
    assert.match(html, /<meta[^>]*name="color-scheme"[^>]*content="light dark"/i, `${page} must declare color-scheme meta`);
    assert.match(html, /media="\(prefers-color-scheme: light\)"/i, `${page} must declare light theme-color meta`);
    assert.match(html, /media="\(prefers-color-scheme: dark\)"/i, `${page} must declare dark theme-color meta`);
  }
});

test('all stylesheets provide zero-FOUC prefers-color-scheme, reduced-motion, and high-contrast support', () => {
  const styles = [
    { file: 'public/dango.css', scheme: 'dark' },
    { file: 'public/gemini/assets/portal.css', scheme: 'dark' },
    { file: 'public/style.css', scheme: 'light' }
  ];
  for (const { file, scheme } of styles) {
    const css = read(file);
    assert.match(
      css,
      new RegExp(`@media\\s*\\(prefers-color-scheme:\\s*${scheme}\\)\\s*\\{[\\s\\S]*?:root:not\\(\\[data-theme\\]\\)`),
      `${file} must style :root:not([data-theme]) under prefers-color-scheme: ${scheme}`
    );
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, `${file} must handle prefers-reduced-motion`);
    assert.match(css, /@media\s*\(prefers-contrast:\s*more\)/, `${file} must handle prefers-contrast`);
  }
});

test('ChatGPT dango-fx.js defaults to tracking browser prefers-color-scheme and reacts to live browser changes', () => {
  const code = read('public/dango-fx.js');
  const storage = new Map();
  let browserIsDark = true;
  const mqListeners = [];
  const storageListeners = [];
  const headChildren = [];
  const themeBtnListeners = [];
  const themeBtn = {
    textContent: '',
    title: '',
    addEventListener(type, fn) { if (type === 'click') themeBtnListeners.push(fn); }
  };
  const docEl = { dataset: {} };
  const sandbox = {
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v))
    },
    document: {
      documentElement: docEl,
      head: { appendChild: (el) => headChildren.push(el) },
      createElement: (tag) => ({ tagName: tag.toUpperCase(), name: '', content: '' }),
      querySelector: () => headChildren[0] || null,
      getElementById: (id) => (id === 'dangoThemeToggle' ? themeBtn : null)
    },
    window: {
      matchMedia: () => ({
        get matches() { return browserIsDark; },
        addEventListener(type, fn) { if (type === 'change') mqListeners.push(fn); }
      }),
      addEventListener(type, fn) { if (type === 'storage') storageListeners.push(fn); }
    },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout
  };
  vm.runInNewContext(code, sandbox);

  assert.equal(docEl.dataset.themeMode, 'auto');
  assert.equal(docEl.dataset.theme, 'dark');
  assert.equal(headChildren[0]?.content, '#1b1417');

  // Simulate browser switching to light mode
  browserIsDark = false;
  mqListeners.forEach((fn) => fn({ matches: false }));
  assert.equal(docEl.dataset.theme, 'light');
  assert.equal(headChildren[0]?.content, '#fdf8f2');

  // Cycle auto -> light -> dark -> auto
  themeBtnListeners.forEach((fn) => fn());
  assert.equal(docEl.dataset.themeMode, 'light');
  assert.equal(docEl.dataset.theme, 'light');

  // Browser switches back to dark, fixed light mode should stay light
  browserIsDark = true;
  mqListeners.forEach((fn) => fn({ matches: true }));
  assert.equal(docEl.dataset.theme, 'light');

  // Click twice: light -> dark -> auto (now follows dark browser)
  themeBtnListeners.forEach((fn) => fn());
  assert.equal(docEl.dataset.themeMode, 'dark');
  themeBtnListeners.forEach((fn) => fn());
  assert.equal(docEl.dataset.themeMode, 'auto');
  assert.equal(docEl.dataset.theme, 'dark');
});

test('admin-login.js tracks browser prefers-color-scheme and syncs with orbit_admin_theme', () => {
  const code = read('public/admin-login.js');
  const storage = new Map();
  let browserIsDark = false;
  const mqListeners = [];
  const storageListeners = [];
  const headChildren = [];
  const docEl = { dataset: {} };
  const noopEl = { addEventListener() {}, value: '', focus() {}, classList: { add() {}, remove() {} } };

  const sandbox = {
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    document: {
      documentElement: docEl,
      head: { appendChild: (el) => headChildren.push(el) },
      createElement: (tag) => ({ tagName: tag.toUpperCase(), name: '', content: '' }),
      querySelector: () => headChildren[0] || null,
      querySelectorAll: () => [],
      getElementById: () => noopEl
    },
    window: {
      matchMedia: () => ({
        get matches() { return browserIsDark; },
        addEventListener(type, fn) { if (type === 'change') mqListeners.push(fn); }
      }),
      addEventListener(type, fn) { if (type === 'storage') storageListeners.push(fn); }
    },
    location: { href: '/admin-login' },
    fetch: async () => ({ ok: false, json: async () => ({}) }),
    navigator: { userAgent: 'test', language: 'zh-CN' },
    screen: { width: 1440, height: 900 },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };
  vm.runInNewContext(code, sandbox);

  assert.equal(docEl.dataset.themeMode, 'auto');
  assert.equal(docEl.dataset.theme, 'light');
  assert.equal(headChildren[0]?.content, '#eef3fc');

  browserIsDark = true;
  mqListeners.forEach((fn) => fn({ matches: true }));
  assert.equal(docEl.dataset.theme, 'dark');
  assert.equal(headChildren[0]?.content, '#040712');

  storage.set('orbit_admin_theme', 'light');
  storageListeners.forEach((fn) => fn({ key: 'orbit_admin_theme' }));
  assert.equal(docEl.dataset.themeMode, 'light');
  assert.equal(docEl.dataset.theme, 'light');
});
