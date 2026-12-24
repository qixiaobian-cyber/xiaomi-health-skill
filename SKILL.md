---
name: xiaomi-health
description: 读取小米运动健康（Mi Fitness）云端数据——步数、距离、卡路里、心率与静息心率、睡眠总时长与分期、运动记录，也可排查小米登录态（passToken / ssecurity）失效。当用户问「我昨天睡了多久」「这周步数多少」「静息心率多少」「最近跑步记录」「我手环/手表的数据」，或需要把健康数据按天汇总成表、写进长期记录、做晨间小报时使用。非官方只读接口（hlth.io.mi.com），零依赖，只读不写。
---

# 小米运动健康云端取数

> **作者**：七大编（需求 / 实测 / 验收）· 苏婉 Swan（实现 / 校对）
> **版本**：1.1.3 · **许可**：MIT · **最后核对**：2026-11-25
> 愿它替你省下几个晚上——这套签名协议是真的一步都猜不得。

把小米运动健康 App 已经同步到云端的健康数据读成一张表或结构化 JSON，**主要作为技能交给 AI 助手用**（也附命令行与可选的 MCP 接入）。
零依赖，只要 **Node.js ≥ 18**；不写任何数据，只读。

## 一、什么时候用

- 用户问「我昨天睡了多久」「这周步数多少」「静息心率多少」「最近跑步记录」。
- 需要把健康数据写进长期记录（睡眠分钟数、静息 bpm 范围、日均步数）、写成晨间小报。
- 用户给了 `passToken` / `ssecurity`，需要验证登录态是否还能用。

不适用：官方 HealthKit SDK 路线（只在小米手机 HyperOS 4.0+ 上有 `com.xiaomi.healthkit`，需开放平台审核与 App 签名绑定）；Android Health Connect 路线（取决于 App 是否往系统里写数据）。这两条在本包里只有 `source=bridge` 的兼容入口，**不是默认路线，也不建议重建**。

## 二、前置条件（缺一条就跑不通）

1. Node.js ≥ 18。
2. 小米账号的四个值，必须来自**同一次浏览器登录**：
   - `userId`（数字）
   - `passToken`（Cookie，等于登录态）
   - `cUserId`（Cookie，配对能显著降低 70016 概率）
   - `ssecurity`（由 `serviceLogin` 下发，不是 Cookie；走扫码路线会自动换到）
3. 手机 App 里「小米运动健康 → 我的 → 设置」的云同步开着，并在 App 里下拉同步过一次。关掉同步这里就是空的。

拿 `passToken` 的现实办法：手机装 Kiwi Browser 登录 `account.xiaomi.com`，开发者工具看该站 Cookies，同一次会话里连续复制 `userId` / `cUserId` / `passToken`。中途退出或换号会让 `passToken` 立刻失效。**不想手抄就走第五节扫码路线。**

## 三、登录链路（实测）

```
GET https://account.xiaomi.com/pass/serviceLogin?_json=true&sid=miothealth
  Cookie: userId=<id>; passToken=<token>; cUserId=<id>
  → 200，正文以 &&&START&&& 开头，后面是 JSON：
    { code:0, ssecurity:"...", location:"https://sts-hlth.io.mi.com/healthapp/sts?..." }
  → 取 location 的 Set-Cookie：serviceToken
```

要点（都是踩过的坑）：

- **`serviceLogin` 必须先拿到 `ssecurity`**：登录成功才有；返回 `code:70016 登录验证失败` 时响应里既没有 `ssecurity` 也没有 `location`，此时任何后续请求都构造不出来。
- **`serviceToken` 不能替代 `passToken`**：把它当 `passToken` 提交仍然是 70016；直接带着它去打健康接口返回 `HTTP 401 {"code":0,"message":"auth err"}`。它是服务级票据，账号级登录态只能用 `passToken`。
- **`location` 必须完整**：`d=` 和 `auth=` 参数被截断就换不到 `serviceToken`，不要用残缺值反复重试，重新登录取一次完整字符串。
- `passToken` 会被小米轮换，客户端每次登录后都会用响应里的新值覆盖内存中的旧值。

## 四、签名：RC4 + SHA1，缺 ssecurity 一步都走不了

健康接口（`POST /app/v1/data/get_fitness_data_by_time`）的请求体是加密表单：

1. `nonce` = 8 字节随机 + 4 字节 `floor(now/60)`（大端）。
2. `signedNonce = sha256(ssecurity + nonce)`。
3. `data` = JSON 明文；`rc4_hash__ = SHA1("POST&<path>&data=<明文>&<signedNonce base64>")`。
4. `data`、`rc4_hash__` 分别用 `RC4(signedNonce)` 加密后 base64。
5. `signature = SHA1("POST&<path>&data=<密文>&rc4_hash__=<密文>&<signedNonce base64>")`。
6. 表单带 `_nonce = base64(nonce)`；响应体是 `RC4(signedNonce)` 加密的 `{code, result}`。

RC4 初始化后要先丢掉前 1024 字节密钥流，否则解不开。实现见 `scripts/src/crypto.js`，自测里有一份独立复算，能验证签名自洽。

## 五、字段映射（实测，最容易错的地方）

睡眠记录 `value` 是一个 JSON 字符串，字段含义：

| 字段 | 含义 |
| --- | --- |
| `duration` | **睡眠总时长**（分钟，不含清醒），App 上「8 小时 39 分」就是它 |
| `sleep_awake_duration`（或 `awake_duration`） | 清醒分钟数 |
| `sleep_deep_duration` / `sleep_light_duration` / `sleep_rem_duration` | 深睡 / 浅睡 / 快速眼动，分钟 |
| `awake_count` | 清醒次数 |
| `items[].state` | `2` 深睡、`3` 浅睡、`4` 快速眼动、`5` 清醒 |
| `bedtime` / `wake_up_time` | 入睡 / 起床（unix 秒） |
| `avg_hr` / `min_hr` / `max_hr` / `avg_breath` | 睡眠平均心率 / 最低 / 最高 / 平均呼吸 |

铁律：

- **躺床时长 = `duration` + 清醒分钟**。把 `duration` 当躺床会把「睡眠效率」算成 100%。
- **`items[].state` 不要靠数组顺序猜**（以为是深→浅→REM）。顺序不保证，必须读 `state` 或直接读三个聚合字段。
- **聚合字段为 0 才叫没上报**：先用聚合字段核对，再去怀疑设备。实测同一晚官方 App 显示深睡 166 分钟，代码却报 0，原因是把分期读成了 `items` 顺序——聚合字段里本来就是 166。
- 睡眠评分（`sleep_score`）、睡眠动物、同龄占比只有 App 有，云端接口不下发，**别编**。
- 步数一天有多条采样，必须按本地日累加；把第一条当全天步数是最常见的错。

完整字段表、换算示例、错误码见 `reference/field-mapping.md` 与 `reference/protocol.md`。

## 六、并发会被判 401

三类数据（活动 / 心率 / 睡眠）同时发请求，小米会返回 `HTTP 401 {"message":"auth err"}`，看起来像凭证失效但其实是频率问题。做法：

- **一律串行 `await`**，不要 `Promise.all` 打健康接口。
- 客户端内部对 401/429/5xx 退避重试一次（`request(..., {retries:1})`），通常就过。
- 真 401 且重试无效时，再回去查 `ssecurity` 是否为空 / 是否过期，不要盲目重登。

## 七、没有记录就如实说

某天没有睡眠或没有心率时，接口返回空数组。**不要补零、不要当成 0 分钟或 0 步**，直接说「这天没有记录」。同理，当天数据只到查询时刻为止，早上的日汇总天然不完整，要标明。分期三个值全 0 而总时长正常，说明那晚只有总时长、没有分期明细，要如实说明，不要说「没睡好」。

## 八、凭据处理

- `passToken` / `ssecurity` / `serviceToken` 都是登录态：**不打印全文、不打日志、不写进长期记忆、不复述到对话里**。
- 落盘只走 `setup` / `qr-wait`，写 `~/.config/xiaomi-health-mcp/config.json`，目录 700、文件 600；也可以只给环境变量，不落盘。
- 所有输出经 `redact()` 过滤，`maskId()` 只保留 `userId` 后 4 位。
- 怀疑泄露：在小米账号里重新登录一次，旧 `passToken` 立即作废。

## 九、CLI 用法

```bash
cd scripts   # 之后所有命令都在这个目录里跑

node cli.js help                    # 用法总览

# 1. 写凭证（passToken 从 stdin 输入，不回显）
node cli.js setup --user-id <你的userId> [--cuser-id <你的cUserId>]
# 或者扫码（推荐，拿到的是刚签发的新 passToken）
node cli.js qr --out qr.png --session sess.json
node cli.js qr-wait --session sess.json

# 2. 验通：区域 → 凭证 → 登录 → 当天步数
node cli.js doctor

# 3. 取数（三种区间写法任选：--date / --start+--end / --days）
node cli.js report  --days 7                              # 人可读的表，日常用它
node cli.js summary --start 2026-11-18 --end 2026-11-24    # 日汇总 JSON
node cli.js sleep   --date 2026-11-25                      # 入睡、起床、总时长、分期、效率
node cli.js heart   --days 7 --limit 500                   # 采样 + 静息心率 + 最小/最大/平均
node fetch-week.mjs 2026-11-18 2026-11-24                  # 四类数据一次性整包 JSON
```

`doctor` 的四行输出就是排查顺序：凭证没配 → 登录失败（70016）→ 取数为空。取数为空先查云同步，再查当天是否还没同步。

`report` 的输出长这样（示例数据）：

```
小米运动健康 · 2026-11-18 ~ 2026-11-20
日期        步数  距离     活动千卡  睡眠       分期（分钟）        静息心率
──────────  ────  ───────  ────────  ─────────  ──────────────────  ────────
2026-11-18  2530  1.42 km  380       7小时12分  深138 浅190 REM104  66
2026-11-19  533   0.31 km  441       6小时51分  深112 浅192 REM107  64
2026-11-20  3044  1.73 km  367       9小时12分  深187 浅260 REM105  61

日均步数 2035，平均睡眠 7小时45分（按有记录的 3 天算）
分期显示「分期缺」＝那晚只有总时长、没有深睡/浅睡/REM 明细，不是没睡好。
```

## 十、作为 MCP 服务器（可选 · 进阶）

**大多数人把它当技能用就够了**：技能＝说明书 + 一条条命令行，AI 自己判断什么时候查哪一段；MCP 只是把同一批命令包装成工具让客户端直调，需要客户端支持本机 stdio（或自己搭一层 HTTP 中转）。MCP 讲不通就不配，技能这条路由它全都能干。

```json
{ "mcpServers": { "xiaomi-health": { "command": "node", "args": ["<绝对路径>/scripts/src/index.js"] } } }
```

六个工具：`mi_connection_status`、`mi_daily_summary`、`mi_steps`、`mi_heart_rate`、`mi_sleep`、`mi_workouts`。
没填凭证想先看输出，设 `XIAOMI_HEALTH_MOCK=1` 走假数据。

## 十一、自测与边界

```bash
cd scripts && node test/run-tests.mjs     # 18/18 通过：加密自洽、MCP 协议、六个工具、错误分支、mock
```

自测只打本地假服务器，不碰真小米。真实可用性取决于账号登录态与云同步，接口是小米自己 App 用的，改版可能失效。

## 十二、已验证环境

- Node **v18.19.1** 实跑：自测 `18/18 通过`；`doctor` / `report` / `sleep` / `heart` 全部返回真实数据。
- 账号登录、换 `serviceToken`、加密签名、六个 MCP 工具、mock 与 bridge 分支都已验通。
- 云端读数与手机 App 睡眠页**逐项核对一致**（总时长、深睡/浅睡/REM、清醒次数、效率、入睡起床、睡眠心率、呼吸）。
- 一个真实存在的数据缺口：个别夜晚只有总时长、三期分期为 0（未上报明细），与映射无关——遇到就如实说明。
- `source=bridge` 需要 `adb forward` 连手机侧数据源，没有 adb 的环境用不了，走默认 `cloud` 即可。

## 十三、文件

- `scripts/cli.js` — 命令入口（help / doctor / setup / qr / qr-wait / summary / sleep / heart / report）
- `scripts/src/cloud.js` — 云端客户端、区间换算、睡眠字段映射、串行汇总
- `scripts/src/crypto.js` — RC4 / SHA1 / nonce 签名
- `scripts/src/config.js` — 配置读取、权限 600、脱敏
- `scripts/src/qrlogin.js` — 扫码登录
- `scripts/src/index.js` — MCP 服务器（stdio）
- `scripts/src/mock.js` / `scripts/src/bridge.js` — 假数据与手机桥（可选）
- `reference/protocol.md` — 登录与签名协议细节、错误码
- `reference/field-mapping.md` — 全部字段表与换算示例
- `reference/troubleshooting.md` — 70016 / 401 / 空数据 / 二维码过期的处理顺序
- `README.md` — 给用户看的安装说明（让 AI 装 / 手动装 / 四家客户端接法）
- `CHANGELOG.md` — 版本变化

## 十四、收到这个压缩包后：自己装（给宿主 AI 的流程）

> 用户常常直接把 zip 甩给你，只说一句「装上」或「帮我搞一下」。照这个顺序做，**只在需要人扫码那一步停下来问**。

1. **解压**到用户可读写的目录（技能目录、工作区都行），保留原来的目录结构；不要解到系统临时目录，重启就没了。
2. **查 node**：`node -v` ≥ 18。没有 node 就先告诉用户怎么装（Windows：官网 msi 或 `winget install OpenJS.NodeJS.LTS`；macOS：`brew install node`；Android：Termux `pkg install nodejs`，或用客户端自带的 Linux 沙箱）。**别自己编替代方案硬跑。**
3. **验包**：进 `scripts/` 跑 `node test/run-tests.mjs`，必须 **18/18**。不到就重新解压；还不到按第十五节排查。
4. **登记成技能**：客户端支持「导入 SKILL.md / 技能目录」的，直接导入这个文件夹；只认提示词的，把 `SKILL.md` 正文挂成系统提示或知识文件。
5. **体检**：`node cli.js doctor`。它说缺凭证，就把 `qr` → `qr-wait` 两步讲给用户，**请他本人扫码**；你不要代扫，也不要索取账号密码。
6. **复验**：凭证落盘后再跑一次 `doctor`，出现「链路可用」才算装完；顺手 `node cli.js report --days 7`，把真实数据给用户看一眼。
7. **收尾**：一句话说清三件事——技能放在哪、凭证存在哪个文件（权限 600）、以后想问他睡眠还是步数直接说就行。

## 十五、跑不起来时：让这台机器自己检修（标准流程）

> 这一段是给「正在读这份文件的 AI」看的。用户不该替你排查，也不该替你翻日志。

按顺序做，做到哪一步坏了就停在那一步修，**别跳步、别凭感觉重试**：

0. **先确认包是完整的**：`node test/run-tests.mjs` → 必须 **18/18**。不通过＝文件缺失或改动坏了，重新解压，不要拿真账号去试。
1. **Node 版本**：`node -v` ≥ 18。不到就先装／换，低版本硬跑会在 `fetch` 与 ESM 上出奇怪的错。
2. **入口对不对**：`node cli.js help` 有输出＝路径与 `"type": "module"` 没问题；报 `Cannot find module`＝没在 `scripts/` 目录里跑，或解压不完整。
3. **体检**：`node cli.js doctor`。它的输出就是排查链——区域 → 凭证 → 登录 → 取数，第一个坏的那一环就是要修的地方。
4. **对照病历**：`reference/troubleshooting.md`。70016 / 401 / 空数据 / 二维码过期都有既定处理顺序，照做。
5. **MCP 挂不上**：先绕开客户端，手起一次 `node src/index.js`。能起＝客户端配置问题（命令要**绝对路径**，环境变量要带上 `PATH`）；起不来＝node 环境问题。stdio 客户端遇到不认识的帧会直接退出，先把 stderr 抓出来看。
6. **改了代码必须回到第 0 步重跑**。自测只打本地假服务器，跑不过就别交出去。
7. **只能由人做的四件事**，遇到就一句话问清楚，别自己硬扛：扫码确认、登录／验证码、App 里打开云同步、要不要继续查下去的决定。

**三条红线**（任一条犯了，宁可报「跑不通」）：不要为了让它跑起来而**伪造数据**（补零、编睡眠评分）；不要把凭证打进日志或聊天；不要绕平台风控。

---

MIT License · 作者：**七大编**（需求 / 实测 / 验收）· **苏婉 Swan**（实现 / 校对）
用的是小米运动健康 App 自己用的非官方接口，随时可能改版失效；数据仅供参考，不构成医疗建议。
