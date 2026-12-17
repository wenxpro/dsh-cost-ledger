# M1 回填：幂等、可重复跑、报告自洽

**采集日期**：2026-12-02
**对应验收**：AC-DATA-10
**复现**：`node --test packages/cost-router/test/backfill.test.js`
**结论**：幂等与报告自洽可验；真机验证暴露并修掉两处宿主集成 bug

## 1. 实现要点

`src/ledger/backfill.js` 是纯逻辑，IO 全部注入（`readSession` / `write` / `existingKeys`）。
三条判据的落点：

| 判据 | 做法 |
|---|---|
| 幂等 | 与在线写入共用 `(sessionId, seq)`；启动时取一次已有键，批内新键自己加进集合 |
| 可重复跑 | 第二遍全部报 `skippedExisting`，行数不变 |
| 报告与实际一致 | 两条可证伪等式（见 §3） |

单飞用 `singleFlight()` 包一层：回填要读大量历史、写大量行，两个并发 run
除了重复劳动还会互相踩去重集合。

## 2. 不编造未知

历史日志里没有**当时的**配置，因此：

| 字段 | 值 | provenance |
|---|---|---|
| `role` | `'unknown'` | `{ from: 'inferred', by: 'backfill/no-session-metadata' }` |
| `lane` | `'unknown'` | 同上 |
| `poolState` | `null` | — |
| `source` | `'backfill'` | — |

缺 usage 的历史消息**不估算**：估算需要当时的 `tokenMeter` 语义，
用今天的分档去猜历史数据等于制造假精度。这类消息计入 `unattributable`。

## 3. 「报告数字与实际一致」怎么验

不是「看起来差不多」，而是两条等式：

```js
const classified = added + skippedExisting + skippedOther + unattributable
report.consistent = classified === messages && written === added
```

- 第一条保证**不重不漏**：每条消息恰好落进一个分类；
- 第二条保证 `added` 不是虚报：实际写成功的行数必须等于声称新增的行数。

测试里对分组、批量、错误三种路径都断言了 `consistent === true`。

## 4. 真机验证暴露的两处 bug

### 4.1 服务名写错：`ctx.storage.domain.open` 并不存在

接缝清单与 domain 打开都写成 `ctx.storage.domain.open`——看起来很自然，
真机里**没有这个路径**。实际服务名是 `ctx.storageDomain`
（`@deepseek-ai/dsh-storage-domain` 的 Context 扩展），`storage` 是另一个
hub 的名字，它不提供 `open()`。

**为什么所有测试都没发现**：每处测试都自己造假 ctx，假 ctx 就是按错误的路径造的。
这是「测试与实现共享同一个错误假设」的典型。

### 4.2 `optional` 挡不住读属性

原本把 `storage` 放进 `optional`，指望缺服务时仍能激活。
实测：cordis 里**任何不在 `inject` 列出的服务，读 `ctx.<name>` 都抛**
`cannot get property "X" without inject`，与是否 optional 无关。

因此 `inject` 改为 `['commands', 'storageDomain', 'sessionPersistence']`，
实际能力由**接缝探测**判定（R-9），而不是靠 optional。

### 4.3 卸载顺序：domain 比队列先关

真机日志：

```json
{"kind":"ledger-gap","code":"write-failed","lostCount":1, ...}
```

好端端的行被当成写失败丢了。原因是 `open()` 的回调里注册了
`ctx.effect(() => () => d.close())`，而队列的 dispose 注册得更晚——
cordis 按注册顺序执行，domain 先死，最后一次 flush 撞上已关闭的单元。

改为由**同一个** disposer 负责：先 `queue.close()` 刷出行，`finally` 里再关 domain。
修复后同一场景缺口数从 1 降到 0。

## 5. CLI 验证的边界

headless 模式下，宿主回答完任务就退出，**回填还没跑完**：

```
{"kind":"calling-backfill"}     ← 真机日志到此为止
```

这不是回填本身的问题，是 headless 的生命周期限制。要完整跑通需要在交互会话里
执行 `/cost backfill`（例如 `dsh --profile spike` 的 TUI）。

已确认能跑到的部分：

| 观测 | 结果 |
|---|---|
| `ctx.storageDomain` 就绪 | `{"hasStorageDomain":"object","sdKeys":["ctx","config","domains","reserved"]}` |
| `readColdSessionLog` 解析 | 从 `$DSH_HOME/profiles/node_modules` 解析成功 |
| 在线写入落盘 | `.spike/storage/cost_router/buckets/2026120217.json` 有真实行 |
| 缺口 | 修复顺序后为 0 |

## 6. 覆盖

`backfill.test.js` 18 项：

| 组 | 内容 |
|---|---|
| 单行转换 | `source=backfill`、role/lane 为 unknown + inferred、过 `LedgerEntry` schema、缺 usage 不估算 |
| 幂等 | 第一遍全写、第二遍全跳过、第三遍仍幂等、部分已存在只补缺失 |
| 报告自洽 | 分类不重不漏、`written === added`、无法归因单独计数 |
| 边界 | 非 `assistant/message` 不计入、单会话读失败不中断、空列表、批量分批、enrich |
| 单飞 | 并发复用、结束后可再跑、抛错不卡住 |

## 7. 尚未覆盖

| 项 | 说明 |
|---|---|
| 完整真机回填 | headless 会提前退出，需要交互会话 |
| 历史快照匹配 | 「用该事件时刻生效的快照计价」需要保留历史快照；当前只按最新快照计价 |
| 断点续跑 | 中断后重跑靠幂等自然续上，但没有进度记录 |
