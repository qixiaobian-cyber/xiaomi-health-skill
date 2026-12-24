# 字段映射（实测）

接口返回的每条记录形如 `{ time, zone_offset, value }`，`value` 是**字符串化的 JSON**，要二次 `JSON.parse`。`time` 是 unix 秒。

## 1. 睡眠 `key=sleep`

| 字段 | 含义 | 坑 |
| --- | --- | --- |
| `duration` | **睡眠总时长**（分钟，不含清醒） | 不是躺床时长 |
| `sleep_awake_duration`（旧字段 `awake_duration`） | 清醒分钟数 | 可能缺，缺了才用 `items[].state=5` 求和 |
| `sleep_deep_duration` | 深睡分钟 | 优先读它，别数 items |
| `sleep_light_duration` | 浅睡分钟 | 同上 |
| `sleep_rem_duration` | 快速眼动分钟 | 同上 |
| `awake_count` | 清醒次数 | App 上的「清醒 1 次」 |
| `bedtime` / `wake_up_time` | 入睡 / 起床，unix 秒 | 换算本地时间要加时区偏移 |
| `avg_hr` / `min_hr` / `max_hr` | 睡眠平均 / 最低 / 最高心率 | |
| `avg_breath` | 平均呼吸率 | |
| `items[]` | 分期明细 `{start_time, end_time, state}` | 只在聚合字段缺失时用 |

`state` 取值：**2 = 深睡，3 = 浅睡，4 = 快速眼动，5 = 清醒**。顺序不保证是深→浅→REM，按数组下标猜一定错。

派生计算：

```
躺床分钟 = duration + 清醒分钟
睡眠效率 = duration / 躺床分钟           // 519 / 538 ≈ 96%
```

### 对照示例（一次真实记录，数值已脱敏）

| 项 | 云端字段 | 值 |
| --- | --- | --- |
| 入睡 / 起床 | `bedtime` / `wake_up_time` | 03:06 → 12:04 |
| 睡眠总时长 | `duration` | 519 分钟（8 小时 39 分） |
| 躺床 | 519 + 19 | 538 分钟 |
| 深睡 | `sleep_deep_duration` | 166 分钟（32%） |
| 浅睡 | `sleep_light_duration` | 249 分钟（48%） |
| 快速眼动 | `sleep_rem_duration` | 104 分钟（20%） |
| 清醒 | `sleep_awake_duration` + `awake_count` | 19 分钟，1 次 |
| 效率 | 计算 | 96% |
| 睡眠评分 | **云端没有** | App 上才有，不下发 |
| 睡眠平均心率 / 呼吸 | `avg_hr` / `avg_breath` | 68 / 14 |

同一账号前一夜：06:14 → 12:29，`duration` 341、躺床 375、深睡 95、浅睡 143、REM 103、清醒 34（1 次）、效率 91%、`avg_hr` 67。
这组值和手机 App 睡眠页逐项对过，**完全一致**——先用它当回归基准，再怀疑别的。

### 曾经的错误做法

- 把 `duration` 当躺床 → 效率永远 100%，睡眠时长看起来比 App 长（519 被当成"躺床"，再减清醒得 500）。
- 用 `items` 的数组顺序推断分期 → 深睡读到 0，然后把 0 解释成"手表没上报"。真相是映射错：同晚 App 显示深睡 166 分钟，聚合字段里就是 166。
- **深睡为 0 先怀疑映射，再怀疑设备。**

## 2. 步数 / 活动 `key=steps`、`key=calories`

| 字段 | 含义 |
| --- | --- |
| `steps` | 该时段步数（一天多条，**要按本地日累加**） |
| `distance` | 米（除以 1000 取两位小数） |
| `calories` | 活动消耗 kcal（`calories` key 的日汇总优先级更高） |

一条记录只是一个采样片段，直接把第一条当全天步数是最常见的错。同一天可能有多条，`date` 由 `item.time + tzOffset` 决定。

## 3. 心率 `key=heart_rate`、`key=resting_heart_rate`

| 字段 | 含义 |
| --- | --- |
| `bpm` | 心率值 |
| `type` | `0` 被动采样，非 0 主动测量 |
| `date_time` | 静息心率的采样时间（unix 秒） |

静息心率**每天只有一条**（多在 08:00 前后），不要拿它当全天心率；全天的 `min/max/avg` 要用心率采样算。

## 4. 运动 `get_sport_records_by_time`

`sport_records[]` 里 `key` 是运动类型（`walking` 等），`value` 含 `start_time`、`end_time`、`duration`（秒）、`distance`（米）、`calories`、`avg_hrm`、`max_hrm`。`duration` 这一层是秒，和睡眠的分钟不是一回事。

## 5. 缺数据

接口对没有记录的日期返回空 `data_list`。**不补零**：某天没睡眠记录就写"无记录"，不要写 0 分钟；别把"没同步"说成"没睡"。
