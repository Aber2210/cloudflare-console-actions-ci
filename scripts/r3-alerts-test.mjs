// scripts/r3-alerts-test.mjs — R3-B 告警重试/probe 生命周期/zones 分页与 Token 缓存测试（零依赖）
//
// 用法：
//   node scripts/r3-alerts-test.mjs            # 外层：逐个起子进程跑场景，汇总通过/失败数
//   node scripts/r3-alerts-test.mjs --scenario <name>   # 内层：单场景执行（隔离 env 与模块单例）
// 约束：所有 HTTP 服务仅监听 127.0.0.1:0；绝不访问真实 Cloudflare 或外部 Webhook。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 硬看门狗：不 unref，防子进程/句柄挂死拖住整个套件
const watchdog = setTimeout(() => { console.error('R3-B HARD TIMEOUT'); process.exit(3); }, 120000);

function startHttp(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        Promise.resolve(handler(req, res, body)).catch((e) => {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String((e && e.message) || e) }));
        });
      });
    });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        srv,
        port,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => {
          srv.close(() => r());
          if (srv.closeAllConnections) srv.closeAllConnections();
        }),
      });
    });
  });
}

function sendJson(res, status, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

async function loginAdmin(port, user, pass) {
  const r = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: user, password: pass }),
  });
  const j = await r.json();
  if (!r.ok || !j.token) throw new Error(`管理员登录失败: HTTP ${r.status} ${JSON.stringify(j)}`);
  return { Authorization: `Bearer ${j.token}`, 'Content-Type': 'application/json' };
}

function mkEvent(rule, items = [{ zone: 'example.com' }]) {
  return {
    event: 'alert', deliveryId: crypto.randomBytes(8).toString('hex'),
    ruleId: rule.id, ruleName: rule.name, type: rule.type, typeLabel: '证书即将到期',
    unit: '天', threshold: rule.threshold, count: items.length, items,
    at: new Date().toISOString(),
  };
}

const SCENARIOS = {
  // ---------- 1) A-09 / R1-A-09：close 取消挂起重试，900ms 内 0 请求、0 审计增量，重启后重试恢复 ----------
  async 'a09-close-retry'(assert) {
    const store = require(path.join(ROOT, 'server/store.js'));
    const alertWebhook = require(path.join(ROOT, 'server/alert-webhook.js'));
    const alertEngine = require(path.join(ROOT, 'server/alerts.js'));
    const mod = require(path.join(ROOT, 'server/index.js'));
    store.loadConfig();

    const hookHits = [];
    let stubStatus = 500;
    const hook = await startHttp(async (req, res, body) => {
      hookHits.push({ at: Date.now(), body });
      sendJson(res, stubStatus, { ok: stubStatus < 400 });
    });

    const baseListeners = {
      SIGINT: process.listenerCount('SIGINT'),
      SIGTERM: process.listenerCount('SIGTERM'),
      uncaughtException: process.listenerCount('uncaughtException'),
      unhandledRejection: process.listenerCount('unhandledRejection'),
    };
    const auditFile = path.join(process.env.DATA_DIR, 'audit.jsonl');
    const auditBytes = () => (fs.existsSync(auditFile) ? fs.statSync(auditFile).size : 0);
    const nowListeners = () => ({
      SIGINT: process.listenerCount('SIGINT'),
      SIGTERM: process.listenerCount('SIGTERM'),
      uncaughtException: process.listenerCount('uncaughtException'),
      unhandledRejection: process.listenerCount('unhandledRejection'),
    });

    let app = null;
    let app2 = null;
    try {
      app = await mod.start({ port: 0, host: '127.0.0.1' });
      const rule = store.addAlert({
        name: 'A09关闭重试规则', type: 'cert_expiry', threshold: 14,
        webhookUrl: `${hook.url}/a09`, enabled: true,
      });
      const ev = mkEvent(rule);
      const d0 = await alertWebhook.deliver(rule, ev);
      assert(d0.ok === false && hookHits.length === 1, 'A-09 前置：首次投递失败返回 ok:false', `d0=${JSON.stringify(d0)} hits=${hookHits.length}`);
      if (!d0.ok) alertWebhook.scheduleRetry(rule, ev, 1);
      assert(alertWebhook.pendingRetryInfo().length === 1 && alertEngine.engineInfo().pendingRetries === 1,
        'A-09 前置：150ms 重试已排入 pendingRetries=1',
        `info=${alertWebhook.pendingRetryInfo().length} engine=${alertEngine.engineInfo().pendingRetries}`);

      // 立即 close（不等待 150ms 触发）
      await app.close();
      app = null;
      const hitsAtClose = hookHits.length;
      const bytesAtClose = auditBytes();
      await sleep(900);
      const hitsDelta = hookHits.length - hitsAtClose;
      const bytesDelta = auditBytes() - bytesAtClose;
      assert(hitsDelta === 0, 'R1-A-09 close 后 900ms Webhook 请求数增量 === 0',
        `close时请求=${hitsAtClose} 900ms后请求=${hookHits.length} 增量=${hitsDelta}`);
      assert(bytesDelta === 0, 'R1-A-09 close 后 900ms audit.jsonl 字节增量 === 0',
        `close时字节=${bytesAtClose} 900ms后字节=${auditBytes()} 增量=${bytesDelta}`);
      assert(alertWebhook.pendingRetryInfo().length === 0, 'close 后 pendingRetries 已清空',
        `pending=${JSON.stringify(alertWebhook.pendingRetryInfo())}`);
      const afterL = nowListeners();
      assert(JSON.stringify(afterL) === JSON.stringify(baseListeners), 'close 后进程级监听器数量回落无泄漏',
        `baseline=${JSON.stringify(baseListeners)} after=${JSON.stringify(afterL)}`);

      // 对照：同进程再次 start 后新排入的重试正常工作（代际未永久锁死），再次 close 幂等且不再投递
      stubStatus = 200;
      app2 = await mod.start({ port: 0, host: '127.0.0.1' });
      const rule2 = store.addAlert({
        name: 'A09重启恢复规则', type: 'cert_expiry', threshold: 14,
        webhookUrl: `${hook.url}/a09-restart`, enabled: true,
      });
      const ev2 = mkEvent(rule2);
      alertWebhook.scheduleRetry(rule2, ev2, 1);
      const beforeRestartHit = hookHits.length;
      let waited = 0;
      while (hookHits.length === beforeRestartHit && waited < 1500) { await sleep(50); waited += 50; }
      await sleep(200); // 余量：确认只触发这一次且不会多投
      assert(hookHits.length - beforeRestartHit === 1, '对照：再次 start 后新代际重试正常触发（1 次成功）',
        `新增请求=${hookHits.length - beforeRestartHit}`);
      await app2.close();
      app2 = null;
      const hAfter2 = hookHits.length;
      await sleep(250);
      assert(hookHits.length === hAfter2, '第二次 close 后也无残留投递', `close前=${hAfter2} 250ms后=${hookHits.length}`);
    } finally {
      if (app) await app.close().catch(() => {});
      if (app2) await app2.close().catch(() => {});
      await hook.close();
    }
  },

  // ---------- 2) G-20：删除/停用规则不重试、不改 fireCount/lastResult，正常重试对照 ----------
  async 'g20-rule-state'(assert) {
    const store = require(path.join(ROOT, 'server/store.js'));
    const alertWebhook = require(path.join(ROOT, 'server/alert-webhook.js'));
    const alertEngine = require(path.join(ROOT, 'server/alerts.js'));
    const mod = require(path.join(ROOT, 'server/index.js'));
    store.loadConfig();

    const hitsByPath = Object.create(null);
    const hook = await startHttp(async (req, res) => {
      const p = new URL(req.url, 'http://localhost').pathname;
      hitsByPath[p] = (hitsByPath[p] || 0) + 1;
      // /control：首发 500、重试 200；其余路径恒 200（若被误投递，旧代码会记 fired=true → fireCount+1、lastResult=ok）
      const status = p === '/control' && hitsByPath[p] === 1 ? 500 : 200;
      sendJson(res, status, { ok: status < 400 });
    });
    let app = null;
    try {
      app = await mod.start({ port: 0, host: '127.0.0.1' });
      const H = await loginAdmin(app.port, process.env.ADMIN_USER, process.env.ADMIN_PASSWORD);
      const base = `http://127.0.0.1:${app.port}`;
      const mk = (name, p) => store.addAlert({ name, type: 'cert_expiry', threshold: 14, webhookUrl: `${hook.url}${p}`, enabled: true });

      // A. HTTP PUT 停用规则
      const rA = mk('停用规则A', '/disable');
      alertWebhook.scheduleRetry(rA, mkEvent(rA), 1);
      const putRes = await fetch(`${base}/api/alerts/${rA.id}`, { method: 'PUT', headers: H, body: JSON.stringify({ enabled: false }) });
      const putJ = await putRes.json();
      assert(putRes.status === 200 && putJ.rule && putJ.rule.enabled === false, 'G-20 A 前置：PUT enabled:false 成功', `HTTP ${putRes.status}`);
      const fA0 = store.findAlert(rA.id).fireCount;
      const lrA0 = JSON.stringify(store.findAlert(rA.id).lastResult);
      await sleep(650);
      assert((hitsByPath['/disable'] || 0) === 0, 'G-20 A：停用后重试不投递 Webhook（0 次）', `hits=${hitsByPath['/disable'] || 0}`);
      assert(store.findAlert(rA.id).fireCount === fA0, 'G-20 A：停用后重试不增加 fireCount', `before=${fA0} after=${store.findAlert(rA.id).fireCount}`);
      assert(JSON.stringify(store.findAlert(rA.id).lastResult) === lrA0, 'G-20 A：停用后 lastResult 不被覆盖',
        `before=${lrA0} after=${JSON.stringify(store.findAlert(rA.id).lastResult)}`);
      assert(!alertWebhook.pendingRetryInfo().some((x) => x.ruleId === rA.id), 'G-20 A：pendingRetries 无该停用规则残留');

      // B. HTTP DELETE 删除规则
      const rB = mk('删除规则B', '/delete');
      alertWebhook.scheduleRetry(rB, mkEvent(rB), 1);
      const delRes = await fetch(`${base}/api/alerts/${rB.id}`, { method: 'DELETE', headers: H });
      assert(delRes.status === 200 && store.findAlert(rB.id) === null, 'G-20 B 前置：DELETE 删除规则成功', `HTTP ${delRes.status}`);
      await sleep(650);
      assert((hitsByPath['/delete'] || 0) === 0, 'G-20 B：DELETE 后重试不投递 Webhook', `hits=${hitsByPath['/delete'] || 0}`);
      assert(!alertWebhook.pendingRetryInfo().some((x) => x.ruleId === rB.id), 'G-20 B：pendingRetries 无已删规则残留');

      // C1. 绕过路由直接 store.removeAlert（验证 runRetry 自身预检）
      const rC1 = mk('绕过路由删除C1', '/store-del');
      alertWebhook.scheduleRetry(rC1, mkEvent(rC1), 1);
      store.removeAlert(rC1.id);
      await sleep(650);
      assert((hitsByPath['/store-del'] || 0) === 0, 'G-20 C1：直接 store.removeAlert 后 runRetry 预检拦截投递（不靠路由钩子）',
        `hits=${hitsByPath['/store-del'] || 0}`);

      // C2. 绕过路由直接 store.updateAlert 停用（验证 runRetry 自身启用预检）
      const rC2 = mk('绕过路由停用C2', '/store-disable');
      alertWebhook.scheduleRetry(rC2, mkEvent(rC2), 1);
      store.updateAlert(rC2.id, { enabled: false });
      const fC20 = store.findAlert(rC2.id).fireCount;
      await sleep(650);
      assert((hitsByPath['/store-disable'] || 0) === 0, 'G-20 C2：直接 store 停用后 runRetry 预检拦截投递',
        `hits=${hitsByPath['/store-disable'] || 0}`);
      assert(store.findAlert(rC2.id).fireCount === fC20, 'G-20 C2：直接 store 停用后 fireCount 不变', `before=${fC20} after=${store.findAlert(rC2.id).fireCount}`);

      // 对照：正常启用规则首发 500 → 重试 200 成功并结束（不能把重试功能砍死）
      const rE = mk('正常重试对照', '/control');
      const evE = mkEvent(rE);
      const d0 = await alertEngine.deliver(rE, evE);
      if (!d0.ok) alertWebhook.scheduleRetry(rE, evE, 1);
      assert(d0.ok === false, 'G-20 对照前置：正常规则首发投递失败', `d0=${JSON.stringify(d0)}`);
      let waited = 0;
      while (waited < 2500) {
        const lr = store.findAlert(rE.id).lastResult;
        if (lr && lr.retry === true && alertWebhook.pendingRetryInfo().every((x) => x.ruleId !== rE.id)) break;
        await sleep(50); waited += 50;
      }
      await sleep(150);
      const lrE = store.findAlert(rE.id).lastResult;
      assert((hitsByPath['/control'] || 0) === 2, 'G-20 对照：正常规则 1 次首发 + 1 次重试共 2 次请求', `hits=${hitsByPath['/control'] || 0}`);
      assert(!!lrE && lrE.status === 'ok' && lrE.retry === true && lrE.attempt === 1, 'G-20 对照：重试成功写入 retry=true 的 ok 结果',
        `lastResult=${JSON.stringify(lrE)}`);
      assert(!alertWebhook.pendingRetryInfo().some((x) => x.ruleId === rE.id), 'G-20 对照：成功后重试队列清空');
    } finally {
      if (app) await app.close().catch(() => {});
      await hook.close();
    }
  },

  // ---------- 3) G-21：仅 require http-probe 无副作用；startProbe/stopProbe 幂等 ----------
  async 'g21-probe-require'(assert) {
    const dataDir = process.env.DATA_DIR;
    const probeFile = path.join(dataDir, '.ready-probe');
    const origSet = global.setInterval;
    const origClear = global.clearInterval;
    const liveIntervals = new Set();
    global.setInterval = function (...args) { const t = origSet.apply(this, args); liveIntervals.add(t); return t; };
    global.clearInterval = function (t) { liveIntervals.delete(t); return origClear.call(this, t); };
    try {
      const p = require(path.join(ROOT, 'server/routes/http-probe.js'));
      await sleep(150);
      assert(!fs.existsSync(probeFile), 'G-21 仅 require http-probe 不落盘 .ready-probe',
        `exists=${fs.existsSync(probeFile)}`);
      assert(liveIntervals.size === 0, 'G-21 仅 require http-probe 不创建 interval 定时器',
        `liveIntervals=${liveIntervals.size}`);
      assert(typeof p.startProbe === 'function' && typeof p.stopProbe === 'function',
        'G-21 导出 startProbe 与 stopProbe', `startProbe=${typeof p.startProbe} stopProbe=${typeof p.stopProbe}`);
      if (typeof p.startProbe === 'function' && typeof p.stopProbe === 'function') {
        p.startProbe();
        let waited = 0;
        while ((!fs.existsSync(probeFile) || !(p.probeSnapshot().at > 0)) && waited < 2000) { await sleep(25); waited += 25; }
        const snap = p.probeSnapshot();
        assert(fs.existsSync(probeFile) && snap.ok === true && snap.at > 0, 'G-21 startProbe 立即触发一次真实探测并写盘成功',
          `exists=${fs.existsSync(probeFile)} snap=${JSON.stringify(snap)}`);
        assert(JSON.stringify(Object.keys(snap).sort()) === JSON.stringify(['at', 'error', 'ok']),
          'G-21 probeSnapshot() 保持 {at,ok,error} 字段结构', JSON.stringify(Object.keys(snap)));
        assert(liveIntervals.size === 1, 'G-21 startProbe 创建 1 个周期 interval', `liveIntervals=${liveIntervals.size}`);
        p.startProbe();
        assert(liveIntervals.size === 1, 'G-21 startProbe 重复调用幂等（不叠加 interval）', `liveIntervals=${liveIntervals.size}`);
        p.stopProbe();
        p.stopProbe();
        assert(liveIntervals.size === 0, 'G-21 stopProbe 清理 interval 且重复调用幂等', `liveIntervals=${liveIntervals.size}`);
      }
    } finally {
      global.setInterval = origSet;
      global.clearInterval = origClear;
    }
  },

  // ---------- 4) G-21：index.js start/close 接线 probe interval 与 /ready 兼容 ----------
  async 'g21-probe-app'(assert) {
    const origSet = global.setInterval;
    const origClear = global.clearInterval;
    const handleSrc = new Map();
    const liveHandles = new Set();
    global.setInterval = function (fn, ms, ...rest) {
      const t = origSet.call(this, fn, ms, ...rest);
      handleSrc.set(t, `${Number(ms)}|${String(fn)}`);
      liveHandles.add(t);
      return t;
    };
    global.clearInterval = function (t) { liveHandles.delete(t); return origClear.call(this, t); };
    // probe 回调特征（新旧代码均为 setInterval(() => { runProbe().catch(() => {}); }, ...)），排除 http-ratelimit 的 60s 清理定时器
    const countProbeTimers = () => [...liveHandles].filter((t) => String(handleSrc.get(t)).startsWith('60000|') && String(handleSrc.get(t)).includes('runProbe')).length;

    let mod = null;
    let app = null;
    try {
      mod = require(path.join(ROOT, 'server/index.js'));
      assert(countProbeTimers() === 0, 'G-21 加载 index.js 未 start 前无 probe 周期定时器', `count=${countProbeTimers()}`);
      app = await mod.start({ port: 0, host: '127.0.0.1' });
      assert(countProbeTimers() === 1, 'G-21 start() 启动恰好 1 个 probe 周期定时器', `count=${countProbeTimers()}`);

      const base = `http://127.0.0.1:${app.port}`;
      const r1 = await fetch(`${base}/api/ready`);
      const j1 = await r1.json();
      assert(r1.status === 200 && j1.ok === true && j1.dataDir && j1.dataDir.writable === true,
        'G-21 /api/ready 返回 200 且数据目录可写', `status=${r1.status} body=${JSON.stringify(j1)}`);
      const H = await loginAdmin(app.port, process.env.ADMIN_USER, process.env.ADMIN_PASSWORD);
      const r2 = await fetch(`${base}/api/ready?deep=1`, { headers: H });
      const j2 = await r2.json();
      assert(r2.status === 200 && j2.ok === true && j2.dataDir && j2.dataDir.mode === 'probe',
        'G-21 管理员 /api/ready?deep=1 同步探测正常（mode=probe）', `status=${r2.status} body=${JSON.stringify(j2)}`);

      const inst1 = app;
      await inst1.close();
      app = null;
      assert(countProbeTimers() === 0, 'G-21 close() 清除 probe 周期定时器', `close后probe定时器数=${countProbeTimers()}`);
      await inst1.close(); // 同一实例重复 close 幂等
      assert(countProbeTimers() === 0, 'G-21 同一实例重复 close() 幂等且 probe 定时器仍为 0', `count=${countProbeTimers()}`);

      // close→再 start→close 完整生命周期
      app = await mod.start({ port: 0, host: '127.0.0.1' });
      assert(countProbeTimers() === 1, 'G-21 close 后重新 start() 再次启动 probe 定时器', `count=${countProbeTimers()}`);
      await app.close();
      await app.close();
      app = null;
      assert(countProbeTimers() === 0, 'G-21 重启后 close() 再重复 close() probe 定时器仍为 0', `count=${countProbeTimers()}`);
    } catch (e) {
      throw e;
    } finally {
      if (app) await app.close().catch(() => {});
      global.setInterval = origSet;
      global.clearInterval = origClear;
    }
  },

  async 'b01-zones-max200'(assert) {
    await runB01Pagination(assert, 200);
  },

  async 'b01-zones-max50'(assert) {
    await runB01Pagination(assert, 50);
  },

  // ---------- 7) Q1-08：zonesCache 绑定 Token 指纹 + 容量上限 500 ----------
  async 'q108-token-cache'(assert) {
    const tokenA = 'cf-token-alpha-AAAA';
    const tokenB = 'cf-token-beta-BBBB';
    const zoneAId = 'a'.repeat(32);
    const zoneBId = 'b'.repeat(32);
    const zoneListCalls = [];
    const graphqlCalls = [];

    const cfStub = await startHttp(async (req, res, body) => {
      const u = new URL(req.url, 'http://localhost');
      const auth = String(req.headers.authorization || '');
      if (u.pathname === '/client/v4/zones' && req.method === 'GET') {
        zoneListCalls.push({ auth, page: u.searchParams.get('page') });
        let list = [];
        if (auth === `Bearer ${tokenA}`) list = [{ id: zoneAId, name: 'a-only.example.com', status: 'active' }];
        else if (auth === `Bearer ${tokenB}`) list = [{ id: zoneBId, name: 'b-only.example.com', status: 'active' }];
        return sendJson(res, 200, {
          success: true, result: list,
          result_info: { page: 1, per_page: 50, total_pages: list.length ? 1 : 0, total_count: list.length },
        });
      }
      if (u.pathname === '/client/v4/graphql' && req.method === 'POST') {
        graphqlCalls.push({ auth, body });
        const grp = (d) => ({ dimensions: { date: d }, sum: { requests: 100, responseStatusMap: [] } });
        return sendJson(res, 200, {
          data: { viewer: { zones: [{ httpRequests1dGroups: [grp('2026-12-29'), grp('2026-12-30')] }] } },
        });
      }
      return sendJson(res, 404, { success: false, errors: [{ code: 10404, message: 'not found' }] });
    });

    process.env.CF_API_HOST = '127.0.0.1';
    process.env.CF_API_PORT = String(cfStub.port);
    process.env.CF_API_PROTO = 'http';

    try {
      const store = require(path.join(ROOT, 'server/store.js'));
      const alertEngine = require(path.join(ROOT, 'server/alerts.js'));
      store.loadConfig();
      const acc = store.addAccount({ name: 'Q108账户', token: tokenA, cfAccountId: 'c'.repeat(32) });
      store.setVerified(acc.id, true);
      const rule = store.addAlert({
        name: 'Q108 5xx规则', type: 'http_5xx', threshold: 50,
        webhookUrl: 'http://127.0.0.1:1/unused', accountIds: [acc.id], enabled: true,
      });

      const r1 = await alertEngine.evaluateRule(rule, { force: true });
      const c1 = zoneListCalls.length;
      assert(c1 === 1, 'Q1-08 首次评估拉取 /zones 恰好 1 次', `c1=${c1} status=${r1.status}`);
      const gqlA = graphqlCalls.map((x) => x.body).join('\n');
      assert(gqlA.includes(zoneAId) && !gqlA.includes(zoneBId), 'Q1-08 首次 GraphQL 使用 Token A 可见的 zoneTag',
        `gqlCount=${graphqlCalls.length} hasA=${gqlA.includes(zoneAId)}`);

      // 对照：不换 Token 紧接着再评估 → 缓存命中，/zones 次数不变
      await alertEngine.evaluateRule(rule, { force: true });
      assert(zoneListCalls.length === c1, 'Q1-08 对照：同 Token 5 分钟内重复评估命中 zonesCache 不放大上游请求',
        `before=${c1} after=${zoneListCalls.length}`);

      // 换成 Token B：缓存不得再命中旧 Token 的结果
      store.replaceToken(acc.id, tokenB);
      store.setVerified(acc.id, true);
      const gBeforeB = graphqlCalls.length;
      await alertEngine.evaluateRule(rule, { force: true });
      const c2 = zoneListCalls.length;
      assert(c2 > c1, 'Q1-08 换 Token 后 zonesCache 失效，上游 /zones 调用次数增加',
        `换Token前 c1=${c1} 换Token后 c2=${c2}（旧代码仍停在 c1）`);
      const gqlB = graphqlCalls.slice(gBeforeB).map((x) => x.body).join('\n');
      assert(gqlB.includes(zoneBId) && !gqlB.includes(zoneAId),
        'Q1-08 换 Token 后 GraphQL 只含新 Token 的 zoneTag、不含旧 zoneTag',
        `新GraphQL次数=${graphqlCalls.length - gBeforeB} hasB=${gqlB.includes(zoneBId)} hasOldA=${gqlB.includes(zoneAId)}`);

      // 容量上限：产生 520 个不同 (accId, tokenFp) 缓存键（26 个真实账户 × 20 轮不同 Token）。
      // 为避免 520 次磁盘加密写拖慢测试，仅在测试进程内临时把 store.getAccountToken 指向内存表，
      // 缓存代码与上游 /zones 拉取仍走真实 evaluateRule → zonesOf → cfCall 路径。
      const N_ACC = 26;
      const ROUNDS = 20; // 26 * 20 = 520 个键，索引 n = round*26 + j
      const capAccs = [];
      const tokenMap = Object.create(null);
      const rules = [];
      for (let j = 0; j < N_ACC; j++) {
        const a = store.addAccount({ name: `容量账户${j}`, token: `tok-cap-${j}`, cfAccountId: 'e'.repeat(32) });
        store.setVerified(a.id, true);
        capAccs.push(a.id);
        rules.push(store.addAlert({
          name: `容量规则${j}`, type: 'http_5xx', threshold: 50,
          webhookUrl: 'http://127.0.0.1:1/unused', accountIds: [a.id], enabled: true,
        }));
      }
      const origGetToken = store.getAccountToken;
      const origRecordRun = store.recordAlertRun;
      const setTokenFor = (i) => `tok-cap-${i}`;
      const tokenIdxByAcc = Object.create(null);
      store.getAccountToken = (id) => tokenMap[id] || origGetToken(id);
      store.recordAlertRun = () => rule; // 容量测试不需要反复写盘 alerts.json
      try {
        // 严格按 0..519 顺序串行插入（内存 token 表无磁盘写，仅本地桩 HTTP），保证 LRU 淘汰位次确定
        for (let i = 0; i < ROUNDS * N_ACC; i++) {
          const j = i % N_ACC;
          tokenMap[capAccs[j]] = setTokenFor(i);
          tokenIdxByAcc[capAccs[j]] = i;
          await alertEngine.evaluateRule(rules[j], { force: true });
        }
        const evalCapIndex = async (idx) => {
          // 每个键只属于唯一一个账户；用独立单次调用测它是否命中（命中与否以 /zones 增量为准）
          const j = idx % N_ACC;
          const accId = capAccs[j];
          tokenMap[accId] = setTokenFor(idx);
          const before = zoneListCalls.length;
          await alertEngine.evaluateRule(rules[j], { force: true });
          return zoneListCalls.length - before;
        };
        const delta20 = await evalCapIndex(20);
        assert(delta20 === 0, 'Q1-08 容量边界：500 容量内第 20 号键仍命中缓存（0 次新 /zones）', `delta20=${delta20}`);
        const delta19 = await evalCapIndex(19);
        assert(delta19 === 1, 'Q1-08 容量边界：超出 500 容量被淘汰的第 19 号键未命中（重拉 1 次 /zones）',
          `delta19=${delta19}（旧代码 accId 单键/无容量淘汰导致口径错误）`);
        const delta519 = await evalCapIndex(519);
        assert(delta519 === 0, 'Q1-08 容量边界：最新第 519 号键仍命中缓存（0 次新 /zones）', `delta519=${delta519}`);
      } finally {
        store.getAccountToken = origGetToken;
        store.recordAlertRun = origRecordRun;
      }
    } finally {
      await cfStub.close();
    }
  },
};


async function runB01Pagination(assert, maxZones) {
  const zoneCount = 120;
  const soonIdx = 54; // 第 55 个域名（page=2 的第 5 个）
  const zones = Array.from({ length: zoneCount }, (_, i) => ({
    id: (i + 1).toString(16).padStart(32, '0'),
    name: `zone-${i + 1}.example.com`,
    status: 'active',
  }));
  const soonZone = zones[soonIdx];
  const expSoon = new Date(Date.now() + 5 * 86400000).toISOString();
  const expFar = new Date(Date.now() + 365 * 86400000).toISOString();
  const zonePages = [];
  const certQueries = [];
  const hookBodies = [];

  const cfStub = await startHttp(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/client/v4/zones' && req.method === 'GET') {
      const page = Number(u.searchParams.get('page') || 1);
      const perPage = Number(u.searchParams.get('per_page') || 50);
      zonePages.push(page);
      const slice = zones.slice((page - 1) * perPage, page * perPage);
      return sendJson(res, 200, {
        success: true, result: slice,
        result_info: { page, per_page: perPage, total_pages: Math.ceil(zoneCount / perPage), total_count: zoneCount },
      });
    }
    const m = /^\/client\/v4\/zones\/([^/]+)\/ssl\/certificate_packs$/.exec(u.pathname);
    if (m && req.method === 'GET') {
      const zid = decodeURIComponent(m[1]);
      certQueries.push(zid);
      const exp = zid === soonZone.id ? expSoon : expFar;
      return sendJson(res, 200, {
        success: true,
        result: [{ type: 'universal', status: 'active', certificates: [{ expires_on: exp }] }],
      });
    }
    return sendJson(res, 404, { success: false, errors: [{ code: 10404, message: `未桩接的路径 ${u.pathname}` }] });
  });
  const hook = await startHttp(async (req, res, body) => {
    hookBodies.push(body);
    sendJson(res, 200, { ok: true });
  });

  process.env.CF_API_HOST = '127.0.0.1';
  process.env.CF_API_PORT = String(cfStub.port);
  process.env.CF_API_PROTO = 'http';

  try {
    const store = require(path.join(ROOT, 'server/store.js'));
    const alertEngine = require(path.join(ROOT, 'server/alerts.js'));
    store.loadConfig();
    const acc = store.addAccount({ name: `分页账户${maxZones}`, token: `tok-b01-${maxZones}`, cfAccountId: 'd'.repeat(32) });
    store.setVerified(acc.id, true);
    const rule = store.addAlert({
      name: `证书临期规则max${maxZones}`, type: 'cert_expiry', threshold: 14,
      webhookUrl: `${hook.url}/cert`, accountIds: [acc.id], enabled: true,
    });

    const run1 = await alertEngine.runOnce({ force: true });
    const r1 = (run1.rules && run1.rules[0]) || {};
    assert(run1.busy === false && run1.rules.length === 1, `B-01(max=${maxZones}) runOnce 非忙碌完成一轮评估`,
      `busy=${run1.busy} rules=${run1.rules && run1.rules.length}`);

    if (maxZones === 200) {
      const hitWh = hookBodies.some((b) => {
        try { return (JSON.parse(b).items || []).some((it) => it.zoneId === soonZone.id); } catch { return false; }
      });
      assert(hitWh, 'R1-B-01 ALERT_MAX_ZONES=200 收到第 55 个域名证书临期的规则 Webhook',
        `webhook数=${hookBodies.length} count=${r1.count} status=${r1.status} items=${JSON.stringify(r1.items || []).slice(0, 200)} errors=${JSON.stringify(r1.errors || [])}`);
      assert(zonePages.includes(1) && zonePages.includes(2), 'R1-B-01 上游 /zones 请求了 page=1 与 page=2 分页',
        `请求的页码=${JSON.stringify(zonePages)}`);
      assert(new Set(certQueries).size === 120, 'R1-B-01 全部 120 个 active 域名纳入证书评估',
        `评估到的不同域名数=${new Set(certQueries).size}`);
      assert(typeof r1.truncatedZones === 'number' && r1.truncatedZones === 0,
        'R1-B-01 ALERT_MAX_ZONES=200 且 120 个域名时 truncatedZones === 0（number）',
        `truncatedZones=${r1.truncatedZones} typeof=${typeof r1.truncatedZones}`);
    } else {
      assert(typeof r1.truncatedZones === 'number' && r1.truncatedZones === 70,
        'B-01 ALERT_MAX_ZONES=50、120 个 active 域名时 truncatedZones === 70（120-50，非 0）',
        `truncatedZones=${r1.truncatedZones} typeof=${typeof r1.truncatedZones}`);
      assert(new Set(certQueries).size === 50, 'B-01 ALERT_MAX_ZONES=50 本轮实际纳入评估域名数 = 50',
        `纳入评估的不同域名数=${new Set(certQueries).size}`);

      // 缓存命中一致性：再跑一轮不重复拉 /zones，且 truncatedZones 仍为 70
      const pagesBefore = zonePages.length;
      const run2 = await alertEngine.runOnce({ force: true });
      const r2 = (run2.rules && run2.rules[0]) || {};
      assert(zonePages.length === pagesBefore, 'B-01 第二轮 zonesCache 命中不再请求上游 /zones',
        `第二轮新增 /zones 次数=${zonePages.length - pagesBefore}`);
      assert(r2.truncatedZones === 70, 'B-01 缓存命中与非命中 truncatedZones 数值一致（同为 70）',
        `第一轮=${r1.truncatedZones} 第二轮=${r2.truncatedZones}`);
    }
  } finally {
    await cfStub.close();
    await hook.close();
  }
}

// ==================== 子进程入口 ====================
async function runChild(name) {
  if (!process.env.DATA_DIR || !fs.existsSync(process.env.DATA_DIR)) {
    process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'r3b-child-'));
  }
  process.env.SCRYPT_N = process.env.SCRYPT_N || '1024';
  process.env.WRITE_RATE_PER_MIN = process.env.WRITE_RATE_PER_MIN || '100000';
  process.env.ADMIN_USER = process.env.ADMIN_USER || 'admin';
  process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'R3B-admin-pass-123456';
  process.env.ALERT_ALLOW_HTTP = process.env.ALERT_ALLOW_HTTP || '1';
  process.env.ALERT_ALLOW_PRIVATE = process.env.ALERT_ALLOW_PRIVATE || '1';
  if (!process.env.CF_API_HOST) process.env.CF_API_HOST = '127.0.0.1';
  if (!process.env.CF_API_PORT) process.env.CF_API_PORT = '1'; // 未显式给桩的场景绝不外连真实 CF
  process.env.CF_API_PROTO = process.env.CF_API_PROTO || 'http';

  let pass = 0;
  let fail = 0;
  const assert = (cond, testName, detail = '') => {
    const ok = !!cond;
    if (ok) pass++; else fail++;
    const line = `ASSERT|${ok ? 'PASS' : 'FAIL'}|${name}|${testName}${detail ? ` | ${detail}` : ''}`;
    fs.writeSync(1, line + '\n');
  };

  try {
    const fn = SCENARIOS[name];
    if (!fn) throw new Error(`未知子场景: ${name}`);
    await fn(assert);
  } catch (e) {
    fail++;
    fs.writeSync(1, `ASSERT|FAIL|${name}|子场景异常未捕获 | ${(e && e.stack) || e}\n`);
  } finally {
    try { fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); } catch { /* 清理失败不影响断言 */ }
  }
  fs.writeSync(1, `CHILD-DONE|${name}|pass=${pass}|fail=${fail}\n`);
  clearTimeout(watchdog);
  process.exit(fail ? 1 : 0);
}

// ==================== 外层主脚本 ====================
const SCENARIO_LIST = [
  { name: 'a09-close-retry', env: { ALERT_RETRY_BASE_MS: '150', ALERT_RETRY_MAX: '3' } },
  { name: 'g20-rule-state', env: { ALERT_RETRY_BASE_MS: '250', ALERT_RETRY_MAX: '3' } },
  { name: 'g21-probe-require', env: {} },
  { name: 'g21-probe-app', env: {} },
  { name: 'b01-zones-max200', env: { ALERT_MAX_ZONES: '200' } },
  { name: 'b01-zones-max50', env: { ALERT_MAX_ZONES: '50' } },
  { name: 'q108-token-cache', env: {} },
];

function runOuter() {
  let pass = 0;
  let fail = 0;
  for (const s of SCENARIO_LIST) {
    console.log(`\n=== 子场景 ${s.name} ===`);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r3b-outer-'));
    let r;
    try {
      r = spawnSync(process.execPath, [__filename, '--scenario', s.name], {
        env: {
          ...process.env,
          ...s.env,
          DATA_DIR: dataDir,
          SCRYPT_N: '1024',
          WRITE_RATE_PER_MIN: '100000',
          ALERT_ALLOW_HTTP: '1',
          ALERT_ALLOW_PRIVATE: '1',
          CF_API_HOST: '127.0.0.1',
          CF_API_PORT: '1',
          CF_API_PROTO: 'http',
        },
        encoding: 'utf8',
        timeout: 45000,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      });
    } finally {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    const stdout = (r && r.stdout) || '';
    const stderr = (r && r.stderr) || '';
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    let sFail = 0;
    for (const line of lines) {
      if (line.startsWith('ASSERT|')) {
        console.log(line);
        const parts = line.split('|');
        if (parts[1] === 'PASS') pass++; else { fail++; sFail++; }
      } else if (line.startsWith('CHILD-DONE|')) {
        console.log(line);
      } else {
        // 其余服务端日志精简透传，保留关键错误线索
        if (/error|Error|FAIL|异常|失败|alerts/i.test(line)) console.log(`  [child] ${line}`);
      }
    }
    const done = lines.some((l) => l.startsWith(`CHILD-DONE|${s.name}|`));
    if (!done || r.error || r.status === null) {
      fail++;
      console.log(`ASSERT|FAIL|${s.name}|子进程异常退出或超时 | status=${r.status} signal=${r.signal} err=${r.error ? r.error.message : ''} stderr=${stderr.slice(-600)}`);
    } else if (r.status !== 0 && sFail === 0) {
      fail++;
      console.log(`ASSERT|FAIL|${s.name}|子进程非零退出但无 FAIL 断言明细 | status=${r.status} stderr=${stderr.slice(-600)}`);
    }
    if (stderr.trim() && (!done || r.status !== 0)) {
      console.log(`  [child stderr] ${stderr.trim().slice(-800)}`);
    }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  clearTimeout(watchdog);
  process.exit(fail ? 1 : 0);
}

const idx = process.argv.indexOf('--scenario');
if (idx >= 0) {
  runChild(process.argv[idx + 1]).catch((e) => {
    fs.writeSync(2, `runChild fatal: ${(e && e.stack) || e}\n`);
    process.exit(2);
  });
} else {
  runOuter();
}
