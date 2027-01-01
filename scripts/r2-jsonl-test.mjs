// scripts/r2-jsonl-test.mjs — R2-A 审计 JSONL 修复定向测试（A-04 / G-12 / B-08 / Q1-02 + 缓存回归）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const watchdog = setTimeout(() => { console.error('R2-A HARD TIMEOUT'); process.exit(3); }, 90000);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE = path.join(ROOT, 'server', 'store.js');
const JSONL_MOD = path.join(ROOT, 'server', 'store', 'jsonl.js');
const AUDIT_MOD = path.join(ROOT, 'server', 'store', 'audit.js');

let pass = 0;
let fail = 0;
const tmpDirs = [];

const check = (name, ok, extra = '') => {
  console.log(`${ok ? '  PASS' : '  FAIL'} ${name}${extra !== '' ? `  [${extra}]` : ''}`);
  if (ok) pass += 1;
  else fail += 1;
};

function runChild(src, envExtra = {}, tag = 't') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cf-r2a-${tag}-`));
  tmpDirs.push(dir);
  const r = spawnSync(process.execPath, ['-e', src], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dir, ...envExtra },
    encoding: 'utf8',
    timeout: 45000,
  });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('RESULT=')).pop();
  let data = null;
  try { data = line ? JSON.parse(line.slice(7)) : null; } catch { /* 解析失败在下面报告 */ }
  return { dir, status: r.status, signal: r.signal, data, stderr: r.stderr || '', stdout: r.stdout || '' };
}

function reportFatal(label, r) {
  if (r.data && !r.data.fatal) return true;
  check(`${label}：子进程正常返回结构化结果`, false,
    (r.data && r.data.fatal) || r.error?.message || `status=${r.status} ${r.stderr.slice(-400)}`);
  return false;
}

// 生成真实带 p/h 哈希链的审计分片（audit.1 最新、编号越大越旧），并记录各分片首条 mark
const GROW_SHARDS_SRC = `
  function shardPath(n) { return path.join(dir, 'audit.' + n + '.jsonl'); }
  function shardExists(n) { return fs.existsSync(shardPath(n)); }
  let i = 0;
  for (; i < 200; i++) {
    store.audit({ action: 'fill', mark: 'mark-' + i, ok: true, pad: 'x'.repeat(450) });
    if (shardExists(5)) { i += 1; store.audit({ action: 'after-5', mark: 'mark-' + i, ok: true, pad: 'x'.repeat(450) }); break; }
  }
  const files = [path.join(dir, 'audit.jsonl')];
  for (let n = 1; n <= 5; n++) if (shardExists(n)) files.push(shardPath(n));
  const shardLines = (p) => fs.readFileSync(p, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l));
  const totalLines = files.reduce((s, f) => s + shardLines(f).length, 0);
  const s3 = shardLines(shardPath(3));
  return { shardsReady: shardExists(1) && shardExists(2) && shardExists(3) && shardExists(4) && shardExists(5), extra6: shardExists(6), totalLines, markerS3: s3[0] && s3[0].mark, markerActions: [...new Set(s3.map((e) => e.action))] };
`;

const buildSrc = (body) => `
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = process.env.DATA_DIR;
  const store = require(${JSON.stringify(STORE)});
  const jsonl = require(${JSON.stringify(JSONL_MOD)});
  try {
    (function () {
      ${body}
    })();
  } catch (e) {
    console.log('RESULT=' + JSON.stringify({ fatal: (e && e.stack) || String(e) }));
  }
`;

try {
  // ===== 1. A-04 基线 + 单独删 audit.1（TF-04 原始复现场景） =====
  {
    const base = runChild(buildSrc(`
      const g = (() => { ${GROW_SHARDS_SRC} })();
      const v = store.verifyAuditChain();
      const q = store.queryAudit({ limit: 1000 });
      console.log('RESULT=' + JSON.stringify({ g, verifyOk: v.ok, broken: v.shards.map((s) => s.brokenAt), verifyGap: v.shardGap === true, qGap: q.shardGap === true, scanned: q.scanned }));
    `), { AUDIT_MAX_MB: '0.004', AUDIT_KEEP: '5' }, 'a04-base');
    if (reportFatal('A-04 基线', base)) {
      const d = base.data;
      check('A-04 基线生成 5 个轮转分片且不产生第 6 片', d.g.shardsReady && !d.g.extra6, JSON.stringify(d.g));
      check('A-04 基线完整链 verify.ok===true 且不误报断档', d.verifyOk === true && d.broken.every((b) => b === null) && !d.verifyGap && !d.qGap);
      check('A-04 基线检索覆盖活跃文件与全部分片', d.scanned === d.g.totalLines, `scanned=${d.scanned} total=${d.g.totalLines}`);
    }

    const endDel = runChild(buildSrc(`
      const g = (() => { ${GROW_SHARDS_SRC} })();
      fs.rmSync(path.join(dir, 'audit.1.jsonl'));
      const v = store.verifyAuditChain();
      const q = store.queryAudit({ limit: 1000 });
      const q2 = store.queryAudit({ limit: 1000 });
      const marks = q.entries.map((e) => e.mark);
      console.log('RESULT=' + JSON.stringify({
        ok: v.ok, missing: v.missingShards, reason: v.reason, shardGap: q.shardGap, qMissing: q.missingShards,
        hasLater: marks.includes(${JSON.stringify('x')}) || marks.includes(g.markerS3), scanned: q.scanned,
        repeatSame: JSON.stringify(q) === JSON.stringify(q2),
      }));
    `), { AUDIT_MAX_MB: '0.004', AUDIT_KEEP: '5' }, 'a04-end');
    if (reportFatal('A-04 删 audit.1', endDel)) {
      const d = endDel.data;
      check('A-04 单删 audit.1 后 verify.ok===false（旧代码误报 true）', d.ok === false, `ok=${d.ok} missing=${JSON.stringify(d.missing)}`);
      check('A-04 verify 返回 missingShards 含 1 且非空原因说明', Array.isArray(d.missing) && d.missing.includes(1) && typeof d.reason === 'string' && d.reason.length > 0, `missing=${JSON.stringify(d.missing)} reason=${d.reason}`);
      check('A-04 检索显式报告 shardGap=true 与 missingShards', d.shardGap === true && Array.isArray(d.qMissing) && d.qMissing.includes(1), `shardGap=${d.shardGap}`);
      check('A-04 缺 audit.1 时仍检索到 audit.3 中的记录（不丢后续分片）', d.hasLater === true, `scanned=${d.scanned}`);
      check('A-04 缺号查询冷读与结果缓存命中 JSON 完全一致', d.repeatSame === true);
    }

    const midDel = runChild(buildSrc(`
      const g = (() => { ${GROW_SHARDS_SRC} })();
      const s4 = fs.readFileSync(path.join(dir, 'audit.4.jsonl'), 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l));
      const m4 = s4[0] && s4[0].mark;
      fs.rmSync(path.join(dir, 'audit.2.jsonl'));
      const v = store.verifyAuditChain();
      const q = store.queryAudit({ limit: 1000 });
      const found4 = q.entries.some((e) => e.mark === m4);
      const foundS3 = q.entries.some((e) => e.mark === g.markerS3);
      console.log('RESULT=' + JSON.stringify({ ok: v.ok, missing: v.missingShards, shardGap: q.shardGap, qMissing: q.missingShards, found4, foundS3 }));
    `), { AUDIT_MAX_MB: '0.004', AUDIT_KEEP: '5' }, 'a04-mid');
    if (reportFatal('A-04 删 audit.2', midDel)) {
      const d = midDel.data;
      check('A-04 删中间 audit.2 后 verify.ok===false 且 missingShards 含 2', d.ok === false && Array.isArray(d.missing) && d.missing.includes(2), `ok=${d.ok} missing=${JSON.stringify(d.missing)}`);
      check('A-04 删中间分片后查询带 shardGap 元数据', d.shardGap === true && Array.isArray(d.qMissing) && d.qMissing.includes(2));
      check('A-04 删中间分片后仍读到后续 audit.3 与 audit.4 的特征记录', d.foundS3 === true && d.found4 === true, `s3=${d.foundS3} s4=${d.found4}`);
    }
  }

  // ===== 2. G-12 轮转失败原子性 =====
  {
    const r = runChild(buildSrc(`
      const AUDIT_FILE = path.join(dir, 'audit.jsonl');
      const S1 = path.join(dir, 'audit.1.jsonl');
      const S2 = path.join(dir, 'audit.2.jsonl');
      const S3 = path.join(dir, 'audit.3.jsonl');
      // 先正常产生若干分片并写热查询缓存
      for (let i = 0; i < 40; i++) store.audit({ action: 'pre', mark: 'pre-' + i, pad: 'x'.repeat(450), ok: true });
      store.queryAudit({ limit: 500 });
      // 继续写到接近阈值，使下一次写入触发轮转（maxBytes = 0.004 MiB = 4194.304）
      const maxBytes = 0.004 * 1024 * 1024;
      const nextBytes = Buffer.byteLength(JSON.stringify({ ts: new Date().toISOString(), action: 'during-fail-1', mark: 'g12-m1', ok: true, pad: 'x'.repeat(450), p: '0'.repeat(64), h: '0'.repeat(64) }) + '\\n');
      let guard = 0;
      while (fs.statSync(AUDIT_FILE).size > 0 && fs.statSync(AUDIT_FILE).size <= maxBytes - nextBytes && guard++ < 200) {
        store.audit({ action: 'fill', pad: 'x'.repeat(450), ok: true });
      }
      const sizeBefore = fs.statSync(AUDIT_FILE).size;
      const nextTriggers = sizeBefore > 0 && sizeBefore + nextBytes > maxBytes;
      const before = store.verifyAuditChain();

      const origRename = fs.renameSync;
      let mode = '';
      fs.renameSync = function (from, to, ...rest) {
        const f = String(from); const t = String(to);
        if (mode === 'active' && path.resolve(f) === AUDIT_FILE && path.resolve(t) === S1) {
          mode = 'thrown'; throw new Error('EINJECT active rename');
        }
        if (mode === 'shard2' && path.resolve(f) === S2 && path.resolve(t) === S3) {
          mode = 'thrown'; throw new Error('EINJECT shard2 rename');
        }
        return origRename.call(this, from, to, ...rest);
      };
      // 第一次：活跃文件 → audit.1 改名抛错（前面的分片已发生 rename）
      mode = 'active';
      store.audit({ action: 'during-fail-1', mark: 'g12-m1', pad: 'x'.repeat(450), ok: true });
      mode = '';
      const after1 = store.verifyAuditChain();
      const s1After1 = fs.statSync(AUDIT_FILE).size;
      const a1 = JSON.parse(fs.readFileSync(path.join(dir, 'audit-anchor.json'), 'utf8'));

      // 第二次：中间分片 audit.2 → audit.3 改名抛错
      mode = 'shard2';
      store.audit({ action: 'during-fail-2', mark: 'g12-m2', pad: 'x'.repeat(450), ok: true });
      mode = '';
      const after2 = store.verifyAuditChain();
      const a2 = JSON.parse(fs.readFileSync(path.join(dir, 'audit-anchor.json'), 'utf8'));
      fs.renameSync = origRename;

      // 撤销注入后正常继续写入并再次成功轮转
      const filesBeforeNormal = fs.existsSync(S1) ? fs.statSync(S1).size : 0;
      for (let i = 0; i < 40; i++) store.audit({ action: 'post-ok', mark: 'post-' + i, pad: 'x'.repeat(450), ok: true });
      const finalV = store.verifyAuditChain();
      const latest = store.queryAudit({ action: 'post-ok', limit: 3 });

      const brief = (v, a, s) => ({ ok: v.ok, broken: v.shards.filter((x) => x.brokenAt !== null).map((x) => [x.file, x.brokenAt]), expected: v.anchor.expected, actual: v.anchor.actual, anchorFileEntries: a.entries, liveBytes: s, missing: v.missingShards });
      console.log('RESULT=' + JSON.stringify({
        beforeOk: before.ok, nextTriggers,
        after1: brief(after1, a1, s1After1), after2: brief(after2, a2, fs.statSync(AUDIT_FILE).size),
        after2AnchorFileMatchesMemory: a2.entries === after2.anchor.expected,
        finalOk: finalV.ok, finalBroken: finalV.shards.filter((x) => x.brokenAt !== null).length,
        latestOk: latest.entries.length === 3 && latest.entries.every((e) => e.action === 'post-ok'),
        hasShard1: fs.existsSync(S1), filesBeforeNormal,
      }));
    `), { AUDIT_MAX_MB: '0.004', AUDIT_KEEP: '5' }, 'g12');
    if (reportFatal('G-12', r)) {
      const d = r.data;
      check('G-12 注入前基线链校验通过且下一条必触发轮转', d.beforeOk === true && d.nextTriggers === true, `beforeOk=${d.beforeOk} nextTriggers=${d.nextTriggers}`);
      check('G-12 注入活跃文件 rename 失败后 verify.ok 仍为 true（旧代码变 false）', d.after1.ok === true && d.after1.broken.length === 0, JSON.stringify(d.after1));
      check('G-12 失败后 anchor.expected 与实际行数一致且无缺号误报', d.after1.expected === d.after1.actual && (!d.after1.missing || d.after1.missing.length === 0), `expected=${d.after1.expected} actual=${d.after1.actual}`);
      check('G-12 中间分片 rename 失败后链与锚点仍一致', d.after2.ok === true && d.after2.broken.length === 0 && d.after2.expected === d.after2.actual, JSON.stringify(d.after2));
      check('G-12 故障后撤销注入可正常追加并再次轮转成功', d.finalOk === true && d.finalBroken === 0 && d.hasShard1 && d.latestOk === true, `finalOk=${d.finalOk} hasShard1=${d.hasShard1} latestOk=${d.latestOk}`);
    }

    // 加严苛场景：前 2 次分片 rename 真执行（shard3 已被覆盖、shard2 已移位），随后**所有** renameSync 持续抛错，
    // 连回滚阶段也阻断 renameSync —— 磁盘分片字节仍必须逐字节回到轮转前、旧最老分片内容不丢、链与锚点一致。
    const hard = runChild(buildSrc(`
      const AUDIT_FILE = path.join(dir, 'audit.jsonl');
      const shardP = (n) => path.join(dir, 'audit.' + n + '.jsonl');
      const maxBytes = 0.004 * 1024 * 1024;
      let guard = 0;
      for (; guard < 500 && !fs.existsSync(shardP(3)); guard++) {
        store.audit({ action: 'seed3', pad: 'y'.repeat(450), ok: true });
      }
      // 填满活跃文件到下次写入必触发轮转
      const nextBytes = Buffer.byteLength(JSON.stringify({ ts: new Date().toISOString(), action: 'hard-fail', ok: true, pad: 'x'.repeat(450), p: '0'.repeat(64), h: '0'.repeat(64) }) + '\\n');
      guard = 0;
      while (fs.statSync(AUDIT_FILE).size > 0 && fs.statSync(AUDIT_FILE).size <= maxBytes - nextBytes && guard++ < 300) {
        store.audit({ action: 'fill2', pad: 'x'.repeat(450), ok: true });
      }
      const namesBefore = [AUDIT_FILE, shardP(1), shardP(2), shardP(3)];
      const snapBefore = namesBefore.map((p) => fs.readFileSync(p, 'utf8'));
      const shard4Before = fs.existsSync(shardP(4));

      const origRename = fs.renameSync;
      let inFaultWindow = true;
      let renameCalls = 0;
      fs.renameSync = function (from, to, ...rest) {
        if (!inFaultWindow) return origRename.call(this, from, to, ...rest);
        renameCalls += 1;
        if (renameCalls > 2) throw new Error('EINJECT persistent renameSync failure');
        return origRename.call(this, from, to, ...rest);
      };
      try {
        store.audit({ action: 'hard-fail', mark: 'hard-m1', pad: 'x'.repeat(450), ok: true });
      } finally {
        inFaultWindow = false;
        fs.renameSync = origRename;
      }

      const shardSame = [1, 2, 3].every((n) => fs.readFileSync(shardP(n), 'utf8') === snapBefore[n]);
      const activeNow = fs.readFileSync(AUDIT_FILE, 'utf8');
      const activePrefixKept = activeNow.startsWith(snapBefore[0]) && activeNow.slice(snapBefore[0].length).split('\\n').filter(Boolean).length === 1;
      const v = store.verifyAuditChain();
      const q = store.queryAudit({ action: 'hard-fail', limit: 10 });
      // 故障窗口结束后继续写，确认后续轮转完全恢复
      for (let i = 0; i < 30; i++) store.audit({ action: 'after-hard', pad: 'z'.repeat(450), ok: true });
      const vAfter = store.verifyAuditChain();

      console.log('RESULT=' + JSON.stringify({
        shards3Ready: snapBefore.length === 3 && fs.existsSync(shardP(3)),
        shardSame, activePrefixKept, noShard4: !shard4Before && !fs.existsSync(shardP(4)),
        ok: v.ok, expected: v.anchor.expected, actual: v.anchor.actual,
        missing: v.missingShards || [], foundHard: q.entries.some((e) => e.mark === 'hard-m1'),
        vAfterOk: vAfter.ok, renameCalls,
      }));
    `), { AUDIT_MAX_MB: '0.004', AUDIT_KEEP: '3' }, 'g12-hard');
    if (reportFatal('G-12 持续 rename 阻断', hard)) {
      const d = hard.data;
      check('G-12 严苛场景分片 rename 已执行 >=3 次尝试（前 2 次已改盘）', d.renameCalls >= 3, `renameCalls=${d.renameCalls}`);
      check('G-12 持续阻断 renameSync 下所有已存在分片字节逐字节复原（含被覆盖的旧 shard.3）', d.shardSame === true);
      check('G-12 活跃文件原字节完整保留且仅追加 1 条新记录（不丢记录不重复）', d.activePrefixKept === true);
      check('G-12 持续阻断下 verify.ok=true、锚点一致且无假缺号', d.ok === true && d.expected === d.actual && d.missing.length === 0, `ok=${d.ok} exp=${d.expected} act=${d.actual} missing=${JSON.stringify(d.missing)}`);
      check('G-12 故障中这条审计记录可被检索且故障后正常轮转恢复', d.foundHard === true && d.vAfterOk === true);
    }
  }

  // ===== 3. B-08 / C-18 有界窗口解析 =====
  {
    const r = runChild(buildSrc(`
      const file = path.join(dir, 'audit.jsonl');
      const t0 = Date.parse('2026-11-01T00:00:00.000Z');
      const rows = [];
      for (let i = 0; i < 20000; i++) {
        rows.push(JSON.stringify({ ts: new Date(t0 - (20000 - i) * 1000).toISOString(), seq: i, action: 'bulk', ok: true }));
      }
      fs.writeFileSync(file, rows.join('\\n') + '\\n');
      let parseCalls = 0;
      const origParse = JSON.parse;
      JSON.parse = function (s, ...rest) { parseCalls += 1; return origParse.call(this, s, ...rest); };
      const q = store.queryAudit({ limit: 50 });
      JSON.parse = origParse;
      console.log('RESULT=' + JSON.stringify({ parseCalls, len: q.entries.length, firstSeq: q.entries[0] && q.entries[0].seq, lastSeq: q.entries[q.entries.length - 1] && q.entries[q.entries.length - 1].seq, scanned: q.scanned }));
    `), { AUDIT_MAX_MB: '0', AUDIT_MAX_READ: '100' }, 'b08');
    if (reportFatal('B-08', r)) {
      const d = r.data;
      check('B-08 AUDIT_MAX_READ=100 时 2 万行文件 JSON.parse 次数 <1000（旧代码 20000）', d.parseCalls > 0 && d.parseCalls < 1000, `parseCalls=${d.parseCalls}`);
      check('B-08 返回窗口是文件尾部最新记录而非最旧前 N 条', d.len === 50 && d.firstSeq === 19999 && d.lastSeq === 19950, JSON.stringify(d));
      check('B-08 scanned 窗口语义为 100 行', d.scanned === 100, `scanned=${d.scanned}`);
    }
  }

  // ===== 4. Q1-02 真 LRU 与容量防抖动（4 文件 × 2500 行翻 12 页） =====
  {
    const r = runChild(buildSrc(`
      const auditMod = require(${JSON.stringify(AUDIT_MOD)});
      const base = path.join(dir, 'alert-runs.jsonl');
      const paths = [base, base.replace(/\\.jsonl$/, '.1.jsonl'), base.replace(/\\.jsonl$/, '.2.jsonl'), base.replace(/\\.jsonl$/, '.3.jsonl')];
      for (let s = 0; s < paths.length; s++) {
        const lines = [];
        for (let i = 0; i < 2500; i++) {
          const k = s * 2500 + i;
          lines.push(JSON.stringify({ ts: new Date(1700000000000 + k * 1000).toISOString(), ruleId: 'r' + (k % 50), ruleName: 'rule-' + (k % 50), type: 'http_5xx', status: ['ok', 'delivery-failed', 'error', 'no-account'][k % 4], count: 1, zones: ['example.com'], deliveryOk: true, elapsedMs: 12, payload: 'x'.repeat(80) }));
        }
        fs.writeFileSync(paths[s], lines.join('\\n') + '\\n');
      }
      // 不经过缓存直接从文件构造真值（新→旧）
      const expected = [];
      for (const p of paths) {
        const arr = fs.readFileSync(p, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l));
        for (let i = arr.length - 1; i >= 0; i--) expected.push(arr[i]);
      }
      let fullReads = 0, readBytes = 0;
      const origRead = fs.readFileSync;
      fs.readFileSync = function (p, ...rest) {
        if (typeof p === 'string' && path.basename(p).startsWith('alert-runs') && p.endsWith('.jsonl')) {
          fullReads += 1;
          try { readBytes += fs.statSync(p).size; } catch {}
        }
        return origRead.call(this, p, ...rest);
      };
      let pagesOk = true, scannedOk = true;
      for (let q = 0; q < 12; q++) {
        const res = auditMod.queryAlertHistory({ limit: 20, offset: (q % 10) * 20 });
        if (res.scanned !== 10000) scannedOk = false;
        if (JSON.stringify(res.entries) !== JSON.stringify(expected.slice((q % 10) * 20, (q % 10) * 20 + 20))) pagesOk = false;
      }
      fs.readFileSync = origRead;
      console.log('RESULT=' + JSON.stringify({ fullReads, mb: +(readBytes / 1048576).toFixed(2), pagesOk, scannedOk }));
    `), {}, 'q102');
    if (reportFatal('Q1-02', r)) {
      const d = r.data;
      check('Q1-02 4 分片循环翻 12 页全量 readFileSync <=8 次（旧代码 48 次）', d.fullReads <= 8, `fullReads=${d.fullReads} MB=${d.mb}`);
      check('Q1-02 分页结果与直接读盘真值逐页完全一致且窗口完整', d.pagesOk === true && d.scannedOk === true, JSON.stringify(d));
    }
  }

  // ===== 5a. 缓存正确性：窗口先小后大 + UTF-8 字节偏移与半行补全 =====
  {
    const r = runChild(buildSrc(`
      const file = path.join(dir, 'audit.jsonl');
      const rows = [];
      for (let i = 0; i < 2000; i++) rows.push(JSON.stringify({ ts: new Date(1700000000000 + i * 1000).toISOString(), seq: i, text: '中文多字节-' + i, action: 'row', ok: true }));
      fs.writeFileSync(file, rows.join('\\n') + '\\n');
      const w1 = jsonl.readJsonlEntries(file, { keep: 5, maxLines: 50 });
      const w2 = jsonl.readJsonlEntries(file, { keep: 5, maxLines: 500 });

      // 完整 UTF-8 行
      const fullObj = { ts: new Date(1700001000000).toISOString(), seq: 2000, text: '完整中文🚀', action: 'utf8-full', ok: true };
      fs.appendFileSync(file, JSON.stringify(fullObj) + '\\n');
      const afterFull = jsonl.readJsonlEntries(file, { keep: 5, maxLines: 500 }).entries.filter((e) => e.seq === 2000);

      // 半行：切在中文字符的多字节 UTF-8 序列内部（不结尾换行）
      const partialObj = { ts: new Date(1700001001000).toISOString(), seq: 2001, text: '补全中文🎯', action: 'utf8-partial', ok: true };
      const s = JSON.stringify(partialObj);
      const buf = Buffer.from(s, 'utf8');
      const prefixBytes = Buffer.byteLength(s.slice(0, s.indexOf('补')), 'utf8');
      const cut = prefixBytes + 1;
      fs.appendFileSync(file, buf.subarray(0, cut));
      let halfThrew = false;
      let duringHalf = [];
      try { duringHalf = jsonl.readJsonlEntries(file, { keep: 5, maxLines: 500 }).entries.filter((e) => e.seq === 2001); } catch { halfThrew = true; }
      fs.appendFileSync(file, Buffer.concat([buf.subarray(cut), Buffer.from('\\n')]));
      const afterComplete = jsonl.readJsonlEntries(file, { keep: 5, maxLines: 500 }).entries.filter((e) => e.seq === 2001);
      const seq2000Count = jsonl.readJsonlEntries(file, { keep: 5, maxLines: 500 }).entries.filter((e) => e.seq === 2000).length;

      console.log('RESULT=' + JSON.stringify({
        w1Len: w1.entries.length, w1First: w1.entries[0] && w1.entries[0].seq,
        w2Len: w2.entries.length, w2First: w2.entries[0] && w2.entries[0].seq, w2Last: w2.entries[w2.entries.length - 1] && w2.entries[w2.entries.length - 1].seq,
        fullCount: afterFull.length, halfThrew, halfCount: duringHalf.length,
        completeCount: afterComplete.length, completeText: afterComplete[0] && afterComplete[0].text, seq2000Count,
      }));
    `), {}, 'cache-correct');
    if (reportFatal('缓存回归', r)) {
      const d = r.data;
      check('缓存窗口先 50 后 500：第二次不截断且取尾部 500 条', d.w1Len === 50 && d.w1First === 1999 && d.w2Len === 500 && d.w2First === 1999 && d.w2Last === 1500, JSON.stringify({ w1: d.w1Len, w2: d.w2Len, last: d.w2Last }));
      check('UTF-8 完整行追加立即可见且不重复', d.fullCount === 1 && d.seq2000Count === 1, JSON.stringify(d));
      check('UTF-8 半行（含断在多字节字符内）不报错也不提前入账', d.halfThrew === false && d.halfCount === 0, `threw=${d.halfThrew} count=${d.halfCount}`);
      check('半行补全后记录恰好出现一次且中文内容完整', d.completeCount === 1 && d.completeText === '补全中文🎯', `count=${d.completeCount} text=${d.completeText}`);
    }
  }

  // ===== 5b. m07 第 27 节核心性能/增量/毫秒边界断言复现 =====
  {
    const r = runChild(buildSrc(`
      const file = path.join(dir, 'audit.jsonl');
      const N = 50000;
      const t0 = Date.parse('2026-11-01T00:00:00.000Z');
      const rows = [];
      for (let i = 0; i < N; i++) {
        rows.push(JSON.stringify({ ts: new Date(t0 - i * 1000).toISOString(), action: 'proxy', user: 'admin', accId: 'acc' + (i % 5), method: 'GET', path: '/zones/z' + i + '/dns_records', status: 200, ok: true, ip: '127.0.0.1' }));
      }
      fs.writeFileSync(file, rows.join('\\n') + '\\n');
      const time = (f) => { const a = Date.now(); const v = f(); return { ms: Date.now() - a, v }; };
      const cold = time(() => store.queryAudit({ limit: 100 }));
      const page2 = time(() => store.queryAudit({ limit: 100, offset: 100 }));
      const filtered = time(() => store.queryAudit({ action: 'proxy', ok: true, from: '2026-10-31T00:00:00Z', limit: 100 }));
      const repeat = time(() => store.queryAudit({ action: 'proxy', ok: true, from: '2026-10-31T00:00:00Z', limit: 100 }));
      fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), action: 'probe-append', user: 'admin', ok: true }) + '\\n');
      const afterAppend = time(() => store.queryAudit({ action: 'probe-append', limit: 5 }));
      const base = '2026-10-30T12:00:00.000Z';
      const around = ['2026-10-30T11:59:59.999Z', base, '2026-10-30T12:00:00.001Z'];
      fs.appendFileSync(file, around.map((ts) => JSON.stringify({ ts, action: 'edge', ok: true })).join('\\n') + '\\n');
      const edge = store.queryAudit({ action: 'edge', from: base, limit: 10 });
      const edgeTo = store.queryAudit({ action: 'edge', to: base, limit: 10 });
      console.log('RESULT=' + JSON.stringify({
        total: cold.v.scanned, coldMs: cold.ms, page2Ms: page2.ms, filterMs: filtered.ms, repeatMs: repeat.ms,
        repeatSame: JSON.stringify(repeat.v) === JSON.stringify(filtered.v),
        appendMatched: afterAppend.v.matched, appendAction: afterAppend.v.entries[0] && afterAppend.v.entries[0].action,
        edgeFrom: edge.entries.map((e) => e.ts), edgeTo: edgeTo.entries.map((e) => e.ts),
      }));
    `), {}, 'm07-27');
    if (reportFatal('m07-27', r)) {
      const d = r.data;
      check('m07-27 扫描窗口被填满 >=50000 行', d.total >= 50000, `total=${d.total} coldMs=${d.coldMs}`);
      check('m07-27 翻页命中缓存显著快于首查', d.page2Ms <= Math.max(40, Math.round(d.coldMs / 3)), `cold=${d.coldMs}ms page2=${d.page2Ms}ms`);
      check('m07-27 带筛选查询在解析缓存上完成且重复查询 JSON 一致', d.filterMs <= Math.max(120, d.coldMs) && d.repeatSame === true && d.repeatMs <= Math.max(60, Math.round(d.filterMs / 2)), `filter=${d.filterMs}ms repeat=${d.repeatMs}ms same=${d.repeatSame}`);
      check('m07-27 追加记录增量读取立即可见', d.appendMatched === 1 && d.appendAction === 'probe-append', `matched=${d.appendMatched} action=${d.appendAction}`);
      check('m07-27 毫秒级 from/to 边界精确', d.edgeFrom.length === 2 && d.edgeTo.length === 2, `from=${JSON.stringify(d.edgeFrom)} to=${JSON.stringify(d.edgeTo)}`);
    }
  }

  // ===== 5c. 防篡改回归（改一行/删一行仍检出） =====
  {
    const r = runChild(buildSrc(`
      for (let i = 0; i < 6; i++) store.audit({ action: 'chain-row-' + i, ok: true });
      const v1 = store.verifyAuditChain();
      const file = path.join(dir, 'audit.jsonl');
      const lines = fs.readFileSync(file, 'utf8').split('\\n').filter(Boolean);
      const second = JSON.parse(lines[1]);
      second.action = 'logout';
      lines[1] = JSON.stringify(second);
      fs.writeFileSync(file, lines.join('\\n') + '\\n');
      const v2 = store.verifyAuditChain();
      console.log('RESULT=' + JSON.stringify({ ok1: v1.ok, ok2: v2.ok, brokenAt: v2.shards[0] && v2.shards[0].brokenAt }));
    `), {}, 'tamper');
    if (reportFatal('篡改回归', r)) {
      check('防篡改回归：正常链 ok:true，改第 2 行后 ok:false 且 brokenAt=2', r.data.ok1 === true && r.data.ok2 === false && r.data.brokenAt === 2, JSON.stringify(r.data));
    }
  }
} finally {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
  }
}

console.log(`\nR2-A summary: ${pass} passed, ${fail} failed`);
clearTimeout(watchdog);
process.exit(fail ? 1 : 0);
