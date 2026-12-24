// 端到端自测：不碰真实小米服务器。
// 1) 加密/签名自洽性
// 2) 本地假 Xiaomi 服务器 + 真实 MCP 子进程，跑通 initialize / tools/list / tools/call
// 3) mock 模式
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateSignedNonce,
  generateSignature,
  rc4Crypt,
  serializeEncryptedForm,
} from '../src/crypto.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(here, '..', 'src', 'index.js');
const results = [];
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => results.push(`PASS  ${name}`))
    .catch((err) => {
      results.push(`FAIL  ${name}: ${err.message}`);
      process.exitCode = 1;
    });
}

// ---------- 1. 加密自洽 ----------
await check('加密表单可被同一 ssecurity 解开且签名一致', () => {
  const ssecurity = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const payload = { start_time: 1, end_time: 2, key: 'steps' };
  const form = serializeEncryptedForm('POST', '/app/v1/data/get_fitness_data_by_time', payload, ssecurity, nonce);
  const params = new URLSearchParams(form);
  const signedNonce = generateSignedNonce(ssecurity, nonce);
  const decrypted = {};
  for (const field of ['data', 'rc4_hash__']) {
    decrypted[field] = rc4Crypt(signedNonce, Buffer.from(params.get(field), 'base64')).toString('utf8');
  }
  assert.deepEqual(JSON.parse(decrypted.data), payload);
  // rc4_hash__ 是对「只含 data 的表单」签名；signature 才是对含 rc4_hash__ 的表单签名
  const recomputed = generateSignature('POST', '/app/v1/data/get_fitness_data_by_time', { data: decrypted.data }, signedNonce);
  assert.equal(recomputed, decrypted.rc4_hash__);
  const signature = generateSignature(
    'POST',
    '/app/v1/data/get_fitness_data_by_time',
    { data: params.get('data'), rc4_hash__: params.get('rc4_hash__') },
    signedNonce,
  );
  assert.equal(signature, params.get('signature'));
  assert.equal(params.get('_nonce'), nonce.toString('base64'));
});

// ---------- 2. 假 Xiaomi 服务器 ----------
const ssecurity = crypto.randomBytes(16);
const seenKeys = new Set();
let loginCalls = 0;

function localTs(dateStr, hour, minute = 0) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d, hour - 8, minute) / 1000);
}

const DAYS = {
  '2026-11-12': { steps: [5000, 3000], kcal: 420, resting: 55, sleepH: 7 },
  '2026-11-13': { steps: [6200, 1800], kcal: 380, resting: 53, sleepH: 6 },
};

function buildRecords(key, start, end) {
  const out = [];
  for (const [date, spec] of Object.entries(DAYS)) {
    for (const [index, steps] of spec.steps.entries()) {
      const time = localTs(date, 10 + index * 6);
      if (time < start || time > end) continue;
      if (key === 'steps') out.push({ time, zone_name: 'Asia/Shanghai', zone_offset: 28800, value: JSON.stringify({ steps, distance: steps * 0.7, calories: Math.round(steps * 0.035) }) });
      if (key === 'calories' && index === 0) out.push({ time, value: JSON.stringify({ calories: spec.kcal }) });
      if (key === 'heart_rate') out.push({ time, zone_offset: 28800, value: JSON.stringify({ bpm: 70 + index * 5, type: index }) });
      if (key === 'resting_heart_rate') out.push({ time, value: JSON.stringify({ bpm: spec.resting, date_time: time }) });
    }
    if (key === 'sleep') {
      const bedtime = localTs(date, 1, 30);
      const wake = bedtime + spec.sleepH * 3600;
      if (bedtime >= start && bedtime <= end) {
        out.push({
          time: wake,
          zone_offset: 28800,
          value: JSON.stringify({
            bedtime,
            wake_up_time: wake,
            duration: spec.sleepH * 60,
            sleep_deep_duration: 60,
            sleep_light_duration: (spec.sleepH - 2) * 60,
            sleep_rem_duration: 60,
            sleep_awake_duration: 20,
            awake_count: 1,
            avg_hr: 68,
            avg_breath: 14,
            min_hr: 52,
            max_hr: 96,
            items: [
              { start_time: bedtime, end_time: bedtime + 3600, state: 2 },
              { start_time: bedtime + 3600, end_time: bedtime + 7200, state: 4 },
              { start_time: bedtime + 7200, end_time: wake, state: 3 },
            ],
          }),
        });
      }
    }
  }
  return out;
}

function respond(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/pass/serviceLogin') {
    loginCalls += 1;
    const payload = {
      passToken: 'refreshed-token-value',
      userId: 1234567,
      ssecurity: ssecurity.toString('base64'),
      location: `http://127.0.0.1:${server.address().port}/sso/redirect`,
    };
    return respond(res, 200, `&&&START&&&${JSON.stringify(payload)}`, { 'Content-Type': 'application/json' });
  }
  if (url.pathname === '/sso/redirect') {
    return respond(res, 302, '', {
      'Set-Cookie': 'serviceToken=fake-service-token; Path=/; HttpOnly',
      Location: '/done',
    });
  }
  if (url.pathname === '/done') return respond(res, 200, 'ok');
  if (req.method === 'POST' && url.pathname.startsWith('/app/v1/data/')) {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try {
        const params = new URLSearchParams(raw);
        const nonce = Buffer.from(params.get('_nonce'), 'base64');
        const signedNonce = generateSignedNonce(ssecurity, nonce);
        const plain = {};
        for (const field of ['data', 'rc4_hash__']) {
          plain[field] = rc4Crypt(signedNonce, Buffer.from(params.get(field), 'base64')).toString('utf8');
        }
        const expectedHash = generateSignature('POST', url.pathname, { data: plain.data }, signedNonce);
        assert.equal(plain.rc4_hash__, expectedHash, 'rc4_hash__ 校验失败');
        const expectedSig = generateSignature(
          'POST',
          url.pathname,
          { data: params.get('data'), rc4_hash__: params.get('rc4_hash__') },
          signedNonce,
        );
        assert.equal(params.get('signature'), expectedSig, 'signature 校验失败');
        const body = JSON.parse(plain.data);
        let result;
        if (url.pathname.endsWith('get_sport_records_by_time')) {
          result = {
            sport_records: [{
              sid: 'dev-1',
              key: 'walking',
              category: 'sport',
              time: localTs('2026-11-13', 19, 10),
              value: JSON.stringify({ start_time: localTs('2026-11-13', 19, 10), end_time: localTs('2026-11-13', 19, 40), duration: 1800, distance: 2600, calories: 130, avg_hrm: 108, max_hrm: 141 }),
            }],
            has_more: false,
          };
        } else {
          seenKeys.add(body.key);
          result = { data_list: buildRecords(body.key, body.start_time, body.end_time), has_more: false };
        }
        const envelope = JSON.stringify({ code: 0, result });
        const encrypted = rc4Crypt(signedNonce, Buffer.from(envelope, 'utf8')).toString('base64');
        respond(res, 200, encrypted, { 'Content-Type': 'text/plain' });
      } catch (err) {
        respond(res, 500, JSON.stringify({ error: err.message }));
      }
    });
    return undefined;
  }
  return respond(res, 404, 'not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// ---------- MCP 客户端小工具 ----------
function startMcp(env) {
  const child = spawn(process.execPath, [ENTRY], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const waiting = new Map();
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        const message = JSON.parse(line);
        const resolver = waiting.get(message.id);
        if (resolver) {
          waiting.delete(message.id);
          resolver(message);
        }
      }
      index = buffer.indexOf('\n');
    }
  });
  let nextId = 1;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`超时: ${method}`)), 15000);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { child, request, stop: () => child.kill() };
}

function payloadOf(response) {
  assert.ok(response.result?.content?.[0]?.text, `响应缺少 content: ${JSON.stringify(response).slice(0, 300)}`);
  return JSON.parse(response.result.content[0].text);
}

// ---------- 3. 真实链路（指向假服务器）----------
const live = startMcp({
  XIAOMI_USER_ID: '1234567',
  XIAOMI_PASS_TOKEN: 'fake-pass-token',
  XIAOMI_ACCOUNT_BASE: `http://127.0.0.1:${port}`,
  XIAOMI_HEALTH_BASE: `http://127.0.0.1:${port}`,
  XIAOMI_HEALTH_CONFIG_DIR: path.join(here, '.no-config'),
  XIAOMI_HEALTH_TZ_OFFSET_MIN: '480',
});

await check('initialize 回显协议版本', async () => {
  const response = await live.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  assert.equal(response.result.protocolVersion, '2024-11-05');
  assert.equal(response.result.serverInfo.name, 'xiaomi-health');
  assert.ok(response.result.capabilities.tools);
});

await check('tools/list 返回 6 个工具', async () => {
  const response = await live.request('tools/list', {});
  const names = response.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['mi_connection_status', 'mi_daily_summary', 'mi_heart_rate', 'mi_sleep', 'mi_steps', 'mi_workouts']);
  for (const tool of response.result.tools) {
    assert.ok(tool.description && tool.inputSchema.type === 'object', `${tool.name} schema 不完整`);
  }
});

await check('mi_connection_status 能换到会话', async () => {
  const response = await live.request('tools/call', { name: 'mi_connection_status', arguments: {} });
  const data = payloadOf(response);
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(data.logged_in, true);
  assert.equal(data.credential_configured, true);
  assert.ok(!JSON.stringify(data).includes('fake-pass-token'), '凭证泄漏到输出里了');
  assert.ok(loginCalls >= 1);
});

await check('mi_daily_summary 汇总步数与睡眠', async () => {
  const response = await live.request('tools/call', {
    name: 'mi_daily_summary',
    arguments: { start_date: '2026-11-12', end_date: '2026-11-13' },
  });
  const data = payloadOf(response);
  assert.equal(data.days.length, 2, JSON.stringify(data));
  const day = data.days.find((row) => row.date === '2026-11-13');
  assert.equal(day.steps, 8000);
  assert.equal(day.active_kcal, 380);
  assert.equal(day.resting_bpm, 53);
  assert.equal(day.sleep_min, 6 * 60);
  assert.ok(data.headline.includes('步'));
});

await check('mi_heart_rate 统计正确', async () => {
  const response = await live.request('tools/call', {
    name: 'mi_heart_rate',
    arguments: { date: '2026-11-13' },
  });
  const data = payloadOf(response);
  assert.equal(data.resting[0].bpm, 53);
  assert.ok(data.stats.count >= 2);
  assert.equal(data.samples[0].bpm, 70);
  assert.equal(data.samples[1].kind, 'active');
});

await check('mi_sleep 解析分期', async () => {
  const response = await live.request('tools/call', { name: 'mi_sleep', arguments: { date: '2026-11-13' } });
  const data = payloadOf(response);
  assert.equal(data.sessions.length, 1);
  const session = data.sessions[0];
  assert.equal(session.duration_min, 360);
  assert.equal(session.asleep_min, 360);
  assert.equal(session.awake_min, 20);
  assert.equal(session.in_bed_min, 380);
  assert.equal(session.efficiency, 95);
  assert.equal(session.avg_bpm, 68);
  assert.equal(session.breaths_per_min, 14);
  assert.equal(session.stages.deep, 60);
  assert.equal(session.stages.rem, 60);
  assert.equal(session.stages.light, 240);
});

await check('mi_workouts 解析运动记录', async () => {
  const response = await live.request('tools/call', { name: 'mi_workouts', arguments: { date: '2026-11-13' } });
  const data = payloadOf(response);
  assert.equal(data.workouts.length, 1);
  assert.equal(data.workouts[0].type, 'walking');
  assert.equal(data.workouts[0].duration_min, 30);
  assert.equal(data.workouts[0].distance_km, 2.6);
});

await check('真实链路用到全部数据 key', () => {
  for (const key of ['steps', 'calories', 'heart_rate', 'resting_heart_rate', 'sleep']) {
    assert.ok(seenKeys.has(key), `没有请求 key=${key}`);
  }
});

await check('未知工具返回错误而不是崩溃', async () => {
  const response = await live.request('tools/call', { name: 'mi_nope', arguments: {} });
  assert.ok(response.error, '应该返回 JSON-RPC error');
  assert.equal(response.error.code, -32602);
});

await check('凭证无效时给出可读错误', async () => {
  const bad = startMcp({
    XIAOMI_USER_ID: '1234567',
    XIAOMI_PASS_TOKEN: 'fake-pass-token',
    XIAOMI_ACCOUNT_BASE: `http://127.0.0.1:${port}`,
    XIAOMI_HEALTH_BASE: 'http://127.0.0.1:1',
    XIAOMI_HEALTH_CONFIG_DIR: path.join(here, '.no-config'),
  });
  await bad.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const response = await bad.request('tools/call', { name: 'mi_steps', arguments: { date: '2026-11-13' } });
  const data = payloadOf(response);
  assert.equal(data.ok, false);
  assert.ok(data.error.includes('请求失败'), JSON.stringify(data));
  assert.equal(response.result.isError, true);
  bad.stop();
});

live.stop();

// ---------- 4. mock 模式 ----------
const mock = startMcp({
  XIAOMI_HEALTH_MOCK: '1',
  XIAOMI_HEALTH_CONFIG_DIR: path.join(here, '.no-config'),
});
await check('mock 模式可以无凭证出数', async () => {
  await mock.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const response = await mock.request('tools/call', { name: 'mi_daily_summary', arguments: { days: 3 } });
  const data = payloadOf(response);
  assert.equal(data.days.length, 3);
  assert.ok(data.days.every((row) => row.steps > 0));
  assert.ok(data.days.every((row) => row.sleep_min > 0));
});
mock.stop();

await new Promise((resolve) => server.close(resolve));


// ---------- 5. 官方路线：手机侧桥（xiaomi-health-bridge）----------
const bridgeServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (payload) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
  if (url.pathname === '/health') return json({ ok: true, app: 'xiaomi-health-bridge', version: 1, source: 'healthkit' });
  if (url.pathname === '/steps') {
    return json({ days: [
      { date: '2026-11-12', steps: 9100, distance_km: 6.4, active_kcal: 410 },
      { date: '2026-11-13', steps: 4300, distance_km: 3.0, active_kcal: 190 },
    ] });
  }
  if (url.pathname === '/heart_rate') {
    return json({ samples: [
      { at: '2026-11-13 08:00:00', bpm: 62 },
      { at: '2026-11-13 12:30:00', bpm: 88 },
      { at: '2026-11-13 20:10:00', bpm: 74 },
    ] });
  }
  if (url.pathname === '/sleep') {
    return json({ sessions: [
      { date: '2026-11-13', fell_asleep_at: '2026-11-13 01:40:00', woke_up_at: '2026-11-13 08:05:00', duration_min: 385, asleep_min: 362, awake_min: 23 },
    ] });
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({ ok: false, error: 'unknown path' }));
});
await new Promise((resolve) => bridgeServer.listen(0, '127.0.0.1', resolve));
const bridgePort = bridgeServer.address().port;

const viaBridge = startMcp({
  XIAOMI_HEALTH_SOURCE: 'bridge',
  XIAOMI_BRIDGE_URL: `http://127.0.0.1:${bridgePort}`,
  XIAOMI_HEALTH_CONFIG_DIR: path.join(here, '.no-config'),
});

await check('bridge: initialize / tools/list 正常', async () => {
  const init = await viaBridge.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const list = await viaBridge.request('tools/list', {});
  assert.equal(list.result.tools.length, 6);
});

await check('bridge: 连接状态能识别手机侧数据源', async () => {
  const data = payloadOf(await viaBridge.request('tools/call', { name: 'mi_connection_status', arguments: {} }));
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.equal(data.mode, 'bridge');
  assert.equal(data.data_source, 'healthkit');
});

await check('bridge: 日汇总合并步数与睡眠', async () => {
  const data = payloadOf(await viaBridge.request('tools/call', {
    name: 'mi_daily_summary',
    arguments: { start_date: '2026-11-12', end_date: '2026-11-13' },
  }));
  assert.equal(data.days.length, 2);
  const day = data.days.find((row) => row.date === '2026-11-13');
  assert.equal(day.steps, 4300);
  assert.equal(day.sleep_min, 362);
  assert.equal(data.days.find((row) => row.date === '2026-11-12').steps, 9100);
});

await check('bridge: 心率统计', async () => {
  const data = payloadOf(await viaBridge.request('tools/call', { name: 'mi_heart_rate', arguments: { date: '2026-11-13' } }));
  assert.equal(data.stats.min, 62);
  assert.equal(data.stats.max, 88);
  assert.equal(data.stats.avg, 75);
  assert.equal(data.samples.length, 3);
  assert.ok(Array.isArray(data.limitations) && data.limitations.length >= 2, '缺数据必须显式标注');
});

await check('bridge: 睡眠会话', async () => {
  const data = payloadOf(await viaBridge.request('tools/call', { name: 'mi_sleep', arguments: { date: '2026-11-13' } }));
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0].asleep_hours, 6);
  assert.equal(data.sessions[0].woke_up_at, '2026-11-13 08:05:00');
  assert.ok(JSON.stringify(data.limitations).includes('分期'), '睡眠分期缺口要标注');
});

await check('bridge: 桥没起来时给出 adb forward 提示', async () => {
  const dead = startMcp({
    XIAOMI_HEALTH_SOURCE: 'bridge',
    XIAOMI_BRIDGE_URL: 'http://127.0.0.1:1',
    XIAOMI_HEALTH_CONFIG_DIR: path.join(here, '.no-config'),
  });
  await dead.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  const data = payloadOf(await dead.request('tools/call', { name: 'mi_steps', arguments: { date: '2026-11-13' } }));
  assert.equal(data.ok, false);
  assert.ok(data.error.includes('adb forward'), data.error);
  dead.stop();
});

viaBridge.stop();
await new Promise((resolve) => bridgeServer.close(resolve));

console.log(results.join('\n'));
const failed = results.filter((line) => line.startsWith('FAIL')).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
if (failed) process.exit(1);
