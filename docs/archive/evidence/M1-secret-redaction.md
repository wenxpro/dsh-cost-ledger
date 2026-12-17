# M1 密钥脱敏：所有出口统一打码

**采集日期**：2026-12-02
**对应验收**：AC-SEC-01（T-1）
**复现**：`node --test packages/cost-router/test/redact.test.js`
**结论**：八种密钥形状在日志与诊断出口被打码；源码里无硬编码密钥

## 1. 为什么在出口而不是在每个调用点

插件里会往外写东西的地方有十几处：catalog 读取失败、价缓存不可用、接缝缺失、
缺口告警、domain 打开失败、封存失败、审计写入失败……逐处调 `redact()`，
**必然会漏一处**，而且新增代码时还得记得加。

错误信息本身来自任意层（宿主、`fetch`、`fs`），字段名不可控。
所以只能在最后一道关口按**形状**兜底：

```
log.info/warn/error → redactSecrets(String(msg)) → ctx.logger
diagWrite(rec)      → redactDeep(rec)            → diagnostics 文件
```

`/cost export` 另有独立的会话 id 脱敏（AC-COMPLIANCE-01），两者不重叠。

## 2. 识别的形状

| 形状 | 例子 | 前缀保留 |
|---|---|---|
| OpenAI / Anthropic / Command Code | `sk-proj-…`、`sk-ant-api03-…` | `sk-***` |
| Stripe | `sk_live_…` | `sk_***` |
| GitHub | `ghp_`、`gho_`、`ghs_`、`ghu_`、`github_pat_` | `ghp_***` |
| AWS access key id | `AKIA…`、`ASIA…` | `AKIA***` |
| Google API key | `AIza…` | `AIza***` |
| Slack | `xoxb-…`、`xoxp-…` | `xoxb-***` |
| 认证头 | `Authorization: Bearer …`、`x-api-key: …` | 头名保留 |
| 键值对 | `apiKey=`、`api_key:`、`"token": "…"`、`password=` | 键名保留 |

两部分：**前缀后缀至少 16 个 `[A-Za-z0-9_-]`** 才算密钥；
键值对的值至少 8 字符才算。这两个阈值是为了压住假阳性。

## 3. 假阳性是认真的

```
sk-learn is a library        → 不变
token: none                  → 不变
tokens: {input: 10}          → 不变
AKIA is a prefix, not a key  → 不变
```

`tokens` 不能被 `token` 规则吃掉（`\b` 边界 + 后面的 `:` 不匹配 `s:`），
这条在实现时踩过一次：最初的正则把 `tokens:` 也打了码。

## 4. 静态扫描

除了运行时抽检，测试还扫源码本身：

| 检查 | 做法 |
|---|---|
| 无硬编码密钥 | 用 8 个样本字符串扫 `src/**/*.js`，命中即失败 |
| 无形如完整密钥的字面量 | 正则匹配 `sk-…{16,}`、`ghp_…{16,}`、`AKIA…{16}` |

样本定义在 `redact.js` 里是**拼接**出来的（`'a'.repeat(40)`），
所以扫描不会命中自己——否则这个检查会永远失败。

## 5. 出口抽检

`redact.test.js` 的最后一组走真写入路径，把密钥塞进会触发日志的配置，
然后检查四条通道：

```js
for (const [channel, text] of [
  ['账本', ledgerText], ['审计', auditText], ['导出', exportText], ['诊断', diagText],
]) { … assert.equal(text.includes(secret), false) }
```

另外对 `logger.info/warn/error` 三个方法逐个断言收到的消息不含 `sk-`。

## 6. 真机同款环境实测

```
$ node .spike/probe-redact.mjs
日志条数: 1
日志含明文: false
日志样本: warn: [cost-router] catalog unreadable: ENOENT: no such file or directory, scandir '/nonexistent-sk-***'
诊断含明文: false
```

路径里塞了完整的 `sk-proj-…`，日志里只剩 `sk-***`。

## 7. 一处未覆盖的边界

启动诊断（`kind: "ready"`）在 `log` 建立之前就写了，它不经过脱敏。
该行只含快照数、规则数、命令数——没有用户可控字符串，因此暂时无风险；
但如果将来往里加字段，需要把它挪到 `log` 之后。

## 8. 尚未覆盖

| 项 | 说明 |
|---|---|
| `ctx.credentials` 的实际使用 | 当前没有任何代码解析凭据（抓取是公开页），接入联网鉴权源时再验 |
| 配置回显 | `/cost status` 不回显配置值；若将来加「显示当前配置」，需过同一脱敏 |
| 日志抽检的规模 | 只覆盖本插件写法；宿主自身的日志不在范围内 |
