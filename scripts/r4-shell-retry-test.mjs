// scripts/r4-shell-retry-test.mjs — R4-C：外壳保留重试/当前导航重载/alerts 并行/自动备份候选测试/恢复 confirm/提示分级/label 关联/G-11
// 零外部依赖：纯本地 VM + 可控 Mini DOM；联调部分使用 127.0.0.1:0 临时真实后端 + 本地 S3 桩。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

const watchdog = setTimeout(() => {
  console.error('R4-C HARD TIMEOUT');
  process.exit(3);
}, 100000);

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok ? '' : `  -> ${String(detail).slice(0, 500)}`}`);
  if (ok) passed += 1; else failed += 1;
};
function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
async function runCase(name, fn) {
  try {
    await fn();
    check(name, true);
  } catch (e) {
    check(name, false, (e && e.stack) ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function flush(ms = 60) {
  const end = Date.now() + ms;
  while (Date.now() < end) await sleep(5);
}

// ==================== 全局未处理拒绝监听 ====================
const unhandled = [];
const onUnhandled = (err) => unhandled.push(err);
process.on('unhandledRejection', onUnhandled);

// ==================== Mini DOM ====================
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}
function encodeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function splitSelectorList(sel) {
  const out = [];
  let depth = 0;
  let buf = '';
  let quote = null;
  for (const ch of String(sel)) {
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
    if (ch === '[' || ch === '(') depth++;
    if (ch === ']' || ch === ')') depth--;
    if (ch === ',' && depth === 0) { if (buf.trim()) out.push(buf.trim()); buf = ''; continue; }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function matchAttr(el, expr) {
  const m = /^\s*([a-zA-Z_:][\w:-]*)\s*(?:(\^=|\$=|\*=|=)\s*(.*))?\s*$/.exec(expr);
  if (!m) return false;
  const attr = m[1];
  if (!m[2]) return el.getAttribute(attr) !== null;
  let val = m[3].trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
  const actual = el.getAttribute(attr);
  if (actual === null) return false;
  if (m[2] === '=') return actual === val;
  if (m[2] === '^=') return val !== '' && actual.startsWith(val);
  if (m[2] === '$=') return val !== '' && actual.endsWith(val);
  if (m[2] === '*=') return val !== '' && actual.includes(val);
  return false;
}

function matchCompound(el, s) {
  if (!el || el.nodeType !== 1) return false;
  let i = 0;
  if (s[i] === '*') i++;
  else {
    const m = /^[a-zA-Z][\w-]*/.exec(s.slice(i));
    if (m) {
      if (el.tagName !== m[0].toUpperCase()) return false;
      i += m[0].length;
    }
  }
  while (i < s.length) {
    const ch = s[i];
    if (ch === '#') {
      const m = /^#[\w-]+/.exec(s.slice(i));
      if (!m || el.id !== m[0].slice(1)) return false;
      i += m[0].length;
    } else if (ch === '.') {
      const m = /^\.[\w-]+/.exec(s.slice(i));
      if (!m || !el.classList.contains(m[0].slice(1))) return false;
      i += m[0].length;
    } else if (ch === '[') {
      let j = i + 1;
      let quote = null;
      for (; j < s.length; j++) {
        if (quote) { if (s[j] === quote) quote = null; continue; }
        if (s[j] === '"' || s[j] === "'") { quote = s[j]; continue; }
        if (s[j] === ']') break;
      }
      if (j >= s.length || !matchAttr(el, s.slice(i + 1, j))) return false;
      i = j + 1;
    } else if (s.startsWith(':not(', i)) {
      let j = i + 5;
      let depth = 1;
      for (; j < s.length && depth > 0; j++) {
        if (s[j] === '(') depth++;
        else if (s[j] === ')') depth--;
      }
      const inner = s.slice(i + 5, j - 1);
      if (matchSimple(el, inner)) return false;
      i = j;
    } else {
      return false;
    }
  }
  return true;
}

function splitComplex(sel) {
  const tokens = [];
  let depth = 0;
  let quote = null;
  let buf = '';
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
    if (ch === '[' || ch === '(') depth++;
    if (ch === ']' || ch === ')') depth--;
    if (depth === 0 && (ch === '>' || /\s/.test(ch))) {
      if (buf.trim()) { tokens.push(buf.trim()); buf = ''; }
      if (ch === '>') tokens.push('>');
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) tokens.push(buf.trim());
  const parts = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '>') continue;
    parts.push(tokens[i]);
  }
  return parts;
}

function matchSimple(el, sel) {
  return matchCompoundChain(el, splitComplex(sel));
}

function matchCompoundChain(el, parts) {
  if (!parts.length) return false;
  const last = parts[parts.length - 1];
  if (!matchCompound(el, last)) return false;
  let cur = el.parentNode;
  for (let idx = parts.length - 2; idx >= 0; idx--) {
    while (cur && cur.nodeType === 1 && !matchCompound(cur, parts[idx])) cur = cur.parentNode;
    if (!cur || cur.nodeType !== 1) return false;
    cur = cur.parentNode;
  }
  return true;
}

function matchesSelector(el, sel) {
  return splitSelectorList(sel).some((s) => matchSimple(el, s));
}

class MiniNode {
  constructor(doc) {
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = {};
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  removeChild(node) {
    const i = this.childNodes.indexOf(node);
    if (i >= 0) this.childNodes.splice(i, 1);
    node.parentNode = null;
    return node;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  addEventListener(type, fn) {
    (this._listeners[type] = this._listeners[type] || []).push(fn);
  }
  removeEventListener(type, fn) {
    if (!this._listeners[type]) return;
    this._listeners[type] = this._listeners[type].filter((f) => f !== fn);
  }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    const path = [];
    let cur = this;
    while (cur) { path.push(cur); cur = cur.parentNode; }
    if (path[path.length - 1] !== this.ownerDocument) path.push(this.ownerDocument);
    for (const node of path) {
      const fns = (node._listeners && node._listeners[ev.type] || []).slice();
      for (const f of fns) f.call(node, ev);
      const onProp = node['on' + ev.type];
      if (typeof onProp === 'function') onProp.call(node, ev);
      if (ev.defaultPrevented && ev.stopPropagationOnPrevent) break;
    }
    return !ev.defaultPrevented;
  }
  get textContent() {
    if (this.nodeType === 3) return this.nodeValue || '';
    return this.childNodes.map((n) => n.textContent).join('');
  }
  set textContent(v) {
    this.childNodes = [];
    if (v !== '' && v !== null && v !== undefined) {
      const t = new MiniNode(this.ownerDocument);
      t.nodeType = 3;
      t.nodeValue = String(v);
      this.appendChild(t);
    }
  }
  get innerText() { return this.textContent; }
  set innerText(v) { this.textContent = v; }
}

function walk(el, fn) {
  if (el.nodeType === 1) fn(el);
  for (const c of el.childNodes) walk(c, fn);
}

function normalizeSelect(sel) {
  if (sel.tagName !== 'SELECT') return;
  const opts = [];
  walk(sel, (n) => { if (n.tagName === 'OPTION') opts.push(n); });
  if (!opts.length) return;
  const chosen = opts.find((o) => o.getAttribute('selected') !== null) || opts[0];
  sel.value = chosen.getAttribute('value') !== null ? chosen.getAttribute('value') : chosen.textContent;
}

class MiniElement extends MiniNode {
  constructor(doc, tag) {
    super(doc);
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.files = [];
    this.className = '';
    this.focusCount = 0;
    this.onclick = null;
    this.oninput = null;
    this.onchange = null;
    this.onsubmit = null;
    this.onkeydown = null;
  }
  setAttribute(name, val) {
    name = String(name).toLowerCase();
    const sval = String(val);
    this.attributes[name] = sval;
    if (name === 'id') this.id = sval;
    if (name === 'class') this.className = sval;
    if (name === 'type') this.type = sval;
    if (name === 'name') this.name = sval;
    if (name === 'href') this.href = sval;
    if (name === 'value') this.value = sval;
    if (name === 'placeholder') this.placeholder = sval;
    if (name === 'style') {
      for (const item of sval.split(';')) {
        const [k, v] = item.split(':');
        if (k && v !== undefined) this.style[k.trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v.trim();
      }
    }
    if (name === 'disabled') this.disabled = true;
    if (name === 'checked') this.checked = true;
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[key] = sval;
    }
  }
  getAttribute(name) {
    name = String(name).toLowerCase();
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  removeAttribute(name) {
    name = String(name).toLowerCase();
    delete this.attributes[name];
    if (name === 'disabled') this.disabled = false;
  }
  get classList() {
    const self = this;
    const list = () => (self.className || '').split(/\s+/).filter(Boolean);
    const save = (arr) => { self.className = arr.join(' '); };
    return {
      add(...cs) { const a = list(); for (const c of cs) if (!a.includes(c)) a.push(c); save(a); },
      remove(...cs) { save(list().filter((c) => !cs.includes(c))); },
      contains(c) { return list().includes(c); },
      toggle(c, force) {
        const has = list().includes(c);
        const next = force === undefined ? !has : !!force;
        if (next) this.add(c); else this.remove(c);
        return next;
      },
    };
  }
  get innerHTML() {
    return this.childNodes.map((n) => (n.nodeType === 3 ? encodeHtml(n.nodeValue) : n.outerHTML)).join('');
  }
  set innerHTML(html) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    parseFragment(String(html ?? ''), this, this.ownerDocument);
    const self = this;
    walk(self, normalizeSelect);
  }
  get outerHTML() {
    const attrs = Object.entries(this.attributes).map(([k, v]) => (v === '' ? k : `${k}="${encodeHtml(v)}"`)).join(' ');
    const open = `<${this.tagName.toLowerCase()}${attrs ? ' ' + attrs : ''}>`;
    if (VOID_TAGS.has(this.tagName.toLowerCase())) return open;
    return `${open}${this.innerHTML}</${this.tagName.toLowerCase()}>`;
  }
  get labels() {
    const out = [];
    const id = this.getAttribute('id');
    walk(this.ownerDocument.documentElement, (el) => {
      if (el.tagName !== 'LABEL') return;
      if (id && el.getAttribute('for') === id) { out.push(el); return; }
      let p = this.parentNode;
      while (p) { if (p === el) { out.push(el); break; } p = p.parentNode; }
    });
    return out;
  }
  focus() {
    this.ownerDocument.activeElement = this;
    this.focusCount += 1;
  }
  matches(sel) { return matchesSelector(this, sel); }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    walk(this, (el) => { if (el !== this && matchesSelector(el, sel)) out.push(el); });
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  click() {
    if ((this.tagName === 'BUTTON' || this.tagName === 'INPUT') && this.disabled) return;
    const ev = {
      type: 'click', target: this, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    this.dispatchEvent(ev);
    if (ev.defaultPrevented) return;
    if (this.tagName === 'LABEL') {
      const forId = this.getAttribute('for');
      let control = forId ? this.ownerDocument.getElementById(forId) : null;
      if (!forId) control = this.querySelector('input,select,textarea');
      if (control && typeof control.focus === 'function') control.focus();
      return;
    }
    if (this.tagName === 'A') {
      const href = this.getAttribute('href') || '';
      if (href.startsWith('#')) this.ownerDocument._location.hash = href;
      return;
    }
  }
}

function parseFragment(html, parent, doc) {
  const stack = [parent];
  const tokenRe = /<!--[\s\S]*?-->|<\/[a-zA-Z][\w-]*\s*>|<[a-zA-Z][^>]*>|[^<]+/g;
  let m;
  while ((m = tokenRe.exec(html))) {
    const tok = m[0];
    if (tok.startsWith('<!--')) continue;
    if (tok.startsWith('</')) {
      const tag = tok.slice(2, -1).trim().toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName.toLowerCase() === tag) { stack.length = i; break; }
      }
      continue;
    }
    if (tok.startsWith('<')) {
      const inner = tok.slice(1, -1).replace(/\/\s*$/, '');
      const nameMatch = /^([a-zA-Z][\w-]*)/.exec(inner);
      if (!nameMatch) continue;
      const tag = nameMatch[1].toLowerCase();
      const el = new MiniElement(doc, tag);
      const rest = inner.slice(nameMatch[0].length);
      const attrRe = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let am;
      while ((am = attrRe.exec(rest))) {
        const val = am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : (am[5] !== undefined ? am[5] : ''));
        el.setAttribute(am[1], decodeEntities(val));
      }
      stack[stack.length - 1].appendChild(el);
      if (!VOID_TAGS.has(tag) && !/\/\s*>$/.test(tok)) stack.push(el);
      continue;
    }
    if (tok) {
      const t = new MiniNode(doc);
      t.nodeType = 3;
      t.nodeValue = decodeEntities(tok);
      stack[stack.length - 1].appendChild(t);
    }
  }
}

class MiniDocument extends MiniNode {
  constructor(initialHash = '') {
    super(null);
    this.nodeType = 9;
    this.ownerDocument = this;
    const html = new MiniElement(this, 'html');
    const body = new MiniElement(this, 'body');
    html.appendChild(body);
    this.documentElement = html;
    this.body = body;
    this.activeElement = null;
    this.appendChild(html);
    const app = new MiniElement(this, 'div');
    app.setAttribute('id', 'app');
    body.appendChild(app);
    const tb = new MiniElement(this, 'div');
    tb.setAttribute('id', 'toast-box');
    body.appendChild(tb);
    this._location = makeLocation(initialHash, this);
  }
  getElementById(id) {
    let found = null;
    walk(this.documentElement, (el) => { if (!found && el.getAttribute('id') === String(id)) found = el; });
    return found;
  }
  querySelectorAll(sel) {
    const out = [];
    if (matchesSelector(this.documentElement, sel)) out.push(this.documentElement);
    walk(this.documentElement, (el) => { if (el !== this.documentElement && matchesSelector(el, sel)) out.push(el); });
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  createElement(tag) { return new MiniElement(this, tag); }
}

function makeLocation(initialHash, doc) {
  const loc = {
    _hash: initialHash,
    pathname: '/',
    get hash() { return this._hash; },
    set hash(v) {
      const s = String(v);
      const next = s.startsWith('#') ? s : '#' + s;
      if (next === this._hash) return;
      this._hash = next;
      queueMicrotask(() => {
        if (doc._window) doc._window.dispatchEvent({ type: 'hashchange' });
      });
    },
  };
  return loc;
}

class MiniWindow {
  constructor(doc) {
    this.document = doc;
    this.location = doc._location;
    this._listeners = {};
    doc._window = this;
  }
  addEventListener(type, fn) {
    (this._listeners[type] = this._listeners[type] || []).push(fn);
  }
  removeEventListener(type, fn) {
    this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn);
  }
  dispatchEvent(ev) {
    for (const f of (this._listeners[ev.type] || []).slice()) f.call(this, ev);
  }
}

class LocalStorage {
  constructor(init = {}) {
    for (const [k, v] of Object.entries(init)) this[k] = String(v);
  }
  getItem(k) { return Object.prototype.hasOwnProperty.call(this, k) ? this[k] : null; }
  setItem(k, v) { this[k] = String(v); }
  removeItem(k) { delete this[k]; }
  clear() { for (const k of Object.keys(this)) delete this[k]; }
}

// ==================== VM ESM 加载器（支持 with 活绑定） ====================
function createModuleLoader(context, overrides = {}) {
  const cache = new Map();
  const overridesByAbs = new Map();
  for (const [rel, obj] of Object.entries(overrides)) {
    overridesByAbs.set(path.normalize(path.resolve(ROOT, rel)), obj);
  }

  function loadFile(filePath) {
    const abs = path.normalize(path.resolve(filePath));
    if (overridesByAbs.has(abs)) {
      const o = overridesByAbs.get(abs);
      return typeof o === 'function' ? o() : o;
    }
    if (cache.has(abs)) return cache.get(abs).exports;
    let code = fs.readFileSync(abs, 'utf8');
    code = code.replace(/^['"]use strict['"];?\s*$/m, '');
    const locals = {};
    const exportPairs = [];
    code = code.replace(/import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]\s*;?/g, (_, list, spec) => {
      const depAbs = path.normalize(path.resolve(path.dirname(abs), spec));
      for (const raw of list.split(',')) {
        const item = raw.trim();
        if (!item) continue;
        const parts = item.split(/\s+as\s+/);
        const orig = parts[0].trim();
        const local = parts[1] ? parts[1].trim() : orig;
        locals[local] = [depAbs, orig];
      }
      return '';
    });
    code = code.replace(/export\s*\{([^}]+)\}\s*;?/g, (_, list) => {
      for (const raw of list.split(',')) {
        const item = raw.trim();
        if (!item) continue;
        const parts = item.split(/\s+as\s+/);
        const local = parts[0].trim();
        const exp = parts[1] ? parts[1].trim() : local;
        exportPairs.push([exp, local]);
      }
      return '';
    });
    code = code.replace(/export\s+(async\s+function\s+|function\s+|const\s+|let\s+|var\s+)([A-Za-z_$][\w$]*)/g, (_, kw, name) => {
      exportPairs.push([name, name]);
      return kw + name;
    });
    const getters = exportPairs.map(([exp, local]) =>
      `Object.defineProperty(__exports, ${JSON.stringify(exp)}, { enumerable: true, get: function() { return (${local}); } });`).join('\n');
    const factorySrc = `(function(__req, __exports, __locals) {
      const __proxy = new Proxy({}, {
        has: function(t, k) { return typeof k === 'string' && Object.prototype.hasOwnProperty.call(__locals, k); },
        get: function(t, k) { const m = __locals[k]; return m ? __req(m[0])[m[1]] : undefined; }
      });
      with (__proxy) {
${code}
${getters}
      }
      return __exports;
    })`;
    const exportsObj = {};
    cache.set(abs, { exports: exportsObj });
    try {
      const factory = vm.runInContext(factorySrc, context, { filename: abs });
      factory((depAbs) => loadFile(depAbs), exportsObj, locals);
    } catch (e) {
      cache.delete(abs);
      throw new Error(`VM 装载 ${path.relative(ROOT, abs)} 失败: ${e.stack || e.message}`);
    }
    return exportsObj;
  }
  return { loadFile };
}

// ==================== 测试环境构造 ====================
function jsonResponse(status, obj) {
  const text = JSON.stringify(obj);
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => JSON.parse(text),
    text: async () => text,
    clone() { return jsonResponse(status, obj); },
  };
}

function stubView(modPath, fnName, impl) {
  return { [modPath]: { [fnName]: impl || (async () => {}) } };
}

function makeEnv({ initialHash = '#/dashboard', token = 'tok-test', fetchImpl, overrides = {} } = {}) {
  const doc = new MiniDocument(initialHash);
  const win = new MiniWindow(doc);
  const ls = new LocalStorage(token ? { cf_token: token, cf_role: 'admin', cf_user: 'admin' } : {});
  const sandbox = {
    console, document: doc, window: win, location: doc._location, localStorage: ls, sessionStorage: new LocalStorage(),
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    fetch: fetchImpl, URL, URLSearchParams, Blob, AbortController,
    FormData: class {}, Event: class { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
  };
  const context = vm.createContext(sandbox);
  const baseOverrides = {
    // app.js 中非本次重点的视图全部替换为轻量桩
    'public/js/views/settings.js': { viewSettings: async () => {} },
    'public/js/views/zones.js': { viewZones: async () => {} },
    'public/js/views/workers.js': { viewWorkers: async () => {} },
    'public/js/views/kv.js': { viewKv: async () => {} },
    'public/js/views/accounts.js': { viewAccounts: async () => {} },
    'public/js/views/dns.js': { viewDns: async () => {} },
    'public/js/views/dashboard.js': { viewDashboard: async () => {}, viewOverview: async () => {}, viewAnalytics: async () => {} },
    'public/js/views/cache.js': { viewCache: async () => {}, viewCacheRules: async () => {}, viewPageRules: async () => {} },
    'public/js/views/r2.js': { viewR2: async () => {}, viewR2Objects: async () => {} },
    'public/js/views/tls.js': { viewTls: async () => {} },
    'public/js/views/firewall.js': { viewFirewall: async () => {} },
    'public/js/views/rules.js': { viewRules: async () => {} },
    'public/js/views/transform.js': { viewTransform: async () => {} },
    'public/js/views/d1.js': { viewD1: async () => {} },
    'public/js/views/pages.js': { viewPages: async () => {} },
    'public/js/views/console.js': { viewConsole: async () => {} },
    'public/js/views/email.js': { viewEmail: async () => {} },
    ...overrides,
  };
  const loader = createModuleLoader(context, baseOverrides);
  return { doc, window: win, location: doc._location, localStorage: ls, context, loader, sandbox };
}

const standardMockApi = (overrides = {}) => {
  const calls = [];
  const fn = async (url, opts = {}) => {
    url = String(url);
    calls.push({ url, opts });
    if (overrides[url]) return overrides[url](url, opts);
    if (url === '/api/public-config') return jsonResponse(200, { hints: true, appEnv: 'development' });
    if (url === '/api/me') return jsonResponse(200, { mustChangePassword: false, role: 'admin', user: 'admin', writeAreas: [], version: '2.9.0' });
    if (url === '/api/accounts') return jsonResponse(200, { accounts: [{ id: 'acc1', name: '主凭据', verified: true, cfAccountId: 'cf1' }] });
    if (url.startsWith('/api/audit')) return jsonResponse(200, { entries: [], matched: 0, facets: { actions: [] } });
    if (url.startsWith('/api/alerts/history')) return jsonResponse(200, { entries: [], matched: 0, facets: { rules: [], statuses: [] } });
    if (url === '/api/alerts') return jsonResponse(200, { rules: [], engine: { types: [{ name: 'cert_expiry', label: '证书到期', unit: '天', defaultThreshold: 30, min: 1, max: 90, hint: '阈值' }] } });
    return jsonResponse(200, {});
  };
  fn.calls = calls;
  return fn;
};

function findRetryButton(doc, rootSelector) {
  const root = rootSelector ? doc.querySelector(rootSelector) : doc;
  if (!root) return null;
  const btns = root.querySelectorAll('button[data-retry], [data-retry]');
  return btns.find((b) => b.tagName === 'BUTTON' && (b.textContent || '').includes('重试')) || null;
}

// ==================== 1. C-12 登录页 label 关联 ====================
await runCase('基线：登录表单既有 id/name/autocomplete/required/提交按钮属性不变', async () => {
  const env = makeEnv({ token: '' });
  const core = env.loader.loadFile(path.join(PUBLIC, 'js/core.js'));
  core.renderLogin();
  const form = env.doc.getElementById('login-form');
  assert(form, '缺少 #login-form');
  for (const id of ['login-err', 'login-totp-wrap', 'login-totp']) assert(env.doc.getElementById(id), `缺少 #${id}`);
  assert(env.doc.getElementById('login-totp-wrap').style.display === 'none', 'login-totp-wrap 默认应隐藏');
  const u = form.querySelector('input[name="username"]');
  const p = form.querySelector('input[name="password"]');
  assert(u && u.getAttribute('autocomplete') === 'username' && u.getAttribute('required') !== null, 'username input 属性契约变化');
  assert(p && p.type === 'password' && p.getAttribute('autocomplete') === 'current-password' && p.getAttribute('required') !== null, 'password input 属性契约变化');
  const btn = form.querySelector('button[type="submit"]');
  assert(btn && btn.className.includes('primary') && typeof form.onsubmit === 'function', '登录提交按钮或 onsubmit 变化');
});

await runCase('C-12 登录页 label[for]/input[id] 一一关联、name/id 保留、点击 label 聚焦', async () => {
  const env = makeEnv({ token: '' });
  const core = env.loader.loadFile(path.join(PUBLIC, 'js/core.js'));
  core.renderLogin();
  const form = env.doc.getElementById('login-form');
  const labels = form.querySelectorAll('label');
  assert(labels.length === 3, `期望 3 个 label，实际 ${labels.length}`);
  const pairs = [['login-user', 'username'], ['login-password', 'password'], ['login-totp', 'totpCode']];
  for (const [id, name] of pairs) {
    const inp = env.doc.getElementById(id);
    assert(inp, `缺少 input#${id}`);
    assert(inp.getAttribute('name') === name, `input#${id} name 变了: ${inp.getAttribute('name')}`);
    const labelsWithFor = labels.filter((l) => l.getAttribute('for') === id);
    assert(labelsWithFor.length === 1, `for="${id}" 的 label 数量异常: ${labelsWithFor.length}`);
    assert(inp.labels.length >= 1, `input#${id} 的 labels 为空`);
  }
  for (const [id] of pairs) {
    const inp = env.doc.getElementById(id);
    const label = labels.find((l) => l.getAttribute('for') === id);
    label.click();
    assert(env.doc.activeElement === inp && inp.focusCount >= 1, `点击 label[for=${id}] 未聚焦对应 input`);
  }
  const userInp = labels.find((l) => l.getAttribute('for') === 'login-user');
  assert(userInp.textContent.trim().length > 0, '用户名 label 可访问名称为空');
});

// ==================== 2. C-10 首屏 /accounts 500 外壳保留与重试 ====================
await runCase('C-10 首屏 /api/accounts 500 保留应用外壳与退出入口及可点击重试', async () => {
  let accCalls = 0;
  const apiMock = standardMockApi({
    '/api/accounts': () => {
      accCalls++;
      return jsonResponse(accCalls <= 1 ? 500 : 200, accCalls <= 1 ? { error: '凭据服务暂不可用' } : { accounts: [{ id: 'acc1', name: '主凭据', verified: true }] });
    },
  });
  const dashCalls = [];
  const env = makeEnv({
    initialHash: '#/dashboard', fetchImpl: apiMock,
    overrides: stubView('public/js/views/dashboard.js', 'viewDashboard', async () => {
      dashCalls.push(1);
      env.doc.getElementById('view').innerHTML = '<div id="dash-ready">仪表盘就绪</div>';
    }),
  });
  env.loader.loadFile(path.join(PUBLIC, 'app.js'));
  await flush(150);
  assert(accCalls >= 1, '首屏未发起 /accounts 请求');
  assert(env.doc.querySelector('.sidebar'), '首屏错误时侧栏 .sidebar 消失（外壳未保留）');
  assert(env.doc.getElementById('logout-link'), '首屏错误时退出登录入口消失');
  const btn = findRetryButton(env.doc, '#view');
  assert(btn, '首屏错误区缺少带 data-retry 的可点击重试按钮');
  assert(btn.onclick || btn.textContent.includes('重试'), '重试按钮不可点击');
});

await runCase('C-10 首屏错误页点击重试重新请求 /api/accounts 并成功进入页面', async () => {
  let accCalls = 0;
  let ok = false;
  const apiMock = standardMockApi({
    '/api/accounts': () => {
      accCalls++;
      return ok
        ? jsonResponse(200, { accounts: [{ id: 'acc1', name: '主凭据', verified: true }] })
        : jsonResponse(500, { error: '凭据服务暂不可用' });
    },
  });
  const env = makeEnv({
    initialHash: '#/dashboard', fetchImpl: apiMock,
    overrides: stubView('public/js/views/dashboard.js', 'viewDashboard', async () => {
      env.doc.getElementById('view').innerHTML = '<div id="dash-ready">仪表盘就绪</div>';
    }),
  });
  env.loader.loadFile(path.join(PUBLIC, 'app.js'));
  await flush(120);
  const btn = findRetryButton(env.doc, '#view');
  assert(btn, '未找到首屏重试按钮');
  const before = accCalls;
  ok = true;
  btn.click();
  await flush(120);
  assert(accCalls === before + 1, `点击一次重试后 /accounts 请求增量应为 1，实际增量 ${accCalls - before}`);
  assert(env.doc.getElementById('dash-ready'), '恢复后未进入 dashboard 页面');
});

// ==================== 3. C-10 审计页重试 ====================
await runCase('C-10 审计页 /api/audit 500 显示重试按钮，恢复后点击重试正常渲染且不叠监听', async () => {
  let auditCalls = 0;
  let ok = false;
  const apiMock = standardMockApi();
  const baseFetch = apiMock;
  const fetchImpl = (url, opts) => {
    url = String(url);
    if (url.startsWith('/api/audit')) {
      auditCalls++;
      return Promise.resolve(ok
        ? jsonResponse(200, { entries: [], matched: 0, facets: { actions: [] } })
        : jsonResponse(500, { error: '审计存储读取失败' }));
    }
    return baseFetch(url, opts);
  };
  const env = makeEnv({ initialHash: '#/audit', fetchImpl });
  env.loader.loadFile(path.join(PUBLIC, 'app.js'));
  await flush(150);
  const btn = findRetryButton(env.doc, '#view');
  assert(btn, '审计 500 错误框没有可点击重试按钮');
  ok = true;
  const before = auditCalls;
  btn.click();
  await flush(150);
  assert(auditCalls === before + 1, `审计重试一次请求增量异常: ${auditCalls - before}`);
  assert(env.doc.getElementById('audit-apply'), '审计重试成功后未渲染 #audit-apply');
  const text = env.doc.getElementById('view').textContent;
  assert(/操作审计/.test(text) && /匹配\s*0\s*条/.test(text) && /导出 CSV/.test(text), `审计正常文案契约不符: ${text.slice(0, 120)}`);
});

// ==================== 4. C-10 告警页并行 + 重试 + 容错 ====================
await runCase('C-10 告警页 /api/alerts 与 /api/alerts/history 并行发起，空态文案正常', async () => {
  const started = [];
  let releaseRules;
  const gate = new Promise((r) => { releaseRules = r; });
  const baseFetch = standardMockApi();
  const fetchImpl = (url, opts) => {
    url = String(url);
    if (url === '/api/alerts') {
      started.push('/api/alerts');
      return gate.then(() => jsonResponse(200, { rules: [], engine: { types: [] } }));
    }
    if (url.startsWith('/api/alerts/history')) {
      started.push(url);
      return Promise.resolve(jsonResponse(200, { entries: [], matched: 0, facets: { rules: [], statuses: [] } }));
    }
    return baseFetch(url, opts);
  };
  const env = makeEnv({ initialHash: '#/alerts', fetchImpl });
  env.loader.loadFile(path.join(PUBLIC, 'app.js'));
  await flush(40); // 微任务+短延时后：/alerts 仍挂起
  assert(started.includes('/api/alerts'), '尚未发起 /api/alerts');
  const histStartedBeforeRulesResolve = started.some((u) => u.startsWith('/api/alerts/history'));
  assert(histStartedBeforeRulesResolve, `/api/alerts 未 resolve 前 /api/alerts/history 未发出（串行）: started=${JSON.stringify(started)}`);
  releaseRules();
  await flush(80);
  assert(env.doc.getElementById('al-add'), '告警页未正常渲染');
  assert(env.doc.getElementById('view').textContent.includes('还没有告警规则'), '告警空态缺少「还没有告警规则」');
});

await runCase('C-10 告警页 /api/alerts 500 重试恢复加载；历史 500 单独容错不整页失败', async () => {
  let rulesOk = false;
  let histFail = true;
  const baseFetch = standardMockApi();
  const fetchImpl = (url, opts) => {
    url = String(url);
    if (url === '/api/alerts') {
      return Promise.resolve(rulesOk
        ? jsonResponse(200, { rules: [], engine: { types: [] } })
        : jsonResponse(500, { error: '告警引擎异常' }));
    }
    if (url.startsWith('/api/alerts/history')) {
      return Promise.resolve(histFail
        ? jsonResponse(500, { error: '历史索引损坏' })
        : jsonResponse(200, { entries: [], matched: 0, facets: { rules: [], statuses: [] } }));
    }
    return baseFetch(url, opts);
  };
  const env = makeEnv({ initialHash: '#/alerts', fetchImpl });
  env.loader.loadFile(path.join(PUBLIC, 'app.js'));
  await flush(120);
  const btn = findRetryButton(env.doc, '#view');
  assert(btn, '告警 500 错误页缺少重试按钮');
  rulesOk = true; histFail = false;
  btn.click();
  await flush(120);
  assert(env.doc.getElementById('al-add') && env.doc.getElementById('view').textContent.includes('还没有告警规则'), '告警重试后未正常渲染');

  // 单独容错：历史 500 而规则 200 时仍渲染规则页
  histFail = true;
  const alertsMod = env.loader.loadFile(path.join(PUBLIC, 'js/views/alerts.js'));
  // 世代号与 shell 当前 epoch 一致，避免过期响应被 setView 丢弃
  const shell = env.loader.loadFile(path.join(PUBLIC, 'js/shell.js'));
  await alertsMod.viewAlerts({ e: shell.epoch, signal: new AbortController().signal });
  assert(env.doc.getElementById('al-add'), '历史 500 不应导致整页失败');
  assert(env.doc.getElementById('view').textContent.includes('历史读取失败'), '历史 500 容错提示缺失');
});

// ==================== 5. C-10 当前页导航点击重载 ====================
await runCase('C-10 点击当前页 #/audit 侧栏链接重载本页；点击不同 hash 不重复触发 route', async () => {
  let auditCalls = 0;
  let kvCalls = 0;
  const baseFetch = standardMockApi();
  const fetchImpl = (url, opts) => {
    url = String(url);
    if (url.startsWith('/api/audit')) { auditCalls++; return Promise.resolve(jsonResponse(200, { entries: [], matched: 0, facets: { actions: [] } })); }
    return baseFetch(url, opts);
  };
  const env = makeEnv({
    initialHash: '#/audit', fetchImpl,
    overrides: stubView('public/js/views/kv.js', 'viewKv', async () => {
      kvCalls++;
      const shell = env.loader.loadFile(path.join(PUBLIC, 'js/shell.js'));
      shell.layout('#/kv', '<div id="kv-ready">KV 就绪</div>');
    }),
  });
  env.loader.loadFile(path.join(PUBLIC, 'app.js'));
  await flush(150);
  assert(env.doc.getElementById('audit-apply'), '初始审计页未加载完成');
  const link = env.doc.querySelector('.sidebar a[href="#/audit"]');
  assert(link, '侧栏缺少 #/audit 链接');
  const before = auditCalls;
  link.click();
  await flush(150);
  assert(auditCalls === before + 1, `点击当前 #/audit 导航未触发本页重载: 增量=${auditCalls - before}`);
  assert(env.doc.getElementById('audit-apply'), '当前页重载后审计页未渲染');

  const kvLink = env.doc.querySelector('.sidebar a[href="#/kv"]');
  const beforeAudit2 = auditCalls;
  kvLink.click();
  await flush(150);
  assert(env.location.hash === '#/kv' && kvCalls === 1, `点击不同 hash #/kv 导航异常: hash=${env.location.hash}, kvCalls=${kvCalls}`);
  assert(auditCalls === beforeAudit2, '导航离开审计页后旧审计视图被重复重载');
});

// ==================== 6. G-11 R2 坏 hash 防 URIError ====================
await runCase('G-11 #/r2/%E0%A4%A 坏编码不抛 URIError/unhandledRejection 且回退 #/r2，合法中文参数正确解码', async () => {
  const beforeUnhandled = unhandled.length;
  const r2ObjsCalls = [];
  let r2ListCalls = 0;
  const shellRef = { shell: null };
  const env = makeEnv({
    initialHash: '#/r2/%E0%A4%A', fetchImpl: standardMockApi(),
    overrides: {
      'public/js/views/r2.js': {
        viewR2: async () => { r2ListCalls++; shellRef.shell.layout('#/r2', '<div id="r2-list-ready">桶列表</div>'); },
        viewR2Objects: async (ctx, bucket, prefix, cursor) => {
          r2ObjsCalls.push({ bucket, prefix, cursor });
          shellRef.shell.layout('#/r2', `<div id="r2-obj-ready">${bucket}</div>`);
        },
      },
    },
  });
  env.loader.loadFile(path.join(PUBLIC, 'js/shell.js'));
  shellRef.shell = env.loader.loadFile(path.join(PUBLIC, 'js/shell.js'));
  env.loader.loadFile(path.join(PUBLIC, 'app.js'));
  await flush(200);
  const newUnhandled = unhandled.slice(beforeUnhandled);
  assert(!newUnhandled.some((e) => e && (e.name === 'URIError' || /URI/.test(e.message || ''))), `出现 URIError 未处理拒绝: ${newUnhandled.map((e) => e.message)}`);
  assert(newUnhandled.length === 0, `路由产生未处理拒绝: ${newUnhandled.map((e) => e && e.message)}`);
  assert(env.location.hash === '#/r2' || env.doc.getElementById('r2-list-ready'), `坏编码未回退到 #/r2: hash=${env.location.hash}`);
  assert(r2ObjsCalls.length === 0, '坏编码不应把未解码 bucket 传给 viewR2Objects');

  env.location.hash = '#/r2/' + encodeURIComponent('桶-甲') + '?prefix=' + encodeURIComponent('文件夹/a.txt');
  await flush(120);
  assert(r2ObjsCalls.length === 1, `合法编码 R2 对象路由未进入 viewR2Objects: ${JSON.stringify(r2ObjsCalls)}`);
  assert(r2ObjsCalls[0].bucket === '桶-甲', `bucket 解码不符: ${r2ObjsCalls[0].bucket}`);
  assert(r2ObjsCalls[0].prefix === '文件夹/a.txt', `prefix 解码不符: ${r2ObjsCalls[0].prefix}`);
});

// ==================== 7. settings-backup 标签关联 + 前后端真实联调 ====================
async function startLocalStubs() {
  // 本地 S3 桩：支持 GET list-type=2（autobackup 连接测试）与 PUT（如需）
  const s3Objects = new Map();
  const s3Server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://s3stub');
    const parts = u.pathname.split('/').filter(Boolean);
    const bucket = parts[0] || '';
    const key = parts.slice(1).map((s) => { try { return decodeURIComponent(s); } catch { return s; } }).join('/');
    res.setHeader('Content-Type', 'application/xml');
    if (req.method === 'GET' && bucket && !key) {
      const prefix = u.searchParams.get('prefix') || '';
      const list = [...s3Objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const contents = list.map((k) => `<Contents><Key>${k}</Key><Size>1</Size><ETag>"e"</ETag></Contents>`).join('');
      res.writeHead(200);
      res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${prefix}</Prefix><IsTruncated>false</IsTruncated><KeyCount>${list.length}</KeyCount>${contents}</ListBucketResult>`);
      return;
    }
    if (req.method === 'PUT' && key) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => { s3Objects.set(key, Buffer.concat(chunks)); res.writeHead(200, { ETag: '"x"' }); res.end(); });
      return;
    }
    res.writeHead(404); res.end('<Error><Code>NoSuchKey</Code></Error>');
  });
  const cfServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, result: [{ status: 'active' }], result_info: { total_count: 0 } }));
  });
  await Promise.all([
    new Promise((r, j) => { s3Server.once('error', j); s3Server.listen(0, '127.0.0.1', r); }),
    new Promise((r, j) => { cfServer.once('error', j); cfServer.listen(0, '127.0.0.1', r); }),
  ]);
  return {
    s3Url: `http://127.0.0.1:${s3Server.address().port}`,
    cfPort: String(cfServer.address().port),
    close: async () => {
      try { s3Server.closeAllConnections && s3Server.closeAllConnections(); } catch {}
      try { cfServer.closeAllConnections && cfServer.closeAllConnections(); } catch {}
      await Promise.all([
        new Promise((r) => s3Server.close(r)),
        new Promise((r) => cfServer.close(r)),
      ]);
    },
  };
}

let stubs = null;
let dataDir = null;
let inst = null;
let serverBase = '';
let adminToken = '';
let adminPass = '';
const ADMIN_USER = 'r4cadmin';
const ADMIN_INIT = 'Admin-r4c-init-12345';
const ADMIN_FINAL = 'Admin-r4c-final-67890';
const BK_PASS = 'r4c-backup-pass-2026';

async function serverCall(method, apiPath, body, token = adminToken) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(serverBase + apiPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const txt = await res.text();
  let j = null;
  try { j = JSON.parse(txt); } catch { j = { raw: txt }; }
  return { status: res.status, body: j };
}

async function doLogin(pass) {
  return serverCall('POST', '/api/login', { username: ADMIN_USER, password: pass }, null);
}

try {
  stubs = await startLocalStubs();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-r4c-'));
  process.env.DATA_DIR = dataDir;
  process.env.PORT = '0';
  process.env.SCRYPT_N = '1024';
  process.env.ADMIN_USER = ADMIN_USER;
  process.env.ADMIN_PASSWORD = ADMIN_INIT;
  process.env.WRITE_RATE_PER_MIN = '100000';
  process.env.ALERT_INTERVAL_MS = String(3600 * 1000);
  process.env.CF_API_HOST = '127.0.0.1';
  process.env.CF_API_PORT = stubs.cfPort;
  process.env.CF_API_PROTO = 'http';
  process.env.CF_API_BASE = '/client/v4';
  process.env.R2_ALLOW_INSECURE = '1';
  process.env.WEBDAV_ALLOW_INSECURE = '1';
  delete process.env.ENCRYPTION_KEY;
  delete process.env.JWT_SECRET;
  const mod = require(path.join(ROOT, 'server/index.js'));
  inst = await mod.start({ port: 0, host: '127.0.0.1' });
  serverBase = `http://127.0.0.1:${inst.port}`;
  const first = await doLogin(ADMIN_INIT);
  assert(first.status === 200 && first.body.token, `初始管理员登录失败: ${JSON.stringify(first)}`);
  adminToken = first.body.token;
  adminPass = ADMIN_INIT;
  if (first.body.mustChangePassword) {
    const ch = await serverCall('POST', '/api/password', { oldPassword: ADMIN_INIT, newPassword: ADMIN_FINAL }, adminToken);
    assert(ch.status === 200, `首登改密失败: ${JSON.stringify(ch)}`);
    const again = await doLogin(ADMIN_FINAL);
    assert(again.status === 200 && again.body.token, '改密后重新登录失败');
    adminToken = again.body.token;
    adminPass = ADMIN_FINAL;
  }
} catch (e) {
  check('本地真实后端与桩启动（基线）', false, e.stack || e.message);
}

if (inst) {
  // 构造连接真实后端的 VM settings-backup 环境
  function makeBackupVm({ hints = false } = {}) {
    const stats = { restoreBodies: [], restoreResponses: [], restoreStatuses: [], abTestBodies: [] };
    const fetchAdapter = async (url, opts = {}) => {
      const u = String(url);
      const full = u.startsWith('/api') ? serverBase + u : u;
      const res = await fetch(full, opts);
      if (u === '/api/backup/restore') {
        stats.restoreBodies.push(opts.body ? JSON.parse(opts.body) : null);
        stats.restoreStatuses.push(res.status);
        try { stats.restoreResponses.push(await res.clone().json()); } catch {}
      }
      if (u === '/api/autobackup/test') {
        stats.abTestBodies.push(opts.body ? JSON.parse(opts.body) : null);
      }
      return res;
    };
    const env = makeEnv({ initialHash: '#/settings', token: adminToken, fetchImpl: fetchAdapter });
    const core = env.loader.loadFile(path.join(PUBLIC, 'js/core.js'));
    core.state.token = adminToken;
    core.state.hints = hints;
    const sb = env.loader.loadFile(path.join(PUBLIC, 'js/views/settings-backup.js'));
    const html = sb.backupHtml(true) + sb.autobackupHtml(true) + sb.logforwardHtml(true);
    env.doc.getElementById('app').innerHTML = html;
    const checkPass = (p, p2, strong) => {
      if (!p || p.length < 10) return '口令至少 10 位';
      if (strong && p !== p2) return '两次口令不一致';
      return '';
    };
    sb.bindBackup(true, checkPass);
    const el = (id) => env.doc.getElementById(id);
    const setVal = (id, v) => { el(id).value = String(v); };
    return { env, core, sb, stats, el, setVal, html, checkPass };
  }

  const waitFor = async (cond, ms = 8000, label = '条件') => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (cond()) return;
      await sleep(30);
    }
    throw new Error(`等待超时: ${label}`);
  };

  await runCase('基线：备份/自动备份卡片既有 id、初始 display/disabled 与大小写解锁契约不变', async () => {
    const v = makeBackupVm({ hints: true });
    for (const id of ['bk-pass', 'bk-pass2', 'bk-file', 'bk-export', 'bk-apply', 'bk-restore', 'bk-confirm', 'bk-inspect',
      'ab-status', 'ab-interval', 'ab-retain', 'ab-prefix', 'ab-enabled', 'ab-endpoint', 'ab-region', 'ab-bucket', 'ab-ak', 'ab-sk', 'ab-pass', 'ab-pass2', 'ab-save', 'ab-test', 'ab-run', 'ab-msg', 'ab-target', 'ab-s3-fields']) {
      assert(v.el(id), `缺少元素 #${id}`);
    }
    assert(v.el('bk-file').getAttribute('type') === 'file' || v.el('bk-file').type === 'file', 'bk-file 类型非 file');
    assert(v.el('bk-apply').style.display === 'none', 'bk-apply 初始 display 应为 none');
    assert(v.el('bk-restore').disabled === true, 'bk-restore 初始应 disabled');
    const ci = v.el('bk-confirm');
    ci.value = 'RESTORE'; ci.oninput();
    assert(v.el('bk-restore').disabled === false, 'RESTORE 未解锁');
    ci.value = 'restore'; ci.oninput();
    assert(v.el('bk-restore').disabled === false, '小写 restore 应保持解锁（caseInsensitive）');
    ci.value = 'nope'; ci.oninput();
    assert(v.el('bk-restore').disabled === true, 'nope 应重新锁定');
  });

  await runCase('settings-backup 卡片 label[for] 与控件 id 关联', async () => {
    const v = makeBackupVm({ hints: true });
    for (const html of [v.sb.backupHtml(true), v.sb.autobackupHtml(true)]) {
      const box = v.env.doc.createElement('div');
      v.env.doc.body.appendChild(box);
      box.innerHTML = html;
      for (const label of box.querySelectorAll('label')) {
        const f = label.getAttribute('for');
        assert(f, `存在未关联 for 的 label: ${label.textContent.trim()}`);
        const target = v.env.doc.getElementById(f);
        assert(target && (target.tagName === 'INPUT' || target.tagName === 'SELECT'), `label for="${f}" 找不到对应输入/选择控件`);
      }
    }
  });

  await runCase('C-11 联调：未保存完整候选参数 #ab-test 直接测试成功且不写盘', async () => {
    const v = makeBackupVm({ hints: true });
    await waitFor(() => v.el('ab-endpoint').value !== undefined, 3000, '自动备份表单初始化');
    await flush(200);
    const cfgFile = path.join(dataDir, 'autobackup.json');
    const beforeRaw = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null;
    v.setVal('ab-target', 's3');
    v.setVal('ab-interval', '9');
    v.setVal('ab-retain', '5');
    v.setVal('ab-prefix', 'unsaved-cand/');
    v.el('ab-enabled').checked = false;
    v.setVal('ab-endpoint', stubs.s3Url);
    v.setVal('ab-region', 'auto');
    v.setVal('ab-bucket', 'unsaved-bucket');
    v.setVal('ab-ak', 'AKIAUNSAVED999888');
    v.setVal('ab-sk', 'unsaved-secret-key-12345');
    v.el('ab-test').click();
    await waitFor(() => /连接成功|error-box/.test(v.el('ab-msg').innerHTML) && v.el('ab-test').disabled === false, 10000, '#ab-test 完成');
    const msg = v.el('ab-msg').innerHTML;
    assert(/连接成功/.test(msg), `未保存候选参数测试连接未成功: ${msg.slice(0, 200)}`);
    assert(msg.includes('unsaved-cand/'), `提示未使用候选 prefix: ${msg}`);
    assert(v.stats.abTestBodies.length >= 1, '未发出 /autobackup/test 请求');
    const sent = v.stats.abTestBodies[v.stats.abTestBodies.length - 1];
    assert(sent && sent.target === 's3' && sent.prefix === 'unsaved-cand/', `候选 body 字段不正确: ${JSON.stringify(sent)}`);
    assert(sent.intervalHours === 9 && sent.retain === 5, `intervalHours/retain 未按表单发送: ${JSON.stringify(sent)}`);
    assert(sent.s3 && sent.s3.accessKeyId === 'AKIAUNSAVED999888' && sent.s3.secret === 'unsaved-secret-key-12345', '非空 AK/SK 未随候选发送');
    const afterRaw = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null;
    assert(beforeRaw === afterRaw, '测试连接修改了磁盘 autobackup.json');
  });

  await runCase('C-11 联调：#ab-save 后密钥清空，改候选 prefix 且留空 AK/SK 测试仍连接成功', async () => {
    const v = makeBackupVm({ hints: true });
    await flush(300);
    v.setVal('ab-target', 's3');
    v.setVal('ab-interval', '12');
    v.setVal('ab-retain', '3');
    v.setVal('ab-prefix', 'saved-base/');
    v.el('ab-enabled').checked = false;
    v.setVal('ab-endpoint', stubs.s3Url);
    v.setVal('ab-region', 'auto');
    v.setVal('ab-bucket', 'ui-bucket');
    v.setVal('ab-ak', 'AKIAUITEST123456');
    v.setVal('ab-sk', 'ui-check-secret-1');
    v.setVal('ab-pass', 'ui-auto-pass-1');
    v.setVal('ab-pass2', 'ui-auto-pass-1');
    v.el('ab-save').click();
    await waitFor(() => /已保存/.test(v.el('ab-msg').innerHTML) && v.el('ab-save').disabled === false, 8000, '#ab-save 保存');
    assert(v.el('ab-ak').value === '' && v.el('ab-sk').value === '' && v.el('ab-pass').value === '', '保存后密钥/口令输入框未清空（ui-check noEcho 契约破坏）');
    // 模仿 ui-check：保存后 AK/SK 输入框已清空，用户改了 prefix 后直接点测试
    v.setVal('ab-prefix', 'candidate-after-save/');
    const cfgFile = path.join(dataDir, 'autobackup.json');
    const beforeRaw = fs.readFileSync(cfgFile, 'utf8');
    v.el('ab-test').click();
    await waitFor(() => v.el('ab-test').disabled === false && v.el('ab-msg').innerHTML !== '', 10000, '保存后 #ab-test 完成');
    const msg = v.el('ab-msg').innerHTML;
    assert(/连接成功/.test(msg), `保存后留空 AK/SK 点测试连接失败: ${msg.slice(0, 240)}`);
    assert(msg.includes('candidate-after-save/'), `测试提示未显示候选 prefix（可能测成了已保存 prefix）: ${msg}`);
    const sent = v.stats.abTestBodies[v.stats.abTestBodies.length - 1];
    assert(sent.s3 && !Object.prototype.hasOwnProperty.call(sent.s3, 'accessKeyId'), '空 AK 不应以空串覆盖键放进 body');
    assert(!Object.prototype.hasOwnProperty.call(sent.s3, 'secret'), '空 secret 不应放进 body');
    const afterRaw = fs.readFileSync(cfgFile, 'utf8');
    assert(beforeRaw === afterRaw, '测试连接不应写回 autobackup.json');
  });

  // 导出一个真实备份包供恢复测试使用
  const exported = await serverCall('POST', '/api/backup/export', { passphrase: BK_PASS });
  if (exported.status !== 200) {
    check('导出真实备份包（前置）', false, JSON.stringify(exported).slice(0, 300));
  } else {
    const pkgText = JSON.stringify(exported.body);

    async function prepareRestoreCard(v) {
      await flush(200);
      v.el('bk-file').files = [{ name: 'backup.cfbackup', size: pkgText.length, text: async () => pkgText }];
      v.setVal('bk-rpass', BK_PASS);
      v.el('bk-inspect').click();
      await waitFor(() => v.el('bk-apply').style.display !== 'none' || /error-box/.test(v.el('bk-info').innerHTML), 10000, '检查备份包');
      assert(v.el('bk-apply').style.display !== 'none', `备份检查未通过: ${v.el('bk-info').textContent.slice(0, 160)}`);
    }

    await runCase('恢复 confirm 契约：小写 restore 解锁、原值 confirm 发给后端获 400 提示且不破坏当前数据', async () => {
      const v = makeBackupVm({ hints: true });
      await prepareRestoreCard(v);
      v.setVal('bk-confirm', 'restore');
      v.el('bk-confirm').oninput();
      assert(v.el('bk-restore').disabled === false, '小写 restore 未解锁按钮');
      v.el('bk-restore').click();
      await waitFor(() => v.stats.restoreStatuses.length > 0 && /请输入 RESTORE|error-box/.test(v.el('bk-info').innerHTML), 8000, '恢复请求完成');
      const sent = v.stats.restoreBodies[v.stats.restoreBodies.length - 1];
      assert(sent && typeof sent.confirm === 'string', `恢复请求 body 缺少 string 类型 confirm: ${JSON.stringify(sent && Object.keys(sent))}`);
      assert(sent.confirm === 'restore', `confirm 未按用户输入原值发送（被改写或写死）: ${JSON.stringify(sent.confirm)}`);
      assert(v.stats.restoreStatuses[v.stats.restoreStatuses.length - 1] === 400, '服务端应拒绝小写 confirm 返回 400');
      assert(v.el('bk-info').textContent.includes('请输入 RESTORE 确认恢复'), `界面未如实显示后端 400 提示: ${v.el('bk-info').textContent.slice(0, 160)}`);
      // 校验当前实例未被覆盖且 token 仍有效
      const me = await serverCall('GET', '/api/me');
      assert(me.status === 200, '小写确认被拒后当前会话数据被破坏');
    });

    await runCase('G-26 生产模式（state.hints=false）恢复成功提示隐藏快照绝对路径且保留恢复统计', async () => {
      const v = makeBackupVm({ hints: false });
      v.core.state.hints = false;
      await prepareRestoreCard(v);
      v.setVal('bk-confirm', 'RESTORE');
      v.el('bk-confirm').oninput();
      v.el('bk-restore').click();
      await waitFor(() => v.stats.restoreStatuses.length > 0 && (v.el('bk-info').textContent.includes('已恢复') || v.el('bk-info').textContent.includes('操作失败')), 12000, '真实恢复响应返回');
      assert(v.el('bk-info').textContent.includes('已恢复'), `恢复未成功: statuses=${JSON.stringify(v.stats.restoreStatuses)} info=${v.el('bk-info').textContent.slice(0, 200)}`);
      const lastRes = v.stats.restoreResponses[v.stats.restoreResponses.length - 1];
      const snapDir = lastRes && lastRes.snapshot && lastRes.snapshot.dir;
      assert(snapDir && path.isAbsolute(snapDir), `后端未返回快照绝对路径供对照: ${JSON.stringify(lastRes)}`);
      const infoHtml = v.el('bk-info').innerHTML;
      assert(!infoHtml.includes(snapDir), `生产模式提示泄露快照绝对路径: ${infoHtml}`);
      assert(!infoHtml.includes(dataDir), '生产模式提示泄露 DATA_DIR 绝对路径');
      assert(infoHtml.includes('已恢复'), '恢复统计文案丢失');
    });

    await runCase('G-26 提示模式（state.hints=true）恢复成功提示显示快照路径', async () => {
      // 上一次恢复轮换了密钥/会话，重新登录并导出新鲜备份包
      const login = await doLogin(adminPass);
      assert(login.status === 200 && login.body.token, '恢复后重新登录失败');
      adminToken = login.body.token;
      const exp2 = await serverCall('POST', '/api/backup/export', { passphrase: BK_PASS });
      assert(exp2.status === 200, `重新导出备份失败: ${exp2.status}`);
      const pkg2Text = JSON.stringify(exp2.body);

      const v = makeBackupVm({ hints: true });
      v.core.state.token = adminToken;
      v.core.state.hints = true;
      await flush(200);
      v.el('bk-file').files = [{ name: 'backup2.cfbackup', size: pkg2Text.length, text: async () => pkg2Text }];
      v.setVal('bk-rpass', BK_PASS);
      v.el('bk-inspect').click();
      await waitFor(() => v.el('bk-apply').style.display !== 'none', 10000, '第二次检查备份包');
      v.setVal('bk-confirm', 'RESTORE');
      v.el('bk-confirm').oninput();
      v.el('bk-restore').click();
      await waitFor(() => /已恢复|操作失败/.test(v.el('bk-info').textContent), 12000, '第二次真实恢复响应返回');
      assert(v.el('bk-info').textContent.includes('已恢复'), `第二次恢复未成功: ${v.el('bk-info').textContent.slice(0, 200)}`);
      const lastRes = v.stats.restoreResponses[v.stats.restoreResponses.length - 1];
      const snapDir = lastRes && lastRes.snapshot && lastRes.snapshot.dir;
      assert(snapDir && v.el('bk-info').innerHTML.includes(snapDir), `hints=true 时提示未显示快照路径: ${v.el('bk-info').innerHTML}`);
    });
  }
}

process.off('unhandledRejection', onUnhandled);
try {
  if (inst) {
    try { inst.server.closeAllConnections && inst.server.closeAllConnections(); } catch {}
    await Promise.race([inst.close(), sleep(3000)]);
  }
} catch { /* ignore */ }
if (stubs) { try { await stubs.close(); } catch { /* ignore */ } }
if (dataDir) { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } }

clearTimeout(watchdog);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
