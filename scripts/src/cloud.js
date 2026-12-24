// 小米运动健康云（hlth.io.mi.com）客户端。
// 流程：account.xiaomi.com 用 userId/passToken 换 ssecurity + 会话 Cookie
//       → 每次请求把 JSON 表单加密签名 → 响应解密后取出 result。
import {
  decryptResponse,
  generateNonce,
  generateSignedNonce,
  serializeEncryptedForm,
} from './crypto.js';
import { regionBaseUrl } from './config.js';

export class XiaomiError extends Error {
  constructor(message, { code = 'xiaomi_error', detail = '' } = {}) {
    super(message);
    this.name = 'XiaomiError';
    this.code = code;
    this.detail = detail;
  }
}

const LOGIN_PREFIX = '&&&START&&&';
const MAX_PAGES = 300;
const MAX_RANGE_DAYS = 92;

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function toDateString(date) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

/** 把本地日历日（按固定时区偏移）换算成 unix 秒区间，闭区间。 */
export function dayWindow(dateStr, tzOffsetMinutes) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  if (!y || !m || !d) throw new XiaomiError(`日期格式不对: ${dateStr}`, { code: 'bad_date' });
  const startUtc = Date.UTC(y, m - 1, d) / 1000;
  const start = startUtc - tzOffsetMinutes * 60;
  return { start: Math.floor(start), end: Math.floor(start + 86399) };
}

export function rangeWindow(startDate, endDate, tzOffsetMinutes) {
  const from = dayWindow(startDate, tzOffsetMinutes).start;
  const to = dayWindow(endDate, tzOffsetMinutes).end;
  return { start: from, end: to };
}

export function daysBetween(startDate, endDate) {
  const a = Date.parse(`${startDate}T00:00:00Z`);
  const b = Date.parse(`${endDate}T00:00:00Z`);
  return Math.floor((b - a) / 86400000) + 1;
}

/** 按固定偏移把 unix 秒还原成本地日期字符串。 */
export function localDateString(unixSeconds, tzOffsetMinutes) {
  const shifted = (Number(unixSeconds) + tzOffsetMinutes * 60) * 1000;
  return new Date(shifted).toISOString().slice(0, 10);
}

export function localDateTimeString(unixSeconds, tzOffsetMinutes) {
  const shifted = (Number(unixSeconds) + tzOffsetMinutes * 60) * 1000;
  return new Date(shifted).toISOString().slice(0, 19).replace('T', ' ');
}

export function resolveRange(args = {}, tzOffsetMinutes = 480, today = new Date()) {
  const offsetMs = tzOffsetMinutes * 60 * 1000;
  const localToday = new Date(Date.now() + offsetMs).toISOString().slice(0, 10);
  void today;
  const date = args.date ? String(args.date) : null;
  const startDate = args.start_date ? String(args.start_date) : null;
  const endDate = args.end_date ? String(args.end_date) : null;
  const days = args.days != null ? Number(args.days) : null;

  let start;
  let end;
  if (date) {
    start = date;
    end = date;
  } else if (startDate || endDate) {
    end = endDate || startDate;
    start = startDate || endDate;
  } else if (Number.isFinite(days) && days > 0) {
    const endMs = Date.parse(`${localToday}T00:00:00Z`);
    const startMs = endMs - (Math.min(Math.floor(days), MAX_RANGE_DAYS) - 1) * 86400000;
    start = new Date(startMs).toISOString().slice(0, 10);
    end = localToday;
  } else {
    start = localToday;
    end = localToday;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    throw new XiaomiError('日期需要 YYYY-MM-DD 格式', { code: 'bad_date' });
  }
  if (start > end) [start, end] = [end, start];
  if (daysBetween(start, end) > MAX_RANGE_DAYS) {
    throw new XiaomiError(`区间最长 ${MAX_RANGE_DAYS} 天`, { code: 'range_too_long' });
  }
  return { startDate: start, endDate: end };
}

function parseValue(item) {
  const raw = item?.value;
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

export class XiaomiHealthClient {
  constructor(config) {
    this.config = config;
    this.baseUrl = config.healthBase || regionBaseUrl(config.region);
    this.cookies = '';
    this.ssecurity = null;
    this.loggedIn = false;
    this.selfUserId = '';
  }

  hasCredentials() {
    return Boolean(this.config.userId && this.config.passToken);
  }

  async #fetchJson(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      return await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: { 'User-Agent': this.config.userAgent, ...(options.headers || {}) },
      });
    } catch (err) {
      throw new XiaomiError(`请求失败: ${err.message}`, { code: 'network' });
    } finally {
      clearTimeout(timer);
    }
  }

  async login() {
    if (!this.hasCredentials()) {
      throw new XiaomiError('还没有配置小米账号凭证（userId / passToken）', { code: 'no_credentials' });
    }
    const url = `${this.config.accountBase}/pass/serviceLogin?_json=true&sid=miothealth`;
    const loginCookies = [`userId=${this.config.userId}`];
    if (this.config.cUserId) loginCookies.push(`cUserId=${this.config.cUserId}`);
    loginCookies.push(`passToken=${this.config.passToken}`);
    const response = await this.#fetchJson(url, {
      headers: { Cookie: loginCookies.join('; '), Accept: 'application/json' },
      redirect: 'manual',
    });
    const text = await response.text();
    if (!response.ok) {
      throw new XiaomiError(`小米账号登录失败: HTTP ${response.status}`, { code: 'login_http' });
    }
    const trimmed = text.trim();
    if (!trimmed.startsWith(LOGIN_PREFIX)) {
      throw new XiaomiError('小米账号登录返回格式异常（可能凭证已失效）', { code: 'login_format' });
    }
    let payload;
    try {
      payload = JSON.parse(trimmed.slice(LOGIN_PREFIX.length));
    } catch (err) {
      throw new XiaomiError(`登录响应解析失败: ${err.message}`, { code: 'login_parse' });
    }
    if (!payload.passToken || !payload.userId || !payload.ssecurity || !payload.location) {
      const code = payload.code ?? 'unknown';
      const desc = payload.desc || payload.description || '登录验证未通过';
      const hint = code === 70016
        ? '（70016 一般是 passToken 已失效，或缺少配对的 cUserId：请在同一浏览器会话里同时复制 cUserId 与 passToken）'
        : '';
      throw new XiaomiError(`小米账号登录被拒：${code} ${desc}${hint}`, {
        code: 'login_rejected',
        detail: `callback=${payload.callback ?? ''}`,
      });
    }
    this.ssecurity = Buffer.from(String(payload.ssecurity), 'base64');
    if (!this.ssecurity.length) {
      throw new XiaomiError('登录响应缺少 ssecurity', { code: 'login_credentials' });
    }
    this.config.passToken = String(payload.passToken);
    this.selfUserId = String(payload.userId);

    // location 通常是一次 302，Set-Cookie 里带 serviceToken；必须手动处理重定向才拿得到。
    const redirect = await this.#fetchJson(String(payload.location), {
      redirect: 'manual',
      headers: { Cookie: `userId=${this.selfUserId}; passToken=${this.config.passToken}` },
    });
    const setCookies = typeof redirect.headers.getSetCookie === 'function'
      ? redirect.headers.getSetCookie()
      : [redirect.headers.get('set-cookie')].filter(Boolean);
    const cookieParts = setCookies.map((value) => String(value).split(';', 1)[0]).filter(Boolean);
    if (!cookieParts.length) {
      throw new XiaomiError('登录未返回会话 Cookie（serviceToken 缺失）', { code: 'login_cookie' });
    }
    this.cookies = cookieParts.join('; ');
    this.loggedIn = true;
    return { userId: this.selfUserId };
  }

  async ensureLogin() {
    if (!this.loggedIn) await this.login();
  }

  async request(path, body, { retries = 1 } = {}) {
    await this.ensureLogin();
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const nonce = generateNonce();
      const signedNonce = generateSignedNonce(this.ssecurity, nonce);
      const form = serializeEncryptedForm('POST', path, body, this.ssecurity, nonce);
      const response = await this.#fetchJson(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          Cookie: this.cookies,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form,
      });
      const text = await response.text();
      if (!response.ok) {
        lastError = new XiaomiError(`小米健康云返回 HTTP ${response.status}`, {
          code: 'api_http',
          detail: text.slice(0, 200),
        });
        // 并发或频率过高时小米会回 401/429，退避一次通常就过
        if (attempt < retries && (response.status === 401 || response.status === 429 || response.status >= 500)) {
          await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
          continue;
        }
        throw lastError;
      }
      let decoded;
      try {
        decoded = decryptResponse(signedNonce, text);
      } catch (err) {
        throw new XiaomiError(`响应解密失败: ${err.message}`, { code: 'api_decrypt' });
      }
      if (decoded?.code !== 0) {
        throw new XiaomiError(`小米健康云业务错误: ${decoded?.message || decoded?.code}`, { code: 'api_code' });
      }
      return decoded.result ?? {};
    }
    throw lastError;
  }

  async fetchKey(key, startDate, endDate) {
    const { start, end } = rangeWindow(startDate, endDate, this.config.tzOffsetMinutes);
    const items = [];
    let nextKey = null;
    const seen = new Set();
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const payload = { start_time: start, end_time: end, key };
      if (nextKey) payload.next_key = nextKey;
      const result = await this.request('/app/v1/data/get_fitness_data_by_time', payload);
      const list = Array.isArray(result.data_list) ? result.data_list : [];
      items.push(...list);
      const cursor = result.next_key ? String(result.next_key) : '';
      if (!result.has_more || !cursor || seen.has(cursor)) break;
      seen.add(cursor);
      nextKey = cursor;
    }
    return items;
  }

  async fetchSportRecords(startDate, endDate) {
    const { start, end } = rangeWindow(startDate, endDate, this.config.tzOffsetMinutes);
    const records = [];
    let nextKey = '';
    const seen = new Set();
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const payload = {
        category: '',
        start_time: start,
        end_time: end,
        reverse: true,
        next_key: nextKey,
        limit: 20,
      };
      const result = await this.request('/app/v1/data/get_sport_records_by_time', payload);
      const list = Array.isArray(result.sport_records) ? result.sport_records : [];
      records.push(...list);
      const cursor = result.next_key ? String(result.next_key) : '';
      if (!result.has_more || !cursor || seen.has(cursor)) break;
      seen.add(cursor);
      nextKey = cursor;
    }
    return records;
  }

  // ---------- 归一化 ----------

  async getDailyActivity(startDate, endDate) {
    const tz = this.config.tzOffsetMinutes;
    const days = new Map();
    const bucket = (date) => {
      if (!days.has(date)) days.set(date, { date, steps: 0, distance_m: 0, active_kcal: 0 });
      return days.get(date);
    };
    const steps = await this.fetchKey('steps', startDate, endDate);
    for (const item of steps) {
      const value = parseValue(item);
      const date = localDateString(item.time ?? value.time ?? 0, tz);
      const row = bucket(date);
      row.steps += Math.round(Number(value.steps ?? 0) || 0);
      row.distance_m += Number(value.distance ?? 0) || 0;
      row.active_kcal += Number(value.calories ?? 0) || 0;
    }
    const calories = await this.fetchKey('calories', startDate, endDate);
    const kcalByDay = new Map();
    for (const item of calories) {
      const value = parseValue(item);
      const date = localDateString(item.time ?? value.time ?? 0, tz);
      kcalByDay.set(date, (kcalByDay.get(date) ?? 0) + (Number(value.calories ?? 0) || 0));
    }
    for (const [date, kcal] of kcalByDay) bucket(date).active_kcal = Math.round(kcal);
    return [...days.values()]
      .sort((a, b) => (a.date < b.date ? -1 : 1))
      .map((row) => ({
        ...row,
        steps: Math.round(row.steps),
        distance_km: Math.round((row.distance_m / 1000) * 100) / 100,
        active_kcal: Math.round(row.active_kcal),
      }));
  }

  async getHeartRate(startDate, endDate, limit = 200) {
    const tz = this.config.tzOffsetMinutes;
    const samples = await this.fetchKey('heart_rate', startDate, endDate);
    const resting = await this.fetchKey('resting_heart_rate', startDate, endDate);
    const points = samples
      .map((item) => {
        const value = parseValue(item);
        const bpm = Number(value.bpm ?? value.value ?? 0);
        if (!bpm) return null;
        return {
          at: localDateTimeString(item.time ?? value.time ?? 0, tz),
          bpm,
          kind: Number(value.type ?? 0) === 0 ? 'passive' : 'active',
        };
      })
      .filter(Boolean)
      .sort((a, b) => (a.at < b.at ? -1 : 1));
    const restingPoints = resting
      .map((item) => {
        const value = parseValue(item);
        const bpm = Number(value.bpm ?? 0);
        if (!bpm) return null;
        return { at: localDateTimeString(value.date_time ?? item.time ?? 0, tz), bpm, kind: 'resting' };
      })
      .filter(Boolean)
      .sort((a, b) => (a.at < b.at ? -1 : 1));
    const recent = points.slice(-Math.max(1, Math.min(Number(limit) || 200, 2000)));
    const values = [...recent.map((p) => p.bpm), ...restingPoints.map((p) => p.bpm)];
    return {
      samples: recent,
      resting: restingPoints,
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
    const tz = this.config.tzOffsetMinutes;
    const records = await this.fetchKey('sleep', startDate, endDate);
    // 字段语义（2026-11-25 用小米运动健康 App 的睡眠页对照确认）：
    //   duration              = 睡眠总时长（不含清醒，App 上的「8 小时 39 分」就是它）
    //   sleep_deep/light/rem_duration = 三个分期的分钟数
    //   sleep_awake_duration  = 清醒分钟数，清醒分钟不含在 duration 里，躺床 = duration + 清醒
    //   items[].state         = 2 深睡 / 3 浅睡 / 4 快速眼动 / 5 清醒，只在聚合字段缺失时才用
    const stageByState = { 2: 'deep', 3: 'light', 4: 'rem', 5: 'awake' };
    return records
      .map((item) => {
        const value = parseValue(item);
        const begin = Number(value.bedtime ?? value.device_bedtime ?? value.bed_timestamp ?? 0);
        const finish = Number(
          value.wake_up_time ?? value.device_wake_up_time ?? value.out_bed_timestamp ?? item.time ?? 0,
        );
        if (!begin || !finish) return null;

        const stages = { deep: 0, light: 0, rem: 0, awake: 0 };
        let hasAggregate = false;
        const takeStage = (name, raw) => {
          const minutes = Math.round(Number(raw ?? 0));
          if (Number.isFinite(minutes) && minutes > 0) {
            stages[name] = minutes;
            hasAggregate = true;
          }
        };
        takeStage('deep', value.sleep_deep_duration);
        takeStage('light', value.sleep_light_duration);
        takeStage('rem', value.sleep_rem_duration);
        takeStage('awake', value.sleep_awake_duration ?? value.awake_duration);

        if (!hasAggregate) {
          for (const segment of Array.isArray(value.items) ? value.items : []) {
            const minutes = Math.max(
              0,
              Math.round((Number(segment?.end_time ?? 0) - Number(segment?.start_time ?? 0)) / 60),
            );
            if (!minutes) continue;
            const name = stageByState[Number(segment?.state)] || 'light';
            stages[name] += minutes;
          }
        }

        const asleepMin = Math.round(Number(value.duration ?? 0)) || stages.deep + stages.light + stages.rem;
        const awakeMin = stages.awake;
        const inBedMin = asleepMin + awakeMin;
        return {
          date: localDateString(begin, tz),
          fell_asleep_at: localDateTimeString(begin, tz),
          woke_up_at: localDateTimeString(finish, tz),
          duration_min: asleepMin,
          asleep_min: asleepMin,
          awake_min: awakeMin,
          awake_count: value.awake_count == null ? null : Number(value.awake_count),
          in_bed_min: inBedMin,
          efficiency: inBedMin > 0 ? Math.round((asleepMin / inBedMin) * 100) : null,
          avg_bpm: value.avg_hr == null ? null : Math.round(Number(value.avg_hr)),
          min_bpm: value.min_hr == null ? null : Math.round(Number(value.min_hr)),
          max_bpm: value.max_hr == null ? null : Math.round(Number(value.max_hr)),
          breaths_per_min: value.avg_breath == null ? null : Math.round(Number(value.avg_breath)),
          stages,
        };
      })
      .filter(Boolean)
      .sort((a, b) => (a.fell_asleep_at < b.fell_asleep_at ? -1 : 1));
  }

  async getWorkouts(startDate, endDate) {
    const tz = this.config.tzOffsetMinutes;
    const records = await this.fetchSportRecords(startDate, endDate);
    return records
      .map((item) => {
        const value = parseValue(item);
        const begin = Number(value.start_time ?? item.time ?? 0);
        if (!begin) return null;
        const finish = Number(value.end_time ?? begin);
        return {
          date: localDateString(begin, tz),
          type: String(value.key ?? item.key ?? item.category ?? 'unknown'),
          started_at: localDateTimeString(begin, tz),
          duration_min: Math.round(Number(value.duration ?? Math.max(0, finish - begin)) / 60),
          distance_km: value.distance ? Math.round((Number(value.distance) / 1000) * 100) / 100 : null,
          calories_kcal: value.calories ? Math.round(Number(value.calories)) : null,
          avg_bpm: value.avg_hrm ? Math.round(Number(value.avg_hrm)) : null,
          max_bpm: value.max_hrm ? Math.round(Number(value.max_hrm)) : null,
        };
      })
      .filter(Boolean)
      .sort((a, b) => (a.started_at < b.started_at ? 1 : -1));
  }

  async getDailySummary(startDate, endDate) {
    // 串行：三类数据并发请求会被小米判成 auth err（实测 401），逐个取更稳
    const activity = await this.getDailyActivity(startDate, endDate);
    const hr = await this.getHeartRate(startDate, endDate, 1);
    const sleep = await this.getSleep(startDate, endDate);
    const emptyRow = (date) => ({
      date,
      steps: null,
      distance_km: null,
      active_kcal: null,
      resting_bpm: null,
      sleep_min: null,
      sleep_awake_min: null,
    });
    const byDate = new Map();
    for (const row of activity) byDate.set(row.date, { ...row, resting_bpm: null, sleep_min: null, sleep_awake_min: null });
    for (const point of hr.resting) {
      const date = point.at.slice(0, 10);
      if (!byDate.has(date)) byDate.set(date, emptyRow(date));
      byDate.get(date).resting_bpm = point.bpm;
    }
    for (const session of sleep) {
      if (!byDate.has(session.date)) byDate.set(session.date, emptyRow(session.date));
      const row = byDate.get(session.date);
      row.sleep_min = (row.sleep_min ?? 0) + session.asleep_min;
      row.sleep_awake_min = (row.sleep_awake_min ?? 0) + session.awake_min;
      row.sleep_stages = session.stages;
    }
    return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  }
}
