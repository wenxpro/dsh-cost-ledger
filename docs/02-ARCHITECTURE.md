---
status: Draft
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-17
review-by: 2026-12-31
---

# 02 · 架构

## 1. 上下文

按 [ADR-0013](08-adr/0013-architecture-simplification.md) 收敛为**两个核心模块 + 一个薄交互壳 + 纯函数共享内核**（单机个人体量不再拆 5 个上下文与内部事件总线）：

| 模块 | 拥有 | 不拥有 |
|---|---|---|
| **ledger**（记账、定价与审计） | 价表加载与快照（默认宿主目录 + 本地 `manual` 覆写，可选联网适配器）、不可变快照与指针、计价引擎、小时桶账本、按需内存聚合、回填、导出、持久化会话元数据、审计存储 | 路由决策、调用 `select()`、写配置 |
| **router**（路由策略与冷却） | 时段判定（R-1）、池确定性状态（R-3）、角色自动推断（R-10）、槽位与路线选择（R-2）、前缀缓存保护与切换准入（R-4/R-11）、故障降级与内存冷却（R-5）、调用 `select()` | 写账本、抓取价格、管理持久化存储 |
| **surface**（命令与表单） | 配置表单、状态条、`/ledger` 命令 | 任何决策或持久化逻辑（只读 + 显式命令） |
| **shared kernel** | 纯函数与类型（无 I/O）：`Route` `Lane` `Role` `Window` `Money` `SnapshotRef`、R-1 判定、R-6a 能力判定、R-10 角色解析 | — |

## 2. 依赖方向

```mermaid
flowchart LR
  subgraph Host[DSH Host 进程]
    L[ledger<br/>定价快照 · 账本 · 会话元数据 · 审计]
    R[router<br/>策略 · 冷却 · select]
    S[surface<br/>/ledger 命令 · 设置卡]
    K[shared kernel<br/>类型 · R-1 · R-6a · R-10]
  end
  Catalog[(宿主目录 / 本地 manual<br/>可选：站点定价接口)]
  DSH[DSH 接缝<br/>session/event · agent.model · credentials · storage]
  Catalog -->|加载 / 可选 HTTPS| L
  L -->|快照/元数据只读 · 审计追加| R
  R -->|select / 降级| DSH
  DSH -->|已提交事件| R
  DSH -->|已提交事件| L
  S -.->|只读| L
  S -.->|只读| R
  S -->|命令调用| L
  S -->|命令调用| R
  L --> K
  R --> K
```

严格单向无环，单进程内直接函数调用（不建内部事件总线）：

> `shared kernel` 无依赖；`ledger` 只依赖 `shared kernel` 与宿主存储/目录，**永不依赖 `router`**；`router` 只读 `ledger` 的快照与会话元数据并追加审计，**永不写账本**；`surface` 只调 `ledger` 与 `router` 的显式方法。

| 允许 | 禁止 |
|---|---|
| `router → ledger.snapshotOf()`、`pointerOf()`、`sessionProfileOf()` | `ledger → router`（记账与定价不得依赖或反推路由） |
| `router → ledger.appendAudit()` | `router → ledger.appendEntry()`（决策与记账分离） |
| `ledger` 现场调用 `shared kernel` 的 R-1/R-10 推导元数据 | 依赖易失内存 `RouteContext` 给账本盖章 |
| `surface → ledger / router` 只读查询与显式命令 | 任一模块绕过 `ledger` 直写存储 domain |

## 3. 行为规则 v1

规则可判定。每条都对应 [07-ACCEPTANCE](07-ACCEPTANCE.md) 里至少一个 `AC-*`（由 `scripts/check-docs.py` 校验）。参数默认值见 [PARAMS](PARAMS.md)，KPI 目标见 [01 §6](01-PRD.md#6-kpi)。

### R-1 时段判定

- 输入：`now`（UTC 瞬时）、`windows.tz`（IANA 时区）、`windows.offPeak`（窗口列表）。
- 窗口语法：`{days, from, to}` 或 `{days, allDay: true}`。`days` 非空，取值 `MO TU WE TH FR SA SU`；`from`/`to` 为 `HH:MM`（`24:00` 非法）。`from > to` 表示跨午夜：**`days` 里的每一天都是窗口的起点日**，窗口延续到次日的 `to`。`from == to` 非法（全天请用 `allDay`）。
- **并集语义**：每条窗口 × 每个起点日展开为周时间轴上左闭右开的分钟区间，所有区间取并集。**重叠合法**（重叠无害），只拒绝语法错误。
- **判定方向**：瞬时 → 配置时区的墙钟（星期、分钟），秒数向下取整。**不做**墙钟 → 瞬时的反向换算，因此 DST 春季被跳过的本地时刻、秋季重复的本地时刻无需特殊规则；重复时刻按各自瞬时分别判定。
- 未命中任何窗口 → `peak`（保守，按贵的方向兜底）。
- 配置非法（`days` 空、未知日名、时间格式错、`from == to`、`allDay` 与 `from/to` 并用、未知时区）→ **拒绝保存/加载**该配置，保留上一份有效配置；没有有效配置时恒为 `peak` 并告警。
- 规格以例子为准：[07 附录 A](07-ACCEPTANCE.md#附录-a-r-1-黄金向量) 的 25 条向量由 `scripts/r1_reference.py` 生成，与本规则冲突时以向量为准并回头改本规则。

### R-2 路线选择（偏好规则是唯一模型）

- `role` 与 `highValue` 由 R-10 解析；`origin` 取自会话头（`origin === 'subagent'` 或 `delegationDepth > 0` → `subagent`，否则 `main`）。
- **候选与规则**：`candidates` 定义任意多条命名路线；`preferences[role].rules` 是 `{match?: {window?, origin?}, order: [candidateId,…]}` 列表，按顺序取第一条命中规则，`order` 即用户声明的偏好顺序（**插件不按价格重排**，R-8）。`match.window ∈ {offPeak, peak}`（R-1），`match.origin ∈ {main, subagent}`；带 `origin` 条件的规则只匹配对应来源，不带条件的规则匹配任何来源；`match` 缺省/空对象为默认规则。
- **执行模式** `policy.mode`：`auto` 按顺序选第一条可用候选；`locked` 先试 `policy.lock` 锁定的 `candidateId`（字符串或按角色映射，可用时 reason `locked`，属于 manual，跳过冷却/经济性/准入；不可用时按规则顺序 failover）；`off`（或旧 `policy.enabled: false`）只读不切换。`order` 也是降级顺序，其后固定接 `deploy-default`。经济性/冷却拒绝**不向下列降级**。
- **旧槽位配置兼容（单一解析器）**：`routes[role].preferred/recommended` 与旧 `policy.enabled/lane/fallback` 在加载时由 `normalizeRoutingConfig()` **编译**为等价的候选与偏好规则（谷段 `preferred` 优先、峰段 `recommended` 优先、旧锁定 `lane` → `mode: locked` + 按角色 `lock`、旧 `fallback` 槽位顺序 → 规则顺序、旧 `preferred` → 按角色基准），运行时不再有第二套解析分支。配置了 `preferences[role]` 的角色忽略同名 `routes[role]`；`preferences` 与旧锁定 `policy.lane` 同时出现 → 保存即拒绝（`policy.mode:required`）。
- **配置与热更新（ADR-0018）**：配置唯一事实源是宿主 profile（不新增插件自存配置）；`policy.mode`/`policy.lock` 声明为 schemastery `.volatile()` 字段，宿主 `settings.mutate` 写盘前用完整 `Config` + `routingConfigErrors` 校验，写入后经 `loader/volatile-update` 只替换归一化策略（不重启插件）；非法热更新保留上一份有效策略并写 `config-rejected` 诊断，成功变化写 `config-change` 审计。新会话/新 spawn 子代理在 `agent/created`（仅 `source === 'startup'`、排队输入释放前）按偏好做首请求前初始化选路；后续轮次由 `agent/turn-stopping` 调整，`resume/clear/compact` 不在初始化时切换（见 ADR-0001 修订与证据 `M3-preference-configuration`）。
- 质量门：角色规则引用超过一条不同 `(provider, model)` 路线时必须 `qualityFloor.attested === true`，否则**保存即拒绝**（旧槽位由 `validateQualityGate` 保持原错误码）。插件不判断模型能力（[NG-3](01-PRD.md#非目标)、[ADR-0006](08-adr/0006-quality-gate-proxy-metrics.md)）。
- 影子基准 `baseline`：显式 candidate id（字符串或按角色映射）> 默认规则（无 `match`）的首个候选 > 首条规则的首个候选；旧槽位 `preferred` 在编译时成为按角色基准。影子成本按它计算，旧行不重算（[ADR-0014](08-adr/0014-preference-plans.md) / [ADR-0015](08-adr/0015-unified-preferences-panel.md)）。
- 账本 `lane` 冻结为 `preferred|recommended|unknown`：统一后按窗口记兼容槽位（offPeak→preferred、peak→recommended），实际选中的候选记在可选字段 `candidateId`。

### R-3 计费池与池状态

按 [ADR-0013](08-adr/0013-architecture-simplification.md) 去掉余额扣减与人工校准，每个 Pool（`subscription` 或 `api`）只保留 **4 个确定性状态** `active` `expiring` `expired` `disabled`（原 `draining`/`exhausted` 与 P-04 已废弃）：

- **状态判定**，自上而下取第一个命中的（纯函数，只依赖配置与当前时刻）：

  | 优先级 | 状态 | 条件 |
  |---|---|---|
  | 1 | `disabled` | 用户停用该池 |
  | 2 | `expired` | 配置了 `periodEnd` 且 `now ≥ periodEnd` |
  | 3 | `expiring` | 配置了 `periodEnd` 且 `periodEnd − now ≤ P-05` |
  | 4 | `active` | 其他 |

- 旧槽位模式的池到期调整已在编译期并入偏好规则；统一后只有下面一条池到期提升规则。
- **偏好模式的池到期提升**（`policy.mode == auto`）：命中规则内所属池为 `expiring` 的候选排在非 `expiring` 候选之前，组内保持用户 `order`；`locked` 模式先试锁定候选（跳过提升），再按 `order` 降级。
- **池不可用**：`expired` `disabled` 的池所覆盖的路线不可用，走 R-5。
- **额度耗尽处理**：不再依赖人工校准余额。额度类失败（`QUOTA`/`ACCOUNT_QUOTA`）直接触发该路线冷却 P-06（R-5）；同一池内冷却窗口里出现额度类失败的不同路线数达到 P-07 时，提示 `pool/exhaustion-suspected`（仅提示，**不自动改池状态**）。
- `creditValue` 只用于展示与跨池比较，**不得**参与任何选择（R-8）。

### R-4 生效粒度与前缀缓存保护

- **会话初始化边界（2026-12-17 增补）**：新会话/新 spawn 子代理在 `agent/created`（`source === 'startup'`）排队输入释放前、首请求前按 R-2 做一次选路；此时没有前缀缓存，不经过重灌经济性闸。`resume/clear/compact` 不在此列。`session.header.isSeeded === true` 的 fork 子代理已有继承前缀缓存，不在初始化时切换，留给 `agent/turn-stopping` 按经济性决定。初始化 `select()` 前记录 `lastAttemptedRoute`，使首请求的 `MODEL_SWITCH_COMPACTION_FAILED` 能冷却目标路线；宿主/用户自行改模型（非插件挂号的 `model/selection`）时清除该会话的记录。后续调整仍在轮次边界由 `agent/turn-stopping` 执行。
- **主动策略切换（时段 R-1 / 池到期 R-3）**：在轮次边界生效，**是否切换由重灌经济性决定**（见下）。
- **切换的经济性判据**（取代原先的「长会话不切」）：主动切换会打碎前缀缓存，本该按 `cacheRead` 计的 token 被重新按 `input` 计。切换划算 ⇔ `单请求节省 × P-20 回收窗口 > 重灌代价`：
  - `重灌代价 = 当前缓存规模 × (目标 input 价 − 当前 cacheRead 价)`——减项是**当前**路线的 cacheRead 价，不是目标的。
  - `单请求节省 = 同一批 token 按当前路线算 − 按目标路线算`。
  - 判据由 `ledger/rewarm.js` 的 `switchEconomics()` 给出；缺价时返回 `ok:false`，**不编造结论**。目标路线对 `cacheWrite` 计价时取 `input` 与 `cacheWrite` 的较大值——宁可高估重灌（少切），不可低估（错切）。
- **迟滞（P-21）**：同一会话两次主动切换的最小间隔。经济性闸每次决策独立评估，而重灌代价与单请求节省都和 `cacheRead` 成正比——**比值是路线对的常数，与会话状态无关**——所以它对同一对路线几乎总给同一结论，挡不住 lane 因时段翻转、池到期、冷却条目过期在两轮之间摆动。冷却期内拒绝主动切换（`SWITCH_COOLDOWN`），**降级豁免仅在当前路线真的不可用时成立**（当前路线仍可用时，执行侧把 `failover` 重判为 `proactive` 并过迟滞/经济性闸，见下）。实测 `session-<redacted>` 两次插件切换相隔 14.75 分钟；峰谷边界相隔 11–13 小时，P-21 的默认值只挡反复切、不挡正常峰谷切换。
- **时间窗口退为退路**：经济性算不出（缺价表 / 缺目标快照）时，退回原判据——已跑完一个回合（收到 `turn/end`）的会话不再主动切换。`policy.switchOnSteering: true` **只在这个退路里生效**。
- **为什么不用时间窗口做主判据**（2026-12-13 真机取证）：原判据的前提是「新会话第一轮还没有上下文，切模型零成本」，实测不成立——前缀缓存在同一回合的**第一个请求**就已建立，而 `turn-stopping` 永远发生在至少一次请求之后。`session-<redacted>` 的 turn 1 有 4 个请求、`cacheRead` 涨到 25,344，`model/selection` 早于第一次 `turn/end` **3 毫秒**。而把判据改成「已发出过带 usage 的请求」会让每个会话在 turn 1 就被标成已开始 → 永远不切，收益归零。
- **上下文长度不参与路由准入**。曾用固定 `P-19`（`cachePrefixProtectTokens = 32768`）作前缀缓存保护阈值，已移除，理由是它**必然与宿主策略冲突**：
  - 固定值对 1M 上下文的模型等于 3.2% 就永久锁死，路由几乎不可能生效；对 8K 上下文的模型又永远达不到，保护形同虚设。
  - 改成按 `contextWindow` 的比例仍然是**第二套阈值**，而宿主 `dsh-compaction-basic` 已按 provider 的 `thresholdRatio`（默认 0.8）决定何时压缩，两套标准互相不知道对方，用户会遇到「插件说能切、宿主马上要压缩」这种自相矛盾的状态。
  - 上下文管理是宿主的职责。插件只把 `ctx.tokenMeter.contextPressure()` 的数字透出来给面板诊断折叠区 **展示**（`role='context-occupancy'`），不设阈值、不给建议、不参与任何判定。
- **切换时保留 `reasoningEffort`**：宿主 `agent.model.select()` 是整体替换，不传 effort 就会清空。执行侧只读查询 `ctx.llm.resolveModelInfo(provider, model)` 的 `reasoning.efforts`：支持当前档位则原样带；否则优先 `defaultEffort`，再取不超过当前档位的最高档，其余取最低档（`max` → 只支持 `high` 的目标会降档为 `high`）；目标不暴露 reasoning、查询失败或缺 `llm` 服务时不带该字段（回退旧行为，绝不猜一个可能不支持的档位）。诊断 `route-switch` 记 `reasoningEffort: {from,to,kind}`。
- **故障降级切换（R-5）**：当前路线确实不可用（白名单/冷却/池判定，与选路 `usable()` 同源）时不受迟滞/经济性闸限制；若当前路线仍可用（例如只是前面的候选被跳过），执行侧用 `agent.model.current()` 重判为 `proactive`，按 R-11 过闸后再切换。
- 不回溯：正在跑的回合不打断；已派发的请求不重写；子代理是独立会话，按自己的 `origin` 规则在初始化边界（首请求前）与后续轮次边界选路，不继承父路线作为路由结果（[ADR-0010](08-adr/0010-session-as-unit.md) 修订 / [ADR-0015](08-adr/0015-unified-preferences-panel.md)）。
- **没有切换次数上限。** 曾有的 P-03（每会话每本地日 4 次）已移除：它不是原始需求，是 2026-11-30 那次「文档整改草稿」写进架构的，没有任何地方说明为什么要限制切换次数，而且与路由本身的目标相悖——路由存在的意义就是按时段选更便宜的路线，人为设上限等于削弱它。计数仍然从审计里的 `switch` 条目推导（重启后不丢），但只用于观测，不用于拦截。
- 目标路线与当前路线相同 → 无操作（不写审计）。
- 跨 provider/模型的切换必须通过 R-11 的准入。

> **执行侧的准入判定**：`selectRoute()` 返回的 `admission` 是**无条件计算**的，即使 `needed` 为 false。原因是记账路径不传 `current`（账本不依赖易失内存），此时 `needed` 恒为 false；若准入也跟着跳过，执行侧在**经济性算不出**时就拿不到退路长会话闸的结论。真正执行切换前，`agent/turn-stopping` 里再用 `agent.model.current()` 比对一次，相同则不切；`failover` 用 `routeUsable(current, …)`（白名单/冷却/池）重判，当前路线可用时改判 `proactive` 并按重判后的 kind 重新计算 `admission`（`route-switch` 的 `switchKind` 与 `route-switch-denied` 的 reason 均用重判结果）；主动切换先看经济性，只有经济性算不出时才使用 `admission`。

### R-5 降级

- **触发**：
  - 路线所属池不可用（R-3）；
  - 路线在最新快照里消失或 `availability` 为 `deprecated`；
  - `turn/end` 以 `error` 结束且 `code` 为 `QUOTA` 或 `ACCOUNT_QUOTA`：该路线冷却 P-06；
  - 同一路线连续 P-08 次 `RATE_LIMIT` 或 `SERVER` 类失败：该路线冷却 P-06。
- **统一后的降级顺序**取命中规则的 `order`（池到期提升仅影响 `auto` 的尝试顺序），其后固定接 `deploy-default`（旧槽位的 `policy.fallback` 已编译进规则顺序）；锁定候选不可用时把规则 `order` 作为 failover 顺序。每一跳以候选 id 记入 `skipped`（`<candidateId>:<原因>`），全部不可用写 `ROUTE_NO_AVAILABLE_ROUTE`。`deploy-default` 是 `agentDefaultModel.currentSelection()` 的只读结果。
- **重试语义与 DSH 一致，不自己实现重试**：`@deepseek-ai/dsh-llm-retry` 是 `agent/request-error` waterfall 上的一个 listener，按 provider 的 `retryPolicy`（`mode: normal|always`、`maxRetries`、`retryableCodes`）决定是否退避重试；预算耗尽或码不可重试时才 `next()` 把决定交给下游。因此「重试几次才算故障」由 **DSH 决定**，插件只在 **DSH 放弃之后**做冷却与留痕，并且**始终 `return next()`** 把决定权交回。切换插件**不得**返回 `{kind:'retry'}`——那会抢在 DSH 之前接管重试，绕过它的预算与退避策略。
- 失败回合已经结束，插件只负责在该边界之后选好路线；重发由用户或宿主的重试入口发起，重发时已是新路线。
- 全链不可用 → **保持当前路线**并提示 `ROUTE_NO_AVAILABLE_ROUTE`，不阻断会话。每一跳记录「原因 + 目标路线」。

### R-6 记账

- 每个带 `usage` 的 `assistant/message` 记一行；幂等键 `(sessionId, seq)`（事件日志的单调位置），重放不产生重复行。
- `assistant/attempt` 在日志里**不带 usage**，不记账；这是已知的覆盖口径，KPI-1 的分母只算带 usage 的 `assistant/message`。
- `assistant/message` 没有 `usage` 时，用 `ctx.tokenMeter` 估算。估算器是固定启发式而非 provider tokenizer（上游 README 明示 approximate），实测偏低，因此**每个被估算的字段都要在 `provenance` 里写明来源与误差方向**，不得只给一个布尔标记。
- **来源登记**：一行里只有偏离权威来源的字段进 `provenance`；其余字段不出现即表示可信。可选变体与语义见 [04 §3](04-DATA.md#3-schema-v1) 的 `ValueProvenance`。
- **池归属**（推断）：路线 → 账户（`accounts[].providers` 包含该 provider）→ 池。在该账户的池里，取配置顺序中第一个 `covers` 命中该模型且状态为 `active`/`expiring` 的订阅池；没有则归该账户的 API 池；账户里没有 API 池则 `poolId = null`。解析出**唯一池**时不标 provenance（确定性推导）；只有「无匹配池」或「多候选无法判定」才标 `provenance.poolId = { from: 'inferred', by: 'R-6/pool-order' }`。归属由对账（KPI-2）校验，见 [ADR-0008](08-adr/0008-account-and-pool.md)。
- **计价**：取该步事件时间 `time` 之前生效的最新快照，按 `RateRule` 匹配并把结果固化到 `pricing`。规则未命中 → `cost = null` 且 `provenance.pricing/ledger` 标 `unavailable`（`recoverable: true`，补规则后可重算）；**缓存价缺失 → 不替代，报 `PRICING_UNPRICED_USAGE`，该行 `cost = null`**（理由见下）。
- **写入时定稿**：`role`、`lane`、`poolState`、`pricing`、`localDate`（按 `windows.tz` 计算，非 UTC 截断）在写入时确定，之后不重算；`role`/`lane` 优先读持久化会话元数据 `sessions`，缺失时由事件现场 `event.time` + `session.header.cwd` 确定性推导（R-1/R-10），**不依赖易失内存**。价格变更只影响之后的请求。`pricing` 固化 `ruleId`/`rates`/`modifiers`/`effective`，价格表更新后历史行仍可还原。补算走 `backfill` 路径并保留原行的 `seq`。
- **影子成本**：同样的 usage 按该角色基准路线（`baseline`，旧槽位 `preferred` 编译为按角色基准）当时的快照价算出的反事实成本，不可得则 `null` 并标 `provenance.shadowCost`；写入时同时在行上固化 `baseline` 身份（ADR-0016），历史统计按它分组。
- 单位：由 `Money.unit` 声明（`usd`、`ccu:<站点>`、`points:<站点>` 等），同一行只进一本。可换算的另写 `asUsdMicro` 供跨池比较；不可换算时缺省，该行不进跨池合计（R-6a 的 `crossPoolTotal`）。
- **行级缺口**：写失败、队列溢出、崩溃导致本该存在的行没有写成时，写一条 `LedgerGap` 到 audit 域。`provenance` 只能标注已写入的行，无法表达这一情形。

### R-6a 能力判定

一行数据能否用于某个用途，由 `provenance` 现算，不存储。规则集中在此，消费者只读派生结果。

```ts
function capabilities(e: LedgerEntry): LedgerCapabilities {
  const p = e.provenance ?? {}
  const unreliable = (f: LedgerField) => {
    const v = p[f]
    return v?.from === 'estimated' || v?.from === 'unavailable'
  }
  const unattributed = (f: LedgerField) => p[f]?.from === 'inferred'

  // 成本统计只需要总额正确，不关心池归属。
  const costStatistics = e.cost !== null && !unreliable('cost') && !unreliable('usage.tokens.output')

  // 对账按池比较 computed vs billed，池归属不确定时结果不可用。
  const reconciliation = costStatistics
    && !unreliable('usage.tokens.input')
    && !unreliable('usage.tokens.cacheRead')
    && !unattributed('poolId')

  // 跨池合计还需要金额能换算到共同单位。
  const crossPoolTotal = costStatistics
    && e.cost?.asUsdMicro != null
    && !unreliable('cost.asUsdMicro')

  return {
    costStatistics,
    reconciliation,
    poolAttribution:  !unattributed('poolId'),
    crossPoolTotal,
    shadowComparison: e.shadowCost !== null && !unreliable('shadowCost'),
    display:          true,
  }
}
```

字段路径统一带用途前缀：`usage.tokens.*`、`usage.external.*`、`pricing`、`cost`。

**宿主要求的取数约束**（实测，见 [archive/evidence/M1-host-usage-fields](archive/evidence/M1-host-usage-fields.md)）：

- 路由从事件 `data.message.source.{provider, model}` 取；`model/selection` 只在切换时出现，配对会漏。
- `assistant/attempt` 的 `usage` 恒为 0，必须显式跳过，否则产生 0 成本行污染分母。
- `llm/retry` 只作解释用，不产生账本行。

语义边界：

- `substituted` **不阻断任何能力**——偏差方向已知，可由对账修正。
- `inferred` **只阻断 `reconciliation` 与 `poolAttribution`**：总额仍正确，但按池对账需要确定的池归属。`costStatistics` 不受影响。
- `estimated` 与 `unavailable` 阻断对应字段参与统计：估算无界或值缺失时，任何合计都会污染下游。
- 新增用途＝加一条规则；新增来源变体＝已有规则默认按「非权威」处理，不需逐个改。

**为什么缓存价缺失不替代**（实测推翻原设计，见 [M1-schema-computation §2.10](archive/evidence/M1-schema-computation.md#210-缓存价缺失不能按-input-替代)）：
原设计让缓存价缺失时按 `input` 价计，标 `substituted` / `bias: 'over'`，
理由是「偏差方向已知，且 `substituted` 不阻断能力」。实测不成立：

- **偏差量级不是一个数量级**：`input` 价是 `cacheRead` 价的 **5–50 倍**
  （Haiku 10×、Sonnet 20×、DeepSeek 50×）。按 749 条真实数据全量替代，
  合计从 `$7.235` 涨到 `$41.665`，**+476%**。
- **偏差方向不总是 `over`**：`cacheWrite` 价可以高于 `input` 价
  （Haiku `0.125` vs `0.1`），替代反而**低估 18%**。`bias: 'over'` 这个声明本身就是错的。
- **96% 的行受影响**（749 里 723 条），这不是边缘情况；而 `substituted`
  不阻断 `costStatistics`，意味着这 476% 会直接进 KPI-1/KPI-2。

所以改为**不产生金额**：缓存价缺失时报 `PRICING_UNPRICED_USAGE`，`cost = null`。
「没有数」比「错得离谱的数」更容易被发现和修复。
`substituted` 保留给真正有界的情形（如旧版快照降级，`bias: 'unknown'`）。

**池归属的标注条件**（避免每行都带 provenance）：按配置顺序解析出唯一池时不标 provenance——那是确定性推导；只有「无匹配池」「多候选无法判定」才标 `inferred`。否则 AC-DATA-12 的零开销承诺无法成立。

KPI-1 与 KPI-2 的口径由此派生：KPI-1 的分子是 `costStatistics` 为真的行数，KPI-2 的输入只取 `reconciliation` 为真的行。

### R-7 定价加载与可选刷新

按 [ADR-0013](08-adr/0013-architecture-simplification.md)，默认以**本地价表为主、联网刷新为可选**：

- **默认源（零网络依赖）**：插件启动时以及 `llm/models-updated` 时，从**宿主内置目录**（`host-catalog`）归一化快照，并叠加本地 `manual` 覆写文件（自定义折扣/未收录模型）。
- **可选联网源**：仅当站点配置了外部 `newapi`/`openrouter`/`json` 源时启用周期（P-01）+ 手动 `/ledger refresh`；**单飞**：并发触发复用同一个进行中的刷新。
- 凭据每次联网刷新时经 `ctx.credentials.resolve(ref)` 解析，**不缓存**（C-6）；纯本地源不触碰凭据。
- 网络边界（仅联网源）：仅限 `safety.allowedHosts` 内的 `https` 主机；禁止跨主机重定向；响应大小上限 P-13；超时 P-12；失败按 P-14 退避。
- 成功：规范化内容的 `hash` 与最新快照相同 → 只更新指针的 `fetchedAt`，**不产生新版本**；不同 → 写不可变快照 `v(N+1)`。
- 失败：保留旧快照，指针标 `stale`（`stale` 只存在于指针，快照本体不带易变字段）。
- 刷新不改变路由（R-8），只影响后续记账与路线可用性判定。

### R-8 不变量：价格不是方向盘

价格、折扣、倍率、`creditValue` 只能用于三件事：**记账、可用性判定（下线→降级）、性价比提示**。**不得**用于决定 `role`、`lane`、路线或池状态。

额度与到期属于**池状态**，不是价格，可以按 R-3 影响槽位。任何「按价格自动选模型」的需求，必须先改本规则并记 ADR（[ADR-0007](08-adr/0007-price-is-not-the-steering-wheel.md)）。

### R-9 接缝探测与降级

- 插件启动时，以及每次 `llm/adapters-updated` 后，探测 [03 §1](03-INTERFACE.md#1-宿主接缝注册表) 里标为 `required` 的接缝（存在性与形状）。
- 任一 `required` 接缝缺失 → 依赖它的上下文停用：缺 `agent.model.select` → route 停用，进入只读模式；缺存储 domain → ledger 退化为内存缓冲并提示；缺凭据服务 → pricing 停用。同时写审计 `SEAM_MISSING`（含接缝名）。**永不半切换。**
- 版本：包声明 `engines.dsh`，不满足时由宿主拒绝安装/启动（宿主行为，见 [03 §7](03-INTERFACE.md#7-兼容与升级)）。

### R-10 会话元数据与角色解析

- 角色默认**自动推断**，不要求日常手工标注（[ADR-0013](08-adr/0013-architecture-simplification.md)）：
  `role = SessionProfile.role ?? workspaces[命中].role ?? presetRole ?? defaults.role`；`highValue` 同理，缺省 `false`。
- `SessionProfile` 持久化在 `cost_ledger.sessions` 表中；用户仅在需要临时覆写时经 `/ledger label` 写入。
- `workspaces[]` 按配置顺序匹配会话工作目录（`agent.session.header.cwd`）的 glob，**首个命中生效**。命中规则里的 `allowedProviders` 限制 router 只能在这些 provider 内选择；**空列表＝不切换**，一律使用部署默认（T-2）。
- 角色解析是**会话级**的：自代理会话与父会话一样按 `cwd` → `workspaces[]` → `defaults` 解析（NG-8「不按子代理自动解析角色」仍成立）。
- **子代理独立路由，不继承父路线**（2026-12-16 修订 [ADR-0010](08-adr/0010-session-as-unit.md) / [ADR-0015](08-adr/0015-unified-preferences-panel.md)）：每个会话（主代理或子代理）按自己的 `role + window + origin` 命中规则；`header.origin`/`delegationDepth` 用于判定 `origin` 并驱动 `match.origin`，也用于账本归因。真机早已观测到插件对子代理会话独立切换（[证据](archive/evidence/M2-subagent-routing.md)），本轮把该行为写成决策并补上配置能力。
- **主/子与路线来源可分账**：账本行带 `origin`/`parentSession`/`delegationDepth`/`routeSource`（[04 §3](04-DATA.md#3-schema-v1)），面板据此给出主代理／子代理各自的花费与节省；只有 `routeSource = plugin` 的行算作自动接管的功劳。旧行缺字段归「未知」，不编造；在线新会话若内存 header 尚未带默认 `delegationDepth: 0`，按 host 语义（非 subagent 即主代理）在写入时补 0（见 04 §4 规则 7b）。

### R-11 切换准入

- **三态闸**：`manual`（`reason === 'locked'`，用户显式锁定且锁定的路线可用）→ **三道闸全部跳过**；`failover`（降级链，**仅当前路线确实不可用**）→ 全部跳过；当前路线仍可用时执行侧按 `proactive` 重判并依次过下面三道（见 R-4「执行侧的准入判定」）；`proactive` → 依次过下面三道。判 `reason` 而不是「`policy.lane` 是否锁定」：锁定但锁定候选不可用时会走降级链，再按当前路线是否可用重判，不能一概当成用户意图放行。
- **迟滞检查**（仅主动策略切换，当前路线确实不可用的故障降级跳过）：`SWITCH_COOLDOWN` → 距该会话上次主动切换不足 P-21 → 拒绝。诊断里带 `sinceLastSwitchMs` / `cooldownMs`。排在经济性之前——便宜的检查先做。
- **经济性检查**（仅主动策略切换，当前路线确实不可用的故障降级跳过）：`REWARM_NOT_WORTH_IT` → 拒绝本次主动切换。判据见 R-4；诊断里带 `reWarmCost` / `savingPerRequest` / `breakEvenRequests` / `horizon`。算不出时诊断记 `economicsUnavailable`（与策略性拒绝区分开），并落到下一条。
- **长会话检查**（**仅在经济性算不出时**）：会话已跑完一个回合（`ROUTE_SWITCH_SESSION_STARTED`）→ 拒绝本次主动切换，除非 `policy.switchOnSteering: true`。**上下文长度不在此列**——见上文 R-4 的说明，上下文管理归宿主的 `compaction-basic`。
- **窗口预检**（保守估算）：目标路线的 `contextWindow` 经 `ctx.llm.resolveModelInfo()` 解析；若 `ctx.tokenMeter` 估算的当前上下文 + P-17 超过目标窗口 → 拒绝本次切换，保持当前路线，审计 `ROUTE_SWITCH_PRECHECK`。
- **事后兜底**：切换生效后的下一次请求若以 `MODEL_SWITCH_COMPACTION_FAILED` 失败 → 立即 `select()` 回切上一路线，审计 `ROUTE_SWITCH_COMPACTION_FAILED`，并让该目标路线对此会话冷却 P-06。
- 预检只是估算，**不等于宿主的判定**；事后兜底才是安全网（失败出现的位置见 Q-6）。
- 另需满足：目标路线未在冷却中、所属池可用、未超 R-4 的切换上限。

## 4. 生命周期与所有权

| 对象 | 谁创建 | 谁注册 | 何时结束 | 谁清理 | 作用域 |
|---|---|---|---|---|---|
| `PriceSnapshot` | ledger（加载宿主目录 / 本地覆写 / 可选刷新） | `cost_ledger.snapshots` | 不结束（不可变） | 保留策略（P-10、P-11；账本引用者强制保留） | 每账户每 provider |
| `SnapshotPointer` | ledger | `cost_ledger.snapshots` | 不结束 | — | 每账户每 provider |
| `RefreshRun` | 定时器 / `/ledger refresh`（仅联网源） | ledger 单飞槽位 | 响应、超时或取消 | `finally` 清槽 | 每账户 |
| `SessionProfile` | `/ledger label`（仅临时覆写） | `cost_ledger.sessions` | 不结束 | 随会话保留，无自动清理 | 每会话 |
| 路线冷却、额度证据 | router | 内存 | P-06 到期 | 随 fiber 卸载 | 每路线 / 每池 |
| `HourBucket` | ledger（首次写入该小时） | `cost_ledger.buckets` | 按需保留（不再强制定时封存） | P-09 之后清理 | 每 UTC 小时 |
| `AuditEntry` | router / ledger | `cost_ledger.audit` | 不结束 | P-16 | 每月桶 |
| `BackfillRun` | `/ledger backfill` | ledger 单飞槽位 | 完成或取消 | `finally` 清槽 | 全局 |

插件的定时器一律用 `ctx.interval`（fiber 作用域，卸载自动清理），**不使用** DSH `schedule` 子系统——后者的语义是「给会话投递提醒」。

## 5. 事件

单进程内模块之间直接函数调用，**不维护插件内部事件总线**（[ADR-0013](08-adr/0013-architecture-simplification.md)）。

**消费的宿主事件**（接缝细节见 [03 §1](03-INTERFACE.md#1-宿主接缝注册表)）：`session/event`（已提交事件：`assistant/message`、`turn/end`、`model/selection`）、`agent/created`（新会话/新 spawn 首请求前初始化选路）、`agent/turn-stopping`（Q-1 的候选挂载点）、`agent/request-error`（waterfall：切换失败冷却；始终 `next()`）、`llm/adapters-updated`、`llm/models-updated`、`credentials/reference-updated`。

## 6. 时序

### 6.1 价表加载（默认本地）与可选联网刷新

```mermaid
sequenceDiagram
  autonumber
  participant T as 启动 / llm/models-updated / 命令
  participant L as ledger
  participant H as 宿主目录 + manual 覆写
  participant C as ctx.credentials（仅联网源）
  participant W as 站点（仅联网源）
  participant ST as cost_ledger.snapshots
  T->>L: loadSnapshot(account)
  L->>H: 读宿主目录 + 本地覆写
  H-->>L: 原始价表
  L->>L: 归一化 + 校验（单位 / 字段）
  alt 配了可选联网源
    L->>C: resolve(ref)（每次解析，不缓存）
    L->>W: GET 定价接口（白名单 / ETag / 超时 / 不跟随跨主机重定向）
    alt 成功且内容有变化
      W-->>L: 原始定价
      L->>ST: 写入不可变快照 v(N+1) 并更新指针
    else 成功但 hash 不变（含 304）
      L->>ST: 只更新指针 fetchedAt
    else 失败
      L->>ST: 指针标 stale
    end
  else 纯本地
    L->>ST: 内容有变化才写新版本，否则只更新 fetchedAt
  end
```

### 6.2 轮次边界决策与生效

```mermaid
sequenceDiagram
  autonumber
  participant H as 宿主（回合 N 结束）
  participant R as router
  participant L as ledger
  participant A as agent.model
  H->>R: 回合边界（挂载点见 Q-1）
  R->>L: 读持久化会话元数据（sessions）
  R->>R: role = R-10(元数据, session.header.cwd, preset)
  R->>R: window = R-1(now)；池确定性状态 = R-3(配置, now)
  R->>L: 读快照路线可用性（只读）
  R->>R: lane = R-2 / R-3；target = routes[role][lane]；不可用则按 R-5 取降级路线
  alt target 与当前路线不同
    R->>R: R-11 准入（manual 放行；failover 仅当前路线不可用时放行；proactive：冷却 → 经济性 → 经济性算不出时的长会话闸）
    alt 通过
      R->>A: select(target)
      R->>L: appendAudit(switch)
    else 拒绝
      R->>R: 写诊断 route-switch-denied（原因码）
    end
  else 保持
    R-->>H: 无操作（不写审计噪声）
  end
```

> **挂载点（ADR-0001 修订）**：新会话/新 spawn 在 `agent/created`（仅 `startup`）首请求前初始化选路；后续轮次由 `agent/turn-stopping`（serial，Q-1 已验证作用于下一回合首个 step）调整；`resume/clear/compact` 不在初始化时切换。`session/event` 的 `turn/end` 只用于记账/统计与冷却，不用于主动切换。

### 6.3 一次调用的记账

```mermaid
sequenceDiagram
  autonumber
  participant H as 宿主 session/event
  participant L as ledger
  participant K as shared kernel
  participant ST as cost_ledger 存储
  H->>L: assistant/message（usage?、seq、time）
  L->>L: 幂等键 (sessionId, seq) 已存在 → 丢弃
  L->>ST: 读 sessions 持久化元数据（无则现场推导）
  L->>K: 按 event.time 与 cwd 推导 role / lane / localDate / poolState
  L->>L: 选快照 → settle(usage) 计价并算影子成本
  L->>ST: 单写者队列 append 到 buckets 小时桶
  Note over L: 价缺失 → cost=null；usage 缺失 → tokenMeter 估算标 estimated；写失败 → 缓冲重试并记 LedgerGap
```

### 6.4 额度类失败的处理

```mermaid
sequenceDiagram
  autonumber
  participant H as 宿主 session/event
  participant R as router
  participant L as ledger
  participant A as agent.model
  H->>R: turn/end{reason: error, code: QUOTA}
  R->>R: 该路线冷却 P-06（内存）
  opt 同池不同路线冷却数达到 P-07
    R->>L: appendAudit(quota-failure，提示疑似耗尽)
  end
  R->>R: R-5 取降级链里下一个可用路线（不受任何保护限制）
  R->>A: select(下一路线)
  R->>L: appendAudit(quota-failure、switch)
  Note over H,R: 失败的回合已结束；重发时已是新路线
```

## 7. 故障域

| 域 | 失败表现 | 降级行为 | 规则 |
|---|---|---|---|
| 宿主目录 / 本地覆写 | 覆写文件语法错或缺单价 | 拒绝加载非法覆写、保留旧快照；缺单价行 `cost=null` | R-6、R-7 |
| 外部网络（可选联网源） | 超时 / 401 / 字段变更 / 越界重定向 | 保留旧快照标 `stale`；路由不变 | R-7 |
| 凭据解析（仅联网源） | `resolve` 返回 `undefined` | 该账户刷新失败，其余不受影响；本地源不受影响 | R-7、R-9 |
| 存储写入 | 磁盘满 / 写失败 / 单元状态未知 | 内存缓冲重试，超限丢最旧并记 `LedgerGap`；不阻断会话；`unknown-state` 时关闭 domain 并只读 | R-6 |
| `select()` 接缝 | 抛错 / 被拒 | 保持当前路线 + 告警，本回合继续 | R-5 |
| 压缩校验 | `MODEL_SWITCH_COMPACTION_FAILED` | 回切上一路线，目标路线冷却 P-06 | R-11 |
| 额度类失败 | `QUOTA` / `ACCOUNT_QUOTA` | 路线冷却 P-06、降级链；不自动改池状态 | R-3、R-5 |
| 宿主升级 / 接缝缺失 | 接缝不存在或形状变化 | 依赖它的模块停用，只读；写 `SEAM_MISSING` 审计 | R-9 |
| 客户端 UI | 面板异常 | Host 不受影响（面板只读 `/ledger --json` 快照；配置写经宿主 settings 校验与回滚） | — |

**部署**：一个 bundle，两个插件行（Host 侧 + Client 侧）。无外部服务、无数据库；存储走 DSH 的 storage domain（见 [04-DATA](04-DATA.md)）。`policy.enabled` 默认 `false`（M1 只读）；插件卸载＝完整回滚到部署默认模型。

## 验证清单

本表是 02 的规则到验收的映射（验收正文只在 [07](07-ACCEPTANCE.md)）。

| 规则 | 验收 |
|---|---|
| R-1 时段判定 | AC-FUNC-01 |
| R-2 槽位与路线 | AC-FUNC-02 |
| R-3 池与池状态 | AC-FUNC-03 |
| R-4 生效粒度 | AC-FUNC-04、AC-FUNC-05 |
| R-5 降级 | AC-FUNC-06、AC-REL-01 |
| R-6 记账 | AC-DATA-01、AC-DATA-02、AC-DATA-03、AC-DATA-04、AC-DATA-12、AC-DATA-13 |
| R-6a 能力判定 | AC-DATA-11 |
| R-7 刷新 | AC-FUNC-07、AC-FUNC-08、AC-SEC-04 |
| R-8 价格不是方向盘 | AC-FUNC-09 |
| R-9 接缝探测与降级 | AC-FUNC-10、AC-COMPAT-01 |
| R-10 会话标注与角色 | AC-FUNC-02、AC-SEC-02 |
| R-11 切换准入 | AC-FUNC-11 |
