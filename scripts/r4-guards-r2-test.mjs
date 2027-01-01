// scripts/r4-guards-r2-test.mjs — R4-B 守卫集中兜底 / R2 上限 / G-10 编辑态归属自测
// 零外部依赖：ESM-to-VM 直接执行磁盘真实产品源码 + 最小 DOM/ MutationObserver 模拟 + 子进程真实 HTTP 服务。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MiB = 1024 * 1024;
const watchdog = setTimeout(() => { console.error('R4-B HARD TIMEOUT'); process.exit(3); }, 100000);

let pass = 0;
let fail = 0;
const cases = [];
function test(name, fn) { cases.push({ name, fn }); }

// ==================== 小型 ESM -> VM 装载器（只转换内存字符串，不改产品文件） ====================
function loadEsm(rel, deps = {}, sandboxExtra = {}) {
  let src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const preface = [];

  src = src.replace(/import\s*\{([\s\S]*?)\}\s*from\s*'([^']+)'\s*;?/g, (_, names, spec) => {
    const pairs = names.split(',').map((s) => s.trim()).filter(Boolean).map((item) => {
      const parts = item.replace(/\s+/g, ' ').split(/\s+as\s+/);
      return parts.length === 2 ? `${parts[0]}: ${parts[1]}` : parts[0];
    });
    preface.push(`const { ${pairs.join(', ')} } = __deps[${JSON.stringify(spec)}];`);
    return '';
  });

  const exportsMap = new Map(); // exportName -> localName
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

// ==================== 最小 DOM 模拟（支持 innerHTML / 属性 / 选择器 / childList 通知） ====================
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

function createDom(ObserverClass = null) {
  const doc = {};
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

  class TextNode {
    constructor(text) { this.nodeType = 3; this.nodeValue = String(text); this.parentNode = null; }
    get textContent() { return this.nodeValue; }
    set textContent(v) { this.nodeValue = String(v); }
    get isConnected() { let p = this; while (p.parentNode) p = p.parentNode; return p === doc.documentElement || p === doc.body; }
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
      this.files = [];
    }
    _syncClassAttr() { this._attrs.class = [...this._classes].join(' '); }
    get id() { return this._attrs.id || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return [...this._classes].join(' '); }
    set className(v) { this.setAttribute('class', v); }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get firstElementChild() { return this.children[0] || null; }
    get isConnected() { let p = this; while (p.parentNode) p = p.parentNode; return p === doc.documentElement || p === doc.body; }
    get innerHTML() { return this.childNodes.map(serialize).join(''); }
    set innerHTML(v) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      parseHtml(String(v), this);
      const selects = (this.tagName === 'SELECT' ? [this] : []).concat(this.querySelectorAll('select'));
      for (const s of selects) s._syncSelectValue();
      if (ObserverClass) ObserverClass.broadcast({ type: 'childList', target: this, addedNodes: this.childNodes.slice() });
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
      if (ObserverClass) ObserverClass.broadcast({ type: 'childList', target: this, addedNodes: [t] });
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
      if (ObserverClass) ObserverClass.broadcast({ type: 'childList', target: this, addedNodes: [child] });
      return child;
    }
    remove() {
      if (this.parentNode) {
        const p = this.parentNode;
        const idx = p.childNodes.indexOf(this);
        if (idx >= 0) p.childNodes.splice(idx, 1);
        this.parentNode = null;
        if (ObserverClass) ObserverClass.broadcast({ type: 'childList', target: p, addedNodes: [] });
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
        const attrBody = m[2];
        for (const am of attrBody.matchAll(/([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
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
    if (doc.documentElement.id === id) return doc.documentElement;
    for (const el of doc.documentElement.querySelectorAll('[id]')) if (el.id === id) return el;
    return null;
  };
  doc.querySelectorAll = (sel) => doc.documentElement.querySelectorAll(sel);
  doc.querySelector = (sel) => doc.documentElement.querySelector(sel);
  return doc;
}

// ==================== MutationObserver 桩（自动微任务投递 + 手动 trigger） ====================
function createObserverMock() {
  class MockMO {
    static instances = [];
    static broadcast(rec) {
      for (const inst of MockMO.instances) inst._push(rec);
    }
    constructor(cb) {
      this.cb = cb;
      this.records = [];
      this.observed = [];
      this._scheduled = false;
      this.deliveryCount = 0;
      this.callbackCount = 0;
      MockMO.instances.push(this);
    }
    observe(target, options) { this.observed.push({ target, options }); }
    disconnect() { this.observed = []; }
    _push(rec) {
      let matched = false;
      for (const { target, options } of this.observed) {
        const inRoot = target === rec.target || (options && options.subtree && target && typeof target.contains === 'function' && target.contains(rec.target));
        if (!inRoot) continue;
        if (rec.type === 'childList' && !(options && options.childList)) continue;
        matched = true;
      }
      if (!matched) return;
      this.records.push(rec);
      if (!this._scheduled) {
        this._scheduled = true;
        queueMicrotask(() => {
          this._scheduled = false;
          const batch = this.records.splice(0);
          if (!batch.length) return;
          this.deliveryCount += 1;
          this.callbackCount += 1;
          this.cb(batch, this);
        });
      }
    }
    // 手动推送（不走 observed 过滤，模拟直接投递任意 mutation 批次）
    trigger(records) {
      this.deliveryCount += 1;
      this.callbackCount += 1;
      this.cb(records, this);
    }
  }
  return MockMO;
}

function makeLocalStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));

function commonSandbox(doc, extra = {}) {
  return {
    document: doc,
    window: { location: { hash: '' } },
    location: { hash: '' },
    localStorage: makeLocalStorage(),
    ...extra,
  };
}

const wgModule = () => loadEsm('public/js/write-guard.js');

// ==================== 各视图 / shell 测试夹具 ====================
function makeShellHarness({ role = 'viewer', writeAreas = [] } = {}) {
  const MO = createObserverMock();
  const doc = createDom(MO);
  doc.body.innerHTML = '<div id="app"><div id="view"></div></div><div id="toast-box"></div>';
  const wg = wgModule();
  const perm = { role, writeAreas, known: true };
  const state = { role, username: 'tester', accountId: 'acc1', zoneId: '', writeAreas };
  const guardCalls = { n: 0 };
  const applyGuard = (root) => { guardCalls.n += 1; return wg.applyWriteGuards(root, perm); };
  const coreMock = {
    $app: doc.getElementById('app'), state, isViewer: () => perm.role === 'viewer', isAdmin: () => perm.role === 'admin',
    esc: escHtml, api: async () => ({}), hardLogout: () => {}, NAV_GROUPS: [],
    accountPicker: () => '<span class="account-picker"></span>', recoveryBanner: () => '', loadingState: (t) => t || '加载中',
    applyWriteGuards: applyGuard, writeAreasList: () => perm.writeAreas || [], versionShort: () => 'v0', go: () => {},
  };
  const shell = loadEsm('public/js/shell.js', { './core.js': coreMock }, commonSandbox(doc, { MutationObserver: MO }));
  return { doc, shell, MO, guardCalls, perm, state, applyGuard };
}

function makeKvHarness({ role = 'viewer', writeAreas = [] } = {}) {
  // 刻意不提供 MutationObserver：验证 kv 自身显式补调即可同步置灰，不依赖观察者兜底
  const doc = createDom(null);
  doc.body.innerHTML = '<div id="view"></div>';
  const wg = wgModule();
  const perm = { role, writeAreas, known: true };
  const applyGuard = (root) => wg.applyWriteGuards(root, perm);
  const toasts = [];
  const cfCalls = [];
  const cf = async (method, p) => {
    cfCalls.push({ method, p });
    if (method === 'GET' && /\/storage\/kv\/namespaces$/.test(p)) return { result: [{ id: 'ns1', title: 'ns-one' }] };
    if (method === 'GET' && /\/keys\?/.test(p)) return { result: [{ name: 'alpha' }, { name: 'beta' }], result_info: { cursor: '' } };
    return { result: {} };
  };
  const coreMock = {
    state: { accountId: 'acc1', role, writeAreas }, esc: escHtml, toast: (m, e) => toasts.push({ m, e }),
    api: async () => ({}), cf, accPath: () => '/acc/acc1',
    emptyState: (a, b) => `<div class="empty">${escHtml(a)} ${escHtml(b || '')}</div>`, loadingState: (t) => `<div class="loading">${t || '加载中'}</div>`,
    errorBox: (e) => `<div class="error-box">${escHtml(e && e.message || e)}</div>`, confirmDanger: async () => false,
    downloadStreamFile: async () => null, applyWriteGuards: applyGuard,
  };
  const shellMock = {
    layout: () => {}, epoch: 0, bindRetry: () => {},
    setView: (html) => { doc.getElementById('view').innerHTML = html; applyGuard(doc.getElementById('view')); },
  };
  const batchMock = { bindSelection: () => ({ wire() {}, picks: () => [] }) };
  const kv = loadEsm('public/js/views/kv.js', { '../core.js': coreMock, '../shell.js': shellMock, '../batch.js': batchMock },
    commonSandbox(doc, { MutationObserver: undefined }));
  return { doc, kv, toasts, cfCalls };
}

function makeR2UploadHarness(opts = {}) {
  // opts: { limits, limitsError, serverUploadMax, serverPartMax, failPartNumber }
  const doc = createDom(null);
  doc.body.innerHTML = '<div id="view"></div><div id="toast-box"></div>';
  const MiB1 = MiB;
  const serverUploadMax = opts.serverUploadMax || MiB1;
  const serverPartMax = opts.serverPartMax || 4 * MiB1;
  const log = { limitsCalls: 0, direct: [], parts: [], inits: [], completes: [], aborts: [] };
  let initSeq = 0;
  const httpErr = (status, msg) => Object.assign(new Error(msg), { status });

  const api = async (path, o = {}) => {
    const method = o.method || 'GET';
    if (path === '/r2-limits') {
      log.limitsCalls += 1;
      if (opts.limitsError) throw new Error('limits endpoint unavailable');
      return opts.limits || { uploadLimitBytes: MiB, partSizeBytes: 4 * MiB };
    }
    if (method === 'GET' && path.startsWith('/r2/acc1/objects?')) return { objects: [], prefixes: [] };
    if (method === 'PUT' && path.startsWith('/r2/acc1/object?')) {
      const size = o.body && o.body.size || 0;
      log.direct.push({ size, path });
      if (size > serverUploadMax) throw httpErr(413, `请求体超过 ${Math.round(serverUploadMax / MiB)}MB 限制`);
      return { ok: true, size };
    }
    if (method === 'POST' && path === '/r2/acc1/multipart/init') {
      initSeq += 1;
      const b = JSON.parse(o.body);
      log.inits.push(b);
      return { uploadId: `upload-abcdefgh-${initSeq}` };
    }
    if (method === 'PUT' && path.includes('/multipart/part?')) {
      const u = new URL('http://local' + path);
      const pn = Number(u.searchParams.get('partNumber'));
      const uid = u.searchParams.get('uploadId');
      const size = o.body && o.body.size || 0;
      log.parts.push({ partNumber: pn, uploadId: uid, size });
      if (size > serverPartMax) throw httpErr(413, `请求体超过 ${Math.round(serverPartMax / MiB)}MB 限制`);
      if (opts.failPartNumber === pn) throw httpErr(500, '模拟分片上游故障');
      return { ok: true, partNumber: pn, etag: `etag-${pn}` };
    }
    if (method === 'POST' && path === '/r2/acc1/multipart/complete') {
      log.completes.push(JSON.parse(o.body));
      return { ok: true };
    }
    if (method === 'DELETE' && path.includes('/multipart?')) {
      log.aborts.push(path);
      return { ok: true };
    }
    throw new Error(`未模拟的 R2 api 调用: ${method} ${path}`);
  };

  const toasts = [];
  const coreMock = {
    esc: escHtml, fmtTime: () => '-', fmtSize: (n) => String(n), toast: (m, e) => toasts.push({ m, e }),
    api, cf: async () => ({ result: [] }), accPath: () => '/acc/acc1', pickAccount: () => ({ id: 'acc1' }),
    emptyState: (a) => `<div class="empty">${escHtml(a)}</div>`, loadingState: (t) => `<div>${t || '加载中'}</div>`,
    errorBox: (e) => `<div class="error-box">${escHtml(e && e.message || e)}</div>`, confirmDanger: async () => false, askText: async () => null,
  };
  const shellMock = {
    layout: () => {}, epoch: 0, bindRetry: () => {},
    setView: (html) => { doc.getElementById('view').innerHTML = html; },
  };
  const batchMock = { bindSelection: () => ({ wire() {}, picks: () => [] }) };
  const r2dialogsMock = { openR2Lifecycle() {}, openR2Domains() {}, openR2Cors() {} };
  const mod = loadEsm('public/js/views/r2.js', {
    '../core.js': coreMock, '../shell.js': shellMock, '../batch.js': batchMock, './r2-dialogs.js': r2dialogsMock,
  }, commonSandbox(doc));
  return { doc, mod, log, toasts };
}

const fakeFile = (name, size) => ({ name, size, type: 'application/octet-stream', slice: (s, e) => ({ size: e - s }) });

function makeRulesHarness(kind = 'cache') {
  const doc = createDom(null);
  doc.body.innerHTML = '<div id="view"></div>';
  const toasts = [];
  const cfCalls = [];
  const errBoxes = [];
  const z1 = 'zone1';
  const z2 = 'zone2';
  const crRules = {
    [z1]: [{ id: 'rule-z1', description: 'z1-desc', expression: 'true', enabled: true, action: 'set_cache_settings', action_parameters: { cache: true } }],
    [z2]: [{ id: 'rule-z2', description: 'z2-desc', expression: 'true', enabled: true, action: 'set_cache_settings', action_parameters: { cache: true } }],
  };
  const prRules = {
    [z1]: [{ id: 'pr-z1', targets: [{ target: 'url', constraint: { operator: 'matches', value: 'one.example/*' } }], actions: [{ id: 'always_use_https', value: 'on' }], status: 'active', priority: 1 }],
    [z2]: [{ id: 'pr-z2', targets: [{ target: 'url', constraint: { operator: 'matches', value: 'two.example/*' } }], actions: [{ id: 'always_use_https', value: 'on' }], status: 'active', priority: 1 }],
  };

  const cf = async (method, p, body) => {
    cfCalls.push({ method, p, body });
    if (kind === 'cache' && method === 'GET' && p.includes('/rulesets/phases/http_request_cache_settings/entrypoint')) {
      const zid = /^\/zones\/([^/]+)\//.exec(p)[1];
      return { result: { id: `rs-${zid}`, rules: crRules[zid] || [] } };
    }
    if (kind === 'pr' && method === 'GET' && p.includes('/pagerules')) {
      const zid = /^\/zones\/([^/]+)\//.exec(p)[1];
      return { result: prRules[zid] || [] };
    }
    return { result: { id: 'created-rule' } };
  };
  const state = { accountId: 'acc1', zoneId: z1 };
  const coreMock = {
    state, esc: escHtml, toast: (m, e) => toasts.push({ m, e }), cf,
    confirmDanger: async () => true,
    loadZonePicker: async () => ({ zones: [{ id: z1, name: 'one.example' }, { id: z2, name: 'two.example' }], truncated: false, missing: false }),
    zoneMissingBox: () => '<div>missing</div>', zonePickerHint: () => '',
    emptyState: (a) => `<div class="empty">${escHtml(a)}</div>`, loadingState: () => '<div>loading</div>',
    errorBox: (e) => { errBoxes.push((e && (e.stack || e.message)) || String(e)); return `<div class="error-box">${escHtml(e && e.message || e)}</div>`; },
  };
  const shellMock = {
    layout: () => {}, bindRetry: () => {},
    setView: (html) => { doc.getElementById('view').innerHTML = html; },
  };
  const deps = { '../core.js': coreMock, '../shell.js': shellMock };
  let mod;
  if (kind === 'cache') {
    const prMod = loadEsm('public/js/views/cache-page-rules.js', deps, commonSandbox(doc));
    mod = loadEsm('public/js/views/cache.js', { ...deps, './cache-page-rules.js': prMod }, commonSandbox(doc));
  } else {
    mod = loadEsm('public/js/views/cache-page-rules.js', deps, commonSandbox(doc));
  }
  return { doc, mod, toasts, cfCalls, state, errBoxes };
}

// ==================== 用例 ====================

test('基线：write-guard 角色/区域置灰语义与幂等性不变', () => {
  const wg = wgModule();
  const mkBtn = (id) => {
    const el = { tagName: 'BUTTON', nodeType: 1, dataset: {}, disabled: false, classList: { add() {} }, attrs: {}, getAttribute(k) { return this.attrs[k] ?? null; }, setAttribute(k, v) { this.attrs[k] = v; }, matches: (s) => s === '#kv-put' && id === 'kv-put' };
    return el;
  };
  const b1 = mkBtn('kv-put');
  const root = { querySelectorAll: (s) => (s === '#kv-put' ? [b1] : []) };
  wg.applyWriteGuards(root, { role: 'viewer', writeAreas: [], known: true });
  wg.applyWriteGuards(root, { role: 'viewer', writeAreas: [], known: true });
  assert.equal(b1.disabled, true);
  assert.equal(b1.dataset.writeLocked, '1');
  const t1 = b1.getAttribute('title');
  assert.ok(t1 && t1.length > 0);
  assert.equal(b1.getAttribute('title').includes(t1 + '；'), false);

  const bAdmin = mkBtn('kv-put');
  wg.applyWriteGuards({ querySelectorAll: (s) => (s === '#kv-put' ? [bAdmin] : []) }, { role: 'admin' });
  assert.equal(bAdmin.disabled, false);

  const bEditorKv = mkBtn('kv-put');
  wg.applyWriteGuards({ querySelectorAll: (s) => (s === '#kv-put' ? [bEditorKv] : []) }, { role: 'editor', writeAreas: ['kv'], known: true });
  assert.equal(bEditorKv.disabled, false, 'editor 授权 kv 后 #kv-put 不应置灰');
});

test('B-07/G-22：shell 集中 MutationObserver 单例安装且只监听 childList', () => {
  const h = makeShellHarness({ role: 'viewer' });
  h.shell.setView('<div><button id="kv-put">写入</button></div>');
  h.shell.setView('<div><button id="kv-put">写入</button></div>');
  h.shell.layout('#/kv', '');
  assert.equal(h.MO.instances.length, 1, `应只创建 1 个 MutationObserver，实际 ${h.MO.instances.length}`);
  const obs = h.MO.instances[0];
  assert.equal(obs.observed.length, 1, `observe 应只调用 1 次，实际 ${obs.observed.length}`);
  const opts = obs.observed[0].options || {};
  assert.equal(opts.childList, true, 'childList 必须为 true');
  assert.equal(opts.subtree, true, 'subtree 必须为 true');
  assert.notEqual(opts.attributes, true, '严禁开启 attributes:true');
  assert.ok(!opts.attributes, 'attributes 不应为真值');
  assert.notEqual(opts.characterData, true, '不应开启 characterData');
});

test('B-07/G-22：动态 innerHTML 子面板与直接 append 根按钮均被 Observer 补套守卫', async () => {
  const h = makeShellHarness({ role: 'viewer' });
  h.shell.setView('<div id="host"><p>初始内容</p></div>');
  await settle();
  const host = h.doc.getElementById('host');
  // 模拟 email.js 式局部 innerHTML（不手工调 applyWriteGuards）
  const panel = h.doc.createElement('div');
  host.appendChild(panel);
  panel.innerHTML = '<div class="banner">未启用</div> <button class="btn small" id="e-disable">停用</button> <button id="kv-put">写入</button>';
  // 模拟直接 appendChild 一个写按钮本身（根节点自身匹配）
  const directBtn = h.doc.createElement('button');
  directBtn.id = 'cr-add';
  directBtn.textContent = '添加规则';
  host.appendChild(directBtn);

  await settle();
  for (const [name, el] of [['#e-disable', panel.querySelector('#e-disable')], ['#kv-put', panel.querySelector('#kv-put')], ['根按钮 #cr-add', directBtn]]) {
    assert.ok(el, `${name} 未渲染`);
    assert.equal(el.disabled, true, `${name} 未置灰 disabled`);
    assert.equal(el.dataset.writeLocked, '1', `${name} 缺少 writeLocked 标记`);
    assert.ok(el.classList.contains('is-locked'), `${name} 缺少 is-locked 类`);
    assert.ok(el.getAttribute('title'), `${name} 缺少置灰原因 title`);
  }

  // editor 已授权区域不被误锁、未授权区域仍锁
  h.perm.role = 'editor'; h.perm.writeAreas = ['kv'];
  h.state.role = 'editor'; h.state.writeAreas = ['kv'];
  const p2 = h.doc.createElement('div');
  host.appendChild(p2);
  p2.innerHTML = '<button id="kv-put">写入</button><button id="e-disable">停用</button>';
  await settle();
  assert.equal(p2.querySelector('#kv-put').disabled, false, 'editor 已授权 kv 不应被 Observer 误锁');
  assert.equal(p2.querySelector('#e-disable').disabled, true, 'editor 未授权全局写操作应被锁');
});

test('B-07/G-22：Observer 微任务去抖合批、幂等无自触发循环、忽略 detached 节点', async () => {
  const h = makeShellHarness({ role: 'viewer' });
  h.shell.setView('<div id="host"></div>');
  await settle(20);
  assert.equal(h.MO.instances.length, 1, 'Observer 未安装');
  const obs = h.MO.instances[0];
  const host = h.doc.getElementById('host');
  const panel = h.doc.createElement('div');
  host.appendChild(panel);
  panel.innerHTML = '<button id="kv-put">写入</button><button id="kv-put">写入2</button>'; // 同 id 两个按钮测幂等 title
  await settle(20);

  const btn = panel.querySelector('#kv-put');
  assert.equal(btn.disabled, true, '前置：按钮应已锁定');
  const deliveriesAfterFirst = obs.deliveryCount;
  await settle(20);
  assert.equal(obs.deliveryCount, deliveriesAfterFirst, '属性置灰引发了后续 MutationObserver 自触发投递（疑似循环）');

  // 同一节点连续 50 次同步触发：应被微任务 + Set 去抖合并为极少次扫描
  const g0 = h.guardCalls.n;
  for (let i = 0; i < 50; i++) {
    obs.trigger([{ type: 'childList', target: host, addedNodes: [panel] }]);
  }
  assert.equal(h.guardCalls.n, g0, '同步批次不应在微任务前同步重复处理');
  await settle(20);
  const afterBatch50 = h.guardCalls.n - g0;
  assert.ok(afterBatch50 <= 2, `50 次同步触发应合并处理，实际扫描调用 ${afterBatch50} 次`);

  const titleAfterBatch = btn.getAttribute('title');
  const g1 = h.guardCalls.n;
  const d1 = obs.deliveryCount;
  for (let i = 0; i < 50; i++) {
    obs.trigger([{ type: 'childList', target: host, addedNodes: [panel] }]);
    await settle(2);
  }
  await settle(20);
  const afterSeq50 = h.guardCalls.n - g1;
  assert.ok(afterSeq50 <= 55, `50 轮顺序触发处理次数应线性有界，实际 ${afterSeq50}`);
  assert.equal(btn.getAttribute('title'), titleAfterBatch, '重复守卫导致 title 重复拼接（不幂等）');
  assert.equal(btn.dataset.writeLocked, '1');
  assert.equal(obs.deliveryCount - d1 <= 60, true, `delivery 次数异常膨胀：${obs.deliveryCount - d1}`);

  // detached 节点不应处理
  const detached = h.doc.createElement('button');
  detached.id = 'cr-add';
  const gd = h.guardCalls.n;
  obs.trigger([{ type: 'childList', target: h.doc.body, addedNodes: [detached] }]);
  await settle(20);
  assert.equal(detached.disabled, false, '已脱离文档的节点不应再被置灰');
  assert.equal(h.guardCalls.n, gd, '纯 detached 批次不应调用 applyWriteGuards');
});

test('TF-16 / R1-B-07：KV kvBrowse/renderKeys 显式补守卫（无任何 Observer 也同步置灰）', async () => {
  const h = makeKvHarness({ role: 'viewer' });
  await h.kv.viewKv({ e: 0 });
  const browseBtn = h.doc.querySelector('[data-kv-browse]');
  assert.ok(browseBtn, '未渲染 [data-kv-browse]');
  browseBtn.onclick();
  await settle(20);

  const putBtn = h.doc.getElementById('kv-put');
  const delSelBtn = h.doc.getElementById('kv-del-sel');
  const delBtns = h.doc.querySelectorAll('[data-k-del]');
  assert.ok(putBtn && delSelBtn, 'kvBrowse 未渲染 #kv-put / #kv-del-sel');
  assert.equal(delBtns.length, 2, `renderKeys 应渲染 2 个删除按钮，实际 ${delBtns.length}`);
  assert.equal(putBtn.disabled, true, '#kv-put 未置灰（TF-16）');
  assert.equal(delSelBtn.disabled, true, '#kv-del-sel 未置灰（TF-16）');
  assert.equal(putBtn.dataset.writeLocked, '1');
  for (const b of delBtns) {
    assert.equal(b.disabled, true, '[data-k-del] 动态删除按钮未置灰（TF-16）');
    assert.equal(b.dataset.writeLocked, '1');
    assert.ok(b.getAttribute('title'));
  }
  // 只读入口「读取」不被误灰
  const getBtn = h.doc.querySelector('[data-k-get]');
  assert.ok(getBtn && getBtn.disabled === false, '只读读取按钮不应被误锁');
});

test('B-09 后端：/api/r2-limits 返回实际上限、受限 viewer 可读、readBody 1MiB/4MiB 上限生效', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-r4b-r2-'));
  const stubSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, result: [], result_info: {} }));
  });
  await new Promise((resolve, reject) => { stubSrv.once('error', reject); stubSrv.listen(0, '127.0.0.1', resolve); });
  const stubPort = stubSrv.address().port;
  const ADMIN_PASS = 'R4B-Admin-Str0ng-98765';
  const VIEW_PASS = 'Viewer-Str0ng-24680';
  const childCode = [
    "const m = require('./server/index.js');",
    "m.start({ port: 0, host: '127.0.0.1' }).then((inst) => {",
    "  process.stdout.write('READY_PORT:' + inst.port + '\\n');",
    "}).catch((e) => { console.error('START_FAIL', e); process.exit(1); });",
  ].join('\n');
  const env = {
    ...process.env,
    DATA_DIR: tmp, ADMIN_USER: 'admin', ADMIN_PASSWORD: ADMIN_PASS,
    SCRYPT_N: '1024', R2_MAX_UPLOAD_MB: '1', R2_MAX_PART_MB: '4',
    CF_API_HOST: '127.0.0.1', CF_API_PORT: String(stubPort), CF_API_PROTO: 'http', CF_API_BASE: '/client/v4',
    PORT: '0', HOST: '127.0.0.1', WRITE_RATE_PER_MIN: '10000', ALERT_INTERVAL_MS: '600000',
    TRUST_PROXY: '0', REQUIRE_TLS: '0', PUBLIC_ORIGIN: '', METRICS_TOKEN: '', ALLOW_TOKEN_MGMT: '0',
  };
  let child = null;
  try {
    child = spawn(process.execPath, ['-e', childCode], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = ''; let se = '';
    child.stdout.on('data', (d) => { so += d.toString(); });
    child.stderr.on('data', (d) => { se += d.toString(); });
    const port = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`服务子进程启动超时: ${so} ${se}`)), 25000);
      const iv = setInterval(() => {
        const m = /READY_PORT:(\d+)/.exec(so);
        if (m) { clearTimeout(t); clearInterval(iv); resolve(Number(m[1])); }
        if (child.exitCode !== null) { clearTimeout(t); clearInterval(iv); reject(new Error(`子进程提前退出 code=${child.exitCode}: ${se}`)); }
      }, 50);
    });
    const base = `http://127.0.0.1:${port}`;
    const req = async (method, p, token, body) => {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body && body.byteLength !== undefined) headers['Content-Type'] = 'application/octet-stream';
      if (body) headers.Connection = 'close';
      const r = await fetch(base + p, { method, headers, body, signal: AbortSignal.timeout(10000) });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* ignore */ }
      return { status: r.status, json, text };
    };

    const login = await req('POST', '/api/login', null, Buffer.from(JSON.stringify({ username: 'admin', password: ADMIN_PASS })));
    assert.equal(login.status, 200, `admin 登录失败: ${login.text}`);
    const adminTok = login.json.token;

    const lim = await req('GET', '/api/r2-limits', adminTok);
    assert.equal(lim.status, 200, `GET /api/r2-limits 期望 200，实际 ${lim.status}: ${lim.text}`);
    assert.deepEqual(lim.json, { uploadLimitBytes: 1048576, partSizeBytes: 4194304 }, `/r2-limits 返回结构/数值不符: ${lim.text}`);

    // 受限 viewer（scope.all=false, accountIds=[]）：无任何凭据授权仍可读 /r2-limits
    const mk = await req('POST', '/api/users', adminTok, Buffer.from(JSON.stringify({
      username: 'scopedviewer', password: VIEW_PASS, role: 'viewer', all: false, accountIds: [],
    })));
    assert.equal(mk.status, 200, `创建受限 viewer 失败: ${mk.text}`);
    const uid = mk.json.user.id;
    const settlePw = await req('PUT', `/api/users/${uid}`, adminTok, Buffer.from(JSON.stringify({ password: VIEW_PASS })));
    assert.equal(settlePw.status, 200, `重置 viewer 密码（清除首登改密）失败: ${settlePw.text}`);
    const vlogin = await req('POST', '/api/login', null, Buffer.from(JSON.stringify({ username: 'scopedviewer', password: VIEW_PASS })));
    assert.equal(vlogin.status, 200, `viewer 登录失败: ${vlogin.text}`);
    assert.equal(typeof vlogin.json.token, 'string', 'viewer 登录未返回 token');
    const vTok = vlogin.json.token;

    const vLim = await req('GET', '/api/r2-limits', vTok);
    assert.equal(vLim.status, 200, `受限 viewer GET /api/r2-limits 期望 200（不被 scopedHit 误拦），实际 ${vLim.status}: ${vLim.text}`);
    assert.deepEqual(vLim.json, { uploadLimitBytes: 1048576, partSizeBytes: 4194304 });
    // 正向对照：同一 viewer 访问 /r2/<accId>/... 确实被 scopedHit 403 拦截，证明上面 200 不是靠 scope 失效
    const vScoped = await req('GET', '/api/r2/some-other-acc/objects?bucket=mybucket', vTok);
    assert.equal(vScoped.status, 403, `正向对照失败：受限 viewer 访问他人凭据应 403，实际 ${vScoped.status}`);

    // 服务端真实体积上限：直传 2MiB > 1MiB → 413
    const direct2m = await req('PUT', '/api/r2/any-acc/object?bucket=mybucket&key=k1', adminTok, Buffer.alloc(2 * MiB, 'a'));
    assert.equal(direct2m.status, 413, `直传 2MiB（上限 1MiB）应 413，实际 ${direct2m.status}: ${direct2m.text}`);
    // 分片 5MiB > 4MiB → 413
    const part5m = await req('PUT', '/api/r2/any-acc/multipart/part?bucket=mybucket&key=k1&uploadId=upload12345&partNumber=1', adminTok, Buffer.alloc(5 * MiB, 'b'));
    assert.equal(part5m.status, 413, `分片 5MiB（上限 4MiB）应 413，实际 ${part5m.status}: ${part5m.text}`);
    // 不超上限的分片 4MiB 通过 readBody（后续因未配 R2 凭据等返回非体积超限错误）
    const part4m = await req('PUT', '/api/r2/any-acc/multipart/part?bucket=mybucket&key=k1&uploadId=upload12345&partNumber=1', adminTok, Buffer.alloc(4 * MiB, 'c'));
    assert.notEqual(part4m.status, 413, `4MiB 分片不应触发 4MiB 上限的 413，实际 ${part4m.status}`);
    assert.ok(!/超过\s*\d+MB\s*限制/.test(part4m.text || ''), `4MiB 分片仍报体积超限: ${part4m.text}`);
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((r) => child.once('exit', r)),
        new Promise((r) => setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } r(); }, 4000)),
      ]);
    }
    await new Promise((r) => { try { stubSrv.closeAllConnections?.(); stubSrv.close(r); } catch { r(); } });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B-09 / R1-B-09 前端：服务端 1MiB 直传 / 4MiB 分片下 2MiB 与 8MiB 均走分片且每片 ≤4MiB 成功', async () => {
  const h = makeR2UploadHarness({
    limits: { uploadLimitBytes: MiB, partSizeBytes: 4 * MiB },
    serverUploadMax: MiB, serverPartMax: 4 * MiB,
  });
  await h.mod.viewR2Objects({ e: 0 }, 'my-bucket', '', '');
  const input = h.doc.getElementById('r2-file');
  assert.ok(input, '未找到 #r2-file');
  input.files = [fakeFile('two.bin', 2 * MiB), fakeFile('eight.bin', 8 * MiB)];
  await input.onchange();
  await settle();

  const upHtml = h.doc.getElementById('r2-up').innerHTML;
  assert.ok(!/上传失败/.test(upHtml), `前端上传报告失败: ${upHtml}（日志 ${JSON.stringify(h.log)}）`);
  assert.equal(h.log.limitsCalls, 1, `/r2-limits 应缓存只拉 1 次，实际拉取 ${h.log.limitsCalls} 次`);
  assert.equal(h.log.direct.length, 0, `2MiB/8MiB 超过 1MiB 直传上限，不应发起直传，实际直传 ${JSON.stringify(h.log.direct)}`);
  assert.equal(h.log.inits.length, 2, `2MiB 与 8MiB 各应发起 1 次分片 init，实际 ${h.log.inits.length}`);
  assert.equal(h.log.completes.length, 2, '两个文件均应 complete 成功');

  const u2Parts = h.log.parts.filter((p) => p.uploadId === 'upload-abcdefgh-1');
  const u8Parts = h.log.parts.filter((p) => p.uploadId === 'upload-abcdefgh-2');
  assert.ok(u2Parts.length >= 1 && u2Parts.every((p) => p.size <= 4 * MiB), `2MiB 分片每片须 ≤4MiB: ${JSON.stringify(u2Parts)}`);
  assert.equal(u2Parts.reduce((s, p) => s + p.size, 0), 2 * MiB);
  assert.equal(u8Parts.length, 2, `8MiB 应按 partSize=4MiB 切成 2 片，实际 ${JSON.stringify(u8Parts)}`);
  assert.ok(u8Parts.every((p) => p.size === 4 * MiB), `8MiB 分片切分大小错误: ${JSON.stringify(u8Parts)}`);
  assert.equal(h.log.aborts.length, 0, '成功上传不应触发 abort 清理');
});

test('B-09 前端：小文件正常直传不误改分片 + 上限拉取失败回退默认 32MiB/8MiB', async () => {
  // 默认服务端 64MiB/32MiB 下 1MiB 直传（基线回归）
  const h1 = makeR2UploadHarness({ limits: { uploadLimitBytes: 64 * MiB, partSizeBytes: 32 * MiB }, serverUploadMax: 64 * MiB, serverPartMax: 32 * MiB });
  await h1.mod.viewR2Objects({ e: 0 }, 'my-bucket', '', '');
  const in1 = h1.doc.getElementById('r2-file');
  in1.files = [fakeFile('small1.bin', MiB)];
  await in1.onchange();
  in1.files = [fakeFile('small2.bin', MiB)];
  await in1.onchange();
  assert.equal(h1.log.direct.length, 2, `默认上限下 1MiB 应走直传 2 次，实际 ${JSON.stringify(h1.log.direct)}`);
  assert.equal(h1.log.inits.length, 0, '小文件不应走分片');

  // 拉取失败回退默认（32MiB 直传 / 8MiB 分片）：1MiB 直传、40MiB（>32MiB）按回退 partSize=8MiB 切 5×8MiB
  const h2 = makeR2UploadHarness({ limitsError: true, serverUploadMax: 64 * MiB, serverPartMax: 32 * MiB });
  await h2.mod.viewR2Objects({ e: 0 }, 'my-bucket', '', '');
  const in2 = h2.doc.getElementById('r2-file');
  in2.files = [fakeFile('small.bin', MiB), fakeFile('mid.bin', 40 * MiB)];
  await in2.onchange();
  await settle();
  assert.equal(h2.log.limitsCalls, 1, `失败后也应缓存回退结果不重复拉取，实际拉取 ${h2.log.limitsCalls} 次`);
  assert.equal(h2.log.direct.length, 1, `回退默认下 1MiB 应直传（其余文件不应混入直传），实际直传 ${JSON.stringify(h2.log.direct)}`);
  const midParts = h2.log.parts;
  assert.deepEqual(midParts.map((p) => p.size), [8 * MiB, 8 * MiB, 8 * MiB, 8 * MiB, 8 * MiB], `回退 partSize=8MiB 切片不符: ${JSON.stringify(midParts)}`);
  assert.equal(h2.log.completes.length, 1);

  // 非法字段防御：负值/非数值回落默认 32MiB/8MiB（40MiB > 32MiB 走分片）
  const h3 = makeR2UploadHarness({ limits: { uploadLimitBytes: -5, partSizeBytes: 'abc' }, serverUploadMax: 64 * MiB, serverPartMax: 32 * MiB });
  await h3.mod.viewR2Objects({ e: 0 }, 'my-bucket', '', '');
  const in3 = h3.doc.getElementById('r2-file');
  in3.files = [fakeFile('mid3.bin', 36 * MiB)];
  await in3.onchange();
  await settle();
  assert.deepEqual(h3.log.parts.map((p) => p.size), [8 * MiB, 8 * MiB, 8 * MiB, 8 * MiB, 4 * MiB], `非法 limits 字段应回退 8MiB partSize: ${JSON.stringify(h3.log.parts)}`);
});

test('B-09 基线：分片上传中途失败仍调用 DELETE /multipart abort 清理（基线回归）', async () => {
  const h = makeR2UploadHarness({
    limitsError: true, serverUploadMax: 32 * MiB, serverPartMax: 8 * MiB, failPartNumber: 2,
  });
  await h.mod.viewR2Objects({ e: 0 }, 'my-bucket', '', '');
  const input = h.doc.getElementById('r2-file');
  input.files = [fakeFile('fail.bin', 40 * MiB)];
  await input.onchange();
  await settle();
  assert.equal(h.log.completes.length, 0, '分片失败不应 complete');
  assert.equal(h.log.aborts.length, 1, `分片失败应触发 1 次 abort 清理，实际 ${h.log.aborts.length}`);
  assert.ok(h.log.aborts[0].includes(encodeURIComponent('upload-abcdefgh-1')), `abort uploadId 不匹配: ${h.log.aborts[0]}`);
  assert.ok(/上传失败/.test(h.doc.getElementById('r2-up').innerHTML), '界面应提示上传失败');
});

test('G-10 缓存规则基线：同域名编辑保存正常 PATCH 对应 zone 与 rule id（不误伤）', async () => {
  const h = makeRulesHarness('cache');
  await h.mod.viewCacheRules({ e: 0 });
  const editBtn = h.doc.querySelector('[data-cr-edit]');
  assert.ok(editBtn, `无缓存规则编辑按钮 err=${JSON.stringify(h.errBoxes)} html=${h.doc.getElementById('view').innerHTML.slice(0, 300)}`);
  editBtn.onclick();
  assert.equal(h.doc.getElementById('cr-add').textContent, '保存修改');
  assert.equal(h.doc.getElementById('cr-desc').value, 'z1-desc');
  h.doc.getElementById('cr-desc').value = 'z1-updated';
  await h.doc.getElementById('cr-add').onclick();
  await settle();
  const patches = h.cfCalls.filter((c) => c.method === 'PATCH');
  assert.equal(patches.length, 1, `正常同域名编辑应发 1 次 PATCH，实际 ${JSON.stringify(patches)}`);
  assert.equal(patches[0].p, '/zones/zone1/rulesets/rs-zone1/rules/rule-z1');
  assert.equal(h.doc.getElementById('cr-add').textContent, '添加规则', '保存后应退出编辑态');
});

test('G-10 缓存规则：切域名清空 editing/重置表单，残留错配 editing 保存被拒且绝不跨域名 PATCH', async () => {
  const h = makeRulesHarness('cache');
  await h.mod.viewCacheRules({ e: 0 });
  // zone1 点编辑
  h.doc.querySelector('[data-cr-edit]').onclick();
  assert.equal(h.doc.getElementById('cr-add').textContent, '保存修改');
  assert.equal(h.doc.getElementById('cr-desc').value, 'z1-desc');

  // 切换到 zone2 并触发 onchange
  const zsel = h.doc.getElementById('cr-zone');
  zsel.value = 'zone2';
  await zsel.onchange({ target: zsel });
  await settle();

  // 1) 编辑态已重置回新增态（改前仍显示「保存修改」与 z1 表单 → RED）
  assert.equal(h.doc.getElementById('cr-add').textContent, '添加规则', '切域名后保存按钮仍停在编辑态「保存修改」（G-10）');
  assert.equal(h.doc.getElementById('cr-edit-hint').style.display, 'none', '切域名后编辑提示横幅未隐藏');
  assert.equal(h.doc.getElementById('cr-desc').value, '', '切域名后旧域名描述仍残留在表单');

  // 用户在新域名表单填入新规则后保存：只能走新增，绝不能带 rule-z1 PATCH 到 zone2
  h.doc.getElementById('cr-expr').value = 'http.host eq "two.example"';
  h.doc.getElementById('cr-desc').value = 'zone2-new';
  const cBefore = h.cfCalls.length;
  await h.doc.getElementById('cr-add').onclick();
  await settle();
  const writes = h.cfCalls.slice(cBefore).filter((c) => c.method === 'PATCH' || c.method === 'PUT' || c.method === 'POST');
  assert.equal(writes.some((w) => w.method === 'PATCH'), false, `切域名后新增保存不应发 PATCH: ${JSON.stringify(writes)}`);
  assert.equal(writes.some((w) => /rule-z1/.test(w.p)), false, `绝不允许带 zone1 的 rule-z1 写 zone2: ${JSON.stringify(writes)}`);

  // 2) 保存归属防御：模拟用户在 zone1 点了编辑，脚本/异常路径只改了下拉 value 而未触发 onchange
  h.state.zoneId = 'zone1';
  await h.mod.viewCacheRules({ e: 0 });
  // 重新触发编辑（注意上一次 viewCacheRules 绑定已替换 DOM）
  h.doc.querySelector('[data-cr-edit]').onclick();
  assert.equal(h.doc.getElementById('cr-add').textContent, '保存修改');
  const zsel2 = h.doc.getElementById('cr-zone');
  assert.equal(zsel2.value, 'zone1');
  zsel2.value = 'zone2'; // 不触发 onchange，保留残留 editing
  h.doc.getElementById('cr-expr').value = 'http.host eq "evil.example"';
  const beforeTamper = h.cfCalls.length;
  await h.doc.getElementById('cr-add').onclick();
  await settle();
  const tamperWrites = h.cfCalls.slice(beforeTamper).filter((c) => c.method !== 'GET');
  assert.equal(tamperWrites.length, 0, `归属不一致残留 editing 保存应被拒绝且不发任何写请求，实际 ${JSON.stringify(tamperWrites)}`);
});

test('G-10 页面规则基线：同域名编辑保存正常 PUT 对应 zone 与 rule id（不误伤）', async () => {
  const h = makeRulesHarness('pr');
  await h.mod.viewPageRules({ e: 0 });
  const editBtn = h.doc.querySelector('[data-pr-edit]');
  assert.ok(editBtn, `无页面规则编辑按钮 err=${JSON.stringify(h.errBoxes)} html=${h.doc.getElementById('view').innerHTML.slice(0, 300)}`);
  editBtn.onclick();
  assert.equal(h.doc.getElementById('pr-add').textContent, '保存修改');
  assert.equal(h.doc.getElementById('pr-url').value, 'one.example/*');
  h.doc.getElementById('pr-url').value = '*one.example/changed/*';
  await h.doc.getElementById('pr-add').onclick();
  await settle();
  const puts = h.cfCalls.filter((c) => c.method === 'PUT');
  assert.equal(puts.length, 1, `正常同域名编辑应发 1 次 PUT，实际 ${JSON.stringify(puts)}`);
  assert.equal(puts[0].p, '/zones/zone1/pagerules/pr-z1');
  assert.equal(h.doc.getElementById('pr-add').textContent, '添加规则');
});

test('G-10 页面规则：切域名清空 editing/重置表单，残留错配 editing 保存被拒且绝不跨域名 PUT', async () => {
  const h = makeRulesHarness('pr');
  await h.mod.viewPageRules({ e: 0 });
  h.doc.querySelector('[data-pr-edit]').onclick();
  assert.equal(h.doc.getElementById('pr-add').textContent, '保存修改');

  const zsel = h.doc.getElementById('pr-zone');
  zsel.value = 'zone2';
  await zsel.onchange({ target: zsel });
  await settle();

  assert.equal(h.doc.getElementById('pr-add').textContent, '添加规则', '页面规则切域名后仍停在「保存修改」（G-10）');
  assert.equal(h.doc.getElementById('pr-edit-hint').style.display, 'none');
  assert.equal(h.doc.getElementById('pr-url').value, '', '切域名后旧 URL 仍残留在表单');

  h.doc.getElementById('pr-url').value = '*two.example/new/*';
  const cBefore = h.cfCalls.length;
  await h.doc.getElementById('pr-add').onclick();
  await settle();
  const writes = h.cfCalls.slice(cBefore).filter((c) => c.method === 'PUT' || c.method === 'PATCH' || c.method === 'POST');
  assert.equal(writes.some((w) => w.method === 'PUT' || w.method === 'PATCH'), false, `切域名后新增不应发 PUT/PATCH: ${JSON.stringify(writes)}`);
  assert.equal(writes.some((w) => /pr-z1/.test(w.p)), false);

  // 归属防御：只改下拉 value 不触发 onchange
  h.state.zoneId = 'zone1';
  await h.mod.viewPageRules({ e: 0 });
  h.doc.querySelector('[data-pr-edit]').onclick();
  assert.equal(h.doc.getElementById('pr-add').textContent, '保存修改');
  const zsel2 = h.doc.getElementById('pr-zone');
  assert.equal(zsel2.value, 'zone1');
  zsel2.value = 'zone2';
  h.doc.getElementById('pr-url').value = '*two.example/tamper/*';
  const beforeTamper = h.cfCalls.length;
  await h.doc.getElementById('pr-add').onclick();
  await settle();
  const tamperWrites = h.cfCalls.slice(beforeTamper).filter((c) => c.method !== 'GET');
  assert.equal(tamperWrites.length, 0, `归属不一致残留 editing 保存应被拒，实际 ${JSON.stringify(tamperWrites)}`);
});

// ==================== 执行 ====================
(async () => {
  try {
    for (const c of cases) {
      try {
        await c.fn();
        pass += 1;
        console.log(`  PASS ${c.name}`);
      } catch (e) {
        fail += 1;
        console.log(`  FAIL ${c.name}`);
        console.log(`       ${(e && e.message || String(e)).split('\n').slice(0, 5).join(' | ')}`);
      }
    }
  } finally {
    console.log(`\nR4-B summary: ${pass} passed, ${fail} failed`);
    clearTimeout(watchdog);
  }
  process.exit(fail ? 1 : 0);
})();
