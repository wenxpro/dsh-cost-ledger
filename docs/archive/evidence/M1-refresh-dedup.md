# M1 刷新：单飞与 hash 去重

**采集日期**：2026-12-02
**对应验收**：AC-FUNC-07
**复现**：`node --test packages/cost-router/test/scrape.test.js`
**结论**：两条判据都可在本地验；顺带修掉一处「生成的快照过不了自己 schema」的缺陷

## 1. 两条判据

| 判据 | 落点 | 验证方式 |
|---|---|---|
| 并发刷新只产生一次网络请求 | `refreshFromUrl` 用 `singleFlight` 包装 | 并发三次断言实际执行一次 |
| `hash` 相同不产生新版本 | `snapshotFromScraped` 计算并比对 `hash` | 内容不变 → id/fetchedAt 沿用；内容变 → `vN+1` |

## 2. 修掉一处真实缺陷：生成的快照过不了 schema

`snapshotFromScraped` 原本产出：

```js
{ id: 'v1', formatVersion: 2, unit: 'per-token', rules, entries }
```

而 `PriceSnapshot` 要求 **`hash`、`source`、`base`** 三个字段。也就是说
**每次刷新生成的快照都不可能通过校验**——只是没有任何测试拿它过 schema，
所以一直没暴露。

这是「测试只验返回值的一部分」的典型：`scrape.test.js` 有 30 项，
全都是断言 `ok` / `rules` / `rejected`，从没调用过 `PriceSnapshot.parse()`。

修法：

- `hash`：对**计价相关内容**取 sha256（见 §3）；
- `source`：记来源 URL（价必须可审计，04 §6 / T-5）；
- `base`：缺省 `{}`。

并补一条测试，直接 `PriceSnapshot.parse(r.snapshot)`。

## 3. hash 的口径

只对**计价相关**的内容取哈希：模型名、单价、条件、倍率。

**不含** `fetchedAt`、`id`、`url`——那些变了不代表价格变了。
把它们算进去会让「同一个价每次抓取都像新的」，去重就失效了。

两条额外保证：

| 情况 | 处理 |
|---|---|
| 抓取顺序变了 | 按模型名排序后再哈希，顺序不影响结果 |
| 对象 key 顺序变了 | 递归按 key 排序（`canonicalize`），保证同一份内容得到同一个字符串 |

实测：

```
a: v1 2026-12-01T00:00:00Z | unchanged: false
b: v1 2026-12-01T00:00:00Z | unchanged: true     ← 内容没变，沿用 v1 与旧时间
c: v2 2026-12-03T00:00:00Z | unchanged: false    ← 单价变了，升到 v2
```

## 4. 版本号递增

`vN` → `v(N+1)`，无法解析时退回 `v1`。版本号由调用方按已有快照推导，
不在这里查存储——`snapshotFromScraped` 保持纯函数。

## 5. 单飞的边界

`singleFlight` 是通用的（回填与刷新共用），语义：

- 并发调用返回**同一个 Promise**，拿到同一结果；
- 完成后释放，下次调用是新的一轮（不是永久锁）；
- 抛错时同样释放，不会卡住后续调用。

刷新路径的单飞覆盖整个 `refreshFromUrl`，包括「缓存仍新鲜」的早退分支——
两个并发的 `/cost refresh` 若都走到网络，缓存判断也会算两次。

## 6. 覆盖

`scrape.test.js` 38 项（本项新增 8 项）：

| 组 | 内容 |
|---|---|
| schema | 生成的快照过 `PriceSnapshot`；`source.url` 记录来源 |
| hash 去重 | 相同内容沿用 id + fetchedAt；不同内容升版本；不受时间/URL/顺序影响；对单价敏感 |
| 单飞 | 并发三次只执行一次；结束后可再跑 |

## 7. 尚未覆盖

| 项 | 说明 |
|---|---|
| 真实联网刷新 | 需要真实定价页与宿主 `llm` 服务；本项只验逻辑层 |
| 「只产生一次**网络**请求」的强断言 | 单飞保证函数只执行一次，因此网络请求也只发一次；但没有在网络层打桩计数 |
| 单飞跨 provider | 当前单飞是全局的：对 provider A 的刷新会挡住 provider B 的并发刷新。低频人工动作可接受，但不够精细 |
