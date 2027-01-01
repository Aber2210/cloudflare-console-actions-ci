// scripts/r3-restore-test.mjs — R3-A：POST /api/backup/restore 的 confirm === 'RESTORE' 确认门独立测试
// 零外部依赖；随机端口 + 独立临时 DATA_DIR + 本地 Cloudflare 桩（绝不访问真实 Cloudflare）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const watchdog = setTimeout(() => { console.error('R3-A HARD TIMEOUT'); process.exit(3); }, 90000);
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-r3a-'));
const ADMIN_USER = 'r3admin';
const ADMIN_INIT_PASS = 'Init-r3-pass-12345';
const ADMIN_PASS = 'Admin-r3-pass-98765';
const VIEW_PASS = 'Viewer-r3-pass-87654';
const BK_PASS = 'r3-backup-pass-76543';

// 必须在 require server 之前设置（store/crypto/cf 在模块加载时读取 env）
process.env.DATA_DIR = DATA;
process.env.PORT = '0';
process.env.SCRYPT_N = '1024';
process.env.ADMIN_USER = ADMIN_USER;
process.env.ADMIN_PASSWORD = ADMIN_INIT_PASS;
process.env.WRITE_RATE_PER_MIN = '100000';
process.env.ALERT_INTERVAL_MS = String(3600 * 1000);
process.env.CF_API_HOST = '127.0.0.1';
process.env.CF_API_PROTO = 'http';
process.env.CF_API_BASE = '/client/v4';
delete process.env.ENCRYPTION_KEY;
delete process.env.JWT_SECRET;

let passed = 0;
let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok ? '' : `  ${String(extra).slice(0, 300)}`}`);
  if (ok) passed += 1; else failed += 1;
};

async function readBodyJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

async function main() {
  // 本地 CF 上游桩：避免创建凭据时访问真实 api.cloudflare.com
  const stub = http.createServer((req, res) => {
    const u = String(req.url || '');
    const result = u.includes('/user/tokens/verify') ? { status: 'active' } : [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, result, result_info: { total_count: 0, page: 1, per_page: 50 } }));
  });
  await new Promise((resolve, reject) => {
    stub.once('error', reject);
    stub.listen(0, '127.0.0.1', resolve);
  });
  process.env.CF_API_PORT = String(stub.address().port);

  let inst = null;
  try {
    const mod = require('../server/index.js');
    inst = await mod.start({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${inst.port}`;

    const call = async (method, p, body, token) => {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(`${base}${p}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await readBodyJson(res) };
    };

    const login = async (username, password) => call('POST', '/api/login', { username, password });

    // 1. admin 登录；若首登强制改密则先改密再登录（不依赖 harness）
    let adminLogin = await login(ADMIN_USER, ADMIN_INIT_PASS);
    let adminPass = ADMIN_INIT_PASS;
    if (adminLogin.status === 200 && adminLogin.body.mustChangePassword) {
      const ch = await call('POST', '/api/password', {
        oldPassword: ADMIN_INIT_PASS, newPassword: ADMIN_PASS,
      }, adminLogin.body.token);
      check('管理员首登改密成功', ch.status === 200 && ch.body.ok === true, JSON.stringify(ch));
      adminPass = ADMIN_PASS;
    }
    check('admin 登录成功拿到 token', adminLogin.status === 200 && typeof adminLogin.body.token === 'string',
      JSON.stringify(adminLogin).slice(0, 200));
    let adminToken = adminLogin.body.token;

    // 若上面改过密，重新用新口令登录一次；否则确保 token 新鲜
    if (adminPass !== ADMIN_INIT_PASS) {
      const again = await login(ADMIN_USER, adminPass);
      adminToken = again.body.token;
    }
    const freshAdminToken = async () => {
      const r = await login(ADMIN_USER, adminPass);
      if (r.status === 200 && r.body.token) adminToken = r.body.token;
      return adminToken;
    };

    // 创建两个凭据与只读用户，并把只读用户口令落定（参照 harness settlePassword 的管理员重置方式）
    const mk1 = await call('POST', '/api/accounts', {
      name: 'r3备份凭据1', token: 'r3-backup-token-0001-abcdefgh',
    }, adminToken);
    const mk2 = await call('POST', '/api/accounts', {
      name: 'r3备份凭据2', token: 'r3-backup-token-0002-abcdefgh',
    }, adminToken);
    const delAccId = mk1.body.account?.id;
    check('准备两个测试凭据', mk1.status === 200 && mk2.status === 200 && !!delAccId,
      JSON.stringify([mk1.status, mk2.status]));

    const mkView = await call('POST', '/api/users', {
      username: 'r3viewer', password: VIEW_PASS, role: 'viewer', all: true,
    }, adminToken);
    check('准备只读用户', mkView.status === 200 && mkView.body.user?.role === 'viewer', JSON.stringify(mkView.body));
    {
      const us = await call('GET', '/api/users', undefined, adminToken);
      const vu = (us.body.users || []).find((x) => x.username === 'r3viewer');
      const sr = await call('PUT', `/api/users/${vu.id}`, { password: VIEW_PASS }, adminToken);
      check('settlePassword 落定只读用户口令', sr.status === 200, `HTTP ${sr.status}`);
    }
    const viewLogin = await login('r3viewer', VIEW_PASS);
    const viewerToken = viewLogin.body.token;
    check('只读用户登录成功', viewLogin.status === 200 && typeof viewerToken === 'string', JSON.stringify(viewLogin));

    // 2. 导出真实备份包
    const ex = await call('POST', '/api/backup/export', { passphrase: BK_PASS }, adminToken);
    const pkg = ex.body;
    check('导出真实备份包成功', ex.status === 200 && pkg.format === 'cf-console-backup', `HTTP ${ex.status}`);

    const fetchCounts = async (token) => {
      const [u, a] = await Promise.all([
        call('GET', '/api/users', undefined, token),
        call('GET', '/api/accounts', undefined, token),
      ]);
      return {
        users: (u.body.users || []).length,
        accounts: (a.body.accounts || []).length,
      };
    };
    const exportedCounts = { users: pkg.counts?.users, accounts: pkg.counts?.accounts };
    check('备份包统计与当前实例一致', JSON.stringify(await fetchCounts(adminToken)) === JSON.stringify(exportedCounts),
      JSON.stringify(exportedCounts));

    // 4. 非 admin 403 优先于 confirm 校验（放在负向门之前，红跑时也能独立通过）
    const viewRestoreNoConfirm = await call('POST', '/api/backup/restore', {
      package: pkg, passphrase: BK_PASS,
    }, viewerToken);
    check('非 admin 不带 confirm 仍返回 403（安全边界优先）', viewRestoreNoConfirm.status === 403,
      `HTTP ${viewRestoreNoConfirm.status} ${JSON.stringify(viewRestoreNoConfirm.body)}`);
    check('非 admin 403 后未产生 pre-restore 快照',
      fs.readdirSync(DATA).filter((f) => f.startsWith('pre-restore-')).length === 0);

    // 所有登录与导出完成后取磁盘基线（登录会写 lastLoginAt，之后负向请求不得再改 users.json/config.json）
    const usersFile = path.join(DATA, 'users.json');
    const configFile = path.join(DATA, 'config.json');
    const baseUsersBytes = fs.readFileSync(usersFile);
    const baseConfigBytes = fs.readFileSync(configFile);
    const baseCounts = await fetchCounts(adminToken);

    // 3. 负向门：缺/错 confirm 必须 400 且文案含「请输入 RESTORE」，不执行恢复
    const negativeCases = [
      ['缺 confirm', {}],
      ["confirm='rest'", { confirm: 'rest' }],
      ["confirm='restore'（小写）", { confirm: 'restore' }],
      ['confirm=1', { confirm: 1 }],
      ["confirm='yes'", { confirm: 'yes' }],
      ['confirm=true', { confirm: true }],
    ];
    for (const [label, extra] of negativeCases) {
      // 红跑时上一次未拦截的恢复可能已轮换会话；若 token 失效则重新登录，保证每条负向用例都带 admin 身份独立打到 confirm 门
      if ((await call('GET', '/api/me', undefined, adminToken)).status !== 200) {
        await freshAdminToken();
      }
      const tokenBefore = adminToken;
      const r = await call('POST', '/api/backup/restore', {
        package: pkg, passphrase: BK_PASS, ...extra,
      }, tokenBefore);
      check(`负向门：${label} 返回 400 且提示「请输入 RESTORE」`,
        r.status === 400 && typeof r.body?.error === 'string' && r.body.error.includes('请输入 RESTORE'),
        `status=${r.status} body=${JSON.stringify(r.body).slice(0, 200)}`);
      const countsNow = await fetchCounts(adminToken);
      check(`负向门：${label} 后 users/accounts 数量不变`,
        JSON.stringify(countsNow) === JSON.stringify(baseCounts),
        JSON.stringify(countsNow));
      const preDirs = fs.readdirSync(DATA).filter((f) => f.startsWith('pre-restore-'));
      check(`负向门：${label} 后仍无 pre-restore-* 快照`, preDirs.length === 0, preDirs.join(','));
      const meAfter = await call('GET', '/api/me', undefined, tokenBefore);
      check(`负向门：${label} 后原 token /api/me 仍 200（未轮换 sessionVersion）`, meAfter.status === 200,
        `HTTP ${meAfter.status}`);
      const usersSame = fs.readFileSync(usersFile).equals(baseUsersBytes);
      const configSame = fs.readFileSync(configFile).equals(baseConfigBytes);
      check(`负向门：${label} 后磁盘 users.json/config.json 字节未变`, usersSame && configSame,
        `usersSame=${usersSame} configSame=${configSame}`);
    }

    // 5. 正向后兼容：先删一个凭据制造差异，再用 confirm:'RESTORE' 恢复
    if ((await call('GET', '/api/me', undefined, adminToken)).status !== 200) await freshAdminToken();
    const delRes = await call('DELETE', `/api/accounts/${delAccId}`, undefined, adminToken);
    const afterDelCounts = await fetchCounts(adminToken);
    check('删除一个凭据后数量减少', delRes.status === 200 && afterDelCounts.accounts === baseCounts.accounts - 1,
      JSON.stringify(afterDelCounts));

    const okRestore = await call('POST', '/api/backup/restore', {
      package: pkg, passphrase: BK_PASS, confirm: 'RESTORE',
    }, adminToken);
    check('正确 confirm+口令+包恢复返回 200 ok:true', okRestore.status === 200 && okRestore.body.ok === true,
      `HTTP ${okRestore.status} ${JSON.stringify(okRestore.body).slice(0, 200)}`);
    const snapDirs = fs.readdirSync(DATA).filter((f) => f.startsWith('pre-restore-'));
    check('正常恢复仍生成 pre-restore-* 回滚快照',
      snapDirs.length >= 1 && !!okRestore.body.snapshot, snapDirs.join(','));
    check('恢复轮换旧会话（旧 admin token 失效）',
      (await call('GET', '/api/me', undefined, adminToken)).status === 401);

    // 恢复后用备份内同一管理员口令重新登录
    const relog = await login(ADMIN_USER, adminPass);
    check('恢复后原管理员口令可重新登录', relog.status === 200 && typeof relog.body.token === 'string',
      `HTTP ${relog.status}`);
    const reToken = relog.body.token || adminToken;
    check('恢复后凭据数回到导出时数量', JSON.stringify(await fetchCounts(reToken)) === JSON.stringify(exportedCounts),
      JSON.stringify(await fetchCounts(reToken)));

    // 随后验证「错口令 + confirm:'RESTORE'」仍返回 400 且不改数据
    const wrongPass = await call('POST', '/api/backup/restore', {
      package: pkg, passphrase: 'wrong-pass-9876', confirm: 'RESTORE',
    }, reToken);
    check('错口令 + confirm:RESTORE 返回 400', wrongPass.status === 400, `HTTP ${wrongPass.status}`);
    check('错口令被拒后凭据数不变', (await fetchCounts(reToken)).accounts === exportedCounts.accounts);

    // 6. 静态检查：backup.js 中 confirm 校验在 restorePackage 之前，且 /autobackup/test 的 testConnection(body) 未丢
    const src = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'backup.js'), 'utf8');
    const rStart = src.indexOf("if (p === '/backup/restore' && method === 'POST')");
    const rEnd = src.indexOf("if (p === '/autobackup'", rStart);
    const branch = rStart >= 0 && rEnd > rStart ? src.slice(rStart, rEnd) : '';
    const bodyIdx = branch.indexOf('readJsonBody');
    const confirmIdx = branch.indexOf("confirm !== 'RESTORE'");
    const restoreIdx = branch.indexOf('restorePackage(');
    check('静态：/backup/restore 中 confirm 校验在 readJsonBody 之后、restorePackage 之前',
      bodyIdx >= 0 && confirmIdx > bodyIdx && restoreIdx > confirmIdx,
      JSON.stringify({ bodyIdx, confirmIdx, restoreIdx }));

    const tStart = src.indexOf("if (p === '/autobackup/test' && method === 'POST')");
    const tEnd = src.indexOf("if (p === '/autobackup/run'", tStart);
    const tBranch = tStart >= 0 && tEnd > tStart ? src.slice(tStart, tEnd) : '';
    check('静态：/autobackup/test 仍保留 testConnection(body)（R2 成果未动）',
      tBranch.includes('testConnection(body)'));
  } catch (e) {
    check('脚本执行无未捕获异常', false, (e && e.stack) || String(e));
  } finally {
    if (inst) {
      try { await inst.close(); } catch { /* ignore */ }
    }
    try {
      stub.closeAllConnections?.();
      await new Promise((r) => stub.close(() => r()));
    } catch { /* ignore */ }
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

await main();
console.log(`\nR3-A RESTORE TEST: ${failed ? 'FAIL' : 'PASS'} (${passed} passed, ${failed} failed)`);
clearTimeout(watchdog);
process.exit(failed ? 1 : 0);
