// --mock / XIAOMI_HEALTH_MOCK=1：没有凭证时也能验证协议层与输出格式。
// 数据是按日期确定性生成的假数据，仅供联调，不代表任何真实健康结论。
import { localDateString } from './cloud.js';

function seed(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rand(text) {
  const x = Math.sin(seed(text)) * 10000;
  return x - Math.floor(x);
}

function eachDate(startDate, endDate) {
  const out = [];
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  for (let ms = start; ms <= end; ms += 86400000) out.push(new Date(ms).toISOString().slice(0, 10));
  return out;
}

export class MockXiaomiHealthClient {
  constructor(config) {
    this.config = config;
    this.loggedIn = true;
    this.baseUrl = 'mock://xiaomi';
    this.selfUserId = 'mock-user';
  }

  hasCredentials() {
    return false;
  }

  async login() {
    this.loggedIn = true;
    return { userId: this.selfUserId };
  }

  async ensureLogin() {}

  async getDailyActivity(startDate, endDate) {
    return eachDate(startDate, endDate).map((date) => {
      const steps = 3200 + Math.round(rand(`steps${date}`) * 9000);
      return {
        date,
        steps,
        distance_m: Math.round(steps * 0.72),
        distance_km: Math.round(steps * 0.72) / 1000,
        active_kcal: Math.round(steps * 0.04),
      };
    });
  }

  async getHeartRate(startDate, endDate, limit = 200) {
    const dates = eachDate(startDate, endDate);
    const samples = [];
    for (const date of dates) {
      for (let hour = 7; hour <= 22; hour += 3) {
        const bpm = 58 + Math.round(rand(`hr${date}${hour}`) * 42);
        samples.push({ at: `${date} ${String(hour).padStart(2, '0')}:05:00`, bpm, kind: hour < 9 ? 'passive' : 'active' });
      }
    }
    const resting = dates.map((date) => ({
      at: `${date} 04:30:00`,
      bpm: 52 + Math.round(rand(`resting${date}`) * 10),
      kind: 'resting',
    }));
    const recent = samples.slice(-Math.max(1, Math.min(Number(limit) || 200, 2000)));
    const values = [...recent.map((p) => p.bpm), ...resting.map((p) => p.bpm)];
    return {
      samples: recent,
      resting,
      stats: values.length
        ? {
            count: values.length,
            min: Math.min(...values),
            max: Math.max(...values),
            avg: Math.round(values.reduce((a, b) => a + b, 0) / values.length),
          }
        : null,
    };
  }

  async getSleep(startDate, endDate) {
    return eachDate(startDate, endDate).map((date) => {
      const durationMin = 330 + Math.round(rand(`sleep${date}`) * 150);
      const awakeMin = 6 + Math.round(rand(`awake${date}`) * 20);
      return {
        date,
        fell_asleep_at: `${date} 01:${String(10 + Math.round(rand(`bed${date}`) * 40)).padStart(2, '0')}:00`,
        woke_up_at: `${date} 08:20:00`,
        duration_min: durationMin,
        asleep_min: durationMin - awakeMin,
        awake_min: awakeMin,
        stages: {
          deep: Math.round(durationMin * 0.18),
          light: Math.round(durationMin * 0.55),
          rem: Math.round(durationMin * 0.19),
          awake: awakeMin,
        },
      };
    });
  }

  async getWorkouts(startDate, endDate) {
    return eachDate(startDate, endDate)
      .filter((date) => rand(`workout${date}`) > 0.55)
      .map((date) => ({
        date,
        type: 'walking',
        started_at: `${date} 19:10:00`,
        duration_min: 32 + Math.round(rand(`dur${date}`) * 25),
        distance_km: Math.round((2 + rand(`dist${date}`) * 3) * 100) / 100,
        calories_kcal: 120 + Math.round(rand(`kcal${date}`) * 90),
        avg_bpm: 105 + Math.round(rand(`avghr${date}`) * 15),
        max_bpm: 138 + Math.round(rand(`maxhr${date}`) * 12),
      }));
  }

  async getDailySummary(startDate, endDate) {
    const activity = await this.getDailyActivity(startDate, endDate);
    const hr = await this.getHeartRate(startDate, endDate, 1);
    const sleep = await this.getSleep(startDate, endDate);
    const resting = new Map(hr.resting.map((point) => [point.at.slice(0, 10), point.bpm]));
    const sleepMap = new Map(sleep.map((session) => [session.date, session]));
    return activity.map((row) => {
      const session = sleepMap.get(row.date);
      return {
        ...row,
        resting_bpm: resting.get(row.date) ?? null,
        sleep_min: session ? session.asleep_min : null,
        sleep_awake_min: session ? session.awake_min : null,
        sleep_stages: session ? session.stages : undefined,
      };
    });
  }
}

export function createMockClient(config) {
  const client = new MockXiaomiHealthClient(config);
  void localDateString;
  return client;
}
