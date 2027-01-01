// routes/public.js — 公开端点：健康/就绪、登录、R2 下载票据、匿名指标（鉴权前）
'use strict';
const clock = require('../clock');
const {
  APP_ENV, GLOBAL_MAX_FAILS, GLOBAL_WINDOW_MS, HINTS_ENABLED, LOCK_MS, MAX_FAILS, SESSION_TTL, USER_FAILS_MAX, USER_WINDOW_MS, attempts, clientIp, getAuth, globalFails, globalKeyOf, json, markRecoveriesAudited, metricsBody, probeSnapshot, readJsonBody, runProbe, safeEqual, userFails, wasRecoveriesAudited,
} = require('./http');
const {
  BUCKET_RE, checkTicket, streamR2Object, validObjectKey,
} = require('./r2-shared');
const store = require('../store');
const fs = require('node:fs');
const { burnPasswordCheck, randomId, signSession, verifyPasswordAsync } = require('../crypto');
const totp = require('../totp');
const { APP_VERSION } = require('../util');

// G-14：同一用户名的登录临界段（查锁/窗口计数 → KDF 校验 → 成功/失败记账）按 Promise 链串行化，
// 避免首波并发各自读旧 fails 再覆盖写回放大猜测次数；不同用户名各自成链，互不阻塞。
const loginChains = new Map();
function isKdfBusyError(e) {
  return !!e && (e.code === 'SCRYPT_BUSY' || e.status === 503);
}

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;

    // ===== 公开端点 =====
    //
    // 健康检查按语义拆成两个，混用会直接伤到部署：
    //   · /health  liveness —— 只回答「进程还能不能处理请求」。**绝不落盘**。
    //     曾经在这里 writeFileSync 一个探针文件来"验证数据目录可写"：在带实时扫描或慢盘的宿主机上
    //     单次要 2.5s（实测 p50 2271ms / p95 3807ms / max 4741ms），而 Docker HEALTHCHECK 的超时是 5s
    //     —— 容器会被周期性判成不健康；探针偶发失败（文件正被杀毒/索引进程占用）还会返回 503，
    //     等于用一个与进程存活毫无关系的原因触发重启。改成只读检查后是 0.04ms。
    //   · /ready   readiness —— 真正检查依赖（数据目录可写），供反向代理 / 编排决定"要不要接流量"。
    //     真实落盘探测由后台每 60s 跑一次，请求路径只读缓存（恒毫秒级）；?deep=1 才会同步测一次。
    if (p === '/health' && method === 'GET') {
      let writable = true;
      try {
        fs.accessSync(store.DATA_DIR, fs.constants.R_OK | fs.constants.W_OK);
      } catch { writable = false; }
      return json(res, 200, {
        ok: true,            // 进程健康与否只看这一项，与数据目录无关
        dataDir: writable,   // 如实报告，但不据此改状态码
        version: 2,
        uptimeSec: Math.round(process.uptime()),
        time: clock.iso(),
      });
    }

    // 公开配置：不含任何敏感信息，只告诉前端"要不要显示实现细节类提示"。
    // 放在鉴权之前是刻意的——登录页自己也要用到它。
    if (p === '/public-config' && method === 'GET') {
      return json(res, 200, { appEnv: APP_ENV, hints: HINTS_ENABLED });
    }

    if (p === '/ready' && method === 'GET') {
      let permOk = true;
      let permErr = null;
      try {
        fs.accessSync(store.DATA_DIR, fs.constants.R_OK | fs.constants.W_OK);
      } catch (e) {
        permOk = false;
        permErr = String(e.code || e.message);
      }
      // deep 探测鉴权：deep=1 会真实落盘（慢盘上是秒级写），不能让匿名请求按需驱动。
      // 只对已鉴权且 admin 生效；其余一律读缓存（后台每 60s 已经在测）。
      const wantsDeep = url.searchParams.get('deep') === '1';
      const deepAuth = wantsDeep ? getAuth(req) : null;
      const deep = !!(deepAuth && deepAuth.role === 'admin');
      // deep=1 强制同步测一次（排障用）；否则只读缓存——启动首测还没完成时才等它
      const curProbe = probeSnapshot();
      const probe = deep ? await runProbe() : (curProbe.at ? curProbe : await runProbe());
      const ok = permOk && probe.ok;
      return json(res, ok ? 200 : 503, {
        ok,
        dataDir: {
          access: permOk,
          writable: probe.ok,
          mode: deep ? 'probe' : 'cached',
          error: permErr || probe.error,
          checkedAt: new Date(probe.at || clock.now()).toISOString(),
        },
        uptimeSec: Math.round(process.uptime()),
        time: clock.iso(),
      });
    }

    if (p === '/login' && method === 'POST') {
      const body = await readJsonBody(req, 64 * 1024);
      const username = String(body.username || '');
      const password = String(body.password || '');
      const ip = clientIp(req);
      const unameKey = username.slice(0, 64);
      const key = `${ip}|${unameKey}`;
      const ukey = `u|${unameKey}`;

      // 以下临界段在按用户名串行链中执行，保证"查锁 → scrypt 校验 → 记账"原子衔接
      const runLoginAttempt = async () => {
        const now = clock.now();
        const gkey = globalKeyOf(ip);
        const rec0 = attempts.get(key);
        if (rec0 && rec0.lockedUntil > now) {
          return json(res, 429, { error: '失败次数过多，请稍后再试' }, {
            'Retry-After': String(Math.ceil((rec0.lockedUntil - now) / 1000)),
          });
        }

        // 记账辅助：commit 时重新读取当前 Map 条目，避免并发其他网段/链替换窗口对象后写到游离对象上
        const ensureAttempt = () => {
          let r = attempts.get(key);
          if (!r) { r = { fails: 0, lockedUntil: 0, last: clock.now() }; }
          attempts.set(key, r);
          return r;
        };
        // 全局兜底按网段聚合。它只决定"失败响应回什么"——判定在口令校验之后的记账分支里，
        // 正确口令不被它早退拦截（防止谁都能用 40 次失败锁死全体用户登录入口）。
        const ensureGlobal = () => {
          const t = clock.now();
          let g = globalFails.get(gkey);
          if (!g || t - g.windowStart > GLOBAL_WINDOW_MS) {
            g = { fails: 0, windowStart: t };
            globalFails.set(gkey, g);
          }
          return g;
        };
        // R2-9：纯用户维度失败计数——只约束失败响应，不早退拦截正确口令。
        const ensureUserFails = () => {
          const t = clock.now();
          let u = userFails.get(ukey);
          if (!u || t - u.windowStart > USER_WINDOW_MS) {
            u = { fails: 0, windowStart: t, last: t };
            userFails.set(ukey, u);
          }
          return u;
        };
        const writeFailLimitIfNeeded = (g, urec, t) => {
          if (urec.fails > USER_FAILS_MAX) {
            const wait = Math.max(1, Math.ceil((urec.windowStart + USER_WINDOW_MS - t) / 1000));
            json(res, 429, {
              error: '该账号的登录失败次数过多，请稍后再试（换 IP 不会解除）',
            }, { 'Retry-After': String(wait) });
            return true;
          }
          if (g.fails > GLOBAL_MAX_FAILS) {
            json(res, 429, { error: '登录尝试过于频繁，请稍后再试' }, { 'Retry-After': '300' });
            return true;
          }
          return false;
        };

        const cfg = store.getConfig();
        const user = store.findUserByName(username);
        const active = !!user && !user.disabled;
        // 用户名不存在/被禁用时也执行等量 scrypt，消除时序侧信道
        let passOk = false;
        try {
          passOk = active
            ? await verifyPasswordAsync(password, user.passSalt, user.passHash, user.passN)
            : await burnPasswordCheck(password);
        } catch (e) {
          if (isKdfBusyError(e)) {
            // KDF 过载/系统错误：已知/未知用户统一 503 + Retry-After: 2，不计任何失败、不触发锁定
            console.warn(`[cf-console] 登录口令派生繁忙（${String(e.code || e.status || 'KDF_BUSY')}），本次不计登录失败`);
            return json(res, 503, { error: '登录繁忙，请稍后重试' }, { 'Retry-After': '2' });
          }
          throw e;
        }

        if (active && passOk) {
          // 两步验证：口令正确但缺少验证码时不签发令牌（也不计失败，避免正常两步登录被自己锁住）；
          // 验证码错误/重放/恢复码无效与密码错误共用同一套失败计数与限流。
          if (user.totpSecretEnc) {
            const code = String(body.totpCode ?? body.code ?? '').trim();
            if (!code) {
              return json(res, 401, { error: '请输入两步验证码', totpRequired: true });
            }
            let secondOk = false;
            const secret = store.getTotpSecret(user.id);
            if (secret) {
              const v = totp.verify(secret, code, { now: clock.now() });
              // RFC 6238 防重放：由 store 原子判定并消费步号，同一已消费步不能再次使用
              if (v.ok && store.consumeTotpStep(user.id, v.step)) secondOk = true;
            }
            if (!secondOk) secondOk = store.consumeRecoveryCode(user.id, code);
            if (!secondOk) {
              const t = clock.now();
              const rec = ensureAttempt();
              rec.fails += 1;
              rec.last = t;
              if (rec.fails >= MAX_FAILS) { rec.lockedUntil = t + LOCK_MS; rec.fails = 0; }
              const g = ensureGlobal(); g.fails += 1;
              const urec = ensureUserFails(); urec.fails += 1; urec.last = t;
              store.audit({ action: 'login', ip, ok: false, user: user.username });
              if (writeFailLimitIfNeeded(g, urec, t)) return;
              return json(res, 401, { error: '两步验证码不正确', totpRequired: true });
            }
          }
          // U11：口令校验成功后，若账号保存的 passN 与当前 SCRYPT_N 不同，后台透明升级为新参数
          try { await store.upgradeUserPassIfNeeded(user.id, password); } catch { /* 升级失败不影响登录 */ }
          attempts.delete(key);
          userFails.delete(ukey); // R2-9：成功登录清掉用户维度
          const gNow = globalFails.get(gkey);
          if (gNow) gNow.fails = 0;
          const token = signSession(
            { u: user.username, sv: user.sessionVersion, jti: randomId() },
            cfg.jwtSecret, SESSION_TTL
          );
          store.touchLogin(user.id);
          store.audit({ action: 'login', ip, ok: true, user: user.username });
          // 启动时从 .bak 恢复过数据：登录成功就把这件事写进审计并回给前端，
          // 否则"少了一次写入"这件事只存在于容器日志里，而日志多半没人翻。
          const recoveries = store.getRecoveries();
          if (recoveries.length && !wasRecoveriesAudited()) {
            markRecoveriesAudited();
            store.audit({
              action: 'recovered-from-backup',
              ip,
              user: user.username,
              ok: true,
              files: recoveries.map((r) => r.file).join(','),
            });
          }
          return json(res, 200, {
            token,
            expiresIn: SESSION_TTL,
            user: user.username,
            role: user.role,
            totpEnabled: !!user.totpSecretEnc,
            writeAreas: store.sanitizeWriteAreas(user.scope && user.scope.writeAreas),
            mustChangePassword: !!user.mustChangePassword,
            version: APP_VERSION,
            recovered: recoveries.length > 0,
            // 恢复明细权限：恢复明细（内部文件名 + 时间戳）只对管理员可见，普通账号只知道"发生过一次恢复"。
            // 否则 viewer 也能看出数据卷曾被回滚/损坏、哪些文件、什么时候。
            ...(user.role === 'admin'
              ? { recoveries: recoveries.map((r) => ({ file: r.file, corrupt: r.corrupt, at: r.at })) }
              : {}),
          });
        }

        const t = clock.now();
        const rec = ensureAttempt();
        rec.fails += 1;
        rec.last = t;
        if (rec.fails >= MAX_FAILS) { rec.lockedUntil = t + LOCK_MS; rec.fails = 0; }
        const g = ensureGlobal(); g.fails += 1;
        const urec = ensureUserFails(); urec.fails += 1; urec.last = t;
        store.audit({ action: 'login', ip, ok: false, user: username.slice(0, 64) });
        // 到这一步 scrypt 已经跑完（时序与成功路径一致），只是不再把"用户名/口令哪个错"
        // 逐条告诉爆破脚本：超阈值时对**失败**回 429。正确口令在上面已经放行。
        if (writeFailLimitIfNeeded(g, urec, t)) return;
        return json(res, 401, { error: '用户名或密码错误' });
      };

      const chainKey = unameKey;
      const prev = loginChains.get(chainKey) || Promise.resolve();
      const task = prev.catch(() => {}).then(runLoginAttempt);
      // 链尾始终吞掉拒绝防毒化，并在最后一个任务完成后清理 Map 键防内存泄漏
      const tail = task.catch(() => {}).then(() => {
        if (loginChains.get(chainKey) === tail) loginChains.delete(chainKey);
      });
      loginChains.set(chainKey, tail);
      return task;
    }

    // ===== 公开端点：R2 对象下载（短时效票据，绑定到唯一对象） =====
    let tm = /^\/r2\/([\w-]+)\/object$/.exec(p);
    if (tm && method === 'GET') {
      const bucket = String(url.searchParams.get('bucket') || '');
      const key = String(url.searchParams.get('key') || '');
      const ticket = url.searchParams.get('ticket') || '';
      if (ticket && BUCKET_RE.test(bucket) && validObjectKey(key)
        && checkTicket(tm[1], bucket, key, ticket)) {
        try {
          return await streamR2Object(res, tm[1], bucket, key);
        } catch (e) {
          return json(res, e.status || 502, { error: e.message });
        }
      }
      // 票据缺失或失效时落到下面的鉴权路径（Bearer 会话可用）
    }

    // 抓取端点：设了 METRICS_TOKEN 时允许「带该 token 匿名抓取」（Prometheus 的 bearer_token_file），
    // 否则落到下面的鉴权路径、只允许管理员会话访问。
    // 指标本身只有聚合值（无域名/凭据名/用户列表），泄漏面可控，但仍不该默认公开。
    if (p === '/metrics' && method === 'GET') {
      const mtoken = process.env.METRICS_TOKEN || '';
      if (mtoken) {
        const h = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
        if (h && safeEqual(h[1], mtoken)) {
          return res.writeHead(200, {
            'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
            'Cache-Control': 'no-store',
          }).end(metricsBody());
        }
        // 认证头不匹配（可能带的是管理员会话令牌，或压根没带）：不在这里直接 401，
        // 落回下面的会话鉴权路径 —— 管理员会话仍可访问，匿名/错误凭据由 requireAuth 回 401。
      }
    }


  return false;
}

module.exports = { handle };
