// 小米账号扫码登录。
// 为什么用它：passToken 会随会话轮换，复制粘贴很容易拿到失效的那条（服务端回 70016）；
// 扫码登录直接由你的设备确认，拿到的是刚签发的 passToken。
import fs from 'node:fs';
import path from 'node:path';

const LOGIN_PREFIX = '&&&START&&&';
const DEFAULT_CALLBACK = 'https://sts-hlth.io.mi.com/healthapp/sts';
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

function stripPrefix(text) {
  const trimmed = String(text || '').trim();
  return trimmed.startsWith(LOGIN_PREFIX) ? trimmed.slice(LOGIN_PREFIX.length) : trimmed;
}

export function buildLoginUrl({ accountBase = 'https://account.xiaomi.com', now = Date.now() } = {}) {
  const qs = encodeURIComponent('?sid=miothealth');
  const callback = encodeURIComponent(DEFAULT_CALLBACK);
  return `${accountBase}/longPolling/loginUrl?_qrsize=240&_dc=${now}&qs=${qs}&callback=${callback}&sid=miothealth`;
}

/** 申请一张登录二维码：返回图片地址、长轮询地址与过期时间。 */
export async function requestLoginQr({ accountBase = 'https://account.xiaomi.com', timeoutMs = 20000, now = Date.now() } = {}) {
  const url = buildLoginUrl({ accountBase, now });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let text;
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: controller.signal,
    });
    text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } finally {
    clearTimeout(timer);
  }
  let payload;
  try {
    payload = JSON.parse(stripPrefix(text));
  } catch (err) {
    throw new Error(`登录二维码响应无法解析: ${err.message}`);
  }
  if (payload.code !== 0 || !payload.qr || !payload.lp) {
    throw new Error(`登录二维码申请失败: code=${payload.code} ${payload.desc || payload.description || ''}`);
  }
  const ttlSeconds = Number(payload.timeout) || 300;
  const ticket = new URL(payload.qr).searchParams.get('ticket') || '';
  return {
    accountBase,
    ticket,
    qrUrl: payload.qr,
    lpUrl: payload.lp,
    createdAt: now,
    expiresAt: now + ttlSeconds * 1000,
    ttlSeconds,
  };
}

/** 把二维码图片下载到本地（PNG）。 */
export async function downloadQrImage(qrUrl, outPath, { timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(qrUrl, { headers: { 'User-Agent': UA }, signal: controller.signal });
    if (!response.ok) throw new Error(`下载二维码失败: HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length < 100) throw new Error('二维码图片内容为空');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buffer);
    return { bytes: buffer.length, path: outPath };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 长轮询一次：未扫码时小米会把连接挂住，返回 {status:'pending'} 或扫码结果。
 * 成功时通常带 userId / passToken / ssecurity / location。
 */
export async function pollLoginOnce(lpUrl, { timeoutMs = 35000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(lpUrl, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: controller.signal });
    const text = await response.text();
    if (!text.trim()) return { status: 'pending' };
    let payload;
    try {
      payload = JSON.parse(stripPrefix(text));
    } catch {
      return { status: 'pending', raw: text.slice(0, 120) };
    }
    if (payload.code === 0 && (payload.passToken || payload.location)) {
      return { status: 'confirmed', payload };
    }
    return { status: 'pending', code: payload.code, desc: payload.desc || payload.description };
  } catch (err) {
    if (err.name === 'AbortError' || err.cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || err.cause?.code === 'UND_ERR_SOCKET') {
      return { status: 'pending' };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 轮询到确认或超时。 */
export async function waitForLogin(session, { intervalMs = 1500, deadline = null } = {}) {
  const stopAt = deadline || session.expiresAt;
  while (Date.now() < stopAt) {
    const result = await pollLoginOnce(session.lpUrl, {
      timeoutMs: Math.max(5000, Math.min(35000, stopAt - Date.now())),
    });
    if (result.status === 'confirmed') return result.payload;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

export function saveSession(session, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify({ ...session, status: 'pending' }, null, 2)}\n`, { mode: 0o600 });
  return outPath;
}

export function loadSession(inPath) {
  return JSON.parse(fs.readFileSync(inPath, 'utf8'));
}

/** 用扫码得到的凭据完成一次 serviceLogin，拿到 ssecurity 与会话 Cookie。 */
export async function exchangeForSession(payload, { accountBase = 'https://account.xiaomi.com', timeoutMs = 20000 } = {}) {
  if (!payload?.passToken || !payload?.userId) {
    throw new Error('扫码结果里缺少 userId/passToken，无法换取会话');
  }
  const url = `${accountBase}/pass/serviceLogin?_json=true&sid=miothealth`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Cookie: `userId=${payload.userId}; passToken=${payload.passToken}`,
        Accept: 'application/json',
      },
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await response.text();
    const data = JSON.parse(stripPrefix(text));
    if (!data.ssecurity || !data.location) {
      throw new Error(`换取会话失败: code=${data.code} ${data.desc || data.description || ''}`);
    }
    return {
      userId: String(data.userId || payload.userId),
      passToken: String(data.passToken || payload.passToken),
      ssecurity: String(data.ssecurity),
      location: String(data.location),
    };
  } finally {
    clearTimeout(timer);
  }
}
