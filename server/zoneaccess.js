// zoneaccess.js — 域名级授权的统一判定（id 白名单 + 通配模式）
//
// 为什么要单独一个模块：域名白名单是「按 id」的，而通配模式（*.example.com）只能「按名字」判断。
// 代理路径里拿到的只有 zone id，于是需要把 id 解析成域名。解析走 Cloudflare API，
// 因此这里带一层进程内缓存：
//   · 命中缓存 ⇒ 0 次网络调用（列表类页面会通过 prime() 预热）
//   · 未命中   ⇒ 一次 GET /zones/:id，失败则**拒绝**（fail-closed，绝不因为查不到就放行）
'use strict';
const clock = require('./clock');
const store = require('./store');
const { cfCall } = require('./cf');
const { envNum } = require('./util');

const TTL_MS = envNum('ZONE_NAME_TTL_MS', 10 * 60 * 1000, 60 * 1000, 24 * 3600 * 1000);
// 否定结果（查不到 / 上游失败 / 404）的短缓存：否则循环随机 zone id 就能让每个请求都打一次上游
const NEG_TTL_MS = envNum('ZONE_NAME_NEG_TTL_MS', 30 * 1000, 1000, 5 * 60 * 1000);
// 每个凭据每分钟最多发起多少次「id → 域名」上游反查（0 不可关闭）。超出后 fail-closed，不发上游请求
const LOOKUP_PER_MIN = envNum('ZONE_LOOKUP_PER_MIN', 60, 1, 10000);
const LOOKUP_WINDOW_MS = 60 * 1000;
const MAX_ENTRIES = 5000;

// key = `${accId}:${zoneId}` → { name: string|null, at }（name=null 表示否定缓存）
const cache = new Map();
// G-19：冷缓存上游反查的 single-flight（key 与 cache 相同维度 `${accId}:${zoneId}`）
const nameInflight = new Map();
// accId → { start, count } 固定窗口反查预算
const lookupBuckets = new Map();

function takeLookupBudget(accId) {
  const now = clock.now();
  let b = lookupBuckets.get(accId);
  if (!b || now - b.start >= LOOKUP_WINDOW_MS) {
    b = { start: now, count: 0 };
    lookupBuckets.set(accId, b);
    if (lookupBuckets.size > 5000) lookupBuckets.clear();
  }
  if (b.count >= LOOKUP_PER_MIN) return false;
  b.count += 1;
  return true;
}

function remember(key, name) {
  cache.set(key, { name, at: clock.now() });
  evictIfNeeded();
}

function cacheKey(accId, zoneId) { return `${accId}:${zoneId}`; }

function evictIfNeeded() {
  if (cache.size <= MAX_ENTRIES) return;
  // Map 保持插入顺序：删掉最旧的一批即可（真正重要的近期条目会被重新填充）
  const drop = cache.size - MAX_ENTRIES;
  let i = 0;
  for (const k of cache.keys()) {
    cache.delete(k);
    if (++i >= drop) break;
  }
}

/** 缓存预热：任何拿到 zone 列表的地方都应调用，避免逐个 id 反查 */
function prime(accId, zones) {
  if (!Array.isArray(zones)) return;
  const now = clock.now();
  for (const z of zones) {
    if (!z || !z.id || !z.name) continue;
    cache.set(cacheKey(accId, String(z.id).toLowerCase()), { name: String(z.name).toLowerCase(), at: now });
  }
  evictIfNeeded();
}

/** 失效（改动域名授权、删除凭据时调用） */
function invalidate(accId, zoneId) {
  if (!zoneId) {
    for (const k of [...cache.keys()]) if (k.startsWith(`${accId}:`)) cache.delete(k);
    return;
  }
  cache.delete(cacheKey(accId, String(zoneId).toLowerCase()));
}

/** 整批失效（恢复备份后用：凭据可能整批换掉，旧的 id → 域名 映射一律不再可信） */
function invalidateAll() {
  cache.clear();
}

/** 解析 zone id → 域名；查不到返回 null（调用方据此拒绝） */
async function nameOf(accId, zoneId) {
  const id = String(zoneId || '').toLowerCase();
  if (!id) return null;
  const key = cacheKey(accId, id);
  const hit = cache.get(key);
  if (hit) {
    const ttl = hit.name ? TTL_MS : NEG_TTL_MS;
    if (clock.now() - hit.at < ttl) return hit.name;
  }

  // G-19 single-flight：入口判断到 nameInflight.set 之间无任何 await（JS 同步原子段），
  // 后到的并发直接复用同一 Promise——预算扣减与上游请求只由首个请求执行一次。
  if (nameInflight.has(key)) return nameInflight.get(key);
  const task = (async () => {
    let token;
    try { token = store.getAccountToken(accId); } catch { return null; }
    // 每个凭据每分钟的反查预算：随机拼 zone id 的请求不能无限放大成上游调用
    if (!takeLookupBudget(accId)) return null;
    try {
      const r = await cfCall(token, 'GET', `/zones/${id}`);
      const name = r && r.result && r.result.name;
      if (!name) {
        remember(key, null);
        return null;
      }
      const lower = String(name).toLowerCase();
      remember(key, lower);
      return lower;
    } catch {
      // 上游失败 / 无权限读取该域名 ⇒ 不做决定，直接拒绝；否定结果也缓存一会儿，防重复打上游
      remember(key, null);
      return null;
    }
  })();
  nameInflight.set(key, task);
  try {
    return await task;
  } finally {
    // 无论成败都清理 in-flight 项（成功已写缓存，失败允许下次重试，不留残留 Promise）
    if (nameInflight.get(key) === task) nameInflight.delete(key);
  }
}

/**
 * 用「已带 name 的 zone 对象」判断，不产生网络调用。
 * 列表过滤、总览统计、批量操作都应优先走这个。
 */
function allowsZoneObject(user, accId, zone) {
  const allow = store.zoneAllowList(user, accId);
  if (allow === null) return true;
  if (!zone) return false;
  if (allow.has(String(zone.id || '').toLowerCase())) return true;
  const pats = store.zonePatterns(user, accId);
  return pats.length ? store.matchZonePattern(pats, zone.name) : false;
}

/** 只拿到 id 时的判定（可能触发一次上游查询，仅在存在通配模式且 id 未命中时） */
async function allows(user, accId, zoneId) {
  const allow = store.zoneAllowList(user, accId);
  if (allow === null) return true;
  const id = String(zoneId || '').toLowerCase();
  if (!id) return false;
  if (allow.has(id)) return true;
  const pats = store.zonePatterns(user, accId);
  if (!pats.length) return false;
  const name = await nameOf(accId, id);
  if (!name) return false; // fail-closed
  return store.matchZonePattern(pats, name);
}

module.exports = {
  prime, invalidate, invalidateAll, nameOf, allows, allowsZoneObject,
};
