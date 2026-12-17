---
status: Draft
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-02
review-by: 2026-12-31
---

# GLOSSARY · 术语表

一个概念只用一个名字。**新增术语先入本表，再用到别处。**

**冻结规则**：标「冻结」的术语其取值会写进账本行或持久化记录（见 [04-DATA](04-DATA.md)）。M1 开始写数据之后，改名＝数据迁移，必须先记 ADR。M1 之前可以改，但要同步改本表的「废弃名」。

## 核心术语

| 术语 | 定义 | 取值/形态 | 冻结 |
|---|---|---|---|
| 路线 Route | 一条具体可调用的通道 | `{provider, model, reasoningEffort?}`，`provider` 为 DSH 的 provider id | 是 |
| 候选路线 Candidate | 偏好模式（ADR-0014）里用户命名的路线条目 | `candidates[id] = {provider, model}`；账本行可选字段 `candidateId` | 否（id 由用户配置） |
| 偏好规则 PreferenceRule | 角色下按上下文命中一条有序候选列表（唯一规则模型，ADR-0015） | `preferences[role].rules[] = {match?: {window?, origin?}, order: candidateId[]}`；`origin ∈ {main, subagent}`；首条命中生效，顺序即偏好，不按价格重排 | 否 |
| 执行模式 PolicyMode | 如何应用偏好 | `auto` 按规则选第一条可用候选；`locked` 锁定 `candidateId`；`off` 只读记账 | 否 |
| 基准路线 Baseline | 影子成本的反事实路线 | 显式 `baseline` candidate id（或按角色映射）> 默认规则首个候选 > 首条规则首候选（旧 `preferred` 编译为按角色基准） | 否 |
| 账户 Account | 一个站点 + 一份凭据引用 + 归属于它的若干 DSH provider | `{id, site, credential, providers[]}`；例：`commandcode` 与 `commandcode-claude` 两条 provider 同属一个账户 | 是 |
| 计费池 Pool | 账户内的一个计费来源 | `kind ∈ {subscription, api}`；`covers`（覆盖的模型）；可选 `periodEnd`、`creditValue`、`discountFactor` | 是 |
| 池状态 Pool state | 计费池当前所处的状态 | `active` `expiring` `expired` `disabled`（ADR-0013 砍掉 `draining`/`exhausted`） | 是 |
| 池归属 | 插件对「这次调用被记到哪个池」的**推断** | 由路线→账户→池解析得出，靠对账校验（[ADR-0008](08-adr/0008-account-and-pool.md)） | 是 |
| 角色 Role | 会话的用途标注 | `design`（设计/评审）、`execute`（实现/检索/长尾） | 是 |
| 槽位 Lane | 旧槽位模式的槽名；统一偏好规则（ADR-0015）后仅作账本兼容字段 | 旧 `routes` 加载时编译为 `preferences`；`lane` 冻结枚举一律按窗口记 `preferred`（offPeak）/`recommended`（peak），实际候选记 `candidateId`；**槽位名不蕴含贵贱** | 是 |
| 时段 Window | 时段判定结果 | `offPeak`（优惠时段）、`peak`（高峰）；无法判定按 `peak` | 是 |
| 会话标注 SessionProfile | 会话的持久化路由元数据（默认由工作区/预设自动推断，命令仅作临时覆写） | `{role?, highValue?, laneOverride?}` | 是 |
| 会话结果 SessionOutcome | （Deferred，ADR-0013）用户给会话打的结果标签 | `{verdict ∈ pass/fail/rework, reworkCount?, note?}` | 是 |
| 任务（v1） | 分析与标注的单位，**v1 等于会话** | `sessionId` 即任务 id（[ADR-0010](08-adr/0010-session-as-unit.md)） | 是 |
| 快照 Snapshot | 某次归一化得到的不可变价格表（默认来自宿主目录 + 本地覆写） | `{id: vN, accountId, provider, fetchedAt, rules, entries, hash, …}` | 是 |
| 快照指针 SnapshotPointer | 每账户每 provider 一条，指向最新快照并承载易变状态 | `{accountId, provider, latestId, fetchedAt, etag?, stale?}` | 是 |
| `snapshotRef` | 账本行引用价格快照的字段；位于 `pricing.snapshotRef` | `{accountId, provider, id}` | 是 |
| 账本 Ledger / 账本行 LedgerEntry | 每个带 usage 的模型步一行 | 见 [04 §3](04-DATA.md#3-schema-v1) | 是 |
| 小时桶 HourBucket | 账本的落盘单位 | 键为 UTC 小时 `YYYYMMDDHH` | 是 |
| 小时汇总 HourlyRollup | （Deferred，ADR-0013）小时桶的聚合，单机默认查询时按需内存聚合 | 按 角色/槽位/池/路线 分组 | 是 |
| 影子成本 shadowCost | 同样的 token 按该角色基准路线（`baseline`）**当时价格**算出的反事实成本 | 价缺失为 `null` | 是 |
| 来源 Provenance | 一个值是怎么来的；缺省即表示权威上报 | `ValueProvenance` 五变体，见 [04 §3](04-DATA.md#3-schema-v1) | 是 |
| `derived` | 确定性规则算出的值，精确 | 例：`cost = tokens × price` | 是 |
| `estimated` | 启发式估算，可能带误差界 | 带 `estimator` 与可选 `bound`；**不可逆** | 是 |
| `substituted` | 用替代值，偏差方向已知 | 带 `substitute` 与 `bias ∈ over/under/unknown` | 是 |
| `inferred` | 推断得出，只影响局部 | 带 `by`；总额不受影响（如池归属） | 是 |
| `unavailable` | 无值，可能日后可补算 | 带 `reason` 与 `recoverable` | 是 |
| 能力 Capability | 一行数据可用于哪些用途，由来源现算 | `LedgerCapabilities` 六字段；**不存储** | 是 |
| 行级缺口 LedgerGap | 本该存在却没写成的账本行 | 写失败/队列溢出/崩溃/回填跳过；记在 audit 域 | 是 |
| `recoverable` | 缺失值日后能否重算 | 价格类缺失为 `true`，token 估算缺失为 `false` | 是 |
| 回填 backfill | 从历史会话日志重建账本行 | 行标 `source: 'backfill'` | 是 |
| 审计 AuditEntry | 切换、配置变更、刷新、校准、接缝缺失等的记录 | 见 [04 §3](04-DATA.md#3-schema-v1) | 是 |
| 部署默认 deploy-default | 宿主的默认路线，降级链的终点 | `agentDefaultModel.currentSelection()` 的只读结果 | 否 |
| 接缝 Seam | 宿主暴露、本插件依赖的接口或事件 | 登记于 [03 §1](03-INTERFACE.md#1-宿主接缝注册表) | 否 |
| KPI | 成功指标 | 定义在 [01 §6](01-PRD.md#6-kpi)，ID `KPI-n` | 否 |
| 计价规则 RateRule | 「条件→单价」的一条规则；规则集**全部命中相加** | [04 §3](04-DATA.md#3-schema-v1)，[ADR-0012](08-adr/0012-pricing-rule-shape.md) | 否 |
| 倍率 Modifier | 具名乘性修正，可叠加且必须留痕 | 同上 | 否 |
| 外部计量 ExternalUnit | 非 token 用量单位，前缀 `call.`/`page.`/`char.`/`hour.`/`image.` | 同上 | 否 |
| 记账单位 unit | 金额的原始单位，形如 `usd`、`ccu:<站点>`、`points:<站点>` | 同上 | 否 |
| 可换算 asUsdMicro | 换算后的美元微单位；缺省表示不可换算，该行不进跨池合计 | 同上 | 否 |

## 废弃名对照（读旧文档、旧评审记录用）

| 旧名 | 新名 | 说明 |
|---|---|---|
| `tier`（preferred/recommended） | `lane` | 避免与「能力档」「价格档」撞名 |
| `qualityFloor.tier`（strong/adequate） | `qualityFloor.attested` | 不做能力目录，改为用户声明 |
| `BillingState`、全局 `mode` | 池的 `state`（4 状态，无余额扣减） | 计费状态属于池，不是全局；ADR-0013 砍掉 `PoolBalance` |
| `estimated: boolean` | `provenance` + `capabilities` | 单一布尔无法区分「钱错了」与「池归属不确定」，也无法表达方向与可补算性 |
| `usageSource` | `provenance['usage.tokens.*']` | 并入统一来源模型，不再单独成字段 |
| `lock-offPeak`、`lock-payg`、`policy.mode` | `policy.lane` | 锁只在配置里留一份 |
| `priceRef` | `pricing.snapshotRef` | 统一 |
| `PriceBasis`、`Cost` | `PriceApplication`、`Money` | 单价从标量改为规则集；金额单位开放（ADR-0012） |
| `tokens`（账本行字段） | `usage.tokens` | 与非 token 用量共用 `usage` 容器 |
| `discountFactor` | `Modifier[]` | 单个系数无法表达可叠加的具名倍率 |
| `billingMode`（订阅/按量） | 池 `kind` + 池状态 | |
| `M-1`…`M-5`（指标） | `KPI-1`…`KPI-5` | 与里程碑 M0–M3 区分 |
| `S-1`…`S-5`（SLO） | 并入 `KPI-*` | S-1→KPI-1，S-2→KPI-5，S-3→KPI-6，S-4→KPI-4，S-5→KPI-2 |
| `N-1`…`N-6`（非目标） | `NG-1`…`NG-6` | 与评审记录里的 `N-n` 发现编号区分 |
| `taskId`、任务 | 会话（v1） | ADR-0010 |
| `neverRoute`、工作区 `allowedProviders` | `workspaces[].allowedProviders`（空列表＝不切换） | |
| `cost-ledger.*` 命令名 | `/ledger <子命令>` | 宿主命令是单层 slash 命令，子命令由 handler 自己解析 |
