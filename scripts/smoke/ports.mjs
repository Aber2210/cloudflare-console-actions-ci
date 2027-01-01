// scripts/smoke/ports.mjs — 冒烟测试端口统一参数化（SMOKE_PORT_BASE，默认 18900）
// 派生映射（offset 固定，保证默认 base 下端口数值与历史完全一致）：
//   APP_PORT = base + 0（18900）、CF_STUB_PORT = base + 1（18901）、
//   S3_PORT = base + 2（18902）、WEBHOOK_PORT = base + 3（18903）；
// 各分域临时实例/桩继续使用 S.PORT（= APP_PORT）+ offset 派生。
const DEFAULT_PORT_BASE = 18900;

function resolvePortBase(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_PORT_BASE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 60000) {
    throw new Error(`非法 SMOKE_PORT_BASE="${raw}"：必须是 1024..60000 范围内的整数（未设置时默认 ${DEFAULT_PORT_BASE}）`);
  }
  return n;
}

let PORT_BASE;
try {
  PORT_BASE = resolvePortBase(process.env.SMOKE_PORT_BASE);
} catch (e) {
  console.error(`[smoke] ${e.message}`);
  process.exit(2);
}

function derivedPort(offset = 0) {
  const p = PORT_BASE + Number(offset);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) {
    const err = new Error(`SMOKE_PORT_BASE=${PORT_BASE} 派生端口越界（offset=${offset} → ${p}），请调小 SMOKE_PORT_BASE`);
    console.error(`[smoke] ${err.message}`);
    process.exit(2);
  }
  return p;
}

const APP_PORT = derivedPort(0);
const CF_STUB_PORT = derivedPort(1);
const S3_PORT = derivedPort(2);
const WEBHOOK_PORT = derivedPort(3);

export { PORT_BASE, APP_PORT, CF_STUB_PORT, S3_PORT, WEBHOOK_PORT, derivedPort, resolvePortBase };
