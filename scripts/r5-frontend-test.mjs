// scripts/r5-frontend-test.mjs — R5-B 前端修复自测（先红后绿）
// 覆盖：G-06 dns 迟到异步重绘守卫、G-07 七处列表/下拉截断修复、Q1-09 alerts 历史翻页复用规则目录、
//       G-23 transform header 2048 前后端同口径校验、Q1-11 deniedReason / policyCases 死导出清理。
// 零外部依赖：复用 R4-B 的内存字符串 ESM->VM 装载器与 Mini DOM（执行磁盘真实源码），不访问网络。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const watchdog = setTimeout(() => {
  console.error('R5-B HARD TIMEOUT');
  process.exit(3);
}, 100000);

let pass = 0;
let fail = 0;
function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
async function test(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`FAIL ${name} -> ${e && e.message ? e.message : String(e)}`);
  }
}

// ==================== ESM -> VM 装载器（同 r4-guards-r2-test.mjs） ====================
function loadEsm(rel, deps = {}, sandboxExtra = {}, extraExportNames = []) {
  let src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  if (extraExportNames.length) src += `\nexport { ${extraExportNames.join(', ')} };\n`;
  const preface = [];

  src = src.replace(/import\s*\{([\s\S]*?)\}\s*from\s*'([^']+)'\s*;?/g, (_, names, spec) => {
    const pairs = names.split(',').map((s) => s.trim()).filter(Boolean).map((item) => {
      const parts = item.replace(/\s+/g, ' ').split(/\s+as\s+/);
      return parts.length === 2 ? `${parts[0]}: ${parts[1]}` : parts[0];
    });
    preface.push(`const { ${pairs.join(', ')} } = __deps[${JSON.stringify(spec)}];`);
    return '';
  });

  const exportsMap = new Map();
  src = src
    .replace(/\bexport\s+async\s+function\s+([A-Za-z_$][\w$]*)/g, (_, n) => { exportsMap.set(n, n); return `async function ${n}`; })
    .replace(/\bexport\s+function\s+([A-Za-z_$][\w$]*)/g, (_, n) => { exportsMap.set(n, n); return `function ${n}`; })
    .replace(/\bexport\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/g, (_, kw, n) => { exportsMap.set(n, n); return `${kw} ${n}`; })
    .replace(/\bexport\s*\{([^}]+)\}\s*;?/g, (_, names) => {
      for (const item of names.split(',').map((s) => s.trim()).filter(Boolean)) {
        const parts = item.split(/\s+as\s+/).map((s) => s.trim());
        exportsMap.set(parts.length === 2 ? parts[1] : parts[0], parts[0]);
      }
      return '';
    });

  const defineLines = [...exportsMap.entries()]
    .map(([exp, loc]) => `${JSON.stringify(exp)}: { enumerable: true, get: () => ${loc} }`);
  const body = `${preface.join('\n')}\n${src}\nObject.defineProperties(__exports, { ${defineLines.join(', ')} });\n`;
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    URL, URLSearchParams, TextEncoder, TextDecoder, Buffer, Blob,
    AbortController, AbortSignal, Uint8Array,
    fetch: () => Promise.reject(new Error('测试中禁止未模拟的外网 fetch')),
    __deps: deps, __exports: {},
    ...sandboxExtra,
  };
  vm.runInNewContext(`(function (__deps, __exports) {\n${body}\n})(__deps, __exports);`, sandbox, {
    filename: rel, timeout: 15000,
  });
  return sandbox.__exports;
}

// ==================== Mini DOM ====================
function decodeEntities(s) {
  return String(s).replace(/&(amp|lt|gt|quot|#39);/g, (_, k) => ({ '&': '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[k] || '&'));
}
function camel(s) { return s.replace(/-([a-z])/g, (_, c) => c.toUpperCase()); }
function decamel(s) { return s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()); }

function matchesSimple(el, sel) {
  let s = sel.trim();
  if (!s) return false;
  const tagM = /^[a-zA-Z][\w-]*/.exec(s);
  if (tagM) {
    if (el.tagName.toLowerCase() !== tagM[0].toLowerCase()) return false;
    s = s.slice(tagM[0].length);
  } else if (s[0] === '*') {
    s = s.slice(1);
  }
  if (!/^([.#][\w-]+|\[[^\]]+\])*$/.test(s)) return false;
  for (const m of s.matchAll(/([.#][\w-]+|\[[^\]]+\])/g)) {
    const tok = m[1];
    if (tok[0] === '.') { if (!el.classList.contains(tok.slice(1))) return false; }
    else if (tok[0] === '#') { if (el.id !== tok.slice(1)) return false; }
    else {
      const inner = tok.slice(1, -1).trim();
      const eq = /^([^=]+)=["']?([^"']*)["']?$/.exec(inner);
      if (eq) { if (el.getAttribute(eq[1].trim()) !== eq[2]) return false; }
      else if (el.getAttribute(inner) === null) return false;
    }
  }
  return true;
}

function createDom() {
  const doc = {};
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

  class TextNode {
    constructor(text) { this.nodeType = 3; this.nodeValue = String(text); this.parentNode = null; }
    get textContent() { return this.nodeValue; }
    set textContent(v) { this.nodeValue = String(v); }
    get isConnected() { let p = this; while (p.parentNode) p = p.parentNode; return p === doc.documentElement; }
  }

  function serialize(node) {
    if (node.nodeType === 3) return node.nodeValue;
    const attrs = Object.entries(node._attrs).map(([k, v]) => v === '' ? k : `${k}="${v}"`).join(' ');
    const inner = node.childNodes.map(serialize).join('');
    if (VOID.has(node.tagName.toLowerCase())) return `<${node.tagName.toLowerCase()}${attrs ? ' ' + attrs : ''}>`;
    return `<${node.tagName.toLowerCase()}${attrs ? ' ' + attrs : ''}>${inner}</${node.tagName.toLowerCase()}>`;
  }

  class Element {
    constructor(tag) {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.parentNode = null;
      this.childNodes = [];
      this._attrs = {};
      this.dataset = new Proxy({}, {
        set: (t, k, v) => { t[k] = v; if (typeof k === 'string') this._attrs['data-' + decamel(k)] = String(v); return true; },
      });
      this.style = {};
      this._classes = new Set();
      const self = this;
      this.classList = {
        add: (...cs) => { for (const c of cs) self._classes.add(c); self._syncClassAttr(); },
        remove: (...cs) => { for (const c of cs) self._classes.delete(c); self._syncClassAttr(); },
        contains: (c) => self._classes.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !self._classes.has(c) : !!force;
          if (on) self._classes.add(c); else self._classes.delete(c);
          self._syncClassAttr();
          return on;
        },
      };
      this.disabled = false;
      this.value = '';
      this.checked = false;
      this.hidden = false;
      this.onclick = null;
      this.onchange = null;
      this.onkeydown = null;
      this.oninput = null;
      this.files = [];
    }
    _syncClassAttr() { this._attrs.class = [...this._classes].join(' '); }
    get id() { return this._attrs.id || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return [...this._classes].join(' '); }
    set className(v) { this.setAttribute('class', v); }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { const c = this.children; return c[c.length - 1] || null; }
    get options() { return this.querySelectorAll('option'); }
    get isConnected() { let p = this; while (p.parentNode) p = p.parentNode; return p === doc.documentElement; }
    get innerHTML() { return this.childNodes.map(serialize).join(''); }
    set innerHTML(v) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      parseHtml(String(v), this);
      const selects = (this.tagName === 'SELECT' ? [this] : []).concat(this.querySelectorAll('select'));
      for (const s of selects) s._syncSelectValue();
    }
    _syncSelectValue() {
      const opts = this.querySelectorAll('option');
      const chosen = opts.find((o) => o.getAttribute('selected') !== null) || opts[0];
      this.value = chosen ? (chosen.getAttribute('value') !== null ? chosen.getAttribute('value') : chosen.textContent) : '';
    }
    get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
    set textContent(v) {
      for (const c of this.childNodes) c.parentNode = null;
      const t = new TextNode(String(v));
      t.parentNode = this;
      this.childNodes = [t];
    }
    insertAdjacentHTML(pos, html) {
      if (pos !== 'beforeend') throw new Error('测试 DOM 仅支持 beforeend: ' + pos);
      const tmp = new Element('div');
      parseHtml(String(html), tmp);
      for (const c of tmp.childNodes.slice()) this.appendChild(c);
    }
    setAttribute(name, val) {
      const v = String(val);
      this._attrs[name] = v;
      if (name === 'class') { this._classes = new Set(v.split(/\s+/).filter(Boolean)); }
      if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = v;
      if (name === 'style') {
        for (const part of v.split(';')) {
          const idx = part.indexOf(':');
          if (idx > 0) this.style[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
        }
      }
    }
    getAttribute(name) { return name in this._attrs ? this._attrs[name] : null; }
    removeAttribute(name) { delete this._attrs[name]; }
    matches(sel) { return String(sel).split(',').some((s) => matchesSimple(this, s)); }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType !== 1) continue;
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    appendChild(child) {
      if (child.parentNode) {
        const idx = child.parentNode.childNodes.indexOf(child);
        if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    remove() {
      if (this.parentNode) {
        const p = this.parentNode;
        const idx = p.childNodes.indexOf(this);
        if (idx >= 0) p.childNodes.splice(idx, 1);
        this.parentNode = null;
      }
    }
    contains(other) {
      let p = other && other.parentNode;
      while (p) { if (p === this) return true; p = p.parentNode; }
      return false;
    }
    scrollIntoView() {}
    click() { if (!this.disabled && typeof this.onclick === 'function') return this.onclick({ target: this, preventDefault() {} }); }
  }

  function parseHtml(html, container) {
    const stack = [container];
    const tokenRe = /<\/?[a-zA-Z][^>]*>|[^<]+/g;
    for (const tok of html.match(tokenRe) || []) {
      if (tok.startsWith('</')) {
        const name = (/^<\/([a-zA-Z][\w-]*)/.exec(tok) || [])[1];
        if (!name) continue;
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName.toLowerCase() === name.toLowerCase()) { stack.length = i; break; }
        }
      } else if (tok.startsWith('<')) {
        const m = /^<([a-zA-Z][\w-]*)([\s\S]*?)(\/?)>$/.exec(tok);
        if (!m) continue;
        const el = new Element(m[1]);
        for (const am of m[2].matchAll(/([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
          const val = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : ''));
          el.setAttribute(am[1], decodeEntities(val));
          if (el._attrs.value !== undefined && el.tagName !== 'SELECT') el.value = el.getAttribute('value');
        }
        el.parentNode = stack[stack.length - 1];
        stack[stack.length - 1].childNodes.push(el);
        if (!VOID.has(el.tagName.toLowerCase()) && !m[3]) stack.push(el);
      } else if (tok) {
        const t = new TextNode(decodeEntities(tok));
        t.parentNode = stack[stack.length - 1];
        stack[stack.length - 1].childNodes.push(t);
      }
    }
  }

  doc.createElement = (tag) => new Element(tag);
  doc.documentElement = new Element('html');
  doc.body = new Element('body');
  doc.body.parentNode = doc.documentElement;
  doc.documentElement.childNodes = [doc.body];
  doc.getElementById = (id) => {
    for (const el of doc.documentElement.querySelectorAll('[id]')) if (el.id === id) return el;
    return null;
  };
  doc.querySelectorAll = (sel) => doc.documentElement.querySelectorAll(sel);
  doc.querySelector = (sel) => doc.documentElement.querySelector(sel);
  return doc;
}

// ==================== 通用桩与 shell/core 环境 ====================
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function makeLocalStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}
function queryOf(p) {
  return new URL(String(p), 'http://local.test').searchParams;
}

const wg = loadEsm('public/js/write-guard.js');

function makeShellEnv({ role = 'admin', writeAreas = [], timers = null } = {}) {
  const doc = createDom();
  doc.body.innerHTML = '<div id="app"></div><div id="toast-box"></div>';
  const state = { role, writeAreas, accountId: 'acc1', zoneId: '', accounts: [{ id: 'acc1', name: '主账户' }], hints: false, token: 'tok' };
  const perm = { role, writeAreas, known: true };
  const applyGuard = (root) => wg.applyWriteGuards(root, perm);
  const toasts = [];
  const timersList = timers || [];
  const coreBase = {
    state,
    accPath: () => '/accounts/acc1',
    pickAccount: () => ({ id: 'acc1', cfAccountId: 'cf-account-1' }),
    cf: async () => ({ result: [] }),
    api: async () => ({}),
    writeAreasList: () => writeAreas,
    esc: escHtml,
    fmtTime: (s) => (s ? String(s) : ''),
    fmtDay: (s) => (s ? String(s).slice(0, 10) : ''),
    fmtSize: (n) => String(n ?? 0),
    fmtInterval: (ms) => `${Math.round(Number(ms || 0) / 1000)}s`,
    fmtElapsed: (ms) => `${ms || 0}ms`,
    logWindowText: () => '',
    toast: (msg, isErr) => { toasts.push({ msg: String(msg), isErr: !!isErr }); },
    loadingState: (t) => `<div class="loading">${escHtml(t || '加载中…')}</div>`,
    emptyState: (t, sub) => `<div class="empty"><h3>${escHtml(t)}</h3><p>${escHtml(sub || '')}</p></div>`,
    errorBox: (e) => `<div class="error-box">${escHtml(e && e.message ? e.message : e)}</div>`,
    confirmDanger: async () => true,
    askText: async () => null,
    applyWriteGuards: applyGuard,
    downloadAuthedFile: async () => {},
    downloadStreamFile: async () => null,
    openDialog: null,
    $app: doc.getElementById('app'),
    isViewer: () => role === 'viewer',
    isAdmin: () => role === 'admin',
    canWrite: () => role === 'admin',
    hardLogout: () => {},
    NAV_GROUPS: [
      { label: '测试', items: [['#/zones', '', '域名'], ['#/settings', '', '设置'], ['#/kv', '', 'KV'], ['#/d1', '', 'D1'], ['#/r2', '', 'R2'], ['#/pages', '', 'Pages'], ['#/alerts', '', '告警']] },
    ],
    accountPicker: () => '',
    recoveryBanner: () => '',
    versionShort: () => 'v0',
    go: () => {},
  };
  const sandboxExtra = {
    document: doc,
    location: { hash: '#/zones' },
    localStorage: makeLocalStorage(),
    MutationObserver: undefined,
  };
  if (timers) {
    sandboxExtra.setTimeout = (fn, ms) => { const t = { fn, ms, cancelled: false }; timersList.push(t); return t; };
    sandboxExtra.clearTimeout = (t) => { if (t) t.cancelled = true; };
  }
  const shell = loadEsm('public/js/shell.js', { './core.js': coreBase }, sandboxExtra);
  return { doc, state, perm, applyGuard, toasts, timers: timersList, coreBase, shell, sandboxExtra };
}

const batchMock = { bindSelection: () => ({ items: () => [], picks: () => [], wire() {} }) };

// ==================== 基线测试（改前必须为绿） ====================
await test('基线：DNS 正常添加后未切路由仍刷新列表且按钮选择器保留', async () => {
  const env = makeShellEnv();
  const zid = 'a'.repeat(32);
  let records = [{ id: 'r1', type: 'A', name: 'old.example.com', content: '1.1.1.1', ttl: 1, proxied: false }];
  let postCount = 0;
  const cf = async (method, p, body) => {
    if (method === 'POST' && p.endsWith('/dns_records')) {
      postCount += 1;
      records = [...records, { id: 'r2', type: body.type, name: body.name + '.example.com', content: body.content, ttl: 1 }];
      return { result: { id: 'r2' } };
    }
    if (method === 'GET' && /\/dns_records/.test(p)) return { result: records, result_info: { total_count: records.length, total_pages: 1 } };
    if (method === 'GET' && p.endsWith('/dnssec')) return { result: { status: 'disabled' } };
    return { result: { id: zid, name: 'example.com' } };
  };
  const core = { ...env.coreBase, cf, api: async () => ({}) };
  const ep = env.shell.bumpEpoch();
  const dns = loadEsm('public/js/views/dns.js', { '../core.js': core, '../shell.js': env.shell, '../batch.js': batchMock }, { ...env.sandboxExtra, DNSTools: require(path.join(ROOT, 'public/js/dns-tools.js')) });
  const ctx = { e: ep, signal: new AbortController().signal };
  await dns.viewDns(zid, ctx);
  assert(env.doc.querySelectorAll('[data-dns-del]').length === 1, '初始记录未渲染');
  env.doc.getElementById('d-name').value = 'new';
  env.doc.getElementById('d-content').value = '2.2.2.2';
  await env.doc.getElementById('d-add').onclick();
  await settle(20);
  assert(postCount === 1, `POST 次数=${postCount}`);
  assert(env.doc.querySelectorAll('[data-dns-del]').length === 2, `正常添加后未刷新记录列表: ${env.doc.getElementById('view').textContent.slice(0, 200)}`);
});

await test('基线：write-guard 的 applyWriteGuards/canWriteArea 与置灰原因可用', () => {
  assert(typeof wg.applyWriteGuards === 'function' && typeof wg.canWriteArea === 'function');
  assert(wg.canWriteArea({ role: 'admin' }, null) === true);
  const env = makeShellEnv({ role: 'viewer' });
  const btn = env.doc.createElement('button');
  btn.id = 'kv-create';
  btn.setAttribute('data-x', '1');
  btn._attrs.id = 'kv-create';
  env.doc.body.appendChild(btn);
  wg.applyWriteGuards(env.doc.body, { role: 'viewer', writeAreas: [], known: true });
  assert(btn.disabled === true, 'viewer 写按钮未置灰');
  assert(String(btn.getAttribute('title') || '').includes('只读'), `置灰原因异常: ${btn.getAttribute('title')}`);
});

await test('基线：pages-deployments 小列表保留日志/回滚/重试选择器与写守卫', async () => {
  const env = makeShellEnv({ role: 'viewer' });
  const box = env.doc.createElement('div');
  box._attrs.id = 'pg-detail';
  env.doc.body.appendChild(box);
  const cf = async (method, p) => {
    if (method === 'GET' && p.includes('/deployments')) {
      return { result: [
        { id: 'dep-1', environment: 'production', latest_stage: { status: 'success' }, deployment_trigger: { metadata: { branch: 'main' } } },
        { id: 'dep-2', environment: 'preview', latest_stage: { status: 'failure' }, deployment_trigger: { metadata: { branch: 'feat' } } },
        { id: 'dep-3', environment: 'production', latest_stage: { status: 'success' }, deployment_trigger: { metadata: { branch: 'main' } } },
      ] };
    }
    return { result: {} };
  };
  const core = { ...env.coreBase, cf, applyWriteGuards: (r) => env.applyGuard(r) };
  const mod = loadEsm('public/js/views/pages-deployments.js', { '../core.js': core }, env.sandboxExtra);
  const panel = mod.pagesDeploymentsPanel({ acc: '/accounts/acc1', projects: [{ name: 'demo-site' }], reload: () => {} });
  await panel.showDeployments('demo-site');
  assert(box.querySelectorAll('[data-pg-dep-logs]').length === 3, '3 条部署未全部渲染');
  assert(box.querySelectorAll('[data-pg-dep-rollback]').length >= 1, '回滚按钮缺失');
  assert(box.querySelector('[data-pg-dep-retry="dep-2"]'), '重试按钮缺失');
  const rb = box.querySelector('[data-pg-dep-rollback]');
  assert(rb.disabled === true, 'viewer 下回滚按钮应被写守卫置灰');
});

// ==================== 1. G-06 dns.js 迟到异步重绘守卫 ====================
await test('G-06 添加 DNS 慢 POST 未完成即切路由，迟到完成不 layout/setView 覆盖新路由', async () => {
  const env = makeShellEnv();
  const zid = 'b'.repeat(32);
  const postDef = deferred();
  let postStarted = false;
  let recordGets = 0;
  const cf = (method, p) => {
    if (method === 'POST' && p.endsWith('/dns_records')) { postStarted = true; return postDef.promise; }
    if (method === 'GET' && /\/dns_records/.test(p)) { recordGets += 1; return Promise.resolve({ result: [], result_info: {} }); }
    if (method === 'GET' && p.endsWith('/dnssec')) return Promise.resolve({ result: { status: 'disabled' } });
    return Promise.resolve({ result: { id: zid, name: 'example.com' } });
  };
  const core = { ...env.coreBase, cf, api: async () => ({}) };
  const ac = new AbortController();
  const ctx = { e: env.shell.bumpEpoch(), signal: ac.signal };
  const dns = loadEsm('public/js/views/dns.js', { '../core.js': core, '../shell.js': env.shell, '../batch.js': batchMock }, { ...env.sandboxExtra, DNSTools: require(path.join(ROOT, 'public/js/dns-tools.js')) });
  await dns.viewDns(zid, ctx);
  env.doc.getElementById('d-name').value = 'slow';
  env.doc.getElementById('d-content').value = '3.3.3.3';
  const clickP = env.doc.getElementById('d-add').onclick();
  assert(postStarted, '慢 POST 未发出');

  // 模拟 app.js render() 的路由切换：abort 旧 routeAbort、递增 epoch、渲染设置页
  ac.abort();
  env.shell.bumpEpoch();
  env.shell.layout('#/settings', '<div id="settings-marker">SETTINGS_ALIVE</div>');
  const getsBeforeLateResolve = recordGets;

  postDef.resolve({ result: { id: 'r-late' } });
  await clickP;
  await settle(20);

  const title = (env.doc.getElementById('page-title') || {}).textContent || '';
  const viewText = env.doc.getElementById('view').textContent;
  assert(title === '设置' && viewText.includes('SETTINGS_ALIVE') && !viewText.includes('加载中'),
    `迟到回调覆盖了新路由: title=${title}, view=${viewText.slice(0, 120)}`);
  assert(recordGets === getsBeforeLateResolve, `迟到回调触发了额外 DNS 列表加载（${recordGets} vs ${getsBeforeLateResolve}）`);
});

await test('G-06 DNS 全量导入成功 1200ms 后定时器在切路由后不触发旧 viewDns', async () => {
  const timers = [];
  const env = makeShellEnv({ timers });
  const zid = 'c'.repeat(32);
  let recordGets = 0;
  const cf = async (method, p) => {
    if (method === 'POST' && p.includes('/dns_records/batch')) return { result: { posts: [{ id: 'new1' }] } };
    if (method === 'GET' && /\/dns_records/.test(p)) { recordGets += 1; return { result: [], result_info: {} }; }
    if (method === 'GET' && p.endsWith('/dnssec')) return { result: { status: 'disabled' } };
    return { result: { id: zid, name: 'example.com' } };
  };
  const core = { ...env.coreBase, cf, api: async () => ({}) };
  const ac = new AbortController();
  const ctx = { e: env.shell.bumpEpoch(), signal: ac.signal };
  const dns = loadEsm('public/js/views/dns.js', { '../core.js': core, '../shell.js': env.shell, '../batch.js': batchMock }, { ...env.sandboxExtra, DNSTools: require(path.join(ROOT, 'public/js/dns-tools.js')) });
  await dns.viewDns(zid, ctx);
  env.doc.getElementById('d-import').value = 'a 300 IN A 1.1.1.1\n';
  env.doc.getElementById('d-preview').onclick();
  await env.doc.getElementById('d-import-run').onclick();
  const timer1200 = timers.find((t) => t.ms === 1200 && !t.cancelled);
  assert(timer1200, '未找到 1200ms 刷新定时器');

  ac.abort();
  env.shell.bumpEpoch();
  env.shell.layout('#/settings', '<div id="settings-marker">SETTINGS_AFTER_IMPORT</div>');
  const getsBefore = recordGets;
  await timer1200.fn();
  await settle(20);
  const viewText = env.doc.getElementById('view').textContent;
  assert(viewText.includes('SETTINGS_AFTER_IMPORT') && recordGets === getsBefore,
    `1200ms 定时器迟到覆盖了新路由: view=${viewText.slice(0, 120)}`);
});

// ==================== 2. G-07 七处截断 ====================
await test('G-07 pages-deployments：单页返回 25 条不静默 slice(0,20)，且保留全部行按钮', async () => {
  const env = makeShellEnv();
  const box = env.doc.createElement('div');
  box._attrs.id = 'pg-detail';
  env.doc.body.appendChild(box);
  const deps = Array.from({ length: 25 }, (_, i) => ({
    id: `dep-item-${i}`, environment: i === 0 ? 'production' : 'preview',
    latest_stage: { status: i === 2 ? 'failure' : 'success' },
    deployment_trigger: { metadata: { branch: `b-${i}` } },
  }));
  const cf = async (method, p) => {
    if (method === 'GET' && p.includes('/deployments')) {
      return { result: deps, result_info: { page: 1, per_page: 50, total_count: 25, total_pages: 1 } };
    }
    return { result: {} };
  };
  const core = { ...env.coreBase, cf };
  const mod = loadEsm('public/js/views/pages-deployments.js', { '../core.js': core }, env.sandboxExtra);
  const panel = mod.pagesDeploymentsPanel({ acc: '/accounts/acc1', projects: [{ name: 'p25' }], reload: () => {} });
  await panel.showDeployments('p25');
  const rows = box.querySelectorAll('[data-pg-dep-logs]');
  assert(rows.length === 25, `25 条部署被静默截断为 ${rows.length} 行`);
  assert(box.textContent.includes('25'), `页面缺少总数提示: ${box.textContent.slice(0, 160)}`);
});

await test('G-07 pages-deployments：total_pages=3 时提供分页入口与总数提示，点下一页可看到后续记录', async () => {
  const env = makeShellEnv();
  const box = env.doc.createElement('div');
  box._attrs.id = 'pg-detail';
  env.doc.body.appendChild(box);
  const all = Array.from({ length: 25 }, (_, i) => ({
    id: `pgd-${String(i).padStart(2, '0')}`, environment: i === 0 ? 'production' : 'preview',
    latest_stage: { status: 'success' },
    deployment_trigger: { metadata: { branch: `branch-${i}` } },
  }));
  const seenQueries = [];
  const cf = async (method, p) => {
    if (method === 'GET' && p.includes('/deployments')) {
      const q = queryOf(p);
      const page = Number(q.get('page')) || 1;
      const perPage = Number(q.get('per_page')) || 20;
      seenQueries.push({ page, perPage });
      return { result: all.slice((page - 1) * perPage, page * perPage), result_info: { page, per_page: perPage, total_count: 25, total_pages: 3 } };
    }
    return { result: {} };
  };
  const core = { ...env.coreBase, cf };
  const mod = loadEsm('public/js/views/pages-deployments.js', { '../core.js': core }, env.sandboxExtra);
  const panel = mod.pagesDeploymentsPanel({ acc: '/accounts/acc1', projects: [{ name: 'p3' }], reload: () => {} });
  await panel.showDeployments('p3');
  const txt1 = box.textContent;
  const nextBtn = box.querySelector('[data-pg-dep-next], #pg-dep-next');
  const pagerVisible = nextBtn && (txt1.includes('共 25') || txt1.includes('25 条')) && /第\s*1\s*\/\s*3\s*页/.test(txt1);
  assert(pagerVisible, `缺少分页控件或总数/页码提示: text=${txt1.slice(0, 200)}, next=${!!nextBtn}`);
  nextBtn.click();
  await settle(20);
  const idsAfter = box.querySelectorAll('[data-pg-dep-logs]').map((b) => b.dataset.pgDepLogs);
  assert(idsAfter.some((id) => !['pgd-00', 'pgd-01'].includes(id)) && idsAfter.includes('pgd-20'),
    `点击下一页后未渲染第 2 页内容: ${JSON.stringify(idsAfter)}`);
});

// 通用多页列表桩：按 page 参数切页，第 2 页放置独特资源名
function makeListStub(itemFactory, perPageDefault = 50, totalCountOverride = null) {
  const page1 = [];
  for (let i = 0; i < perPageDefault; i++) page1.push(itemFactory(i, 1));
  return async (method, p) => {
    const q = queryOf(p);
    const page = Number(q.get('page')) || 1;
    const perPage = Number(q.get('per_page')) || perPageDefault;
    const mk = (i, pg) => itemFactory(i, pg);
    if (page === 1) {
      // 若请求方指定了 per_page，按请求方 per_page 生成满页
      const arr = Array.from({ length: perPage }, (_, i) => mk(i, 1));
      return { result: arr, result_info: { page: 1, per_page: perPage, total_count: totalCountOverride ?? perPage * 2, total_pages: 2 } };
    }
    if (page === 2) {
      const arr = Array.from({ length: Math.max(1, Math.min(perPage, 5)) }, (_, i) => mk(perPageDefault + i, 2));
      return { result: arr, result_info: { page: 2, per_page: perPage, total_count: totalCountOverride ?? perPage * 2, total_pages: 2 } };
    }
    return { result: [], result_info: { page, per_page: perPage, total_count: perPage * 2, total_pages: 2 } };
  };
}

await test('G-07 kv.js：命名空间有界拉取多页，第 2 页命名空间可在 UI 看到且 viewer 写守卫仍生效', async () => {
  const env = makeShellEnv({ role: 'viewer' });
  const listStub = makeListStub((i, pg) => ({ id: `ns-id-${pg}-${i}`, title: pg === 2 && i === 50 ? 'ns-page2-unique' : `ns-p${pg}-${i}` }));
  // 确保第 2 页第 1 项就是独特名称（不同 per_page 实现下都稳定命中）
  const cf = async (method, p) => {
    const u = String(p);
    if (u.includes('/storage/kv/namespaces')) {
      const q = queryOf(u);
      const page = Number(q.get('page')) || 1;
      const perPage = Number(q.get('per_page')) || 50;
      if (page === 1) return { result: Array.from({ length: perPage }, (_, i) => ({ id: `ns1-${i}`, title: `ns-first-${i}` })), result_info: { page, per_page: perPage, total_pages: 2, total_count: perPage + 3 } };
      return { result: [{ id: 'ns-uniq', title: 'ns-page2-unique' }, { id: 'ns2-b', title: 'ns2-b' }], result_info: { page, per_page: perPage, total_pages: 2, total_count: perPage + 3 } };
    }
    return { result: { cursor: '' } };
  };
  const core = { ...env.coreBase, cf, api: async () => ({}) };
  const kv = loadEsm('public/js/views/kv.js', { '../core.js': core, '../shell.js': env.shell, '../batch.js': batchMock }, env.sandboxExtra);
  await kv.viewKv({ e: env.shell.bumpEpoch(), signal: new AbortController().signal });
  const view = env.doc.getElementById('view');
  assert(view.textContent.includes('ns-page2-unique'), `KV 第 2 页命名空间未出现: ${view.textContent.slice(0, 160)}`);
  assert(view.querySelectorAll('[data-kv-browse]').length >= 2, '浏览按钮选择器异常');
  assert(env.doc.getElementById('kv-create').disabled === true, 'viewer 下 #kv-create 未置灰');
  assert(view.querySelector('[data-kv-del]').disabled === true, 'viewer 下 [data-kv-del] 未置灰');
});

await test('G-07 kv.js：命名空间超过页数硬上限时给出截断明示且不无限请求', async () => {
  const env = makeShellEnv();
  let calls = 0;
  const cf = async (method, p) => {
    calls += 1;
    const q = queryOf(p);
    const perPage = Number(q.get('per_page')) || 100;
    return { result: Array.from({ length: perPage }, (_, i) => ({ id: `x${calls}-${i}`, title: `ns-${calls}-${i}` })), result_info: { page: Number(q.get('page')) || 1, per_page: perPage, total_pages: 500, total_count: perPage * 500 } };
  };
  const kv = loadEsm('public/js/views/kv.js', { '../core.js': { ...env.coreBase, cf, api: async () => ({}) }, '../shell.js': env.shell, '../batch.js': batchMock }, env.sandboxExtra);
  await kv.viewKv({ e: env.shell.bumpEpoch(), signal: new AbortController().signal });
  assert(calls <= 25, `分页拉取未收敛（请求 ${calls} 次）`);
  const txt = env.doc.getElementById('view').textContent;
  assert(/已加载前|仅.*前|更多.*控制台|截断/.test(txt), `超限截断无界面提示: ${txt.slice(0, 200)}`);
});

await test('G-07 d1.js：数据库有界拉取多页，第 2 页库在 UI 可访问且原选择器不变', async () => {
  const env = makeShellEnv();
  const cf = async (method, p) => {
    const q = queryOf(p);
    const page = Number(q.get('page')) || 1;
    const perPage = Number(q.get('per_page')) || 50;
    if (page === 1) return { result: [{ uuid: 'd1-first', name: 'db-first' }], result_info: { page, per_page: perPage, total_pages: 2, total_count: 2 } };
    return { result: [{ uuid: 'd1-uuid-page2-unique', name: 'd1-page2-unique' }], result_info: { page, per_page: perPage, total_pages: 2, total_count: 2 } };
  };
  const d1 = loadEsm('public/js/views/d1.js', { '../core.js': { ...env.coreBase, cf, api: async () => ({}) }, '../shell.js': env.shell }, env.sandboxExtra);
  await d1.viewD1({ e: env.shell.bumpEpoch(), signal: new AbortController().signal });
  const view = env.doc.getElementById('view');
  assert(view.textContent.includes('d1-page2-unique'), 'D1 第 2 页库未渲染');
  assert(view.querySelector('[data-d1-q="d1-uuid-page2-unique"]'), 'D1 SQL 查询按钮 data-d1-q 选择器变化');
  assert(view.querySelector('[data-d1-del="d1-uuid-page2-unique"]'), 'D1 删除按钮选择器变化');
});

await test('G-07 pages.js：项目有界拉取多页，第 2 页项目可点且跳转面板可用', async () => {
  const env = makeShellEnv();
  const cf = async (method, p) => {
    const u = String(p);
    const q = queryOf(u);
    const page = Number(q.get('page')) || 1;
    if (u.includes('/deployments')) return { result: [], result_info: { total_count: 0, total_pages: 1 } };
    if (page === 1) return { result: [{ name: 'proj-first', production_branch: 'main' }], result_info: { page, total_pages: 2, total_count: 2 } };
    return { result: [{ name: 'proj-page2-unique', production_branch: 'main' }], result_info: { page, total_pages: 2, total_count: 2 } };
  };
  const depMod = loadEsm('public/js/views/pages-deployments.js', { '../core.js': { ...env.coreBase, cf } }, env.sandboxExtra);
  const deps = {
    '../core.js': { ...env.coreBase, cf, api: async () => ({}) },
    '../shell.js': env.shell,
    './pages-domains.js': { pagesDomainsPanel: () => () => {} },
    './pages-deployments.js': depMod,
    './pages-settings.js': { pagesSettingsPanel: () => () => {} },
  };
  const pg = loadEsm('public/js/views/pages.js', deps, env.sandboxExtra);
  await pg.viewPages({ e: env.shell.bumpEpoch(), signal: new AbortController().signal });
  const view = env.doc.getElementById('view');
  assert(view.textContent.includes('proj-page2-unique'), 'Pages 第 2 页项目未渲染');
  const btn = view.querySelector('[data-pg="proj-page2-unique"]');
  assert(btn, 'Pages 项目部署历史按钮选择器变化');
  btn.onclick();
  await settle(10);
  assert(env.doc.getElementById('pg-detail').innerHTML.includes('proj-page2-unique'), '点击第 2 页项目部署历史未打开对应面板');
});

await test('G-07 r2.js：桶列表有界拉取多页（cursor 或 page），第 2 页桶与浏览链接可见', async () => {
  const env = makeShellEnv();
  const cf = async (method, p) => {
    const q = queryOf(p);
    const page = Number(q.get('page')) || 1;
    const cursor = q.get('cursor') || '';
    const isSecond = page === 2 || cursor === 'cursor-page-2';
    const perPage = Number(q.get('per_page')) || 50;
    return {
      result: { buckets: isSecond
        ? [{ name: 'r2-bucket-page2-unique', creation_date: '2026-02-01' }]
        : [{ name: 'r2-bucket-first', creation_date: '2026-01-01' }] },
      result_info: isSecond
        ? { page: 2, per_page: perPage, total_pages: 2, total_count: 2, cursor: '' }
        : { page: 1, per_page: perPage, total_pages: 2, total_count: 2, cursor: 'cursor-page-2' },
    };
  };
  const api = async (p) => (String(p).includes('/creds') ? { r2: { configured: true, accessKeyIdMasked: 'AKID***' } } : {});
  const r2 = loadEsm('public/js/views/r2.js', {
    '../core.js': { ...env.coreBase, cf, api }, '../shell.js': env.shell, '../batch.js': batchMock,
    './r2-dialogs.js': { openR2Lifecycle: () => {}, openR2Domains: () => {}, openR2Cors: () => {} },
  }, env.sandboxExtra);
  await r2.viewR2({ e: env.shell.bumpEpoch(), signal: new AbortController().signal });
  const view = env.doc.getElementById('view');
  assert(view.textContent.includes('r2-bucket-page2-unique'), `R2 第 2 页桶未渲染: ${view.textContent.slice(0, 200)}`);
  const link = view.querySelector('a[href="#/r2/r2-bucket-page2-unique"]');
  assert(link, 'R2 桶浏览对象 hash 格式改变');
  assert(view.querySelector('[data-r2-dom="r2-bucket-page2-unique"]'), 'R2 自定义域按钮选择器变化');
});

await test('G-07 r2.js：上传分片提示文案不再写死 32 MB / 8 MB', async () => {
  const env = makeShellEnv();
  const src = fs.readFileSync(path.join(ROOT, 'public/js/views/r2.js'), 'utf8');
  assert(!src.includes('超过 32 MB 的文件自动改用分片上传'), 'r2.js 仍写死「超过 32 MB 自动改用分片上传（8 MB/片）」旧文案');
});

await test('G-07 workers.js 绑定下拉：有界多拉分页、截断时 select 旁明示且不塞假 option', async () => {
  const env = makeShellEnv();
  const perCapPages = { kv: 0 };
  // 1) KV 超过 5 页上限（total_pages=50）：截断提示 + option 全是真实 value
  const cfMany = async (method, p) => {
    const u = String(p);
    const q = queryOf(u);
    const page = Number(q.get('page')) || 1;
    const perPage = Number(q.get('per_page')) || 100;
    if (u.includes('/storage/kv/namespaces')) {
      perCapPages.kv = Math.max(perCapPages.kv, page);
      return { result: Array.from({ length: perPage }, (_, i) => ({ id: `kv-${page}-${i}`, title: `KV-${page}-${i}` })), result_info: { page, per_page: perPage, total_pages: 50, total_count: perPage * 50 } };
    }
    if (u.includes('/r2/buckets')) return { result: { buckets: [{ name: `r2-${page}` }] }, result_info: { page, total_pages: 1, total_count: 1 } };
    if (u.includes('/d1/database')) return { result: [{ uuid: `d1-${page}`, name: `d1-${page}` }], result_info: { page, total_pages: 1, total_count: 1 } };
    if (u.endsWith('/workers/scripts')) return { result: [{ id: 'script-1' }] };
    if (u.endsWith('/queues') || u.includes('/queues?')) {
      // 队列接口无分页元数据且每页满额 → 拉满上限后提示截断
      return { result: Array.from({ length: perPage }, (_, i) => ({ queue_id: `q-${page}-${i}`, queue_name: `queue-${page}-${i}` })) };
    }
    return { result: [] };
  };
  const deps = { '../core.js': { ...env.coreBase, cf: cfMany, api: async () => ({}) }, '../shell.js': env.shell };
  const workers = loadEsm('public/js/views/workers.js', deps, env.sandboxExtra, ['openWorkerBindings']);
  const editor = env.doc.createElement('div');
  env.doc.body.appendChild(editor);
  workers.openWorkerBindings({ acc: '/accounts/acc1', editor, name: 'w-bind', bindings: [], reload: () => {} });
  await settle(30);
  assert(perCapPages.kv >= 2 && perCapPages.kv <= 10, `KV 下拉分页页数异常: ${perCapPages.kv}`);
  const typeSel = env.doc.getElementById('wb-type');
  const targetSel = env.doc.getElementById('wb-target');
  assert(typeSel && targetSel, '绑定下拉未渲染');
  typeSel.value = 'kv_namespace';
  typeSel.onchange();
  const opts = [...targetSel.options].map((o) => o.getAttribute('value'));
  assert(opts.length > 50 && opts.every((v) => v && v.startsWith('kv-')), `KV option 异常（含假 option 或未多拉页）: count=${opts.length}`);
  const hintText = editor.textContent;
  assert(/仅加载了前|更多请|仅.*前\s*\d+/.test(hintText) && hintText.includes('更多'), `未拉全下拉缺少截断提示: ${hintText.slice(0, 300)}`);
  typeSel.value = 'queue';
  typeSel.onchange();
  const qOpts = [...targetSel.options].map((o) => o.getAttribute('value'));
  assert(qOpts.length > 0 && qOpts.every((v) => v.startsWith('queue-')), `Queue option value 被干扰: ${JSON.stringify(qOpts.slice(0, 3))}`);
  assert(/仅加载了前|更多请/.test(editor.textContent), 'Queue 满页截断未提示');

  // 2) 小数据集（全部拉全）不误报截断且 option 精确
  const cfSmall = async (method, p) => {
    const u = String(p);
    if (u.includes('/storage/kv/namespaces')) return { result: [{ id: 'ns-a', title: 'A' }, { id: 'ns-b', title: 'B' }], result_info: { page: 1, per_page: 100, total_pages: 1, total_count: 2 } };
    if (u.includes('/r2/buckets')) return { result: { buckets: [{ name: 'bk1' }] }, result_info: { page: 1, per_page: 100, total_pages: 1, total_count: 1 } };
    if (u.includes('/d1/database')) return { result: [{ uuid: 'd1-a', name: 'D1A' }] };
    if (u.endsWith('/workers/scripts')) return { result: [{ id: 'script-1' }] };
    if (u.endsWith('/queues') || u.includes('/queues?')) return { result: [{ queue_id: 'q1', queue_name: 'qname1' }] };
    return { result: [] };
  };
  const env2 = makeShellEnv();
  const w2 = loadEsm('public/js/views/workers.js', { '../core.js': { ...env2.coreBase, cf: cfSmall, api: async () => ({}) }, '../shell.js': env2.shell }, env2.sandboxExtra, ['openWorkerBindings']);
  const ed2 = env2.doc.createElement('div');
  env2.doc.body.appendChild(ed2);
  w2.openWorkerBindings({ acc: '/accounts/acc1', editor: ed2, name: 'w2', bindings: [], reload: () => {} });
  await settle(30);
  const ts2 = env2.doc.getElementById('wb-type');
  const tt2 = env2.doc.getElementById('wb-target');
  ts2.value = 'kv_namespace';
  ts2.onchange();
  const smallVals = [...tt2.options].map((o) => o.getAttribute('value'));
  assert(smallVals.length === 2 && smallVals[0] === 'ns-a' && smallVals[1] === 'ns-b', `小数据集 option 数量/值变化: ${JSON.stringify(smallVals)}`);
  assert(!/仅加载了前/.test(ed2.textContent), `全部拉全却误报截断: ${ed2.textContent}`);

  // 3) 多拉几页但未超限：第 2 页目标直接可选且不报截断
  const cfTwoPages = async (method, p) => {
    const u = String(p);
    const q = queryOf(u);
    const page = Number(q.get('page')) || 1;
    if (u.includes('/storage/kv/namespaces')) {
      if (page === 1) return { result: [{ id: 'ns-page1' , title: 'P1' }], result_info: { page: 1, total_pages: 2, total_count: 2 } };
      return { result: [{ id: 'ns-page2-selectable', title: 'P2' }], result_info: { page: 2, total_pages: 2, total_count: 2 } };
    }
    return cfSmall(method, p);
  };
  const env3 = makeShellEnv();
  const w3 = loadEsm('public/js/views/workers.js', { '../core.js': { ...env3.coreBase, cf: cfTwoPages, api: async () => ({}) }, '../shell.js': env3.shell }, env3.sandboxExtra, ['openWorkerBindings']);
  const ed3 = env3.doc.createElement('div');
  env3.doc.body.appendChild(ed3);
  w3.openWorkerBindings({ acc: '/accounts/acc1', editor: ed3, name: 'w3', bindings: [], reload: () => {} });
  await settle(30);
  const tt3 = env3.doc.getElementById('wb-target');
  const vals3 = [...tt3.options].map((o) => o.getAttribute('value'));
  assert(vals3.includes('ns-page2-selectable'), `第 2 页 KV 未进入下拉: ${JSON.stringify(vals3)}`);
  assert(!/仅加载了前/.test(ed3.textContent), '两页已全部拉全不应提示截断');
});

await test('G-07 r2-dialogs.js：所属站点下拉可跨页选择 zone（120 个 3 页），超限显示截断提示', async () => {
  const env = makeShellEnv();
  const zones = Array.from({ length: 120 }, (_, i) => ({ id: `zone-id-${i}`, name: `site${i}.example.com` }));
  const cf = async (method, p) => {
    const q = queryOf(p);
    const page = Number(q.get('page')) || 1;
    const perPage = Number(q.get('per_page')) || 50;
    return { result: zones.slice((page - 1) * perPage, page * perPage), result_info: { page, per_page: perPage, total_count: 120, total_pages: 3 } };
  };
  const api = async (p) => (String(p).includes('/domains') ? { custom: [], managed: { domain: 'b.r2.dev', enabled: true } } : { rules: [] });
  let dlgBody = null;
  const openDialog = () => {
    dlgBody = env.doc.createElement('div');
    env.doc.body.appendChild(dlgBody);
    return { body: dlgBody, setBody: (h) => { dlgBody.innerHTML = h; } };
  };
  const core = { ...env.coreBase, cf, api, openDialog };
  const mod = loadEsm('public/js/views/r2-dialogs.js', { '../core.js': core }, env.sandboxExtra);
  await mod.openR2Domains('acc1', 'bucket1');
  const sel = env.doc.getElementById('dm-zone');
  assert(sel, '#dm-zone 下拉未渲染');
  const optVals = [...sel.options].map((o) => o.getAttribute('value'));
  assert(optVals.includes('zone-id-75'), `第 2 页 zone 未在下拉中: 共 ${optVals.length} 项`);
  assert(optVals.includes('zone-id-110'), `第 3 页 zone 未在下拉中: 共 ${optVals.length} 项`);
  assert(optVals.every((v, i) => (i === 0 ? v === '' : v.startsWith('zone-id-'))), `option value 格式异常: ${optVals.slice(0, 3).join(',')}`);

  // 超限（例如 1200 个 zone，页上限 10 页 = 500）：显示明确截断提示
  const manyZones = Array.from({ length: 1200 }, (_, i) => ({ id: `big-zone-${i}`, name: `big${i}.example.com` }));
  const cfBig = async (method, p) => {
    const q = queryOf(p);
    const page = Number(q.get('page')) || 1;
    const perPage = Number(q.get('per_page')) || 50;
    return { result: manyZones.slice((page - 1) * perPage, page * perPage), result_info: { page, per_page: perPage, total_count: 1200, total_pages: 24 } };
  };
  const envBig = makeShellEnv();
  let bigBody = null;
  const openDialogBig = () => {
    bigBody = envBig.doc.createElement('div');
    envBig.doc.body.appendChild(bigBody);
    return { body: bigBody, setBody: (h) => { bigBody.innerHTML = h; } };
  };
  const modBig = loadEsm('public/js/views/r2-dialogs.js', { '../core.js': { ...envBig.coreBase, cf: cfBig, api, openDialog: openDialogBig } }, envBig.sandboxExtra);
  await modBig.openR2Domains('acc1', 'bucket2');
  assert(/已加载前|仅.*前\s*\d+|截断/.test(bigBody.textContent) && /更多/.test(bigBody.textContent),
    `zone 下拉超页数上限未提示截断: ${bigBody.textContent.slice(-200)}`);
});

// ==================== 3. Q1-09 alerts.js 翻页复用规则目录 ====================
await test('Q1-09 alerts：初次并行拉取；历史翻页/筛选不重拉 /alerts；规则变更后重新拉取；空态文案保留', async () => {
  const env = makeShellEnv();
  const apiCalls = [];
  const firstRulesDef = deferred();
  const rule = { id: 'r1', name: 'R1', type: 'ssl', threshold: 10, enabled: true, webhookUrl: 'https://h.example', accountIds: null, lastResult: null };
  let rulesVersion = 0;
  const api = (p, opts = {}) => {
    const method = opts.method || 'GET';
    apiCalls.push({ p: String(p), method });
    const u = String(p);
    if (method === 'GET' && u === '/alerts') {
      if (rulesVersion === 0) { rulesVersion = 1; return firstRulesDef.promise; }
      return Promise.resolve({ rules: [{ ...rule, threshold: 20 }], engine: { types: [{ name: 'ssl', label: '证书', unit: '天', defaultThreshold: 10, min: 1, max: 99, hint: 'h' }], intervalMs: 60000 } });
    }
    if (method === 'GET' && u.startsWith('/alerts/history')) {
      const q = queryOf(u);
      const offset = Number(q.get('offset')) || 0;
      return Promise.resolve({
        entries: Array.from({ length: 20 }, (_, i) => ({ ts: '2026-01-01', ruleName: 'R1', status: 'ok', type: 'ssl', count: 1, zones: [], elapsedMs: 1, offset, i })),
        matched: 65, facets: { rules: [{ id: 'r1', name: 'R1', count: 65 }], statuses: [] },
      });
    }
    if (method === 'POST' && u === '/alerts') return Promise.resolve({ rule });
    if (method === 'POST' && u.includes('/test')) return Promise.resolve({ evaluated: [] });
    if (method === 'PUT' || method === 'DELETE') return Promise.resolve({ ok: true });
    return Promise.resolve({});
  };
  const core = { ...env.coreBase, api };
  const ep0 = env.shell.bumpEpoch();
  const alerts = loadEsm('public/js/views/alerts.js', { '../core.js': core, '../shell.js': env.shell }, env.sandboxExtra);

  const rulesGetsBeforeMount = apiCalls.filter((c) => c.method === 'GET' && c.p === '/alerts').length;
  const mountP = alerts.viewAlerts({ e: ep0, signal: new AbortController().signal });
  await settle(5);
  const earlyHistoryCount = apiCalls.filter((c) => c.method === 'GET' && c.p.startsWith('/alerts/history')).length;
  assert(earlyHistoryCount === 1, `初次进入 /alerts 与 /alerts/history 未并行发出（history 请求数=${earlyHistoryCount}）`);
  firstRulesDef.resolve({ rules: [rule], engine: { types: [{ name: 'ssl', label: '证书', unit: '天', defaultThreshold: 10, min: 1, max: 99, hint: 'h' }], intervalMs: 60000 } });
  await mountP;

  const rulesGetCount = () => apiCalls.filter((c) => c.method === 'GET' && c.p === '/alerts').length - rulesGetsBeforeMount;
  assert(rulesGetCount() === 1, `初次进入 /alerts GET 次数=${rulesGetCount()}`);

  await env.doc.getElementById('ah-next').onclick();
  await settle(5);
  env.doc.getElementById('ah-rule').value = 'r1';
  await env.doc.getElementById('ah-apply').onclick();
  await settle(5);
  await env.doc.getElementById('ah-next').onclick();
  await settle(5);

  const histUrls = apiCalls.filter((c) => c.method === 'GET' && c.p.startsWith('/alerts/history')).map((c) => c.p);
  assert(rulesGetCount() === 1, `翻页/筛选历史仍重复拉取规则目录 /alerts（当前 GET /alerts 次数=${rulesGetCount()}）`);
  assert(histUrls.length === 4 && histUrls.some((u) => u.includes('offset=20')) && histUrls.some((u) => u.includes('ruleId=r1')),
    `历史查询未携带 offset/ruleId 参数: ${JSON.stringify(histUrls)}`);

  // 触发规则启停 → 规则缓存失效重拉 /alerts
  const tog = env.doc.querySelectorAll('[data-al-toggle]')[0];
  assert(tog, '规则启停按钮未渲染');
  await tog.onclick();
  await settle(5);
  assert(rulesGetCount() === 2, `规则启停变更后未重新拉取规则目录（GET /alerts=${rulesGetCount()}）`);

  // 触发新建规则 → 再次拉取规则目录
  env.doc.getElementById('al-name').value = 'R2';
  env.doc.getElementById('al-url').value = 'https://h2.example';
  await env.doc.getElementById('al-add').onclick();
  await settle(5);
  assert(rulesGetCount() === 3, `新建规则后未刷新规则目录（GET /alerts=${rulesGetCount()}）`);

  // 空态文案保留
  const envEmpty = makeShellEnv();
  const apiEmpty = async (p) => (String(p) === '/alerts'
    ? { rules: [], engine: { types: [] } }
    : { entries: [], matched: 0, facets: { rules: [], statuses: [] } });
  const alerts2 = loadEsm('public/js/views/alerts.js', { '../core.js': { ...envEmpty.coreBase, api: apiEmpty }, '../shell.js': envEmpty.shell }, envEmpty.sandboxExtra);
  await alerts2.viewAlerts({ e: envEmpty.shell.bumpEpoch(), signal: new AbortController().signal });
  assert(envEmpty.doc.getElementById('view').textContent.includes('还没有告警规则'), '告警空态「还没有告警规则」丢失');
});

// ==================== 4. G-23 transform.js 2048 前端校验 ====================
function loadServerHeadersProblem() {
  const code = fs.readFileSync(path.join(ROOT, 'server/routes/transform.js'), 'utf8')
    + '\nmodule.exports.__headersProblem = headersProblem;\n';
  const mod = { exports: {} };
  const fakeRequire = () => ({});
  new Function('require', 'module', 'exports', code)(fakeRequire, mod, mod.exports);
  return mod.exports.__headersProblem;
}

await test('G-23 transform：header 值 2048 放行发保存、2049 前端拦截不发请求并提示，服务端阈值一致', async () => {
  const env = makeShellEnv();
  const zid = 'd'.repeat(32);
  const apiCalls = [];
  const api = async (p, opts = {}) => {
    const method = opts.method || 'GET';
    apiCalls.push({ p: String(p), method, body: opts.body });
    if (method === 'GET' && String(p).includes('/headers/')) return { ruleset: null, rules: [] };
    if (method === 'PUT') return { ok: true };
    return {};
  };
  const core = {
    ...env.coreBase, api,
    loadZonePicker: async () => ({ zones: [{ id: zid, name: 'example.com' }], truncated: false, missing: false }),
    zoneMissingBox: () => '', zonePickerHint: () => '',
  };
  const mod = loadEsm('public/js/views/transform.js', { '../core.js': core, '../shell.js': env.shell, './transform-origin.js': { mountOrigin: () => ({ load: async () => {} }) } }, env.sandboxExtra);
  await mod.viewTransform({ e: env.shell.bumpEpoch(), signal: new AbortController().signal });
  const row = env.doc.querySelector('[data-rq-row]');
  assert(row, 'transform 请求头行未渲染');
  row.querySelector('.rq-hname').value = 'X-Long-Test';
  row.querySelector('.rq-hop').value = 'set';
  row.querySelector('.rq-hmode').value = 'static';

  const valInput = row.querySelector('.rq-hval');
  valInput.value = 'a'.repeat(2048);
  env.doc.getElementById('rq-save').onclick();
  await settle(20);
  const putAfter2048 = apiCalls.filter((c) => c.method === 'PUT' && c.p.includes('/headers/request'));
  assert(putAfter2048.length === 1, `2048 长度合法值未发出保存请求（PUT 次数=${putAfter2048.length}）`);

  // 注意：保存成功后表单 resetForm 重建行，重新取行
  const row2 = env.doc.querySelector('[data-rq-row]');
  row2.querySelector('.rq-hname').value = 'X-Long-Test';
  row2.querySelector('.rq-hop').value = 'set';
  row2.querySelector('.rq-hmode').value = 'static';
  row2.querySelector('.rq-hval').value = 'a'.repeat(2049);
  env.doc.getElementById('rq-save').onclick();
  await settle(20);
  const putAfter2049 = apiCalls.filter((c) => c.method === 'PUT' && c.p.includes('/headers/request'));
  assert(putAfter2049.length === 1, `2049 超长 header 值前端未拦截，发出了保存请求（PUT=${putAfter2049.length}）`);
  assert(env.toasts.some((t) => t.isErr && /2048|过长|长度/.test(t.msg)), `前端拦截未给出含 2048/过长的错误提示: ${JSON.stringify(env.toasts)}`);

  // 表达式模式同样拦截
  row2.querySelector('.rq-hval').value = 'x'.repeat(2049);
  row2.querySelector('.rq-hmode').value = 'expression';
  await env.doc.getElementById('rq-save').onclick();
  await settle(10);
  assert(apiCalls.filter((c) => c.method === 'PUT' && c.p.includes('/headers/request')).length === 1, '2049 表达式未被前端拦截');

  // 与服务端 headersProblem 边界对账（value 与 expression 两种字段）
  const headersProblem = loadServerHeadersProblem();
  const mkRule = (len, expr) => ({
    expression: 'true', description: 'd', enabled: true,
    action_parameters: { headers: { 'X-Long-Test': expr ? { operation: 'set', expression: 'a'.repeat(len) } : { operation: 'set', value: 'a'.repeat(len) } } },
  });
  for (const len of [2048, 2049]) {
    for (const expr of [false, true]) {
      const srv = headersProblem(mkRule(len, expr), 'request');
      if (len === 2048) assert(!srv, `服务端 2048 应放行，实际报错: ${srv}`);
      else assert(!!srv && String(srv).includes('过长'), `服务端 2049 未拒绝: ${srv}`);
    }
  }
  // 多字节字符同样按 JS .length 口径一致
  assert(!headersProblem({ expression: 'true', action_parameters: { headers: { 'X-M': { operation: 'set', value: '中'.repeat(2048) } } } }, 'request'), '服务端中文 2048 应放行');
});

// ==================== 5. Q1-11 本组死导出清理 ====================
await test('Q1-11 write-guard.js 不再导出 deniedReason，其余导出键完整且内部逻辑仍工作', () => {
  const names = Object.keys(wg).sort();
  assert(!('deniedReason' in wg), `write-guard.js 仍导出 deniedReason: ${names.join(',')}`);
  for (const k of ['AREA_OPTIONS', 'AREA_LABEL', 'AREA_SHORT', 'WRITE_RULES', 'canWriteArea', 'applyWriteGuards']) {
    assert(k in wg, `write-guard.js 丢失在用导出 ${k}`);
  }
  const el = { tagName: 'BUTTON', nodeType: 1, dataset: {}, disabled: false, classList: { add() {} }, _attrs: {}, getAttribute(k) { return this._attrs[k] ?? null; }, setAttribute(k, v) { this._attrs[k] = String(v); }, matches: (s) => s === '#kv-create' };
  wg.applyWriteGuards(el, { role: 'viewer', writeAreas: [], known: true });
  assert(el.disabled === true && String(el.getAttribute('title')).includes('只读'), '去掉导出后内部 deniedReason 调用异常');
});

await test('Q1-11 path-policy-test.mjs 不再导出 policyCases，保留 runPolicyTests 且直接运行 exit 0', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'scripts/path-policy-test.mjs')).href);
  assert(typeof mod.runPolicyTests === 'function', 'runPolicyTests 导出丢失');
  assert(!('policyCases' in mod), `path-policy-test.mjs 仍导出 policyCases: ${Object.keys(mod).join(',')}`);
  const r = mod.runPolicyTests();
  assert(r.fail === 0, `path-policy 用例失败: ${JSON.stringify(r.details)}`);
  const child = spawnSync(process.execPath, [path.join(ROOT, 'scripts/path-policy-test.mjs')], { encoding: 'utf8', timeout: 20000 });
  assert(child.status === 0, `直接运行 path-policy-test.mjs 退出码=${child.status} stderr=${child.stderr}`);
});

await test('Q1-10 core-base/core/write-guard 死包装 canWrite 已彻底移除且 canWriteArea 保留', async () => {
  const fsys = await import('node:fs');
  const baseSrc = fsys.readFileSync(path.join(ROOT, 'public/js/lib/core-base.js'), 'utf8');
  const coreSrc = fsys.readFileSync(path.join(ROOT, 'public/js/core.js'), 'utf8');
  const wgSrc = fsys.readFileSync(path.join(ROOT, 'public/js/write-guard.js'), 'utf8');
  assert(!/\bcanWrite\b/.test(baseSrc), 'core-base.js 仍残留 canWrite 标识符');
  assert(!/\bcanWrite\b/.test(coreSrc), 'core.js 仍残留 canWrite 转发行');
  assert(!/\bcanWrite\b/.test(wgSrc), 'write-guard.js 注释仍引用不存在的 canWrite');
  assert(/canWriteArea/.test(baseSrc), 'canWriteArea 被误删');
});

clearTimeout(watchdog);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
