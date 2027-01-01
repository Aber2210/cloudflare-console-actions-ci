// scripts/r3-accounts-kv-test.mjs — R3-C 离线回归测试（KV 导入/导出、总览并发与分页、Token 轮换、GraphQL days）
// 零 npm 依赖；上游 Cloudflare 全部指向本进程内 127.0.0.1 随机端口 HTTP 桩，绝不外连。
// 每个场景在独立子进程内启动 app（隔离 env 常量与 store 单例），子进程输出 RESULT=<json>。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF = fileURLToPath(import.meta.url);

const watchdog = setTimeout(() => {
  console.error('R3-C HARD TIMEOUT');
  process.exit(3);
}, 120000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CF_ACC_1 = '1'.repeat(32);
const CF_ACC_2 = '2'.repeat(32);
const ADMIN_PASSWORD = 'str0ng-pass-9';

async function startScenario(name) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `r3c-${name}-`));
  process.env.DATA_DIR = tmpDir;
  process.env.ADMIN_USER = 'tester';
  process.env.ADMIN_PASSWORD = ADMIN_PASSWORD;
  process.env.SCRYPT_N = '1024';
  process.env.WRITE_RATE_PER_MIN = '100000';
  process.env.CF_API_HOST = '127.0.0.1';
  process.env.CF_API_PROTO = 'http';
  process.env.ALERT_INTERVAL_MS = '3600000';
  process.env.ALERT_ALLOW_HTTP = '1';
  process.env.ALERT_ALLOW_PRIVATE = '1';

  // 桩状态
  const state = {
    tokenCfAccounts: new Map(), // token -> [{id,name}]
    tokenZones: new Map(),      // token -> zones[]（按 token 隔离或共享）
    sharedZones: null,          // 若设置则所有 token 共用这组 /zones
    zonesPageDelay: 0,
    kv: new Map(),              // `${ns}:${key}` -> value
    kvPutKeys: [],              // 成功写入上游的原始 key
    kvPutAttempts: [],          // 到达上游 PUT 的原始 key（含被拒）
    kvValueDelay: 0,
    kvValueFailKeys: new Set(),
    kvInFlightValue: 0,
    kvMaxInFlightValue: 0,
    kvValueGetCalls: 0,
    gqlDelay: 0,
    gqlInFlight: 0,
    maxGqlInFlight: 0,
    gqlCalls: 0,
    gqlBodies: [],
    gqlStats: { requests: 100, pageViews: 50, cachedRequests: 60, bytes: 1024, cachedBytes: 512, threats: 1, uniques: 5 },
  };

  const readReqBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

  const stub = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (p === '/client/v4/user/tokens/verify') {
        return send(200, { success: true, result: { status: 'active' } });
      }
      if (p === '/client/v4/accounts') {
        const list = state.tokenCfAccounts.get(token) || [{ id: CF_ACC_1, name: 'Account One' }];
        return send(200, { success: true, result: list, result_info: { page: 1, per_page: 50, total_count: list.length, total_pages: 1 } });
      }
      if (p === '/client/v4/user') {
        return send(200, { success: true, result: { email: 'tester@example.com' } });
      }
      if (p === '/client/v4/zones') {
        const all = state.sharedZones || state.tokenZones.get(token) || [];
        const perPage = Number(u.searchParams.get('per_page')) || 50;
        const page = Math.max(Number(u.searchParams.get('page')) || 1, 1);
        const totalCount = all.length;
        const totalPages = Math.max(Math.ceil(totalCount / perPage), 1);
        const slice = all.slice((page - 1) * perPage, page * perPage);
        if (state.zonesPageDelay) await sleep(state.zonesPageDelay);
        return send(200, {
          success: true,
          result: slice,
          result_info: { page, per_page: perPage, count: slice.length, total_count: totalCount, total_pages: totalPages },
        });
      }
      if (p === '/client/v4/graphql' && req.method === 'POST') {
        const body = await readReqBody(req);
        state.gqlCalls += 1;
        state.gqlBodies.push(body.toString('utf8'));
        state.gqlInFlight += 1;
        if (state.gqlInFlight > state.maxGqlInFlight) state.maxGqlInFlight = state.gqlInFlight;
        await sleep(state.gqlDelay || 0);
        state.gqlInFlight -= 1;
        return send(200, {
          data: {
            viewer: {
              zones: [{
                httpRequests1dGroups: [{
                  dimensions: { date: '2026-12-30' },
                  sum: {
                    requests: state.gqlStats.requests, pageViews: state.gqlStats.pageViews,
                    cachedRequests: state.gqlStats.cachedRequests, bytes: state.gqlStats.bytes,
                    cachedBytes: state.gqlStats.cachedBytes, threats: state.gqlStats.threats,
                  },
                  uniq: { uniques: state.gqlStats.uniques },
                }],
              }],
            },
          },
        });
      }
      // KV keys 列表：/accounts/:acc/storage/kv/namespaces/:ns/keys
      let m = /^\/client\/v4\/accounts\/([^/]+)\/storage\/kv\/namespaces\/([^/]+)\/keys$/.exec(p);
      if (m && req.method === 'GET') {
        const ns = decodeURIComponent(m[2]);
        const names = [];
        for (const k of state.kv.keys()) {
          if (k.startsWith(`${ns}:`)) names.push(k.slice(ns.length + 1));
        }
        return send(200, { success: true, result: names.map((name) => ({ name })), result_info: { cursor: null } });
      }
      m = /^\/client\/v4\/accounts\/([^/]+)\/storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/.exec(p);
      if (m) {
        const ns = decodeURIComponent(m[2]);
        const key = decodeURIComponent(m[3]);
        const fullKey = `${ns}:${key}`;
        if (req.method === 'GET') {
          state.kvValueGetCalls += 1;
          state.kvInFlightValue += 1;
          if (state.kvInFlightValue > state.kvMaxInFlightValue) state.kvMaxInFlightValue = state.kvInFlightValue;
          await sleep(state.kvValueDelay || 0);
          state.kvInFlightValue -= 1;
          if (state.kvValueFailKeys.has(key)) {
            return send(500, { success: false, errors: [{ code: 1000, message: 'kv value upstream boom' }] });
          }
          if (!state.kv.has(fullKey)) {
            return send(404, { success: false, errors: [{ code: 1049, message: 'key not found' }] });
          }
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end(state.kv.get(fullKey));
        }
        if (req.method === 'PUT') {
          const body = await readReqBody(req);
          state.kvPutAttempts.push(key);
          if (Buffer.byteLength(key, 'utf8') > 512) {
            return send(400, { success: false, errors: [{ code: 1001, message: 'key exceeds 512 bytes' }] });
          }
          if (!key || key.trim() === '') {
            return send(400, { success: false, errors: [{ code: 1002, message: 'empty key' }] });
          }
          state.kv.set(fullKey, body.toString('utf8'));
          state.kvPutKeys.push(key);
          return send(200, { success: true });
        }
        if (req.method === 'DELETE') {
          state.kv.delete(fullKey);
          return send(200, { success: true });
        }
      }
      return send(404, { success: false, errors: [{ code: 1049, message: `stub 未实现 ${req.method} ${p}` }] });
    } catch (e) {
      return send(500, { success: false, errors: [{ code: 1500, message: e.message }] });
    }
  });

  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  process.env.CF_API_PORT = String(stub.address().port);

  const { start } = require(path.join(ROOT, 'server', 'index.js'));
  const app = await start({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.port}`;

  const api = async (method, apiPath, body, headers = null, raw = false) => {
    const opts = { method, headers: { ...(headers || authHeaders) } };
    if (body !== undefined) {
      opts.body = typeof body === 'string' ? body : JSON.stringify(body);
      if (!opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${base}${apiPath}`, opts);
    const text = await res.text();
    if (raw) return { status: res.status, text, headers: res.headers };
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, json, text, headers: res.headers };
  };

  let authHeaders = {};
  const login = async (username, password) => {
    const r = await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const j = await r.json();
    if (!r.ok || !j.token) throw new Error(`登录失败 ${username}: HTTP ${r.status} ${JSON.stringify(j)}`);
    return { Authorization: `Bearer ${j.token}`, 'Content-Type': 'application/json' };
  };
  authHeaders = await login('tester', ADMIN_PASSWORD);

  const settlePassword = async (username, password) => {
    const us = await api('GET', '/api/users');
    const u = (us.json.users || []).find((x) => x.username === username);
    if (!u) throw new Error(`settlePassword 找不到用户 ${username}`);
    const r = await api('PUT', `/api/users/${u.id}`, { password });
    if (r.status !== 200) throw new Error(`settlePassword 失败: ${r.status} ${r.text}`);
  };

  const addAccount = async (name, token) => {
    const r = await api('POST', '/api/accounts', { name, token });
    if (r.status !== 200 || !r.json.account) throw new Error(`添加凭据失败: ${r.status} ${r.text}`);
    return r.json;
  };

  const cleanup = async () => {
    await app.close();
    await new Promise((r) => stub.close(r));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  return { state, tmpDir, base, authHeaders, api, login, settlePassword, addAccount, cleanup };
}

async function runChild(scenario) {
  const checks = [];
  const metrics = {};
  const assert = (label, cond, detail = '') => {
    checks.push({ name: label, pass: !!cond, detail: cond ? '' : String(detail).slice(0, 400) });
  };
  let ctx;
  try {
    ctx = await startScenario(scenario);
    const { state, api, login, settlePassword, addAccount } = ctx;

    if (scenario === 'kv-roundtrip') {
      const { account } = await addAccount('KV 往返', 'b04-token-0123456789abcdef');
      const accId = account.id;
      const ns = 'nsb04';
      const specialKeys = [' leading ', 'trail ', ' 两端 空格 ', 'config..bak', 'tab\tkey\t'];
      specialKeys.forEach((k, i) => state.kv.set(`${ns}:${k}`, `原值-${i}`));

      const ex = await api('GET', `/api/kv/${accId}/${ns}/export`);
      const exRows = ex.text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert('B-04 基线：导出 NDJSON 返回全部原始键名', ex.status === 200 && exRows.length === specialKeys.length
        && specialKeys.every((k) => exRows.some((r) => r.key === k)), JSON.stringify(exRows.map((r) => r.key)));

      // 清空上游 KV 后把导出 NDJSON 原样导回
      state.kv.clear();
      state.kvPutKeys.length = 0;
      const imp = await api('POST', `/api/kv/${accId}/${ns}/import`, ex.text);
      const expectedSorted = [...specialKeys].sort();
      const actualSorted = [...state.kv.keys()].map((k) => k.slice(ns.length + 1)).sort();
      assert('B-04 导入后上游键集合与导出键集合逐一相等（首尾空格/制表符原样保留）',
        imp.status === 200 && imp.json.failed.length === 0 && imp.json.imported === specialKeys.length
        && JSON.stringify(actualSorted) === JSON.stringify(expectedSorted),
        `实际键=${JSON.stringify(actualSorted)} 失败=${JSON.stringify(imp.json.failed)}`);
      assert('B-04 未产生去掉空白的同名新键', !state.kv.has(`${ns}:leading`) && !state.kv.has(`${ns}:trail`));

      // 600 字节（200 汉字）超限 + 510 字节（170 汉字）合规对照 + 普通 ASCII
      const k600 = '汉'.repeat(200);
      const k510 = '汉'.repeat(170);
      const bytePayload = [
        JSON.stringify({ key: k600, value: 'a' }),
        JSON.stringify({ key: k510, value: 'b' }),
        JSON.stringify({ key: 'ok-ascii', value: 'c' }),
      ].join('\n');
      state.kv.clear();
      state.kvPutAttempts.length = 0;
      const dry = await api('POST', `/api/kv/${accId}/${ns}/import?dryRun=1`, bytePayload);
      const dryPutCount = state.kvPutAttempts.length;
      const real = await api('POST', `/api/kv/${accId}/${ns}/import`, bytePayload);
      assert('B-04 dryRun 对 600 字节键判失败、510 字节键放行，且 failed 为数组',
        dry.status === 200 && dry.json.dryRun === true && dry.json.imported === 0
        && Array.isArray(dry.json.failed) && dry.json.failed.length === 1
        && /512 字节/.test(dry.json.failed[0]?.error || ''),
        `dry=${JSON.stringify(dry.json)}`);
      assert('B-04 dryRun 与实写失败计数一致，且 dryRun 不写上游',
        real.status === 200 && Array.isArray(real.json.failed)
        && dry.json.failed.length === real.json.failed.length
        && real.json.failed.length === 1 && real.json.imported === 2
        && real.json.total === 2 && dry.json.total === real.json.total
        && dryPutCount === 0,
        `dry.failed=${dry.json.failed?.length} real=${JSON.stringify(real.json)}`);
      assert('B-04 超限 600 字节键未打到上游 PUT，510 字节键成功写入上游',
        !state.kvPutAttempts.includes(k600) && state.kv.has(`${ns}:${k510}`));

      // m08 第 32 节统计口径兼容
      const m08Payload = [
        JSON.stringify({ key: 'greeting', value: 'hello again' }),
        JSON.stringify({ key: 'new/key', value: '多行\n值' }),
        '这一行不是 JSON',
        JSON.stringify({ value: '缺少 key' }),
      ].join('\n');
      const imp2 = await api('POST', `/api/kv/${accId}/${ns}/import`, m08Payload);
      assert('m08 兼容：实写 2 好 2 坏行 imported=2 total=2 failed.length=2',
        imp2.json.imported === 2 && imp2.json.total === 2 && Array.isArray(imp2.json.failed)
        && imp2.json.failed.length === 2, JSON.stringify(imp2.json));
      const dry2 = await api('POST', `/api/kv/${accId}/${ns}/import?dryRun=1`, '{"key":"dry-only","value":"x"}\n');
      assert('m08 兼容：单行 dryRun dryRun=true imported=0 total=1 且 failed 为数组',
        dry2.json.dryRun === true && dry2.json.imported === 0 && dry2.json.total === 1
        && Array.isArray(dry2.json.failed) && dry2.json.failed.length === 0, JSON.stringify(dry2.json));
      assert('纯空白键仍判非法（不写入上游）',
        (await api('POST', `/api/kv/${accId}/${ns}/import`, '{"key":"   ","value":"x"}\n')).json.imported === 0);
    } else if (scenario === 'kv-export-concurrency') {
      const { account } = await addAccount('KV 并发导出', 'kvperf-token-0123456789abcd');
      const accId = account.id;
      const ns = 'nsperf';
      const keys = Array.from({ length: 30 }, (_, i) => `k${String(i).padStart(2, '0')}`);
      keys.forEach((k) => state.kv.set(`${ns}:${k}`, `value-of-${k}`));
      state.kvValueDelay = 25;
      state.kvMaxInFlightValue = 0;
      state.kvValueGetCalls = 0;

      const t0 = Date.now();
      const ex = await api('GET', `/api/kv/${accId}/${ns}/export`);
      const elapsed = Date.now() - t0;
      const rows = ex.text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      metrics.maxValueConcurrency = state.kvMaxInFlightValue;
      metrics.exportMs = elapsed;
      metrics.valueGetCalls = state.kvValueGetCalls;
      assert('Q1-01 30 键导出上游 value GET 峰值并发在 [3,4]（目标 4）',
        state.kvMaxInFlightValue >= 3 && state.kvMaxInFlightValue <= 4, `max=${state.kvMaxInFlightValue}`);
      assert('Q1-01 并发 4 导出总耗时显著低于串行（< 600ms）', elapsed < 600, `实测 ${elapsed}ms`);
      assert('Q1-01 NDJSON 行顺序与 keys 原顺序及值逐一相等',
        ex.status === 200 && rows.length === 30 && rows.every((r, i) => r.key === keys[i] && r.value === `value-of-${keys[i]}`),
        JSON.stringify(rows.map((r) => r.key)));

      // 单 key 500：错误体不进 NDJSON、失败键不输出，审计 ok=false 且写明失败条数（兼容 m16b F14 与 Q1-01）
      state.kvValueFailKeys.add('k10');
      let failExp = { status: 0, text: '' };
      let kvThrew = false;
      try { failExp = await api('GET', `/api/kv/${accId}/${ns}/export`, undefined, null, true); }
      catch { kvThrew = true; }
      const failText = failExp.text || '';
      const failRows = failText.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
      await sleep(150);
      const au = await api('GET', '/api/audit?action=kv-export&limit=5');
      const row = (au.json.entries || [])[0] || {};
      assert('单 key 500 时导出文件不含失败键与上游错误体，其余 29 键正常导出',
        !kvThrew && failExp.status === 200 && !failText.includes('k10') && !/"success":false/.test(failText) && failRows.length === 29,
        `threw=${kvThrew} status=${failExp.status} lines=${failRows.length}`);
      assert('单 key 500 时 kv-export 审计 ok=false 且写明失败 1 条',
        row.ok === false && /失败 1 条/.test(row.value || ''), JSON.stringify(row));
      state.kvValueFailKeys.clear();

      // 断连中止：60 个 200KB 值，客户端读到 2MB 销毁 socket → 停止拉新值、写 ok=false「客户端已断开」审计
      const nsAbort = 'nsabort';
      for (let i = 0; i < 60; i++) state.kv.set(`${nsAbort}:k${i}`, 'v'.repeat(200 * 1024));
      state.kvValueDelay = 0;
      state.kvValueGetCalls = 0;
      const beforeAu = await api('GET', '/api/audit?action=kv-export&limit=50');
      const beforeAbortAudits = (beforeAu.json.entries || []).filter((e) => e.action === 'kv-export').length;

      await new Promise((resolve) => {
        const u = new URL(`${ctx.base}/api/kv/${accId}/${nsAbort}/export`);
        const rq = http.request({ host: u.hostname, port: u.port, path: u.pathname, headers: ctx.authHeaders }, (rs) => {
          let bytes = 0;
          rs.on('data', (c) => {
            bytes += c.length;
            if (bytes >= 2 * 1024 * 1024) { rq.destroy(); rs.destroy(); resolve(); }
          });
          rs.on('end', () => resolve());
          rs.on('error', () => resolve());
        });
        rq.on('error', () => resolve());
        rq.end();
      });

      let abortRow = {};
      for (let i = 0; i < 80; i++) {
        const au2 = await api('GET', '/api/audit?action=kv-export&limit=10');
        const list = (au2.json.entries || []).filter((e) => e.action === 'kv-export');
        if (list.length > beforeAbortAudits) { abortRow = list[0]; break; }
        await sleep(50);
      }
      metrics.abortValueGetCalls = state.kvValueGetCalls;
      assert('客户端 2MB 处断开后写 ok=false 且含「客户端已断开」审计，handler 不挂起',
        abortRow.ok === false && /客户端已断开/.test(abortRow.error || ''), JSON.stringify(abortRow));
      assert('断开后停止继续向上游拉新 value（上游 GET 数远小于 60）',
        state.kvValueGetCalls < 50, `实际 GET 次数=${state.kvValueGetCalls}`);

      // 对照：同实例正常完整导出仍 200 + 40 行且审计 ok=true
      const nsOk = 'nsok40';
      for (let i = 0; i < 40; i++) state.kv.set(`${nsOk}:k${i}`, 'ok');
      const okExp = await api('GET', `/api/kv/${accId}/${nsOk}/export`, undefined, null, true);
      let okAudit = {};
      for (let i = 0; i < 20; i++) {
        const au3 = await api('GET', '/api/audit?action=kv-export&limit=3');
        const cand = (au3.json.entries || [])[0] || {};
        if (cand.ok === true) { okAudit = cand; break; }
        await sleep(50);
      }
      assert('正常完整导出 200 且行数正确、审计 ok=true',
        okExp.status === 200 && okExp.text.split('\n').filter(Boolean).length === 40 && okAudit.ok === true,
        `status=${okExp.status} ok=${okAudit.ok}`);
    } else if (scenario === 'overview-concurrency') {
      state.gqlDelay = 90;
      const tokens = [
        'ov-token-A-0123456789abcdef',
        'ov-token-B-0123456789abcdef',
        'ov-token-C-0123456789abcdef',
      ];
      tokens.forEach((tok, i) => {
        const hex = String(i + 1).repeat(32);
        state.tokenCfAccounts.set(tok, [{ id: hex, name: `CF 账户 ${i + 1}` }]);
        // 每个凭据 8 个不同 zoneTag，避免跨凭据共享 analyticsCache 键干扰计数
        state.tokenZones.set(tok, Array.from({ length: 8 }, (_, k) => ({
          id: `${i + 1}${String(k).padStart(31, '0')}`.slice(0, 32),
          name: `ov-${i}-${k}.example.com`,
          status: 'active',
          plan: { name: 'Free' },
        })));
      });
      for (let i = 0; i < 3; i++) await addAccount(`凭据${i + 1}`, tokens[i]);

      state.gqlCalls = 0;
      state.maxGqlInFlight = 0;
      const single = await api('GET', '/api/overview?traffic=1');
      const singleGql = state.gqlCalls;
      metrics.singleMaxGqlInFlight = state.maxGqlInFlight;
      metrics.singleGqlCalls = singleGql;
      metrics.limitReported = single.json.limits?.concurrency;
      assert('R1-B-05 单次总览（3 凭据）上游 GraphQL 在途峰值 <= 4',
        single.status === 200 && state.maxGqlInFlight <= 4 && singleGql > 0,
        `maxGqlInFlight=${state.maxGqlInFlight} gqlCalls=${singleGql}`);
      assert('单次总览 3 个账户流量聚合解析正常',
        single.json.accounts?.length === 3 && single.json.accounts.every((a) => a.traffic && a.traffic.requests === 800 && a.traffic.covered === 8),
        JSON.stringify(single.json.accounts?.map((a) => a.traffic)));

      // 换用未缓存过的 days=11 冷查询，并发 4 个 /overview?traffic=1 验证 single-flight 与全局闸门
      state.gqlCalls = 0;
      state.maxGqlInFlight = 0;
      const results = await Promise.all([1, 2, 3, 4].map(() => api('GET', '/api/overview?traffic=1&days=11')));
      const concurrentGql = state.gqlCalls;
      metrics.cold4GqlInFlight = state.maxGqlInFlight;
      metrics.cold4GqlCalls = concurrentGql;
      metrics.cold4Ratio = singleGql ? Number((concurrentGql / singleGql).toFixed(2)) : null;
      assert('G-17 4 并发冷总览在途峰值 <= 4 且 GraphQL 总调用经 single-flight 收敛（<= 单请求 1.5 倍）',
        results.every((r) => r.status === 200 && r.json.accounts?.every((a) => a.traffic && a.traffic.days === 11))
        && state.maxGqlInFlight <= 4
        && concurrentGql <= Math.max(1, Math.ceil(singleGql * 1.5)),
        `maxInFlight=${state.maxGqlInFlight} totalGql=${concurrentGql} singleGql=${singleGql}`);

      // 顺序重复请求仍命中 zoneTraffic 缓存（m01 第 245-247 行语义）
      const beforeCache = state.gqlCalls;
      await api('GET', '/api/overview?traffic=1&days=11');
      assert('m01 兼容：5 分钟内顺序重复请求命中缓存（不再打 GraphQL）',
        state.gqlCalls === beforeCache, `新增 GraphQL ${state.gqlCalls - beforeCache}`);
    } else if (scenario === 'overview-zones-pages') {
      const allZones = Array.from({ length: 120 }, (_, i) => ({
        id: (i + 1).toString(16).padStart(32, 'a').slice(0, 32),
        name: i < 50 ? `z${i}.pageone.com` : `z${i}.example.com`,
        status: 'active',
        paused: false,
        plan: { name: i % 3 === 0 ? 'Pro' : 'Free' },
      }));
      state.sharedZones = allZones;
      const { account } = await addAccount('120 域名凭据', 'zones120-token-0123456789');
      const accId = account.id;

      const ov = await api('GET', '/api/overview');
      const a0 = ov.json.accounts?.[0] || {};
      metrics.zonesCount = a0.zonesCount;
      metrics.activeCount = a0.activeCount;
      metrics.zonesArrayLen = a0.zones?.length;
      assert('R1-B-06 单凭据 120 个 active 域名：activeCount=120 且与 zonesCount 同口径',
        ov.status === 200 && a0.activeCount === 120 && a0.zonesCount === 120,
        `zonesCount=${a0.zonesCount} activeCount=${a0.activeCount} zonesLen=${a0.zones?.length} truncated=${a0.zonesTruncated}`);
      assert('120 域名时计划分布覆盖全量（Free+Pro=120）且无截断标注',
        (a0.plans?.Free || 0) + (a0.plans?.Pro || 0) === 120 && a0.zones?.length === 120 && !a0.zonesTruncated,
        JSON.stringify(a0.plans));

      // 受限 id 白名单：跨第 1 页与第 3 页（第 3 页索引 110/111/112/113）
      const pickIdx = [1, 2, 110, 111, 112, 113];
      const pickIds = pickIdx.map((i) => allZones[i].id);
      const mk1 = await api('POST', '/api/users', {
        username: 'scopedlist', password: 'viewer-pass-12345', role: 'viewer',
        accountIds: [accId], zoneMode: 'list', zoneIds: pickIds,
      });
      assert('基线：创建跨页 id 白名单受限用户', mk1.status === 200, mk1.text);
      await settlePassword('scopedlist', 'viewer-pass-12345');
      const hList = await login('scopedlist', 'viewer-pass-12345');
      const ovList = await api('GET', '/api/overview?traffic=1&days=7', undefined, hList);
      const al = ovList.json.accounts?.[0] || {};
      assert('受限白名单用户跨页只统计授权域名（含第 3 页 4 个 + 第 1 页 2 个）',
        ovList.json.accounts?.length === 1 && al.zonesCount === 6 && al.activeCount === 6
        && al.zones?.length === 6 && al.zones.every((z) => pickIds.includes(z.id)),
        JSON.stringify({ zonesCount: al.zonesCount, activeCount: al.activeCount, ids: al.zones?.map((z) => z.id) }));

      // 受限通配：*.example.com 只匹配后两页（第 50..119 个，共 70 个），第 1 页 pageone.com 全部不可见
      const mk2 = await api('POST', '/api/users', {
        username: 'scopedwild', password: 'viewer-pass-12345', role: 'viewer',
        accountIds: [accId], zoneMode: 'list', zoneIds: [], zonePatterns: ['*.example.com'],
      });
      assert('基线：创建通配受限用户', mk2.status === 200, mk2.text);
      await settlePassword('scopedwild', 'viewer-pass-12345');
      const hWild = await login('scopedwild', 'viewer-pass-12345');
      const ovWild = await api('GET', '/api/overview', undefined, hWild);
      const aw = ovWild.json.accounts?.[0] || {};
      assert('受限通配用户后续页授权域名全部计入（70 个，第 1 页非授权 50 个不计入）',
        aw.zonesCount === 70 && aw.activeCount === 70 && aw.zones?.length === 70
        && aw.zones.every((z) => z.name.endsWith('.example.com')),
        JSON.stringify({ zonesCount: aw.zonesCount, activeCount: aw.activeCount }));

      // m03 ov0 语义：清空白名单后 zonesCount/activeCount 归零
      const mkListUser = (await api('GET', '/api/users')).json.users.find((u) => u.username === 'scopedlist');
      await api('PUT', `/api/users/${mkListUser.id}`, { zoneMode: 'list', zoneIds: [] });
      const ov0 = await api('GET', '/api/overview', undefined, hList);
      assert('m03 兼容：受限白名单清空后总览 zonesCount 归零（ov0）',
        ov0.json.accounts?.[0]?.zonesCount === 0 && ov0.json.accounts?.[0]?.activeCount === 0,
        JSON.stringify(ov0.json.accounts?.[0]));
    } else if (scenario === 'token-rotate-cf-acc') {
      const tokOld = 'g01-old-token-111111111111';
      const tokNew = 'g01-new-token-222222222222';
      state.tokenCfAccounts.set(tokOld, [{ id: CF_ACC_1, name: 'Account One' }]);
      state.tokenCfAccounts.set(tokNew, [{ id: CF_ACC_2, name: 'Account Two' }]);
      const { account } = await addAccount('轮换账户', tokOld);
      assert('G-01 基线：初始凭据绑定 Account One', account.cfAccountId === CF_ACC_1, String(account.cfAccountId));

      const rot = await api('PUT', `/api/accounts/${account.id}/token`, { token: tokNew });
      assert('G-01 PUT /token 返回 200 且响应 account.cfAccountId 同步为新 Token 账户 Two',
        rot.status === 200 && rot.json.account?.cfAccountId === CF_ACC_2,
        `status=${rot.status} cfAccountId=${rot.json.account?.cfAccountId}`);
      assert('G-01 响应仍保留 cfAccounts 数组（向后兼容）',
        Array.isArray(rot.json.cfAccounts) && rot.json.cfAccounts[0]?.id === CF_ACC_2,
        JSON.stringify(rot.json.cfAccounts));

      const list = await api('GET', '/api/accounts');
      const inList = (list.json.accounts || []).find((a) => a.id === account.id);
      assert('G-01 随后 GET /accounts 读出的 cfAccountId 也是账户 Two',
        inList?.cfAccountId === CF_ACC_2, String(inList?.cfAccountId));

      const disk = JSON.parse(fs.readFileSync(path.join(ctx.tmpDir, 'accounts.json'), 'utf8'));
      const rawAcc = (Array.isArray(disk) ? disk : []).find((a) => a.id === account.id);
      assert('G-01 落盘 accounts.json 中 cfAccountId/cfAccountName 已持久化为新账户',
        rawAcc?.cfAccountId === CF_ACC_2 && rawAcc?.cfAccountName === 'Account Two',
        JSON.stringify(rawAcc && { cfAccountId: rawAcc.cfAccountId, cfAccountName: rawAcc.cfAccountName }));

      // 多 cfAccounts 场景：当前 cfAccountId 在列表内则保留；不在列表内则选第一个
      const CF_ACC_3 = '3'.repeat(32);
      const tokMulti = 'g01-multi-token-333333333';
      const tokMultiOther = 'g01-other-token-444444444';
      state.tokenCfAccounts.set(tokMulti, [{ id: CF_ACC_3, name: 'Third' }, { id: CF_ACC_2, name: 'Account Two' }]);
      state.tokenCfAccounts.set(tokMultiOther, [{ id: CF_ACC_3, name: 'Third' }, { id: '4'.repeat(32), name: 'Fourth' }]);
      const rotMulti = await api('PUT', `/api/accounts/${account.id}/token`, { token: tokMulti });
      assert('G-01 多账户列表包含当前绑定时保留当前 cfAccountId',
        rotMulti.status === 200 && rotMulti.json.account?.cfAccountId === CF_ACC_2,
        String(rotMulti.json.account?.cfAccountId));
      const rotOther = await api('PUT', `/api/accounts/${account.id}/token`, { token: tokMultiOther });
      assert('G-01 多账户列表不含当前绑定时回退到第一个可用账户',
        rotOther.status === 200 && rotOther.json.account?.cfAccountId === CF_ACC_3,
        String(rotOther.json.account?.cfAccountId));
    } else if (scenario === 'graphql-days') {
      const gql = require(path.join(ROOT, 'server', 'graphql.js'));
      const q25 = gql.zoneDailyQuery('abc123', 2.5, 'dimensions{date}');
      assert('G-09 zoneDailyQuery(2.5) 拼出正整数 limit（无 2.5 小数 limit）',
        /limit:\d+/.test(q25.query) && !/limit:\s*\d+\.\d+/.test(q25.query) && !q25.query.includes('2.5'),
        q25.query);
      assert('G-09 dayWindow(2.5) 与整数天窗口一致且日期类型不变',
        gql.dayWindow(2.5).sinceDay === gql.dayWindow(3).sinceDay && q25.sinceDay === gql.dayWindow(3).sinceDay
        && q25.since instanceof Date && q25.until instanceof Date && typeof q25.fmt === 'function'
        && typeof q25.sinceDay === 'string' && typeof q25.untilDay === 'string');

      for (const bad of ['abc', NaN, Infinity, undefined]) {
        try {
          const w = gql.dayWindow(bad);
          const qBad = gql.zoneDailyQuery('abc123', bad, 'field');
          assert(`G-09 dayWindow(${String(bad)}) 回退默认 7 天不产出 NaN`,
            w.sinceDay === gql.dayWindow(7).sinceDay && qBad.query.includes('limit:7') && !qBad.query.includes('NaN'),
            qBad.query);
        } catch (err) {
          assert(`G-09 dayWindow(${String(bad)}) 回退默认 7 天不抛出异常`, false, err.message);
        }
      }
      assert('G-09 days 小于 1 与超过 366 时被钳制在 [1,366]',
        gql.dayWindow(0).sinceDay === gql.dayWindow(1).sinceDay
        && gql.zoneDailyQuery('z', 999, 'f').query.includes('limit:366'));

      // days=7 与修复前模板输出逐字一致
      const w7 = gql.dayWindow(7);
      const expectedQ7 = `query{viewer{zones(filter:{zoneTag:"abc123"}){\n    httpRequests1dGroups(limit:7,filter:{date_geq:"${w7.sinceDay}",date_leq:"${w7.untilDay}"},orderBy:[date_ASC]}{\n      dimensions{date}\n    }}}}`;
      const actualQ7 = gql.zoneDailyQuery('abc123', 7, 'dimensions{date}');
      assert('G-09 days=7 输出与修复前完全一致且返回键集合不变',
        actualQ7.query === expectedQ7 && JSON.stringify(Object.keys(actualQ7)) === JSON.stringify(['query', 'since', 'until', 'fmt', 'sinceDay', 'untilDay']),
        actualQ7.query);

      // 路由层：m01 字段/数值、days=2.5 整数 limit、ovClamp days=999 → 30
      state.gqlStats = { requests: 3000, pageViews: 1500, cachedRequests: 2000, bytes: 3145728, cachedBytes: 1000, threats: 2, uniques: 10 };
      state.sharedZones = [{
        id: 'c'.repeat(32), name: 'example.com', status: 'active', paused: false, plan: { name: 'Free' },
      }];
      await addAccount('m01 对齐凭据', 'm01-align-token-0123456789ab');
      const plain = await api('GET', '/api/overview');
      const pa = plain.json.accounts?.[0] || {};
      assert('m01 兼容：非 traffic 总览 zonesCount=1 activeCount=1 且不泄露 token 字段',
        plain.status === 200 && plain.json.accounts.length === 1 && pa.zonesCount === 1 && pa.activeCount === 1 && !('token' in pa),
        JSON.stringify(pa));

      const beforeT = state.gqlBodies.length;
      const ovT = await api('GET', '/api/overview?traffic=1&days=7');
      const tr = ovT.json.accounts?.[0]?.traffic || {};
      assert('m01 兼容：traffic 汇总 requests/bytes/hitRate/covered/top 数值正确',
        ovT.status === 200 && tr.requests === 3000 && tr.bytes === 3145728 && tr.hitRate === 66.7
        && tr.covered === 1 && tr.total === 1 && tr.top?.[0]?.name === 'example.com' && tr.top?.[0]?.requests === 3000
        && tr.days === 7, JSON.stringify(tr));

      const before25 = state.gqlBodies.length;
      const r25 = await api('GET', '/api/overview?traffic=1&days=2.5');
      const bodies25 = state.gqlBodies.slice(before25);
      assert('G-09 路由层 days=2.5 返回 200 且上游 GraphQL limit 为正整数',
        r25.status === 200 && Number.isInteger(r25.json.accounts?.[0]?.traffic?.days)
        && bodies25.length > 0 && bodies25.every((b) => !/limit:\d+\.\d+/.test(b) && /limit:\d+,/.test(b)),
        JSON.stringify(bodies25[0] || r25.text.slice(0, 120)));

      const beforeClamp = state.gqlBodies.length;
      const ovClamp = await api('GET', '/api/overview?traffic=1&days=999');
      const bodiesClamp = state.gqlBodies.slice(beforeClamp);
      assert('m01 ovClamp：days=999 被限制为 30 且上游 limit:30',
        ovClamp.json.accounts?.[0]?.traffic?.days === 30
        && bodiesClamp.length > 0 && bodiesClamp.every((b) => b.includes('limit:30')),
        `days=${ovClamp.json.accounts?.[0]?.traffic?.days} body=${bodiesClamp[0] || ''}`);
    }
  } catch (e) {
    checks.push({ name: `子场景 ${scenario} 未抛出致命异常`, pass: false, detail: e.stack || String(e) });
  } finally {
    if (ctx) await ctx.cleanup().catch(() => {});
  }
  return { scenario, checks, metrics };
}

// ---------- 入口：子进程跑场景并输出 RESULT，主进程汇总 ----------
if (process.argv[2] === '--child') {
  runChild(process.argv[3]).then((res) => {
    clearTimeout(watchdog);
    process.stdout.write(`\nRESULT=${JSON.stringify(res)}\n`);
    process.exit(0);
  }).catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
  });
} else {
  let passed = 0;
  let failed = 0;
  const check = (name, ok, extra = '') => {
    if (ok) { passed += 1; console.log(`  ok  ${name}`); }
    else { failed += 1; console.log(`  FAIL ${name} ${extra}`); }
  };

  const scenarios = [
    ['kv-roundtrip', {}],
    ['kv-export-concurrency', {}],
    ['overview-concurrency', { OVERVIEW_CONCURRENCY: '4' }],
    ['overview-zones-pages', {}],
    ['token-rotate-cf-acc', {}],
    ['graphql-days', {}],
  ];

  for (const [scenario, extraEnv] of scenarios) {
    console.log(`\n== 子场景 ${scenario} ==`);
    const r = spawnSync(process.execPath, [SELF, '--child', scenario], {
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
      timeout: 45000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const out = String(r.stdout || '');
    const lines = out.split(/\r?\n/).filter((l) => l.startsWith('RESULT='));
    if (!lines.length) {
      check(`子场景 ${scenario} 输出 RESULT（exit=${r.status} signal=${r.signal}）`, false,
        `${(r.stderr || '').slice(-600)} | ${out.slice(-400)}`);
      continue;
    }
    const parsed = JSON.parse(lines[lines.length - 1].slice(7));
    if (parsed.metrics && Object.keys(parsed.metrics).length) {
      console.log(`  metrics ${JSON.stringify(parsed.metrics)}`);
    }
    for (const c of parsed.checks || []) check(c.name, c.pass, c.detail);
  }

  clearTimeout(watchdog);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
