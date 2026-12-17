# M1 网络边界：主机、重定向、大小、超时

**采集日期**：2026-12-02
**对应验收**：AC-SEC-04（T-5）
**复现**：`node --test packages/cost-router/test/scrape-fetch.test.js`
**结论**：四条判据逐条可验；修掉两处实现缺陷

## 1. 修掉的两处缺陷

### 1.1 大小上限与参数表不一致

`MAX_HTML_BYTES` 原本是 `512 * 1024`（512 KiB），而 P-13 规定的上限更大。
`check-docs.py` 的参数单点检查只查文档正文有没有手写默认值，查不到代码里的常量。

已改为按 P-13 取值（`1_048_576`）并导出，供测试与文档对账。

### 1.2 大小检查在读取之后

```js
const text = await res.text()          // ← 先把整个响应读进内存
if (text.length > MAX_HTML_BYTES) …    // ← 再检查
```

这意味着恶意端点发一个 1 GB 响应就能把进程拖死，**上限形同虚设**。
T-5 关心的是「配置被改成指向攻击者站点」，而攻击者站点最省事的攻击就是发超大响应。

改为三层拦截：

| 层 | 手段 | 触发条件 |
|---|---|---|
| 1 | 读 `content-length` 头 | 有声明且已超限 → 不碰 body |
| 2 | 流式读取累计计数 | 读到超限立即 `reader.cancel()` |
| 3 | 无 `body` 时整体读后检查 | 极简 mock / 非流式响应 |

第 3 层是退路：无法提前中止，至少保证结果不会被当成合法。

## 2. 四条判据的对应

| 判据（07） | 实现 | 测试 |
|---|---|---|
| 非白名单主机 → 拒绝 | `allowedHosts` 非空时校验 `hostname` | `主机不在白名单时拒绝` |
| 非 https → 拒绝 | `parsed.protocol !== 'https:'` | `非 https 直接拒绝` |
| 跨主机重定向 → 拒绝 | `redirect: 'manual'` + 自己比对 hostname | `跨主机重定向被拒绝，且报告目标主机` |
| 超限响应 → 拒绝 | 三层拦截（见上） | 三条：声明超限、流式超限、恰好等于上限 |

补了两条容易被忽略的：

- **同主机重定向也不自动跟随**：返回 `SCRAPE_REDIRECT` 交给调用方决定。
  自动跟随会让「最终落到哪台机器」变得不可枚举，等于把白名单开了个洞。
- **调用方取消不误报成超时**：用 `AbortSignal.any` 合并外部 signal 与内部超时，
  但捕获时按「是谁触发的」区分 `SCRAPE_TIMEOUT` 与 `SCRAPE_UNREACHABLE`。

## 3. 超时的实现

```js
const timeout = new AbortController()
const timer = setTimeout(() => timeout.abort(), timeoutMs)
const combined = signal == null ? timeout.signal : AbortSignal.any([signal, timeout.signal])
```

`AbortSignal.any` 需要 Node 20+；本项目 `engines` 与 CI 都是 Node 22，可用。

`timeoutMs` 可注入，默认取 P-12 的 30 秒。测试用 20ms 验证，不必等真超时。

## 4. 覆盖

`scrape-fetch.test.js` 36 项（本项新增 9 项）：

| 组 | 内容 |
|---|---|
| 协议与主机 | 非 https、非法 URL、不在白名单 |
| 重定向 | 跨主机拒绝并报目标、同主机不跟随、白名单内跨主机仍不跟随 |
| 大小 | 声明超限不读 body、流式超限立即停（断言拉取次数 ≤ 3）、恰好等于上限通过 |
| 超时与错误 | 超时码独立、调用方取消不算超时、HTTP 4xx/5xx 原样报 |

## 5. 尚未覆盖

| 项 | 说明 |
|---|---|
| 真实网络 | 全部用注入的 `fetchImpl`；没有对真实站点发过请求（也刻意不做） |
| ETag / 304 | R-7 的增量刷新未实现 |
| 退避（P-14） | 失败重试策略未实现 |
| 密钥携带 | 当前抓取公开页、不带凭据；接入鉴权源时才需要验「重定向不携带密钥」 |
| 大响应下的实际内存占用 | 只验了「不再继续读」，没有测峰值 RSS |
