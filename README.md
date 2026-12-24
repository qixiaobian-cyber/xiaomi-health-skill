# 小米运动健康云端取数（xiaomi-health-skill）

> 把**小米运动健康 / Mi Fitness** 已经同步到云端的健康数据，读成一张能看的表或干净的 JSON。
> **一个技能包**：把压缩包丢给你的 AI，它自己装、自己查；零依赖，只读不写。

**作者：七大编（需求 / 实测 / 验收）· 苏婉 Swan（实现 / 校对）**
版本 1.1.3-fixed.1 · MIT License · 最后核对 2026-12-24

仓库地址：https://github.com/qixiaobian-cyber/xiaomi-health-skill

本仓库是 1.1.3 的修复版：修复长区间分页截断、缺失数据被显示为 `0`、日均统计口径，以及扫码轮询偶发连接超时。完整源码、命令行、MCP、参考文档和 18 项自测均已包含；修复版 ZIP 可从 [Releases](https://github.com/qixiaobian-cyber/xiaomi-health-skill/releases/latest) 下载。

---

## 它能做什么

| 数据 | 说明 |
| --- | --- |
| 步数 / 距离 / 活动千卡 | 按本地日累加（一天多条采样会合并） |
| 心率 | 采样点 + 当日 min / max / avg |
| 静息心率 | 每天一条，App 上「静息心率」就是它 |
| 睡眠 | 总时长、深睡 / 浅睡 / 快速眼动、清醒次数、入睡与起床时间、效率、睡眠期心率与呼吸 |
| 运动记录 | 类型、起止时间、时长、距离、卡路里、平均 / 最大心率 |

**怎么用**：把它当成技能交给你的 AI 助手——你说「我昨晚睡得怎么样」，它自己去跑命令、自己读数，不用你背命令。

---

## 一、装：最快的一条路

**把 `xiaomi-health-skill.zip` 直接发给你的 AI，说一句「装上」。** 它会自己解压、检查 node、跑自测、把技能登记好；唯一要你动手的是最后那一步扫码。

想让 AI 少问两句，可以顺手把这种情况说明白：

> 这是个技能包（含 SKILL.md），不是 MCP。装好后我问你睡眠、步数、心率，你自己去查。

`SKILL.md` 第十四节就是留给它看的「自己装」流程，第十五节是「装不上怎么自己修」——**它该自己排查，不该把日志甩回给你**。

### 手动装（想自己看清楚）

需要 **Node.js ≥ 18**，没有其他依赖。可以直接下载 Release ZIP，或克隆本仓库：

```bash
git clone https://github.com/qixiaobian-cyber/xiaomi-health-skill.git
cd xiaomi-health-skill/scripts
node -v                      # 要 ≥ 18
node test/run-tests.mjs      # 期望 18/18，先确认包完整
node cli.js help             # 查看全部命令
```

使用 ZIP 时先解压，再进入其中的 `scripts/` 目录执行相同命令。Windows 用户也可用 WinRAR、7-Zip 或系统自带功能解压，命令在 PowerShell / CMD 中执行。

### 放进客户端（都是「技能」的形态）

| 客户端 | 怎么放 |
| --- | --- |
| **RikkaHub** | 已实测：把 `SKILL.md` 交给助手（技能 / 提示注入都行），它能自己按说明书跑命令 |
| **Kelivo** | 设置 → 技能：导入含 `SKILL.md` 的文件夹，按助手启用 |
| **Chatbox** | 工作模式的 Skills 里登记这份 `SKILL.md`（它也有 MCP 入口，见第七节） |
| **Operit AI** | 扩展市场导入 Skill；它内置 Ubuntu 24.04 终端，`node cli.js ...` 直接能跑 |
| 其它（Cherry Studio / Cline / 自建 Agent 等） | 认 `SKILL.md` 的直接导入；只认提示词的，把正文挂成系统提示或知识文件 |

技能形式的妙处就在这儿：**不用配服务器、不用懂 MCP**，AI 自己判断什么时候该查睡眠、什么时候该查步数。

---

## 二、登录（唯一麻烦的一步）

小米没有开放这个接口，走的是 App 自己在用的账号态，所以需要你本人的登录凭证。**扫码**最省事：

```bash
node cli.js qr --out qr.png --session sess.json     # 出二维码，有效期 300 秒
node cli.js qr-wait --session sess.json             # 等你在手机上确认
```

用手机上的**小米商城 / 小米社区 / 小米账号**任一已登录小米账号的 App 扫码确认。凭证写入 `~/.config/xiaomi-health-mcp/config.json`（目录 700、文件 600）。

不想扫码也可以手填 Cookie：Kiwi Browser 登录 `account.xiaomi.com`，在开发者工具里**同一次会话**连续复制 `userId`、`cUserId`、`passToken`，然后

```bash
node cli.js setup --user-id <你的userId> --cuser-id <你的cUserId>   # passToken 从 stdin 输入，不回显
```

验证：

```bash
node cli.js doctor
```

```
区域: cn  时区偏移: 480 分钟
凭证: 已配置 userId=****2767
接口: 默认 hlth.io.mi.com
登录: OK（userId=****2767）
取数: 2026-11-25 步数记录 3953 步
结论: 链路可用。
```

---

## 三、取数

```bash
node cli.js report --days 7                       # 人可读的表（日常用这个）
node cli.js report --start 2026-11-18 --end 2026-11-24
node cli.js summary --days 7                      # 日汇总 JSON
node cli.js sleep --date 2026-11-25               # 单晚睡眠明细
node cli.js heart --days 7 --limit 500            # 心率采样 + 统计
node fetch-week.mjs 2026-11-18 2026-11-24         # 四类数据一次性整包
```

`report` 示例：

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

取数失败先看 `reference/troubleshooting.md`，绝大多数是这三类：

| 现象 | 真因 | 怎么办 |
| --- | --- | --- |
| `70016 登录验证失败` | `passToken` 失效 / 缺 `cUserId` | 重新扫码，别拿 `serviceToken` 顶 |
| `HTTP 401 {"message":"auth err"}` | 三类数据**并发**打过去 | 串行 `await`，客户端已自带一次退避重试 |
| 登录 OK 但没数据 | App 关了云同步 / 当天还没同步 | 设置里开同步并下拉一次 |

---

## 四、隐私与安全

- **只读**：这个包不会往小米写任何东西，不改数据、不改设置。
- **凭证不出本机**：只写 `~/.config/xiaomi-health-mcp/config.json`（600）或环境变量；输出一律经 `redact()`，`userId` 只露后 4 位。
- **不联网到第三方**：全部请求只去 `account.xiaomi.com`、`sts-hlth.io.mi.com`、`hlth.io.mi.com`。自测只打本地假服务器。
- **怀疑泄露**：去小米账号重新登录一次，旧 `passToken` 立刻作废。

交给 AI 跑的时候记住一条：**它不需要看你的 `passToken` 明文**——扫码落盘之后，它只读配置就行。

---

## 五、已验证范围（截至 2026-12-24）

- Node v18.19.1 与 v20.19.2：自测均为 18/18；`doctor`、`report`、`summary`、`sleep`、`heart`、`fetch-week.mjs` 真实出数。
- 修复版额外验证：最近 7 天步数 / 距离 / 活动千卡 / 静息心率 / 睡眠完整；90 天报表无分页截断；指定区间取数正常；ZIP 解压复测 18/18。
- 云端读数与手机 App 睡眠页逐项一致：总时长、深睡/浅睡/REM、清醒次数、效率、入睡/起床、睡眠心率、呼吸。
- 已知缺口：个别夜晚只有总时长、三期分期为 0（那晚没上报明细），不是解析错。
- 睡眠评分、睡眠动物、同龄占比**云端不下发**，只有 App 有——包里也不会编。
- 不同账号的区域（`cn` / `ru` / `de` / `i2` / `sg` / `us`）已内建，但**只实测过 `cn`**。

---

## 六、跑不起来？让 AI 自己检修

`SKILL.md` 第十五节写的就是标准流程——把那份文件交给 AI，它该自己照做，而不是把日志甩给你。

1. `node test/run-tests.mjs` 必须 **18/18**（不到＝包不完整，重新解压，别拿真账号试）
2. `node -v` 确认 ≥ 18
3. `node cli.js help` 确认入口能跑（`Cannot find module`＝没在 `scripts/` 里跑）
4. `node cli.js doctor`，按输出找**第一个**坏的环节
5. 按 `reference/troubleshooting.md` 对症处理
6. 改过代码的，回到第 1 条重跑自测再交付

**只有四件事非人不可**：扫码确认、登录或验证码、App 里开云同步、决定要不要继续查下去。
**三条红线**：不许为了「跑通」补零或编数据；不许把凭证写进日志和聊天；不许绕平台风控。

---

## 七、进阶：脚本与 MCP（不懂就别碰，不影响用）

命令行本身就能当脚本使；想批量出数，`node cli.js summary --days 30 --json` 之类的 JSON 输出喂给别处就行。

MCP 是把同一批命令包装成工具让客户端直调，需要一个能起本机子进程的环境。**大多数人用不上，技能那条路已经全能干。** 真要接：

```json
{
  "mcpServers": {
    "xiaomi-health": {
      "command": "node",
      "args": ["/绝对路径/xiaomi-health-skill/scripts/src/index.js"]
    }
  }
}
```

六个工具：`mi_connection_status`、`mi_daily_summary`、`mi_steps`、`mi_heart_rate`、`mi_sleep`、`mi_workouts`。没配凭证想先看输出：`XIAOMI_HEALTH_MOCK=1`。

---

## 八、免责

- 用的是小米运动健康 App 自己在用的**非官方接口**，小米改版就可能失效，届时需要重新抓协议。
- 数据仅供个人参考，**不构成任何医疗建议**。身体不舒服请看医生。
- 请只读取**你自己账号**的数据。

---

## 九、许可

MIT License © 2026 **七大编** & **苏婉 Swan**
可以自由使用、修改、分发，保留版权声明即可。
