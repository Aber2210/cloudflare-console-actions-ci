// scripts/r1-config-rate-test.mjs — R1-B 红/绿验证：TF-01 配置结构校验与 .bak 保护、
// A-06/TF-06/G-15 写限流双 Map 防互驱逐、C-08 只读 POST 免扣写桶与双桶口径。
// 零外部依赖；子进程内运行互不污染缓存与 DATA_DIR；不访问外网（上游指向本地桩）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const require = createRequire(import.meta.url);

const watchdog = setTimeout(() => {
  console.error('R1-B HARD TIMEOUT');
  process.exit(3);
}, 90000);

const PLAIN_TOKEN = 'cf-api-token-r1b-secret-0123456789abcdef';
const ADMIN_PASS = 'R1b-strong-pass-12345';
const INIT_ENV = {
  ADMIN_USER: 'admin',
  ADMIN_PASSWORD: ADMIN_PASS,
  WRITE_RATE_PER_MIN: '120',
};

// ---------- 子进程入口 ----------
async function childMain(mode, args) {
  const store = require(path.join(ROOT, 'server', 'store.js'));
  if (mode === 'seed') {
    store.loadConfig();
    store.listUsers(); // 触发迁移到 users.json，删除 config 中口令字段
    const acc = store.addAccount({ name: 'r1b-fixture', token: PLAIN_TOKEN, cfAccountId: 'a'.repeat(32) });
    const cfgPath = path.join(store.DATA_DIR, 'config.json');
    const cfg = store.getConfig();
    fs.copyFileSync(cfgPath, `${cfgPath}.bak`);
    process.stdout.write(JSON.stringify({
      ok: true,
      encKey: cfg.encKey,
      jwtSecret: cfg.jwtSecret,
      accountId: acc.id,
      plainToken: PLAIN_TOKEN,
      hasPassHash: Object.prototype.hasOwnProperty.call(cfg, 'passHash'),
    }) + '\n', () => process.exit(0));
    return;
  }

  if (mode === 'load') {
    const cfg = store.loadConfig();
    store.listUsers();
    let decrypted = null;
    let decryptErr = '';
    const accId = args[0];
    if (accId) {
      try { decrypted = store.getAccountToken(accId); } catch (e) { decryptErr = e.message || String(e); }
    }
    process.stdout.write(JSON.stringify({
      ok: true,
      encKey: cfg && cfg.encKey,
      jwtSecret: cfg && cfg.jwtSecret,
      isArray: Array.isArray(cfg),
      decrypted,
      decryptErr,
      recoveries: store.getRecoveries(),
      hasPassHash: Object.prototype.hasOwnProperty.call(cfg || {}, 'passHash'),
    }) + '\n', () => process.exit(0));
    return;
  }

  if (mode === 'ratelimit') {
    const rl = require(path.join(ROOT, 'server', 'routes', 'http-ratelimit.js'));
    const cap = rl.WRITE_RATE_PER_MIN;
    const now = 1700000000000;
    const victimIp = '198.51.100.1';
    let initialAllowed = 0;
    for (let i = 0; i < cap; i++) {
      if (rl.takeWriteTokens(victimIp, 'victim-g15', now)) initialAllowed += 1;
    }
    const beforeFloodExtra = rl.takeWriteTokens(victimIp, 'victim-g15', now);
    // G-15 攻击模型：攻击者用 10500 个伪造源 IP + 攻击者自己的 userId 刷桶，
    // 让共享 Map 里新增的 `${ip}|${attacker}` 键按 FIFO 挤掉受害者的 `user|victim` 桶。
    for (let i = 0; i < 10500; i++) {
      const floodIp = `203.0.${Math.floor(i / 256)}.${i % 256}`;
      rl.takeWriteTokens(floodIp, 'attacker-g15', now);
    }
    // 洪泛后受害者换新 IP 再写：若 `user|victim` 被挤掉重建，会重新拿满一整桶 cap 次放行。
    let allowedAfterFlood = 0;
    for (let i = 0; i < cap + 5; i++) {
      if (rl.takeWriteTokens(`192.0.2.${i + 1}`, 'victim-g15', now)) allowedAfterFlood += 1;
    }

    // 纯用户桶跨 IP 限额仍然生效：换 IP 不能甩掉纯用户桶。
    let crossIpAllowed = 0;
    for (let i = 0; i < cap + 10; i++) {
      if (rl.takeWriteTokens(`172.16.${Math.floor(i / 256)}.${i % 256}`, 'cross-ip-user', now)) crossIpAllowed += 1;
    }

    const expectedExports = [
      'WRITE_RATE_PER_MIN', 'takeWriteTokens', 'attempts', 'globalFails', 'userFails',
      'globalKeyOf', 'MAX_FAILS', 'LOCK_MS', 'GLOBAL_WINDOW_MS', 'GLOBAL_MAX_FAILS',
      'USER_FAILS_MAX', 'USER_WINDOW_MS',
    ];
    process.stdout.write(JSON.stringify({
      ok: true,
      cap,
      initialAllowed,
      beforeFloodExtra,
      allowedAfterFlood,
      totalVictimAllowed: initialAllowed + allowedAfterFlood,
      crossIpAllowed,
      exportKeysOk: expectedExports.every((k) => k in rl),
    }) + '\n', () => process.exit(0));
    return;
  }

  if (mode === 'http') {
    const scenario = args[0];
    process.env.WRITE_RATE_PER_MIN = '5';
    process.env.TRUST_PROXY = '1';
    process.env.ADMIN_USER = 'admin';
    process.env.ADMIN_PASSWORD = ADMIN_PASS;
    delete process.env.ENCRYPTION_KEY;

    // 本地 CF 桩：绝不访问真实 Cloudflare
    const stub = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, result: [], result_info: { total_count: 0 } }));
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    process.env.CF_API_HOST = '127.0.0.1';
    process.env.CF_API_PORT = String(stub.address().port);
    process.env.CF_API_PROTO = 'http';

    const { start } = require(path.join(ROOT, 'server', 'index.js'));
    let inst = null;
    try {
      inst = await start({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${inst.port}`;
      const lgRes = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.200' },
        body: JSON.stringify({ username: 'admin', password: ADMIN_PASS }),
      });
      const lg = await lgRes.json();
      const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${lg.token}` };

      if (scenario === 'readonly-post') {
        const roStatuses = [];
        for (let i = 0; i < 20; i++) {
          const isTicket = i % 2 === 0;
          const r = await fetch(`${base}${isTicket ? '/api/r2/nonexistent-id/ticket' : '/api/analytics/nonexistent-acc'}`, {
            method: 'POST',
            headers: { ...H, 'X-Forwarded-For': '198.51.100.201' },
            body: JSON.stringify(isTicket ? { bucket: 'my-bucket', key: 'dir/a.txt' } : {}),
          });
          roStatuses.push(r.status);
          await r.arrayBuffer();
        }
        const cap = 5;
        const writeStatuses = [];
        const writeRetryAfter = [];
        for (let i = 0; i < cap + 1; i++) {
          const r = await fetch(`${base}/api/__nonexistent`, {
            method: 'POST', headers: { ...H, 'X-Forwarded-For': '198.51.100.202' }, body: '{}',
          });
          writeStatuses.push(r.status);
          writeRetryAfter.push(!!r.headers.get('retry-after'));
          await r.arrayBuffer();
        }
        const readAfter = await fetch(`${base}/api/accounts`, { headers: H });
        await readAfter.arrayBuffer();
        process.stdout.write(JSON.stringify({
          ok: true, loginOk: lgRes.status === 200 && !!lg.token, roStatuses, writeStatuses, writeRetryAfter, readStatus: readAfter.status,
        }) + '\n', () => { stub.close(); process.exit(0); });
        return;
      }

      if (scenario === 'cross-ip') {
        const statuses = [];
        const retryAfterFlags = [];
        for (let i = 0; i < 7; i++) {
          const r = await fetch(`${base}/api/__nonexistent`, {
            method: 'POST',
            headers: { ...H, 'X-Forwarded-For': `198.51.100.${10 + i}` },
            body: '{}',
          });
          statuses.push(r.status);
          retryAfterFlags.push(!!r.headers.get('retry-after'));
          await r.arrayBuffer();
        }
        process.stdout.write(JSON.stringify({ ok: true, statuses, retryAfterFlags }) + '\n', () => { stub.close(); process.exit(0); });
        return;
      }
      throw new Error(`未知 http 子场景: ${scenario}`);
    } finally {
      if (inst) await inst.close();
      stub.close();
    }
  }

  throw new Error(`未知子进程模式: ${mode}`);
}

if (process.argv[2] === '--child') {
  childMain(process.argv[3], process.argv.slice(4)).catch((e) => {
    console.error((e && e.stack) || String(e));
    process.exit(1);
  });
} else {
  main().catch((e) => {
    console.error('测试主流程异常：', (e && e.stack) || e);
    clearTimeout(watchdog);
    process.exit(1);
  });
}

// ---------- 父进程测试框架 ----------
async function main() {
  const failures = [];
  let passed = 0;
  let total = 0;
  const tmpDirs = [];

  const check = (name, cond, detail = '') => {
    total += 1;
    if (cond) {
      passed += 1;
      console.log(`  ok   ${name}`);
    } else {
      failures.push(`${name}${detail ? ` —— ${detail}` : ''}`);
      console.log(`  FAIL ${name}${detail ? `  ${String(detail).slice(0, 240)}` : ''}`);
    }
  };

  const mkTmp = (tag) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `r1b-${tag}-`));
    tmpDirs.push(d);
    return d;
  };

  const baseEnv = (dir, extra = {}) => {
    const env = { ...process.env, ...INIT_ENV, DATA_DIR: dir, ...extra };
    delete env.ENCRYPTION_KEY;
    delete env.JWT_SECRET;
    return env;
  };

  const runChild = (mode, args, env, timeoutMs = 25000) => spawnSync(
    process.execPath, [SELF, '--child', mode, ...(args || [])],
    { env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
  );

  const parseOut = (r) => {
    const lines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith('{')) {
        try { return JSON.parse(lines[i]); } catch { /* 继续往前找 */ }
      }
    }
    return null;
  };

  const makeSeed = (tag) => {
    const dir = mkTmp(tag);
    const r = runChild('seed', [], baseEnv(dir));
    const info = parseOut(r);
    if (!info || !info.ok) throw new Error(`seed 失败 (${tag}): exit=${r.status} ${r.stderr || r.stdout}`);
    return { dir, info, cfgPath: path.join(dir, 'config.json'), bakPath: path.join(dir, 'config.json.bak') };
  };

  try {
    // ================= 1. TF-01 config 结构校验与 .bak 防污染 =================
    console.log('\n== 1. TF-01 / R1-A-01：config 结构校验与 .bak 防污染 ==');

    // 场景 A：主文件为合法 JSON null，.bak 健康
    {
      const s = makeSeed('a');
      const bakBefore = fs.readFileSync(s.bakPath, 'utf8');
      fs.writeFileSync(s.cfgPath, 'null');
      const r = runChild('load', [s.info.accountId], baseEnv(s.dir));
      const out = parseOut(r);
      check('TF-01 A：主文件 null 时进程正常启动恢复（不拒启也不换钥匙）', r.status === 0 && out && out.ok, `exit=${r.status} ${r.stderr || ''}`);
      check('TF-01 A：恢复的 encKey 与原 encKey 完全一致', !!out && out.encKey === s.info.encKey, `got=${out && out.encKey}`);
      const bakAfter = (() => { try { return fs.readFileSync(s.bakPath, 'utf8'); } catch { return ''; } })();
      let bakCfg = null;
      try { bakCfg = JSON.parse(bakAfter); } catch { /* ignore */ }
      check('TF-01 A：.bak 未被 null 或新密钥覆盖且字节未变',
        bakAfter === bakBefore && !!bakCfg && bakCfg.encKey === s.info.encKey, `bakAfter=${bakAfter.slice(0, 60)}`);
      check('TF-01 A：原有加密 Token 仍能解密出原明文', !!out && out.decrypted === PLAIN_TOKEN, `decryptErr=${out && out.decryptErr}`);
      check('TF-01 A：记录了一条 config.json 的恢复信息',
        !!out && Array.isArray(out.recoveries) && out.recoveries.some((x) => x && x.file === 'config.json' && x.fromBackup === true),
        JSON.stringify(out && out.recoveries));
    }

    // 场景 B1：主文件 null 且 .bak 缺失
    {
      const s = makeSeed('b1');
      fs.rmSync(s.bakPath, { force: true });
      fs.writeFileSync(s.cfgPath, 'null');
      const r = runChild('load', [s.info.accountId], baseEnv(s.dir));
      const errText = `${r.stderr || ''}\n${r.stdout || ''}`;
      check('TF-01 B1：主文件 null 且无 .bak 时拒启（非零退出）', r.status !== 0 && r.status !== null, `exit=${r.status}`);
      check('TF-01 B1：主文件保持原样 null 不被改写成新随机密钥配置', fs.readFileSync(s.cfgPath, 'utf8') === 'null');
      check('TF-01 B1：错误信息含可操作的拒启说明', /没有 config\.json\.bak 可回退/.test(errText) && /恢复办法/.test(errText), errText.slice(-200));
      check('TF-01 B1：不会建议复制不存在的 .bak', !/把 config\.json\.bak 复制成/.test(errText));
    }

    // 场景 B2：主文件 null 且 .bak 也是合法 JSON null
    {
      const s = makeSeed('b2');
      fs.writeFileSync(s.bakPath, 'null');
      fs.writeFileSync(s.cfgPath, 'null');
      const r = runChild('load', [s.info.accountId], baseEnv(s.dir));
      check('TF-01 B2：主文件与 .bak 均为 null 时拒启（.bak=null 不算可用备份）', r.status !== 0 && r.status !== null, `exit=${r.status}`);
      check('TF-01 B2：主文件 null 未被改写', fs.readFileSync(s.cfgPath, 'utf8') === 'null');
      check('TF-01 B2：.bak 的 null 未被改写/污染', fs.readFileSync(s.bakPath, 'utf8') === 'null');
    }

    // 场景 B3：主文件语法坏且 .bak 也是 null（旧代码 bakValue !== undefined 会误判恢复 null）
    {
      const s = makeSeed('b3');
      fs.writeFileSync(s.bakPath, 'null');
      fs.writeFileSync(s.cfgPath, '{ broken json');
      const r = runChild('load', [s.info.accountId], baseEnv(s.dir));
      check('TF-01 B3：主文件语法坏且 .bak=null 时拒启（不把 null 恢复回去）', r.status !== 0 && r.status !== null, `exit=${r.status}`);
      check('TF-01 B3：原主文件与坏 .bak 均未被改动',
        fs.readFileSync(s.cfgPath, 'utf8') === '{ broken json' && fs.readFileSync(s.bakPath, 'utf8') === 'null');
    }

    // 跨代 .bak：主文件 null，.bak 结构合法但 encKey 解不开 accounts.json → 拒启
    {
      const s = makeSeed('xgen');
      const badKeyBak = JSON.stringify({ ...JSON.parse(fs.readFileSync(s.bakPath, 'utf8')), encKey: cryptoHex() });
      fs.writeFileSync(s.bakPath, badKeyBak);
      fs.writeFileSync(s.cfgPath, 'null');
      const r = runChild('load', [s.info.accountId], baseEnv(s.dir));
      const errText = `${r.stderr || ''}\n${r.stdout || ''}`;
      check('TF-01 跨代 .bak：.bak 密钥解不开现有 accounts 密文时拒启', r.status !== 0 && r.status !== null && /解不开/.test(errText), `exit=${r.status} ${errText.slice(-160)}`);
      check('TF-01 跨代 .bak：拒启时主文件与 .bak 均未被改动',
        fs.readFileSync(s.cfgPath, 'utf8') === 'null' && fs.readFileSync(s.bakPath, 'utf8') === badKeyBak);
    }

    // 场景 C：其他合法 JSON 但非法结构
    for (const bad of ['[]', '"str"', '123', '{}']) {
      const s = makeSeed(`c-bak-${bad.length}`);
      const bakHealthy = fs.readFileSync(s.bakPath, 'utf8');
      fs.writeFileSync(s.cfgPath, bad);
      const r = runChild('load', [s.info.accountId], baseEnv(s.dir));
      const out = parseOut(r);
      check(`TF-01 C 有 .bak：主文件为 ${bad} 时从 .bak 恢复原 encKey`, r.status === 0 && out && out.encKey === s.info.encKey, `exit=${r.status} out=${JSON.stringify(out)}`);
      check(`TF-01 C 有 .bak：主文件为 ${bad} 时原 Token 仍可解密且 .bak 未被污染`,
        !!out && out.decrypted === PLAIN_TOKEN && fs.readFileSync(s.bakPath, 'utf8') === bakHealthy);

      // 无 .bak 分支：每个 case 重新独立目录
      const s2 = makeSeed(`c-nobak-${bad.length}`);
      fs.rmSync(s2.bakPath, { force: true });
      fs.writeFileSync(s2.cfgPath, bad);
      const r2 = runChild('load', [s2.info.accountId], baseEnv(s2.dir));
      check(`TF-01 C 无 .bak：主文件为 ${bad} 时拒启且原文件字节不变`,
        r2.status !== 0 && r2.status !== null && fs.readFileSync(s2.cfgPath, 'utf8') === bad,
        `exit=${r2.status} disk=${fs.readFileSync(s2.cfgPath, 'utf8').slice(0, 80)}`);
    }

    // 场景 D：迁移后健康 config.json（无 passHash/passSalt）不误拒
    {
      const s = makeSeed('migrated');
      const raw = JSON.parse(fs.readFileSync(s.cfgPath, 'utf8'));
      for (const k of ['passHash', 'passSalt', 'passN', 'mustChangePassword']) delete raw[k];
      fs.writeFileSync(s.cfgPath, JSON.stringify(raw, null, 2));
      const r = runChild('load', [s.info.accountId], baseEnv(s.dir));
      const out = parseOut(r);
      check('TF-01 D：迁移后无 passHash/passSalt 的健康 config.json 正常通过校验加载',
        !s.info.hasPassHash && r.status === 0 && out && out.encKey === s.info.encKey, `exit=${r.status} ${r.stderr || ''}`);
    }

    // m06 回归：语法坏主文件 + 无 .bak → fail-fast 原字节保留 + 精确文案
    {
      const dir = mkTmp('m06-missing');
      fs.writeFileSync(path.join(dir, 'config.json'), '{ broken json');
      const r = runChild('load', [], baseEnv(dir));
      const errText = `${r.stderr || ''}\n${r.stdout || ''}`;
      check('m06 回归：语法坏主文件且无 .bak 时非零退出', r.status !== 0 && r.status !== null, `exit=${r.status}`);
      check('m06 回归：原主文件字节保持 "{ broken json" 不变', fs.readFileSync(path.join(dir, 'config.json'), 'utf8') === '{ broken json');
      check('m06 回归：错误含「没有 config.json.bak 可回退」且不含「把 config.json.bak 复制成」',
        /没有 config\.json\.bak 可回退/.test(errText) && !/把 config\.json\.bak 复制成/.test(errText));
    }

    // m06 回归：语法坏主文件 + 健康 .bak → 恢复、日志含「已从 config.json.bak 恢复」、recoveries 有记录
    {
      const s = makeSeed('m06-recover');
      fs.writeFileSync(s.cfgPath, '{ broken json');
      const r = runChild('load', [s.info.accountId], baseEnv(s.dir));
      const out = parseOut(r);
      const allText = `${r.stderr || ''}\n${r.stdout || ''}`;
      check('m06 回归：语法坏主文件有健康 .bak 时恢复成功且日志含「已从 config.json.bak 恢复」',
        r.status === 0 && /已从 config\.json\.bak 恢复/.test(allText), `exit=${r.status} ${allText.slice(0, 200)}`);
      check('m06 回归：recoveries 结构兼容且原 Token 可解密',
        !!out && Array.isArray(out.recoveries) && out.recoveries.some((x) => x && x.file === 'config.json' && x.fromBackup === true && x.rebuilt === true)
          && out.decrypted === PLAIN_TOKEN, JSON.stringify(out && out.recoveries));
    }

    // ================= 2. A-06 / TF-06 / G-15 双 Map 防互驱逐 =================
    console.log('\n== 2. A-06 / TF-06 / G-15：写限流双 Map 防互驱逐（默认 cap=120） ==');
    {
      // 默认 WRITE_RATE_PER_MIN=120，绝不设 100000 改变前提
      const env = baseEnv(mkTmp('ratelimit'));
      delete env.WRITE_RATE_PER_MIN; // 走模块默认 120
      const r = runChild('ratelimit', [], env);
      const out = parseOut(r);
      check('A-06：子进程默认 cap=120 下完成测试', r.status === 0 && out && out.cap === 120, `exit=${r.status} out=${r.stdout} ${r.stderr || ''}`);
      if (out) {
        check('A-06 场景 1：受害者洪泛前已用满整桶（额外请求返回 false）',
          out.initialAllowed === out.cap && out.beforeFloodExtra === false, JSON.stringify(out));
        check('A-06 场景 1：10500 个伪造 IP 洪泛未重置受害者纯用户桶（洪泛后放行 0 次，总放行不超 cap）',
          out.allowedAfterFlood === 0 && out.totalVictimAllowed <= out.cap,
          `洪泛后放行 ${out.allowedAfterFlood} 次，受害者累计放行 ${out.totalVictimAllowed} 次（cap=${out.cap}）`);
        check('A-06 场景 2：纯用户桶跨 IP 限额仍生效（150 个不同 IP 对同一用户总放行恰为 cap）',
          out.crossIpAllowed === out.cap, `crossIpAllowed=${out.crossIpAllowed} cap=${out.cap}`);
        check('A-06：http-ratelimit 既有导出键全部保留', out.exportKeysOk === true);
      }
    }

    // ================= 3. C-08 只读 POST 免写桶 + 双桶 HTTP 集成 =================
    console.log('\n== 3. C-08 / TF-27：只读语义 POST 免写桶 + 双桶限额 HTTP 集成 ==');
    {
      const dir = mkTmp('http-ro');
      const r = runChild('http', ['readonly-post'], baseEnv(dir, { WRITE_RATE_PER_MIN: '5' }), 40000);
      const out = parseOut(r);
      check('C-08：只读 POST 测试子进程正常完成并登录成功', r.status === 0 && out && out.loginOk === true, `exit=${r.status} ${r.stderr || r.stdout}`);
      if (out) {
        check('C-08：20 个只读语义 POST（ticket / analytics）全部不是 429',
          out.roStatuses.length === 20 && out.roStatuses.every((s) => s !== 429), `roStatuses=${out.roStatuses.join(',')}`);
        check('C-08：只读 POST 未扣写桶——随后前 5 个真实写探针均非 429、第 6 个 429 且带 retry-after',
          out.writeStatuses.slice(0, 5).every((s) => s !== 429) && out.writeStatuses[5] === 429 && out.writeRetryAfter[5] === true,
          `writeStatuses=${out.writeStatuses.join(',')} retryAfter=${out.writeRetryAfter.join(',')}`);
        check('C-08 回归：写桶超限后 GET /api/accounts 仍为 200', out.readStatus === 200, String(out.readStatus));
      }
    }

    {
      const dir = mkTmp('http-xip');
      const r = runChild('http', ['cross-ip'], baseEnv(dir, { WRITE_RATE_PER_MIN: '5' }), 40000);
      const out = parseOut(r);
      check('C-08 双桶：跨 XFF 测试子进程正常完成', r.status === 0 && out && Array.isArray(out.statuses), `exit=${r.status} ${r.stderr || r.stdout}`);
      if (out) {
        check('C-08 双桶：TRUST_PROXY=1 下同一用户换 6 个不同 XFF 仍受纯用户桶限额（前 5 非 429、第 6 次 429 带 retry-after）',
          out.statuses.slice(0, 5).every((s) => s !== 429) && out.statuses[5] === 429 && out.retryAfterFlags[5] === true,
          `statuses=${out.statuses.join(',')}`);
      }
    }
  } catch (e) {
    failures.push(`测试框架未捕获异常：${(e && e.stack) || e}`);
    console.error('测试框架未捕获异常：', e);
  } finally {
    for (const d of tmpDirs) {
      try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* 尽力清理 */ }
    }
  }

  console.log(`\n==== R1-B 汇总：通过断言 ${passed}/${total}，失败 ${failures.length} 项 ====`);
  if (failures.length) {
    console.log('失败明细：');
    for (const f of failures) console.log(`  - ${f}`);
  }
  clearTimeout(watchdog);
  process.exit(failures.length ? 1 : 0);
}

function cryptoHex() {
  return require('node:crypto').randomBytes(32).toString('hex');
}
