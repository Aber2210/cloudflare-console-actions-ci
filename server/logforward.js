// logforward.js — 把审计与告警历史外发到外部接收端（零依赖）
//
// 为什么需要它：数据卷里的 JSONL 会按大小轮转，更早的记录会被删掉；
// 「三个月前是谁删了这个 DNS 记录」这种事只能靠外发归档来回答。
//
// 设计取舍：
// 1. **批量条数可配（LOG_FORWARD_BATCH，1–200，默认 1 逐条发送）**：默认一条一个请求最多丢当前那条；
//    调大批量可减少请求数，代价是攒批延迟与单次在途条数增多（失败按整批处理并受重试/租约保护）。
// 2. **尽力而为，不当可靠队列**：内存 FIFO + 单 worker。端点短暂故障时队列充当缓冲区
//    （head 不丢、指数退避重试），队列满则丢最老的并计数。进程重启队列即清空——这与告警重试同一定位，
//    写进 README，别让人以为它是 Kafka。
// 3. **绝不影响调用方**：emit() 同步入队后立刻返回，任何异常都在这里吞掉并计数。
//    日志外发把面板写挂，比日志丢了严重得多。
// 4. **SSRF 防护与告警同款**：默认只允许 https 公网地址；解析结果钉住后再连接
//    （防 DNS rebinding）。私网/回环地址造成的禁用会体现在状态接口里，而不是静默丢包。
'use strict';
const clock = require('./clock');
const nodeCrypto = require('node:crypto');
const net = require('node:net');
const dns = require('node:dns');
const { envInt, isPrivateAddress } = require('./util');
const { createLease } = require('./lease');
const { postBounded } = require('./pinned-post');

const RAW_URL = String(process.env.LOG_FORWARD_URL || '').trim();
const SECRET = String(process.env.LOG_FORWARD_SECRET || '');
const KINDS = new Set(String(process.env.LOG_FORWARD_KINDS || 'audit,alert')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
const QUEUE_MAX = envInt('LOG_FORWARD_QUEUE_MAX', 500, 5, 100000);
// 批量：一条一个请求在量大时请求数太高（每秒几十条审计就是几十个请求）。
// 默认 1 = 保持"一条一个请求"的老行为；设成 N 就攒 N 条发一次，最多等 FLUSH_MS 毫秒。
const BATCH = envInt('LOG_FORWARD_BATCH', 1, 1, 200);
const FLUSH_MS = envInt('LOG_FORWARD_FLUSH_MS', 1000, 100, 60000);
// D1：可重试错误（网络/408/425/429/5xx/响应体超限）最多再试 N 次后丢弃；其余 4xx 永久错误直接丢弃。
// 旧实现失败后无限退避重试同一批，会永远占住唯一发送 worker（队列满后丢后续日志），
// 超过租约还会被新 worker 接管并发重复投递。
const RETRY_MAX = envInt('LOG_FORWARD_RETRY_MAX', 3, 1, 20);
const ALLOW_HTTP = process.env.ALERT_ALLOW_HTTP === '1';
const ALLOW_PRIVATE = process.env.ALERT_ALLOW_PRIVATE === '1'; // 与告警共用同一组放行开关
const TIMEOUT_MS = 10000;
const BACKOFF_START = 1000;
const BACKOFF_MAX = 30000;
// 瞬时 DNS 解析失败后的自动重试间隔（保持 mode='on' 与有界队列，网络恢复后无需新日志即可续发）
const DNS_RETRY_MS = 2000;
// Q1-07：单次 flush 连续投递时间预算。正常批量几秒内完成远低于此值；超预算本轮退出让后续调度接着排空，
// 剩余日志仍在 queue 里不丢，同时避免 stale 接管时旧 worker 长时间占着队列循环。
const FLUSH_TIME_BUDGET_MS = 60000;

// ---------- 启动期校验 ----------
let mode = 'off';            // off | on
let disabledReason = '';
let target = null;           // { href, url, pinned }

if (RAW_URL) {
  mode = 'on';
  try {
    const u = new URL(RAW_URL);
    if (u.protocol !== 'https:' && !(ALLOW_HTTP && u.protocol === 'http:')) {
      mode = 'off';
      disabledReason = '日志外发端点必须使用 https（如需 http 请设置 ALERT_ALLOW_HTTP=1）';
    } else if (u.username || u.password) {
      mode = 'off';
      disabledReason = '日志外发端点不能内嵌用户名或密码';
    } else if (net.isIP(u.hostname) && !ALLOW_PRIVATE && isPrivateAddress(u.hostname)) {
      mode = 'off';
      disabledReason = '日志外发端点指向私网/回环地址（如确实需要请设置 ALERT_ALLOW_PRIVATE=1）';
    } else {
      target = { href: u.href, url: u, pinned: null };
    }
  } catch {
    mode = 'off';
    disabledReason = 'LOG_FORWARD_URL 不是合法 URL';
  }
  if (disabledReason) console.warn(`[logforward] 已禁用：${disabledReason}`);
}

// ---------- 队列 ----------
let queue = [];
let seq = 0;
const flushLease = createLease('logforward', { staleNote: '强制释放' });
// 防挂死兜底：互斥标志的租约时长。超过它视为上一轮已死，强制释放（并留一条带 stale 的日志）。
// R2-5：max(30min, 3×发送间隔)——间隔是"多久必须发一次"的语义（FLUSH_MS），
// 单次 flush 的最坏耗时（BATCH 条 × 10s 超时 + 退避）应当明显小于租约。
const LEASE_MS = Math.max(30 * 60 * 1000, 3 * FLUSH_MS);
let backoff = BACKOFF_START;
let lastError = '';
let lastSentAt = null;
let lastStatus = 0;
const stats = { sent: 0, failed: 0, dropped: 0, batches: 0 };
let flushTimer = null;
let retryTimer = null;
// 当前在模块内登记的 flush 持有者令牌：新 flush 接管租约后旧 worker 的 activeToken !== mine 立即失效
let activeToken = 0;

/** 攒批时用：到点强制发一次，避免"最后两条一直等在队列里" */
function scheduleFlush() {
  if (BATCH <= 1 || flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush().catch(() => {});
  }, FLUSH_MS);
  if (flushTimer.unref) flushTimer.unref();
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t.unref) t.unref();
  });
}

/** 瞬时解析失败后的延迟重试调度（与 BATCH 攒批定时器互不冲突，unref 不阻止进程退出） */
function scheduleRetryFlush() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (mode === 'on') flush().catch(() => {});
  }, DNS_RETRY_MS);
  if (retryTimer.unref) retryTimer.unref();
}

/** 退避 sleep：每 100ms 检查一次租约所有权，租约失效立即返回 false */
async function sleepWhileOwned(ms, isOwner) {
  const start = Date.now();
  while (isOwner()) {
    const left = ms - (Date.now() - start);
    if (left <= 0) return true;
    await sleep(Math.min(100, left));
  }
  return false;
}

/** 解析并钉住端点地址：只在第一次发送时做一次，之后复用同一个 IP（防 DNS rebinding） */
async function ensureTarget() {
  if (target.pinned || ALLOW_PRIVATE) return null;
  const host = target.url.hostname;
  let addresses;
  try {
    addresses = await dns.promises.lookup(host, { all: true });
  } catch (e) {
    // DNS 解析失败默认视为瞬时故障（EAI_AGAIN / 临时 ENOTFOUND / 解析超时等，网络恢复可自愈），
    // 仅参数本身非法（EINVAL / 参数类型错误）属本地配置问题不可重试。
    const code = e && e.code;
    const transient = code !== 'EINVAL' && code !== 'ERR_INVALID_ARG_TYPE';
    return { error: `域名解析失败：${(e && e.message) || code || '未知错误'}`, transient };
  }
  if (!Array.isArray(addresses) || !addresses.length) {
    return { error: '域名解析失败：未返回任何地址', transient: true };
  }
  // 只要有一个解析结果落在私网就整体拒绝：多 A 记录时按第一个连，等于把选择权交给 DNS（安全拒绝不可重试）
  const bad = addresses.find((a) => isPrivateAddress(a.address));
  if (bad) return { error: `日志外发端点解析到私网地址 ${bad.address}（如确实需要请设置 ALERT_ALLOW_PRIVATE=1）`, transient: false };
  target.pinned = addresses[0].address;
  return null;
}

function postBatch(batch) {
  // NDJSON：每行一条事件。一次既可能 1 行也可能 N 行，接收端按行解析即可
  const body = `${batch.map((e) => JSON.stringify(e)).join('\n')}\n`;
  const headers = {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'User-Agent': 'cf-console/5.0 (+logforward)',
    'X-CFConsole-Count': String(batch.length),
    // 单条时沿用原来的语义（方便接收端按 kind 分流），多条时标 batch
    'X-CFConsole-Log': batch.length === 1 ? batch[0].kind : 'batch',
    'X-CFConsole-Event-Seq': String(batch[batch.length - 1].seq),
  };
  if (SECRET) {
    headers['X-CFConsole-Signature'] = `sha256=${nodeCrypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
  }

  const isHttps = target.url.protocol === 'https:';
  const opts = {
    method: 'POST',
    host: target.pinned || target.url.hostname,
    port: target.url.port || (isHttps ? 443 : 80),
    path: `${target.url.pathname}${target.url.search}`,
    headers: { ...headers, Host: target.url.host },
    timeout: TIMEOUT_MS,
  };
  // TLS 的 SNI 与证书校验仍然按域名走（连的是钉住的 IP，验的是这个名字）
  if (isHttps) opts.servername = target.url.hostname;

  // 有界响应体/超时/错误/关闭的 settle-once 兜底与告警 Webhook 共用（见 pinned-post.js）
  return postBounded({
    isHttps,
    options: opts,
    body,
    timeoutMessage: '外发请求超时',
    maxResponse: 8192,
  });
}

function isRetryable(r) {
  if (r.error === '响应体超过限制') return true;
  const s = r.status || 0;
  return s === 0 || s === 408 || s === 425 || s === 429 || s >= 500;
}

async function flush() {
  if (mode !== 'on') return;
  // 防挂死兜底：租约而不是纯布尔——一次卡住（旧版 postBatch 在响应体超限时永不 settle）
  // 会让 flushing 永久为真，队列再也发不出去，只能重启。
  // R2-5：租约带持有者令牌（leaseSeq）并走单调时钟；被接管的旧 flush 结束时不能
  // 清掉新持有者的锁，否则两个 worker 会同时消费同一个队列（乱序 + 重复投递）。
  const got = flushLease.tryAcquire(LEASE_MS);
  if (got.busy) return;
  const mine = got.token;
  activeToken = mine;
  const flushStartedMono = clock.monoMs();
  const ownsLease = () => activeToken === mine && flushLease.held;
  try {
    const resolved = await ensureTarget();
    if (resolved) {
      const msg = typeof resolved === 'string' ? resolved : resolved.error;
      if (resolved && resolved.transient) {
        // 瞬时 DNS/网络解析失败：绝不永久 off（保持 mode='on'），队列保留（受 QUEUE_MAX 有界限制，
        // 溢出淘汰最旧已在 emit 计入 stats.dropped），稍后定时重试 + 后续 emit 也会触发重试。
        lastError = msg;
        scheduleRetryFlush();
        return;
      }
      // 安全/配置类不可重试拒绝（SSRF 私网解析等）：保持原 mode='off' 语义，清空队列必须如实计入 dropped
      mode = 'off';
      disabledReason = msg;
      stats.dropped += queue.length;
      queue = [];
      console.warn(`[logforward] 已禁用：${msg}`);
      return;
    }
    while (queue.length && mode === 'on') {
      // Q1-07：每轮取批/投递前确认仍持有租约（未被新 worker 接管），且未超单轮时间预算。
      // 超预算只结束本轮（剩余仍在 queue 里），让后续 emit/scheduleFlush 继续排空。
      if (!ownsLease() || clock.monoMs() - flushStartedMono > FLUSH_TIME_BUDGET_MS) break;
      // U08：发送前就把批次从队列摘除（在途批次不再留在 queue 里）。
      // 旧实现用 slice 取批次、等发送成功后再 splice(0, len)：在途期间若队列涨满，
      // emit 的 queue.shift() 会删掉正在发送的批次的队首，随后 splice 删掉的反而是从未发送的新条目，
      // 静默丢日志且 stats.dropped 不计数。
      const batch = queue.splice(0, BATCH);
      let r;
      let retries = 0;
      let dropReason = '';
      let leaseLost = false;
      for (;;) {
        if (!ownsLease()) { leaseLost = true; break; }
        r = await postBatch(batch);
        if (r.ok) break;
        if (!ownsLease()) { leaseLost = true; break; }
        stats.failed += 1;
        lastStatus = r.status || 0;
        lastError = r.error || `HTTP ${r.status}`;
        if (!isRetryable(r)) { dropReason = '不可重试'; break; }
        if (retries >= RETRY_MAX) { dropReason = `重试 ${retries} 次仍失败`; break; }
        retries += 1;
        // 整批留着重试：宁可重复（接收端可按 seq 去重）也不能丢；退避期间租约失效可被中断
        const sleptFull = await sleepWhileOwned(backoff, ownsLease);
        if (!sleptFull || !ownsLease()) { leaseLost = true; break; }
        backoff = Math.min(backoff * 2, BACKOFF_MAX);
      }
      if (leaseLost) {
        // 租约已失效：未确认送达的本批退回队首交给新持有者（不重复 splice、不在失效租约下继续投递）；
        // 退回后仍受 QUEUE_MAX 上限约束（仅极端并发溢出时按既有策略丢队尾并计入 dropped）。
        queue = batch.concat(queue);
        while (queue.length > QUEUE_MAX) {
          queue.pop();
          stats.dropped += 1;
        }
        break;
      }
      if (r.ok) {
        stats.sent += batch.length;
        stats.batches += 1;
        lastSentAt = clock.iso();
        lastStatus = r.status;
        lastError = '';
        backoff = BACKOFF_START;
      } else {
        // 毒丸批次：丢弃（批次已不在队列里）并继续后续批次，避免永久错误占住唯一发送 worker
        stats.dropped += batch.length;
        lastError = `${lastError}；该批 ${batch.length} 条已丢弃（${dropReason}）`;
        if (!isRetryable(r)) backoff = BACKOFF_START;
      }
    }
  } catch (e) {
    lastError = e.message;
  } finally {
    if (activeToken === mine) activeToken = 0;
    flushLease.release(mine);
  }
}

/**
 * 投递一条日志。**同步返回**，任何情况下都不向调用方抛异常——
 * 这是硬约束：日志外发不能把审计写入（进而把请求）拖垮。
 */
function emit(kind, data) {
  if (mode !== 'on' || !KINDS.has(kind)) return;
  try {
    if (queue.length >= QUEUE_MAX) {
      queue.shift();
      stats.dropped++;
    }
    queue.push({ kind, at: clock.iso(), seq: ++seq, data });
    if (BATCH > 1 && queue.length < BATCH) {
      scheduleFlush(); // 没攒够就等一小会，别让最后几条一直滞留
      return;
    }
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    flush().catch(() => {});
  } catch (e) {
    lastError = e.message;
  }
}

function info() {
  return {
    configured: mode === 'on',
    host: target ? target.url.host : '',
    kinds: [...KINDS],
    signed: !!SECRET,
    queueMax: QUEUE_MAX,
    batch: BATCH,
    retryMax: RETRY_MAX,
    flushMs: FLUSH_MS,
    queued: queue.length,
    sent: stats.sent,
    batches: stats.batches,
    failed: stats.failed,
    dropped: stats.dropped,
    lastError,
    lastSentAt,
    lastStatus,
    disabledReason,
  };
}

module.exports = { emit, info };
