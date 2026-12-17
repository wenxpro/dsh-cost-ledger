# M1 行级缺口：LedgerGap 与 lostCount 一致性

**采集日期**：2026-12-02
**对应验收**：AC-DATA-13
**复现**：`node --test packages/cost-router/test/gaps.test.js packages/cost-router/test/plugin.test.js`
**结论**：溢出与放弃写入都留痕；`lostCount` 累计等于实际丢的行数

## 1. 为什么需要单独的缺口记录

`provenance` 只能标注**已经写进账本的行**（04-DATA §4 规则 11）。
「本该有一行却没写成」是另一种事实，它没有行可以附着：

| 情形 | `provenance` 能表达吗 |
|---|---|
| 单价缺失 → `cost = null` | 能（`cost: {from:'unavailable'}`） |
| 队列溢出丢了一行 | **不能**，那一行不在账本里 |
| 关闭时最后一次写入失败 | **不能** |

没有 `LedgerGap` 时，KPI-1 的差额无法解释——覆盖率看起来正常，但少了一批行。

## 2. 实现

新增 `src/ledger/gaps.js`：

| 函数 | 职责 |
|---|---|
| `makeLedgerGap(kind, {rows, lostCount, at})` | 从被丢行构造缺口；没有可用时间时返回 `null`（不编造窗口） |
| `auditEntryOf(gap)` | 缺口 → `AuditEntry`（`kind: 'ledger-gap'`，缺口本体放 `detail.gap`） |
| `appendAudit(domain, entries)` | 按 `YYYYMM` 合并进月桶 |
| `createGapRecorder(...)` | 记录器：计数 + 异步写 audit，写失败只告警 |

接入点两处（`src/index.js`）：

1. `createQueue({ onOverflow })` → 每丢一行记一条，`lostCount = 1`；
2. `ctx.effect` 的 dispose → `queue.close()` 之后取 `queue.abandoned()`，
   残留行按 `write-failed` 记一条（`lostCount = 残留行数`）。

## 3. 一处必须说清的取舍

**flush 失败本身不算缺口。**

队列在写入失败时会把整批退回 `pending` 并重试（`queue.js` 的既有行为）。
此刻行没有丢，若记一条 `lostCount` 缺口，KPI-1 的差额会被重复计算。
只有「关闭时最后一次 flush 仍失败」才是真的放弃。

为此给队列加了 `abandoned()`：返回关闭后仍留在 `pending` 里的原始行。
不能提前取——`close()` 的 Promise resolve 前，失败的行还没退回队列。

## 4. 顺带修掉的两处漂移

| 漂移 | 处理 |
|---|---|
| 04-DATA 说 `audit` 表键是 `YYYYMM` 月桶，`specs.js` 却是 `domainTable(AuditEntry)`（一键一条） | 新增 `AuditBucket { month, entries[] }`，与 `HourBucket` 同构；`audit` 表改用它 |
| 文档的 `AuditEntry` 有 `reason`、没有 `ledger-gap`；`specs.js` 正好相反 | 两者统一：保留 `reason: string`（必填）与 `ledger-gap` kind |

第一处不是可选的样式问题：一键一条时，一个月会有上万条记录，
且 `put` 是整条替换——单条追加没有额外成本，但读取要遍历一整月。

## 5. 测试

`gaps.test.js` 18 项 + `plugin.test.js` 中 4 项联动：

| 组 | 内容 |
|---|---|
| 月桶键 | `YYYYMM`（UTC）、非法时间返回 `null` |
| 缺口形状 | 过 `LedgerGap` schema；`lostCount` 默认等于行数；窗口取最早/最晚；无可用时间返回 `null`；`affectedBuckets` 去重排序 |
| 审计条目 | 带 `reason` 与 `detail.gap`；过 `AuditBucket` schema |
| 月桶追加 | 同桶累加、跨月分桶、**按 `at` 而非 `window` 归组** |
| 记录器 | `getDomain()` 现取（domain 异步打开）；写失败不抛只计数 |
| 队列联动 | 推 6 条、上限 3 → `dropped = 3` 且 `lostCount = 3` |
| 插件联动 | `dryRun: false` 下溢出真的写进 `audit` 月桶；关闭时残留行记 `write-failed` |

关键断言（`lostCount` 与实际缺口一致）：

```
queue.stats.dropped === 3
recorder.stats.lostCount === 3
```

## 6. 宿主同款环境实测

脚本 `.spike/probe-gap.mjs`（临时探针，不入库）用真实宿主目录、`maxPending: 1`，
推 3 条 `assistant/message`：

```
queue.stats: {"pushed":3,"deduped":0,"dropped":2,"written":0,"failedBatches":0,"pending":1}
gaps.stats : {"gaps":2,"lostCount":2,"writeFailures":0}
```

三处数字互相印证：

| 来源 | 值 |
|---|---|
| `queue.stats.dropped` | 2 |
| `gaps.stats.lostCount` | 2 |
| `/cost status` 的缺口行 | `2 次 / 丢 2 行（最近一次 queue-overflow，…）` |

诊断文件（`.spike/gap-diag.jsonl`）同步产出：

```json
{"kind":"ledger-gap","code":"queue-overflow","lostCount":1,"window":{"from":"2026-12-02T18:29:25.919Z","to":"2026-12-02T18:29:25.919Z"}}
```

注意 `window.from === window.to`：单行被丢时如实记录一个瞬时，没有为了「好看」扩成一分钟区间。

## 7. 尚未覆盖

| 项 | 说明 |
|---|---|
| `crash` 类缺口 | 需要「上次未正常退出」的检测，属于启动恢复，尚未实现 |
| `backfill-skipped` | 回填（AC-DATA-10）未做，缺口类型先留 |
| 真实 storage 后端 | 仍用假 domain；与 AC-COMPAT-01 同一个缺口 |
| 缺口清理 | 与 audit 保留期限（`auditDays`）一起做，尚未实现 |
