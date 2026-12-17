/**
 * 五个 storage domain 的声明，照抄 docs/04-DATA.md §3 的 schema v1。
 *
 * 这个文件是「设计能否在宿主里成立」的第一道检验：
 * defineDomain 在模块加载期就会拒绝非法域名、负版本号、接受 null 的 global
 * schema。如果这里能加载成功，说明 schema 形状与宿主约束兼容。
 */
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const SCHEMA_VERSION = 1

/* ── 基础枚举 ───────────────────────────────────────────── */

export const Role = z.enum(['design', 'execute'])
export const Lane = z.enum(['preferred', 'recommended'])
// ADR-0013：去掉 draining/exhausted（不再用余额扣减判定），只留确定性状态。
export const PoolState = z.enum(['active', 'expiring', 'expired', 'disabled'])

const RoleOrUnknown = z.union([Role, z.literal('unknown')])
const LaneOrUnknown = z.union([Lane, z.literal('unknown')])
const Route = z.object({
  provider: z.string(),
  model: z.string(),
  reasoningEffort: z.string().optional(),
})

/* ── 用量：token 是主维度，但不是唯一维度 ─────────────── */

/** 非 token 计量单位；`call.` `page.` `char.` `hour.` `image.` 前缀。 */
export const ExternalUnit = z.string().regex(/^(call|page|char|hour|image)\.[a-z0-9][a-z0-9._-]*$/)

const ExternalUsage = z.partialRecord(ExternalUnit, z.number())

export const Usage = z.object({
  // 实测宿主只提供 input/output/cacheRead/cacheWrite 四项，
  // 四者互斥并列；不存在 reasoning（见 archive/evidence/M1-host-usage-fields）。
  tokens: z.object({
    input: z.number(),
    output: z.number(),
    /** 本次从缓存读出的 token（Anthropic `cache_read_input_tokens`）。 */
    cacheRead: z.number().optional(),
    /**
     * 本次**新建**写入缓存的 token（Anthropic `cache_creation_input_tokens`），
     * **不是**累计缓存大小。
     *
     * 实测（archive/evidence/M1-schema-computation.md §1）：
     *   - `total = input + output + cacheRead + cacheWrite`，727/727 全等；
     *   - `cacheRead(n+1) = cacheRead(n) + cacheWrite(n)`，15/16 命中，
     *     唯一例外是缓存整段失效（next `cr = 0`，`cw = 441757`）；
     *   - 累计假设被推翻：`cw` 在链上下降过 10 次，累计值不可能下降。
     *
     * 宿主源码坐实来源：`dsh-llm-pi-ai` 把 pi-ai 的 `cacheWrite` 原样透出，
     * 而 pi-ai 的 anthropic-messages 适配器直接映射
     * `cache_creation_input_tokens`。
     *
     * 因此它与 `input` 是**并列**关系（互不包含），计价时四者各乘各的单价再相加。
     */
    cacheWrite: z.number().optional(),
    /**
     * 图片输出 token 数（图像生成模型），是 `output` 的**子集**。
     *
     * 约束 `imageOutput <= output` 由 `refine` 强制（04-DATA §3、ADR-0012 §9.1）：
     * 它描述的 token 本来就在 `output` 里，超界说明上游字段有误。
     * 计价时拆成 `(output − imageOutput)` 与 `imageOutput` 两部分，
     * 分别用 `output` 与 `imageOutput` 单价。
     *
     * 依据：宿主 `pi-ai/dist/models.js:707` 用 `Math.min` 切分；
     * LiteLLM `_billed_completion_tokens` 同样把 image 当 `completion_tokens` 的子集。
     *
     * 实测：宿主 `TokenUsage` 目前**不提供**该字段，因此保留但 M1 不采集。
     */
    imageOutput: z.number().optional(),
  }).refine(
    (t) => t.imageOutput == null || t.imageOutput <= t.output,
    { message: 'imageOutput 是 output 的子集，必须 <= output', path: ['imageOutput'] },
  ),
  external: ExternalUsage.optional(),
})

/* ── 计价：条件 → 单价的规则集 ─────────────────────────── */

export const RateTable = z.object({
  tokens: z.object({
    input: z.number().optional(),
    output: z.number().optional(),
    cacheRead: z.number().optional(),
    cacheWrite: z.number().optional(),
    /**
     * 图片输出 token 的独立单价（USD / 1M tokens）。
     *
     * 实测（archive/evidence/M1-schema-computation.md §2）：宿主 models 目录
     * 共 1861 个模型条目，`cost` 键只有 {input, output, cacheRead, cacheWrite,
     * tiers, imageOutput} 六种；其中 70 个模型用 `imageOutput` 单独计价
     * （图像生成模型的输出 token 与文本输出不同价）。
     *
     * **它是 `output` 单价的替代，不是第二笔费用**：图片 token 先按
     * `imageOutput` 计，剩余 output 才按 `output` 计。缺省＝全部 output 按 `output`。
     * 主流实现（LiteLLM）同样是「数量子集 + 独立单价」，两者正交而非二选一。
     */
    imageOutput: z.number().optional(),
  }).optional(),
  external: ExternalUsage.optional(),
})

export const Modifier = z.object({
  name: z.string(),
  factor: z.number(),
  /** 与 RateRule 共用的命中条件；缺省＝恒生效。 */
  when: z.lazy(() => RateCondition).optional(),
  /**
   * 作用范围（单价键路径，如 `['tokens.cacheWrite']`）；缺省＝**本规则提供**的全部键。
   *
   * 缺省不等于「快照里的全部键」：修正项只作用于所属规则提供的单价键，
   * 不越界到其他规则。实测反例见 engine.js 的 `modsFor` 与
   * archive/evidence/M1-schema-computation.md §3（越界会漏算 375 微美元）。
   */
  appliesTo: z.array(z.string()).optional(),
  /** 精确重算用的有理表示。 */
  numerator: z.number().int().optional(),
  denominator: z.number().int().optional(),
})

/** 规则与修正共用的命中条件。 */
export const RateCondition = z.object({
  model: z.array(z.string()).optional(),
  promptTokensAtLeast: z.number().optional(),
  promptTokensBelow: z.number().optional(),
  window: z.string().optional(),
  batch: z.boolean().optional(),
  speed: z.enum(['standard', 'fast']).optional(),
  residency: z.enum(['global', 'us']).optional(),
  /**
   * 缓存 TTL 档（5 分钟 / 1 小时）。
   *
   * **求值语义：上下文没有该维度时不约束，而不是判不命中**
   * （`engine.js::conditionMatches`）。缺失即不命中会让整条规则连同它提供的
   * 单价一起消失，该行 `cost = null`——把「不知道」变成「算不出」。
   * 见 04-DATA §3 与 ADR-0012 §9.2。
   *
   * **M1 取不到该维度**：`dsh-llm-pi-ai` 的 `mapUsage` 只透出 `cacheWriteTokens`，
   * 不区分 5m/1h（pi-ai 内部算出了 `cacheWrite1h`，`models.js:705`，
   * 但没跨过宿主边界）。实测见 archive/evidence/M1-schema-computation.md §2.6。
   *
   * 真要用时它只会限制「已知 TTL 的请求」，不会误伤未知的。
   */
  cacheDuration: z.enum(['5m', '1h']).optional(),
})

export const RateRule = z.object({
  id: z.string(),
  when: RateCondition.optional(),
  rates: RateTable,
  modifiers: z.array(Modifier).optional(),
})

/* ── 整数微单位（ADR-0011）─────────────────────────────── */

/**
 * 金额必须是安全整数。
 *
 * 实测（archive/evidence/M1-schema-computation.md §4.4）：`Number.MAX_SAFE_INTEGER`
 * 约等于 90 亿美元（9.0e15 微）。最贵的单行现实场景是 4M input × $15/1M
 * = 6e7 微 = $60，距上限 1.5 亿倍，因此溢出不是实际风险；
 * 但超界时必须**拒绝**而不是静默丢精度。
 */
const Micro = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)

/* ── 价格快照 ───────────────────────────────────────────── */

const PriceEntry = z.object({
  model: z.string(),
  availability: z.enum(['ok', 'deprecated', 'unknown']),
  ruleIds: z.array(z.string()).optional(),
})

export const PriceSnapshot = z.object({
  id: z.string().regex(/^v[0-9]+$/),
  accountId: z.string(),
  /**
   * 该快照描述哪个 provider 的价。价的作用域是
   * `(accountId, provider, model)`，不是 `(accountId, model)`。
   *
   * 实测（archive/evidence/M1-schema-computation.md §2.7）：宿主 pi-ai 目录
   * 1358 个模型 id 里有 281 个跨 provider 重名，其中 276 个单价不一致，
   * 最大差 5.9 倍——`z-ai/glm-5.3-flash` 在 commandcode 是 0.15/0.5/0.03，
   * 在 nvidia 是全 0。只按模型名查价在跨 provider 时是歧义的。
   */
  provider: z.string(),
  fetchedAt: z.string(),
  source: z.object({ kind: z.string(), url: z.string() }),
  formatVersion: z.literal(2),
  unit: z.enum(['per-token', 'ratio', 'quota']),
  base: z.object({ quotaPerUnit: z.number().optional() }),
  rules: z.array(RateRule),
  entries: z.array(PriceEntry),
  hash: z.string(),
})

export const SnapshotPointer = z.object({
  accountId: z.string(),
  /** 与 `PriceSnapshot.provider` 同一作用域；存储键 `${accountId}:${provider}`。 */
  provider: z.string(),
  latestId: z.string().regex(/^v[0-9]+$/).nullable(),
  fetchedAt: z.string().nullable(),
  etag: z.string().optional(),
  stale: z.object({ at: z.string(), reason: z.string(), code: z.string() }).optional(),
})

/* ── 来源标注（R-6 / R-6a）─────────────────────────────── */

const ErrorBound = z.object({
  relative: z.number().optional(),
  direction: z.enum(['over', 'under', 'both']),
})

export const ValueProvenance = z.discriminatedUnion('from', [
  z.object({ from: z.literal('derived'), rule: z.string() }),
  z.object({ from: z.literal('estimated'), estimator: z.string(), bound: ErrorBound.optional() }),
  z.object({
    from: z.literal('substituted'),
    substitute: z.string(),
    bias: z.enum(['over', 'under', 'unknown']),
  }),
  z.object({ from: z.literal('inferred'), by: z.string() }),
  z.object({
    from: z.literal('unavailable'),
    reason: z.string(),
    recoverable: z.boolean(),
  }),
])

/** 账本行里可被标注来源的字段路径，与 04-DATA §3 一致。 */
export const LedgerField = z.string().regex(
  /^(usage\.tokens\.(input|output|cacheRead|cacheWrite)|usage\.external\.(call|page|char|hour|image)\.[a-z0-9][a-z0-9._-]*|role|lane|accountId|poolId|poolState|pricing|pricing\.ruleId|cost|cost\.asUsdMicro|shadowCost)$/,
)

/**
 * 稀疏：只记偏离权威来源的字段。空对象与缺省等价。
 * zod 4 的 z.record(enumKey, …) 会把枚举的每个键都当成必填，
 * 稀疏映射必须用 partialRecord。
 */
const ProvenanceMap = z.partialRecord(LedgerField, ValueProvenance)

/* ── 账本 ───────────────────────────────────────────────── */

/** 金额：原记账单位 + 可选美元换算。不可换算时 asUsdMicro 缺省。 */
export const Money = z.object({
  unit: z.string().min(1),
  micro: Micro,
  asUsdMicro: Micro.optional(),
  conversion: z.object({ rate: z.number(), source: z.string() }).optional(),
})

/** 一行成本的计算留痕：命中的规则、原始单价、生效倍率。 */
export const PriceApplication = z.object({
  /** 指向 `(accountId, provider, vN)` 快照；三元组才能唯一定位（04 规则 11h）。 */
  snapshotRef: z.object({
    accountId: z.string(),
    provider: z.string(),
    id: z.string(),
  }).nullable(),
  ruleId: z.string().nullable(),
  rates: RateTable.nullable(),
  modifiers: z.array(Modifier),
  effective: RateTable.nullable(),
})

export const LedgerEntry = z.object({
  sessionId: z.string(),
  seq: z.number().int().nonnegative(),
  ts: z.string(),
  localDate: z.string(),
  role: RoleOrUnknown,
  lane: LaneOrUnknown,
  /**
   * 写入时的时段（`peak` / `offPeak`）。
   *
   * **为什么必须落盘**：时段是 `lane` 的成因——谷段走 preferred、峰段走
   * recommended。但 `lane` 只记「走了哪条」，不记「为什么走这条」：配置一改，
   * 同样的 `lane` 就对应不同时段，用它反推历史会把后来的配置套到过去的行上。
   *
   * optional 是为了兼容加这个字段之前写入的行——它们没有该值，读的时候
   * 要能接受缺失，而不是整行校验失败。
   */
  window: z.enum(['peak', 'offPeak']).optional(),
  route: Route,
  accountId: z.string().nullable(),
  poolId: z.string().nullable(),
  poolState: PoolState.nullable(),
  usage: Usage,
  pricing: PriceApplication.nullable(),
  cost: Money.nullable(),
  shadowCost: Money.nullable(),
  /**
   * 影子成本对应的基准路线（ADR-0016）。只增可选：写入时定稿，之后不重算；
   * 旧行缺失表示「基准未知」，长期统计不把它混入任何基准组的节省结论。
   */
  baseline: z.object({
    provider: z.string(),
    model: z.string(),
    candidateId: z.string().optional(),
  }).optional(),
  source: z.enum(['live', 'backfill']),
  provenance: ProvenanceMap.optional(),
  /**
   * 自代理归因（宿主 `session.header`）。**只增可选**：加这些字段之前写入的行
   * 没有该值，读的时候要能接受缺失，统计侧归到「未知」而不是编一个「主代理」。
   *
   * `delegationDepth` 是主/子判定的唯一依据：顶层会话是 0，自代理是父深度 + 1。
   * `parentSession` 只记「谁创建的」——仅凭它存在不算自代理（普通 fork 也会带）。
   */
  origin: z.enum(['subagent']).optional(),
  parentSession: z.string().optional(),
  delegationDepth: z.number().int().nonnegative().optional(),
  /**
   * 这一行的路线是谁选的：`plugin`（本插件在回合边界 `select()`）/ `host`
   * （宿主的 `model/selection`：创建时继承、`agentOptions` 钉住、用户手动）。
   *
   * 缺省＝没观测到选择事件（旧行、或该会话尚未发生过 `model/selection`）。
   * 「省了多少」里只有 `plugin` 那部分能算作自动接管的功劳。
   */
  routeSource: z.enum(['plugin', 'host']).optional(),
  /**
   * 偏好模式（ADR-0014）实际选中的 `candidates` id。旧槽位模式与旧行没有该字段；
   * `lane` 保持冻结枚举（按窗口记 preferred/recommended），候选身份看这里。
   */
  candidateId: z.string().optional(),
})

const HourBucket = z.object({
  hour: z.string(),
  sealed: z.boolean(),
  entries: z.array(LedgerEntry),
})

/* ── 计费池 ─────────────────────────────────────────────── */

/* ── 标注 ───────────────────────────────────────────────── */

export const SessionProfile = z.object({
  sessionId: z.string(),
  role: Role.optional(),
  highValue: z.boolean().optional(),
  updatedAt: z.string(),
})

/* ── 审计 ───────────────────────────────────────────────── */

/**
 * 审计条目。只追加，不原地改。
 *
 * `reason` 是原因码或短语，**不得**含凭据与内容（04-DATA §8）。
 * 插入顺序即优先级：新增 kind 时也补进 04-DATA 的联合类型。
 */
export const AuditEntry = z.object({
  id: z.string(),
  at: z.string(),
  kind: z.enum([
    'switch', 'switch-denied', 'switch-rollback',
    'quota-failure', 'pool-state', 'pool-calibrate',
    'refresh', 'config-change', 'backfill', 'seam-missing',
    'ledger-gap',
  ]),
  actor: z.enum(['system', 'user']),
  reason: z.string(),
  sessionId: z.string().optional(),
  accountId: z.string().optional(),
  poolId: z.string().optional(),
  detail: z.record(z.string(), z.unknown()).optional(),
})

/**
 * 审计月桶：键 `YYYYMM`（04-DATA §2）。
 *
 * 与 `buckets` 同构（键 + `entries[]`）而非「一键一条」，因为宿主的
 * `put` 是整条替换：一键一条也能写，但一个月会有上万条记录，
 * 而月桶把月内审计压成一条记录，读取也只需一次 `get`。
 */
export const AuditBucket = z.object({
  month: z.string().regex(/^\d{6}$/),
  entries: z.array(AuditEntry),
})

/** 行级缺口：provenance 表达不了「本该有一行却没写成」。 */
export const LedgerGap = z.object({
  at: z.string(),
  kind: z.enum(['queue-overflow', 'write-failed', 'crash', 'backfill-skipped']),
  lostCount: z.number().int().nonnegative(),
  window: z.object({ from: z.string(), to: z.string() }),
  recoverable: z.boolean(),
  affectedBuckets: z.array(z.string()).optional(),
})

/* ── domain 声明 ────────────────────────────────────────── */

/**
 * 单一 domain（ADR-0013）：原 5 个 domain 收敛为 1 个 per-record domain，
 * 四张表分别承载账本小时桶、快照与指针、会话元数据、审计。
 *
 * `rollups` / `reconcile` / `balances` / `outcomes` 已按 ADR-0013 移除或延后：
 * 单机数据量下查询时内存聚合足够；对账走 /ledger export 离线核对。
 */
export const costLedgerDomain = defineDomain({
  name: 'cost_ledger',
  version: SCHEMA_VERSION,
  layout: 'per-record',
  // 账本是权威数据：任一行不合法就让 open 拒绝，不做 backup-and-skip。
  tables: {
    buckets: domainTable(HourBucket),
    snapshots: domainTable(SnapshotPointer),
    sessions: domainTable(SessionProfile),
    audit: domainTable(AuditBucket),
  },
})

/**
 * 向后兼容的别名。`ledgerDomain` 继续指向同一个声明对象——
 * 打开的是 `cost_ledger` 这一个 domain，不是多个。
 */
export const ledgerDomain = costLedgerDomain

export const ALL_DOMAINS = [costLedgerDomain]
