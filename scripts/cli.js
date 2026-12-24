#!/usr/bin/env node
// 运维与取数命令：doctor 体检 / setup 写凭证 / qr + qr-wait 扫码登录
//                  summary 日汇总 / sleep 睡眠 / heart 心率
// 任何输出都不回显 passToken（见 config.js 的 redact）。
import readline from 'node:readline';
import path from 'node:path';
import { CONFIG_PATH, loadConfig, maskId, redact, writeConfigFile } from './src/config.js';
import { XiaomiHealthClient, resolveRange } from './src/cloud.js';
import {
  downloadQrImage,
  exchangeForSession,
  loadSession,
  requestLoginQr,
  saveSession,
  waitForLogin,
} from './src/qrlogin.js';

const [, , command, ...rest] = process.argv;

function flag(name) {
  const index = rest.indexOf(`--${name}`);
  return index >= 0 ? rest[index + 1] : undefined;
}

function todayString(tzOffsetMinutes) {
  return new Date(Date.now() + tzOffsetMinutes * 60000).toISOString().slice(0, 10);
}

async function readStdinLine() {
  if (process.stdin.isTTY) {
    process.stderr.write('把 passToken 粘贴进来后回车（不回显）：\n');
    process.stdin.setRawMode?.(true);
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', (line) => {
      rl.close();
      process.stdin.setRawMode?.(false);
      process.stderr.write('\n');
      resolve(line.trim());
    });
  });
}

function printUsage(stream = console.error) {
  stream('用法:');
  stream('  node cli.js help                                        # 看这份用法');
  stream('  node cli.js doctor                                      # 体检：区域 → 凭证 → 登录 → 取数');
  stream('  node cli.js setup --user-id <id> [--cuser-id <id>] [--region cn]');
  stream('  node cli.js qr [--out qr.png] [--session sess.json]      # 出登录二维码');
  stream('  node cli.js qr-wait --session sess.json                  # 等扫码并写入凭证');
  stream('  node cli.js summary [--date YYYY-MM-DD | --start A --end B | --days N]');
  stream('  node cli.js sleep   [同上]');
  stream('  node cli.js heart   [同上] [--limit 200]');
  stream('  node cli.js report  [同上]                               # 人可读的表，不用看 JSON');
  stream('');
  stream(`配置文件位置: ${CONFIG_PATH}`);
}

/** 分钟 → 「8小时39分」；没有记录时给 null，调用方决定怎么写。 */
function humanMinutes(min) {
  if (min === null || min === undefined || Number.isNaN(Number(min))) return '无记录';
  const total = Math.round(Number(min));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}小时${m}分` : `${m}分`;
}

/** 按显示宽度补齐（中日韩字符按 2 格算），让表格在等宽和比例字体下都不太歪。 */
function displayWidth(text) {
  return [...String(text)].reduce((n, ch) => n + (ch.codePointAt(0) > 0x2e80 ? 2 : 1), 0);
}

function padCell(text, width) {
  return String(text) + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

function renderTable(headers, rows) {
  const widths = headers.map((header, i) =>
    Math.max(...[header, ...rows.map((row) => row[i])].map((cell) => displayWidth(cell))));
  const line = (cells) => cells.map((cell, i) => padCell(cell, widths[i])).join('  ').trimEnd();
  const divider = widths.map((w) => '─'.repeat(w)).join('  ');
  return [line(headers), divider, ...rows.map(line)].join('\n');
}

async function main() {
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printUsage(console.log);
    return;
  }

  if (command === 'setup') {
    const userId = flag('user-id') || process.env.XIAOMI_USER_ID;
    const passToken = process.env.XIAOMI_PASS_TOKEN || (await readStdinLine());
    if (!userId || !passToken) {
      console.error('需要 --user-id 并且提供一个 passToken（stdin 或 XIAOMI_PASS_TOKEN）。');
      process.exit(1);
    }
    const cUserId = flag('cuser-id') || process.env.XIAOMI_CUSERID || '';
    const region = flag('region') || 'cn';
    const tzOffset = Number(flag('tz-offset-min') || 480);
    const saved = writeConfigFile({ user_id: userId, c_user_id: cUserId, pass_token: passToken, region, tz_offset_min: tzOffset });
    console.log(`凭证已写入 ${saved}（权限 600）。userId=${maskId(userId)} cUserId=${cUserId ? maskId(cUserId) : '未提供'} region=${region}`);
    return;
  }

  if (command === 'qr') {
    // 生成一张登录二维码：第一个进程只负责出图，扫描结果由 qr-wait 接着取
    const outPath = path.resolve(flag('out') || 'xiaomi-login-qr.png');
    const sessionPath = path.resolve(flag('session') || 'xiaomi-login-session.json');
    const session = await requestLoginQr({ accountBase: loadConfig().accountBase });
    const image = await downloadQrImage(session.qrUrl, outPath);
    saveSession(session, sessionPath);
    const expiresAt = new Date(session.expiresAt).toISOString();
    console.log(`二维码已生成: ${image.path}（${image.bytes} 字节）`);
    console.log(`有效期: ${session.ttlSeconds} 秒，到 ${expiresAt}`);
    console.log(`会话文件: ${sessionPath}`);
    console.log('用小米手机/平板上的「小米账号」或小米运动健康扫码确认，然后执行: node cli.js qr-wait --session <上面的会话文件>');
    return;
  }

  if (command === 'qr-wait') {
    const sessionPath = path.resolve(flag('session') || 'xiaomi-login-session.json');
    const session = loadSession(sessionPath);
    if (Date.now() > session.expiresAt) {
      console.error('二维码已过期，请重新执行 node cli.js qr 生成新的。');
      process.exit(3);
    }
    console.error(`等待扫码，最晚 ${new Date(session.expiresAt).toISOString()} ...`);
    const payload = await waitForLogin(session);
    if (!payload) {
      console.error('等待超时，二维码已失效，请重新生成。');
      process.exit(3);
    }
    const exchanged = await exchangeForSession(payload, { accountBase: loadConfig().accountBase });
    const saved = writeConfigFile({
      user_id: exchanged.userId,
      pass_token: exchanged.passToken,
      region: flag('region') || 'cn',
      tz_offset_min: Number(flag('tz-offset-min') || 480),
    });
    console.log(`扫码成功，凭证已写入 ${saved}（权限 600）。userId=${maskId(exchanged.userId)}`);
    console.log('接着跑 node cli.js doctor 验证取数。');
    return;
  }

  if (command === 'doctor') {
    const config = loadConfig();
    console.log(`区域: ${config.region}  时区偏移: ${config.tzOffsetMinutes} 分钟`);
    console.log(`凭证: ${config.userId ? `已配置 userId=${maskId(config.userId)}` : '未配置'}`);
    console.log(`接口: ${config.healthBase || '默认 hlth.io.mi.com'}`);
    if (!config.userId || !config.passToken) {
      console.log('结论: 缺少凭证，先去 account.xiaomi.com 取 userId + passToken + ssecurity。');
      process.exit(2);
    }
    const client = new XiaomiHealthClient(config);
    try {
      const { userId } = await client.login();
      console.log(`登录: OK（userId=${maskId(userId)}）`);
      const today = todayString(config.tzOffsetMinutes);
      const rows = await client.getDailyActivity(today, today);
      console.log(`取数: ${today} 步数记录 ${rows[0]?.steps ?? 0} 步`);
      console.log('结论: 链路可用。');
    } catch (err) {
      console.log(`结论: 失败 — ${redact(err?.message || err, [config.passToken])}`);
      process.exit(1);
    }
    return;
  }

  // ---------- 取数命令：summary / sleep / heart ----------
  const READERS = {
    summary: async (client, start, end) => client.getDailySummary(start, end),
    sleep: async (client, start, end) => client.getSleep(start, end),
    heart: async (client, start, end, options) => {
      const hr = await client.getHeartRate(start, end, options.limit);
      return { stats: hr.stats, resting: hr.resting, samples: hr.samples };
    },
  };

  if (READERS[command]) {
    const config = loadConfig();
    if (!config.userId || !config.passToken) {
      console.error('缺少凭证：先跑 node cli.js setup --user-id <id>，或设置 XIAOMI_USER_ID / XIAOMI_PASS_TOKEN。');
      process.exit(2);
    }
    const range = resolveRange(
      { date: flag('date'), start_date: flag('start'), end_date: flag('end'), days: flag('days') },
      config.tzOffsetMinutes,
    );
    const start = range.startDate;
    const end = range.endDate;
    const limit = Number(flag('limit') || 200);
    const client = new XiaomiHealthClient(config);
    try {
      await client.login();
      const data = await READERS[command](client, start, end, { limit });
      console.log(JSON.stringify({ command, window: { start, end }, data }, null, 2));
    } catch (err) {
      console.error(`失败 — ${redact(err?.message || err, [config.passToken])}`);
      process.exit(1);
    }
    return;
  }

  if (command === 'report') {
    const config = loadConfig();
    if (!config.userId || !config.passToken) {
      console.error('缺少凭证：先跑 node cli.js qr + node cli.js qr-wait 扫码，或 node cli.js setup 手填。');
      process.exit(2);
    }
    const range = resolveRange(
      {
        date: flag('date'),
        start_date: flag('start'),
        end_date: flag('end'),
        days: flag('days') || (flag('date') || flag('start') ? undefined : 7),
      },
      config.tzOffsetMinutes,
    );
    const client = new XiaomiHealthClient(config);
    try {
      await client.login();
      // 只调一次日汇总：内部已经串行取 steps / calories / sleep / resting，再并发会被判 401
      const rows = await client.getDailySummary(range.startDate, range.endDate);
      if (rest.includes('--json')) {
        console.log(JSON.stringify({ command, window: { start: range.startDate, end: range.endDate }, data: rows }, null, 2));
        return;
      }
      if (!rows.length) {
        console.log(`${range.startDate} ~ ${range.endDate}：没有记录。云端没有数据时不要当 0 步／0 分钟解释。`);
        return;
      }
      const table = rows.map((row) => {
        const stages = row.sleep_stages || {};
        const hasStages = ['deep', 'light', 'rem'].some((k) => Number(stages[k]) > 0);
        return [
          row.date,
          row.steps ?? '无',
          row.distance_km !== undefined && row.distance_km !== null ? `${row.distance_km} km` : '-',
          row.active_kcal ?? '-',
          humanMinutes(row.sleep_min),
          hasStages ? `深${stages.deep} 浅${stages.light} REM${stages.rem}` : '分期缺',
          row.resting_bpm ?? '无',
        ];
      });
      console.log(`小米运动健康 · ${range.startDate} ~ ${range.endDate}`);
      console.log(renderTable(['日期', '步数', '距离', '活动千卡', '睡眠', '分期（分钟）', '静息心率'], table));
      const slept = rows.filter((r) => typeof r.sleep_min === 'number' && r.sleep_min > 0);
      const stepRows = rows.filter((r) => typeof r.steps === 'number');
      if (slept.length || stepRows.length) {
        const parts = [];
        if (stepRows.length) {
          const avgSteps = Math.round(stepRows.reduce((sum, r) => sum + r.steps, 0) / stepRows.length);
          parts.push(`日均步数 ${avgSteps}（按有记录的 ${stepRows.length} 天算）`);
        }
        if (slept.length) {
          const avg = Math.round(slept.reduce((sum, r) => sum + r.sleep_min, 0) / slept.length);
          parts.push(`平均睡眠 ${humanMinutes(avg)}（按有记录的 ${slept.length} 天算）`);
        }
        console.log(`\n${parts.join('，')}`);
      }
      console.log('分期显示「分期缺」＝那晚只有总时长、没有深睡/浅睡/REM 明细，不是没睡好。');
    } catch (err) {
      console.error(`失败 — ${redact(err?.message || err, [config.passToken])}`);
      process.exit(1);
    }
    return;
  }

  printUsage();
  process.exit(1);
}

main();
