// 一次性把某个区间的四类数据整包打印成 JSON。
// 注意：必须串行 await —— 并发请求会被小米判成 auth err（HTTP 401）。
import { loadConfig } from './src/config.js';
import { XiaomiHealthClient, XiaomiError } from './src/cloud.js';

const [, , startArg, endArg] = process.argv;
const start = startArg || '2026-11-18';
const end = endArg || '2026-11-24';

const config = loadConfig();
if (!config.userId || !config.passToken) {
  console.error('缺少凭证：先跑 node cli.js setup --user-id <id>');
  process.exit(2);
}

const client = new XiaomiHealthClient(config);
await client.login();

// 串行取数：getDailySummary 内部也是串行的，这里四项逐条 await。
const activity = await client.getDailyActivity(start, end);
const sleep = await client.getSleep(start, end);
const hr = await client.getHeartRate(start, end, 2000);
const summary = await client.getDailySummary(start, end);

console.log(JSON.stringify({
  window: { start, end },
  activity,
  sleep,
  heart_rate: { stats: hr.stats, resting: hr.resting, sample_count: hr.samples.length },
  summary,
}, null, 2));
