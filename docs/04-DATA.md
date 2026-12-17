---
status: Draft
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-02
review-by: 2026-12-31
---

# 04 · 数据

## 1. 所有权

按 [ADR-0013](08-adr/0013-architecture-simplification.md) 收敛后，所有持久化数据统一由 `ledger` 模块拥有和写入，不再拆 5 个 domain：

| 数据 | 所有者 / 写入者 | 读取者 |
|---|---|---|
| `PriceSnapshot`、`SnapshotPointer` | ledger（加载宿主目录 / 本地覆写 / 可选刷新） | router、surface |
| `LedgerEntry`（小时桶） | ledger（单写者队列写入、按需内存聚合、导出） | surface |
| `SessionProfile`（会话元数据） | ledger（命令 `/ledger label` 临时覆写；默认现场推断） | router、surface |
| `AuditEntry` | ledger（`router` 与 `ledger` 经统一入口追加） | router（切换统计）、surface |
| `Config` | DSH 宿主 / surface（表单） | 全部 |

账本、审计、快照都**只追加**：没有原地更新路径；唯一的“修改”是保留策略下的清理。`SnapshotPointer` 是**易变状态**，与不可变快照分开键位存放（[ADR-0002](08-adr/0002-immutable-price-snapshots.md)）。

## 2. 存储布局

走 DSH storage domain（`ctx.storage`，`kv` 操作组），**单一 domain `cost_ledger`（`layout: 'per-record'`）**，含 4 张表（[ADR-0013](08-adr/0013-architecture-simplification.md)）：

| domain | layout | 表 | 键 | 为什么 |
|---|---|---|---|---|
| `cost_ledger` | `per-record` | `buckets` | `YYYYMMDDHH`（UTC 小时） | 见 §4 规则 2；单文档会在每次追加时重写整个账本（[ADR-0009](08-adr/0009-ledger-hour-buckets.md)） |
| | | `snapshots` | `${accountId}:${provider}:v${n}` / `ptr:${accountId}:${provider}` | 快照不可变、指针易变，共用单表免去额外 domain；键含 provider（规则 11h） |
| | | `sessions` | `${sessionId}` | 持久化会话元数据（`SessionProfile`），替代易失内存 `RouteContext` |
| | | `audit` | `YYYYMM`（月桶） | 审计只追加，按月桶平衡文件数与单文件体积 |

> 原 5 domain 方案中的 `HourlyRollup`、`ReconcileBatch`、`SessionOutcome` 标为 `Deferred`；`PoolBalance`（余额扣减）已移除（见 [ADR-0013](08-adr/0013-architecture-simplification.md)）。单机个人数据量下，查询统计直接读 `buckets` 在内存按需聚合。

**并发**：宿主明确「单元不串行并发写，顺序由调用方保证」（`subsystems/storage.md:47`）。因此 `ledger` 维护**单写者队列**（§4 规则 2），其他调用方只入队、不直写。

## 3. Schema v1

> 类型定义以 `packages/cost-ledger/src/domain/specs.js` 为准（代码是单一事实源）；本节只保留字段语义与不变量。

**基本约定**：`SCHEMA_VERSION = 1`；金额用整数微单位（`micro`，1e-6），单位 `unit` 为开放命名空间（`usd`、`credits:<site>`、`points:<site>` 等）；`asUsdMicro` 仅在换算率已知时存在且为安全整数。

| 实体 | 关键字段 | 不变量 |
|---|---|---|
| `Route` | `provider`、`model`、`reasoningEffort?` | `provider + model` 唯一确定一条路线 |
| `Usage` | `tokens { input, output, cacheRead?, cacheWrite?, imageOutput? }`、`external?` | `input` 仅未缓存输入；`cacheWrite` 是本次新建量（不是累计）；`imageOutput` 是 `output` 子集；宿主不提供 `reasoning`；外部计量单位 `call/page/char/hour/image` 前缀 |
| `RateTable` / `RateRule` | `when` 条件、`rates`、`modifiers?` | 条件全满足才命中；**命中的规则全部相加**，不是取首个；同键冲突 `PRICING_RULE_CONFLICT` |
| `Money` | `unit`、`micro`、`asUsdMicro?` | 整数微单位，安全整数范围内 |
| `PriceApplication` | `snapshotRef`、`ruleId`、`rates`、`modifiers`、`effective` | 写入时固化；`effective` 是叠加倍率后的单价 |
| `PriceSnapshot` | `id`、`accountId`、`provider`、`fetchedAt`、`hash`、`source`、`rules` | **不可变**；按 `(accountId, provider, model)` 作用域查价（规则 11h） |
| `SnapshotPointer` | `accountId`、`provider`、`latestId`、`fetchedAt`、`etag?`、`stale?` | 唯一易变状态；失败只标 `stale` 不删 `latestId` |
| `LedgerEntry` | 见下 | 一行对应一个带 usage 的 `assistant/message`；写入时定稿；`baseline?` 固化影子基准血缘 |
| `SessionProfile` | `role?`、`highValue?`、`laneOverride?` | 按会话 id 存储；缺省由 `path`/预设推断 |
| `AuditEntry` | `id`、`at`、`kind`、`actor`、`sessionId?`、`from?`、`to?`、`reason`、`detail?` | 只追加，按月桶 `YYYYMM` |
| `LedgerGap` | `at`、`kind`、`lostCount`、`window`、`recoverable` | 记在 audit 域，表示「本该有却没写成」的行 |

**`LedgerEntry` 关键字段**

```ts
interface LedgerEntry {
  sessionId: string                // 与 seq 组成幂等键
  seq: number
  ts: string
  localDate: string                 // windows.tz 下的 YYYY-MM-DD（写入时定稿）
  role: 'design' | 'execute' | 'unknown'
  lane: 'preferred' | 'recommended' | 'unknown'
  route: Route
  accountId: string | null
  poolId: string | null             // 推断；对账可校验
  poolState: 'active' | 'expiring' | 'expired' | 'disabled' | null
  usage: Usage
  pricing: PriceApplication | null
  cost: Money | null                // 无价/缺规则为 null，不按 0 计
  shadowCost: Money | null          // 按基准路线当时价格算的反事实成本
  baseline?: { provider: string; model: string; candidateId?: string } // 写入时定稿；旧行缺省=未知
  source: 'live' | 'backfill'
  origin?: 'subagent'               // 以下归因字段只增可选，缺省归「未知」
  parentSession?: string
  delegationDepth?: number
  routeSource?: 'plugin' | 'host'   // 只有 plugin 算自动接管功劳
  candidateId?: string              // 统一偏好模型下按实际路线匹配的候选 id
  provenance?: Partial<Record<LedgerField, ValueProvenance>>
}
```

**`ValueProvenance` 五变体**（只登记偏离权威来源的字段；全部可信时省略整个对象）：

| `from` | 语义 | 对统计的影响 |
|---|---|---|
| `derived` | 确定性规则算出，精确 | 不阻断 |
| `estimated` | 启发式估算，带 `estimator` 与可选 `bound`；不可逆 | 阻断对应字段 |
| `substituted` | 替代值，带 `substitute` 与 `bias` | 不阻断（偏差有界） |
| `inferred` | 推断，仅局部影响 | 只阻断 `reconciliation` / `poolAttribution` |
| `unavailable` | 无值，带 `reason` 与 `recoverable` | 阻断对应字段 |

**`AuditEntry.kind`**：`switch`、`switch-failed`、`route-no-available`、`route-switch-failed`、`price-refresh`、`refresh`、`config-change`、`backfill`、`seam-missing`、`ledger-gap` 等；`actor` 为 `system` / `user`。

**`LedgerGap.kind`**：`queue-overflow` / `write-failed` / `crash` / `backfill-skipped`；`window {from,to}` 为丢失时间范围，`recoverable` 表示能否从日志重建。

## 4. 关键数据规则

1. **写入时定稿**：`localDate`（按 `windows.tz` 换算的本地日，**不得**直接对 UTC ISO 做 `slice(0, 10)`）、`role`、`lane`、`poolState`、`pricing`、`cost` 在写入时确定，查询不重算。`role`/`lane` 优先读持久化表 `sessions`，缺省由 `event.time` + `session.header.cwd` 现场确定性推导。命中的 `ruleId` 与生效倍率一并固化，价格表更新后历史行仍可还原。
2. **单写者队列**：`cost_ledger` 的 `buckets` 与 `audit` 走单写者 async 队列（宿主不串行化同一单元上的并发写）。队列须有容量上限，溢出时丢最旧、记 `LedgerGap` 并计数，绝不阻塞会话。
3. **小时桶**：`bucketGranularity`＝P-18。一小时一条记录，`entries` 为数组；按 [ADR-0013](08-adr/0013-architecture-simplification.md) 不再强制定时封存，回填与在线写入共用 `(sessionId, seq)` 幂等键直接落入对应小时桶。
4. **幂等键 `(sessionId, seq)`**：事件信封的 `seq`（`seq = log.length`）单调，重放与回填都不会重复。**不用** `messageId`（未核实其稳定性）。
5. **token 语义继承 `TokenUsage`**：`input` 是未缓存输入；计费输入 = `input + cacheRead + cacheWrite`；三者互斥不重复。实测确认 `total = input + output + cacheRead + cacheWrite`（727/727），宿主不提供 `reasoning`。`cacheWrite` 是**本次新建**的缓存量（不是累计大小），与 `input` 并列：`cacheRead(n+1) = cacheRead(n) + cacheWrite(n)` 在 15/16 相邻对上成立，且 `cw` 在链上下降过 10 次，累计假设不成立（[证据](archive/evidence/M1-schema-computation.md) §1）。
6. **整数微单位**：`Money.micro` 与 `asUsdMicro` 为整数（`1e-6`），只在展示层格式化；每次调用按 `usage × 单价 × 倍率 ÷ 1e6` 结算并四舍五入到微单位（[ADR-0011](08-adr/0011-integer-micro-units.md)）。金额单位不是 USD 时，`asUsdMicro` 只在换算率已知时写入。
7. **池归属是推断**：`poolId`/`accountId` 由 R-6 解析；对账为人工离线抽检（KPI-2，非门禁），不自动标 `unreconciled`，**不影响路由**（R-8）。
7a. **路由从 `message.source` 取，不从 `model/selection`**：实测 82 条消息只有 8 条 selection（仅在切换时产生），而每条 `assistant/message` 的 `data.message.source` 都带 `{kind:'model', provider, model}`。用 selection 配对会漏掉大部分消息。
7b. **归因字段只增可选、缺省即未知**：`origin`/`parentSession`/`delegationDepth`/`routeSource` 缺省时不写空壳，统计侧归「未知」；`routeSource` 区分「插件切换」与「宿主选择（继承／钉住／手动）」，收益归因只认前者。**在线写入例外**：宿主实时新建的顶层会话在首次落盘前，内存 header 可能还没带默认 `delegationDepth: 0`（落盘首行/重新加载后才有），在线路径（`toLedgerInput(..., { live: true })`）对 `origin !== 'subagent'` 的会话补 `delegationDepth: 0`，按宿主语义记为主代理；回填与旧行仍保持缺省不写、不追溯。
7c. **`candidateId` 只增可选**：统一偏好规则（旧槽位配置加载时编译）后，选路命中候选且行内实际路线能与候选目录匹配时才写 `candidateId`（deploy-default 或目录外路线不写）；旧行不补。`lane` 冻结枚举不变，统一按窗口记兼容槽位（offPeak→preferred、peak→recommended）；影子基准由 `baseline` / 默认规则决定（旧 `preferred` 编译为按角色基准，见 [ADR-0014](08-adr/0014-preference-plans.md)、[ADR-0015](08-adr/0015-unified-preferences-panel.md)），历史行 `shadowCost` 不重算。
7d. **`baseline` 只增可选（ADR-0016）**：写入影子成本时固化基准身份 `{provider, model, candidateId?}`；旧行缺失归「基准未知」，不回填/不重算；长期统计按基准分组、不跨基准合并节省结论。
8. **快照不可变、指针易变**：`stale`/`etag`/`latestId` 只在 `SnapshotPointer`；快照本体永不改。
9. **被引用的快照不淘汰**：账本行的 `pricing.snapshotRef` 指向的快照版本强制保留，否则历史无法复算。规则集本身已固化在行内，快照只用于核对原始来源。
10. **失败尝试不计成本**：`assistant/attempt` 的 `usage` **恒为 0**（实测 35 条全部如此），且 `finish.reason.kind = 'error'`。若照常记账会产生 0 成本行、污染 KPI-1 的分母，因此显式排除；KPI-1 的分子分母只算 `assistant/message`。`llm/retry` 提供重试证据（`retryId`/`retry`/`failure`），用于解释同一步出现多次 attempt，**不产生账本行**。
11. **来源稀疏记录**：`provenance` 只登记偏离权威来源的字段；全部可信时整个对象省略，正常行不产生额外存储。字段值的语义边界见 `ValueProvenance` 的注释。
11a. **规则相加而非取首**：一次请求可同时产生多个互不相干的计量维度（如 DeepSeek 的 token 费用与搜索次数费并列）。所有命中的规则**相加**；同一单价键被多条规则提供属配置错误（`PRICING_RULE_CONFLICT`），不做任意取舍。分段计价靠互斥条件表达（`promptTokensBelow` / `promptTokensAtLeast`）。
11b. **修正项各自带条件**：`Modifier.when` 决定该修正是否生效。没有它就只能恒生效，会把「只有批量请求打折」变成「所有请求都打折」。
11c. **有用量必须有单价**：命中规则未覆盖某个非零用量维度时报 `PRICING_UNPRICED_USAGE` 并把 `cost` 置 `null`，**不得静默按 0 计**——静默漏算会让覆盖率看起来正常而金额偏低。
11d. **修正项只作用于本规则提供的键**：`Modifier.appliesTo` 缺省表示「本规则提供的全部键」，不越界到其他命中规则。实测反例：DeepSeek 谷时 0.5× 若越界到另一条规则的搜索费，漏算 375 微美元（[证据](archive/evidence/M1-schema-computation.md) §3.3）。
11e. **用量必须是可结算的整数**：token 计数没有小数，负数与非整数报 `PRICING_INVALID_USAGE` 并置 `cost = null`，**不得静默取整**。
11f. **精确重算从源算，不从舍入值反推**：`exactPriceOf` 用 BigInt 分数从头结算，最后一次除法；`micro` 只是展示值。从 `micro` 反推会把记账误差伪装成精确值（实测偏差 30%）。单价与倍率按十进制表示精确还原为有理数，无法表示（非有限数）才报 `PRICING_NOT_EXACT`。
11g. **金额是安全整数**：`Money.micro` 与 `asUsdMicro` 必须落在 `Number.MIN_SAFE_INTEGER`–`MAX_SAFE_INTEGER` 内。超界即拒绝而不是静默丢精度（现实单行距上限仍有 1.5 亿倍余量）。
11h. **价的作用域是 `(accountId, provider, model)` 三元组**：同一个模型名在不同 provider 下单价不同——实测宿主 pi-ai 目录 1358 个模型 id 里有 281 个跨 provider 重名、276 个单价不一致，最大差 5.9 倍。因此 `PriceSnapshot` 必须声明 `provider`，**不得**只按模型名在跨 provider 的目录里查价。一个账户跨多个 provider 时，每个 provider 各自一份快照。
12. **能力由来源派生，不存储**：一行能否用于成本统计、对账、池归属汇总，由 `provenance` 按 R-6a 现算，不写进存储——否则派生数据会与源数据不一致。
13. **行级缺口单独记录**：`LedgerGap` 记在 audit 域，表达「本该有一行却没写成」。`provenance` 无法表达这一点，KPI-1 的差额靠它解释。判定边界：
    - **队列溢出**：每丢一行记一条，`lostCount = 1`；累计值必须等于 `queue.stats.dropped`。
    - **写失败**：flush 失败时行会退回队列重试，**此时不算缺口**；只有关闭时最后一次 flush 仍失败、行被真正放弃，才按残留行数记一条 `write-failed`。
    - **不编造窗口**：`window` 取被丢行的最早与最晚时刻；一行时 `from == to`，没有可用时间则**不记**（宁可无记录，也不写一个假区间）。
    - **月桶按 `at` 归组**，不按 `window`：`window` 指向历史时刻，若按它归组，补记上月缺口会写进已过期的旧月桶。
14. **可补算与不可逆分开**：`unavailable` 的 `recoverable` 标明价格类缺失日后可重算；`estimated` 的 token 缺失不可逆。对账时只信任能力判定通过的组合。

## 5. 保留与归档

| 数据 | 保留 | 之后 |
|---|---|---|
| `HourBucket`（原始行） | P-09 | 超期清理（`HourlyRollup` 已延后；导出即备份） |
| `PriceSnapshot` | `≥` 最近 P-10 版、`≥` P-11 天，取并集 | 超出部分淘汰；被账本引用的版本强制保留 |
| `SnapshotPointer` | 永久 | 每账户每 provider 单条 |
| `AuditEntry` | P-16 | 按月桶删除 |
| `SessionProfile` | 随会话保留 | 无自动清理（体积可忽略） |

清理作业由 `ctx.interval` 每 P-15 执行一次，插件启动时也跑一次。

## 6. 迁移

- 读取按 domain `version` 与 `compatibleVersions`：登记过的旧版本直接可读（新字段一律声明为可选），**不重写已存数据**（`subsystems/storage.md:100-106`）。
- 只有**破坏性变更**（改语义、改主键）才写迁移函数：前向单向、可重入（中断后可重跑）、在内存完成全部转换后一次性提交。
- 快照格式变更必须同时升 `formatVersion` 并记 ADR；旧快照不迁移，只降级可读，受影响的 `pricing` 标 `provenance.pricing = { from: 'substituted', substitute: 'legacy-snapshot', bias: 'unknown' }`。
- 拒绝更高版本：不猜测字段，报错并停止使用该 domain。

## 7. 回填（backfill）

目的：① 插件装上第一天就有历史曲线；② 存储损坏后的重建。

- 数据源：历史会话日志里带 `usage` 的 `assistant/message`（读取路径见 Q-9）。
- 每行：`source: 'backfill'`；当时的 `role`/`lane`/`poolState` 未知 → `'unknown'`/`null`，并在 `provenance` 标 `inferred`；`pricing` 用该事件时刻生效的快照（历史快照保留期内可查）重新命中规则；查不到则 `cost = null` 且 `provenance.pricing/ledger` 标 `unavailable`、`recoverable: true`。
- 幂等：与在线写入共用 `(sessionId, seq)`；已存在的行跳过，重复执行不产生重复。
- 单飞：`/ledger backfill` 并发触发复用同一 run。
- 输出：报告「扫描会话数 / 新增行数 / 跳过（已存在）/ 无法归因」。

## 8. 敏感数据

- 账本与审计**不含**提示词、代码、模型输出；只有模型标识、token 计数、成本、池/账户 id、会话 id。
- 凭据只出现在 `accounts[].credential`（环境变量名），值不落任何存储、日志、审计。
- 会话 id 属可关联标识：`/ledger export` 默认把 `sessionId` 脱敏为哈希前缀，需显式开关才输出完整值；审计里的 `sessionId` 同样按导出开关处理。
- 所有数据只在本机存储，不上传、不参与 telemetry。

## 9. 导出格式

`/ledger export` 输出 JSON Lines，每行一个对象：

```jsonc
// ① 全部字段可信：不含 provenance。规则与倍率已固化，含非 token 用量。
{"v":2,"kind":"ledger","sessionId":"<hash>","seq":42,"ts":"2026-11-30T10:00:00Z","role":"execute","lane":"recommended","route":{"provider":"commandcode","model":"z-ai/glm-5.3-flash"},"accountId":"commandcode","poolId":"cc-sub","usage":{"tokens":{"input":1200,"output":300,"cacheRead":8000}},"pricing":{"snapshotRef":{"accountId":"commandcode","provider":"commandcode","id":"v3"},"ruleId":"glm-flash-standard","rates":{"tokens":{"input":0.07,"output":0.28}},"modifiers":[{"name":"batch","factor":0.5}],"effective":{"tokens":{"input":0.035,"output":0.14}}},"cost":{"unit":"credits:commandcode","micro":41200,"asUsdMicro":412},"shadowCost":{"unit":"usd","micro":610},"source":"live"}

// ② 分段计价：命中的是高价规则，ruleId 记录这一点
{"v":2,"kind":"ledger","sessionId":"<hash>","seq":43,"ts":"...","route":{"provider":"anthropic","model":"claude-haiku-5.5"},"usage":{"tokens":{"input":120000,"output":300}},"pricing":{"snapshotRef":{"accountId":"anthropic","provider":"anthropic","id":"v7"},"ruleId":"haiku-long-context","rates":{"tokens":{"input":0.50,"output":2.50}},"modifiers":[],"effective":{"tokens":{"input":0.50,"output":2.50}}},"cost":{"unit":"usd","micro":60750},"source":"live"}

// ③ 非 token 计量：搜索按次计费，与 token 分开列
{"v":2,"kind":"ledger","sessionId":"<hash>","seq":44,"ts":"...","usage":{"tokens":{"input":100,"output":50},"external":{"call.search":1}},"pricing":{"snapshotRef":{"accountId":"deepseek","provider":"deepseek","id":"v2"},"ruleId":"search-per-call","rates":{"external":{"call.search":750}},"modifiers":[],"effective":{"external":{"call.search":750}}},"cost":{"unit":"usd","micro":750},"source":"live"}

// ④ 积分不可换算：asUsdMicro 缺省，跨池总额不计此行
{"v":2,"kind":"ledger","sessionId":"<hash>","seq":45,"ts":"...","usage":{"tokens":{"input":900,"output":200}},"cost":{"unit":"points:somesite","micro":3000000},"source":"live","provenance":{"cost.asUsdMicro":{"from":"unavailable","reason":"NO_CONVERSION_RATE","recoverable":true}}}

// ⑤ 缓存价缺失：不替代，该行不可计价（原因见 02 R-6 与证据 §2.10）
{"v":2,"kind":"ledger","sessionId":"<hash>","seq":46,"ts":"...","usage":{"tokens":{"input":1200,"output":300,"cacheRead":8000}},"pricing":null,"cost":null,"source":"live","provenance":{"pricing":{"from":"unavailable","reason":"PRICING_UNPRICED_USAGE","recoverable":true},"cost":{"from":"unavailable","reason":"PRICE_MISSING","recoverable":true}}}

// ⑥ usage 缺失：有界估算
{"v":2,"kind":"ledger","sessionId":"<hash>","seq":47,"ts":"...","usage":{"tokens":{"input":1100,"output":280}},"cost":{"unit":"usd","micro":380},"source":"live","provenance":{"usage.tokens.output":{"from":"estimated","estimator":"tokenMeter/chars4","bound":{"relative":0.7,"direction":"under"}}}}

// ⑦ 价格缺失：可补算
{"v":2,"kind":"ledger","sessionId":"<hash>","seq":48,"ts":"...","usage":{"tokens":{"input":900,"output":200}},"pricing":null,"cost":null,"source":"live","provenance":{"pricing":{"from":"unavailable","reason":"PRICING_NO_RULE","recoverable":true},"cost":{"from":"unavailable","reason":"PRICE_MISSING","recoverable":true}}}
```

导出必须同时包含被引用的快照（`kind":"snapshot"`），否则历史无法复算；`kind":"meta"` 行记录导出时间、插件版本、`based-on` 宿主版本。

导出**保留 `provenance` 原样**：接收方需要据此判断哪些行可入账。`kind":"capabilities"` 不导出——它是派生物的派生物，接收方按 R-6a 自行计算，避免两处规则漂移。

## 验证清单

| 内容 | 验收 |
|---|---|
| schema 与写入时定稿 | AC-DATA-01、AC-DATA-02、AC-DATA-03 |
| 池归属推断 | AC-DATA-04 |
| 存储布局与单写者队列 | AC-DATA-09 |
| 保留与引用保留 | AC-DATA-09、AC-COMPAT-01 |
| 迁移（compatibleVersions） | AC-COMPAT-01 |
| 回填 | AC-DATA-10 |
| 指标口径（覆盖率/节省/影子成本/历史复盘） | AC-DATA-05、AC-DATA-08、AC-DATA-14（KPI-2/KPI-3 的阈值评估为上线后人工/观测项；AC-DATA-06、AC-DATA-07 已移出 M2 门禁） |
| 导出脱敏 | AC-COMPLIANCE-01 |
