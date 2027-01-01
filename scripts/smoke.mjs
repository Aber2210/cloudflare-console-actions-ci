// PUBLIC-CI STAGE: r5-cleanup 替换为无文档依赖的功能子集脚本 r5-cleanup-functional-test.mjs（其余与原仓逐字节一致）。
// smoke.mjs — 冒烟测试入口（实现按域拆在 scripts/smoke/：stubs / harness / sections / runner）
//
// 用法:
//   node scripts/smoke.mjs                  # 全量（先跑 smoke/sections 全部分域模块，收尾清理后再串行跑 R1–R6 回归套件，断言数以末尾「总计」为准）
//   SMOKE_PORT_BASE=<端口基址> node scripts/smoke.mjs  # 可选：端口基址（默认 18900，范围 1024-60000），桩与实例端口按基址偏移派生
//   node scripts/smoke.mjs --grep <pattern> # 只跑分域模块并按名字匹配 pattern（正则，忽略大小写）统计断言（不跑尾部回归套件）
//
// 说明：各段共享同一组桩/实例与线性状态（账号、规则、备份基线等），因此 --grep 保留前置夹具顺序执行：
// 按断言名过滤统计与退出码（未匹配断言不计入、不输出），并跳过最后一个可能含匹配断言的分域模块之后的尾部模块；
// 无匹配时立即提示并退出 1（不启动夹具）。全量模式在主 runner finally 杀净子服务并清理临时目录后，
// 再在空闲环境逐个串行运行 R1–R6 独立回归脚本（各脚本均用 127.0.0.1:0 随机端口与独立临时 DATA_DIR 自清理），避免与残留服务争资源。
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run } from './smoke/runner.mjs';
import { stats } from './smoke/harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// R1–R6 永久回归脚本（每个计 1 条套件级断言，内部断言明细随 stdio: inherit 实时输出到同一日志）
const REGRESSION_SCRIPTS = [
  'scripts/r1-auth-test.mjs',
  'scripts/r1-config-rate-test.mjs',
  'scripts/r2-jsonl-test.mjs',
  'scripts/r2-autobackup-test.mjs',
  'scripts/r3-restore-test.mjs',
  'scripts/r3-alerts-test.mjs',
  'scripts/r3-accounts-kv-test.mjs',
  'scripts/r4-dns-workers-test.mjs',
  'scripts/r4-guards-r2-test.mjs',
  'scripts/r4-shell-retry-test.mjs',
  'scripts/r5-backend-test.mjs',
  'scripts/r5-frontend-test.mjs',
  'scripts/r5-cleanup-functional-test.mjs',
  'scripts/r6-dialogs-test.mjs',
];

const args = process.argv.slice(2);
let grep = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--grep' || a === '-g') {
    grep = args[++i];
    if (grep === undefined || grep === '') {
      console.error('用法: node scripts/smoke.mjs [--grep <pattern>]');
      process.exit(2);
    }
  } else if (a.startsWith('--grep=')) {
    grep = a.slice(7);
    if (!grep) { console.error('用法: node scripts/smoke.mjs [--grep <pattern>]'); process.exit(2); }
  } else if (a === '--help' || a === '-h') {
    console.log('用法: node scripts/smoke.mjs [--grep <pattern>]');
    process.exit(0);
  } else {
    console.error(`未知参数: ${a}\n用法: node scripts/smoke.mjs [--grep <pattern>]`);
    process.exit(2);
  }
}

await run({ grep });

const coreFailed = (process.exitCode && process.exitCode !== 0) || stats.failed > 0;
if (!grep && !coreFailed) {
  console.log('\n== 整治专项回归套件（主冒烟收尾清理后，R1–R6 独立脚本串行执行） ==');
  let suitePass = 0;
  let suiteFail = 0;
  for (const rel of REGRESSION_SCRIPTS) {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [path.join(ROOT, rel)], {
      cwd: ROOT,
      env: { ...process.env, PORT: '0' },
      stdio: 'inherit',
      timeout: 180000,
    });
    const ok = r.status === 0 && !r.error;
    if (ok) suitePass += 1;
    else suiteFail += 1;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} 套件 ${rel}（exit=${r.status}${r.error ? ` ${r.error.message}` : ''}，${((Date.now() - t0) / 1000).toFixed(1)}s）`);
  }
  const totalPass = stats.passed + suitePass;
  const totalFail = stats.failed + suiteFail;
  console.log(`\n整治回归套件汇总: ${suitePass} 通过, ${suiteFail} 失败（共 ${REGRESSION_SCRIPTS.length} 套）`);
  console.log(`总计: ${totalPass} 通过, ${totalFail} 失败`);
  process.exitCode = totalFail ? 1 : 0;
} else if (!grep && coreFailed) {
  console.error('\n主冒烟分域存在失败，跳过尾部整治回归套件；退出码 1');
  process.exitCode = 1;
}
