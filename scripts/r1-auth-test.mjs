// scripts/r1-auth-test.mjs — R1-A 认证/口令/TOTP 回归与缺陷复现测试（零外部依赖，全随机端口 + 独立临时 DATA_DIR）
// 每个场景在独立子进程中运行（隔离模块缓存、SCRYPT 参数与 DATA_DIR），红/绿证据落盘由外层调用方 tee。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN_PASS = 'AdminPass!23456';
const USER_PASS = 'UserPass!23456';
const NEW_PASS = 'NewStrongPass!9';

const watchdog = setTimeout(() => {
  console.error('R1-A HARD TIMEOUT');
  process.exit(3);
}, 90000);

// ---------------- 场景 1：G-13 + D-CF-07 KDF 过载 503、不计失败、不锁号 ----------------
async function scenarioG13() {
  const fs = require('node:fs');
  const path = require('node:path');
  const ROOT = process.env.REPO_ROOT;
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail: ok ? '' : String(detail) });
  };
  const clock = require(path.join(ROOT, 'server/clock'));
  const cryptoMod = require(path.join(ROOT, 'server/crypto'));
  const store = require(path.join(ROOT, 'server/store'));
  let inst = null;
  try {
    store.loadConfig();
    inst = await require(path.join(ROOT, 'server/index.js')).start({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${inst.port}`;
    const login = (username, password) => fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }).then(async (r) => ({ status: r.status, ra: r.headers.get('retry-after'), text: await r.text() }));

    const adminRec = store.findUserByName('admin');
    check('G-13 正常错误口令 verifyPasswordAsync 返回 false 而不抛错',
      (await cryptoMod.verifyPasswordAsync('definitely-wrong', adminRec.passSalt, adminRec.passHash, adminRec.passN)) === false);
    // 预热 dummy 凭据，确保后续 burnPasswordCheck 覆盖 verifyPasswordAsync 分支
    await cryptoMod.burnPasswordCheck('warmup');

    // 自维持 scrypt 闸门占满泵：SCRYPT_CONCURRENCY=1, SCRYPT_MAX_QUEUE=1 下始终维持 1 运行 + 1 排队。
    // 每次任务完成的微任务里立即补一个任务，保证事件循环 I/O（HTTP 请求）到来时闸门恒满。
    let stopPump = false;
    const pending = new Set();
    const startHold = () => {
      if (stopPump) return;
      const p = cryptoMod.hashPasswordAsync('queue-hold').finally(() => {
        pending.delete(p);
        if (!stopPump) startHold();
      });
      pending.add(p);
    };
    startHold();
    startHold();

    // 队列满时 verifyPasswordAsync / burnPasswordCheck 必须向上抛 SCRYPT_BUSY，而非吞成 false
    let vErr = null, vVal = 'unset';
    try { vVal = await cryptoMod.verifyPasswordAsync('x', adminRec.passSalt, adminRec.passHash, adminRec.passN); } catch (e) { vErr = e; }
    check('G-13 队列满时 verifyPasswordAsync reject SCRYPT_BUSY', !!(vErr && vErr.code === 'SCRYPT_BUSY'),
      `val=${String(vVal)} err=${vErr && (vErr.code || vErr.message)}`);
    let bErr = null, bVal = 'unset';
    try { bVal = await cryptoMod.burnPasswordCheck('x'); } catch (e) { bErr = e; }
    check('G-13 队列满时 burnPasswordCheck 向上抛 SCRYPT_BUSY', !!(bErr && bErr.code === 'SCRYPT_BUSY'),
      `val=${String(bVal)} err=${bErr && (bErr.code || bErr.message)}`);

    // 顺序连发 10 次已存在用户错误口令（超过 MAX_FAILS=5）+ 4 次不存在用户请求
    const knownRes = [];
    for (let i = 0; i < 10; i++) knownRes.push(await login('admin', 'wrong-pass-' + i));
    const unknownRes = [];
    for (let i = 0; i < 4; i++) unknownRes.push(await login('no-such-user-r1a', 'wrong-pass-' + i));

    check('G-13 过载期间已存在用户全部返回 503（而非 401/429）',
      knownRes.every((r) => r.status === 503), `statuses=${knownRes.map((r) => r.status).join(',')}`);
    check('G-13 过载 503 响应全部带 Retry-After: 2',
      knownRes.every((r) => r.ra === '2'), `ra=${knownRes.map((r) => r.ra).join(',')}`);
    check('G-13 未知用户 burnPasswordCheck 过载同样返回 503 + Retry-After: 2',
      unknownRes.every((r) => r.status === 503 && r.ra === '2'), `unknown=${JSON.stringify(unknownRes.map((r) => [r.status, r.ra]))}`);
    check('G-13 过载响应体已知/未知用户一致（无枚举侧信道）',
      knownRes.every((r) => r.text === knownRes[0].text)
        && unknownRes.every((r) => r.text === knownRes[0].text),
      `known0=${knownRes[0].text} unknown0=${unknownRes[0] && unknownRes[0].text}`);

    stopPump = true;
    await Promise.all(Array.from(pending));

    // 队列恢复后正确口令必须立即 200（未被隐藏锁号或失败计数残留拖死）
    const okLogin = await login('admin', process.env.ADMIN_PASSWORD);
    check('G-13 连续过载后队列恢复，正确口令立即 200 登录成功', okLogin.status === 200,
      `status=${okLogin.status} body=${okLogin.text.slice(0, 200)}`);

    // 2FA 密码确认路径过载也应 503 + Retry-After: 2（twofactor.js）
    const token = okLogin.status === 200 ? JSON.parse(okLogin.text).token : null;
    if (token) {
      const u = store.findUserById(adminRec.id);
      u.totpSecretEnc = 'dummy-for-busy-test';
      require(path.join(ROOT, 'server/store/users')).saveUsers();
      stopPump = false;
      startHold();
      startHold();
      const r2fa = await fetch(`${base}/api/2fa/disable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ password: process.env.ADMIN_PASSWORD, code: '123456' }),
      });
      const t2fa = await r2fa.text();
      stopPump = true;
      await Promise.all(Array.from(pending));
      delete u.totpSecretEnc;
      require(path.join(ROOT, 'server/store/users')).saveUsers();
      check('G-13 /2fa/disable 密码校验过载返回 503 + Retry-After: 2',
        r2fa.status === 503 && r2fa.headers.get('retry-after') === '2', `status=${r2fa.status} body=${t2fa}`);
    } else {
      check('G-13 /2fa/disable 密码校验过载返回 503 + Retry-After: 2（前置登录失败）', false, 'no token');
    }
  } catch (e) {
    check('G-13 场景执行无未捕获异常', false, (e && e.stack) || String(e));
  } finally {
    try { clock.resetClock(); } catch { /* ignore */ }
    if (inst) { try { await inst.close(); } catch { /* ignore */ } }
    process.stdout.write(`\n@@RESULTS@@${JSON.stringify(results)}\n`, () => process.exit(0));
  }
}

// ---------------- 场景 2：G-14 同账号并发猜测收敛 + 不同用户/顺序语义回归 ----------------
async function scenarioG14() {
  const path = require('node:path');
  const ROOT = process.env.REPO_ROOT;
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail: ok ? '' : String(detail) });
  };
  const clock = require(path.join(ROOT, 'server/clock'));
  const store = require(path.join(ROOT, 'server/store'));
  let inst = null;
  try {
    store.loadConfig();
    inst = await require(path.join(ROOT, 'server/index.js')).start({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${inst.port}`;
    const tryLogin = (username, ip) => fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({ username, password: 'wrong-password-g14' }),
    }).then((r) => r.status);

    // 顺序基线：前 5 次 401，第 6 次起 429（与既有 smoke 断言一致）
    const seqStatuses = [];
    for (let i = 0; i < 6; i++) seqStatuses.push(await tryLogin('g14_seq_base', '198.51.10.10'));
    check('G-14 顺序错误口令基线为 5×401 后 429',
      JSON.stringify(seqStatuses) === JSON.stringify([401, 401, 401, 401, 401, 429]), `seq=${seqStatuses.join(',')}`);

    // G-14 原始指标口径：按 batchSize 并发波次发送，直到首次出现 429，统计锁号前累计通过的 401（错误口令猜测）总数。
    // 注意不能按客户端结果数组里“首个 429 的下标”切分：Promise.all 结果按输入下标排列，而服务端按请求到达
    // 顺序串行处理，高负载下到达顺序可能与数组下标不同（429 落到中间但后面仍是早到请求的 401），总数口径免疫此抖动。
    const sizes = [1, 4, 6, 8, 10];
    const total401s = [];
    for (const bs of sizes) {
      const username = `g14_sweep_${bs}`;
      const ip = `198.51.${bs + 1}.15`; // 每批独立 /24，避免全局网段兜底计数跨批干扰
      const flat = [];
      for (let wave = 0; wave < 25; wave++) {
        const batch = await Promise.all(Array.from({ length: bs }, () => tryLogin(username, ip)));
        flat.push(...batch);
        if (batch.includes(429)) break;
      }
      const count401 = flat.filter((s) => s === 401).length;
      total401s.push(count401);
      check(`G-14 sweep batchSize=${bs} 锁号前累计 401 数=${count401}（期望 5）`, count401 === 5, `statuses=${flat.join(',')}`);
    }
    const min401 = Math.min(...total401s);
    const max401 = Math.max(...total401s);
    check('G-14 所有 batchSize 锁号前累计 401 数一致且 === 5（min===max===5）',
      min401 === max401 && max401 === 5, `counts=${total401s.join('/')}`);

    // 单次并发突发 batchSize=10：串行临界段下应精确收敛为 5×401 + 5×429
    const burst = await Promise.all(Array.from({ length: 10 }, () => tryLogin('g14_burst_10', '203.0.113.77')));
    check('G-14 单次 10 并发错误口令收敛为 5×401 + 5×429',
      burst.filter((s) => s === 401).length === 5 && burst.filter((s) => s === 429).length === 5, `burst=${burst.join(',')}`);
  } catch (e) {
    check('G-14 场景执行无未捕获异常', false, (e && e.stack) || String(e));
  } finally {
    try { clock.resetClock(); } catch { /* ignore */ }
    if (inst) { try { await inst.close(); } catch { /* ignore */ } }
    process.stdout.write(`\n@@RESULTS@@${JSON.stringify(results)}\n`, () => process.exit(0));
  }
}

// ---------------- 场景 3：A-03 setUserPassword / upgradeUserPassIfNeeded 恢复交错丢写 ----------------
async function scenarioA03() {
  const fs = require('node:fs');
  const path = require('node:path');
  const ROOT = process.env.REPO_ROOT;
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail: ok ? '' : String(detail) });
  };
  const cryptoMod = require(path.join(ROOT, 'server/crypto'));
  const store = require(path.join(ROOT, 'server/store'));
  const usersMod = require(path.join(ROOT, 'server/store/users'));
  try {
    store.loadConfig();
    usersMod.loadUsers();
    const admin = store.findUserByName('admin');
    const uid = admin.id;
    const snap = store.dumpState();

    let roundOk = true;
    const details = [];
    for (let r = 0; r < 5; r++) {
      // 不立即 await：进入 await hashPasswordAsync 窗口后立刻执行恢复 replaceState 换缓存
      const p = store.setUserPassword(uid, process.env.NEW_PASS);
      store.replaceState(snap);
      const res = await p;
      const cur = store.findUserById(uid);
      const svMatch = !!(res && cur && res.sessionVersion === cur.sessionVersion);
      const hashMatch = !!(cur && await cryptoMod.verifyPasswordAsync(process.env.NEW_PASS, cur.passSalt, cur.passHash, cur.passN));
      if (!svMatch || !hashMatch) roundOk = false;
      details.push(`r${r + 1}:sv=${svMatch},hash=${hashMatch}`);
    }
    check('A-03 setUserPassword 与 replaceState 恢复交错 5 轮后返回 sessionVersion 与 live 用户一致且新哈希生效',
      roundOk, details.join(' '));

    // upgradeUserPassIfNeeded 交错：passN 改为非当前 SCRYPT_N，启动升级后立刻 resetUsersCache 重载
    const cur0 = store.findUserById(uid);
    cur0.passN = 2048;
    usersMod.saveUsers();
    const snapUsers = JSON.parse(JSON.stringify(usersMod.loadUsers()));
    const upP = store.upgradeUserPassIfNeeded(uid, process.env.NEW_PASS);
    fs.writeFileSync(path.join(process.env.DATA_DIR, 'users.json'), JSON.stringify(snapUsers, null, 2));
    usersMod.resetUsersCache();
    usersMod.loadUsers(); // 与 reloadState 一致：清缓存后立即从磁盘重载，避免在途写盘把 null 序列化
    const upRes = await upP;
    const live = store.findUserById(uid);
    check('A-03 upgradeUserPassIfNeeded 与 resetUsersCache 交错后内存 live 用户 passN 升级到当前 SCRYPT_N',
      upRes === true && live && Number(live.passN) === cryptoMod.SCRYPT_N && Number(live.passN) === 4096,
      `upRes=${upRes} passN=${live && live.passN} expected=${cryptoMod.SCRYPT_N}`);
  } catch (e) {
    check('A-03 场景执行无未捕获异常', false, (e && e.stack) || String(e));
  }
  process.stdout.write(`\n@@RESULTS@@${JSON.stringify(results)}\n`, () => process.exit(0));
}

// ---------------- 场景 4：A-05 TOTP 原子已消费步集合 + G-33 路由时钟注入 ----------------
async function scenarioA05() {
  const fs = require('node:fs');
  const path = require('node:path');
  const ROOT = process.env.REPO_ROOT;
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail: ok ? '' : String(detail) });
  };
  const clock = require(path.join(ROOT, 'server/clock'));
  const totp = require(path.join(ROOT, 'server/totp'));
  const store = require(path.join(ROOT, 'server/store'));
  const usersMod = require(path.join(ROOT, 'server/store/users'));
  let inst = null;
  const mono = () => Number(process.hrtime.bigint() / 1000000n);
  try {
    store.loadConfig();
    usersMod.loadUsers();

    // ---- store 级 consumeTotpStep 契约 ----
    const u1 = await store.addUser({ username: 'totp_store_u', password: process.env.USER_PASS, role: 'viewer' });
    const uid1 = u1.id;
    check('A-05 store 导出 consumeTotpStep 且为函数', typeof store.consumeTotpStep === 'function');
    if (typeof store.consumeTotpStep === 'function') {
      const first = store.consumeTotpStep(uid1, 101);
      const dup = store.consumeTotpStep(uid1, 101);
      const smallerUnseen = store.consumeTotpStep(uid1, 100);
      check('A-05 consumeTotpStep 首次 true、重复 false、更小但未消费步 true',
        first === true && dup === false && smallerUnseen === true, `first=${first} dup=${dup} smaller=${smallerUnseen}`);

      let allOk = true;
      for (let s = 200; s < 240; s++) if (!store.consumeTotpStep(uid1, s)) allOk = false;
      const mem = usersMod.loadUsers().find((x) => x.id === uid1);
      const disk = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'users.json'), 'utf8')).find((x) => x.id === uid1);
      check('A-05 totpConsumedSteps 有界 32 且同步持久化到磁盘 users.json',
        allOk && Array.isArray(mem.totpConsumedSteps) && mem.totpConsumedSteps.length === 32
          && Array.isArray(disk.totpConsumedSteps) && disk.totpConsumedSteps.length === 32
          && disk.totpConsumedSteps[disk.totpConsumedSteps.length - 1] === 239,
        `memLen=${mem.totpConsumedSteps && mem.totpConsumedSteps.length} diskLen=${disk.totpConsumedSteps && disk.totpConsumedSteps.length}`);

      // 旧记录仅有 totpLastStep 的惰性迁移
      delete mem.totpConsumedSteps;
      mem.totpLastStep = 555;
      usersMod.saveUsers();
      usersMod.resetUsersCache();
      const migReplay = store.consumeTotpStep(uid1, 555);
      const migOther = store.consumeTotpStep(uid1, 554);
      check('A-05 旧记录仅 totpLastStep=555 迁移后该步不可重放、其他步可用',
        migReplay === false && migOther === true, `replay=${migReplay} other=${migOther}`);

      const stOk = store.setTotpLastStep(uid1, 600);
      const gtVal = store.getTotpLastStep(uid1);
      const stConsumed = store.consumeTotpStep(uid1, 600);
      check('A-05 setTotpLastStep/getTotpLastStep 向后兼容且 step 并入已消费集合',
        stOk === true && gtVal === 600 && stConsumed === false, `set=${stOk} get=${gtVal} consumeAfter=${stConsumed}`);
      check('A-05 consumeTotpStep 非法参数拒绝',
        store.consumeTotpStep(uid1, -1) === false && store.consumeTotpStep(uid1, 1.5) === false
          && store.consumeTotpStep('missing-user', 10) === false);
    } else {
      for (const n of ['A-05 totpConsumedSteps 有界 32 且同步持久化', 'A-05 旧记录 totpLastStep 迁移', 'A-05 setTotpLastStep 兼容', 'A-05 非法参数拒绝']) {
        check(n + '（consumeTotpStep 缺失跳过）', false, 'consumeTotpStep 未导出');
      }
    }

    // ---- HTTP 级：启用确认码不可再用 + +1 步后当前步可用 + 重放拒绝 + G-33 时钟注入 ----
    const created = await store.addUser({ username: 'totp_http_u', password: process.env.USER_PASS, role: 'viewer' });
    const hu = store.findUserById(created.id);
    hu.mustChangePassword = false;
    usersMod.saveUsers();

    inst = await require(path.join(ROOT, 'server/index.js')).start({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${inst.port}`;
    const post = (p, body, token) => fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body || {}),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }));
    let xffSeq = 0;
    const postXff = (p, body, token) => {
      const ip = `198.19.${(xffSeq >> 8) & 255}.${(xffSeq++ % 250) + 1}`;
      return fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body || {}),
      }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }));
    };
    const loginTotp = (username, code) => postXff('/api/login', { username, password: process.env.USER_PASS, totpCode: code });

    const pwLogin = await post('/api/login', { username: 'totp_http_u', password: process.env.USER_PASS });
    const token0 = pwLogin.json && pwLogin.json.token;
    check('A-05 HTTP 前置：未开 2FA 用户密码登录 200', pwLogin.status === 200 && !!token0, `status=${pwLogin.status}`);

    if (token0) {
      const setup = await post('/api/2fa/setup', {}, token0);
      const secret = setup.json && setup.json.secret;
      check('A-05 /2fa/setup 返回密钥', setup.status === 200 && !!secret, `status=${setup.status}`);
      const realCounter = Math.floor(Date.now() / 30000);
      let fixedMs = realCounter * 30000 + 15000;
      clock.setClock({ now: () => fixedMs, monoMs: mono });
      const enableCode = totp.codeAt(secret, fixedMs);
      const en = await post('/api/2fa/enable', { code: enableCode }, token0);
      check('A-05 /2fa/enable 确认启用成功', en.status === 200 && Array.isArray(en.json.recoveryCodes), `status=${en.status}`);

      // 启用确认时用的码本身不能再用于登录
      const reuseEnable = await loginTotp('totp_http_u', enableCode);
      check('A-05 启用确认码不能再次用于登录（enableTotp 初始化已消费集合）', reuseEnable.status === 401,
        `status=${reuseEnable.status}`);

      // TF-05 / A-05 核心：先消费 counter+1 前瞻码，再用当前 counter 未消费码必须成功
      const stepBase = realCounter + 10;
      fixedMs = stepBase * 30000 + 15000; // 与启用步隔开，避免启用步本身干扰
      const codeNext = totp.codeAt(secret, fixedMs + 30000); // step = stepBase + 1
      const codeCur = totp.codeAt(secret, fixedMs);          // step = stepBase
      const rNext1 = await loginTotp('totp_http_u', codeNext);
      check('A-05 前瞻 counter+1 步动态码首次登录 200', rNext1.status === 200, `status=${rNext1.status}`);
      const rCur1 = await loginTotp('totp_http_u', codeCur);
      check('A-05 消费 counter+1 后当前真实步 counter 码首次登录必须 200（TF-05 核心）', rCur1.status === 200,
        `status=${rCur1.status}`);
      const rCur2 = await loginTotp('totp_http_u', codeCur);
      check('A-05 同一 counter 码第二次使用被拒（401/400）', [401, 400].includes(rCur2.status), `status=${rCur2.status}`);
      const rNext2 = await loginTotp('totp_http_u', codeNext);
      check('A-05 已消费的 counter+1 码重放被拒（401/400）', [401, 400].includes(rNext2.status), `status=${rNext2.status}`);

      // G-33：注入偏离真实时钟 50 步的固定时钟（向未来偏移，保持与前面时间戳单调），路由必须以 clock.now() 所在步校验
      const fixedG33 = (realCounter + 50) * 30000 + 15000;
      clock.setClock({ now: () => fixedG33, monoMs: mono });
      const g33Code = totp.codeAt(secret, fixedG33);
      const rG33 = await loginTotp('totp_http_u', g33Code);
      check('A-05 G-33 注入 clock.now() 后路由按注入时钟步接受 codeAt(secret, clock.now())', rG33.status === 200,
        `status=${rG33.status}`);
      const realOffsetCode = totp.codeAt(secret, Date.now() - 30000); // 距注入时钟 49 步，不在窗口内
      const rG33Neg = await loginTotp('totp_http_u', realOffsetCode);
      check('A-05 G-33 注入时钟下拒绝远离注入时钟步的真实时钟码', [401, 400].includes(rG33Neg.status),
        `status=${rG33Neg.status}`);

      // twofactor.js 其余两处（recovery-codes / disable）动态码同样防重放
      const fixedRec = fixedG33 + 2 * 30000;
      clock.setClock({ now: () => fixedRec, monoMs: mono });
      const recCode = totp.codeAt(secret, fixedRec);
      const rc1 = await post('/api/2fa/recovery-codes', { password: process.env.USER_PASS, code: recCode }, token0);
      const rc2 = await post('/api/2fa/recovery-codes', { password: process.env.USER_PASS, code: recCode }, token0);
      check('A-05 /2fa/recovery-codes 动态码首次 200、同码重放 400',
        rc1.status === 200 && rc2.status === 400, `first=${rc1.status} second=${rc2.status}`);

      const fixedDis = fixedRec + 2 * 30000;
      clock.setClock({ now: () => fixedDis, monoMs: mono });
      const disCode = totp.codeAt(secret, fixedDis);
      const dis1 = await post('/api/2fa/disable', { password: process.env.USER_PASS, code: disCode }, token0);
      const rawAfterDis = store.findUserById(created.id);
      check('A-05 /2fa/disable 动态码 200 且 clearTotpFields 清除 totpConsumedSteps',
        dis1.status === 200 && rawAfterDis && !('totpConsumedSteps' in rawAfterDis),
        `status=${dis1.status} hasField=${!!(rawAfterDis && 'totpConsumedSteps' in rawAfterDis)}`);
      clock.resetClock();
    }

    // 静态补充检查：两个路由文件所有 totp.verify 调用都显式传 { now: clock.now() }
    for (const rel of ['server/routes/public.js', 'server/routes/twofactor.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const total = (src.match(/totp\.verify\(/g) || []).length;
      const withClock = (src.match(/totp\.verify\([^)]*now:\s*clock\.now\(\)[^)]*\)/g) || []).length;
      check(`G-33 静态检查 ${rel} 全部 ${total} 处 totp.verify 传入 clock.now()`,
        total > 0 && withClock === total, `withClock=${withClock} total=${total}`);
    }
  } catch (e) {
    check('A-05 场景执行无未捕获异常', false, (e && e.stack) || String(e));
  } finally {
    try { clock.resetClock(); } catch { /* ignore */ }
    if (inst) { try { await inst.close(); } catch { /* ignore */ } }
    process.stdout.write(`\n@@RESULTS@@${JSON.stringify(results)}\n`, () => process.exit(0));
  }
}

// A-03 结束后用全新进程直接读磁盘 users.json 校验持久化结果
function verifyA03Disk(dir) {
  const src = `
    const fs = require('node:fs');
    const path = require('node:path');
    (async () => {
      const c = require(path.join(process.env.REPO_ROOT, 'server/crypto'));
      const users = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'users.json'), 'utf8'));
      const u = users.find((x) => x.username === 'admin');
      const pwOk = u ? await c.verifyPasswordAsync(process.env.NEW_PASS, u.passSalt, u.passHash, u.passN) : false;
      const passN = u ? Number(u.passN) : 0;
      process.stdout.write(JSON.stringify({ pwOk, passN }));
      process.exit(0);
    })().catch((e) => { process.stderr.write(String(e)); process.exit(1); });
  `;
  const r = spawnSync(process.execPath, ['-e', src], {
    cwd: ROOT,
    env: {
      ...process.env, REPO_ROOT: ROOT, DATA_DIR: dir, NEW_PASS,
      SCRYPT_N: '4096', SCRYPT_CONCURRENCY: '2', SCRYPT_MAX_QUEUE: '64',
    },
    encoding: 'utf8',
    timeout: 30000,
  });
  let out = {};
  try { out = JSON.parse((r.stdout || '').trim()); } catch { /* 下面统一报错 */ }
  return { ok: r.status === 0 && out.pwOk === true && out.passN === 4096, detail: `status=${r.status} out=${r.stdout} err=${(r.stderr || '').slice(-200)}` };
}

const GROUPS = [
  {
    name: 'G-13 KDF 过载 503 / 不计失败 / 不锁号',
    fn: scenarioG13,
    env: { SCRYPT_N: '16384', SCRYPT_CONCURRENCY: '1', SCRYPT_MAX_QUEUE: '1' },
  },
  {
    name: 'G-14 并发登录猜测收敛',
    fn: scenarioG14,
    env: { SCRYPT_N: '1024', SCRYPT_CONCURRENCY: '4', SCRYPT_MAX_QUEUE: '64', TRUST_PROXY: '1' },
  },
  {
    name: 'A-03 改密与恢复并发交错',
    fn: scenarioA03,
    env: { SCRYPT_N: '4096', SCRYPT_CONCURRENCY: '2', SCRYPT_MAX_QUEUE: '64' },
  },
  {
    name: 'A-05 + G-33 TOTP 防重放与时钟注入',
    fn: scenarioA05,
    env: { SCRYPT_N: '1024', SCRYPT_CONCURRENCY: '4', SCRYPT_MAX_QUEUE: '64', TRUST_PROXY: '1' },
  },
];

const passList = [];
const failList = [];
const report = (name, ok, detail = '') => {
  if (ok) {
    passList.push(name);
    console.log(`  ok  ${name}`);
  } else {
    failList.push(`${name}${detail ? `  -- ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? `  ${detail}` : ''}`);
  }
};

const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-auth-'));
try {
  for (const g of GROUPS) {
    console.log(`\n== ${g.name} ==`);
    const dir = path.join(baseTmp, String(GROUPS.indexOf(g)));
    fs.mkdirSync(dir, { recursive: true });
    const env = {
      ...process.env,
      REPO_ROOT: ROOT,
      DATA_DIR: dir,
      PORT: '0',
      ADMIN_USER: 'admin',
      ADMIN_PASSWORD: ADMIN_PASS,
      USER_PASS,
      NEW_PASS,
      TRUST_PROXY: '0',
      ...g.env,
    };
    const code = `(${g.fn.toString()})().catch((e) => { console.error('SCENARIO_FATAL', e); process.exit(9); });`;
    const r = spawnSync(process.execPath, ['-e', code], {
      cwd: ROOT, env, encoding: 'utf8', timeout: 45000, maxBuffer: 32 * 1024 * 1024,
    });
    const lines = String(r.stdout || '').split(/\r?\n/).filter((l) => l.startsWith('@@RESULTS@@'));
    if (!lines.length) {
      report(`[${g.name}] 子进程正常产出结果`, false,
        `exit=${r.status} signal=${r.signal || ''} err=${String(r.error && r.error.message || '')} stderr=${(r.stderr || '').slice(-500)} stdout=${(r.stdout || '').slice(-500)}`);
      continue;
    }
    let parsed = [];
    try { parsed = JSON.parse(lines[lines.length - 1].slice('@@RESULTS@@'.length)); } catch (e) {
      report(`[${g.name}] 子进程结果 JSON 解析`, false, e.message);
      continue;
    }
    for (const item of parsed) report(item.name, item.ok, item.detail);

    if (g.fn === scenarioA03) {
      const disk = verifyA03Disk(dir);
      report('A-03 全新进程读磁盘 users.json：新密码哈希有效且 passN 已升级落盘', disk.ok, disk.detail);
    }
  }
} finally {
  clearTimeout(watchdog);
  try { fs.rmSync(baseTmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${passList.length} passed, ${failList.length} failed`);
if (failList.length) {
  console.log('失败详情：');
  for (const f of failList) console.log('  - ' + f);
}
process.exit(failList.length ? 1 : 0);
