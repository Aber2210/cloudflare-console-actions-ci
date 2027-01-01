// scripts/r6-dialogs-test.mjs — R6：域名范围弹窗 zoneIds 防丢（L1:b974de）与 askZones 有界并发保序（Q1-04）
// 零外部依赖：轻量 Mini DOM + vm.Script 直接执行磁盘真实 public/js/lib/dialogs.js（浏览器 ESM 单 import 转注入）。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIALOGS_FILE = path.join(ROOT, 'public/js/lib/dialogs.js');

const watchdog = setTimeout(() => {
  console.error('R6 dialogs HARD TIMEOUT');
  process.exit(3);
}, 90000);

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  PASS' : '  FAIL'} ${name}${ok ? '' : `  [${String(detail).slice(0, 400)}]`}`);
  if (ok) pass += 1; else fail += 1;
};
const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assert failed'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VOID_TAGS = new Set(['input', 'br', 'hr', 'meta', 'link', 'img']);
function decodeEnt(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function matchCompound(el, rawSel) {
  let sel = rawSel.trim();
  if (!sel || el.nodeType !== 1) return false;
  // :not(...) 简单支持
  const notMatch = /:not\(([^()]+)\)/.exec(sel);
  if (notMatch) {
    if (matchCompound(el, notMatch[1])) return false;
    sel = sel.replace(notMatch[0], '');
  }
  if (sel.includes(':checked')) {
    if (!el.checked) return false;
    sel = sel.replace(':checked', '');
  }
  const tagMatch = /^([a-zA-Z][\w-]*|\*)/.exec(sel);
  if (tagMatch) {
    if (tagMatch[1] !== '*' && el.tagName !== tagMatch[1].toUpperCase()) return false;
    sel = sel.slice(tagMatch[0].length);
  }
  const restRe = /([#.][\w-]+|\[[^\]]+\])/g;
  let m;
  while ((m = restRe.exec(sel))) {
    const tok = m[1];
    if (tok[0] === '#') { if (el.id !== tok.slice(1)) return false; }
    else if (tok[0] === '.') { if (!el.classList.contains(tok.slice(1))) return false; }
    else {
      const body = tok.slice(1, -1);
      const eq = body.indexOf('=');
      if (eq < 0) { if (el.getAttribute(body) === null) return false; }
      else {
        const k = body.slice(0, eq).trim();
        const v = body.slice(eq + 1).replace(/^['"]|['"]$/g, '');
        if (el.getAttribute(k) !== v) return false;
      }
    }
  }
  return true;
}

class MiniEl {
  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.nodeType = 1;
    this.tagName = String(tag || 'div').toUpperCase();
    this.attributes = {};
    this.childNodes = [];
    this.parentNode = null;
    this.className = '';
    this.id = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.onclick = null;
    this.oninput = null;
    this.onchange = null;
    this._listeners = {};
    this.classList = { contains: (c) => String(this.className).split(/\s+/).includes(c) };
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  setAttribute(k, v) {
    k = String(k).toLowerCase();
    const sv = String(v);
    this.attributes[k] = sv;
    if (k === 'id') this.id = sv;
    else if (k === 'class') this.className = sv;
    else if (k === 'value') this.value = sv;
    else if (k === 'type') this.type = sv;
    else if (k === 'name') this.name = sv;
  }
  getAttribute(k) { return this.attributes[String(k).toLowerCase()] ?? null; }
  appendChild(n) {
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  removeChild(n) {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(n) {
    let cur = n;
    while (cur) { if (cur === this) return true; cur = cur.parentNode; }
    return false;
  }
  focus() { this.ownerDocument.activeElement = this; }
  addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this._listeners[t] = (this._listeners[t] || []).filter((f) => f !== fn); }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    if (this['on' + ev.type]) this['on' + ev.type].call(this, ev);
    for (const f of (this._listeners[ev.type] || []).slice()) f.call(this, ev);
  }
  click() { if (typeof this.onclick === 'function') return this.onclick({ target: this }); return undefined; }
  get textContent() {
    return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
  }
  set textContent(v) {
    this.childNodes = [];
    if (v !== '' && v != null) {
      const t = { nodeType: 3, nodeValue: String(v), parentNode: this };
      t.textContent = t.nodeValue;
      this.childNodes.push(t);
    }
  }
  get innerHTML() { return ''; }
  set innerHTML(html) {
    this.childNodes = [];
    parseHtml(String(html), this, this.ownerDocument);
  }
  insertAdjacentHTML(pos, html) {
    if (pos !== 'beforeend') throw new Error(`unsupported insertAdjacentHTML pos: ${pos}`);
    parseHtml(String(html), this, this.ownerDocument);
  }
  querySelectorAll(sel) {
    const sels = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    const visit = (n) => {
      if (n.nodeType === 1) {
        if (sels.some((s) => matchCompound(n, s))) out.push(n);
        for (const c of n.childNodes) visit(c);
      }
    };
    for (const c of this.childNodes) visit(c);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function parseHtml(html, root, doc) {
  const stack = [root];
  const tokens = html.match(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g) || [];
  for (const tk of tokens) {
    if (tk.startsWith('<!--')) continue;
    if (tk.startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
    if (tk.startsWith('<')) {
      const tm = /^<([a-zA-Z][\w-]*)/.exec(tk);
      if (!tm) continue;
      const tag = tm[1];
      const el = new MiniEl(doc, tag);
      const attrPart = tk.slice(tm[0].length, tk.endsWith('/>') ? -2 : -1);
      const attrRe = /([a-zA-Z_:][\w:-]*)(?:="([^"]*)"|='([^']*)'|(?:\s|$))?/g;
      let am;
      while ((am = attrRe.exec(attrPart))) {
        if (!am[1]) continue;
        const val = am[2] !== undefined ? decodeEnt(am[2]) : (am[3] !== undefined ? decodeEnt(am[3]) : '');
        el.setAttribute(am[1], val);
        if (am[1].toLowerCase() === 'checked' && am[2] === undefined) el.checked = true;
        if (am[1].toLowerCase() === 'disabled' && am[2] === undefined) el.disabled = true;
      }
      stack[stack.length - 1].appendChild(el);
      const selfClose = tk.endsWith('/>') || VOID_TAGS.has(tag.toLowerCase());
      if (!selfClose) stack.push(el);
      continue;
    }
    const txt = decodeEnt(tk);
    if (txt) {
      const t = { nodeType: 3, nodeValue: txt, textContent: txt, parentNode: stack[stack.length - 1] };
      stack[stack.length - 1].childNodes.push(t);
    }
  }
}

function makeDoc() {
  const doc = {
    activeElement: null,
    _listeners: {},
    addEventListener(t, fn) { (doc._listeners[t] = doc._listeners[t] || []).push(fn); },
    removeEventListener(t, fn) { doc._listeners[t] = (doc._listeners[t] || []).filter((f) => f !== fn); },
    createElement(tag) { return new MiniEl(doc, tag); },
  };
  doc.documentElement = new MiniEl(doc, 'html');
  doc.body = new MiniEl(doc, 'body');
  doc.documentElement.appendChild(doc.body);
  doc.querySelectorAll = (sel) => doc.documentElement.querySelectorAll(sel);
  doc.querySelector = (sel) => doc.documentElement.querySelector(sel);
  return doc;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function loadDialogs({ apiMock, toastLog }) {
  const doc = makeDoc();
  let src = fs.readFileSync(DIALOGS_FILE, 'utf8');
  src = src.replace(/import\s*\{[\s\S]*?\}\s*from\s*'\.\/core-base\.js';/, '');
  src = src.replace(/export\s*\{([\s\S]*?)\};?\s*$/, 'globalThis.__out = { $1 };');
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    document: doc,
    esc,
    toast: (msg, isErr) => { toastLog.push({ msg, isErr }); },
    api: apiMock,
    cf: async () => ({}),
    state: {},
    applyWriteGuards: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: DIALOGS_FILE });
  return { exports: sandbox.__out, doc };
}

async function waitOverlay(doc, wantOpen = true) {
  for (let i = 0; i < 200; i++) {
    const ov = doc.querySelector('.modal-overlay');
    if (wantOpen && ov) return ov;
    if (!wantOpen && !ov) return null;
    await sleep(10);
  }
  throw new Error(wantOpen ? '弹窗未在预期时间内打开' : '弹窗未关闭');
}

function setListMode(ov) {
  const radios = ov.querySelectorAll('input[name=zmode]');
  for (const r of radios) r.checked = r.getAttribute('value') === 'list';
  const listRadio = radios.find((r) => r.getAttribute('value') === 'list');
  if (listRadio && typeof listRadio.onchange === 'function') listRadio.onchange({ target: listRadio });
}

function checkboxByValue(ov, id) {
  return ov.querySelectorAll('input[type=checkbox]').find((c) => c.value === id) || null;
}

const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(e));

try {
  // ===== 场景 A：保存保留未渲染（第 51 个之后/未加载凭据）的既有 zoneIds，并合并新勾选 =====
  {
    const accounts = Array.from({ length: 12 }, (_, i) => ({ id: `a${i + 1}`, name: `凭据${i + 1}` }));
    const zoneIds = ['zone-loaded-keep', 'zone-page2-hidden', 'zone-unloaded-cred'];
    const { exports: E, doc } = loadDialogs({
      toastLog: [],
      apiMock: async (url) => {
        if (url.startsWith('/cf/a1/zones')) {
          return { result: [{ id: 'zone-loaded-keep', name: 'keep.example' }, { id: 'zone-other', name: 'other.example' }] };
        }
        if (url.startsWith('/cf/a11/zones')) return { result: [{ id: 'zone-unloaded-cred', name: 'u11.example' }] };
        return { result: [] };
      },
    });
    const p = E.askZones({ title: '域名范围', accounts, zoneMode: 'list', zoneIds, zonePatterns: [] });
    const ov = await waitOverlay(doc);
    setListMode(ov);
    const extra = checkboxByValue(ov, 'zone-other');
    assert(extra, '场景 A 应渲染 zone-other 复选框');
    extra.checked = true;
    ov.querySelector('[data-zone-ok]').click();
    const res = await p;
    const got = new Set((res && res.zoneIds) || []);
    const allKept = zoneIds.every((z) => got.has(z)) && got.has('zone-other') && got.size === 4;
    check('L1:b974de 只补选可见勾选保存时保留未加载凭据与第 51+ 页既有 zoneIds 并合入新勾选',
      allKept, JSON.stringify(res && res.zoneIds));
  }

  // ===== 场景 B：用户明确取消勾选已渲染的旧 zone 必须移除，未渲染的仍保留 =====
  {
    const accounts = [{ id: 'a1', name: '凭据1' }];
    const { exports: E, doc } = loadDialogs({
      toastLog: [],
      apiMock: async () => ({ result: [{ id: 'zone-loaded-keep', name: 'keep.example' }] }),
    });
    const p = E.askZones({
      title: '域名范围', accounts, zoneMode: 'list',
      zoneIds: ['zone-loaded-keep', 'zone-page2-hidden'], zonePatterns: [],
    });
    const ov = await waitOverlay(doc);
    const cb = checkboxByValue(ov, 'zone-loaded-keep');
    assert(cb, '场景 B 应渲染已加载 zone');
    cb.checked = false; // 显式取消勾选
    ov.querySelector('[data-zone-ok]').click();
    const res = await p;
    const got = (res && res.zoneIds) || [];
    check('L1:b974de 显式取消勾选已渲染项生效，同时保留未渲染的既有 zoneIds',
      !got.includes('zone-loaded-keep') && got.includes('zone-page2-hidden') && got.length === 1,
      JSON.stringify(got));
  }

  // ===== 场景 C：加载其余凭据后取消其中旧授权勾选也生效，且仍保留未加载页授权 =====
  {
    const accounts = Array.from({ length: 12 }, (_, i) => ({ id: `a${i + 1}`, name: `凭据${i + 1}` }));
    const { exports: E, doc } = loadDialogs({
      toastLog: [],
      apiMock: async (url) => {
        if (url.startsWith('/cf/a11/zones')) return { result: [{ id: 'zone-unloaded-cred', name: 'u11.example' }] };
        return { result: [{ id: 'z-' + url.split('/')[2], name: 'n.example' }] };
      },
    });
    const p = E.askZones({
      title: '域名范围', accounts, zoneMode: 'list',
      zoneIds: ['zone-unloaded-cred', 'zone-page2-hidden'], zonePatterns: [],
    });
    const ov = await waitOverlay(doc);
    setListMode(ov);
    const moreBtn = ov.querySelector('#zone-load-more');
    assert(moreBtn, '应存在加载其余按钮');
    await moreBtn.onclick();
    const cb = checkboxByValue(ov, 'zone-unloaded-cred');
    assert(cb && cb.checked, '加载其余后 zone-unloaded-cred 应渲染且继承勾选');
    cb.checked = false;
    ov.querySelector('[data-zone-ok]').click();
    const res = await p;
    const got = (res && res.zoneIds) || [];
    check('L1:b974de 加载其余后显式取消该凭据旧域名被移除，未渲染页授权仍保留',
      !got.includes('zone-unloaded-cred') && got.includes('zone-page2-hidden'), JSON.stringify(got));
  }

  // ===== 场景 D（Q1-04）：首批与“加载其余”均为有界并发（2..5 之间，目标 4），且 groups 保序 =====
  {
    const N = 25;
    const accounts = Array.from({ length: N }, (_, i) => ({ id: `acc-${String(i).padStart(2, '0')}`, name: `账户名${String(i).padStart(2, '0')}` }));
    let inFlight = 0;
    let maxInitial = 0;
    let maxLazy = 0;
    let phase = 'initial';
    const { exports: E, doc } = loadDialogs({
      toastLog: [],
      apiMock: async (url) => {
        inFlight += 1;
        if (phase === 'initial') maxInitial = Math.max(maxInitial, inFlight);
        else maxLazy = Math.max(maxLazy, inFlight);
        try {
          await sleep(25);
          const aid = url.split('/')[2];
          const idx = Number(aid.split('-')[1]);
          return { result: [{ id: `zid-${aid}`, name: `d-${aid}.example` }], idx };
        } finally {
          inFlight -= 1;
        }
      },
    });
    const t0 = Date.now();
    const p = E.askZones({ title: '域名范围', accounts, zoneMode: 'list', zoneIds: [], zonePatterns: [] });
    const ov = await waitOverlay(doc);
    const initialMs = Date.now() - t0;
    phase = 'lazy';
    const moreBtn = ov.querySelector('#zone-load-more');
    assert(moreBtn, '场景 D 应有加载其余按钮');
    await moreBtn.onclick();
    ov.querySelector('[data-zone-cancel]').click();
    await p;

    // 按组标题读取 DOM 顺序（groupHtml 每个 group 以 class=dim 且文本为「账户名…」的标题 div 开头）
    const listBox = ov.querySelector('#zone-pick-list');
    const domGroupTitles = listBox.childNodes
      .filter((n) => n.nodeType === 1 && n.tagName === 'DIV' && n.classList.contains('dim')
        && n.textContent && n.textContent.startsWith('账户名'))
      .map((n) => n.textContent);
    const expectedTitles = accounts.map((a) => a.name);
    const orderOk = domGroupTitles.length === N && domGroupTitles.every((t, idx) => t === expectedTitles[idx]);
    check('Q1-04 首批 10 个凭据以并发 4（范围 2..5）加载而非串行 1',
      maxInitial >= 2 && maxInitial <= 5, `maxInitial=${maxInitial} initialMs=${initialMs}`);
    check('Q1-04 “加载其余”内层同样以并发 4（范围 2..5）加载而非逐个串行 await',
      maxLazy >= 2 && maxLazy <= 5, `maxLazy=${maxLazy}`);
    check('Q1-04 全部 groups 渲染顺序与输入 accounts 顺序完全一致', orderOk,
      `got=${domGroupTitles.length} first=${domGroupTitles.slice(0, 3).join(',')}`);
  }

  // ===== 场景 E：加载其余途中取消弹窗，迟到响应不抛 unhandledRejection、不改已移除 DOM =====
  {
    const accounts = Array.from({ length: 24 }, (_, i) => ({ id: `slow-${i}`, name: `慢账户${i}` }));
    const { exports: E, doc } = loadDialogs({
      toastLog: [],
      apiMock: async (url) => {
        await sleep(40);
        const aid = url.split('/')[2];
        return { result: [{ id: `z-${aid}`, name: `${aid}.example` }] };
      },
    });
    const p = E.askZones({ title: '域名范围', accounts, zoneMode: 'list', zoneIds: [], zonePatterns: [] });
    const ov = await waitOverlay(doc);
    const moreBtn = ov.querySelector('#zone-load-more');
    assert(moreBtn, '场景 E 应有加载其余按钮');
    const loadingPromise = moreBtn.onclick();
    await sleep(15);
    ov.querySelector('[data-zone-cancel]').click();
    await loadingPromise;
    await sleep(180);
    await waitOverlay(doc, false);
    const res = await p;
    check('Q1-04 加载途中关闭弹窗返回 null、无迟到 DOM 写入或 unhandledRejection',
      res === null && doc.querySelectorAll('.modal-overlay').length === 0 && unhandled.length === 0,
      JSON.stringify({ res, unhandled: unhandled.length }));
  }

  // ===== 场景 F：不同凭据分组列出同一个 zoneId 时，勾选其中一项、另一组同值未勾选不得把新选值误删（ui-check 实测坑） =====
  {
    const accounts = [{ id: 'a1', name: '凭据A' }, { id: 'a2', name: '凭据B' }];
    const { exports: E, doc } = loadDialogs({
      toastLog: [],
      apiMock: async (url) => {
        if (url.startsWith('/cf/a1/zones')) return { result: [{ id: 'zone-shared-1', name: 'shared1.example' }] };
        if (url.startsWith('/cf/a2/zones')) {
          return { result: [{ id: 'zone-shared-1', name: 'shared1-dup.example' }, { id: 'zone-b-other', name: 'b-other.example' }] };
        }
        return { result: [] };
      },
    });
    const p = E.askZones({ title: '域名范围', accounts, zoneMode: 'all', zoneIds: [], zonePatterns: [] });
    const ov = await waitOverlay(doc);
    setListMode(ov);
    const sharedBoxes = ov.querySelectorAll('input[type=checkbox]').filter((c) => c.value === 'zone-shared-1');
    assert(sharedBoxes.length === 2, `应有两个分组各渲染一个同值复选框，实得 ${sharedBoxes.length}`);
    sharedBoxes[0].checked = true; // 只勾第一组的同值项，第二组的保持未勾选
    ov.querySelector('[data-zone-ok]').click();
    const res = await p;
    const got = (res && res.zoneIds) || [];
    check('L1:b974de 跨凭据重复 zoneId 下勾选一组不被另一组未勾选误删（值集合口径去重）',
      got.length === 1 && got[0] === 'zone-shared-1', JSON.stringify(got));
  }
} catch (e) {
  check('测试主流程无未捕获异常', false, (e && e.stack) || String(e));
}

clearTimeout(watchdog);
console.log(`\nR6 dialogs summary: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
