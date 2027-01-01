// store/jsonl.js — 追加型 JSONL：按尺寸轮转、哈希链与审计锚点、分片读取缓存
'use strict';
const clock = require('../clock');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ensureDir, DATA_DIR, AUDIT_FILE, AUDIT_ANCHOR_FILE } = require('./fsx');
const { envNum } = require('../util');

// ---------- 追加型 JSONL：按尺寸轮转 + 跨分片读取 ----------
/**
 * 审计与告警历史都是「只追加、只回溯最近一段」的日志。长期运行时单文件会无限增长：
 * 检索要把整文件读进内存、备份越拖越大、坏一行就毁掉全部历史。所以按大小轮转为
 * `audit.jsonl` → `audit.1.jsonl` → `audit.2.jsonl`…，保留最近 AUDIT_KEEP 份。
 * 轮转用 rename（同一分区内是原子操作），不会出现半截文件。
 */
const AUDIT_MAX_BYTES = envNum('AUDIT_MAX_MB', 8, 0, 2048) * 1024 * 1024;
const AUDIT_KEEP = Math.round(envNum('AUDIT_KEEP', 5, 1, 20));
const AUDIT_MAX_READ = Math.round(envNum('AUDIT_MAX_READ', 50000, 100, 500000)); // 单次查询最多回溯的行数
function shardPath(file, n) {
  return file.replace(/\.jsonl$/, `.${n}.jsonl`);
}

// 各文件当前字节数：避免每次 append 都 stat（这是写入频率最高的路径）
const liveSize = new Map();

function fileBytes(file) {
  if (!liveSize.has(file)) {
    let n = 0;
    try { n = fs.statSync(file).size; } catch { n = 0; }
    liveSize.set(file, n);
  }
  return liveSize.get(file);
}

/**
 * 按目录真实存在的 `file.N.jsonl` 收集轮转分片，按编号升序返回（1 最新、紧邻活跃文件，编号越大越旧）。
 * 不用连续循环 + 遇缺 break：缺号时后续分片仍然存在，必须如实枚举出来。
 */
function listShardFiles(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const rawPrefix = base.endsWith('.jsonl') ? base.slice(0, -6) : base;
  const prefix = rawPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${prefix}\\.(\\d+)\\.jsonl$`);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const m = re.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1) out.push({ n, path: path.join(dir, name) });
  }
  out.sort((a, b) => a.n - b.n);
  return out;
}

/** 轮转只会从 1 开始连续产生分片：现存最大编号为 maxN 时，期望编号集合是 1..maxN。 */
function shardGapOf(shards) {
  const present = new Set(shards.map((s) => s.n));
  let max = 0;
  for (const n of present) if (n > max) max = n;
  const missingShards = [];
  for (let n = 1; n <= max; n++) {
    if (!present.has(n)) missingShards.push(n);
  }
  return { shardGap: missingShards.length > 0, missingShards };
}

/**
 * 原子轮转：先执行全部磁盘 rename；任一步失败按快照把磁盘逐字节恢复到轮转前再原样抛出，
 * 内存链状态、大小缓存、解析缓存与锚点一概不动；全部成功后才一次性提交缓存失效与 size=0。
 * 回滚刻意用 copy/write/rm 而非 renameSync（即使 renameSync 被持续故障注入也能复原），
 * 并恢复轮转中唯一被覆盖目标 shard(keep) 的原始字节（它原内容会被覆盖，无法从 moves 反推）。
 */
function rotateJsonl(file, keep) {
  const moves = [];
  const topShard = shardPath(file, keep);
  const topExisted = fs.existsSync(topShard);
  const topBuf = topExisted ? fs.readFileSync(topShard) : null;
  try {
    // renameSync 在同卷内原子覆盖已存在的目标分片（除最老分片外其余目标刚被上一步腾空）
    for (let i = keep - 1; i >= 1; i--) {
      const from = shardPath(file, i);
      if (!fs.existsSync(from)) continue;
      const to = shardPath(file, i + 1);
      fs.renameSync(from, to);
      moves.push({ from, to });
    }
    if (fs.existsSync(file)) {
      const to = shardPath(file, 1);
      fs.renameSync(file, to);
      moves.push({ from: file, to });
    }
  } catch (e) {
    for (let i = moves.length - 1; i >= 0; i--) {
      const m = moves[i];
      try {
        if (fs.existsSync(m.to)) {
          fs.copyFileSync(m.to, m.from);
          fs.rmSync(m.to, { force: true });
        }
      } catch { /* 单步回滚失败仍继续恢复其余文件 */ }
    }
    try {
      if (topExisted) fs.writeFileSync(topShard, topBuf);
      else if (moves.some((m) => m.to === topShard)) fs.rmSync(topShard, { force: true });
    } catch { /* 尽力 */ }
    try { liveSize.set(file, fs.statSync(file).size); } catch { liveSize.set(file, 0); }
    throw e;
  }
  liveSize.set(file, 0);
  for (let i = 1; i <= keep; i++) shardCache.delete(shardPath(file, i));
  shardCache.delete(file);
  chainCache.delete(file);
  return true;
}

/**
 * 追加型日志的防篡改链。
 *
 * JSONL 是明文追加文件：任何能写数据卷的人都能改一行、删一行，而事后看不出来。
 * 这里给每条记录加两个字段——`p`（上一条的哈希）与 `h`（sha256(p + '|' + 本条内容)）——
 * 于是"改动任意一条"必须同时重算后面全部记录才不露馅，删掉中间一条也会断链。
 *
 * 它不是密码学意义上的不可篡改（对方能整段重算），但能把"悄悄改一条"变成"必须伪造整段"，
 * 再配合定期把链尾哈希抄到别处（例如自动备份的对象名或运维记录），就足以发现篡改。
 * 链是**按分片各自独立**的：轮转出的旧分片保持原有链条，不会因为切分而失效。
 */
const chainCache = new Map(); // file → 最后一条的 h

/**
 * 链尾锚点（`audit-anchor.json`）。
 *
 * 为什么必须有：`p`/`h` 只保证"改中间行会断链"，**删掉最后 N 行不会**——
 * 剩下的记录依然自洽，`verify` 会报"全部完好"。锚点把"应该有多少条、尾哈希是什么"
 * 记在链外面，于是尾部截断和整份删除都会与锚点对不上。
 *
 * 它不是不可篡改：能同时改 audit.jsonl 与锚点的人仍然能伪造。定位不变——
 * 把"悄悄删一行"抬价成"必须同时改两处"，与 README 的表述一致。
 */
let auditAnchor = null;
// b05：锚点节流状态。见 appendJsonl 里的说明。
let anchorDirty = false;
let anchorTimer = null;
const ANCHOR_FLUSH_MS = (() => {
  const n = Number(process.env.AUDIT_ANCHOR_FLUSH_MS);
  return Number.isFinite(n) && n >= 0 && n <= 5000 ? n : 500;
})();

function countLinesAndTail(file) {
  const txt = fs.readFileSync(file, 'utf8');
  const lines = txt.split('\n').filter(Boolean);
  let tail = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const e = JSON.parse(lines[i]);
      if (typeof e.h === 'string') { tail = e.h; break; }
    } catch { /* 半行：继续往前找 */ }
  }
  return { entries: lines.length, tail };
}

/** 读锚点；缺失时用现有文件回填一次（升级场景不能把老数据判成"被篡改"）。 */
function getAuditAnchor() {
  if (auditAnchor) {
    if (anchorDirty) writeAuditAnchor(); // verify/对账前必须先落盘，否则读到落后的锚点
    return auditAnchor;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(AUDIT_ANCHOR_FILE, 'utf8'));
    if (raw && Number.isFinite(raw.entries)) {
      auditAnchor = { entries: Number(raw.entries), tail: String(raw.tail || ''), at: raw.at || null };
      return auditAnchor;
    }
  } catch { /* 缺失或损坏：下面回填 */ }
  if (fs.existsSync(AUDIT_FILE)) {
    try {
      const { entries, tail } = countLinesAndTail(AUDIT_FILE);
      auditAnchor = { entries, tail, at: clock.iso() };
      writeAuditAnchor();
      console.error(`[store] 审计锚点缺失，已按现有 audit.jsonl 回填（${entries} 条）——此前是否被截断无从判断`);
      return auditAnchor;
    } catch { /* 读不到就当作空 */ }
  }
  auditAnchor = { entries: 0, tail: '', at: null };
  return auditAnchor;
}

// b05：启动时主动物化锚点（幂等）。升级后的实例若等到第一次写审计才回填，
// 运维在数据目录里看不到任何证据，无法确认升级是否已接上。
function initAuditAnchor() { return getAuditAnchor(); }

function scheduleAnchorFlush() {
  if (ANCHOR_FLUSH_MS === 0) { writeAuditAnchor(); return; }
  if (anchorTimer) return;
  anchorTimer = setTimeout(() => {
    anchorTimer = null;
    if (anchorDirty) writeAuditAnchor();
  }, ANCHOR_FLUSH_MS);
  if (anchorTimer.unref) anchorTimer.unref();
}

function writeAuditAnchor() {
  if (!auditAnchor) return;
  try {
    ensureDir();
    const tmp = path.join(DATA_DIR, `.audit-anchor.${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(auditAnchor, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, AUDIT_ANCHOR_FILE);
    anchorDirty = false;
  } catch (e) {
    // 锚点写不进去不该拖垮审计本身，但必须留痕：否则下一次校验会把正常写入报成截断
    console.error(`[store] 审计锚点写入失败（下次 verify 可能误报截断）：${e.message}`);
  }
}


function chainOf(prev, body) {
  return crypto.createHash('sha256').update(`${prev}|${body}`).digest('hex');
}

/**
 * 从文件末尾按窗口向前找一个可解析的末行并取它的 h（不整文件读：审计文件可以到 8 MB）。
 * U21：窗口从 8 KB 起按 2 倍扩大（上限 1 MB）——旧实现固定读末尾 8 KB，单条审计 >8 KB 时
 * 窗口切在该行中间，JSON.parse 失败得到 h=''；重启后下一条记录以 prev='' 接链，verify 会误报
 * 断链（安全告警假阳性）。窗口左侧若不是文件开头，丢弃被截断的首行（行首必在换行之后）。
 */
function readLastChainHash(file, st) {
  let window = 8192;
  for (;;) {
    const len = Math.min(st.size, window);
    const fd = fs.openSync(file, 'r');
    let text = '';
    try {
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
    if (st.size > len) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const lines = text.split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const e = JSON.parse(lines[i]);
        return typeof e.h === 'string' ? e.h : '';
      } catch { /* 半行/损坏：继续往前一行 */ }
    }
    if (len >= st.size || window >= 1024 * 1024) return '';
    window *= 2;
  }
}

function lastChainHash(file) {
  let st = null;
  try {
    st = fs.statSync(file);
  } catch {
    chainCache.delete(file); // 文件没了：链从头开始，缓存也必须跟着丢
    return '';
  }
  const cached = chainCache.get(file);
  // b04 / N-01：缓存必须带"文件指纹"。旧实现只记 h，于是运行中外部删掉 / 重写 audit.jsonl 后，
  // 下一条记录仍会挂上旧链尾，verify 立刻报 brokenAt=1——被删的是别人的操作痕迹，
  // 报出来的却是"你自己刚写的那条坏了"（假阳性）。
  if (cached && cached.size <= st.size && cached.mtimeMs === st.mtimeMs) return cached.h;
  let h = '';
  try {
    if (st.size > 0) h = readLastChainHash(file, st);
  } catch { h = ''; }
  chainCache.set(file, { h, size: st.size, mtimeMs: st.mtimeMs });
  return h;
}

function appendJsonl(file, rec, { maxBytes, keep, tag }) {
  try {
    ensureDir();
    const body = JSON.stringify(rec);
    // 键序必须稳定：写入时把 p/h 放在末尾，校验时删除同样两个键再重新序列化即可还原 body
    const build = (prev) => {
      const h = chainOf(prev, body);
      return { h, line: JSON.stringify({ ...rec, p: prev, h }) + '\n' };
    };
    let prev = lastChainHash(file);
    let built = build(prev);
    let bytes = Buffer.byteLength(built.line);
    let size = fileBytes(file);
    const isAudit = file === AUDIT_FILE;
    // 必须在 append 之前取锚点：首次回填时它看到的必须是"写之前"的文件，
    // 否则回填已经数进这一条、下面又加一，锚点会比实际多 1（表现为假截断）
    // 注意：这里不能调 getAuditAnchor()——它发现脏数据会立刻落盘，节流就形同虚设。
    // 已经加载过就直接用内存里的对象；首次才走 getAuditAnchor()（可能触发回填）。
    const anchor = isAudit ? (auditAnchor || getAuditAnchor()) : null;
    // size > 0 才轮转：单条记录本身超过阈值时不至于每写一条就轮一次
    if (maxBytes > 0 && size > 0 && size + bytes > maxBytes) {
      let rotated = false;
      try {
        rotateJsonl(file, keep);
        rotated = true;
      } catch (e) {
        // G-12：rename 任一步失败时磁盘文件名已尽力回滚、锚点未动。保留旧链尾继续追加到
        // 当前活跃文件，既不丢这条审计，也不产生 prev='' 假断链；下一条写入会再次尝试轮转。
        console.error(`[jsonl] 轮转失败，沿用当前分片继续追加: ${e.message}`);
        size = fileBytes(file);
        prev = lastChainHash(file);
        built = build(prev);
        bytes = Buffer.byteLength(built.line);
      }
      if (rotated) {
        size = 0;
        chainCache.delete(file); // 新分片从空链开始
        // b05：旋转后必须**重新**计算链尾。原先 prev 在旋转前算好，于是新分片的第一条
        // 会挂上一分片的尾哈希，而 verify 按"每片独立"从空链起校验 → 每片都报 brokenAt=1。
        prev = '';
        built = build(prev);
        bytes = Buffer.byteLength(built.line);
        if (isAudit) {
          // 轮转出的旧分片尾部就此冻结；锚点跟着新分片从 0 起算（只在磁盘轮转全部成功后提交）
          anchor.entries = 0;
          anchor.tail = '';
          anchorDirty = true;
          writeAuditAnchor(); // 轮转是"代际切换"，必须立即落盘
        }
      }
    }
    fs.appendFileSync(file, built.line, { encoding: 'utf8', mode: 0o600 });
    liveSize.set(file, size + bytes);
    // 缓存条目要带写后指纹，否则下一次调用会因 mtime 变化而每次都重读尾部
    try {
      const st = fs.statSync(file);
      chainCache.set(file, { h: built.h, size: st.size, mtimeMs: st.mtimeMs });
    } catch { chainCache.delete(file); }
    if (isAudit) {
      // 链尾锚点，b05 演练后改为**节流落盘**：原先每条审计都 tmp+rename 一次，
      // 3000 条实测 77 秒（约 39 条/秒）——Windows 上每次 rename 都要过一遍杀软。
      // 现在只在内存里推进，最多每 AUDIT_ANCHOR_FLUSH_MS 落一次盘；
      // 掉电最多丢"最后 0.5 秒内的条数"，而 verify 只对"实际少于锚点"告警，
      // 锚点暂时落后不会造成假阳性（只会让极短窗口内的截断暂时看不见）。
      anchor.entries += 1;
      anchor.tail = built.h;
      anchor.at = clock.iso();
      anchorDirty = true;
      scheduleAnchorFlush();
    }
  } catch (e) {
    console.error(`[${tag}] 写入失败:`, e.message);
  }
}

/**
 * 校验审计链。返回每个分片的结果：
 *   { file, entries, chained, legacy, brokenAt }
 * legacy 是"没有链字段"的老记录数量——它们无法校验，但不该被判成失败。
 */
function verifyAuditChain() {
  const shardFiles = listShardFiles(AUDIT_FILE);
  const gap = shardGapOf(shardFiles);
  const files = [];
  if (fs.existsSync(AUDIT_FILE)) files.push(AUDIT_FILE);
  for (const s of shardFiles) files.push(s.path);
  const out = [];
  let liveTail = '';
  for (const file of files) {
    let txt = '';
    try { txt = fs.readFileSync(file, 'utf8'); } catch { continue; }
    let prev = '';
    let entries = 0;
    let legacy = 0;
    let brokenAt = null;
    const lines = txt.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      entries += 1;
      let e;
      try { e = JSON.parse(lines[i]); } catch { if (brokenAt === null) brokenAt = entries; continue; }
      if (typeof e.h !== 'string') { legacy += 1; continue; }
      const { h, p, ...rest } = e;
      const expect = chainOf(typeof p === 'string' ? p : '', JSON.stringify(rest));
      if (expect !== h || (typeof p === 'string' && p !== prev)) {
        if (brokenAt === null) brokenAt = entries;
      }
      prev = h;
    }
    if (file === AUDIT_FILE) liveTail = prev;
    out.push({ file: path.basename(file), entries, chained: entries - legacy, legacy, brokenAt });
  }

  // 审计链尾锚点：与链尾锚点对账。链本身只能发现"中间被改/被删"，发现不了尾部截断与整份删除。
  const anchor = getAuditAnchor();
  const live = out.find((r) => r.file === path.basename(AUDIT_FILE));
  const liveEntries = live ? live.entries : 0;
  let tailProblem = null;
  if (anchor.entries > 0) {
    if (!live) {
      tailProblem = 'file-missing';
    } else if (liveEntries < anchor.entries) {
      tailProblem = 'truncated';
    } else if (liveEntries === anchor.entries && anchor.tail) {
      // U41：循环里已经算出末条记录的 h（liveTail），不再整文件重读+再解析一遍
      if (liveTail && liveTail !== anchor.tail) tailProblem = 'tail-mismatch';
    }
  }
  return {
    ok: out.every((r) => r.brokenAt === null) && tailProblem === null && !gap.shardGap,
    shards: out,
    anchor: { expected: anchor.entries, actual: liveEntries, tailProblem },
    shardGap: gap.shardGap,
    missingShards: gap.missingShards,
    reason: gap.shardGap ? `审计分片断档：缺少轮转分片编号 ${gap.missingShards.join(', ')}` : null,
  };
}

/**
 * 分片解析缓存。
 *
 * 为什么要缓存：一次查询要扫最多 AUDIT_MAX_READ 行，而成本几乎全在 JSON.parse
 * （实测 5 万行 / 8.1 MB：读盘 11 ms、解析 128 ms、字段过滤 5 ms、含 JSON.stringify 的关键词过滤 81 ms）。
 * 翻页、改筛选条件都会重扫一遍，等于把最贵的那一步重复做。
 *
 * 关键点：**活跃实例每写一条审计都会改变文件**，所以不能只按 mtime 全量重来——那样等于没有缓存。
 * 这里按「文件指纹」判定：文件只是变长（追加上去）就只解析新增的尾部；文件变小或换了文件
 * （轮转）才整块重读。
 */
// 真 LRU 容量：默认 AUDIT_KEEP=5 时为 6，至少容纳 4 个文件（活跃 + 3 分片）循环读取不抖动
const SHARD_CACHE_MAX = Math.min(8, Math.max(4, AUDIT_KEEP + 1));
const shardCache = new Map(); // path → { size, mtimeMs, birthtimeMs, ino, offset, entries, dropped }

function touchShardCache(file, entry) {
  shardCache.delete(file);
  shardCache.set(file, entry);
  while (shardCache.size > SHARD_CACHE_MAX) {
    shardCache.delete(shardCache.keys().next().value);
  }
}

/**
 * 从行首字节偏移 offset 读到 size，只消费到最后一个 '\n'（含）为止的完整字节段。
 * 未结尾的半行不解析、offset 不前进，留给下次补全后一起读；返回的 consumed 是精确字节数。
 */
function parseAppended(file, offset, size) {
  const len = size - offset;
  if (len <= 0) return { entries: [], consumed: 0 };
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, buf.length, offset);
    const data = n === buf.length ? buf : buf.subarray(0, n);
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl < 0) return { entries: [], consumed: 0 };
    const complete = data.subarray(0, lastNl); // 去掉最后一个换行字节，换行字节不会出现在 UTF-8 多字节序列里
    const entries = [];
    for (const line of complete.toString('utf8').split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e === 'object') entries.push(e);
      } catch { /* 坏行跳过 */ }
    }
    return { entries, consumed: lastNl + 1 };
  } finally {
    fs.closeSync(fd);
  }
}

/** 冷读：读文本后先切尾部 maxLines 行再 JSON.parse，驻留与解析次数都不超过窗口。 */
function readShardCold(file, st, lim) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const lastNl = txt.lastIndexOf('\n');
  const completeText = lastNl >= 0 ? txt.slice(0, lastNl) : '';
  // offset 只前进到最后一个完整换行的字节末尾，半行字节留给增量重读
  const offset = lastNl >= 0 ? Buffer.byteLength(completeText, 'utf8') + 1 : 0;
  const lines = completeText ? completeText.split('\n').filter(Boolean) : [];
  const tail = lines.length > lim ? lines.slice(lines.length - lim) : lines;
  const entries = [];
  for (const line of tail) {
    try {
      const e = JSON.parse(line);
      if (e && typeof e === 'object') entries.push(e); // 坏行跳过，不让一行毁掉整次查询
    } catch { /* 坏行 */ }
  }
  return {
    size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, ino: st.ino,
    offset, entries, dropped: lines.length - tail.length,
  };
}

function readShardEntries(file, maxLines = AUDIT_MAX_READ) {
  const lim = Math.min(Math.max(Math.floor(Number(maxLines)) || AUDIT_MAX_READ, 1), 500000);
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = shardCache.get(file);
  // 窗口充分性：缓存条数已够 lim，或缓存从未丢过文件头部更早的行（dropped===0）
  const canServe = hit && (hit.entries.length >= lim || hit.dropped === 0);

  if (hit && canServe && hit.size === st.size && hit.mtimeMs === st.mtimeMs
    && hit.birthtimeMs === st.birthtimeMs && hit.ino === st.ino) {
    touchShardCache(file, hit); // 命中必须刷新插入序（真 LRU）
    return hit.entries.slice(-lim);
  }

  // 同一代文件只是变长（含上次半行被补全）→ 只从完整行字节偏移增量解析新增字节
  const sameGen = hit && hit.birthtimeMs === st.birthtimeMs && (hit.ino === st.ino || !st.ino);
  if (hit && canServe && sameGen && st.size > hit.size && st.size >= hit.offset) {
    try {
      const { entries: added, consumed } = parseAppended(file, hit.offset, st.size);
      if (consumed > 0) {
        hit.entries.push(...added);
        if (hit.entries.length > lim) {
          const cut = hit.entries.length - lim;
          hit.dropped += cut;
          hit.entries = hit.entries.slice(cut);
        }
        hit.offset += consumed;
      }
      hit.size = st.size;
      hit.mtimeMs = st.mtimeMs;
      hit.birthtimeMs = st.birthtimeMs;
      hit.ino = st.ino;
      touchShardCache(file, hit);
      return hit.entries.slice(-lim);
    } catch { /* 增量读取失败则回退有界冷读 */ }
  }

  const entry = readShardCold(file, st, lim);
  if (!entry) return null;
  touchShardCache(file, entry);
  return entry.entries.slice();
}

/**
 * 从新到旧读取分片，最多取 maxLines 条（已解析）。
 * 按目录实际存在的分片编号遍历（audit.1 最新），缺号只标记 shardGap/missingShards，绝不 break 丢掉后续分片。
 * truncated 的含义是「窗口之外还有更早的数据」（可能是行数上限，也可能是还有没打开的分片）。
 */
function readJsonlEntries(file, { keep, maxLines }) {
  const max = Math.max(Math.floor(Number(maxLines)) || AUDIT_MAX_READ, 1);
  const shardFiles = listShardFiles(file);
  const gap = shardGapOf(shardFiles);
  const files = [];
  if (fs.existsSync(file)) files.push(file);
  for (const s of shardFiles) files.push(s.path);

  const entries = [];
  let truncated = false;
  for (let fi = 0; fi < files.length; fi++) {
    const list = readShardEntries(files[fi], max);
    if (!list) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      if (entries.length >= max) { truncated = true; break; }
      entries.push(list[i]);
    }
    if (entries.length >= max) {
      if (fi < files.length - 1) truncated = true;
      break;
    }
  }
  return {
    entries,
    shards: files.length,
    truncated,
    bytes: fileBytes(file),
    shardGap: gap.shardGap,
    missingShards: gap.missingShards,
  };
}

function flushAuditAnchorOnExit() {
  if (anchorDirty) { try { writeAuditAnchor(); } catch { /* 退出阶段尽力而为 */ } }
}

module.exports = {
  AUDIT_MAX_BYTES, AUDIT_KEEP, AUDIT_MAX_READ, shardPath, listShardFiles, fileBytes, rotateJsonl,
  getAuditAnchor, initAuditAnchor, writeAuditAnchor, appendJsonl, verifyAuditChain,
  readJsonlEntries, flushAuditAnchorOnExit,
};
