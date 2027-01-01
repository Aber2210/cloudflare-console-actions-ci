// scripts/smoke/temp-dirs.mjs — 冒烟测试临时目录统一登记与收尾回收（兼容 Windows 子进程句柄释放延迟）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// resolvedDir → 创建时前缀 basename（清理时做路径安全守卫，只删本进程亲自登记过的目录）
const tempDirs = new Map();

function makeTempDir(prefixPath = path.join(os.tmpdir(), 'cf-console-test-')) {
  const fullPrefix = path.isAbsolute(prefixPath) ? prefixPath : path.join(os.tmpdir(), prefixPath);
  const dir = fs.mkdtempSync(fullPrefix);
  tempDirs.set(path.resolve(dir), path.basename(fullPrefix));
  return dir;
}

function registeredTempDirs() {
  return [...tempDirs.keys()];
}

// 同步执行（内部 fs.rmSync 带 maxRetries 等待子进程退出释放 Windows 文件锁）：
// 既支持 runner finally 直接调用，也支持调用方 `await cleanupTempDirs()`。
function cleanupTempDirs() {
  const tmpRoot = path.resolve(os.tmpdir());
  // 长路径优先：嵌套子目录先于其父目录删除，避免父目录已删导致子路径报错
  const dirs = [...tempDirs.keys()].sort((a, b) => b.length - a.length);
  for (const dir of dirs) {
    try {
      const rel = path.relative(tmpRoot, dir);
      const prefixBase = tempDirs.get(dir);
      const base = path.basename(dir);
      const insideTmp = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
      const nameOk = prefixBase && base.startsWith(prefixBase) && base.length > prefixBase.length;
      if (!insideTmp || !nameOk) {
        console.warn(`[smoke] 跳过可疑临时目录（未通过路径安全守卫）: ${dir}`);
        tempDirs.delete(dir);
        continue;
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      tempDirs.delete(dir);
    } catch (e) {
      // 单个目录清理失败绝不覆盖测试结果，保留登记便于排查
      console.warn(`[smoke] 临时目录清理失败: ${dir} ${e && e.message ? e.message : e}`);
    }
  }
}

// 兜底：若入口在 runner try/finally 之外异常退出（如 --grep 无匹配提前返回或模块加载异常），退出前尽力回收
process.once('exit', () => {
  if (tempDirs.size) cleanupTempDirs();
});

export { makeTempDir, cleanupTempDirs, registeredTempDirs };
export const cleanupTempDirsSync = cleanupTempDirs;
