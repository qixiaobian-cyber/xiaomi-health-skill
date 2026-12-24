// 官方路线（手机侧宿主 App + adb forward）的数据源适配器。
// 手机端跑的是 xiaomi-health-bridge，HTTP 协议见该项目 BridgeServer.kt。
import { XiaomiError } from './cloud.js';

export class BridgeClient {
  constructor(config) {
    this.config = config;
    this.baseUrl = config.bridgeUrl;
    this.loggedIn = false;
    this.selfUserId = '';
    // 桥协议目前只覆盖三类数据，缺的部分要显式告诉调用方，不能假装是「没有记录」
    this.limitations = [
      '手机侧桥暂不提供静息心率（官方 SDK 不区分静息/实时采样）',
      '手机侧桥暂不提供运动记录（SportRecordsController 接口未接入）',
      '睡眠为每日汇总，深睡/浅睡/REM 分期未接入',
    ];
  }

  hasCredentials() {
    return false;
  }

  async #get(path, params = {}) {
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(params)) {
      if (value != null) url.searchParams.set(key, String(value));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal });
      const text = await response.text();
      if (!response.ok) {
        throw new XiaomiError(`手机侧桥返回 HTTP ${response.status}`, { code: 'bridge_http', detail: text.slice(0, 300) });
      }
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new XiaomiError(`手机侧桥返回的不是 JSON: ${err.message}`, { code: 'bridge_format' });
      }
    } catch (err) {
      if (err instanceof XiaomiError) throw err;
      throw new XiaomiError(
        `连不上手机侧桥 ${this.baseUrl}（先在手机上启动桥，并执行 adb forward tcp:8765 tcp:8765）: ${err.message}`,
        { code: 'bridge_unreachable' },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async login() {
    const health = await this.#get('/health');
    if (health.ok !== true) {
      throw new XiaomiError('手机侧桥未就绪', { code: 'bridge_not_ready' });
    }
    this.loggedIn = true;
    this.selfUserId = String(health.source || '');
    return { userId: this.selfUserId, source: health.source };
  }

  async ensureLogin() {
    if (!this.loggedIn) await this.login();
  }

  async getDailyActivity(startDate, endDate) {
    const data = await this.#get('/steps', { start: startDate, end: endDate });
    return (Array.isArray(data.days) ? data.days : []).map((row) => ({
      date: String(row.date),
      steps: Number(row.steps || 0),
      distance_m: Math.round(Number(row.distance_km || 0) * 1000),
      distance_km: Number(row.distance_km || 0),
      active_kcal: Number(row.active_kcal || 0),
    }));
  }

  async getHeartRate(startDate, endDate, limit = 200) {
    const data = await this.#get('/heart_rate', { start: startDate, end: endDate });
    const samples = (Array.isArray(data.samples) ? data.samples : [])
      .map((row) => ({ at: String(row.at), bpm: Number(row.bpm || 0), kind: 'unknown' }))
      .filter((row) => row.bpm > 0)
      .sort((a, b) => (a.at < b.at ? -1 : 1));
    const recent = samples.slice(-Math.max(1, Math.min(Number(limit) || 200, 2000)));
    const values = recent.map((row) => row.bpm);
    return {
      samples: recent,
      // 官方 SDK 一次查询不区分静息心率，这里留空并在 headline 里体现
      resting: [],
      stats: values.length
        ? { count: values.length, min: Math.min(...values), max: Math.max(...values), avg: Math.round(values.reduce((a, b) => a + b, 0) / values.length) }
        : null,
    };
  }

  async getSleep(startDate, endDate) {
    const data = await this.#get('/sleep', { start: startDate, end: endDate });
    return (Array.isArray(data.sessions) ? data.sessions : [])
      .map((row) => ({
        date: String(row.date),
        fell_asleep_at: String(row.fell_asleep_at || ''),
        woke_up_at: String(row.woke_up_at || ''),
        duration_min: Number(row.duration_min || 0),
        asleep_min: Number(row.asleep_min || 0),
        awake_min: Number(row.awake_min || 0),
        stages: null,
      }))
      .sort((a, b) => (a.fell_asleep_at < b.fell_asleep_at ? -1 : 1));
  }

  async getWorkouts() {
    // 桥协议暂未提供运动记录端点（HealthKit 的运动记录走 SportRecordsController，需要另开接口）
    return [];
  }

  async getDailySummary(startDate, endDate) {
    const [activity, hr, sleep] = await Promise.all([
      this.getDailyActivity(startDate, endDate),
      this.getHeartRate(startDate, endDate, 2000),
      this.getSleep(startDate, endDate),
    ]);
    const byDate = new Map();
    for (const row of activity) {
      byDate.set(row.date, { date: row.date, steps: row.steps, distance_km: row.distance_km, active_kcal: row.active_kcal, resting_bpm: null, sleep_min: null, sleep_awake_min: null });
    }
    for (const session of sleep) {
      if (!byDate.has(session.date)) {
        byDate.set(session.date, { date: session.date, steps: 0, distance_km: 0, active_kcal: 0, resting_bpm: null, sleep_min: null, sleep_awake_min: null });
      }
      const row = byDate.get(session.date);
      row.sleep_min = (row.sleep_min ?? 0) + session.asleep_min;
      row.sleep_awake_min = (row.sleep_awake_min ?? 0) + session.awake_min;
    }
    return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  }
}
