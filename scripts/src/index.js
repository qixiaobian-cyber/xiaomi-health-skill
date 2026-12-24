#!/usr/bin/env node
// 小米运动健康 MCP 服务器（stdio，零依赖）。
// 启动：node src/index.js   （MCP 客户端按 stdio 方式接入）
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadConfig, maskId, redact } from './config.js';
import { XiaomiError, XiaomiHealthClient, resolveRange } from './cloud.js';
import { createMockClient } from './mock.js';
import { BridgeClient } from './bridge.js';

const SERVER_INFO = { name: 'xiaomi-health', version: '0.1.0' };
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const RANGE_PROPS = {
  date: { type: 'string', description: '单日查询，格式 YYYY-MM-DD' },
  start_date: { type: 'string', description: '区间起始日 YYYY-MM-DD（需与 end_date 一起用）' },
  end_date: { type: 'string', description: '区间结束日 YYYY-MM-DD' },
  days: { type: 'integer', description: '最近 N 天（含今天），与 date/start_date 互斥；上限 92' },
};

const TOOLS = [
  {
    name: 'mi_connection_status',
    description: '检查小米运动健康账号的登录状态（是否已配置 userId/passToken、能否换到会话）。不会回显凭证。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async (client, config) => {
      const mode = config.source === 'mock' ? 'mock' : config.source;
      const base = {
        mode,
        region: config.region,
        endpoint: client.baseUrl,
        credential_configured: Boolean(config.userId && config.passToken),
        user_id_masked: maskId(config.userId),
      };
      if (config.source === 'mock') {
        return {
          headline: '当前是 mock 演示模式，返回的是假数据。',
          ...base,
          ok: true,
          logged_in: true,
        };
      }
      if (config.source === 'bridge') {
        const info = await client.login();
        return {
          headline: `手机侧桥已连通（数据源 ${info.source || 'unknown'}）。`,
          ...base,
          ok: true,
          logged_in: true,
          data_source: info.source || null,
          hint: '桥由手机上的 xiaomi-health-bridge 提供，电脑侧靠 adb forward 接进来。',
        };
      }
      if (!base.credential_configured) {
        return {
          headline: '还没配置小米账号凭证：需要在环境变量里给出 XIAOMI_USER_ID 和 XIAOMI_PASS_TOKEN。',
          ...base,
          ok: false,
          logged_in: false,
          hint: '在浏览器登录 account.xiaomi.com，从 Cookie 里取 userId 与 passToken。',
        };
      }
      const result = await client.login();
      return {
        headline: '凭证有效，已拿到小米健康云会话。',
        ...base,
        ok: true,
        logged_in: true,
        user_id_masked: maskId(result.userId),
      };
    },
  },
  {
    name: 'mi_daily_summary',
    description: '按天汇总：步数、距离、活动卡路里、静息心率、睡眠时长（含睡眠分期）。默认查今天。',
    inputSchema: { type: 'object', properties: { ...RANGE_PROPS }, additionalProperties: false },
    handler: async (client, config, args) => {
      const { startDate, endDate } = resolveRange(args, config.tzOffsetMinutes);
      const rows = await client.getDailySummary(startDate, endDate);
      const stepRows = rows.filter((row) => typeof row.steps === 'number');
      const totalSteps = stepRows.reduce((sum, row) => sum + row.steps, 0);
      const sleepRows = rows.filter((row) => row.sleep_min != null);
      const avgSleep = sleepRows.length
        ? Math.round(sleepRows.reduce((sum, row) => sum + row.sleep_min, 0) / sleepRows.length)
        : null;
      const stepsText = stepRows.length
        ? `共 ${totalSteps.toLocaleString('zh-CN')} 步，日均 ${Math.round(totalSteps / stepRows.length).toLocaleString('zh-CN')} 步`
        : '无步数记录';
      const headline = rows.length
        ? `${startDate}~${endDate}：${stepsText}${avgSleep ? `，日均睡眠 ${Math.round((avgSleep / 60) * 10) / 10} 小时` : '，该区间没有睡眠记录'}`
        : `${startDate}~${endDate} 没有查到任何记录。`;
      return { headline, range: { startDate, endDate }, days: rows };
    },
  },
  {
    name: 'mi_steps',
    description: '查步数（按天）：步数、距离、活动卡路里。',
    inputSchema: { type: 'object', properties: { ...RANGE_PROPS }, additionalProperties: false },
    handler: async (client, config, args) => {
      const { startDate, endDate } = resolveRange(args, config.tzOffsetMinutes);
      const rows = await client.getDailyActivity(startDate, endDate);
      const stepRows = rows.filter((row) => typeof row.steps === 'number');
      const headline = stepRows.length
        ? `${startDate}~${endDate} 共 ${stepRows.reduce((s, r) => s + r.steps, 0).toLocaleString('zh-CN')} 步`
        : `${startDate}~${endDate} 没有步数记录（设备未同步到云端？）`;
      return { headline, unit: 'steps', range: { startDate, endDate }, days: rows };
    },
  },
  {
    name: 'mi_heart_rate',
    description: '查心率采样与静息心率，附带最小/最大/平均。',
    inputSchema: {
      type: 'object',
      properties: {
        ...RANGE_PROPS,
        limit: { type: 'integer', description: '最多返回多少条采样（默认 200）' },
      },
      additionalProperties: false,
    },
    handler: async (client, config, args) => {
      const { startDate, endDate } = resolveRange(args, config.tzOffsetMinutes);
      const data = await client.getHeartRate(startDate, endDate, args.limit ?? 200);
      const stats = data.stats;
      const headline = stats
        ? `${startDate}~${endDate} 心率 ${stats.min}~${stats.max} bpm，平均 ${stats.avg} bpm，静息 ${data.resting.at(-1)?.bpm ?? '无'} bpm`
        : `${startDate}~${endDate} 没有心率记录`;
      return { headline, unit: 'bpm', range: { startDate, endDate }, ...data };
    },
  },
  {
    name: 'mi_sleep',
    description: '查睡眠记录：入睡/醒来时间、总时长、清醒时长、深睡/浅睡/REM 分期。',
    inputSchema: { type: 'object', properties: { ...RANGE_PROPS }, additionalProperties: false },
    handler: async (client, config, args) => {
      const { startDate, endDate } = resolveRange(args, config.tzOffsetMinutes);
      const sessions = await client.getSleep(startDate, endDate);
      const hours = (min) => Math.round((min / 60) * 10) / 10;
      const headline = sessions.length
        ? `最近一次睡眠 ${sessions.at(-1).date}：${hours(sessions.at(-1).asleep_min)} 小时（${sessions.at(-1).fell_asleep_at} → ${sessions.at(-1).woke_up_at}）`
        : `${startDate}~${endDate} 没有睡眠记录`;
      return {
        headline,
        unit: 'minutes',
        range: { startDate, endDate },
        sessions: sessions.map((s) => ({ ...s, asleep_hours: hours(s.asleep_min) })),
      };
    },
  },
  {
    name: 'mi_workouts',
    description: '查运动记录：类型、开始时间、时长、距离、消耗、平均/最大心率。',
    inputSchema: { type: 'object', properties: { ...RANGE_PROPS }, additionalProperties: false },
    handler: async (client, config, args) => {
      const { startDate, endDate } = resolveRange(args, config.tzOffsetMinutes);
      const workouts = await client.getWorkouts(startDate, endDate);
      const totalMin = workouts.reduce((sum, w) => sum + (w.duration_min || 0), 0);
      const headline = workouts.length
        ? `${startDate}~${endDate} 共 ${workouts.length} 次运动，累计 ${totalMin} 分钟`
        : `${startDate}~${endDate} 没有运动记录`;
      return { headline, range: { startDate, endDate }, workouts };
    },
  },
];

function makeClient(config) {
  if (config.source === 'mock') return createMockClient(config);
  if (config.source === 'bridge') return new BridgeClient(config);
  return new XiaomiHealthClient(config);
}

function textResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handleToolCall(config, params) {
  const tool = TOOLS.find((entry) => entry.name === params?.name);
  if (!tool) {
    return { error: { code: -32602, message: `未知工具: ${params?.name}` } };
  }
  const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
  const client = makeClient(config);
  try {
    const result = await tool.handler(client, config, args);
    if (client.limitations?.length && tool.name !== 'mi_connection_status') {
      result.limitations = client.limitations;
    }
    return { result: textResult(result) };
  } catch (err) {
    const message = redact(err?.message || String(err), [config.passToken, config.userId]);
    const detail = err instanceof XiaomiError ? { code: err.code, detail: err.detail || undefined } : {};
    return { result: textResult({ ok: false, error: message, ...detail }, true) };
  }
}

async function dispatch(config, message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      },
    };
  }
  if (method === 'tools/call') {
    const outcome = await handleToolCall(config, params);
    if (outcome.error) return { jsonrpc: '2.0', id, error: outcome.error };
    return { jsonrpc: '2.0', id, result: outcome.result };
  }
  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法: ${method}` } };
}

export function createServer({ config = loadConfig() } = {}) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = [];
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
      return;
    }
    if (message.id === undefined || message.id === null) return; // 通知不需要回复
    const task = dispatch(config, message)
      .then((response) => send(response))
      .catch((err) => send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: redact(err?.message || '内部错误', [config.passToken]) },
      }));
    pending.push(task);
  });
  return { rl, pending };
}

const isEntry = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntry) {
  createServer({ config: loadConfig() });
}
