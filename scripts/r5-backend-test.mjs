// scripts/r5-backend-test.mjs — R5-A 后端缺陷修复回归（零外部依赖，先红后绿）
// 覆盖：
//  1. L1:b6f758  logforward 瞬时 DNS 失败不永久 off、保留队列恢复投递、SSRF 丢队列计入 stats.dropped
//  2. Q1-07       logforward flush 租约失效守卫（失效后不再 splice/重试，未确认批次回队列）与正常批量排空
//  3. L1:367ceb   helpers.js 受限域名列表 fetchPage 网络 reject 与非 2xx 统一处理、unhandledRejection===0、正常分页聚合
//  4. G-19        zoneaccess.js nameOf single-flight（40 并发冷查同 zone 仅 1 次上游、只扣 1 次预算、全部放行）
//  5. G-24/Q1-11  死代码清理（resolveAllowed / parseOk / __internals）与批量仅 admin 兼容（editor/viewer 403、admin 200）
//  6. session.js  /password SCRYPT_BUSY→503+Retry-After:2、setUserPassword null→409、正常改密 200
//  7. Q1-13/Q1-12 UA 使用 APP_VERSION、maskAccessKey 统一掩码逐字符一致
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const watchdog = setTimeout(() => { console.error('R5-A HARD TIMEOUT'); process.exit(3); }, 110000);

let pass = 0;
let fail = 0;
const cases = [];
function test(name, fn) { cases.push({ name, fn }); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms = 5000, step = 40) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  return null;
}

/** 用 VM 直接加载磁盘真实 CJS 模块并注入最小依赖桩（不改动产品文件） */
function loadVm(rel, { mocks = {}, env = {} } = {}) {
  const abs = path.join(ROOT, rel);
  const src = fs.readFileSync(abs, 'utf8');
  const mod = { exports: {} };
  const localRequire = createRequire(abs);
  const sandbox = {
    console, Buffer, URL, URLSearchParams,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
  };
  const fn = vm.runInNewContext(
    `(function (require, module, exports, process, console) {\n${src}\n})`,
    sandbox,
    { filename: abs, timeout: 10000 },
  );
  const req = (spec) => (Object.prototype.hasOwnProperty.call(mocks, spec) ? mocks[spec] : localRequire(spec));
  fn(req, mod, mod.exports, { env: { ...process.env, ...env } }, sandbox.console);
  return mod.exports;
}

/** 子进程隔离 env 执行一段脚本：脚本须把 JSON 结果写入 DATA_DIR/result.json，父进程负责清理临时目录 */
function runChild(code, extraEnv = {}, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-r5a-'));
    const resultFile = path.join(tmp, 'result.json');
    let child = null;
    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanupDir = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      setTimeout(cleanupDir, 500).unref();
      reject(new Error(`子进程超时(${timeoutMs}ms)\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, timeoutMs);

    child = spawn(process.execPath, ['-e', code], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATA_DIR: tmp,
        LOG_FORWARD_URL: '',
        SCRYPT_N: '1024',
        WRITE_RATE_PER_MIN: '100000',
        ALERT_INTERVAL_MS: '600000',
        TRUST_PROXY: '0',
        REQUIRE_TLS: '0',
        PUBLIC_ORIGIN: '',
        METRICS_TOKEN: '',
        ALLOW_TOKEN_MGMT: '0',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupDir();
      reject(e);
    });
    child.on('exit', (codeNum, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (codeNum !== 0) {
          reject(new Error(`子进程退出码=${codeNum} signal=${signal}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
          return;
        }
        if (!fs.existsSync(resultFile)) {
          reject(new Error(`子进程未写出 result.json\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
          return;
        }
        resolve(JSON.parse(fs.readFileSync(resultFile, 'utf8')));
      } finally {
        cleanupDir();
      }
    });
  });
}

/** 起本地 CF HTTP 桩的公共片段（子进程内代码复用） */
const CHILD_HTTP_HELPERS = `
function httpJson(url, opts) {
  const o = opts || {};
  return fetch(url, {
    method: o.method || 'GET',
    headers: Object.assign(
      o.body !== undefined ? { 'Content-Type': 'application/json' } : {},
      o.token ? { Authorization: 'Bearer ' + o.token } : {}
    ),
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  }).then(async (r) => {
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json, xUpstream: r.headers.get('x-upstream') };
  });
}
function writeResult(obj) {
  require('node:fs').writeFileSync(
    require('node:path').join(process.env.DATA_DIR, 'result.json'),
    JSON.stringify(obj)
  );
}
async function closeSrv(srv) {
  if (!srv) return;
  try { srv.closeAllConnections(); } catch {}
  await new Promise((r) => { try { srv.close(r); } catch { r(); } });
}
`;

// ==================== 7. Q1-12 统一掩码 & Q1-13 UA ====================
function baselineMask(s) {
  const str = String(s || '');
  return str.length > 10 ? `${str.slice(0, 6)}…${str.slice(-4)}` : str;
}

test('Q1-12 util.maskAccessKey 边界逐字符与基线一致（空/null/undefined/10/11/20 位）', () => {
  const util = require('../server/util');
  assert.equal(typeof util.maskAccessKey, 'function', 'util.maskAccessKey 未导出');
  for (const s of ['', null, undefined, 'abc12', '1234567890', '12345678901', 'ABCDEFGHIJKLMNOPQRST']) {
    assert.equal(util.maskAccessKey(s), baselineMask(s), `入参 ${String(s)} 掩码不符`);
  }
  assert.equal(util.maskAccessKey('12345678901'), '123456…8901');
});

test('Q1-12 store.publicAccount 与 autobackup 掩码与基线一致（既有行为回归）', () => {
  const { publicAccount } = require('../server/store/accounts');
  for (const k of ['', '1234567890', '12345678901', 'AKIA1234567890WXYZ']) {
    const acc = publicAccount({
      id: 'a1', name: 'n', createdAt: '2026-01-01T00:00:00.000Z',
      r2: { accessKeyId: k, endpoint: 'https://r2.example.com' },
    });
    if (k) assert.equal(acc.r2.accessKeyIdMasked, baselineMask(k));
    else assert.equal(acc.r2, null);
  }

  // autobackup publicState 的掩码视图（VM 注入 store 状态，避免写盘）
  const makeFakeState = (key) => ({
    enabled: false, target: 's3', intervalHours: 24, retain: 3, prefix: 'backups/',
    s3: { endpoint: 'https://r2.example.com', region: 'auto', bucket: 'b', accessKeyId: key },
    webdav: {}, passphrase: null,
  });
  const realUtil = require('../server/util');
  const abTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-r5a-ab-'));
  try {
    for (const k of ['12345678901', 'AKIA1234567890WXYZ']) {
      const raw = makeFakeState(k);
      const mod = loadVm('server/autobackup.js', {
        mocks: {
          './store': {
            readDataFile: () => raw, writeDataFile: () => {}, openField: () => '',
            sealField: () => '', readDataJson: () => null,
          },
          './autobackup-config': {
            FILE: 'autobackup.json', AAD_SECRET: 's', AAD_WEBDAV: 'w', AAD_PASS: 'p',
            KEY_RE: /^[a-zA-Z0-9/_-]+$/, PASS_ENV: 'AUTOBACKUP_PASSPHRASE', PASS_FILE_ENV: 'X', CMD_ENV: 'Y',
            BUCKET_RE: /^[a-z0-9.-]+$/, normalize: (x) => x, checkPrefix: (p) => p,
          },
          './autobackup-pass': {
            cmdConfigured: () => false, loadPassCommand: async () => '', externalPass: () => ({ pending: false }),
            externalSourceConfigured: () => false, hasPassphrase: () => false, resolvePassphrase: async () => '',
            setResolvedHook: () => {},
          },
          './autobackup-ops': {
            stamp: () => '', listOwn: async () => [], pruneOld: async () => {},
            webdavDirUrl: () => '', pruneWebdav: async () => {},
          },
          './lease': { createLease: () => ({ held: false, tryAcquire: () => ({ busy: true }), release: () => {} }) },
          './util': realUtil,
        },
        env: { DATA_DIR: abTmp },
      });
      assert.equal(mod.publicState().s3.accessKeyIdMasked, baselineMask(k), `autobackup 掩码不符 key=${k}`);
    }
  } finally {
    try { fs.rmSync(abTmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('Q1-12 autobackup.__internals 零引用后移除导出', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/autobackup.js'), 'utf8');
  assert.ok(!src.includes('__internals'), 'autobackup.js 仍包含 __internals');
});

const UA_CHILD = `
const http = require('node:http');
(async () => {
  let seenUa = '';
  const srv = http.createServer((req, res) => {
    seenUa = String(req.headers['user-agent'] || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, result: [] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.CF_API_HOST = '127.0.0.1';
  process.env.CF_API_PORT = String(srv.address().port);
  process.env.CF_API_PROTO = 'http';
  process.env.CF_API_BASE = '/client/v4';
  try {
    const { APP_VERSION } = require('./server/util');
    const { cfRequest } = require('./server/cf');
    const r = await cfRequest({ token: 'ua-token', method: 'GET', path: '/zones' });
    if (r.status !== 200) throw new Error('CF 桩请求非 200: ' + r.status);
    require('node:fs').writeFileSync(
      require('node:path').join(process.env.DATA_DIR, 'result.json'),
      JSON.stringify({ ua: seenUa, appVersion: APP_VERSION })
    );
  } finally {
    await new Promise((r) => srv.close(r));
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
`;

test('Q1-13 cf.js User-Agent 使用 APP_VERSION 且格式后缀不变', async () => {
  const out = await runChild(UA_CHILD);
  assert.equal(out.ua, `cf-console/${out.appVersion} (+self-hosted)`, `UA 不符: ${out.ua}`);
  assert.equal(out.ua.includes('cf-console/2.0'), false, `UA 仍含硬编码旧版本: ${out.ua}`);
});

// ==================== 6. session.js /password ====================
function makeSessionVm({ verifyFn, setUserPasswordFn }) {
  const calls = { verify: 0, setPw: 0, audit: [] };
  let body = { oldPassword: 'OldPass12345', newPassword: 'NextPass67890' };
  const mod = loadVm('server/routes/session.js', {
    mocks: {
      './http': {
        SESSION_TTL: 3600,
        clientIp: () => '127.0.0.1',
        json: (res, status, obj, headers) => {
          res.status = status; res.body = obj; res.headers = headers || {};
          return true;
        },
        metricsBody: () => '',
        readJsonBody: async () => body,
      },
      './helpers': {
        validatePassword: (pw, username, oldPw) => {
          if (pw.length < 10 || pw.length > 128 || pw === oldPw) return '密码不合规';
          if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return '密码需包含字母与数字';
          if (String(pw).toLowerCase().includes(String(username).toLowerCase())) return '密码不得包含用户名';
          return null;
        },
      },
      '../store': {
        setUserPassword: async (id, pw) => { calls.setPw += 1; return setUserPasswordFn(id, pw); },
        audit: (rec) => { calls.audit.push(rec); },
        getConfig: () => ({ jwtSecret: 'jwt-secret-test' }),
      },
      '../crypto': {
        randomId: () => 'jti-fixed',
        signSession: (payload) => `signed.${payload.u}.${payload.sv}`,
        verifyPasswordAsync: async (...args) => { calls.verify += 1; return verifyFn(...args); },
      },
      '../util': { APP_VERSION: '5.33.0' },
    },
  });
  return {
    calls,
    setBody: (b) => { body = b; },
    run: () => {
      const res = { status: 0, body: null, headers: {} };
      const ctx = {
        req: {}, res, url: new URL('http://localhost/api/password'),
        p: '/password', method: 'POST',
        auth: {
          role: 'admin',
          user: { id: 'u1', username: 'alice', passSalt: 'salt', passHash: 'hash', passN: 1024, sessionVersion: 2 },
        },
      };
      return mod.handle(ctx).then(() => res);
    },
  };
}

test('session.js /password verifyPasswordAsync 抛 SCRYPT_BUSY → 503 + Retry-After:2 且不写库', async () => {
  const h = makeSessionVm({
    verifyFn: async () => { const e = new Error('密码校验任务繁忙，请稍后重试'); e.code = 'SCRYPT_BUSY'; e.status = 503; throw e; },
    setUserPasswordFn: async () => { throw new Error('不应调用 setUserPassword'); },
  });
  const res = await h.run();
  assert.equal(res.status, 503, `期望 503，实际 ${res.status} body=${JSON.stringify(res.body)}`);
  assert.equal(res.headers['Retry-After'], '2');
  assert.equal(res.body.error, '验证繁忙，请稍后重试');
  assert.equal(h.calls.setPw, 0);
  assert.equal(h.calls.audit.length, 0);
});

test('session.js /password setUserPassword 返回 null → 409 不发 token 不写成功审计', async () => {
  const h = makeSessionVm({
    verifyFn: async () => true,
    setUserPasswordFn: async () => null,
  });
  const res = await h.run();
  assert.equal(res.status, 409, `期望 409，实际 ${res.status} body=${JSON.stringify(res.body)}`);
  assert.equal(res.body && res.body.token, undefined, '409 时不应返回 token');
  assert.equal(h.calls.audit.filter((a) => a.action === 'password-change').length, 0, '409 不应写改密成功审计');
});

test('session.js /password 正常改密仍 200 并签发新 token（基线回归）', async () => {
  const h = makeSessionVm({
    verifyFn: async () => true,
    setUserPasswordFn: async () => ({ username: 'alice', sessionVersion: 3 }),
  });
  const res = await h.run();
  assert.equal(res.status, 200, `期望 200，实际 ${res.status}`);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.token, 'signed.alice.3');
  assert.equal(h.calls.audit.filter((a) => a.action === 'password-change').length, 1);
});

// ==================== 4. G-19 zoneaccess nameOf single-flight ====================
const ZONE_FLIGHT_CHILD = `
const http = require('node:http');
${CHILD_HTTP_HELPERS}
(async () => {
  const hitsByPath = {};
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const m = /^\\/client\\/v4\\/zones\\/([a-f0-9]{32})$/.exec(u.pathname);
    if (m) {
      hitsByPath[m[1]] = (hitsByPath[m[1]] || 0) + 1;
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          result: { id: m[1], name: 'sub-' + m[1].slice(0, 6) + '.example.com' },
        }));
      }, 50);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, errors: [{ message: 'not found' }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.CF_API_HOST = '127.0.0.1';
  process.env.CF_API_PORT = String(srv.address().port);
  process.env.CF_API_PROTO = 'http';
  process.env.CF_API_BASE = '/client/v4';
  try {
    const store = require('./server/store');
    store.loadConfig();
    const acc = store.addAccount({ name: 'flight-acc', token: 'tok-flight-123456' });
    const za = require('./server/zoneaccess');
    const zoneA = 'a'.repeat(32);
    const zoneB = 'b'.repeat(32);
    const user = {
      role: 'viewer',
      scope: {
        all: false, accountIds: [acc.id], zoneMode: 'list', zoneIds: [],
        zonePatterns: ['*.example.com'],
      },
    };
    const resultsA = await Promise.all(Array.from({ length: 40 }, () => za.allows(user, acc.id, zoneA)));
    const hitsAAfter40 = hitsByPath[zoneA] || 0;
    // 缓存命中不重复打上游
    const cached = await Promise.all(Array.from({ length: 10 }, () => za.nameOf(acc.id, zoneA)));
    const hitsAAfterCache = hitsByPath[zoneA] || 0;
    // 不同 zoneId 并发各自反查一次
    const resultsB = await Promise.all(Array.from({ length: 8 }, () => za.allows(user, acc.id, zoneB)));
    writeResult({
      hitsA: hitsAAfter40,
      trueA: resultsA.filter(Boolean).length,
      cachedAllMatch: cached.every((n) => n === 'sub-' + zoneA.slice(0, 6) + '.example.com'),
      hitsAAfterCache,
      hitsB: hitsByPath[zoneB] || 0,
      allBTrue: resultsB.every(Boolean),
    });
  } finally {
    await closeSrv(srv);
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
`;

test('G-19 nameOf single-flight：ZONE_LOOKUP_PER_MIN=20 下 40 并发冷查同 zone 仅 1 次上游且全放行', async () => {
  const out = await runChild(ZONE_FLIGHT_CHILD, { ZONE_LOOKUP_PER_MIN: '20' });
  assert.equal(out.hitsA, 1, `40 并发冷查上游反查次数应为 1，实际 ${out.hitsA}`);
  assert.equal(out.trueA, 40, `40 个并发判定应全部 true（无预算误拒），实际 true=${out.trueA}`);
  assert.equal(out.cachedAllMatch, true, '缓存命中返回的域名不符');
  assert.equal(out.hitsAAfterCache, 1, '缓存命中后仍重复打上游');
  assert.equal(out.hitsB, 1, `另一 zone 并发反查应 single-flight 为 1 次，实际 ${out.hitsB}`);
  assert.equal(out.allBTrue, true, '另一 zone 并发判定应全部放行');
});

// ==================== 3. L1:367ceb helpers fetchPage 不 reject / 非 2xx 一致 ====================
const HELPERS_CHILD = `
const http = require('node:http');
${CHILD_HTTP_HELPERS}
(async () => {
  const Z1 = '1'.repeat(32), Z2 = '2'.repeat(32), Z3 = '3'.repeat(32);
  const zones = { 1: { id: Z1, name: 'z1.example.com' }, 2: { id: Z2, name: 'z2.example.com' }, 3: { id: Z3, name: 'z3.example.com' } };
  const stub = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const scenario = u.searchParams.get('case');
    const pg = Number(u.searchParams.get('page') || '1');
    const sendJson = (status, obj) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/client/v4/zones') {
      if (scenario === 'neterr') {
        if (pg === 1) return sendJson(200, { success: true, result: [zones[1]], result_info: { page: 1, per_page: 50, total_pages: 3, total_count: 3 } });
        const delay = pg === 2 ? 20 : 90;
        return setTimeout(() => { try { req.socket.destroy(); } catch {} }, delay);
      }
      if (scenario === 'http503') {
        if (pg === 1) return sendJson(200, { success: true, result: [zones[1]], result_info: { page: 1, per_page: 50, total_pages: 3, total_count: 3 } });
        const delay = pg === 2 ? 10 : 90;
        return setTimeout(() => sendJson(503, { success: false, errors: [{ message: 'stub upstream 503 page ' + pg }] }), delay);
      }
      return sendJson(200, {
        success: true,
        result: zones[pg] ? [zones[pg]] : [],
        result_info: { page: pg, per_page: 50, total_pages: 3, total_count: 3 },
      });
    }
    return sendJson(404, { success: false, errors: [{ message: 'no stub route' }] });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  process.env.CF_API_HOST = '127.0.0.1';
  process.env.CF_API_PORT = String(stub.address().port);
  process.env.CF_API_PROTO = 'http';
  process.env.CF_API_BASE = '/client/v4';

  let unhandled = 0;
  const onRej = () => { unhandled += 1; };
  process.on('unhandledRejection', onRej);

  const store = require('./server/store');
  const acc = store.addAccount({ name: 'zones-acc', token: 'tok-zones-123456' });
  const inst = await require('./server/index.js').start({ port: 0, host: '127.0.0.1' });
  const base = 'http://127.0.0.1:' + inst.port;
  try {
    const lg = await httpJson(base + '/api/login', {
      method: 'POST', body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
    });
    if (lg.status !== 200) throw new Error('admin 登录失败: ' + lg.text);
    const H = { token: lg.json.token };
    const VIEW_PASS = 'ViewerPass-778899';
    const mk = await httpJson(base + '/api/users', {
      method: 'POST', token: H.token,
      body: {
        username: 'restrictedvw', password: VIEW_PASS, role: 'viewer',
        accountIds: [acc.id], zoneMode: 'list', zoneIds: [Z1, Z2, Z3],
      },
    });
    if (mk.status !== 200) throw new Error('创建受限用户失败: ' + mk.text);
    const uid = mk.json.user.id;
    const put = await httpJson(base + '/api/users/' + uid, {
      method: 'PUT', token: H.token, body: { password: VIEW_PASS },
    });
    if (put.status !== 200) throw new Error('重置受限用户密码失败: ' + put.text);
    const vlg = await httpJson(base + '/api/login', {
      method: 'POST', body: { username: 'restrictedvw', password: VIEW_PASS },
    });
    if (vlg.status !== 200) throw new Error('受限用户登录失败: ' + vlg.text);
    const vt = vlg.json.token;

    const url = base + '/api/cf/' + acc.id + '/zones?per_page=50&';
    const neterr = await httpJson(url + 'case=neterr', { token: vt });
    const http503 = await httpJson(url + 'case=http503', { token: vt });
    const normal = await httpJson(url + 'case=normal', { token: vt });
    await new Promise((r) => setTimeout(r, 400));
    writeResult({ neterr, http503, normal, unhandled });
  } finally {
    process.off('unhandledRejection', onRej);
    await inst.close();
    await closeSrv(stub);
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
`;

test('L1:367ceb 受限 /zones 网络 reject 与非 2xx 走同一上游错误路径且 unhandledRejection===0，正常分页聚合正确', async () => {
  const out = await runChild(HELPERS_CHILD, { ADMIN_PASSWORD: 'AdminPass-55667788' });
  // HTTP 503 非 2xx：按上游状态透传 503（既有行为，不应是 500）
  assert.equal(out.http503.status, 503, `HTTP 503 场景期望 503，实际 ${out.http503.status}: ${out.http503.text}`);
  // 网络 reject（socket.destroy）：映射为 502（网关/上游错误），不能落到 router 500「服务器内部错误」
  assert.ok(
    out.neterr.status === 502 || out.neterr.status === 504,
    `网络 reject 场景期望 502/504，实际 ${out.neterr.status}: ${out.neterr.text}`,
  );
  assert.notEqual(out.neterr.status, 500);
  assert.ok(!String(out.neterr.text).includes('服务器内部错误'), `网络 reject 落入兜底 500 文案: ${out.neterr.text}`);
  assert.equal(out.neterr.xUpstream, 'cloudflare', '网络 reject 响应应带 X-Upstream: cloudflare（与 scan.error 分支一致）');
  assert.equal(out.unhandled, 0, `不应产生 unhandledRejection，实际 ${out.unhandled} 次`);
  // 正常 3 页聚合
  assert.equal(out.normal.status, 200, `正常分页期望 200，实际 ${out.normal.status}: ${out.normal.text}`);
  assert.equal(out.normal.json.result.length, 3, '应聚合出 3 页中全部 3 个授权域名');
  assert.equal(out.normal.json.result_info.total_count, 3);
  assert.equal(out.normal.json.result_info.filtered, true);
});

// ==================== 5. G-24 批量仅 admin 与死导出清理 ====================
test('G-24/Q1-11 静态与导出检查：resolveAllowed 移除、parseOk 仅内部使用、ops.js 不再引用 resolveAllowed', () => {
  const opsSrc = fs.readFileSync(path.join(ROOT, 'server/routes/ops.js'), 'utf8');
  assert.ok(!opsSrc.includes('resolveAllowed'), 'ops.js 仍引用 resolveAllowed');
  // R3 告警取消重试行必须原样保留
  const cancelLines = opsSrc.split('\n').filter((l) => l.includes('cancelRuleRetries'));
  assert.equal(cancelLines.length, 2, 'ops.js 中 R3 cancelRuleRetries 两行必须保留');
  const zaSrc = fs.readFileSync(path.join(ROOT, 'server/zoneaccess.js'), 'utf8');
  assert.ok(!zaSrc.includes('resolveAllowed'), 'zoneaccess.js 仍含 resolveAllowed');
  assert.ok(!opsSrc.includes('zoneAccess.resolveAllowed'));

  // 在子进程里检查运行时导出（避免在父进程初始化 store）
  return runChild(`
    const za = require('./server/zoneaccess');
    const helpers = require('./server/routes/helpers');
    require('node:fs').writeFileSync(
      require('node:path').join(process.env.DATA_DIR, 'result.json'),
      JSON.stringify({ hasResolveAllowed: 'resolveAllowed' in za, hasParseOkExport: 'parseOk' in helpers, hasAuditFilters: typeof helpers.auditFilters === 'function' })
    );
    process.exit(0);
  `).then((out) => {
    assert.equal(out.hasResolveAllowed, false, 'zoneaccess 仍导出 resolveAllowed');
    assert.equal(out.hasParseOkExport, false, 'helpers 仍导出 parseOk');
    assert.equal(out.hasAuditFilters, true, 'helpers 其他导出必须保留');
  });
});

const BATCH_CHILD = `
const http = require('node:http');
${CHILD_HTTP_HELPERS}
(async () => {
  const stub = http.createServer((req, res) => {
    if (req.method === 'POST' && /^\\/client\\/v4\\/zones\\/[a-f0-9]{32}\\/purge_cache$/.test(req.url)) {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, result: { id: 'ok' } }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, errors: [{ message: 'not found' }] }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  process.env.CF_API_HOST = '127.0.0.1';
  process.env.CF_API_PORT = String(stub.address().port);
  process.env.CF_API_PROTO = 'http';
  process.env.CF_API_BASE = '/client/v4';

  const store = require('./server/store');
  const acc = store.addAccount({ name: 'batch-acc', token: 'tok-batch-123456' });
  const inst = await require('./server/index.js').start({ port: 0, host: '127.0.0.1' });
  const base = 'http://127.0.0.1:' + inst.port;
  try {
    const lg = await httpJson(base + '/api/login', {
      method: 'POST', body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
    });
    if (lg.status !== 200) throw new Error('admin 登录失败: ' + lg.text);
    const at = lg.json.token;
    const mkUser = async (username, role, extra) => {
      const pw = 'UserPass-998877';
      const r = await httpJson(base + '/api/users', {
        method: 'POST', token: at,
        body: Object.assign({ username, password: pw, role, accountIds: [acc.id] }, extra || {}),
      });
      if (r.status !== 200) throw new Error('创建用户失败: ' + r.text);
      const uid = r.json.user.id;
      const put = await httpJson(base + '/api/users/' + uid, { method: 'PUT', token: at, body: { password: pw } });
      if (put.status !== 200) throw new Error('改密失败: ' + put.text);
      const uLg = await httpJson(base + '/api/login', { method: 'POST', body: { username, password: pw } });
      if (uLg.status !== 200) throw new Error('用户登录失败: ' + uLg.text);
      return uLg.json.token;
    };
    const editorTok = await mkUser('batcheditor', 'editor', {
      writeAreas: ['dns', 'cache', 'workers', 'kv', 'r2', 'd1', 'pages'],
    });
    const viewerTok = await mkUser('batchviewer', 'viewer', {});

    const url = base + '/api/batch/' + acc.id + '/zones';
    const body = { action: 'purge_cache', zoneIds: ['1'.repeat(32), '2'.repeat(32)] };
    const editor = await httpJson(url, { method: 'POST', token: editorTok, body });
    const viewer = await httpJson(url, { method: 'POST', token: viewerTok, body });
    const admin = await httpJson(url, { method: 'POST', token: at, body });
    writeResult({
      editorStatus: editor.status, viewerStatus: viewer.status,
      adminStatus: admin.status, adminJson: admin.json,
    });
  } finally {
    await inst.close();
    await closeSrv(stub);
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
`;

test('G-24 真实 HTTP：writeAreaOf 为 null，全 writeAreas editor/viewer 批量均 403，admin 200 且字段兼容', async () => {
  const { writeAreaOf } = require('../server/path-policy');
  assert.equal(writeAreaOf('/batch/abc123/zones'), null);
  const out = await runChild(BATCH_CHILD, { ADMIN_PASSWORD: 'AdminPass-55667788' });
  assert.equal(out.editorStatus, 403, `editor 批量应 403，实际 ${out.editorStatus}`);
  assert.equal(out.viewerStatus, 403, `viewer 批量应 403，实际 ${out.viewerStatus}`);
  assert.equal(out.adminStatus, 200, `admin 批量应 200，实际 ${out.adminStatus}`);
  assert.equal(out.adminJson.total, 2);
  assert.equal(out.adminJson.okCount, 2);
  assert.equal(out.adminJson.failCount, 0);
  assert.equal(Array.isArray(out.adminJson.results), true);
  assert.equal(out.adminJson.results.every((r) => r.ok === true), true);
  assert.equal(out.adminJson.action, 'purge_cache');
});

// ==================== 1 & 2. logforward：瞬时 DNS 与 Q1-07 租约守卫 ====================
function makeFakeLease() {
  const state = { held: false, token: 0 };
  return {
    state,
    get held() { return state.held; },
    tryAcquire() {
      if (state.held) return { busy: true, age: 0, startedAt: Date.now() };
      state.token += 1;
      state.held = true;
      return { busy: false, token: state.token, startedAt: Date.now() };
    },
    release(token) {
      if (token !== state.token) return false;
      state.held = false;
      return true;
    },
  };
}

function postToLocalReceiver(receiverPort) {
  return (opts) => {
    const { options, body } = opts;
    return new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port: receiverPort,
        method: 'POST',
        path: options.path,
        headers: Object.assign({}, options.headers, { Host: `127.0.0.1:${receiverPort}` }),
        timeout: 3000,
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => resolve({ ok: false, status: 0, error: e.message }));
      req.end(body);
    });
  };
}

test('L1:b6f758 首次 EAI_AGAIN 不永久 off、队列保留，DNS 恢复后积压日志送达本地 HTTP 接收桩', async () => {
  const got = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { got.push(raw); res.writeHead(204); res.end(); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const receiverPort = srv.address().port;

  let dnsFail = true;
  const dnsMock = {
    promises: {
      lookup: async () => {
        if (dnsFail) throw Object.assign(new Error('queryA EAI_AGAIN logs.example.test'), { code: 'EAI_AGAIN' });
        return [{ address: '93.184.216.34' }];
      },
    },
  };
  try {
    const mod = loadVm('server/logforward.js', {
      env: {
        LOG_FORWARD_URL: 'https://logs.example.test/logs',
        ALERT_ALLOW_HTTP: '',
        ALERT_ALLOW_PRIVATE: '',
        LOG_FORWARD_BATCH: '1',
        LOG_FORWARD_QUEUE_MAX: '50',
      },
      mocks: {
        'node:dns': dnsMock,
        './pinned-post': { postBounded: postToLocalReceiver(receiverPort) },
      },
    });
    mod.emit('audit', { action: 'a1' });
    mod.emit('audit', { action: 'a2' });
    mod.emit('audit', { action: 'a3' });
    await waitFor(() => /域名解析失败/.test(mod.info().lastError), 3000);

    const during = mod.info();
    assert.equal(during.configured, true, `瞬时 DNS 失败后 mode 不应变为永久 off: ${JSON.stringify(during)}`);
    assert.equal(during.queued, 3, `瞬时 DNS 失败不应清空队列，实际 queued=${during.queued}`);
    assert.equal(during.dropped, 0, `队列未丢弃时 dropped 不应增加，实际 ${during.dropped}`);

    dnsFail = false;
    mod.emit('audit', { action: 'a4' });
    const recovered = await waitFor(() => {
      const s = mod.info();
      return s.sent === 4 && s.queued === 0 ? s : null;
    }, 5000);
    assert.ok(recovered, `DNS 恢复后队列未排空投递: ${JSON.stringify(mod.info())}`);
    assert.equal(recovered.configured, true);
    assert.equal(got.length, 4, `本地接收桩应收到 4 个请求，实际 ${got.length}`);
    const seqs = got.map((raw) => JSON.parse(raw.trim()).seq).sort((a, b) => a - b);
    assert.deepEqual(seqs, [1, 2, 3, 4]);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
});

test('L1:b6f758 SSRF/私网解析拒绝仍永久关闭（兼容 m10）且清空的队列条数全部计入 stats.dropped', async () => {
  let releaseLookup;
  const lookupGate = new Promise((r) => { releaseLookup = r; });
  let lookupCalls = 0;
  const postCalls = [];
  const fakeLease = makeFakeLease();
  const mod = loadVm('server/logforward.js', {
    env: {
      LOG_FORWARD_URL: 'https://ssrf.example.test/logs',
      ALERT_ALLOW_PRIVATE: '',
      LOG_FORWARD_BATCH: '1',
      LOG_FORWARD_QUEUE_MAX: '50',
    },
    mocks: {
      'node:dns': {
        promises: {
          lookup: () => {
            lookupCalls += 1;
            return lookupGate;
          },
        },
      },
      './lease': { createLease: () => fakeLease },
      './pinned-post': { postBounded: async (o) => { postCalls.push(o); return { ok: true, status: 200 }; } },
    },
  });
  mod.emit('audit', { i: 1 });
  mod.emit('audit', { i: 2 });
  mod.emit('audit', { i: 3 });
  assert.equal(mod.info().queued, 3, '首个解析未完成时 3 条日志应在队列中');
  releaseLookup([{ address: '10.0.0.8' }]);
  const s = await waitFor(() => (mod.info().configured === false ? mod.info() : null), 3000);
  assert.ok(s, 'SSRF 私网解析结果应关闭 logforward（mode=off / configured=false）');
  assert.match(s.disabledReason, /私网/);
  assert.equal(s.queued, 0);
  assert.equal(s.dropped, 3, `清空 3 条队列应累加 stats.dropped=3，实际 ${s.dropped}`);
  assert.equal(postCalls.length, 0, '私网目标绝不应发起 HTTP 投递');
  assert.equal(lookupCalls, 1);
});

test('Q1-07 租约失效/被接管后旧 worker 停止重试与继续 splice，未确认批次退回队列不丢', async () => {
  const fakeLease = makeFakeLease();
  const inflight = [];
  const mod = loadVm('server/logforward.js', {
    env: {
      LOG_FORWARD_URL: 'http://127.0.0.1:9/logs',
      ALERT_ALLOW_HTTP: '1',
      ALERT_ALLOW_PRIVATE: '1',
      LOG_FORWARD_BATCH: '5',
      LOG_FORWARD_RETRY_MAX: '5',
      LOG_FORWARD_QUEUE_MAX: '100',
    },
    mocks: {
      './lease': { createLease: () => fakeLease },
      './pinned-post': {
        postBounded: (opts) => new Promise((resolve) => {
          inflight.push({ opts, resolve });
        }),
      },
    },
  });
  for (let i = 0; i < 20; i += 1) mod.emit('audit', { i });
  await waitFor(() => (inflight.length >= 1 ? true : null), 2000);
  assert.equal(inflight.length, 1, '首批 5 条应已发出并在途');

  // 模拟租约失效并被其他 worker 接管（旧 token 不再是持有者）
  fakeLease.state.held = false;
  fakeLease.state.token += 1;

  // 用非可重试 400 失败让旧实现无需退避立即丢弃并 splice 下一批（便于快速观测是否继续消费）
  inflight[0].resolve({ ok: false, status: 400, error: 'HTTP 400' });
  await sleep(350);

  assert.equal(inflight.length, 1, `租约失效后旧 worker 不应继续投递/重试，实际 postBatch 调用 ${inflight.length} 次`);
  assert.equal(mod.info().queued, 20, `租约失效后在途未确认批次应退回队列，实际 queued=${mod.info().queued}`);
  assert.equal(mod.info().sent, 0);
});

test('Q1-07 正常批量 flush（BATCH=20 与 m10 同级参数）一次完整排空 100 条无丢失', async () => {
  const bodies = [];
  const mod = loadVm('server/logforward.js', {
    env: {
      LOG_FORWARD_URL: 'http://127.0.0.1:9/logs',
      ALERT_ALLOW_HTTP: '1',
      ALERT_ALLOW_PRIVATE: '1',
      LOG_FORWARD_BATCH: '20',
      LOG_FORWARD_QUEUE_MAX: '500',
    },
    mocks: {
      './pinned-post': {
        postBounded: async ({ body }) => { bodies.push(body); return { ok: true, status: 200 }; },
      },
    },
  });
  for (let i = 0; i < 100; i += 1) mod.emit('audit', { i });
  const done = await waitFor(() => {
    const s = mod.info();
    return s.sent === 100 && s.queued === 0 ? s : null;
  }, 5000);
  assert.ok(done, `正常批量未完整排空: ${JSON.stringify(mod.info())}`);
  assert.equal(done.dropped, 0);
  const seqs = [];
  for (const b of bodies) for (const line of b.trim().split('\n')) seqs.push(JSON.parse(line).seq);
  assert.equal(seqs.length, 100);
  assert.equal(new Set(seqs).size, 100);
});

// ==================== 运行器 ====================
(async () => {
  for (const c of cases) {
    try {
      await c.fn();
      pass += 1;
      console.log(`PASS  ${c.name}`);
    } catch (e) {
      fail += 1;
      console.error(`FAIL  ${c.name}\n      ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n      ') : String(e)}`);
    }
  }
  clearTimeout(watchdog);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
