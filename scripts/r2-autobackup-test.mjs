// scripts/r2-autobackup-test.mjs — R2-B 自动备份与外部口令修复验收测试（零外部依赖、全本地内存桩）
//
// 用法：
//   node scripts/r2-autobackup-test.mjs            # 父进程：起随机端口桩 + 按场景 spawn 独立子进程
//   node scripts/r2-autobackup-test.mjs --child X  # 子进程内部入口（父进程调用，勿手动执行）
//
// 所有 HTTP 桩均监听 127.0.0.1 端口 0，不访问外网、不使用固定端口、不引用 smoke harness。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
const isChild = process.argv[2] === '--child';
const childMode = isChild ? process.argv[3] : null;

const watchdog = setTimeout(() => {
  console.error('R2-B HARD TIMEOUT');
  process.exit(3);
}, 150000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ================= 子进程侧实现 =================
function makeAsserter() {
  const checks = [];
  return {
    checks,
    add(name, ok, detail = '') {
      const pass = !!ok;
      checks.push({ name, ok: pass, detail: pass ? '' : String(detail).slice(0, 600) });
      console.log(`${pass ? '  ok  ' : '  FAIL'} ${name}${pass ? '' : `  -> ${detail}`}`);
    },
  };
}

async function readBodyBuf(req) {
  const chunks = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

async function startServerInstance() {
  const mod = require(path.join(ROOT, 'server/index.js'));
  const inst = await mod.start({ port: 0, host: '127.0.0.1' });
  return inst;
}

async function stopServerInstance(inst) {
  if (!inst) return;
  try { inst.server.closeAllConnections && inst.server.closeAllConnections(); } catch { /* ignore */ }
  try {
    await Promise.race([inst.close(), sleep(3000)]);
  } catch { /* ignore */ }
}

async function bootAuthedServer() {
  const inst = await startServerInstance();
  const base = `http://127.0.0.1:${inst.port}`;
  let headers = null;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: process.env.ADMIN_USER || 'tester', password: process.env.ADMIN_PASSWORD || 'str0ng-pass-9' }),
      });
      if (r.ok) {
        const j = await r.json();
        headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${j.token}` };
        break;
      }
    } catch { /* 尚未就绪 */ }
    await sleep(100);
  }
  if (!headers) throw new Error('登录失败，无法取得管理员 token');
  const api = async (method, p, body, raw = false) => {
    const opts = { method, headers: headers || {} };
    if (body !== undefined) opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (raw) opts.headers = { Authorization: headers.Authorization };
    const r = await fetch(`${base}/api${p}`, opts);
    let j = null;
    try { j = await r.json(); } catch { j = null; }
    return { status: r.status, body: j };
  };
  return { inst, base, headers, api };
}

async function getAutobackupSettled(api, maxMs = 45000) {
  const t0 = Date.now();
  let st = (await api('GET', '/autobackup')).body;
  while (st && st.passphrasePending && Date.now() - t0 < maxMs) {
    await sleep(100);
    st = (await api('GET', '/autobackup')).body;
  }
  return st;
}

function readCfgJson(dataDir) {
  const txt = fs.readFileSync(path.join(dataDir, 'autobackup.json'), 'utf8');
  return { raw: txt, json: JSON.parse(txt) };
}

function writeScript(dir, name, content) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

const CHILD_SCENARIOS = {
  // ---------- C-01：先界面存口令，落盘有密文（基线） ----------
  async 'c01-seed'(ctx) {
    const A = makeAsserter();
    let s = null;
    try {
      s = await bootAuthedServer();
      const r = await s.api('PUT', '/autobackup', {
        target: 'webdav', intervalHours: 24, retain: 3, prefix: 'c01/',
        webdav: { url: ctx.davBase, username: 'davuser', password: 'dav-pass-1' },
        passphrase: 'SharedPass12345',
      });
      A.add('界面保存完整配置+口令返回 200', r.status === 200, `${r.status} ${JSON.stringify(r.body)}`);
      const { raw, json } = readCfgJson(ctx.dataDir);
      const blob = json.passphrase && typeof json.passphrase === 'object'
        ? (Object.values(json.passphrase).filter((v) => typeof v === 'string').sort((a, b) => b.length - a.length)[0] || '')
        : String(json.passphrase || '');
      A.add('初始保存后 autobackup.json 含 passphrase 密文', !!json.passphrase && blob.length > 8 && raw.includes(blob), raw.slice(0, 300));
      A.add('落盘文件不含口令明文', !raw.includes('SharedPass12345'), '落盘出现了口令明文');
    } catch (e) {
      A.add('c01-seed 执行无异常', false, e.stack || e.message);
    } finally {
      await stopServerInstance(s && s.inst);
    }
    return A.checks;
  },

  // ---------- C-01：同一 DATA_DIR 冷启动注入外部口令（env 或 _FILE） ----------
  async 'c01-external-boot'(ctx) {
    const A = makeAsserter();
    let s = null;
    try {
      s = await bootAuthedServer();
      const autobackup = require(path.join(ROOT, 'server/autobackup.js'));
      const pub = await getAutobackupSettled(s.api);
      const { raw, json } = readCfgJson(ctx.dataDir);
      A.add('外部托管下 autobackup.json passphrase 为 null/不存在', json.passphrase == null, `passphrase=${String(json.passphrase).slice(0, 80)}`);
      A.add('autobackup.json 原文不含旧口令密文', !ctx.oldCipherBlob || !raw.includes(ctx.oldCipherBlob), '磁盘仍残留旧密文');
      const bakPath = path.join(ctx.dataDir, 'autobackup.json.bak');
      const bakRaw = fs.existsSync(bakPath) ? fs.readFileSync(bakPath, 'utf8') : '';
      const bakJson = bakRaw ? JSON.parse(bakRaw) : {};
      A.add('C-01 autobackup.json.bak 同样无旧口令密文（仅凭数据卷 .json/.bak 均还原不出）',
        bakRaw.length > 0 && bakJson.passphrase == null && (!ctx.oldCipherBlob || !bakRaw.includes(ctx.oldCipherBlob)),
        `bakPass=${String(bakJson.passphrase).slice(0, 40)}`);
      A.add('passphraseSource / passphraseManaged / hasPassphrase 正确',
        pub.passphraseSource === ctx.expectSource && pub.passphraseManaged === true && pub.hasPassphrase === true,
        JSON.stringify({ source: pub.passphraseSource, managed: pub.passphraseManaged, has: pub.hasPassphrase }));
      A.add('无 passphraseError 且不卡 pending', !pub.passphraseError && !pub.passphrasePending, JSON.stringify({ err: pub.passphraseError, pending: pub.passphrasePending }));
      const rp = await autobackup.resolvePassphrase(autobackup.load());
      A.add('外部口令可实际用于加解密解析', rp.value === ctx.expectPass && rp.source === ctx.expectSource, `${rp.source}`);
      const put = await s.api('PUT', '/autobackup', { intervalHours: 18 });
      const after = readCfgJson(ctx.dataDir);
      A.add('外部托管期间保存其他字段仍不把旧口令写回磁盘',
        put.status === 200 && after.json.passphrase == null && (!ctx.oldCipherBlob || !after.raw.includes(ctx.oldCipherBlob)),
        `${put.status} pass=${String(after.json.passphrase).slice(0, 40)}`);
      const bakAfterRaw = fs.existsSync(bakPath) ? fs.readFileSync(bakPath, 'utf8') : '';
      A.add('外部托管期间再次保存后 .bak 仍不含旧口令密文',
        !!bakAfterRaw && (!ctx.oldCipherBlob || !bakAfterRaw.includes(ctx.oldCipherBlob)),
        'bak 残留旧密文');
    } catch (e) {
      A.add('c01-external-boot 执行无异常', false, e.stack || e.message);
    } finally {
      await stopServerInstance(s && s.inst);
    }
    return A.checks;
  },

  // ---------- C-01 对照：未配外部来源时界面口令照常保留 ----------
  async 'c01-control-boot'(ctx) {
    const A = makeAsserter();
    let s = null;
    try {
      s = await bootAuthedServer();
      const autobackup = require(path.join(ROOT, 'server/autobackup.js'));
      const pub = (await s.api('GET', '/autobackup')).body;
      const { json } = readCfgJson(ctx.dataDir);
      A.add('无外部来源时卷内口令密文保留', !!json.passphrase && typeof json.passphrase === 'object', JSON.stringify(json.passphrase).slice(0, 80));
      A.add('无外部来源时 source=stored / managed=false / hasPassphrase=true',
        pub.passphraseSource === 'stored' && pub.passphraseManaged === false && pub.hasPassphrase === true,
        JSON.stringify({ source: pub.passphraseSource, managed: pub.passphraseManaged }));
      const rp = await autobackup.resolvePassphrase(autobackup.load());
      A.add('卷内口令密文仍可正确解开', rp.value === 'SharedPass12345' && rp.source === 'stored', rp.source);
    } catch (e) {
      A.add('c01-control-boot 执行无异常', false, e.stack || e.message);
    } finally {
      await stopServerInstance(s && s.inst);
    }
    return A.checks;
  },

  // ---------- A-07：外部源已配置但值非法 / 互斥非法时界面禁改口令 ----------
  async 'a07-boot'(ctx) {
    const A = makeAsserter();
    let s = null;
    try {
      s = await bootAuthedServer();
      const pub = await getAutobackupSettled(s.api);
      A.add('外部源存在即 passphraseManaged=true', pub.passphraseManaged === true, JSON.stringify({ managed: pub.passphraseManaged, err: pub.passphraseError }));
      A.add('外部源非法/互斥时 passphraseError 非空且类型符合', new RegExp(ctx.errorRe).test(pub.passphraseError || ''), String(pub.passphraseError));
      A.add('passphraseSource 指向外部来源而非 stored', pub.passphraseSource === ctx.expectSource, String(pub.passphraseSource));
      const put = await s.api('PUT', '/autobackup', { passphrase: 'ui-pass-12345' });
      A.add('界面写入口令被 400 拒绝', put.status === 400, `status=${put.status} body=${JSON.stringify(put.body)}`);
      const cfgFile = path.join(ctx.dataDir, 'autobackup.json');
      const exists = fs.existsSync(cfgFile);
      const raw = exists ? fs.readFileSync(cfgFile, 'utf8') : '';
      const json = exists ? JSON.parse(raw) : { passphrase: null };
      A.add('被拒绝后磁盘未落入口令密文', json.passphrase == null && !raw.includes('ui-pass-12345'), raw.slice(0, 300) || '(文件未创建)');
      if (ctx.markerPath) {
        A.add('互斥非法时命令 0 次执行（标记文件不存在）', !fs.existsSync(ctx.markerPath), '标记文件已被创建');
      }
    } catch (e) {
      A.add('a07-boot 执行无异常', false, e.stack || e.message);
    } finally {
      await stopServerInstance(s && s.inst);
    }
    return A.checks;
  },

  // ---------- C-02：CMD 失败节流重试（注入时钟） ----------
  async 'c02-throttle'(ctx) {
    const A = makeAsserter();
    let unhandled = 0;
    process.on('unhandledRejection', () => { unhandled += 1; });
    const clock = require(path.join(ROOT, 'server/clock.js'));
    try {
      const passMod = require(path.join(ROOT, 'server/autobackup-pass.js'));
      const abCfg = require(path.join(ROOT, 'server/autobackup-config.js'));
      const autobackup = require(path.join(ROOT, 'server/autobackup.js'));
      const retryMs = passMod.CMD_RETRY_MIN_MS || abCfg.CMD_RETRY_MIN_MS;
      A.add('CMD_RETRY_MIN_MS 导出且默认 30000', retryMs === 30000, String(retryMs));

      let fakeNow = 1700000000000;
      clock.setClock({ now: () => fakeNow, monoMs: () => fakeNow });
      try {
        const count = () => {
          try { return Number(fs.readFileSync(ctx.counterFile, 'utf8')) || 0; } catch { return 0; }
        };
        const r1 = await passMod.loadPassCommand();
        A.add('第 1 次执行失败：错误匹配 /执行失败（3）/ 且计数=1',
          r1.status === 'failed' && /执行失败（3）/.test(r1.error || '') && count() === 1,
          JSON.stringify({ status: r1.status, error: r1.error, count: count() }));
        const pub1 = autobackup.publicState();
        A.add('失败后 publicState 报 passphraseError 且 passphrasePending=false（不卡死）',
          /执行失败（3）/.test(pub1.passphraseError || '') && pub1.passphrasePending === false,
          JSON.stringify({ err: pub1.passphraseError, pending: pub1.passphrasePending }));

        fakeNow += 5000; // 只前进 5s，仍在节流窗口内
        const r2 = await passMod.loadPassCommand();
        const r3 = await passMod.loadPassCommand();
        A.add('节流窗口内第 2、3 次调用不重新 spawn（计数仍为 1）且保留失败原因',
          count() === 1 && r2.status === 'failed' && r3.status === 'failed' && /执行失败（3）/.test(r3.error || ''),
          `count=${count()} r3=${r3.status}/${r3.error}`);
        const pubWin = autobackup.publicState();
        A.add('节流窗口内 publicState 仍能看到 passphraseError 且 pending=false',
          /执行失败（3）/.test(pubWin.passphraseError || '') && pubWin.passphrasePending === false,
          JSON.stringify({ err: pubWin.passphraseError, pending: pubWin.passphrasePending }));

        fakeNow += 31000; // 距上次失败累计 36s >= 30s
        const r4 = await passMod.loadPassCommand();
        A.add('超过节流窗口后允许重跑：计数变 2（第 2 次仍失败）',
          count() === 2 && r4.status === 'failed' && /执行失败（3）/.test(r4.error || ''),
          `count=${count()} status=${r4.status} err=${r4.error}`);

        fakeNow += 31000; // 再次超过 30s
        const r5 = await passMod.loadPassCommand();
        A.add('恢复后再次重跑：计数变 3 且拿到新口令 kms-recovered-pass-123',
          count() === 3 && r5.status === 'ready' && r5.value === 'kms-recovered-pass-123',
          `count=${count()} status=${r5.status} value=${r5.value}`);
        const extAfter = passMod.externalPass();
        A.add('恢复成功后 externalPass 错误清空且口令可用',
          extAfter.error === null && extAfter.value === 'kms-recovered-pass-123' && !extAfter.pending,
          JSON.stringify({ err: extAfter.error, has: !!extAfter.value }));
      } finally {
        clock.resetClock();
      }
      await sleep(50);
      A.add('全程 0 次 unhandledRejection', unhandled === 0, `unhandled=${unhandled}`);
    } catch (e) {
      A.add('c02-throttle 执行无异常', false, e.stack || e.message);
      try { clock.resetClock(); } catch { /* ignore */ }
    }
    return A.checks;
  },

  // ---------- C-02：并发共享进行中的 Promise ----------
  async 'c02-concurrency'() {
    const A = makeAsserter();
    try {
      const passMod = require(path.join(ROOT, 'server/autobackup-pass.js'));
      const results = await Promise.all(Array.from({ length: 5 }, () => passMod.loadPassCommand()));
      const count = Number(fs.readFileSync(process.env.R2B_COUNTER_FILE, 'utf8')) || 0;
      A.add('并发 5 个请求共享同一次执行（计数=1 且全部拿到口令）',
        count === 1 && results.every((r) => r.status === 'ready' && r.value === 'concurrent-pass-123'),
        `count=${count} statuses=${results.map((r) => r.status).join(',')}`);
    } catch (e) {
      A.add('c02-concurrency 执行无异常', false, e.stack || e.message);
    }
    return A.checks;
  },

  // ---------- C-02：互斥先查 0 执行（含服务启动路径） ----------
  async 'c02-conflict'(ctx) {
    const A = makeAsserter();
    let s = null;
    try {
      const passMod = require(path.join(ROOT, 'server/autobackup-pass.js'));
      const ext1 = passMod.externalPass();
      const lp = await passMod.loadPassCommand();
      let resolveErr = null;
      try { await passMod.resolvePassphrase({ passphrase: null }); } catch (e) { resolveErr = e; }
      s = await bootAuthedServer(); // 触发完整服务启动（含 autobackup.start()）
      await sleep(400);
      const pub = await s.api('GET', '/autobackup');
      A.add('互斥时 externalPass 报错「只能设置一个」且不 pending',
        /只能设置一个/.test(ext1.error || '') && !ext1.pending && ext1.value === null,
        JSON.stringify(ext1));
      A.add('互斥时 loadPassCommand / resolvePassphrase 均不拿错误口令也不执行命令',
        /只能设置一个/.test((lp && lp.error) || '') && resolveErr && resolveErr.status === 400 && /只能设置一个/.test(resolveErr.message || ''),
        JSON.stringify({ lp: lp && lp.error, rErr: resolveErr && resolveErr.message }));
      A.add('互斥时服务完整启动后标记文件仍不存在（0 次 spawn）',
        !fs.existsSync(ctx.markerPath),
        fs.existsSync(ctx.markerPath) ? '标记文件已被创建（外部命令被执行了！）' : '');
      A.add('互斥时 HTTP 状态接口报 passphraseError 且 pending=false',
        /只能设置一个/.test((pub.body && pub.body.passphraseError) || '') && pub.body.passphrasePending === false,
        JSON.stringify(pub.body && { err: pub.body.passphraseError, pending: pub.body.passphrasePending }));
    } catch (e) {
      A.add('c02-conflict 执行无异常', false, e.stack || e.message);
    } finally {
      await stopServerInstance(s && s.inst);
    }
    return A.checks;
  },

  // ---------- m11 A–E 等价回归 ----------
  async 'm11-child'(ctx) {
    const A = makeAsserter();
    let s = null;
    try {
      s = await bootAuthedServer();
      const first = await getAutobackupSettled(s.api, 45000);
      if (ctx.variant === 'A') {
        A.add('m11-A source=cmd / managed=true / hasPassphrase=true / 无 error',
          first.passphraseSource === 'cmd' && first.passphraseManaged === true && first.hasPassphrase === true && !first.passphraseError,
          JSON.stringify({ source: first.passphraseSource, managed: first.passphraseManaged, has: first.hasPassphrase, err: first.passphraseError }));
        const forbid = await s.api('PUT', '/autobackup', { passphrase: 'another-pass-123' });
        A.add('m11-A 界面改口令 400 且提示含「命令」', forbid.status === 400 && /命令/.test((forbid.body && forbid.body.error) || ''), `${forbid.status} ${JSON.stringify(forbid.body)}`);
        const putCfg = await s.api('PUT', '/autobackup', {
          target: 'webdav', intervalHours: 24, retain: 3, prefix: 'cmdtest/',
          webdav: { url: ctx.davBase, username: 'davuser', password: 'dav-pass-1' },
        });
        const { raw } = readCfgJson(ctx.dataDir);
        A.add('m11-A 配置落盘但卷内无口令密文/明文',
          putCfg.status === 200 && raw.includes('cmdtest/') && !raw.includes(ctx.goodPass) && !/"passphrase"\s*:\s*"/.test(raw),
          `put=${putCfg.status} raw=${raw.slice(0, 200)}`);
        const run = await s.api('POST', '/autobackup/run');
        A.add('m11-A 用命令口令完成一次 WebDAV 备份', run.status === 200 && run.body && run.body.ok === true, `${run.status} ${JSON.stringify(run.body).slice(0, 200)}`);
        if (run.status === 200 && run.body && run.body.key) {
          const fileUrl = `${ctx.davBase}${run.body.key}`;
          const pkgRes = await fetch(fileUrl, { headers: { Authorization: `Basic ${Buffer.from('davuser:dav-pass-1').toString('base64')}` } });
          const pkg = await pkgRes.json();
          const ins = await s.api('POST', '/backup/inspect', { package: pkg, passphrase: ctx.goodPass });
          A.add('m11-A 备份包能用命令口令 inspect 成功', ins.status === 200, `${ins.status} ${JSON.stringify(ins.body).slice(0, 120)}`);
        }
      } else if (ctx.variant === 'B') {
        A.add('m11-B 无输出报 /没有输出/', /没有输出/.test(first.passphraseError || ''), String(first.passphraseError));
        const bRun = await s.api('POST', '/autobackup/run');
        A.add('m11-B 口令取不到时手动备份返回 400', bRun.status === 400, String(bRun.status));
      } else if (ctx.variant === 'C') {
        A.add('m11-C 口令太短报 /不合格/', /不合格/.test(first.passphraseError || ''), String(first.passphraseError));
      } else if (ctx.variant === 'D') {
        A.add('m11-D 退出码 3 报 /执行失败（3）/', /执行失败（3）/.test(first.passphraseError || ''), String(first.passphraseError));
      } else if (ctx.variant === 'E') {
        A.add('m11-E 互斥报 /只能设置一个/ 且不卡 pending', /只能设置一个/.test(first.passphraseError || '') && !first.passphrasePending, JSON.stringify(first.passphraseError));
      }
    } catch (e) {
      A.add('m11-child 执行无异常', false, e.stack || e.message);
    } finally {
      await stopServerInstance(s && s.inst);
    }
    return A.checks;
  },

  // ---------- G-03：S3 与 WebDAV prune 只淘汰直属层 ----------
  async 'g03-prune'(ctx) {
    const A = makeAsserter();
    try {
      const ops = require(path.join(ROOT, 'server/autobackup-ops.js'));
      const creds = {
        endpoint: ctx.s3Url, accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY', region: 'auto',
      };
      const st = { prefix: ctx.prefix, retain: 2, s3: { bucket: ctx.bucket } };
      const removed = await ops.pruneOld(creds, st, null);
      const s3Stats = await (await fetch(`${ctx.s3Url}/__s3stats`)).json();
      const deleted = s3Stats.deleted;
      const remain = ((s3Stats.buckets || {})[ctx.bucket]) || [];
      const nestedDeleted = deleted.filter((k) => k.slice(ctx.prefix.length).includes('/'));
      A.add('G-03 S3 未删除任何嵌套子前缀（-archive/ 或 sub-archive/）中的对象',
        nestedDeleted.length === 0, JSON.stringify(deleted));
      A.add('G-03 S3 只删除了最旧的 1 个直属备份 b1',
        deleted.length === 1 && deleted[0] === ctx.expectDeletedB1, `removed=${removed} deleted=${JSON.stringify(deleted)}`);
      A.add('G-03 S3 直属层保留最新 retain=2 个且嵌套与用户文件全保留',
        remain.includes(ctx.b2Key) && remain.includes(ctx.b3Key) && !remain.includes(ctx.b1Key)
        && remain.includes(ctx.archiveKey) && remain.includes(ctx.subKey) && remain.includes(ctx.userFileKey)
        && remain.filter((k) => !k.slice(ctx.prefix.length).includes('/') && /cf-console-backup-/.test(k)).length === 2,
        JSON.stringify(remain));

      // WebDAV prune
      const davCreds = { username: 'davuser', password: 'dav-pass-1' };
      const stW = { prefix: 'g03/', retain: 2, webdav: { url: ctx.davBase } };
      const dirUrl = ops.webdavDirUrl(stW);
      await fetch(`${ctx.davOrigin}/__control`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resetLog: true,
          prefixRules: {
            '/dav/g03/': {
              status: 207,
              items: [
                { href: '/dav/g03/' },
                { href: '/dav/g03/cf-console-backup-20260101-000000000.cfbackup', size: 10 },
                { href: '/dav/g03/cf-console-backup-20260201-000000000.cfbackup', size: 10 },
                { href: '/dav/g03/cf-console-backup-20260301-000000000.cfbackup', size: 10 },
                { href: '/dav/g03/sub-archive/' },
                { href: '/dav/g03/sub-archive/cf-console-backup-20261201-000000000.cfbackup', size: 10 },
                { href: '/dav/g03/readme.txt', size: 10 },
              ],
            },
          },
        }),
      });
      const wRemoved = await ops.pruneWebdav(dirUrl, stW, davCreds, null);
      const dStats = await (await fetch(`${ctx.davOrigin}/__stats`)).json();
      A.add('G-03 WebDAV 仅淘汰直属最旧 b1，不碰子目录/嵌套文件/readme',
        wRemoved === 1 && dStats.deleted.length === 1 && dStats.deleted[0] === '/dav/g03/cf-console-backup-20260101-000000000.cfbackup',
        JSON.stringify(dStats.deleted));
    } catch (e) {
      A.add('g03-prune 执行无异常', false, e.stack || e.message);
    }
    return A.checks;
  },

  // ---------- G-08：修复损坏配置后清除 loadError ----------
  async 'g08-loaderror'(ctx) {
    const A = makeAsserter();
    let s = null;
    try {
      fs.mkdirSync(ctx.dataDir, { recursive: true });
      fs.writeFileSync(path.join(ctx.dataDir, 'autobackup.json'), '{broken json!!!', 'utf8');
      const store = require(path.join(ROOT, 'server/store.js'));
      const autobackup = require(path.join(ROOT, 'server/autobackup.js'));
      s = await bootAuthedServer();
      const st1 = (await s.api('GET', '/autobackup')).body;
      A.add('损坏启动时 publicState().loadError 非空', typeof st1.loadError === 'string' && st1.loadError.length > 0, String(st1.loadError));

      // 保存失败（写盘抛错）不得清除 loadError
      const realWrite = store.writeDataFile;
      store.writeDataFile = () => { throw new Error('模拟磁盘写入失败'); };
      let failedWriteThrew = false;
      try { autobackup.updateConfig({ retain: 5 }); } catch { failedWriteThrew = true; }
      finally { store.writeDataFile = realWrite; }
      const afterFail = autobackup.publicState();
      A.add('保存失败时不误清 loadError', failedWriteThrew && !!afterFail.loadError, `threw=${failedWriteThrew} loadError=${afterFail.loadError}`);

      const put = await s.api('PUT', '/autobackup', {
        target: 's3', intervalHours: 24, retain: 4, prefix: 'fixed-g08/',
        s3: { endpoint: ctx.s3Url, region: 'auto', bucket: 'g08-bucket', accessKeyId: 'AKIA12345678', secret: 'g08-secret-12345' },
      });
      A.add('修复配置 PUT 返回 200 且响应 loadError 已清空', put.status === 200 && !put.body.loadError, `${put.status} loadError=${put.body && put.body.loadError}`);
      const st2 = (await s.api('GET', '/autobackup')).body;
      A.add('后续 GET /autobackup 的 loadError 持续为空（与初始健康值一致）', !st2.loadError, String(st2.loadError));
      const { json } = readCfgJson(ctx.dataDir);
      A.add('磁盘 autobackup.json 已修复为合法 JSON 且前缀正确', json.prefix === 'fixed-g08/' && json.retain === 4, JSON.stringify({ prefix: json.prefix, retain: json.retain }));
    } catch (e) {
      A.add('g08-loaderror 执行无异常', false, e.stack || e.message);
    } finally {
      await stopServerInstance(s && s.inst);
    }
    return A.checks;
  },

  // ---------- C-09：WebDAV 测试连接前缀错误处理 ----------
  async 'c09-webdav'(ctx) {
    const A = makeAsserter();
    let s = null;
    const setRule = async (ruleBody) => {
      await fetch(`${ctx.davOrigin}/__control`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ruleBody),
      });
    };
    try {
      s = await bootAuthedServer();
      const put = await s.api('PUT', '/autobackup', {
        target: 'webdav', intervalHours: 24, retain: 3, prefix: 's3-prefix/',
        webdav: { url: ctx.davBase, username: 'davuser', password: 'dav-pass-1' },
      });
      A.add('保存 WebDAV 配置 200', put.status === 200, `${put.status} ${JSON.stringify(put.body)}`);

      const cases = [
        { code: 403, re: /403/ }, { code: 401, re: /401|认证失败/ }, { code: 500, re: /500/ },
      ];
      for (const c of cases) {
        await setRule({
          resetLog: true, baseDepth0Status: 207,
          prefixRules: { '/dav/s3-prefix/': { status: c.code } },
        });
        const r = await s.api('POST', '/autobackup/test');
        const stStats = await (await fetch(`${ctx.davOrigin}/__stats`)).json();
        const methods = stStats.requests.map((q) => q.method);
        A.add(`C-09 前缀 ${c.code}：返回非 2xx（502）且 error 含真实原因`,
          r.status >= 400 && r.status < 600 && c.re.test((r.body && r.body.error) || ''),
          `status=${r.status} body=${JSON.stringify(r.body)}`);
        A.add(`C-09 前缀 ${c.code}：测试连接只发只读请求（无 PUT/DELETE/MKCOL/POST）`,
          methods.length > 0 && methods.every((m) => ['PROPFIND', 'GET', 'HEAD'].includes(m)),
          JSON.stringify(methods));
      }

      // 404 容忍：目录尚未创建
      await setRule({
        resetLog: true, baseDepth0Status: 207,
        prefixRules: { '/dav/s3-prefix/': { status: 404 } },
      });
      const r404 = await s.api('POST', '/autobackup/test');
      A.add('C-09 前缀 404：返回 200 且 ok:true existing:0',
        r404.status === 200 && r404.body && r404.body.ok === true && r404.body.existing === 0,
        `${r404.status} ${JSON.stringify(r404.body)}`);

      // 基础地址 404 不容忍
      await setRule({ baseDepth0Status: 404 });
      const rBase404 = await s.api('POST', '/autobackup/test');
      A.add('C-09 基础地址 404：仍返回非 2xx（不放宽基础目录）', rBase404.status >= 400, `${rBase404.status}`);
      await setRule({ baseDepth0Status: 207 });

      // 正常 207 计数直属备份文件
      await setRule({
        resetLog: true,
        prefixRules: {
          '/dav/s3-prefix/': {
            status: 207,
            items: [
              { href: '/dav/s3-prefix/' },
              { href: '/dav/s3-prefix/cf-console-backup-20260101-000000000.cfbackup', size: 10 },
              { href: '/dav/s3-prefix/cf-console-backup-20260201-000000000.cfbackup', size: 10 },
              { href: '/dav/s3-prefix/sub/' },
              { href: '/dav/s3-prefix/readme.txt', size: 10 },
            ],
          },
        },
      });
      const rOk = await s.api('POST', '/autobackup/test');
      A.add('C-09 前缀 207 正常列表：返回 200 且 existing=2（直属备份份数）',
        rOk.status === 200 && rOk.body && rOk.body.ok === true && rOk.body.existing === 2,
        `${rOk.status} ${JSON.stringify(rOk.body)}`);
    } catch (e) {
      A.add('c09-webdav 执行无异常', false, e.stack || e.message);
    } finally {
      await stopServerInstance(s && s.inst);
    }
    return A.checks;
  },

  // ---------- C-11：测试连接支持未保存表单候选参数（只读、不落盘） ----------
  async 'c11-candidate'(ctx) {
    const A = makeAsserter();
    let s = null;
    const cfgPath = () => path.join(ctx.dataDir, 'autobackup.json');
    try {
      s = await bootAuthedServer();
      // 1. 初始已保存配置不完整（缺 endpoint / secret 等），候选给全则按候选测试
      const seed = await s.api('PUT', '/autobackup', { prefix: 'old-prefix/', s3: { bucket: 'old-bucket' } });
      A.add('初始保存不完整配置 200', seed.status === 200, String(seed.status));
      const before1 = fs.readFileSync(cfgPath());

      await fetch(`${ctx.s3Url}/__s3control`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resetLog: true }),
      });
      const cand = {
        target: 's3', intervalHours: 24, retain: 5, prefix: 'cand-prefix',
        s3: { endpoint: ctx.s3Url, region: 'auto', bucket: 'cand-bucket', accessKeyId: 'AKIA12345678', secret: 'candidate-secret-12345' },
      };
      const t1 = await s.api('POST', '/autobackup/test', cand);
      const s3st1 = await (await fetch(`${ctx.s3Url}/__s3stats`)).json();
      A.add('C-11 未保存完整 S3 候选参数测试返回 200 {ok:true}（不再误报请先补全）',
        t1.status === 200 && t1.body && t1.body.ok === true && t1.body.bucket === 'cand-bucket' && t1.body.prefix === 'cand-prefix/',
        `${t1.status} ${JSON.stringify(t1.body)}`);
      A.add('C-11 S3 桩确实收到候选 bucket/prefix 的列举请求（且带 delimiter=/）',
        (s3st1.listRequests || []).some((q) => q.bucket === 'cand-bucket' && q.prefix === 'cand-prefix/' && q.delimiter === '/'),
        JSON.stringify(s3st1.listRequests));
      A.add('C-11 existing 只统计直属层备份（候选桶内 2 份直属 + 1 份嵌套 → 2）',
        t1.body && t1.body.existing === 2, `existing=${t1.body && t1.body.existing}`);
      A.add('C-11 候选测试后磁盘 autobackup.json 字节完全不变', fs.readFileSync(cfgPath()).equals(before1), '磁盘文件发生变化');
      const pubAfter1 = (await s.api('GET', '/autobackup')).body;
      A.add('C-11 候选测试后内存已保存配置未变（仍是 old-bucket / old-prefix/）',
        pubAfter1.s3.bucket === 'old-bucket' && pubAfter1.prefix === 'old-prefix/', JSON.stringify(pubAfter1.s3));

      // 候选校验失败返回 400 且不落盘
      const badUrl = await s.api('POST', '/autobackup/test', { target: 's3', s3: { endpoint: 'not-a-valid-url' } });
      A.add('C-11 非法 endpoint 候选返回 400 且磁盘不变', badUrl.status === 400 && fs.readFileSync(cfgPath()).equals(before1), String(badUrl.status));
      const badInterval = await s.api('POST', '/autobackup/test', { intervalHours: 0 });
      A.add('C-11 非法 interval 候选返回 400 且磁盘不变', badInterval.status === 400 && fs.readFileSync(cfgPath()).equals(before1), String(badInterval.status));

      // 2. WebDAV 密码留空沿用已存、显式错误新密码 401、不落盘
      const wdSave = await s.api('PUT', '/autobackup', {
        target: 'webdav', intervalHours: 24, retain: 3, prefix: 'wd/',
        webdav: { url: ctx.davBase, username: 'davuser', password: 'correct-dav-pass' },
      });
      A.add('保存完整 WebDAV 配置 200', wdSave.status === 200, String(wdSave.status));
      const beforeWd = fs.readFileSync(cfgPath());
      await fetch(`${ctx.davOrigin}/__control`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resetLog: true, baseDepth0Status: 207, auth: { username: 'davuser', password: 'correct-dav-pass' },
          prefixRules: {
            '/dav/wd/': {
              status: 207,
              items: [
                { href: '/dav/wd/' },
                { href: '/dav/wd/cf-console-backup-20260301-000000000.cfbackup', size: 10 },
              ],
            },
          },
        }),
      });
      const wdBlank = await s.api('POST', '/autobackup/test', {
        target: 'webdav', webdav: { url: ctx.davBase, username: 'davuser', password: '' },
      });
      A.add('C-11 候选密码留空（""）沿用已存密码 → 200 且 existing=1',
        wdBlank.status === 200 && wdBlank.body && wdBlank.body.ok === true && wdBlank.body.existing === 1,
        `${wdBlank.status} ${JSON.stringify(wdBlank.body)}`);

      const wdWrong = await s.api('POST', '/autobackup/test', {
        target: 'webdav', webdav: { password: 'wrong-dav-password' },
      });
      A.add('C-11 候选显式给错误新密码（非空）→ 非 2xx 且提示认证失败/401',
        wdWrong.status >= 400 && /401|认证失败/.test((wdWrong.body && wdWrong.body.error) || ''),
        `${wdWrong.status} ${JSON.stringify(wdWrong.body)}`);
      A.add('C-11 两次候选密码测试后磁盘配置字节完全不变', fs.readFileSync(cfgPath()).equals(beforeWd), '磁盘被候选写入');
      await fetch(`${ctx.davOrigin}/__control`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auth: null }),
      });

      // 3. 兼容旧客户端：无 body / {} / 无业务字段对象
      const rNoBody = await s.api('POST', '/autobackup/test');
      const rEmptyObj = await s.api('POST', '/autobackup/test', {});
      const rNoBiz = await s.api('POST', '/autobackup/test', { unrelated: 123 });
      A.add('C-11 无 body 测试已保存配置 → 200 向后兼容', rNoBody.status === 200 && rNoBody.body && rNoBody.body.ok === true, `${rNoBody.status}`);
      A.add('C-11 {} 测试已保存配置 → 200 向后兼容', rEmptyObj.status === 200 && rEmptyObj.body && rEmptyObj.body.ok === true, `${rEmptyObj.status}`);
      A.add('C-11 无业务字段对象仍按已保存配置测试 → 200', rNoBiz.status === 200 && rNoBiz.body && rNoBiz.body.ok === true, `${rNoBiz.status}`);

      // 4. S3 部分字段候选（只改 prefix）合并已存配置
      await s.api('PUT', '/autobackup', {
        target: 's3', intervalHours: 24, retain: 3, prefix: 's3cand/',
        s3: { endpoint: ctx.s3Url, region: 'auto', bucket: 'cand-bucket', accessKeyId: 'AKIA12345678', secret: 'stored-secret-9999' },
      });
      const beforeS3Part = fs.readFileSync(cfgPath());
      await fetch(`${ctx.s3Url}/__s3control`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resetLog: true }),
      });
      const s3Part = await s.api('POST', '/autobackup/test', { prefix: 'only-prefix' });
      A.add('C-11 部分候选（只改 prefix）沿用已存 bucket/endpoint → 200 且新前缀生效',
        s3Part.status === 200 && s3Part.body && s3Part.body.prefix === 'only-prefix/',
        `${s3Part.status} ${JSON.stringify(s3Part.body)}`);
      A.add('C-11 部分候选测试后磁盘仍字节不变', fs.readFileSync(cfgPath()).equals(beforeS3Part), '磁盘被部分候选写入');
    } catch (e) {
      A.add('c11-candidate 执行无异常', false, e.stack || e.message);
    } finally {
      await stopServerInstance(s && s.inst);
    }
    return A.checks;
  },
};

// ================= 内存 HTTP 桩（父进程侧） =================
function listenServer(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    try { srv.closeAllConnections && srv.closeAllConnections(); } catch { /* ignore */ }
    try { srv.close(() => resolve()); } catch { resolve(); }
  });
}

async function startCfStub() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"success":true,"result":{}}');
  });
  const port = await listenServer(srv);
  return { srv, port };
}

async function startDavStub() {
  const state = {
    baseDepth0Status: 207,
    prefixRules: {},
    auth: null,
    requests: [],
    deleted: [],
    files: new Map(),
    dirs: new Set(['/dav/']),
  };
  const srv = http.createServer(async (req, res) => {
    const raw = await readBodyBuf(req);
    const u = new URL(req.url, 'http://127.0.0.1');
    let pathname;
    try { pathname = decodeURIComponent(u.pathname); } catch { pathname = u.pathname; }

    if (u.pathname === '/__control' && req.method === 'POST') {
      const b = JSON.parse(raw.toString('utf8') || '{}');
      if (b.prefixRules !== undefined) state.prefixRules = b.prefixRules;
      if (b.baseDepth0Status !== undefined) state.baseDepth0Status = b.baseDepth0Status;
      if (b.auth !== undefined) state.auth = b.auth;
      if (b.resetLog) { state.requests = []; state.deleted = []; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (u.pathname === '/__stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ requests: state.requests, deleted: state.deleted }));
      return;
    }

    state.requests.push({ method: req.method, path: pathname, depth: req.headers.depth || '' });

    if (state.auth) {
      const want = `Basic ${Buffer.from(`${state.auth.username}:${state.auth.password}`).toString('base64')}`;
      if (req.headers.authorization !== want) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('Unauthorized');
        return;
      }
    }

    const depth = String(req.headers.depth || '');
    const xmlReply = (status, hrefsWithMeta) => {
      const items = hrefsWithMeta.map((it) => {
        const h = typeof it === 'string' ? it : it.href;
        const sz = typeof it === 'string' ? 0 : (it.size || 0);
        return `<d:response><d:href>${xmlEscape(h)}</d:href>` +
          `<d:propstat><d:prop><d:getcontentlength>${sz}</d:getcontentlength>` +
          '<d:getlastmodified>Wed, 01 Jan 2026 00:00:00 GMT</d:getlastmodified></d:prop>' +
          '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
      }).join('');
      res.writeHead(status, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${items}</d:multistatus>`);
    };
    const fail = (code) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(`HTTP ${code}`); };

    if (req.method === 'PROPFIND') {
      if (depth === '0') {
        if (state.baseDepth0Status !== 207 && state.baseDepth0Status !== 200) return fail(state.baseDepth0Status);
        const selfHref = pathname.endsWith('/') ? pathname : `${pathname}/`;
        return xmlReply(207, [selfHref]);
      }
      const dirKey = pathname.endsWith('/') ? pathname : `${pathname}/`;
      const rule = state.prefixRules[dirKey];
      if (rule) {
        if (rule.status !== 207 && rule.status !== 200) return fail(rule.status);
        return xmlReply(207, rule.items || [{ href: dirKey }]);
      }
      const hasFiles = [...state.files.keys()].some((k) => k.startsWith(dirKey));
      if (!state.dirs.has(dirKey) && !hasFiles) return fail(404);
      const items = [dirKey];
      for (const k of [...state.files.keys()].sort()) {
        if (!k.startsWith(dirKey)) continue;
        const rel = k.slice(dirKey.length);
        if (!rel || rel.includes('/')) continue;
        items.push({ href: k, size: state.files.get(k).length });
      }
      for (const d of state.dirs) {
        if (d !== dirKey && d.startsWith(dirKey)) items.push(d);
      }
      return xmlReply(207, items);
    }
    if (req.method === 'MKCOL') {
      const dirKey = pathname.endsWith('/') ? pathname : `${pathname}/`;
      state.dirs.add(dirKey);
      res.writeHead(201); res.end(); return;
    }
    if (req.method === 'PUT') {
      state.files.set(pathname, raw);
      res.writeHead(201); res.end(); return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!state.files.has(pathname)) return fail(404);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(req.method === 'HEAD' ? undefined : state.files.get(pathname));
      return;
    }
    if (req.method === 'DELETE') {
      state.deleted.push(pathname);
      state.files.delete(pathname);
      res.writeHead(204); res.end(); return;
    }
    fail(405);
  });
  const port = await listenServer(srv);
  return { srv, port, origin: `http://127.0.0.1:${port}`, davBase: `http://127.0.0.1:${port}/dav/` };
}

async function startS3Stub() {
  const state = { buckets: new Map(), s3Lists: [], deleted: [] };
  const mapOf = (b) => {
    if (!state.buckets.has(b)) state.buckets.set(b, new Map());
    return state.buckets.get(b);
  };
  const srv = http.createServer(async (req, res) => {
    const raw = await readBodyBuf(req);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/__s3stats') {
      const buckets = {};
      for (const [b, m] of state.buckets) buckets[b] = [...m.keys()];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ listRequests: state.s3Lists, deleted: state.deleted, buckets }));
      return;
    }
    if (u.pathname === '/__s3control' && req.method === 'POST') {
      const b = JSON.parse(raw.toString('utf8') || '{}');
      if (b.resetLog) { state.s3Lists = []; state.deleted = []; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }

    let fullPath;
    try { fullPath = decodeURIComponent(u.pathname).replace(/^\/+/, ''); } catch { fullPath = u.pathname.replace(/^\/+/, ''); }
    const slash = fullPath.indexOf('/');
    const bucket = slash < 0 ? fullPath : fullPath.slice(0, slash);
    const key = slash < 0 ? '' : fullPath.slice(slash + 1);

    if (req.method === 'GET' && bucket && !key) {
      if (u.searchParams.get('list-type') !== '2') {
        res.writeHead(400, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>InvalidArgument</Code><Message>list-type must be 2</Message></Error>');
        return;
      }
      const prefix = u.searchParams.get('prefix') || '';
      const delim = u.searchParams.get('delimiter') || '';
      const maxKeys = Math.min(Math.max(Number(u.searchParams.get('max-keys')) || 1000, 1), 1000);
      const token = u.searchParams.get('continuation-token');
      state.s3Lists.push({ bucket, prefix, delimiter: delim, cursor: token });

      const all = [...mapOf(bucket).keys()].filter((k) => k.startsWith(prefix)).sort();
      let entries;
      if (delim) {
        const seen = new Set();
        const combined = [];
        for (const k of all) {
          const rel = k.slice(prefix.length);
          if (rel.includes(delim)) {
            const p = prefix + rel.slice(0, rel.indexOf(delim) + 1);
            if (!seen.has(p)) { seen.add(p); combined.push({ t: 'p', name: p }); }
          } else {
            combined.push({ t: 'k', name: k });
          }
        }
        combined.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
        entries = combined;
      } else {
        entries = all.map((k) => ({ t: 'k', name: k }));
      }
      let start = 0;
      if (token) {
        const n = Number(token);
        if (Number.isInteger(n) && n >= 0) start = n;
      }
      const page = entries.slice(start, start + maxKeys);
      const isTrunc = start + page.length < entries.length;
      const contents = page.filter((e) => e.t === 'k').map((e) =>
        `<Contents><Key>${xmlEscape(e.name)}</Key><Size>${(mapOf(bucket).get(e.name) || Buffer.alloc(0)).length}</Size>` +
        `<LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents>`).join('');
      const commons = page.filter((e) => e.t === 'p').map((e) =>
        `<CommonPrefixes><Prefix>${xmlEscape(e.name)}</Prefix></CommonPrefixes>`).join('');
      const next = isTrunc ? `<NextContinuationToken>${start + page.length}</NextContinuationToken>` : '';
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${xmlEscape(bucket)}</Name>` +
        `<Prefix>${xmlEscape(prefix)}</Prefix><IsTruncated>${isTrunc}</IsTruncated>` +
        `<KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys>${next}${contents}${commons}</ListBucketResult>`);
      return;
    }
    if (req.method === 'PUT' && key) {
      mapOf(bucket).set(key, raw);
      res.writeHead(200, { ETag: '"stub-etag"' }); res.end(); return;
    }
    if (req.method === 'DELETE' && key) {
      state.deleted.push(key);
      mapOf(bucket).delete(key);
      res.writeHead(204); res.end(); return;
    }
    if (req.method === 'GET' && key) {
      const m = mapOf(bucket);
      if (!m.has(key)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200); res.end(m.get(key)); return;
    }
    res.writeHead(200); res.end();
  });
  const port = await listenServer(srv);
  return { srv, port, url: `http://127.0.0.1:${port}` };
}

// ================= 父进程编排 =================
async function runParent() {
  let pass = 0;
  let fail = 0;
  const failures = [];
  const check = (name, ok, detail = '') => {
    if (ok) {
      pass += 1;
      console.log(`PASS ${name}`);
    } else {
      fail += 1;
      failures.push({ name, detail: String(detail).slice(0, 800) });
      console.log(`FAIL ${name}  -- ${String(detail).slice(0, 800)}`);
    }
  };

  const tmpDirs = [];
  const mkTmp = (tag) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `r2b-${tag}-`));
    tmpDirs.push(d);
    return d;
  };

  let cfStub = null;
  let davStub = null;
  let s3Stub = null;
  async function runChild(mode, { dataDir, env = {}, ctx = {}, timeoutMs = 90000 } = {}) {
    const dir = dataDir || mkTmp(mode);
    const baseEnv = { ...process.env };
    delete baseEnv.AUTOBACKUP_PASSPHRASE;
    delete baseEnv.AUTOBACKUP_PASSPHRASE_FILE;
    delete baseEnv.AUTOBACKUP_PASSPHRASE_CMD;
    delete baseEnv.ENCRYPTION_KEY;
    delete baseEnv.R2B_COUNTER_FILE;

    const childEnv = {
      ...baseEnv,
      DATA_DIR: dir,
      PORT: '0',
      ADMIN_USER: 'tester',
      ADMIN_PASSWORD: 'str0ng-pass-9',
      SCRYPT_N: '1024',
      WRITE_RATE_PER_MIN: '100000',
      R2_ALLOW_INSECURE: '1',
      WEBDAV_ALLOW_INSECURE: '1',
      CF_API_HOST: '127.0.0.1',
      CF_API_PORT: String(cfStub.port),
      CF_API_PROTO: 'http',
      HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '', NO_PROXY: '*',
      R2B_CTX: JSON.stringify({ dataDir: dir, davOrigin: davStub.origin, davBase: davStub.davBase, s3Url: s3Stub.url, ...ctx }),
      ...env,
    };

    return new Promise((resolve) => {
      const child = spawn(process.execPath, [SCRIPT_PATH, '--child', mode], {
        env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      let out = '';
      let err = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve({ timedOut: true, code: null, result: null, stdout: out.slice(-3000), stderr: err.slice(-3000) });
      }, timeoutMs);
      child.stdout.on('data', (d) => { out += d.toString('utf8'); if (out.length > 400000) out = out.slice(-200000); });
      child.stderr.on('data', (d) => { err += d.toString('utf8'); if (err.length > 200000) err = err.slice(-100000); });
      child.on('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ error: e.message, code: -1, result: null, stdout: out.slice(-3000), stderr: err.slice(-3000) });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        let result = null;
        const lines = out.split(/\r?\n/);
        for (const line of lines) {
          if (line.startsWith('__R2B_RESULT__')) {
            try { result = JSON.parse(line.slice('__R2B_RESULT__'.length)); } catch { /* ignore */ }
          }
        }
        resolve({ code, result, stdout: out, stderr: err });
      });
    });
  }

  async function runGroup(label, mode, opts) {
    const r = await runChild(mode, opts);
    if (r.result && Array.isArray(r.result.checks) && r.result.checks.length) {
      for (const c of r.result.checks) check(`${label} / ${c.name}`, c.ok, c.detail);
    } else {
      check(`${label} / 子进程正常产出断言结果`, false,
        `code=${r.code} timedOut=${!!r.timedOut} err=${r.error || ''}\nstdout tail:\n${(r.stdout || '').slice(-1500)}\nstderr tail:\n${(r.stderr || '').slice(-1200)}`);
    }
    return r;
  }

  try {
    cfStub = await startCfStub();
    davStub = await startDavStub();
    s3Stub = await startS3Stub();

    // ---------- 1. C-01 外部注入清除卷内旧口令密文 ----------
    console.log('\n== 1. C-01 外部口令注入后清除卷内旧密文 ==');
    {
      const d1 = mkTmp('c01-env');
      await runGroup('C-01 seed(env 前置)', 'c01-seed', { dataDir: d1, ctx: {} });
      const cipherBlobOf = (json) => {
        const p = json && json.passphrase;
        return p && typeof p === 'object'
          ? (Object.values(p).filter((v) => typeof v === 'string').sort((a, b) => b.length - a.length)[0] || '')
          : String(p || '');
      };
      const oldCipherBlob = cipherBlobOf(readCfgJson(d1).json);
      await runGroup('C-01 env 注入冷启动', 'c01-external-boot', {
        dataDir: d1,
        env: { AUTOBACKUP_PASSPHRASE: 'SharedPass12345' },
        ctx: { expectSource: 'env', expectPass: 'SharedPass12345', oldCipherBlob },
      });

      const d2 = mkTmp('c01-file');
      await runGroup('C-01 seed(file 前置)', 'c01-seed', { dataDir: d2 });
      const oldCipherBlob2 = cipherBlobOf(readCfgJson(d2).json);
      const passFile = path.join(mkTmp('passfile'), 'pass.txt');
      fs.writeFileSync(passFile, 'SharedPass12345\n', 'utf8');
      await runGroup('C-01 _FILE 注入冷启动', 'c01-external-boot', {
        dataDir: d2,
        env: { AUTOBACKUP_PASSPHRASE_FILE: passFile },
        ctx: { expectSource: 'file', expectPass: 'SharedPass12345', oldCipherBlob: oldCipherBlob2 },
      });

      const d3 = mkTmp('c01-control');
      await runGroup('C-01 无外部来源 seed', 'c01-seed', { dataDir: d3 });
      await runGroup('C-01 无外部来源对照冷启动', 'c01-control-boot', { dataDir: d3 });
    }

    // ---------- 2. A-07 外部源配置即托管，非法也不允许界面写口令 ----------
    console.log('\n== 2. A-07 外部源配置即禁界面改口令 ==');
    {
      await runGroup('A-07 env=short', 'a07-boot', {
        env: { AUTOBACKUP_PASSPHRASE: 'short' },
        ctx: { errorRe: '不合格', expectSource: 'env' },
      });
      const emptyDir = mkTmp('empty-passfile');
      const emptyFile = path.join(emptyDir, 'empty.txt');
      fs.writeFileSync(emptyFile, '', 'utf8');
      await runGroup('A-07 _FILE 空文件', 'a07-boot', {
        env: { AUTOBACKUP_PASSPHRASE_FILE: emptyFile },
        ctx: { errorRe: '空的|不合格', expectSource: 'file' },
      });
      const markerPath = path.join(mkTmp('a07-marker'), 'ran.txt');
      const conflictScript = writeScript(mkTmp('a07-script'), 'mark.js', `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');`);
      await runGroup('A-07 _CMD 与 env 互斥', 'a07-boot', {
        env: {
          AUTOBACKUP_PASSPHRASE: 'valid-env-pass-123',
          AUTOBACKUP_PASSPHRASE_CMD: `"${process.execPath}" "${conflictScript}"`,
        },
        ctx: { errorRe: '只能设置一个', expectSource: 'cmd', markerPath },
      });
    }

    // ---------- 3. C-02 CMD 失败节流重试 / 并发共享 / 互斥 0 执行 / A-08 ----------
    console.log('\n== 3. C-02 CMD 失败节流重试 + 互斥前移 + A-08 ==');
    {
      const tDir = mkTmp('c02-throttle');
      const counterFile = path.join(tDir, 'count.txt');
      const retryScript = writeScript(tDir, 'retry.js', [
        "const fs = require('node:fs');",
        'const f = process.argv[2];',
        'let n = 0;',
        "try { n = Number(fs.readFileSync(f, 'utf8')) || 0; } catch {}",
        'n += 1;',
        'fs.writeFileSync(f, String(n));',
        'if (n <= 2) process.exit(3);',
        "process.stdout.write('kms-recovered-pass-123\\n');",
      ].join('\n'));
      await runGroup('C-02 失败节流与重试恢复', 'c02-throttle', {
        env: { AUTOBACKUP_PASSPHRASE_CMD: `"${process.execPath}" "${retryScript}" "${counterFile}"` },
        ctx: { counterFile },
      });

      const cDir = mkTmp('c02-conc');
      const concCounter = path.join(cDir, 'conc-count.txt');
      const concScript = writeScript(cDir, 'conc.js', [
        "const fs = require('node:fs');",
        'const f = process.argv[2];',
        'let n = 0;',
        "try { n = Number(fs.readFileSync(f, 'utf8')) || 0; } catch {}",
        'fs.writeFileSync(f, String(n + 1));',
        "setTimeout(() => { process.stdout.write('concurrent-pass-123\\n'); }, 300);",
      ].join('\n'));
      await runGroup('C-02 并发共享进行中 promise', 'c02-concurrency', {
        env: {
          AUTOBACKUP_PASSPHRASE_CMD: `"${process.execPath}" "${concScript}" "${concCounter}"`,
          R2B_COUNTER_FILE: concCounter,
        },
        ctx: {},
      });

      const xDir = mkTmp('c02-x');
      const xMarker = path.join(xDir, 'executed.marker');
      const xScript = writeScript(xDir, 'x.js', `require('node:fs').writeFileSync(${JSON.stringify(xMarker)}, 'x');`);
      await runGroup('C-02 互斥 0 执行', 'c02-conflict', {
        env: {
          AUTOBACKUP_PASSPHRASE_CMD: `"${process.execPath}" "${xScript}"`,
          AUTOBACKUP_PASSPHRASE: 'mutual-excl-pass-123',
        },
        ctx: { markerPath: xMarker },
      });

      // A-08 静态注释检查（直接父进程读源码）
      const passSrc = fs.readFileSync(path.join(ROOT, 'server/autobackup-pass.js'), 'utf8');
      const cfgSrc = fs.readFileSync(path.join(ROOT, 'server/autobackup-config.js'), 'utf8');
      const stale10 = (txt) => /最多\s*10\s*秒|10\s*s\s*超时|超时[^\n]{0,12}10\s*(s|秒)/i.test(txt)
        || (txt.split(/\r?\n/).some((l) => l.trim().startsWith('//') && /10\s*(s|秒)/i.test(l) && /超时|timeout/i.test(l)));
      check('A-08 autobackup-pass.js / autobackup-config.js 无 CMD 10s 旧注释残留',
        !stale10(passSrc) && !stale10(cfgSrc), '仍存在 10s/10 秒 超时旧注释');
      check('A-08 CMD_TIMEOUT_MS 代码常量保持 30000',
        require(path.join(ROOT, 'server/autobackup-config.js')).CMD_TIMEOUT_MS === 30000, 'CMD_TIMEOUT_MS 变了');
    }

    // ---------- 4. m11 A–E 等价回归 ----------
    console.log('\n== 4. m11 第 38 节 A–E 等价回归 ==');
    {
      const scriptOf = (arg) => {
        const d = mkTmp('m11-script');
        const p = path.join(d, 'pass.js');
        fs.writeFileSync(p, 'process.stdout.write(process.argv[2] ?? "");', 'utf8');
        return `"${process.execPath}" "${p}"${arg === undefined ? '' : ` "${arg}"`}`;
      };
      const GOOD = 'cmd-pass-1234567';
      await runGroup('m11-A', 'm11-child', {
        env: { AUTOBACKUP_PASSPHRASE_CMD: scriptOf(GOOD) }, ctx: { variant: 'A', goodPass: GOOD },
      });
      await runGroup('m11-B', 'm11-child', {
        env: { AUTOBACKUP_PASSPHRASE_CMD: scriptOf(undefined) }, ctx: { variant: 'B' },
      });
      await runGroup('m11-C', 'm11-child', {
        env: { AUTOBACKUP_PASSPHRASE_CMD: scriptOf('123456') }, ctx: { variant: 'C' },
      });
      await runGroup('m11-D', 'm11-child', {
        env: { AUTOBACKUP_PASSPHRASE_CMD: `"${process.execPath}" -e "process.exit(3)"` }, ctx: { variant: 'D' },
      });
      await runGroup('m11-E', 'm11-child', {
        env: { AUTOBACKUP_PASSPHRASE_CMD: scriptOf(GOOD), AUTOBACKUP_PASSPHRASE: 'from-env-pass-123' },
        ctx: { variant: 'E' },
      });
    }

    // ---------- 5. G-03 保留淘汰只处理直属层 ----------
    console.log('\n== 5. G-03 保留淘汰只处理直属层 ==');
    {
      const bucket = 'prune-bucket';
      const prefix = 'backups/2026/';
      const b1Key = `${prefix}cf-console-backup-20260101-000000000.cfbackup`;
      const b2Key = `${prefix}cf-console-backup-20260201-000000000.cfbackup`;
      const b3Key = `${prefix}cf-console-backup-20260301-000000000.cfbackup`;
      const archiveKey = `${prefix}-archive/cf-console-backup-20261201-000000000.cfbackup`;
      const subKey = `${prefix}sub-archive/cf-console-backup-20261101-000000000.cfbackup`;
      const userFileKey = `${prefix}readme.txt`;
      await fetch(`${s3Stub.url}/__s3control`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resetLog: true }),
      });
      // 直接通过 S3 PUT 灌入对象
      for (const k of [b1Key, b2Key, b3Key, archiveKey, subKey, userFileKey]) {
        const putR = await fetch(`${s3Stub.url}/${bucket}/${k.split('/').map(encodeURIComponent).join('/')}`, { method: 'PUT', body: 'x' });
        if (putR.status >= 300) throw new Error(`S3 桩预置失败 ${putR.status}`);
      }
      await runGroup('G-03 S3+WebDAV prune', 'g03-prune', {
        ctx: { bucket, prefix, b1Key, b2Key, b3Key, archiveKey, subKey, userFileKey, expectDeletedB1: b1Key },
      });
    }

    // ---------- 6. G-08 loadError 修复后清除 ----------
    console.log('\n== 6. G-08 修复损坏配置后清除 loadError ==');
    await runGroup('G-08 loadError 清除', 'g08-loaderror', {});

    // ---------- 7. C-09 WebDAV 测试连接前缀错误如实报错 ----------
    console.log('\n== 7. C-09 WebDAV 前缀错误处理 ==');
    await runGroup('C-09 WebDAV 前缀状态码', 'c09-webdav', {});

    // ---------- 8. C-11 测试连接候选参数 ----------
    console.log('\n== 8. C-11 未保存候选参数测试连接 ==');
    {
      const putObj = async (bucket, key) => {
        const r = await fetch(`${s3Stub.url}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`, { method: 'PUT', body: 'x' });
        if (r.status >= 300) throw new Error(`S3 桩预置失败 ${r.status}`);
      };
      await putObj('cand-bucket', 'cand-prefix/cf-console-backup-20260101-000000000.cfbackup');
      await putObj('cand-bucket', 'cand-prefix/cf-console-backup-20260201-000000000.cfbackup');
      await putObj('cand-bucket', 'cand-prefix/sub/cf-console-backup-20260115-000000000.cfbackup');
      await runGroup('C-11 候选参数合并与只读', 'c11-candidate', {});
    }
  } catch (e) {
    check('测试主流程未发生未捕获异常', false, (e && e.stack) || String(e));
  } finally {
    if (cfStub) await closeServer(cfStub.srv);
    if (davStub) await closeServer(davStub.srv);
    if (s3Stub) await closeServer(s3Stub.srv);
    for (const d of tmpDirs.reverse()) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放时尽力清理 */ }
    }
    clearTimeout(watchdog);
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
}

// 在进入父流程前给 C-11 预置 S3 对象（包一层初始化）
async function runParentWithFixtures() {
  // 先起桩、预置 C-11 数据再跑场景：把 C-11 预置放在独立小步骤里由桩内 API 完成
  await runParent();
}

if (isChild) {
  (async () => {
    const checks = [];
    try {
      const ctx = JSON.parse(process.env.R2B_CTX || '{}');
      const fn = CHILD_SCENARIOS[childMode];
      if (!fn) throw new Error(`未知子场景: ${childMode}`);
      const out = await fn(ctx);
      checks.push(...out);
    } catch (e) {
      checks.push({ name: `子进程 ${childMode} 未捕获异常`, ok: false, detail: (e && e.stack) || String(e) });
    }
    process.stdout.write(`__R2B_RESULT__${JSON.stringify({ checks })}\n`);
    // 让 stdout 落盘后再退出；强制退出避免残留 socket/定时器卡住子进程
    setTimeout(() => process.exit(checks.some((c) => !c.ok) ? 1 : 0), 50);
  })();
} else {
  runParentWithFixtures();
}
