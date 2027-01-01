// EXTRACTED FOR PUBLIC-CI STAGE ONLY (not in upstream repo).
// 来源：scripts/r5-cleanup-test.mjs 第 1–3 组（SMOKE_PORT_BASE 派生、scripts/smoke 静态端口/临时目录扫描、temp-dirs 单元测试）原样抽取。
// 原第 4、5、6 组读取 README.md / .env.example / docs/HINTS.md 或依赖 deploy-check.mjs（文档一致性检查），
// 因本公开测试仓按用户指令不包含任何文档与 .env.example 而单独抽离不执行，运行时显式打印 SKIP。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const watchdog = setTimeout(() => { console.error('R5-C HARD TIMEOUT'); process.exit(3); }, 90000);

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra ? `  → ${extra}` : ''}`); }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

// ---------- 1. ports.mjs 派生与非法 base 拒绝 ----------
console.log('== 1. SMOKE_PORT_BASE 派生与校验 ==');
try {
  const portUrl = pathToFileURL(path.join(ROOT, 'scripts/smoke/ports.mjs')).href;
  const probeExpr = `import * as p from ${JSON.stringify(portUrl)}; console.log(JSON.stringify({PORT_BASE:p.PORT_BASE, APP_PORT:p.APP_PORT, CF_STUB_PORT:p.CF_STUB_PORT, S3_PORT:p.S3_PORT, WEBHOOK_PORT:p.WEBHOOK_PORT}));`;
  const runProbe = (base) => {
    const env = { ...process.env };
    if (base === undefined) delete env.SMOKE_PORT_BASE;
    else env.SMOKE_PORT_BASE = base;
    return spawnSync(process.execPath, ['--input-type=module', '-e', probeExpr], { cwd: ROOT, env, encoding: 'utf8', timeout: 10000 });
  };
  const dflt = runProbe(undefined);
  const dp = dflt.status === 0 ? JSON.parse(dflt.stdout.trim()) : null;
  check('默认 SMOKE_PORT_BASE 导出 18900..18903', !!dp && dp.PORT_BASE === 18900 && dp.APP_PORT === 18900 && dp.CF_STUB_PORT === 18901 && dp.S3_PORT === 18902 && dp.WEBHOOK_PORT === 18903, JSON.stringify({ status: dflt.status, out: dflt.stdout, err: dflt.stderr }));

  const custom = runProbe('20500');
  const cp = custom.status === 0 ? JSON.parse(custom.stdout.trim()) : null;
  check('SMOKE_PORT_BASE=20500 派生 20500/20501/20502/20503', !!cp && cp.PORT_BASE === 20500 && cp.APP_PORT === 20500 && cp.CF_STUB_PORT === 20501 && cp.S3_PORT === 20502 && cp.WEBHOOK_PORT === 20503, JSON.stringify({ status: custom.status, out: custom.stdout, err: custom.stderr }));

  for (const bad of ['abc', '70000', '100', '18900.5']) {
    const r = runProbe(bad);
    const msg = `${r.stderr || ''}${r.stdout || ''}`;
    check(`非法 SMOKE_PORT_BASE=${bad} 非零退出且报错清晰`, r.status !== 0 && msg.includes('SMOKE_PORT_BASE'), `status=${r.status} msg=${msg.slice(0, 120)}`);
  }
} catch (e) {
  check('ports.mjs 派生测试组异常', false, e.message);
}

// ---------- 2. smoke 静态端口扫描与 mkdtempSync 清零 ----------
console.log('== 2. scripts/smoke 静态端口与临时目录替换 ==');
try {
  const smokeDir = path.join(ROOT, 'scripts/smoke');
  const files = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.mjs')) files.push(full);
    }
  };
  walk(smokeDir);

  const fixedHits = [];
  for (const f of files) {
    if (path.basename(f) === 'ports.mjs') continue;
    const code = stripComments(fs.readFileSync(f, 'utf8'));
    const m = code.match(/\b(?:18900|18901|18902|18903|18999)\b/g);
    if (m) fixedHits.push(`${path.relative(ROOT, f)}: ${[...new Set(m)].join(',')}`);
  }
  check('scripts/smoke（除 ports.mjs 默认值外）不再含硬编码 18900/18901/18902/18903/18999 字面量', fixedHits.length === 0, fixedHits.join('；'));

  const m03 = read('scripts/smoke/sections/m03-audit-batch-alerts.mjs');
  const m05 = read('scripts/smoke/sections/m05-backup-autobackup.mjs');
  check('m03/m05 原 18999 不可达端点改为 PORT + 99 派生', m03.includes('127.0.0.1:${PORT + 99}/none') && m05.includes('http://127.0.0.1:${PORT + 99}') && !m03.includes('18999') && !m05.includes('18999'));

  const harness = read('scripts/smoke/harness.mjs');
  const s3 = read('scripts/smoke/s3-stub.mjs');
  const hook = read('scripts/smoke/webhook-receiver.mjs');
  check('harness/s3-stub/webhook-receiver 端口统一来自 ports.mjs', /from\s*'\.\/ports\.mjs'/.test(harness) && /from\s*'\.\/ports\.mjs'/.test(s3) && /from\s*'\.\/ports\.mjs'/.test(hook));

  const remainingMkdtemp = [];
  for (const f of files) {
    if (path.basename(f) === 'temp-dirs.mjs') continue;
    const src = fs.readFileSync(f, 'utf8');
    const cnt = (src.match(/\b(?:fs\.)?mkdtempSync\s*\(/g) || []).length;
    if (cnt) remainingMkdtemp.push(`${path.relative(ROOT, f)}(${cnt})`);
  }
  check('scripts/smoke 除 temp-dirs.mjs 内部外不再有 mkdtempSync 直调', remainingMkdtemp.length === 0, remainingMkdtemp.join(', '));

  const runner = read('scripts/smoke/runner.mjs');
  const finIdx = runner.lastIndexOf('finally');
  check('runner.mjs 在 finally 块内调用临时目录清理', finIdx >= 0 && runner.slice(finIdx).includes('cleanupTempDirs'));
} catch (e) {
  check('smoke 静态扫描组异常', false, e.message);
}

// ---------- 3. 临时目录登记与清理器单元测试 ----------
console.log('== 3. temp-dirs.mjs 登记/回收单元测试 ==');
const unregDirs = [];
try {
  const td = await import(pathToFileURL(path.join(ROOT, 'scripts/smoke/temp-dirs.mjs')).href);
  const d1 = td.makeTempDir(path.join(os.tmpdir(), 'cf-r5c-ut-'));
  const d2 = td.makeTempDir(path.join(os.tmpdir(), 'cf-r5c-ut-'));
  const d3 = td.makeTempDir(path.join(d1, 'nested-'));
  unregDirs.push(d1, d2, d3);
  fs.writeFileSync(path.join(d1, 'a.txt'), 'hello');
  fs.writeFileSync(path.join(d2, 'b.txt'), 'world');
  fs.writeFileSync(path.join(d3, 'c.txt'), 'nested');
  const neighbor = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-r5c-unregistered-'));
  fs.writeFileSync(path.join(neighbor, 'keep.txt'), 'keep');
  unregDirs.push(neighbor);

  const reg = typeof td.registeredTempDirs === 'function' ? td.registeredTempDirs() : [];
  check('makeTempDir 创建的 3 个目录均已登记（含嵌套目录）', [d1, d2, d3].every((d) => reg.includes(path.resolve(d)) || reg.includes(d)), JSON.stringify(reg));

  await td.cleanupTempDirs();
  check('cleanupTempDirs 后 3 个登记目录（含嵌套）全部不存在', !fs.existsSync(d1) && !fs.existsSync(d2) && !fs.existsSync(d3));
  check('未登记的相邻临时目录不被误删', fs.existsSync(neighbor));

  let secondOk = true;
  try { await td.cleanupTempDirs(); } catch { secondOk = false; }
  check('重复调用 cleanupTempDirs 幂等不抛错', secondOk);
} catch (e) {
  check('temp-dirs.mjs 单元测试组异常', false, e.message);
} finally {
  for (const d of unregDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}


// 公开测试仓文档豁免：以下原第 4/5/6 组（文档/.env.example 一致性）不在此执行并显式记 SKIP。
console.log('SKIP == 4. compose/README/.env.example 一致性 ==（docs/.env.example 按策略不进入公开测试仓）');
console.log('SKIP == 5. deploy-check 文档耦合模块对账包装 ==（deploy-check.mjs 依赖 README/.env.example 未纳入）');
console.log('SKIP == 6. README/.env.example/docs/HINTS 文档口径断言 ==（文档按策略不进入公开测试仓）');
for (const d of (typeof unregDirs !== 'undefined' ? unregDirs : [])) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
console.log(`\n${pass} passed, ${fail} failed`);
clearTimeout(watchdog);
process.exit(fail ? 1 : 0);
