// autobackup-ops.js — 自动备份的对象清理与命名时间戳（S3 / WebDAV 各自口径）
'use strict';
const clock = require('./clock');
const s3 = require('./s3');
const webdav = require('./webdav');
const { KEY_RE, MAX_LIST_PAGES } = require('./autobackup-config');

function stamp() {
  const d = new Date(clock.now());
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${p(d.getUTCMilliseconds(), 3)}`;
}

/** 判断对象是否为本前缀直属层（非嵌套子前缀）的自动备份文件 */
function isDirectBackupKey(key, prefix) {
  const k = String(key || '');
  if (!prefix || !k.startsWith(prefix)) return false;
  const rel = k.slice(prefix.length);
  if (!rel || rel.includes('/')) return false; // G-03：嵌套子前缀（如 -archive/）一律排除
  return KEY_RE.test(k);
}

/** 列出前缀直属层下的自动备份对象（跨页），返回数组；绝不跨进子前缀 */
async function listOwn(creds, st) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    // delimiter='/' 让 S3 原生按直属层分组（嵌套项归入 CommonPrefixes）；下方仍做防御过滤
    const r = await s3.listObjects({
      creds, bucket: st.s3.bucket, prefix: st.prefix, delimiter: '/', cursor, maxKeys: 1000,
    });
    for (const o of r.objects) {
      if (isDirectBackupKey(o.key, st.prefix)) out.push(o);
    }
    if (!r.isTruncated || !r.nextToken) break;
    cursor = r.nextToken;
  }
  return out;
}

/** 只保留最近 retain 份直属层备份（key 里带 UTC 时间戳，字典序即时间序） */
async function pruneOld(creds, st, keepKey) {
  // 自动备份前缀非空：双保险。即使调用方绕过了 checkPrefix，也绝不按整桶淘汰。
  if (!st.prefix) {
    console.error('[autobackup] 前缀为空，已跳过淘汰（避免作用到整桶）');
    return 0;
  }
  const all = await listOwn(creds, st);
  // 只认**本前缀直属层下**的备份：嵌套子前缀不占保留名额、也绝不被删除
  const mine = all.filter((o) => isDirectBackupKey(o.key, st.prefix));
  const sorted = mine.map((o) => o.key).sort();
  const extra = sorted.length - st.retain;
  if (extra <= 0) return 0;
  let removed = 0;
  for (const key of sorted.slice(0, extra)) {
    if (key === keepKey) continue; // 极端情况下别把刚传的删了
    try {
      await s3.deleteObject({ creds, bucket: st.s3.bucket, key });
      removed++;
    } catch { /* 单条删除失败不影响本次备份 */ }
  }
  return removed;
}

/** 前缀对应的 WebDAV 目录 URL（url 已保证以 / 结尾） */
function webdavDirUrl(st) {
  const segs = String(st.prefix || '').split('/').filter(Boolean).map(encodeURIComponent);
  return `${st.webdav.url}${segs.length ? `${segs.join('/')}/` : ''}`;
}

/** 只保留最近 retain 份（文件名里带 UTC 时间戳，字典序即时间序） */
async function pruneWebdav(dirUrl, st, creds, keepName) {
  if (!st.prefix) {
    console.error('[autobackup] 前缀为空，已跳过 WebDAV 淘汰（避免作用到目录根）');
    return 0;
  }
  const files = await webdav.listCollection(dirUrl, creds);
  // listCollection 已只返回直属层子项；此处再排除任何含路径分隔符的名字，绝不碰子目录
  const sorted = files.filter((f) => f.name && !f.name.includes('/') && KEY_RE.test(f.name)).map((f) => f.name).sort();
  const extra = sorted.length - st.retain;
  if (extra <= 0) return 0;
  let removed = 0;
  for (const name of sorted.slice(0, extra)) {
    if (name === keepName) continue; // 别把刚传的删了
    try {
      await webdav.deleteFile(`${dirUrl}${encodeURIComponent(name)}`, creds);
      removed++;
    } catch { /* 单条删除失败不影响本次备份 */ }
  }
  return removed;
}

module.exports = { stamp, listOwn, pruneOld, webdavDirUrl, pruneWebdav };
