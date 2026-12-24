// 配置读取：环境变量 > 配置文件 > 默认值。
// 凭证只在这里被读取，任何日志/工具输出都不会回显 passToken。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_DIR = path.join(
  process.env.XIAOMI_HEALTH_CONFIG_DIR || path.join(os.homedir(), '.config', 'xiaomi-health-mcp'),
);
export const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

export const KNOWN_REGIONS = ['cn', 'ru', 'de', 'i2', 'sg', 'us'];

export function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

export function writeConfigFile(payload) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(CONFIG_PATH, 0o600);
  return CONFIG_PATH;
}

export function loadConfig(env = process.env) {
  const file = readConfigFile();
  const region = String(env.XIAOMI_HEALTH_REGION || file.region || 'cn').toLowerCase();
  const tzOffsetMinutes = Number(
    env.XIAOMI_HEALTH_TZ_OFFSET_MIN ?? file.tz_offset_min ?? 480,
  );
  return {
    userId: env.XIAOMI_USER_ID || file.user_id || '',
    passToken: env.XIAOMI_PASS_TOKEN || file.pass_token || '',
    // 小米的 serviceLogin 有时需要 cUserId 配对，缺它会被判成「登录验证失败」(70016)
    cUserId: env.XIAOMI_CUSERID || file.c_user_id || '',
    region: KNOWN_REGIONS.includes(region) ? region : 'cn',
    tzOffsetMinutes: Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 480,
    accountBase: (env.XIAOMI_ACCOUNT_BASE || 'https://account.xiaomi.com').replace(/\/$/, ''),
    healthBase: (env.XIAOMI_HEALTH_BASE || '').replace(/\/$/, ''),
    userAgent: env.XIAOMI_HEALTH_UA || 'xiaomi-health-mcp/0.1 (node)',
    mock: env.XIAOMI_HEALTH_MOCK === '1',
    source: String(env.XIAOMI_HEALTH_SOURCE || (env.XIAOMI_HEALTH_MOCK === '1' ? 'mock' : 'cloud')).toLowerCase(),
    bridgeUrl: (env.XIAOMI_BRIDGE_URL || 'http://127.0.0.1:8765').replace(/\/$/, ''),
    timeoutMs: Number(env.XIAOMI_HEALTH_TIMEOUT_MS || 20000),
  };
}

export function regionBaseUrl(region) {
  return !region || region === 'cn' ? 'https://hlth.io.mi.com' : `https://${region}.hlth.io.mi.com`;
}

// 只保留后 4 位，用于诊断输出。
export function maskId(value) {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= 4) return '*'.repeat(text.length);
  return `${'*'.repeat(text.length - 4)}${text.slice(-4)}`;
}

export function redact(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && String(secret).length >= 6) out = out.split(String(secret)).join('[REDACTED]');
  }
  return out.replace(/(passToken|pass_token|serviceToken|cUserId|ssecurity)\s*[=:]\s*[^\s;,]+/gi, '$1=[REDACTED]');
}
