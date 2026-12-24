# 协议细节：登录与签名

全部基于实测。实现分别在 `scripts/src/cloud.js`（登录 + 请求）与 `scripts/src/crypto.js`（签名）。

## 1. 账号侧登录

```
GET https://account.xiaomi.com/pass/serviceLogin?_json=true&sid=miothealth
Headers:
  Accept: application/json
  Cookie: userId=<userId>; cUserId=<cUserId>; passToken=<passToken>
  redirect: manual
```

响应正文以固定前缀 `&&&START&&&` 开头，去掉前缀后才是 JSON。

成功（`code:0`）：

```json
{ "code": 0, "result": "ok", "desc": "成功",
  "ssecurity": "Ra3d...==", "psecurity": "...",
  "passToken": "V1:...", "userId": 1234567890,
  "location": "https://sts-hlth.io.mi.com/healthapp/sts?d=...&auth=..." }
```

失败：

```json
{ "code": 70016, "desc": "登录验证失败" }
```

失败响应里**没有 `ssecurity`、没有 `location`、也没有回写的 `passToken`**——所以 70016 不是"再试一次就好"，而是登录态真的无效了。

判定成功的四个字段缺一不可：`passToken`、`userId`、`ssecurity`、`location`。客户端会顺手用响应里的 `passToken` 覆盖内存里的旧值（小米会轮换）。

### 取 serviceToken

对 `location` 再发一次请求，`redirect: 'manual'`，Cookie 带 `userId` + 最新 `passToken`；从响应的 `Set-Cookie` 里取第一段（`serviceToken=...`）。这条 Cookie 串之后随每个健康接口请求带上。

`location` 是带一次性票据的长 URL，`d=` 与 `auth=` 两个参数都必须完整。被省略号截断时换不到 `serviceToken`，报 `login_cookie`。

### serviceToken ≠ passToken

| 用法 | 结果 |
| --- | --- |
| 直接把 `serviceToken` 发到 `hlth.io.mi.com` 健康接口 | `HTTP 401 {"code":0,"message":"auth err"}` |
| 把 `serviceToken` 当 `passToken` 提交 `serviceLogin` | `70016 登录验证失败`，且不签发 `ssecurity` |

`serviceToken` 是服务级票据，账号级登录态只有 `passToken`。

## 2. 健康接口请求

```
POST https://hlth.io.mi.com/app/v1/data/get_fitness_data_by_time
Content-Type: application/x-www-form-urlencoded
Cookie: <serviceToken 等>
```

区域：`cn` → `hlth.io.mi.com`；其它 → `https://<region>.hlth.io.mi.com`（`ru` / `de` / `i2` / `sg` / `us`）。

请求体参数：`start_time`、`end_time`（unix 秒，闭区间，按固定时区偏移换算本地日）、`key`（`steps` / `calories` / `heart_rate` / `resting_heart_rate` / `sleep`）、翻页时带 `next_key`。返回 `{ data_list: [...], has_more, next_key }`，最多翻 20 页。

运动记录走 `POST /app/v1/data/get_sport_records_by_time`，返回 `{ sport_records: [...], has_more }`。

## 3. 加密与签名

```js
nonce       = 8 字节随机 + UInt32BE(floor(Date.now()/1000/60))
signedNonce = sha256(ssecurity_bytes + nonce)              // 32 字节原始 digest
data        = JSON.stringify(payload)
rc4_hash__  = SHA1("POST&<path>&data=<data>&<signedNonce base64>")
body1       = { data: RC4(signedNonce, data), rc4_hash__: RC4(signedNonce, rc4_hash__) }   // base64
signature   = SHA1("POST&<path>&data=<body1.data>&rc4_hash__=<body1.rc4_hash__>&<signedNonce base64>")
form        = body1 + signature + _nonce=base64(nonce)
```

- `rc4_hash__` 签的是**只含 `data`** 的表单；`signature` 签的是**含 `rc4_hash__`** 的表单。两者混用会 401。
- RC4 的 KSA 之后要**丢弃前 1024 字节**密钥流再开始异或。
- `ssecurity` 是 base64 字符串，要先 `Buffer.from(..., 'base64')` 再参与 sha256。
- 响应体是 `base64(RC4(signedNonce, JSON))`，用**同一个** `signedNonce` 解。

自测 `scripts/test/run-tests.mjs` 里有一份独立复算，能验证签名一致；它也是"实现有没有写错"的快速判据。

## 4. 错误码对照

| 现象 | 含义 | 处理 |
| --- | --- | --- |
| `70016 登录验证失败` | `passToken` 失效，或缺少配对的 `cUserId` | 同一浏览器会话重新登录，三个 Cookie 一起复制 |
| `HTTP 401 {"message":"auth err"}` | 并发/频率过高，或 `ssecurity` 缺失 | 串行重发；仍有问题再查登录 |
| `HTTP 429` | 限频 | 退避 800ms 后重试一次 |
| `login_format` | 响应不是 `&&&START&&&` 结构 | 账号被风控或地址不对 |
| `login_cookie` | `location` 没换回 `Set-Cookie` | `location` 不完整或已过期 |
| `api_decrypt` | 响应解不开 | `signedNonce` 用错（每次请求要重新生成 nonce） |
| `10003 / 40001 / 50002` | 官方 HealthKit SDK 的错误码 | 与云端接口无关，见 troubleshooting |
