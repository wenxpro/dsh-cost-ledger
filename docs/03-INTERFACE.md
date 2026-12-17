---
status: Draft
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-17
review-by: 2026-12-31
---

# 03 · 接口

## 1. 宿主接缝注册表

本表是**唯一**的接缝清单：状态、契约锚点、核对日期都在这里。别名「已核」不再使用——锚点本身就是可复核性。

状态取值：`已核`（读过安装版文档/源码，锚点可复核）、`已用`（M0 实测通过）、`待核`（知道存在但形状未确认）。`必须` 列标明首次需要的里程碑。

| 接缝 | 用途 | 契约要点 | 锚点（`dsh@0.2.2-rc.5`） | 核对 | 状态 | 必须 |
|---|---|---|---|---|---|---|
| `agent.model.select({provider, model, reasoningEffort?})` | 切换路线 | 作用于「尚未开始准备的下一步」；记录 `model/selection`；等值 no-op | `dsh-agent` README「Select a model」 | 2026-11-30 | 已核 | M2 |
| `agent.model.current()` | 读当前路线 | 返回分离副本，读不改变选择 | 同上 | 2026-11-30 | 已核 | M2 |
| `agent.session.header` | 取会话 `cwd`（R-10 匹配工作区规则） | `readonly header: SessionHeader`；`SessionHeader.cwd` 已校验 | dsh `subsystems/core.md:67`、`:483`、`:49` | 2026-11-30 | 已核 | M2 |
| `session.header` 的自代理字段 | 识别自代理与父子关系（路由 `origin` 匹配 + 归因） | `origin?: 'subagent'`、`parentSession?: SessionId`、`delegationDepth?: number`、`isSeeded: boolean`、`agentPreset?: string`；仅凭 `parentSession` 存在不算自代理，要看 `origin` | `dsh-session` `lib/types/types.d.ts:59-99` | 2026-12-15 | 已用 | M2 |
| `agent/turn-stopping` | 轮次边界的候选挂载点（Q-1） | serial；回合无工具/steering 续接时触发，在最后一次 steering drain **之前**；载荷 `{agent, turn, signal}`；自代理子会话同样触发（2026-12-15 真机） | dsh `subsystems/core.md:406`、`:1092-1114` | 2026-11-30 | 已核 | M2 |
| `agent/created` | 新会话/新 spawn 子代理首请求前初始化选路（ADR-0018 后续、ADR-0001 修订） | serial；payload `{agent, source, signal}`；`source ∈ {startup, resume, clear, compact}`；在释放排队输入前触发、`agent.model.select()` 可用；插件只处理 `startup`，异常只记日志不抛 | `dsh-agent/src/runtime-types.ts:291`、`dsh-agent/src/index.ts:619-640`、`dsh-agent-loop/README.zh.md:89` | 2026-12-17 | 已用 | — |
| `agent/request-error` | 切换失败回切与冷却（waterfall 观察者） | waterfall；插件只在 `MODEL_SWITCH_COMPACTION_FAILED` 时读取 `lastAttemptedRoute`（无则记目标未知、未冷却）冷却目标并写审计，其余情况与处理后始终 `next()`，绝不返回 `{kind:'retry'}` | dsh `subsystems/core.md:399`；`dsh-llm-retry/lib/index.js:159-183`；`dsh-compaction-basic/lib/index.js:857-871` | 2026-12-17 | 已用 | M2 |
| `session/event` 订阅 | 已提交事件：`assistant/message`、`turn/end`、`model/selection` | 事件信封有单调 `seq`（`seq = log.length`）；`assistant/message.usage` 可选；`assistant/attempt` 不含 usage；`turn/end` 带 `reason`，错误形状 `{kind:'error', error:LlmFailure{code}}` | dsh `subsystems/session-projection.md:235`；`persistence-catalog.md:230`、`:302-316`、`:282-290`、`:1251-1266`、`:700`；`session.md:728-740` | 2026-11-30 | 已核（载荷）／待核（第三方订阅 API 形态，见 Q-10） | M1 |
| `ctx.tokenMeter` | usage 缺失时估算；R-11 预检 | 重放式估算，确定性、无模型调用 | `dsh-token-meter` README「Summary」 | 2026-11-30 | 已核 | M1 |
| `ctx.credentials.resolve/describe` | 解析站点密钥 | 引用是环境变量名；**每次操作重新解析、不缓存**；`describe` 不暴露值 | dsh `subsystems/credentials.md:21`、`:137-151` | 2026-11-30 | 已核 | M1 |
| `ctx.commands.register` | `/ledger` 命令 | 单层 slash 命令，`name` 小写无前缀；子命令由 handler 解析 `rawInput`；返回注销 disposer | dsh `subsystems/commands.md:35-52`、`:133-143` | 2026-11-30 | 已核 | M1 |
| `ctx.storage` + `defineDomain` | 快照、账本、审计、标注 | `kv` 是唯一操作组；`layout: single/per-record`；单元不串行并发写；`compatibleVersions` 宽容读取、不重写旧数据 | dsh `subsystems/storage.md:47`、`:51-92`、`:100-106` | 2026-11-30 | 已核 | M1 |
| `ctx.interval` | 刷新、维护、退避 | fiber 作用域，卸载自动清理 | `cordis-plugin-timer` README | 2026-11-30 | 已核 | M1 |
| 插件 Config live 字段 | 配置表单 | `policy.mode`/`policy.lock` 声明 `.volatile()`；宿主 `settings.mutate`/`ctx.configForms` 写 profile patch（追加顶层覆盖行，`applyEntryPatches` 整块替换 `config`）并经 `loader/volatile-update` 热更新（不重启）；与自定义 `settings.section` 面板可共存（[ADR-0018](08-adr/0018-preference-configuration.md)） | dsh `cookbook/adding-a-settings-card.md`、`dsh-settings`/`dsh-config-editor` 源码 | 2026-12-17 | 已用 | M1 |
| `ctx.llm.listModels/resolveModelInfo` + `llm/models-updated` | 路线可用性、`contextWindow`（R-11 预检）、切换时校验目标 `reasoning.efforts` 以保留/映射 `reasoningEffort`（R-4） | 目录由 adapter 声明；事件载荷为空，消费者自行重读。`resolveModelInfo()` 返回的 `reasoning` 含按升级顺序排列的 `efforts[]` 与可选 `defaultEffort`；不在列表里的显式 effort 会被 `resolveReasoningLevel()` 拒为 `UNSUPPORTED_REASONING_EFFORT` | dsh `subsystems/llm-streaming.md:1219`、`:1198`；`dsh-llm-pi-ai/lib/index.js:305-314`、`:1917-1948`、`:2053-2069` | 2026-12-15 | 已核（源码）／单测 | M2 |
| `agentDefaultModel.currentSelection()` | 降级链终点（只看不写） | 返回分离副本 | `dsh-agent-default-model` README | 2026-11-30 | 已核 | M2 |
| `llm/stream` | **禁止改写** | Loop 构造的请求深冻结、只读；监听器只读不写 | dsh `subsystems/llm-streaming.md:1236-1253` | 2026-11-30 | 已核（约束） | — |
| `agent/request` | **禁止使用** | 已废弃；要求保持 provider/model/effort 三元组不变 | `dsh-agent` README「Intercept or observe work in flight」 | 2026-11-30 | 已核（约束） | — |
| `agentDefaultModel.saveSelection()` | **禁止用于路由** | 会写 profile 的 patch 文件（真实副作用）；用于时段切换＝每天改写用户配置 | `dsh-agent-default-model` README「Summary」 | 2026-11-30 | 已核（约束） | — |
| `subagent/start`、`subagent/end` + `agentOptions` | **不做子代理路线绑定** | 两个事件都是 emit（只观测）；`agentOptions` 是请求字段，由发起方提供，插件无拦截接缝。**2026-12-15 真机**：两事件可 `ctx.on` 订阅（`start` 载荷 `{runId, provider, parentSessionId, id, local}`，`end` 另带 `stopReason`/`lastAssistantMessage`）；`tool-subagent` 的配置级 `agentOptions` 能把自代理钉在指定路线 | dsh `subsystems/subagent.md:638-640`、`:695-697`、`:104-111`；`dsh-tool-subagent/lib/index.js:295-309`、`:433-465` | 2026-12-15 | 已核（约束）／已用（观测与钉住） | — |
| session `plugin:` records | **不采用** | 仅限 experimental 包，不属于已发布 schema | dsh `subsystems/session.md:788-808` | 2026-11-30 | 已核（约束） | — |
| 历史会话读取（回填） | `backfill` 需要读历史 `assistant/message` | 用 `readColdSessionLog(persistence, sessionId)`：只读、不夺权、不改存储；已补齐中断回合的虚拟 closer | `dsh-session-query` `cold-read.d.ts`：`readColdSessionLog` | 2026-12-01 | 已用 | M1 |

**红线**：不得在 `llm/stream` 或 `agent/request` 上改写模型；不得用 `saveSelection()` 做时段切换；不得依赖 experimental 能力。

## 2. 插件配置

一次配置即一份策略，单一事实源是宿主 profile 配置（ADR-0018）；当前 `policy.mode` 与 `policy.lock` 声明为 live 字段，可经宿主配置表单/面板热更新，其余字段修改后需宿主重载或重启。示例中的 provider/model 为字段说明，实际以宿主配置为准；任意 provider 的模型、价格、自动规则与固定策略可用 `catalogFile` 指向一份 `models.yaml`（见 [09-MODEL-CATALOG](09-MODEL-CATALOG.md)）。

```yaml
policy:
  mode: auto                    # 唯一规则模型（ADR-0014/0015）：auto | locked | off；auto/locked 即接管，off 只读（volatile）
  lock: null                    # mode: locked 时填 candidate id 或 { role: candidateId }（volatile）
  switchOnSteering: false       # 经济性算不出时的退路闸：已跑完一回合的会话是否仍允许主动切换（默认否；经济性可算时以经济性为准）
  # 旧写法（兼容输入，加载时编译为偏好规则，不再有第二套解析器）：
  # enabled: true / lane: auto|preferred|recommended / fallback: [preferred, recommended, deploy-default]
  # 注：曾有的 cachePrefixProtectTokens（P-19）已移除。上下文长度不参与路由
  # 准入——那是宿主 compaction-basic 按 thresholdRatio 管的。插件只把
  # contextPressure 的数字展示在面板诊断折叠区里。

windows:
  tz: Asia/Shanghai
  offPeak:
    # 每条窗口的 days 都是「起点日」；SU 在列表里，周一凌晨才被覆盖（R-1）
    - { days: [SU,MO,TU,WE,TH,FR], from: '22:00', to: '08:00' }
    - { days: [SA,SU], allDay: true }

locale: zh                      # /ledger 文本默认语言：zh | en（面板跟随宿主当前 locale）

# 通用模型目录（可选）：一份 models.yaml 声明 models/pricing/routing/accounts；
# 目录提供默认值，本文件显式写出的 candidates/preferences/baseline/accounts/policy 覆盖同名项。
catalogFile: ''                 # 如 ~/.dsh/cost-ledger/models.yaml

routes:                         # 旧槽位写法（兼容输入）：加载时编译为下面的偏好规则
  design:
    preferred:   { provider: commandcode-claude, model: claude-opus-5-5, reasoningEffort: max }
    recommended: { provider: commandcode, model: deepseek/deepseek-v4-pro }
    qualityFloor: { attested: true, note: 'v4-pro 能改代码，但不做架构决策' }
  execute:
    preferred:   { provider: commandcode, model: deepseek/deepseek-v4-pro }
    recommended: { provider: commandcode, model: z-ai/glm-5.3-flash }
    qualityFloor: { attested: true, note: 'v4-pro 与 glm-5.3-flash 都能跑测试与改代码' }

# ── 偏好规则（ADR-0014/0015，唯一规则模型；配了 preferences[role] 时忽略同名 routes[role]）──
candidates:
  ds-flash:  { provider: commandcode, model: deepseek/deepseek-v4.1-flash }
  hy4-flash: { provider: commandcode, model: tencent/hy4-flash }
  glm-flash: { provider: commandcode, model: z-ai/glm-5.3-flash }
  v4-pro:    { provider: commandcode, model: deepseek/deepseek-v4-pro }

preferences:
  execute:
    qualityFloor: { attested: true }
    rules:
      - match: { origin: subagent }         # 子代理独立规则（ADR-0010 修订 / ADR-0015）：main | subagent
        order: [glm-flash, hy4-flash]
      - match: { window: offPeak }
        order: [ds-flash, hy4-flash, glm-flash]
      - match: { window: peak }
        order: [hy4-flash, ds-flash, glm-flash]
      - order: [ds-flash, hy4-flash]        # match 缺省 = 默认规则
  design:
    qualityFloor: { attested: true }
    rules:
      - order: [v4-pro, ds-flash]

baseline: ds-flash                            # 影子基准；或 { execute: ds-flash, design: v4-pro }
  # 统一模型的 mode/lock 已写进上面的 policy；旧 routes/lane/fallback 仅作兼容输入在加载时编译

defaults:
  role: execute
  allowedProviders: []          # 留空＝不限制；见 R-10

workspaces:
  - match: '/workspace/**'
    role: execute
    allowedProviders: [commandcode, commandcode-claude]   # 空列表＝该工作区一律用部署默认、不切换

accounts:
  - id: commandcode
    site: https://api.commandcode.ai
    credential: COMMANDCODE_API_KEY      # 环境变量名；每次刷新时解析，不缓存
    providers: [commandcode, commandcode-claude]
    # 顺序即归属优先级（R-6）：先是覆盖模型的订阅池，最后是兜底的 API 池
    pools:
      - id: cc-sub
        kind: subscription
        covers: ['claude-opus-5-5', 'claude-sonnet-5-5', 'deepseek/deepseek-v4-pro']
        periodEnd: '2026-12-15T00:00:00Z'
        creditValue: 0.02
        expiryWindowDays: 3
      - id: cc-api
        kind: api
        covers: ['*']
        discountFactor: 1

retention:
  ledgerDays: 180
  snapshotVersions: 24
  snapshotDays: 180
  auditDays: 180

priceSources:
  # 默认：直接读宿主内置目录 + 本地覆写文件，零网络依赖（ADR-0013）
  - id: cc-host
    account: commandcode
    kind: host-catalog            # 默认源：host-catalog | manual；可选联网：newapi | openrouter | json
  - id: cc-manual
    account: commandcode
    kind: manual
    file: ./prices/commandcode.yaml   # 本地覆写；也能为宿主目录未收录的 provider 建价

safety:
  allowedHosts: [api.commandcode.ai]   # 定价请求只能打这些主机（R-7）
```

**`manual` 的两种作用域**（两者都要）：

1. **覆盖已有 provider 的模型价**：同名规则整条替换，新模型追加。用于自定义折扣或修正宿主价。
2. **为宿主目录未收录的 provider 建价**。宿主内置目录只覆盖它认识的服务商（本机实测 44 个），
   自建网关（如 `commandcode`）不在其中。若只做覆盖，写进 `manual` 的价格会**静默无效**——
   调用方仍报 `PRICING_NO_RULE`，而配置看不出任何异常。

   因此 `manual.providers` 里出现、而宿主目录没有的 provider，会被建成独立快照
   （`fetchedAt` 取 epoch，表示一直有效）。

完整的分时价/阶梯价/external/倍率与自建 provider 定价入口是通用模型目录 `models.yaml`（[09-MODEL-CATALOG](09-MODEL-CATALOG.md)）；`manual` 保留为简单 token 单价覆写。

### 校验规则（保存即校验，不合格拒绝保存并给出原因）

| 规则 | 失败表现 | 规则来源 |
|---|---|---|
| 窗口语法：`days` 非空且合法、`from/to` 合法、`from != to`、`allDay` 不与时间并用、时区可解析 | 拒绝保存，保留上一份有效配置 | R-1 |
| 旧槽位输入：两条路线齐备且 provider/model 在目录中可解析；`provider ∈ accounts[].providers` | 拒绝保存，指出缺失项 | R-2、R-6 |
| 旧槽位输入：`recommended ≠ preferred` 时该角色 `qualityFloor.attested == true` | 拒绝保存，提示需用户声明 | R-2 |
| 偏好规则：`preferences[role].rules` 非空、`match.window ∈ {offPeak, peak}` 且 `match.origin ∈ {main, subagent}`、`order` 引用的 id 都存在于 `candidates` 且路线有 provider/model | 拒绝保存，指出错误码如 `preferences[execute][0]:unknown-candidate:hy4` | R-2 |
| 偏好规则：角色规则引用超过一条不同 `(provider, model)` 路线时 `qualityFloor.attested == true`；`baseline` / `policy.lock` 引用的 id 必须存在；`policy.mode ∈ {auto, locked, off}`；配了 `preferences` 时不能再配旧锁定 `policy.lane`；旧槽位输入编译后再校验一次 | 拒绝保存 | R-2 |
| 模型目录 `catalogFile`：YAML 语法、version、字段/币种/单位/条件/阈值、candidate 引用、`qualityFloor.attested`、`policy.lock`、账户池字段按 [09-MODEL-CATALOG](09-MODEL-CATALOG.md) 校验；显式配置覆盖目录默认值 | 拒绝配置，写入诊断 `config-rejected`（带字段路径） | R-2、R-6 |
| 每个 `covers` 里的模型至少被一个池覆盖（`'*'` 兜底除外） | 拒绝保存，指出未覆盖的模型 | R-6 |
| `discountFactor ∈ (0,1]`、`creditValue > 0`（若配置） | 拒绝保存 | R-3 |
| `policy.fallback` 末项为 `deploy-default` 或具体路线 | 拒绝保存 | R-5 |
| `accounts[].credential` 是非空的环境变量名，且能被 `describe()` 解析或明确未配置 | 保存但告警（未配置不阻断其余账户） | R-7、R-9 |
| `safety.allowedHosts` 全部为 `https` 主机 | 拒绝保存 | R-7 |

## 3. 定价源适配器接口

适配器只做「取原始数据 + 归一化」，不碰存储、不换算成美元、不读凭据明文。

```ts
export interface PriceSourceAdapter {
  readonly kind: 'host-catalog' | 'manual' | 'newapi' | 'openrouter' | 'json'

  /** 拉取原始数据；超时、大小、重定向由调用方（ledger 的网络边界）保证。 */
  fetch(input: FetchInput): Promise<FetchResult>

  /** 归一化为条目；无法解析必须抛 PricingError，不得返回空数组。 */
  normalize(raw: unknown, ctx: NormalizeContext): PriceEntry[]
}

export interface FetchInput {
  readonly baseUrl: string
  /** 已解析的密钥值；适配器不持有引用、不落日志。 */
  readonly secret?: string
  readonly etag?: string
  readonly signal: AbortSignal
}

export type FetchResult =
  | { readonly kind: 'ok'; readonly raw: unknown; readonly etag?: string }
  | { readonly kind: 'not-modified' }
  | { readonly kind: 'failed'; readonly error: PricingError }
```

### 归一化契约

| 字段 | 语义 | 缺省行为 |
|---|---|---|
| `provider` | 该快照描述哪个 provider 的价 | **必填**；适配器必须按 provider 分组归一化。同一个模型名在不同 provider 下单价不同（实测 1358 个模型 id 里 281 个重名、276 个单价不一致），只按模型名归一化是歧义的（[04 规则 11h](04-DATA.md#4-关键数据规则)） |
| `unit` | `per-token` / `ratio` / `quota` | 必填；判不出 → `PRICING_UNIT_UNRESOLVED` |
| `rules` | 规则集，每条含 `when` 条件与 `rates` 单价 | 必填；解析不出任一规则 → `PRICING_SHAPE_UNSUPPORTED` |
| `rates.tokens.input` / `.output` | 该规则下的输入/输出价 | 至少一条规则必须给出；缺的维度按 0 计 |
| `rates.tokens.cacheRead` / `.cacheWrite` | 缓存价 | **缺省＝未知**，不得写 0，也**不得用 `input` 价替代**。有用量却缺价 → `PRICING_UNPRICED_USAGE`，该行 `cost = null`。实测替代会产生 +476% 的系统性高估（[证据 §2.10](archive/evidence/M1-schema-computation.md#210-缓存价缺失不能按-input-替代)） |
| `rates.tokens.imageOutput` | 图片输出 token 的独立价 | 缺省＝图片 token 也按 `output` 计（宿主目录里 70 个模型单列此价）。**数量必须是 `output` 的子集**：`imageOutput <= output`，否则 `PRICING_INVALID_USAGE`；超了不得静默截断（宿主用 `Math.min`，我们选择报错） |
| `rates.external` | 非 token 计量单价，键同 `ExternalUnit` | 缺省＝该源不提供此类计量 |
| `modifiers` | 具名倍率 | 缺省＝无修正；必须原样进入账本行的 `pricing.modifiers` |
| `entries[].availability` | `ok` / `deprecated` / `unknown` | 缺省 `unknown` |

**条件表达**：`when` 的条件全满足才命中；**命中的规则全部相加，不是取首个**（[ADR-0012](08-adr/0012-pricing-rule-shape.md)）。至少要能表达 `promptTokensAtLeast` / `promptTokensBelow`（分段计价）与 `window`（时段），依据见 [archive/evidence/M1-pricing-shapes.md](archive/evidence/M1-pricing-shapes.md)。

**维度缺失 ≠ 不命中**：上下文没有某个维度时（如宿主不透出 `cacheDuration`），该条件**不参与约束**，而不是判为不命中。若判不命中，整条规则连同它提供的单价一起消失，该行 `cost = null`——把「不知道」变成「算不出」，是账本缺口而非保守估计。主流实现同取向（LiteLLM 对无 TTL 明细的缓存写按基础价计，不返回空）。

**分段阈值的边界换算**：两个上游来源的写法不同，归一化时必须对齐到我们 `>=` 的语义——

| 来源 | 写法 | 含义 |
|---|---|---|
| 宿主 pi-ai 目录 | `tiers: [{ inputTokensAbove: 100000 }]` | **严格大于** 100000 |
| Command Code 目录 | `contextTiers: [{ maxContext: 1e5 }]` | **含上界**（≤ 100000） |

因此 `inputTokensAbove: N` 归一化为 `promptTokensAtLeast: N + 1`，`maxContext: N` 归一化为 `promptTokensBelow: N + 1`。不换算会在阈值那一 token 上判错档。

**单位与换算**：金额的 `unit` 由源声明（`usd`、`ccu:<站点>`、`points:<站点>` 等），不是一个封闭枚举。换算率来自源配置或池配置（[ADR-0005](08-adr/0005-pricing-source-adapters.md)），结果写入 `Money.asUsdMicro`；换算率未知时该字段缺省，该行不进跨池合计。`manual` 源是用户维护的本地文件，仍走同一归一化契约，因此对账逻辑与接口源一致。

## 4. 命令与 UI 契约

命令名是单层 slash 命令，子命令由 handler 解析（见 §1 的 `ctx.commands` 行）。

| 命令 | 行为 | 归属 | 失败 |
|---|---|---|---|
| `/ledger [--locale zh\|en]` | 只打印简短摘要：今日金额/行数、谷段/峰段行数、异常清单、指向「设置 → 成本账本」；`--locale` 覆盖默认语言 | router / ledger | 总能返回（只读） |
| `/ledger --json [--locale zh\|en]` | **面板内部数据入口**：返回 `buildPanelData()` 的结构化 JSON，契约 `dcl-panel/2`（今日/基准/节省/主-子代理/委派/归属/策略/详情分组/近 30 天历史（含按单位图表）/折叠诊断）；不再有 `/ledger status` 全文 | router / ledger | 总能返回（只读） |
| `/ledger refresh` | 重读宿主目录 + `manual` + 抓取缓存，返回「provider 数 / 规则数」 | ledger | 保留旧快照 |
| `/ledger refresh <provider> <url>` | 抓取定价页 → **当前会话模型**抽取四价 → 四关校验 → 通过才更新缓存 | ledger | 整份拒绝，缓存保持上一版 |
| `/ledger refresh` 的持久化 | 配置 `scrapedPricesFile` 时写回该文件（原子替换、0600）；未配置时只留内存 | ledger | 文件在运行期被外部改过则拒绝覆盖 |
| `/ledger label role=design [highValue=true]` | 临时覆写当前会话元数据（持久化到 `sessions` 表；日常由工作区/预设自动推断） | ledger | 值非法则拒绝 |
| `/ledger backfill [since]` | 从历史会话日志重建账本行（幂等） | ledger | 报告跳过数与原因 |
| `/ledger export [from] [to]` | 导出账本 JSON（默认脱敏会话 ID；供离线对账与备份） | ledger | 写文件失败则报错 |
| `/ledger audit [n]` | 最近 n 条审计 | ledger | 只读 |

> `/ledger status` 已按 [ADR-0015](08-adr/0015-unified-preferences-panel.md) 移除；`/ledger calibrate` 与 `/ledger outcome` 已按 [ADR-0013](08-adr/0013-architecture-simplification.md) 取消/延后，不再要求日常人工录入。

UI：设置页「成本账本」面板（`settings.section`）通过 `/ledger --json --locale <id>` 取 `dcl-panel/2` 结构化数据：首屏依次是今日收益卡（今日金额 + 基准行 + 毛节省/重灌代价/净节省）、主/子代理分账、「路由策略」卡与近 30 天卡（总额 + 毛额口径标注 + 并入的趋势图，不再单独成卡）；详细数据内含近 30 天明细、概览、时段、账本（不再有策略区）；诊断折叠区；异常置顶「要看的」。面板跟随宿主当前语言。路由策略卡展示 `strategy.head` 当前生效状态、配置来源、模式控件（自定义分段胶囊：auto/locked/off，`role="radiogroup"`，支持方向键/Home/End；不使用原生 `select`）、只读与保存提示，以及一张**候选 × 时段**表：行是候选（规则在用的在前、目录其余在后，当前锁定值不在其中也会补入），列是谷段/峰段/默认，格子直接写「优先 / 备选 / —」而不用箭头，基准标在对应候选行上；`locked` 且表单可写时行首为单选（点选按角色写 `policy.lock`），auto/off 下只读；主/子规则不同时按主代理展示并给出提示。单价进悬停提示、只有选中项单独显示一行（USD / 1M tokens，来自 `strategy.candidatePrices` 只增可选字段：候选目录里每条路线的基础档单价，按候选 id 索引，只有高档规则时不写价，缺价写 null 不写 0；价目表里其余模型不进面板）。策略写入统一通过宿主 `configForms`（命名空间 `cost-ledger`）提交 `policy.mode`（auto/locked/off）与 `policy.lock`（按角色映射）最小写入，带 revision 防并发；保存前宿主按完整 Config + 跨字段校验拒绝非法值并保留上一份有效配置；保存成功/失败提示在路由策略卡内可见；配置不可写或无 `configForms` 时只显示状态徽标与只读提示，无 `strategy` 时整张卡不渲染。策略控件只用宿主主题令牌，不使用原生 `select` 与任何渐变。新会话/新 spawn 子代理的首个请求由 `agent/created` 初始化选路按偏好执行（`isSeeded` 的 fork 子代理跳过，留给 `turn-stopping` 按经济性决定），后续轮次由 `turn-stopping` 调整；降级（failover）豁免仅在当前路线不可用时成立，当前路线可用时按主动切换重判并过迟滞与经济性闸。完整偏好规则编辑（候选排序/规则矩阵点击）留待后续（ADR-0018）。开放式写入接缝、矩阵字段与已知限制见 [ADR-0018](08-adr/0018-preference-configuration.md) 与 [证据](archive/evidence/M3-preference-configuration.md)。

`history` 分组另带**只增可选**字段 `charts`（`dcl-panel/2` 不变）：每个记账单位一项，含固定 30 个本地自然日的 `dates`、`yMaxMicro` / `yStepMicro`、`minSamples`、`series`（`actual` 取全部可信行实际花费，`baseline` 取同单位可信配对行记录的 shadowCost；无配对行时只有 `actual`）、`baseline`（`{ key: 'shadow', pairedRows }` 或 `null`）、`coverage`（`rows` / `pairedRows` / `unknownBaselineRows` / `knownBaselineRows` / `shadowRows` / `daysWithData`）、`totals`（`actualMicro` 实际线合计 / `baselineMicro` 基准线合计 / `pairedActualMicro` 同口径配对行实际合计 / `rows` / `allActualMicro` / `allRows`）与 `otherBaselines`。实际线含全部可信行，基准线只取配对行；按基准分组与样本不足只在「详细数据」明细中体现，图表卡不渲染口径括注或徽标。旧客户端忽略该字段；新客户端遇旧服务端不显示图，其余字段照常。

## 5. 错误码

| 码 | 触发 | 用户可见 | 阻断会话？ |
|---|---|---|---|
| `PRICING_SOURCE_UNREACHABLE` | 网络/超时 | 快照标 `stale` | 否 |
| `PRICING_SOURCE_UNAUTHORIZED` | 401/403 | 提示检查凭据 | 否 |
| `PRICING_SHAPE_UNSUPPORTED` | 字段结构变化 | 提示适配器过时 / 检查 `manual` 文件 | 否 |
| `PRICING_UNIT_UNRESOLVED` | 判不出单位 | 该批条目的 `pricing` 标 `provenance.pricing = { from: 'unavailable', reason: 'PRICING_UNIT_UNRESOLVED', recoverable: true }` | 否 |
| `PRICING_HOST_BLOCKED` | 主机不在 `allowedHosts` 或非 https、跨主机重定向 | 拒绝请求并提示 | 否 |
| `PRICING_NO_RULE` | 没有任何规则的 `when` 命中该请求 | 该行 `cost = null`，标 `provenance.pricing = { from: 'unavailable', reason: 'PRICING_NO_RULE', recoverable: true }` | 是（补规则后回填） |
| `PRICING_RULE_CONFLICT` | 多条命中规则提供同一单价键 | 拒绝该快照（配置错误，不任意取舍） | 是（改配置后刷新） |
| `SCRAPE_INCOMPLETE` | 抽取结果缺四价之一（最常缺 `cacheRead`） | 整份拒绝，缓存不变 | 是（改提示词或改页面后重拉） |
| `SCRAPE_CACHE_NOT_CHEAPER` | `cacheRead > input` | 整份拒绝；这通常是「用 input 顶替 cacheRead」 | 是（重拉或手工写 `manual`） |
| `SCRAPE_MAGNITUDE` | 单价超过 $10000/M | 整份拒绝；通常是单位或小数点错误 | 是 |
| `SCRAPE_DRIFT_TOO_LARGE` | 与上一版比变动超 5 倍 | 整份拒绝，转人工确认 | 是（确认后手工写 `manual`） |
| `SCRAPE_HOST_BLOCKED` | 非 https、或重定向到未授权主机 | 拒绝请求 | 否 |
| `PRICING_UNPRICED_USAGE` | 有用量但命中规则里没有对应单价 | 该行 `cost = null` 并记入降级；**不得静默按 0 计** | 是 |
| `ROUTE_NO_ROUTE_CONFIGURED` | 该角色槽位缺路线 | 提示配置 | 否 |
| `ROUTE_QUALITY_UNATTESTED` | 保存时未声明质量门 | 拒绝保存 | 否 |
| `ROUTE_SWITCH_SESSION_STARTED` | 经济性算不出时的退路闸：会话已跑完一回合，默认不再主动切换（R-4） | 保持当前路线；`switchOnSteering: true` 可放开（经济性可算时不走此闸） | 否 |
| `ROUTE_SWITCH_PRECHECK` | R-11 窗口预检拒绝 | 保持当前路线 | 否 |
| `ROUTE_SWITCH_COMPACTION_FAILED` | 回切触发 | 已回切 + 告警 | 否 |
| `ROUTE_NO_AVAILABLE_ROUTE` | 降级链全不可用 | 提示 | 否 |
| `LEDGER_PRICE_MISSING` | 快照里查不到该路线的可用规则 | 记 `cost=null`，`provenance.pricing/ledger` 标 `unavailable` | 否 |
| `LEDGER_UNWRITABLE` | 存储写失败 | 内存缓冲，界面提示 | 否 |
| `SEAM_MISSING` | R-9 探测失败 | 对应上下文降级为只读 | 否 |
| `SEAM_VERSION_MISMATCH` | `engines.dsh` 不满足 | 宿主拒绝安装/启动 | 否（装不上） |

**共同约定**：除了 `SEAM_VERSION_MISMATCH`（由宿主在安装期拒绝），没有任何错误会阻断正在进行的会话。

## 6. 幂等与版本

| 场景 | 幂等键 | 说明 |
|---|---|---|
| 刷新 | `(accountId, runSeq)` | 单飞保证只有一个进行中的 run；`runSeq` 仅用于日志，不持久化 |
| 账本行 | `(sessionId, seq)` | 事件日志的单调位置，重放与回填都不产生重复行 |
| 审计 | `(monthBucket, id)` | 每条审计在桶内唯一 |
| 降级/切换 | `(sessionId, turn, kind)` | 同一回合同类动作只记一次 |
| 快照 | `(accountId, version)` | 版本号单调递增、只增不改 |
| 回填 | `(sessionId, seq)` | 与在线写入共用同一幂等键，可重复跑 |

兼容策略：配置 `schemaVersion`、快照 `formatVersion`、存储 domain `version` 三者独立；读取只接受 `≤` 当前版本，更高版本拒绝并告警（不猜测字段）。

## 7. 兼容与升级

- **声明**：包声明 `engines.dsh`，范围只覆盖本插件实际验证过的宿主版本线（当前 `>=0.2.2-rc.5 <0.4.0-0`，覆盖 `0.2.2-rc.5` 与 `0.3.0-rc.3` 宿主线）；宿主以 `engines.dsh` 为准，缺省才回退 peer 范围（`upgrade-guide/v0.2.1-alpha.3/plugin-engines-dsh/guide.md:12`、`:18`）。
- **启动探测**：R-9。`required` 接缝缺失 → 只读，不崩溃、不半切换。
- **升级流程**：见 [06 §7 宿主升级手册](06-RUNBOOK.md#7-宿主升级手册)。
- **关注清单**（按标题判定的相关升级指南，升级时逐条对照）：`session-model-selection`、`model-switch-compaction`、`subagent-service-methods`、`subagent-explicit-reasoning`、`stored-credentials-precedence`、`plugin-engines-dsh`、`plugin-install-over-installed`、`plugin-update-method`。

## 验证清单

| 内容 | 验收 |
|---|---|
| 接缝注册表与启动探测 | AC-FUNC-10、AC-COMPAT-01 |
| 配置校验规则 | AC-FUNC-01、AC-FUNC-02 |
| 定价适配器与归一化 | AC-FUNC-07、AC-SEC-05 |
| 网络边界（主机/大小/超时/重定向） | AC-SEC-04 |
| 命令与错误码 | AC-FUNC-07、AC-FUNC-08、AC-OPS-02 |
| 幂等键与版本兼容 | AC-DATA-01、AC-COMPAT-01 |
