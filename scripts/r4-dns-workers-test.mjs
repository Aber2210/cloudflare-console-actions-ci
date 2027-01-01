// R4-A 自测：DNS 导入竞态/部分失败反馈 + dns-tools CSV/BIND 往返/公式前缀 + Workers 路由世代与 Cron 基线保护
// 纯 Node 本地运行：node:vm 加载磁盘上的真实 ESM 视图代码 + createRequire 加载真实 UMD dns-tools.js，不访问网络/外部端口。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');

// vm.SourceTextModule 在 Node 22 需要 --experimental-vm-modules：缺少该标志时用子进程重入自身，stdout/stderr 直接透传给 tee。
if (!vm.SourceTextModule && !process.env.R4_A_VM_CHILD) {
  const r = spawnSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', SELF, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, R4_A_VM_CHILD: '1' },
  });
  process.exit(r.status === null ? 1 : r.status);
}

const watchdog = setTimeout(() => {
  console.error('R4-A HARD TIMEOUT');
  process.exit(3);
}, 60000);

const require = createRequire(import.meta.url);
const DNSTools = require(path.join(ROOT, 'public/js/dns-tools.js'));

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error(`${msg || '不相等'}: 实际=${sa} 期望=${sb}`);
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

// 独立的 RFC4180 解析器：仅用于直接检查 toCsv 输出的原始单元格（不依赖被测 DNSTools.parseCsv）
function readCsvCellsRaw(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQ = false;
      else field += c;
    } else if (c === '"' && field === '') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// VM DOM / 模块沙箱桩：参考 TPIR seat-b verify-core 的 SyntheticModule + SourceTextModule 装载方式
async function makeVmHarness() {
  const timers = [];
  const toasts = [];
  const cfCalls = [];
  const elements = new Map();
  const infoBtns = [];
  let viewSetCount = 0;
  let cfHandler = async () => ({ result: {} });
  let confirmResult = true;

  const makeEl = (id = '') => {
    let delCacheHtml = null, delCacheBtns = [];
    const el = {
      id,
      value: '',
      innerHTML: '',
      textContent: '',
      disabled: false,
      checked: false,
      style: {},
      dataset: {},
      _listeners: {},
      classList: { add() {}, remove() {}, contains() { return false; } },
      setAttribute() {},
      removeAttribute() {},
      getAttribute() { return null; },
      scrollIntoView() {},
      click() { return typeof el.onclick === 'function' ? el.onclick({ target: el }) : undefined; },
      addEventListener(type, fn) { (el._listeners[type] || (el._listeners[type] = [])).push(fn); },
      removeEventListener() {},
      dispatchEvent(ev) {
        const onFn = el[`on${ev.type}`];
        if (typeof onFn === 'function') onFn.call(el, ev);
        for (const fn of (el._listeners[ev.type] || [])) fn.call(el, ev);
      },
      querySelectorAll(sel) {
        if (sel === '[data-r-del]') {
          if (delCacheHtml === el.innerHTML) return delCacheBtns;
          const out = [];
          const re = /data-r-del="([^"]+)"\s+data-r-pattern="([^"]*)"/g;
          let m;
          while ((m = re.exec(el.innerHTML))) {
            const b = makeEl('button');
            b.dataset.rDel = m[1];
            b.dataset.rPattern = m[2];
            out.push(b);
          }
          delCacheHtml = el.innerHTML; delCacheBtns = out;
          return out;
        }
        return [];
      },
      querySelector() { return null; },
    };
    return el;
  };

  const documentMock = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    querySelectorAll(sel) {
      if (sel === '[data-w-info]') return infoBtns;
      return [];
    },
    querySelector() { return null; },
    createElement(tag) { return makeEl(tag); },
  };

  const coreExports = {
    state: { accountId: 'acc1', zoneId: '' },
    esc: (s) => String(s ?? ''),
    fmtTime: (s) => String(s || ''),
    toast: (msg, isErr) => { toasts.push({ msg: String(msg), isErr: !!isErr }); },
    api: async () => ({}),
    cf: (...args) => { cfCalls.push(args); return cfHandler(...args); },
    accPath: () => '/accounts/acc1',
    pickAccount: () => ({ id: 'acc1' }),
    loadZonePicker: async () => ({ zones: [], truncated: false, missing: false }),
    ZONE_PICKER_MISSING: 'missing',
    zonePickerHint: () => '',
    emptyState: () => '<div class="dim">empty</div>',
    loadingState: (s) => `<i>${s || 'loading'}</i>`,
    errorBox: (e) => `<div class="error-box">操作失败：${e && e.message ? e.message : String(e)}</div>`,
    confirmDanger: async (opts) => {
      if (typeof confirmResult === 'function') return confirmResult(opts);
      return confirmResult;
    },
    askText: async () => null,
    applyWriteGuards: () => 0,
  };
  const shellExports = {
    layout: () => {},
    setView: () => { viewSetCount += 1; },
    epoch: 1,
    bindRetry: () => {},
  };
  const batchExports = { bindSelection: () => ({ items: () => [], picks: () => [], wire: () => {} }) };

  const context = vm.createContext({
    console,
    document: documentMock,
    DNSTools,
    setTimeout: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t && typeof t === 'object') t.cancelled = true; },
    setImmediate,
    clearImmediate,
    Promise,
    URL,
  });

  const synthetic = (spec, obj) => new vm.SyntheticModule(Object.keys(obj), function () {
    for (const [k, v] of Object.entries(obj)) this.setExport(k, v);
  }, { context, identifier: spec });
  const coreMod = synthetic('core', coreExports);
  const shellMod = synthetic('shell', shellExports);
  const batchMod = synthetic('batch', batchExports);

  async function loadView(rel, extraExports) {
    const full = path.join(ROOT, rel);
    const code = fs.readFileSync(full, 'utf8') + `\nexport { ${extraExports.join(', ')} };\n`;
    const mod = new vm.SourceTextModule(code, { context, identifier: pathToFileURL(full).href });
    await mod.link(async (spec) => {
      if (spec === '../core.js') return coreMod;
      if (spec === '../shell.js') return shellMod;
      if (spec === '../batch.js') return batchMod;
      throw new Error('unexpected import ' + spec);
    });
    await mod.evaluate();
    return mod.namespace;
  }

  async function flushTimers() {
    for (const t of timers.slice()) {
      if (!t.cancelled) { t.cancelled = true; await t.fn(); }
    }
  }

  const dnsMod = await loadView('public/js/views/dns.js', ['bindDnsImportActions']);
  const workersMod = await loadView('public/js/views/workers.js', ['bindWorkerRoutes', 'bindWorkerListActions']);

  return {
    document: documentMock,
    makeEl,
    elements,
    infoBtns,
    timers,
    toasts,
    cfCalls,
    dnsMod,
    workersMod,
    get viewSetCount() { return viewSetCount; },
    setCf(fn) { cfHandler = fn; },
    setConfirm(v) { confirmResult = v; },
    flushTimers,
  };
}

const zid9 = '9'.repeat(32);

// ---------------- 基线（m01 第 8 节关键断言，改前应为绿） ----------------
await test('基线 m01 BIND 解析与往返', () => {
  const bindText = 'www 300 IN A 1.2.3.4\n@ 300 IN MX 10 mail.example.com.\nmail IN TXT "v=spf1 -all"';
  const pb = DNSTools.parseBind(bindText, 'example.com');
  assert(pb.records.length === 3, JSON.stringify(pb.errors));
  assert(pb.records[0].name === 'www.example.com' && pb.records[1].name === 'example.com');
  assert(pb.records[1].priority === 10 && pb.records[1].content === 'mail.example.com.');
  assert(pb.records[2].content === 'v=spf1 -all');
  const rt = DNSTools.parseBind(DNSTools.toBind(pb.records, 'example.com'), 'example.com');
  assert(rt.records.length === 3 && rt.records[2].content === 'v=spf1 -all' && rt.records[1].priority === 10);
});

await test('基线 m01 CSV 解析、表头、空名称拒绝与 @ 映射', () => {
  const csvText = 'type,name,content,ttl,proxied,priority\nA,www,1.1.1.1,300,true,\nMX,@,mail.example.com,1,false,10';
  const pc = DNSTools.parseCsv(csvText, 'example.com');
  assert(pc.records.length === 2 && pc.records[0].proxied === true && pc.records[1].priority === 10);
  assert(DNSTools.toCsv(pc.records).startsWith('type,name,content'));
  const pcBlank = DNSTools.parseCsv('type,name,content\nA,,1.2.3.4\nA,  ,1.2.3.5\n', 'example.com');
  assert(pcBlank.records.length === 0 && pcBlank.errors.length === 2 && pcBlank.errors.every((e) => /名称/.test(e)), JSON.stringify(pcBlank));
  const pcAt = DNSTools.parseCsv('type,name,content\nA,@,1.2.3.4\n', 'example.com');
  assert(pcAt.records.length === 1 && pcAt.records[0].name === 'example.com' && pcAt.errors.length === 0);
});

await test('基线 m01 BIND 引号内 ; 与 // 保留、引号外注释剥离、未知类型报错', () => {
  const pb = DNSTools.parseBind([
    'a IN TXT "v=spf1 ~all; -all ; still"',
    'b IN TXT "foo//bar"',
    'c IN TXT "say \\"hi;there\\""',
    'd 300 IN A 1.2.3.4  ; trailing comment',
    'e 300 IN TXT "ok" // tail comment',
  ].join('\n'), 'example.com');
  assert(pb.records.length === 5, JSON.stringify(pb.errors));
  assert(pb.records[0].content === 'v=spf1 ~all; -all ; still');
  assert(pb.records[1].content === 'foo//bar');
  assert(pb.records[2].content === 'say "hi;there"');
  assert(pb.records[3].content === '1.2.3.4' && pb.records[3].name === 'd.example.com');
  assert(pb.records[4].content === 'ok');
  assert(DNSTools.parseBind('x IN FOO bar', 'example.com').errors.length === 1);
});

// ---------------- 1. B-02 / R1-B-02 预览缓存失效 ----------------
await test('B-02 预览后修改 textarea 并触发 input，导入提交当前文本 B（2.2.2.2）', async () => {
  const h = await makeVmHarness();
  const posted = [];
  h.setCf(async (method, p, body) => {
    if (method === 'POST' && String(p).includes('/dns_records/batch')) {
      posted.push(...body.posts);
      return { result: { posts: body.posts.map((x, i) => ({ ...x, id: 'r' + i })) } };
    }
    if (method === 'GET') return { result: [], result_info: {} };
    return { result: {} };
  });
  h.dnsMod.bindDnsImportActions({ zoneId: zid9, ctx: { e: 1 }, zone: { name: 'example.com' } });
  const ta = h.document.getElementById('d-import');
  ta.value = 'www 300 IN A 1.1.1.1\n';
  await h.document.getElementById('d-preview').onclick();
  ta.value = 'api 300 IN A 2.2.2.2\n';
  ta.dispatchEvent({ type: 'input', target: ta });
  await h.document.getElementById('d-import-run').onclick();
  const contents = posted.map((x) => x.content);
  assert(contents.includes('2.2.2.2') && !contents.includes('1.1.1.1'), `提交内容=${JSON.stringify(contents)}`);
});

await test('B-02 预览后未触发 input 直接改 value（双保险），导入仍提交当前文本 B', async () => {
  const h = await makeVmHarness();
  const posted = [];
  h.setCf(async (method, p, body) => {
    if (method === 'POST' && String(p).includes('/dns_records/batch')) {
      posted.push(...body.posts);
      return { result: { posts: body.posts.map((x, i) => ({ ...x, id: 'r' + i })) } };
    }
    if (method === 'GET') return { result: [], result_info: {} };
    return { result: {} };
  });
  h.dnsMod.bindDnsImportActions({ zoneId: zid9, ctx: { e: 1 }, zone: { name: 'example.com' } });
  const ta = h.document.getElementById('d-import');
  ta.value = 'www 300 IN A 1.1.1.1\n';
  h.document.getElementById('d-preview').onclick();
  ta.value = 'api 300 IN A 2.2.2.2\n';
  await h.document.getElementById('d-import-run').onclick();
  const contents = posted.map((x) => x.content);
  assert(contents.includes('2.2.2.2') && !contents.includes('1.1.1.1'), `提交内容=${JSON.stringify(contents)}`);
});

// ---------------- 2. B-10 / R1-B-10 部分失败反馈 ----------------
await test('B-10 部分未生效：发错误提示且不安排/执行 1200ms 重绘清屏，失败明细常驻', async () => {
  const h = await makeVmHarness();
  h.setCf(async (method, p, body) => {
    if (method === 'POST' && String(p).includes('/dns_records/batch')) {
      return { result: { posts: [{ ...body.posts[0], id: 'only-one' }] } };
    }
    if (method === 'GET') {
      if (String(p).endsWith('/dnssec')) return { result: { status: 'disabled' } };
      if (String(p).includes('/dns_records')) return { result: [], result_info: {} };
      return { result: { name: 'example.com' } };
    }
    return { result: {} };
  });
  h.dnsMod.bindDnsImportActions({ zoneId: zid9, ctx: { e: 1 }, zone: { name: 'example.com' } });
  h.document.getElementById('d-import').value = 'a 300 IN A 1.1.1.1\nb 300 IN A 2.2.2.2\n';
  h.document.getElementById('d-preview').onclick();
  await h.document.getElementById('d-import-run').onclick();
  const impOut = h.document.getElementById('d-import-out');
  const banner = impOut.innerHTML;
  assert(banner.includes('失败 1 条'), `banner 未含失败 1 条: ${banner}`);
  const hasErrToast = h.toasts.some((t) => t.isErr === true);
  const hasPlainOkToast = h.toasts.some((t) => t.isErr === false && /已导入 1 条记录/.test(t.msg));
  const viewBefore = h.viewSetCount;
  const reloadTimers = h.timers.filter((t) => t.ms === 1200 && !t.cancelled);
  await h.flushTimers();
  assert(hasErrToast, `缺少 isErr=true 的失败/警告 toast，实际 toasts=${JSON.stringify(h.toasts)}`);
  assert(!hasPlainOkToast, `部分失败不应发普通成功 toast: ${JSON.stringify(h.toasts)}`);
  assert(reloadTimers.length === 0, '部分失败不应注册 1200ms 整页重绘定时器');
  assert(h.viewSetCount === viewBefore, 'flush 1200ms 定时器后视图被重绘覆盖');
  assert(impOut.innerHTML === banner && impOut.innerHTML.includes('上游未返回该记录'), '失败明细未保持可见');
});

await test('B-10 对照：全部导入成功保留成功 toast 与 1200ms 正常刷新', async () => {
  const h = await makeVmHarness();
  h.setCf(async (method, p, body) => {
    if (method === 'POST' && String(p).includes('/dns_records/batch')) {
      return { result: { posts: body.posts.map((x, i) => ({ ...x, id: 'r' + i })) } };
    }
    if (method === 'GET') {
      if (String(p).endsWith('/dnssec')) return { result: { status: 'disabled' } };
      if (String(p).includes('/dns_records')) return { result: [], result_info: {} };
      return { result: { name: 'example.com' } };
    }
    return { result: {} };
  });
  h.dnsMod.bindDnsImportActions({ zoneId: zid9, ctx: { e: 1 }, zone: { name: 'example.com' } });
  h.document.getElementById('d-import').value = 'a 300 IN A 1.1.1.1\n';
  h.document.getElementById('d-preview').onclick();
  await h.document.getElementById('d-import-run').onclick();
  assert(h.toasts.some((t) => !t.isErr && /已导入 1 条记录/.test(t.msg)), `全成功 toast 异常: ${JSON.stringify(h.toasts)}`);
  assert(h.document.getElementById('d-import-out').innerHTML.includes('成功 <b>1</b> 条'));
  assert(h.timers.some((t) => t.ms === 1200), '全成功应保留 1200ms 刷新定时器');
  await h.flushTimers();
  assert(h.viewSetCount > 0, '全成功 1200ms 后应触发 viewDns 刷新');
});

// ---------------- 3. G-04 CSV RFC4180 多行/引号/逗号 ----------------
await test('G-04 CSV 含换行、逗号、双引号 TXT 导出再导入完全相等', () => {
  const orig = [{ type: 'TXT', name: 'example.com', content: 'line1\nline2, "quoted" end', ttl: 300, proxied: false }];
  const csv = DNSTools.toCsv(orig);
  const back = DNSTools.parseCsv(csv, 'example.com');
  eq(back.errors, [], '不应有解析错误');
  assert(back.records.length === 1, `records.length=${back.records.length} csv=${csv}`);
  assert(back.records[0].content === orig[0].content, `content 漂移: ${JSON.stringify(back.records[0].content)}`);
  assert(back.records[0].name === 'example.com' && back.records[0].ttl === 300, 'name/ttl 不一致');
});

await test('G-04 CSV 含 CRLF、连续引号及多条记录混合往返一致', () => {
  const orig = [
    { type: 'TXT', name: 'a.example.com', content: 'alpha\r\nbeta, "q""double" \\ tail', ttl: 1, proxied: false },
    { type: 'A', name: 'www.example.com', content: '1.1.1.1', ttl: 300, proxied: true },
  ];
  const back = DNSTools.parseCsv(DNSTools.toCsv(orig), 'example.com');
  eq(back.errors, [], '不应有解析错误');
  assert(back.records.length === 2, `records.length=${back.records.length}`);
  assert(back.records[0].content === orig[0].content, `CRLF 内容漂移: ${JSON.stringify(back.records[0].content)}`);
  assert(back.records[1].content === '1.1.1.1' && back.records[1].proxied === true, '第二条记录错位');
});

// ---------------- 4. G-05 BIND 转义与 priority=0 ----------------
await test('G-05 BIND TXT 引号/反斜杠组合往返逐一完全相等', () => {
  const vectors = ['a"b', 'a\\b', 'a\\"b', 'a\\\\"b', 'trailing\\', 'say "hi;there"', 'v=spf1 ~all; -all ; still'];
  for (const content of vectors) {
    const bind = DNSTools.toBind([{ type: 'TXT', name: 'example.com', content, ttl: 300 }], 'example.com');
    const back = DNSTools.parseBind(bind, 'example.com');
    assert(back.errors.length === 0 && back.records.length === 1, `解析失败 content=${content}: ${JSON.stringify(back)}`);
    assert(back.records[0].content === content, `往返漂移 input=${JSON.stringify(content)} -> bind=${JSON.stringify(bind)} -> out=${JSON.stringify(back.records[0].content)}`);
  }
});

await test('MX priority=0 在 BIND 与 CSV 往返后保留数字 0', () => {
  const recs = [{ type: 'MX', name: 'example.com', content: 'mail.example.com.', ttl: 300, priority: 0 }];
  const bBack = DNSTools.parseBind(DNSTools.toBind(recs, 'example.com'), 'example.com');
  assert(bBack.records.length === 1 && bBack.records[0].priority === 0, `BIND priority 丢失: ${JSON.stringify(bBack)}`);
  const cBack = DNSTools.parseCsv(DNSTools.toCsv(recs), 'example.com');
  assert(cBack.records.length === 1 && cBack.records[0].priority === 0, `CSV priority 丢失: ${JSON.stringify(cBack)}`);
});

// ---------------- 5. G-16 CSV 公式前缀防护与往返 ----------------
await test('G-16 toCsv 对 = + - @ \\t \\r 开头单元格统一加单引号保护', () => {
  const triggers = ['=1+1', '=HYPERLINK("http://x")', '+cmd', '-all', '@foo', '\t=x', '\r=1'];
  const recs = triggers.map((content) => ({ type: 'TXT', name: 'example.com', content, ttl: 1, proxied: false }));
  const csv = DNSTools.toCsv(recs);
  const rows = readCsvCellsRaw(csv);
  assert(rows.length === triggers.length + 1, `CSV 物理行数异常: ${rows.length}`);
  for (let i = 0; i < triggers.length; i++) {
    const cell = rows[i + 1][2];
    assert(typeof cell === 'string' && cell.startsWith("'") && cell[1] === triggers[i][0],
      `content=${JSON.stringify(triggers[i])} 的导出单元格未以 ' 保护: ${JSON.stringify(cell)} (行=${JSON.stringify(rows[i + 1])})`);
  }
  const mxCsv = DNSTools.toCsv([{ type: 'MX', name: '@', content: 'mail.example.com', ttl: 1, priority: 0 }]);
  const mxRows = readCsvCellsRaw(mxCsv);
  assert(mxRows[1][1].startsWith("'@"), `name='@' 导出未带保护前缀: ${JSON.stringify(mxRows[1])}`);
});

await test('G-16 parseCsv 去除保护前缀还原原值，@ 名称还原并映射根域名', () => {
  const triggers = ['=1+1', '=HYPERLINK("http://x")', '+cmd', '-all', '@foo', '\t=x'];
  for (const content of triggers) {
    const back = DNSTools.parseCsv(DNSTools.toCsv([{ type: 'TXT', name: 'example.com', content, ttl: 1, proxied: false }]), 'example.com');
    assert(back.errors.length === 0 && back.records.length === 1, `解析错误: ${JSON.stringify(back)}`);
    assert(back.records[0].content === content, `公式前缀未无损还原: in=${JSON.stringify(content)} out=${JSON.stringify(back.records[0].content)}`);
  }
  const mxBack = DNSTools.parseCsv(DNSTools.toCsv([{ type: 'MX', name: '@', content: 'mail.example.com', ttl: 1, priority: 0 }]), 'example.com');
  assert(mxBack.records.length === 1 && mxBack.records[0].name === 'example.com' && mxBack.records[0].priority === 0,
    `@ 名称还原异常: ${JSON.stringify(mxBack)}`);
});

// ---------------- 6. B-03 Workers 路由世代竞态 ----------------
await test('B-03 切换 z1→z2，z2 先返回 z1 晚到不覆盖 z2 路由且事件闭包用 z2', async () => {
  const h = await makeVmHarness();
  let resolveZ1, resolveZ2;
  const pZ1 = new Promise((r) => { resolveZ1 = r; });
  const pZ2 = new Promise((r) => { resolveZ2 = r; });
  h.setCf(async (method, p) => {
    if (method === 'GET' && p === '/zones/zone111/workers/routes') return pZ1;
    if (method === 'GET' && p === '/zones/zone222/workers/routes') return pZ2;
    return { result: {} };
  });
  const zoneSel = h.document.getElementById('w-zone');
  zoneSel.value = 'zone111';
  const routesBox = h.makeEl('routes-box');
  h.workersMod.bindWorkerRoutes({
    routesBox,
    zones: [{ id: 'zone111', name: 'one.example' }, { id: 'zone222', name: 'two.example' }],
    scripts: [{ id: 's1' }],
  });
  const run1 = zoneSel.onchange();
  zoneSel.value = 'zone222';
  const run2 = zoneSel.onchange();
  resolveZ2({ result: [{ id: 'r2', pattern: 'route-z2.example/*', script: 's1' }] });
  await run2;
  resolveZ1({ result: [{ id: 'r1', pattern: 'route-z1.example/*', script: 's1' }] });
  await run1;
  assert(routesBox.innerHTML.includes('route-z2') && !routesBox.innerHTML.includes('route-z1'),
    `最终路由表包含错误域名内容: ${routesBox.innerHTML}`);

  // 点击渲染出的删除按钮，确认 DELETE 发往 zone222
  const dels = routesBox.querySelectorAll('[data-r-del]');
  assert(dels.length === 1, `删除按钮数=${dels.length}`);
  h.setConfirm(true);
  await dels[0].onclick();
  const delCalls = h.cfCalls.filter(([m]) => m === 'DELETE');
  assert(delCalls.length === 1 && delCalls[0][1] === '/zones/zone222/workers/routes/r2',
    `删除事件闭包域名错误: ${JSON.stringify(delCalls)}`);
});

await test('B-03 过期域名的失败响应不覆盖当前已加载路由', async () => {
  const h = await makeVmHarness();
  let rejectZ1;
  const pZ1 = new Promise((_, rej) => { rejectZ1 = rej; });
  h.setCf(async (method, p) => {
    if (method === 'GET' && p === '/zones/zone111/workers/routes') return pZ1;
    if (method === 'GET' && p === '/zones/zone222/workers/routes') {
      return { result: [{ id: 'r2', pattern: 'route-z2.example/*', script: 's1' }] };
    }
    return { result: {} };
  });
  const zoneSel = h.document.getElementById('w-zone');
  const routesBox = h.makeEl('routes-box');
  h.workersMod.bindWorkerRoutes({
    routesBox,
    zones: [{ id: 'zone111', name: 'one.example' }, { id: 'zone222', name: 'two.example' }],
    scripts: [{ id: 's1' }],
  });
  zoneSel.value = 'zone111';
  const run1 = zoneSel.onchange();
  zoneSel.value = 'zone222';
  await zoneSel.onchange();
  rejectZ1(new Error('z1 boom'));
  await run1;
  assert(routesBox.innerHTML.includes('route-z2') && !routesBox.innerHTML.includes('z1 boom'),
    `过期失败覆盖了新路由: ${routesBox.innerHTML}`);
});

// ---------------- 7. Workers schedules 读取失败防覆盖 Cron ----------------
function setupWorkerInfoVm(h, schedulesImpl, secretsImpl) {
  const editor = h.makeEl('w-editor');
  const infoBtn = h.makeEl('w-info-s1');
  infoBtn.dataset.wInfo = 's1';
  h.infoBtns.push(infoBtn);
  const putBodies = [];
  h.setCf(async (method, p, body) => {
    if (method === 'PUT') { putBodies.push({ p, body }); return { result: {} }; }
    if (String(p).endsWith('/settings')) return { result: { bindings: [], compatibility_date: '2024-01-01' } };
    if (String(p).endsWith('/secrets')) return secretsImpl();
    if (String(p).endsWith('/schedules')) return schedulesImpl();
    if (String(p).endsWith('/versions')) return { result: { items: [] } };
    if (String(p).endsWith('/deployments')) return { result: null };
    return { result: {} };
  });
  h.workersMod.bindWorkerListActions({ acc: '/accounts/acc1', ctx: { e: 1 }, editor });
  return { editor, infoBtn, putBodies };
}

await test('Workers schedules 读取失败提示读取失败且保存 Cron 拒绝发 PUT', async () => {
  const h = await makeVmHarness();
  const { editor, infoBtn, putBodies } = setupWorkerInfoVm(
    h,
    () => Promise.reject(new Error('schedules upstream 503')),
    () => ({ result: [{ name: 'KEEP_SECRET' }] }),
  );
  await infoBtn.onclick();
  assert(editor.innerHTML.includes('读取失败') && !editor.innerHTML.includes('未配置 Cron 触发器'),
    `schedules 失败被显示为空态: ${editor.innerHTML}`);
  h.document.getElementById('w-crons').onclick();
  assert(typeof h.document.getElementById('cron-save').onclick === 'function', '未进入 Cron 编辑视图');
  h.document.getElementById('cron-list').value = '';
  await h.document.getElementById('cron-save').onclick();
  assert(putBodies.length === 0, `schedules 读取失败后仍发出了覆盖 PUT: ${JSON.stringify(putBodies)}`);
  assert(h.document.getElementById('cron-msg').innerHTML.includes('失败') || h.toasts.some((t) => t.isErr),
    '拒绝保存时未给出明确错误提示');
});

await test('Workers secrets 读取失败不显示「未设置任何 Secret」', async () => {
  const h = await makeVmHarness();
  const { editor, infoBtn } = setupWorkerInfoVm(
    h,
    () => ({ result: { schedules: [] } }),
    () => Promise.reject(new Error('secrets forbidden')),
  );
  await infoBtn.onclick();
  assert(!editor.innerHTML.includes('未设置任何 Secret') && editor.innerHTML.includes('读取失败'),
    `secrets 失败误导为空态: ${editor.innerHTML}`);
});

await test('Workers schedules 正常读取基线时 Cron 保存照常 PUT', async () => {
  const h = await makeVmHarness();
  const { editor, infoBtn, putBodies } = setupWorkerInfoVm(
    h,
    () => ({ result: { schedules: [{ cron: '*/5 * * * *' }, { cron: '0 0 * * *' }] } }),
    () => ({ result: [] }),
  );
  await infoBtn.onclick();
  assert(editor.innerHTML.includes('*/5 * * * *') && editor.innerHTML.includes('0 0 * * *'), '正常 Cron 未渲染');
  h.document.getElementById('w-crons').onclick();
  h.document.getElementById('cron-list').value = '*/5 * * * *\n15 3 * * *';
  await h.document.getElementById('cron-save').onclick();
  assert(putBodies.length === 1 && putBodies[0].p.endsWith('/schedules'), `正常保存未发 PUT: ${JSON.stringify(putBodies)}`);
  const sent = (putBodies[0].body.schedules || []).map((x) => x.cron);
  eq(sent, ['*/5 * * * *', '15 3 * * *'], 'PUT 提交的 Cron 列表不正确');
});

clearTimeout(watchdog);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
