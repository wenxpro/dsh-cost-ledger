# M1 刷新失败：保留旧快照并标 stale

**采集日期**：2026-12-02
**对应验收**：AC-FUNC-08
**复现**：`node --test packages/cost-router/test/pointer.test.js`
**结论**：失败时 `latestId` 不变、指针带 `stale`、`stale` 不阻止计价

## 1. 此前指针从未被写过

`SnapshotPointer` 的 schema 一直在（04-DATA §3），`stale` 字段也定义了，
但**没有任何代码写过 `snapshots` 表**——它是个纯声明。

这意味着 AC-FUNC-08 的判据「指针标 `stale`」此前根本无从谈起：
没有指针，就没有可标的东西。

## 2. 三条判据的落点

| 判据 | 实现 | 测试 |
|---|---|---|
| 刷新失败保留旧快照 | `pointerAfterFailure()` **不修改 `latestId`** | `失败时保留旧 latestId` |
| 指针标 `stale` | 写入 `{at, reason, code}` 三元组 | 同上 + schema 校验 |
| 路由不变 | M1 只读阶段恒成立（从不改选择） | `lifecycle.test.js` 的静态扫描 |

## 3. 关键取舍：`latestId` 绝不能清空

失败时最直觉的写法是「把指针置空，表示没拉到价」。这是错的：

- 账本行的 `pricing.snapshotRef` 已经固化了 `vN`（写入时定稿）；
- 把指针清空，历史行指向的快照就「不存在」了，两者不一致；
- 而旧快照本身**仍然有效**——它描述的价没有变，只是可能过时。

所以失败只加 `stale`，不动 `latestId` / `fetchedAt`。旧值恰恰是此刻最有用的信息：
「上次成功是什么时候」。

## 4. `stale` 不阻止计价

```js
isUsable(stalePointer) === true
```

用旧价记账总比不记好。指针上的 `stale` 是**告知**，不是**拒绝服务**：

- `/cost status` 多一行「过期  p（SCRAPE_HTTP_ERROR）」；
- 诊断里写一条 `{"kind":"pointer","stale":"..."}`；
- 计价照常走旧快照。

## 5. 冷启动 ≠ 刷新失败

这两个状态容易混，但语义不同：

| 状态 | 指针 | `emptySnapshotPolicy` |
|---|---|---|
| 从未成功过 | `latestId: null` | `no-snapshot` |
| 有过成功、这次失败 | `latestId: v3` + `stale` | `keep-previous` |

第一种是**正常的冷启动**（插件刚装上），第二种才是故障。
把它俩混为一谈会让冷启动看起来像坏了。

## 6. 成功一次就清除 `stale`

`pointerAfterSuccess()` 构造的指针**不带 `stale` 键**。
留着会让「现在到底新不新」永远没有答案——用户看到一条三周前的 stale 标记，
以为价一直是旧的。

## 7. 接入点

`refreshFromUrl` 的三个失败分支各自调 `recordRefreshFailure()`：

| 分支 | 错误码 |
|---|---|
| 抓取失败（网络/401/超限/超时） | `SCRAPE_*` |
| 模型抽取失败 | `SCRAPE_MODEL_FAILED` / `SCRAPE_NO_LLM` 等 |
| 机械校验不通过 | `SCRAPE_REJECTED` 等 |

成功分支调 `recordRefreshSuccess()`，并返回里说明是「内容未变，沿用 vN」
还是「新版本 vN+1」（与 AC-FUNC-07 的 hash 去重接上）。

domain 可用时同步写 `snapshots` 表；dryRun 时只进内存与诊断。

## 8. 覆盖

`pointer.test.js` 14 项 + `commands.test.js` 2 项：

| 组 | 内容 |
|---|---|
| 键 | `(accountId, provider)` 三元组作用域 |
| 成功 | 带 latestId/fetchedAt、过 schema、清除 stale、etag 覆盖与沿用、内容未变只更新 fetchedAt |
| 失败 | 保留 latestId/fetchedAt、从未成功时为 null、连续失败只留最近一次、不动 etag |
| 可用性 | stale 仍可用；null 与无 latestId 不可用 |
| 展示 | `describePointer` 三种状态可读 |
| 时序 | 失败前后 latestId 一致；失败后再成功会清 stale 并升版本 |
| status | 有 stale 时报出 provider 与错误码；无 stale 不虚报 |

## 9. 尚未覆盖

| 项 | 说明 |
|---|---|
| 真实断网 / 401 | 用注入的 `fetchImpl` 模拟，没有真实网络故障 |
| 指针的持久化往返 | 写了 `snapshots` 表，但没有「重启后从表里读回指针」的测试 |
| ETag / 304 增量 | R-7 的条件请求未实现；指针上有 `etag` 字段但没人填 |
