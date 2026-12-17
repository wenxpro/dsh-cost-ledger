/**
 * 插件入口：`@wenxpro/dsh-cost-ledger`。
 *
 * 设计原则：**宿主交互尽量薄**。本文件只做四件事——
 *   1. 声明依赖服务（`inject`），缺了就不激活（R-9 的取向）；
 *   2. 标记 required 接缝的探测结果（`seams.js`）；
 *   3. 订阅 `session/event`，把事件交给纯函数 `mapping.js`；
 *   4. 把接受的行排进队列，交给 `store.js` 批量写入。
 *
 * 所有判定逻辑都在纯函数里（`mapping` / `engine` / `capabilities` / `settle`），
 * 因此即使宿主服务缺失，这部分逻辑仍可单测。
 *
 * **当前阶段**：映射、入队、计价、写入小时桶、封存已打通。
 * 计价、账本、路由、命令与面板数据均已接通；入口只做宿主薄接线。
 */
import { toLedgerInput, idempotencyKey } from './plugin/mapping.js'
import { createQueue } from './plugin/queue.js'
import { createBucketSink } from './ledger/write.js'
import { settle } from './ledger/settle.js'
import { sealBuckets } from './ledger/seal.js'
import { createGapRecorder, appendAudit, readAudit } from './ledger/gaps.js'
import { assessSeams } from './plugin/seams.js'
import { redactSecrets, redactDeep } from './plugin/redact.js'
import { withEstimatedUsage } from './plugin/estimate.js'
import { checkModelFingerprint, modelMismatchAuditEntry } from './plugin/fingerprint.js'
import { runBackfill, singleFlight } from './ledger/backfill.js'
import { resolveRole, validateQualityGate } from './domain/role.js'
import { selectRoute, routeUsable, checkSwitchAdmission } from './domain/route.js'
import {
  validatePreferenceConfig, hasPreferenceRules, baselineRouteOf, candidateIdForRoute,
  normalizeRoutingConfig, originOfSession,
} from './domain/preferences.js'
import { switchStability } from './domain/stability.js'
import { classifyRequestFailure, handleSwitchFailure } from './domain/switch-failure.js'
import { occupancyOf } from './domain/context-occupancy.js'
import { createCoolingTable } from './domain/cooling.js'
import { classifyWindow } from './domain/window.js'
import { pickReasoningEffort } from './domain/effort.js'
import { localDateOf, DEFAULT_SWITCH_COOLDOWN_MS } from './domain/switch.js'
import { shadowCostOf } from './ledger/shadow.js'
import { switchEconomics, reWarmReport } from './ledger/rewarm.js'
import { costByWindow, costByAgentKind, costByRouteSource, delegationStats } from './ledger/capabilities.js'
import { shadowSavings } from './ledger/capabilities.js'
import { historyReport } from './ledger/history.js'
import { selectSnapshotFor } from './pricing/select.js'
import { costLedgerDomain } from './domain/specs.js'
import { snapshotsFromCatalog, applyManualOverrides, addManualOnlyProviders } from './pricing/catalog.js'
import { cacheAsManual, mergeManual, cacheEntryOf, shouldRefresh } from './pricing/scrape-cache.js'
import { snapshotFromScraped } from './pricing/scrape.js'
import { officialToManual } from './pricing/official-manual.js'
import { diffAgainstPrevious, formatDiffDetail, formatRejected } from './pricing/diff.js'
import { fetchPricingPage, extractRatesWithModel } from './pricing/scrape-fetch.js'
import {
  readPriceCache, upsertPriceCache, isExternallyModified, writePriceCache,
} from './pricing/price-cache-file.js'
import { registerCommands, buildPanelData, renderSummary } from './plugin/commands.js'
import { makeT } from './plugin/i18n.js'
import { buildExport, parseRange, inRange } from './ledger/export.js'
import { pointerKeyOf, pointerAfterSuccess, pointerAfterFailure } from './pricing/pointer.js'
import { checkHostCatalogShape } from './pricing/shape.js'
import { parseModelCatalog, mergeCatalogIntoConfig } from './domain/model-catalog.js'
import Schema from '@deepseek-ai/schemastery'
import { readdirSync, readFileSync, appendFileSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
/** 包内自带的官方价快照目录（public 安装零配置默认可用）。 */
export const EMBEDDED_OFFICIAL_PRICES_DIR = join(packageRoot, 'prices', 'official')

/** 从本包的 package.json 读版本，供导出 `meta` 行使用（不硬编码）。 */
const packageVersion = (() => {
  try {
    return JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version ?? null
  } catch {
    return null
  }
})()

export const name = '@wenxpro/dsh-cost-ledger'

/**
 * 依赖的宿主服务。
 *
 * **必须声明**：cordis 的 `ctx.<service>` 只有在 `inject` 里列出时才可访问，
 * 否则抛 `cannot get property "X" without inject`（真机实测，同一坑见
 * `archive/evidence/M0-q1-turn-boundary.md` 的「踩坑记录」）。
 *
 * 服务名要与宿主导出的名字一致：storage domain 是 `storageDomain`
 * （`@deepseek-ai/dsh-storage-domain` 的 Context 扩展），不是 `storage`
 * ——`storage` 是 hub 的名字，它本身不提供 `open()`。
 *
 * **`optional` 挡不住读属性**：cordis 里任何不在 `inject` 列出的服务，
 * 读 `ctx.<name>` 都会抛 `cannot get property "X" without inject`，
 * 与是否 optional 无关（真机实测：驱动插件读 `ctx.storageDomain` 直接崩）。
 *
 * 所以这里只能都放进 `inject`，再用**接缝探测**决定实际能力（R-9）。
 * 代价是：宿主完全没有这些服务时插件不激活——但那本来就无法工作
 * （连 `/ledger` 都没地方注册）。
 *
 * **`sessionPersistence` 刻意不在 `inject` 里**：它只服务于 `/ledger backfill`
 * 这一个可选能力，而列进 `inject` 会让「没有该服务的 profile」整个插件不激活
 * ——包括 `/ledger` 摘要/面板数据与记账这些不需要它的功能。真机实测过这个后果：
 * spike profile 没有该服务，插件静默不加载，诊断文件一行不写。
 * 回填路径改为按需读取，缺就如实报错。
 */
export const inject = ['commands', 'storageDomain']

/** 默认配置（宿主可通过 `cordis.patch.yml` 覆盖）。 */
/**
 * 插件配置。
 *
 * 用 `schemastery` 而不是普通对象：cordis 在挂载前会调
 * `Config['~standard'].validate(raw)`，普通对象没有这个接口，
 * 会抛 `Cannot read properties of undefined (reading 'validate')`
 * 并导致整个插件不激活（真机实测）。
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(true).description('总开关'),
  batchSize: Schema.natural().default(64).description('每批最多攒多少行再 flush'),
  flushIntervalMs: Schema.natural().default(5_000).description('最长等待多久就 flush（毫秒）'),
  /**
   * 队列容量上限。存储长期故障时不能无界增长，到顶后丢最旧并记 `LedgerGap`。
   * 默认与 `createQueue` 的默认值一致。
   */
  maxPending: Schema.natural().default(10_000).description('队列容量上限'),
  /**
   * 只在内存里跑，**不写 storage**。
   * 注意：dryRun 仍会计价并统计，否则 `/ledger --json`/面板回答不了
   * 「如果写了会是多少」——那是只读模式的主要用途。
   */
  dryRun: Schema.boolean().default(true).description('计价但不写库'),
  logEvery: Schema.natural().default(500).description('每 N 行打印一次，0 表示不打印'),
  /** 显式注入的快照；留空时由 `catalogDir` 解析。 */
  snapshots: Schema.any().default([]).description('显式快照列表（测试与手工注入用）'),
  /** 宿主内置价目表目录；留空则只读 `manual`。 */
  catalogDir: Schema.string().default('').description('宿主目录路径'),
  /** 通用模型目录（models.yaml）：声明模型、价格、自动/固定选路与账户池；可读单文件。 */
  catalogFile: Schema.string().default('').description('通用模型目录 YAML 文件路径'),
  /** 未显式配置 officialPricesDir 时是否加载包内自带官方价表（默认 true）。 */
  embeddedPrices: Schema.boolean().default(true).description('加载包内自带官方价表'),
  /**
   * 官方价文件目录（`scripts/sync-official-prices.mjs` 的产物）。
   *
   * 与 `manual` 分开：`manual` 是**人的判断**（自定义折扣、临时修正），
   * 官方目录是**机器的抓取**。两者冲突时 `manual` 优先——人永远可以说得上话。
   *
   * 未配置时完全跳过，行为与接入前一致。
   */
  officialPricesDir: Schema.string().default('').description('官方价文件目录'),
  /** 本地覆写：按 provider/model 替换或追加。 */
  /** 用户手写的价表覆写；优先级高于抓取缓存。 */
  manual: Schema.any().default(null).description('本地价表覆写'),
  /**
   * 抓取缓存（`/ledger refresh` 的产物）。
   *
   * 与 `manual` 合并，手写在后因此优先级更高——用户改了价不会被缓存盖掉。
   */
  scrapedPrices: Schema.any().default(null).description('抓取缓存（覆盖低于 manual）'),
  /**
   * 抓取缓存文件（`/ledger refresh <provider> <url>` 会写它）。
   *
   * 单独成文件而不是塞进本配置：YAML 里嵌 JSON 数组不便于人读，
   * 而且用户也可能直接编辑它。未配置时抓取结果只留内存。
   */
  scrapedPricesFile: Schema.string().default('').description('抓取缓存文件路径'),
  /** 抓取时允许访问的主机白名单；空表示不限制（仍要求 https）。 */
  allowedHosts: Schema.any().default(null).description('定价抓取的主机白名单'),
  /** 缓存的保质期（天）；超过则 `/ledger refresh` 默认重新拉取。 */
  priceMaxAgeDays: Schema.natural().default(30).description('抓取缓存保质期（天）'),
  /** 封存检查间隔（毫秒）；0 表示不做。 */
  sealIntervalMs: Schema.natural().default(0).description('封存检查间隔'),
  /** 时段判定用的 IANA 时区。 */
  timeZone: Schema.string().default('UTC').description('本地时区'),
  /** `/ledger` 文本输出的默认语言（zh | en）；面板会按宿主当前语言传 `--locale`。 */
  locale: Schema.string().default('zh').description('文本输出语言'),
  /**
   * 时段窗口（R-1）。`tz` 与 `offPeak` 同 R-1；未配置时恒为 `peak`，
   * 也就是「没有低谷价」——保守兜底，不会因为漏配而误判成便宜时段。
   */
  windows: Schema.any().default(null).description('时段窗口（R-1）'),
  /**
   * 路由策略。旧槽位模式读取 `enabled`/`lane`/`fallback`；偏好模式
   * （ADR-0014）读取 `mode`（`auto|locked|off`）与 `lock`（candidate id）。
   * 两种模式都读取 `switchOnSteering`（默认 `false`）。
   *
   * `mode`/`lock` 声明为 volatile（ADR-0018）：宿主设置表单/`settings.mutate`
   * 可以只改这两个字段并热更新，不重启整个插件。旧字段（`enabled`/`lane`/
   * `fallback`）与 `switchOnSteering` 等仍由 object 保留原样，不在此表单内。
   */
  policy: Schema.object({
    mode: Schema.union(['auto', 'locked', 'off']).volatile().description('路由模式（auto=自动 / locked=锁定 / off=只读）'),
    lock: Schema.union([Schema.string(), Schema.dict(Schema.string())]).volatile().description('锁定候选（candidate id 或按角色映射）'),
  }).default({}).description('路由策略'),
  /**
   * 旧槽位模式：角色 → `{ preferred, recommended, qualityFloor }`。
   * 角色配了 `preferences[role]` 时忽略同名 `routes[role]`（ADR-0014）。
   */
  routes: Schema.any().default({}).description('角色路线表（旧槽位模式）'),
  /** 偏好模式的路线目录：`{ candidateId: { provider, model } }`（ADR-0014）。 */
  candidates: Schema.any().default({}).description('候选路线目录（偏好模式）'),
  /** 偏好模式的按角色规则：`{ role: { qualityFloor?, rules: [{match?, order}] } }`。 */
  preferences: Schema.any().default({}).description('角色偏好规则（偏好模式）'),
  /** 影子成本基准：candidate id 字符串或 `{ role: candidateId }`（ADR-0014）。 */
  baseline: Schema.any().default(null).description('影子成本基准路线'),
  /** R-10 的兜底层：无条件的工作区规则解析不出来时用它。 */
  defaults: Schema.any().default({}).description('默认角色与 provider 限制'),
  /** R-10 的匹配层：按配置顺序，首个命中的工作区生效。 */
  workspaces: Schema.any().default([]).description('工作区规则'),
  /** 账户与计费池配置（面板展示用）。 */
  accounts: Schema.any().default([]).description('账户与池'),
  /** 诊断输出路径：启动与关键事件写 JSONL，便于真机核对。 */
  diagnostics: Schema.string().default('').description('诊断输出路径'),
  /** `/ledger export` 的输出路径；留空则写到当前目录的 `cost-ledger-<日期>.jsonl`。 */
  exportFile: Schema.string().default('').description('导出文件路径'),
  /**
   * 读历史会话日志的函数（`/ledger backfill` 用）。
   * 缺省从宿主 profile 的 node_modules 解析 `readColdSessionLog`。
   */
  readColdSessionLog: Schema.any().default(null).description('读历史日志的函数'),
  /**
   * usage 缺失时的估算器（R-6 判据 1）。签名 `(message) => {input, output} | null`。
   *
   * 留空则用内置的字符启发式。宿主若提供 `ctx.tokenMeter`，由接线方传进来，
   * 插件不直接读宿主服务——这样估算逻辑可脱离宿主单测。
   */
  estimate: Schema.any().default(null).description('自定义 usage 估算器'),
})

function isVolatileRef(value) {
  return value != null && typeof value === 'object' && typeof value.get === 'function'
}

function unwrapVolatile(value) {
  return isVolatileRef(value) ? value.get() : value
}

/**
 * 把经过 schema 解析的 `policy` 还原成普通对象（ADR-0018）：`mode`/`lock`
 * 可能是 `Volatile` 引用，读取时取当前值；未设置的字段保持缺省，交给
 * `normalizeRoutingConfig` 编译旧槽位语义。
 */
function plainPolicy(policy) {
  if (policy == null || typeof policy !== 'object' || Array.isArray(policy)) return policy ?? {}
  const out = { ...policy }
  if (Object.hasOwn(out, 'mode')) {
    const mode = unwrapVolatile(out.mode)
    if (mode === undefined) delete out.mode
    else out.mode = mode
  }
  if (Object.hasOwn(out, 'lock')) {
    const lock = unwrapVolatile(out.lock)
    if (lock === undefined) delete out.lock
    else out.lock = lock
  }
  return out
}

/**
 * 配置校验（保存前 / 启动时共用）：偏好规则 + 旧槽位角色质量门。
 * `policy` 可含 `Volatile` 引用；这里统一解包后再校验。
 */
function routingConfigErrors(config) {
  const routes = config?.routes ?? {}
  const candidates = config?.candidates ?? {}
  const preferences = config?.preferences ?? {}
  const baseline = config?.baseline ?? null
  const policy = plainPolicy(config?.policy)
  const errors = validatePreferenceConfig({ routes, candidates, preferences, baseline, policy })
  const legacyRoutes = (routes != null && typeof routes === 'object' && !Array.isArray(routes))
    ? Object.fromEntries(
      Object.entries(routes).filter(([role]) => !hasPreferenceRules(preferences, role)),
    )
    : {}
  return [...errors, ...validateQualityGate(legacyRoutes)]
}

/**
 * 在标准 schema 校验之后追加跨字段校验（ADR-0018）：
 * 宿主的 `settings.mutate` 在写盘前会调 `Config['~standard'].validate`，
 * 因此非法 `policy.lock`（未知候选/缺 lock）会在持久化前被拒，而不是
 * 先写坏配置再在运行时降级。校验错误沿用原错误码字符串。
 */
const baseConfigStandard = Config['~standard']
Object.defineProperty(Config, '~standard', {
  configurable: true,
  enumerable: false,
  value: {
    ...baseConfigStandard,
    validate(value) {
      const result = baseConfigStandard.validate(value)
      if (result.issues) return result
      const errors = routingConfigErrors(result.value)
      if (errors.length > 0) return { issues: errors.map((message) => ({ message })) }
      return result
    },
  },
})

function expandUserPath(p) {
  if (typeof p !== 'string' || p === '') return p
  if (p === '~') return homedir()
  if (p.startsWith('~/')) return join(homedir(), p.slice(2))
  return resolve(p)
}

/**
 * 把模型目录里显式声明的价格叠加到快照上（优先级最高）：
 * 按 provider 覆盖同名模型的规则，保留该 provider 的其它模型和其它 provider。
 */
function applyCatalogSnapshots(snapshots, catalogSnapshots) {
  if (!Array.isArray(catalogSnapshots) || catalogSnapshots.length === 0) return snapshots
  const out = [...(snapshots ?? [])]
  for (const cat of catalogSnapshots) {
    const idx = out.findIndex((s) => s?.provider === cat.provider)
    if (idx < 0) { out.push(cat); continue }
    const existing = out[idx]
    const catModels = new Set((cat.rules ?? []).flatMap((r) => r.when?.model ?? []))
    const kept = (existing.rules ?? []).filter((r) =>
      !(r.when?.model ?? []).some((m) => catModels.has(m)))
    const entries = new Map((existing.entries ?? []).map((e) => [e.model, e]))
    for (const e of cat.entries ?? []) entries.set(e.model, e)
    out[idx] = {
      ...existing,
      rules: [...kept, ...(cat.rules ?? [])],
      entries: [...entries.values()],
    }
  }
  return out
}

/**
 * 组装计价用的快照列表。
 *
 * 优先级：显式 `config.snapshots` > `catalogDir` 解析结果。
 * 两者都没有时返回空数组（所有行 `cost = null`，不编造）。
 *
 * @param {{ snapshots?: object[], catalogDir?: string, manual?: object }} cfg
 * @param {{ readDir?: (dir: string) => Record<string, unknown>,
 *           onShapeError?: (e: {kind:string, provider:string, code:string, detail:string}) => void }} [io]
 */
export function buildSnapshots(cfg, io = {}) {
  // 官方价目录单独留一份引用：`mergeManual` 只合并 `models`，
  // 会把 `peaks` 丢掉，而分时价展开要靠它。
  const official = officialManualOf(cfg, io)

  if (Array.isArray(cfg?.snapshots) && cfg.snapshots.length > 0) {
    const m = mergeManual(cacheAsManual(cfg?.scrapedPrices), official, cfg?.manual)
    const base = expandPeakRules(applyManualOverrides(addManualOnlyProviders(cfg.snapshots, m), m), official)
    return applyCatalogSnapshots(base, cfg?._catalogSnapshots)
  }
  const out = []
  if (typeof cfg?.catalogDir === 'string' && cfg.catalogDir.length > 0 && io.readDir) {
    // 形状检查（T-7）：结构不认识时**整份拒绝**，而不是尽力解析出能解析的部分。
    // 部分解析比全错更危险——它看起来像成功了。
    const files = io.readDir(cfg.catalogDir)
    const checked = {}
    for (const [provider, raw] of Object.entries(files ?? {})) {
      const shape = checkHostCatalogShape(raw)
      if (!shape.ok) {
        // 通过 `io.onShapeError` 上报，不吞掉。回调缺省时仍然拒绝该 provider，
        // 只是没人记录——调用方可以据此决定是否告警。
        io.onShapeError?.({ kind: 'host-catalog', provider, code: shape.code, detail: shape.detail })
        continue
      }
      checked[provider] = raw
    }
    out.push(...snapshotsFromCatalog(checked))
  }
  // 抓取缓存与手写覆写合并成一份 manual：手写在后，优先级更高。
  // 两者走同一匹配路径，因此抓取结果同样能为未收录 provider 建价。
  const manual = mergeManual(cacheAsManual(cfg?.scrapedPrices), official, cfg?.manual)

  // 先补宿主目录里没有的 provider，再覆盖已有快照。
  // 顺序不能反：覆盖只改已存在的规则，不创建快照。
  const base = expandPeakRules(applyManualOverrides(addManualOnlyProviders(out, manual), manual), official)
  return applyCatalogSnapshots(base, cfg?._catalogSnapshots)
}

/**
 * 读官方价目录，转成 `manual` 形状。
 *
 * 每个文件是 `scripts/sync-official-prices.mjs` 的产物（含 `_meta`/`peaks`）。
 * 坏文件跳过并上报，不让一个损坏的抓取产物拖垮整份价表——
 * 这与宿主目录的处理不同：宿主目录坏一份说明环境坏了，官方目录是
 * 周期性抓取的产物，单份损坏是常态。
 *
 * @param {{ officialPricesDir?: string }} cfg
 * @param {{ readDir?: Function, onShapeError?: Function }} io
 */
function officialManualOf(cfg, io) {
  const dir = cfg?.officialPricesDir
  if (typeof dir !== 'string' || dir.length === 0 || typeof io?.readDir !== 'function') {
    return null
  }

  const files = io.readDir(dir) ?? {}
  const merged = { providers: {} }

  for (const [name, raw] of Object.entries(files)) {
    // `readDir` 的键已去掉 `.json` 后缀（与宿主目录同一约定），
    // 所以这里不能再按扩展名过滤——否则整目录都会被跳过。
    if (!raw || typeof raw !== 'object') continue

    try {
      const { providers } = officialToManual(raw)
      for (const [provider, spec] of Object.entries(providers ?? {})) {
        merged.providers[provider] ??= { models: {} }
        Object.assign(merged.providers[provider].models, spec.models ?? {})
        // 分时价归属于同一文件里的 provider。
        if (raw.peaks && Object.keys(raw.peaks).length > 0) {
          merged.providers[provider].peaks ??= {}
          Object.assign(merged.providers[provider].peaks, raw.peaks)
        }
      }
    } catch (err) {
      io.onShapeError?.({
        kind: 'official-prices',
        provider: name,
        code: 'OFFICIAL_PRICE_UNREADABLE',
        detail: String(err?.message ?? err),
      })
    }
  }

  return Object.keys(merged.providers).length > 0 ? merged : null
}

/**
 * 把带分时价的规则展开成高峰 / 非高峰两条。
 *
 * **为什么基础规则要写 `window: 'offPeak'` 而不是省略**：省略意味着恒命中，
 * 高峰时两条规则会同时提供 `input`/`output`，引擎报 `PRICING_RULE_CONFLICT`。
 * 显式写 `offPeak` 才能与 `peak` 互斥。
 *
 * **`any` 怎么办**：`engine.js::contextOf` 在不知道时段时给 `window: 'any'`，
 * 精确匹配会对两条都不命中。因此在 `contextOf` 里把 `any` 归一化为 `offPeak`
 * ——非高峰占 17/24 小时，且表内价就是非高峰价，未知时按它算偏差最小。
 */
function expandPeakRules(snapshots, manual) {
  if (!Array.isArray(snapshots)) return snapshots

  return snapshots.map((snap) => {
    const peaks = manual?.providers?.[snap.provider]?.peaks
    if (!peaks || typeof peaks !== 'object' || Object.keys(peaks).length === 0) return snap

    const kept = []
    const expanded = []
    for (const rule of snap.rules ?? []) {
      const model = rule?.when?.model?.[0]
      const peak = model ? peaks[model] : null
      if (!peak) { kept.push(rule); continue }

      const base = rule.rates?.tokens ?? {}
      // 原规则已带窗口条件时不重复展开。
      if (rule.when?.window != null) { kept.push(rule); continue }

      expanded.push(
        { ...rule, id: `${rule.id}:offPeak`, when: { ...rule.when, window: 'offPeak' }, rates: rule.rates },
        {
          ...rule,
          id: `${rule.id}:peak`,
          when: { ...rule.when, window: 'peak' },
          rates: { ...rule.rates, tokens: { ...base, input: peak.input, output: peak.output } },
        },
      )
    }

    return expanded.length > 0 ? { ...snap, rules: [...kept, ...expanded] } : snap
  })
}

/**
 * 用 `settle()` 给一行补 `pricing`/`cost`。
 *
 * 找不到适用快照时**不编造**：返回原行，`pricing`/`cost` 保持 null。
 * 这与 R-6 的「不静默按 0 计」一致——没价就是没价。
 */
/**
 * 安全读取可选的宿主服务 `sessionPersistence`。
 *
 * cordis 里读不在 `inject` 的服务会**抛错**，所以必须 try/catch ——
 * 这不是防御性编程，是框架的硬约束（同一坑见 M0-q1 的踩坑记录）。
 *
 * 为什么不干脆放进 `inject`：它只服务于 `/ledger backfill` 一个可选能力，
 * 列进 `inject` 会让没有该服务的 profile 整个插件不激活（真机实测过）。
 */
function persistenceOf(ctx) {
  try {
    return ctx?.sessionPersistence ?? null
  } catch {
    return null
  }
}

/**
 * 某角色的影子基准路线（ADR-0014 §2.5）：显式 `baseline` > 旧 `preferred`
 * > 偏好规则首个候选。影子成本要回答「如果没切会花多少」，所以用**配置里的
 * 基准**，而不是账本行里的 `route`（那是实际走的）。
 */
export function enrichWithPricing(row, snapshots, onPrice, routes, pricing = {}) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    onPrice?.({ ok: false, code: 'NO_SNAPSHOT' })
    return row
  }
  // 统一到偏好模型：旧槽位 `routes`（测试/旧调用方）与显式偏好配置都经同一编译。
  const routing = normalizeRoutingConfig({
    routes: routes ?? {},
    candidates: pricing.candidates ?? {},
    preferences: pricing.preferences ?? {},
    baseline: pricing.baseline ?? null,
    policy: pricing.policy ?? {},
  })

  const picked = selectSnapshotFor(snapshots, { provider: row.provider, at: row.ts })
  if (!picked.ok) {
    onPrice?.({ ok: false, code: picked.reason })
    return row
  }

  const snapshot = picked.snapshot
  const priced = settle({
    snapshot,
    model: row.model,
    usage: row.usage,
    // R-1 时段：`contextOf` 缺省 `offPeak`，不传的话峰段的实际成本会按
    // 谷段价记（带 `peaks` 的价表会算错）。影子成本那条路径本来就传了。
    ctx: { window: row.window, batch: row.batch, speed: row.speed, residency: row.residency },
    snapshotRef: {
      accountId: snapshot.accountId,
      provider: snapshot.provider,
      id: snapshot.id,
    },
  })

  // 计价失败（缺单价 / 规则未命中）时保留 null，不写替代值。
  if (!priced.ok) {
    onPrice?.({ ok: false, code: priced.code })
    return row
  }
  onPrice?.({ ok: true, micro: priced.cost.micro })

  // 影子成本（AC-DATA-08）：同一批 token 若走基准路线会花多少。
  // 用**行内 ts** 选快照，而不是最新快照——价格变了，节省额就变了，
  // 回放必须可复现。算不出时留 null，不按 0 计。
  const shadowRoute = baselineRouteOf(row.role, {
    candidates: routing.candidates,
    preferences: routing.preferences,
    baseline: routing.baseline,
  })
  const baselineCandidateId = shadowRoute != null
    ? candidateIdForRoute(shadowRoute, routing.candidates)
    : undefined
  const baseline = shadowRoute == null
    ? undefined
    : {
      provider: shadowRoute.provider,
      model: shadowRoute.model,
      ...(baselineCandidateId != null ? { candidateId: baselineCandidateId } : {}),
    }
  const shadow = shadowRoute
    ? shadowCostOf({
      usage: row.usage,
      preferredRoute: shadowRoute,
      snapshots,
      selectSnapshot: selectSnapshotFor,
      at: row.ts,
      ctx: { window: row.window, batch: row.batch, speed: row.speed, residency: row.residency },
      unit: priced.cost.unit,
    })
    : null

  return {
    ...row,
    pricing: priced.pricing,
    cost: priced.cost,
    ...(shadow?.ok ? { shadowCost: shadow.shadowCost } : {}),
    ...(baseline != null ? { baseline } : {}),
  }
}

export function apply(ctx, config = {}) {
  // `Config` 是 schemastery schema，不能直接展开——展开得到的是 schema 内部结构，
  // 不是默认值。必须走 `~standard` 解析，才会应用 default()。
  // 真机里 cordis 会先解析一次，再把带 `Volatile` 引用的结果传给 apply；
  // 直接调用 apply 的场景（测试、探针）传的是原始配置。两者都要支持。
  const rawConfig = config ?? {}
  const preValidated = isVolatileRef(rawConfig?.policy?.mode) || isVolatileRef(rawConfig?.policy?.lock)
  let validated
  if (preValidated) {
    validated = rawConfig
  } else {
    const result = Config['~standard'].validate(rawConfig)
    if (result.issues != null) {
      const errors = result.issues.map((issue) => String(issue.message))
      ctx?.logger?.error?.(`[cost-ledger] 配置被拒：${errors.join('；')}`)
      if (typeof rawConfig.diagnostics === 'string' && rawConfig.diagnostics.length > 0) {
        try {
          appendFileSync(rawConfig.diagnostics, JSON.stringify(redactDeep({
            at: new Date().toISOString(),
            kind: 'config-rejected',
            errors,
          })) + '\n')
        } catch { /* 落盘失败不影响返回 */ }
      }
      return { rejected: errors }
    }
    validated = result.value ?? {}
  }
  // `policy.mode`/`policy.lock` 是 Volatile 引用（ADR-0018）：merged.policy
  // 保存当前普通值，热更新时替换成新快照；旧字段（enabled/lane/...）保留。
  const merged = { ...validated, policy: plainPolicy(validated.policy) }
  if (!merged.enabled) return

  /**
   * T-1：所有日志与诊断出口统一脱敏。
   *
   * 为什么在出口而不是在每个调用点：出口有十几处（catalog、缓存、接缝、
   * 封存、审计写入…），逐处改必然漏一处；而错误信息来自任意层（宿主、
   * fetch、fs），字段名不可控，只能在最后一道关口按形状兜底。
   */
  const log = {
    info: (m) => ctx?.logger?.info?.(redactSecrets(String(m))),
    warn: (m) => ctx?.logger?.warn?.(redactSecrets(String(m))),
    error: (m) => ctx?.logger?.error?.(redactSecrets(String(m))),
  }
  const rejectConfig = (errors) => {
    log.error(`[cost-ledger] 配置被拒：${errors.join('；')}`)
    if (typeof merged.diagnostics === 'string' && merged.diagnostics.length > 0) {
      try {
        appendFileSync(merged.diagnostics, JSON.stringify(redactDeep({
          at: new Date().toISOString(),
          kind: 'config-rejected',
          errors,
        })) + '\n')
      } catch { /* 落盘失败不影响返回 */ }
    }
    return { rejected: errors }
  }

  // 通用模型目录：先把 YAML 编译成 candidates/preferences/baseline/policy/accounts
  // 与价格快照，再按「目录提供基线、显式配置覆盖」合并。
  if (typeof merged.catalogFile === 'string' && merged.catalogFile !== '') {
    const catalogPath = expandUserPath(merged.catalogFile)
    let text
    try {
      text = readFileSync(catalogPath, 'utf8')
    } catch (error) {
      return rejectConfig([`catalogFile: 无法读取 ${catalogPath}（${String(error?.message ?? error)}）`])
    }
    const compiled = parseModelCatalog(text)
    if (!compiled.ok) {
      return rejectConfig(compiled.errors.map((e) => `catalogFile(${catalogPath}): ${e}`))
    }
    merged.catalogFile = catalogPath
    Object.assign(merged, mergeCatalogIntoConfig(merged, compiled.value))
  }

  /**
   * R-2 质量门 + 偏好配置校验（ADR-0014）：保存即校验。配置不合格时
   * **拒绝对话**而不是带病运行——一条 `recommended ≠ preferred` 却没声明
   * `qualityFloor.attested` 的配置，会让路由在用户不知情的情况下把任务交给
   * 未背书的模型；偏好模式还校验候选引用、基准、锁定与规则形状。
   */
  const qualityErrors = routingConfigErrors(merged)
  if (qualityErrors.length > 0) {
    // **必须落盘**：真机里 logger 的输出会被宿主吞掉，而这里返回后整个插件
    // 不注册命令、不写诊断——用户看到的现象是「装了插件但什么都看不到」，
    // 无从判断是没装上还是配置被拒。
    return rejectConfig(qualityErrors)
  }

  // 规则单一化（ADR-0015）：校验通过后把旧槽位配置编译成偏好规则；
  // 之后选路、影子基准、状态/面板都只读这一份归一化配置。
  const recomputeRouting = (policy) => normalizeRoutingConfig({
    routes: merged.routes ?? {},
    candidates: merged.candidates ?? {},
    preferences: merged.preferences ?? {},
    baseline: merged.baseline ?? null,
    policy,
  })
  // `let`：ADR-0018 允许宿主热更新 policy.mode/lock，更新后替换这份归一化结果。
  let routing = recomputeRouting(merged.policy)
  // 原始配置来源（只读展示用）：旧槽位编译 vs 显式 preferences（非 volatile，启动时算一次）。
  const prefRoles = Object.keys(merged.preferences ?? {})
    .filter((role) => hasPreferenceRules(merged.preferences, role))
  const legacyRoles = Object.keys(merged.routes ?? {})
    .filter((role) => !hasPreferenceRules(merged.preferences, role))
  const configSource = prefRoles.length > 0 && legacyRoles.length > 0
    ? 'mixed'
    : prefRoles.length > 0
      ? 'preferences'
      : legacyRoles.length > 0
        ? 'legacy'
        : 'none'

  /**
   * R-10 角色解析的配置来源：`workspaces` + `defaults`。
   * 会话标注（`sessions` 表）M2 才接，M1 只用工作区与默认值。
   */
  // 路线冷却表（R-5）。内存态：冷却是对「刚刚不行」的短期记忆，
  // 重启后重试一次是合理的，也为「用户临时改配置」留出立即生效的空间。
  const cooling = createCoolingTable()

  const roleConfig = {
    workspaces: merged.workspaces ?? [],
    defaults: merged.defaults ?? {},
  }

  /**
   * R-9 接缝探测：缺接缝就停用依赖它的上下文，永不半切换。
   *
   * 探到缺失**不抛错**：宿主不把「缺服务」当异常，插件也不该把它变成
   * 一次启动失败。缺 storage 时账本退化为内存统计（`dryRun` 同一条路径），
   * `/ledger` 摘要与 `/ledger --json` 照常可用。
   */
  const seams = assessSeams(ctx, merged)

  const stats = {
    seen: 0,
    accepted: 0,
    skipped: 0,
    flushed: 0,
    failed: 0,
    skipReasons: Object.create(null),
    /** 可计价行数与金额（微），供 /ledger --json/面板现场读取。 */
    priced: 0,
    unpriced: 0,
    totalMicro: 0,
    /** 由 usage 缺失估算出来的行数（R-6 判据 1）。 */
    estimated: 0,
  }

  /**
   * 写入目标。`dryRun` 时只计数，不碰 storage——这样可以在不产生真实数据
   * 的前提下验证接通（R-9「永不半切换」）。
   *
   * 真写入需要先 `ctx.storageDomain.open(costLedgerDomain)`。打开是异步的，
   * 而 `apply` 里只能同步建队列，所以这里用一个可替换的 sink：
   * 打开成功后把 `domain` 交给 `createBucketSink`。
   */
  let domain = null
  let sinkError = null
  let bucketSink = null

  /**
   * M2：待执行的路由切换，按 sessionId 暂存。
   *
   * `session/event` 里算出决策（那里有 cwd、时段、池状态），
   * `agent/turn-stopping` 里执行（那里才有 agent 句柄）。
   * 两处之间只能用这个映射传递；用完即删，避免重复切换。
   */
  const pendingRoute = new Map()

  /**
   * 每个会话**当前路线的来源**：`plugin`（本插件在回合边界 `select()`）/
   * `host`（宿主的 `model/selection`：创建时继承、`agentOptions` 钉住、用户手动）。
   *
   * 判定靠观察 `model/selection` 事件：插件自己 `select()` 之前先在
   * `pendingPluginSelection` 挂号，紧随其后的那条选择事件就归插件；其余一律归宿主。
   * 账本行带上它，「省了多少」里才分得清哪部分是自动接管的功劳——
   * 子代理被 `tool-subagent.agentOptions` 钉在便宜路线上省下的钱不算插件的。
   */
  const routeSourceBySession = new Map()
  const pendingPluginSelection = new Set()

  /**
   * 已经跑完至少一个回合的会话（R-4 退路长会话闸用；经济性算不出时才生效）。
   *
   * ## 这个判据的前提是错的（2026-12-13 真机取证）
   *
   * 原注释写着「新会话的第一轮还没有任何上下文，此时切模型零成本」。
   * **不成立**：前缀缓存在**同一回合内的第一个请求**就已建立。实测
   * `session-<redacted>`：turn 1 有 4 个请求，`cacheRead` 涨到 25,344；
   * `model/selection` 在 `seq 56 / 10:17:05.808`，而第一次 `turn/end`
   * 在 `seq 57 / 10:17:05.811`——**切换早于 `turn/end` 3 毫秒**。于是
   * `turn-stopping` 判准入时本集合为空，25,344 token 的缓存被全额重灌
   * （该行成本 1,877 micro 里 1,622 是重灌，占 86.4%）。
   *
   * 根因是量纲选错：`turn/end` 圈不住「零成本窗口」，因为 `turn-stopping`
   * 永远发生在至少一次请求之后。**把判据改成「已发出过带 usage 的请求」
   * 也不够**——那会让每个会话在 turn 1 就被标成已开始，于是永远不切。
   * 真正的解法是让「值不值得切」由重灌代价参与决策，而不是靠时间窗口。
   *
   * ## 重启后的方向与原注释相反
   *
   * 原注释说「重启后所有会话都被当成『已开始』，这是保守的一侧」。
   * **正好相反**：`clear()` 之后集合为空，`has()` 返回 false，会话被当成
   * **未开始** → 放行。同一会话在 turn 9（10:31:50）因此又切了一次。
   */
  const startedSessions = new Set()

  /**
   * 每个会话最近一次**尝试切到**的路线（AC-FUNC-11 用）。
   *
   * 为什么需要单独记：`agent/request-error` 在切换失败后触发，此时
   * `pendingRoute` 已经删了，而宿主的 failure 又不带 provider/model。
   * 没有这份记录就无从知道该冷却哪条路线。
   *
   * 只在**尝试 select() 之前**写入；切换成功与否都保留——
   * 失败的路线正是要被冷却的那个。
   */
  const lastAttemptedRoute = new Map()

  /**
   * 该会话上一次**主动**切换成功的时间（迟滞用）。
   *
   * 冷却期内的再次主动切换一律拒绝——防止 lane 在两轮之间摆动时 A→B→A
   * 反复切、每次付一次重灌。详见 `DEFAULT_SWITCH_COOLDOWN_MS` 的说明。
   *
   * 只在 `select()` 成功之后写：失败的切换不该占冷却。
   * 进程内状态，不持久化——与路线冷却表同一理由：重启后重试一次是合理的。
   */
  const lastSwitchAt = new Map()
  /** 超过这个规模就顺手清掉冷却期外的记录，免得跟着常驻进程无界增长。 */
  const SWITCH_HISTORY_LIMIT = 1000

  function cooldownMsOf() {
    const m = merged.policy?.switchCooldownMinutes
    return Number.isFinite(m) && m >= 0 ? m * 60_000 : DEFAULT_SWITCH_COOLDOWN_MS
  }

  function recordSwitch(sessionId, at) {
    lastSwitchAt.set(sessionId, at)
    if (lastSwitchAt.size <= SWITCH_HISTORY_LIMIT) return
    const cd = cooldownMsOf()
    for (const [sid, t] of lastSwitchAt) {
      if (at - t > cd) lastSwitchAt.delete(sid)
    }
  }

  /**
   * 宿主 tokenMeter 的可选引用。
   *
   * **不能直接读 `ctx.tokenMeter`**：Cordis 在属性访问阶段就抛
   * `cannot get property "tokenMeter" without inject`，而可选链 `?.` 吞不掉
   * getter 抛出的异常。之前这里套了 `try/catch`，于是异常被静默吞掉、恒返回
   * null，面板的上下文行永远显示「宿主尚未报告用量」——
   * 实测确认（探针日志 `hasTokenMeter: false, err: cannot get property ...`）。
   *
   * 也不把它加进插件顶层的 `inject`：那是硬依赖，宿主没装 token-meter 时
   * 整个插件都不会加载。`ctx.inject(deps, cb)` 则是「依赖可用才跑」，
   * 不可用就一直等，不阻塞加载。
   */
  let tokenMeterRef = null
  ctx.inject(['tokenMeter'], (scope) => {
    tokenMeterRef = scope.tokenMeter
    return () => { tokenMeterRef = null }
  })

  /**
   * 宿主当前默认模型（**只读**）。可选注入：拿不到时面板基准线
   * 退回「按基准算」，不说「不接管」——两者不是一回事。
   * 不参与任何路由判定。
   */
  let deployDefaultRef = null
  ctx.inject(['agentDefaultModel'], (scope) => {
    deployDefaultRef = scope.agentDefaultModel
    return () => { deployDefaultRef = null }
  })

  /**
   * 宿主 LLM 运行时（**只读**）。可选注入：用来查目标模型的 reasoning 能力，
   * 切换时保留/降档 `reasoningEffort`；拿不到就退回「不传 effort」的旧行为，
   * 绝不猜一个目标可能不支持的档位。
   */
  let llmRef = null
  ctx.inject(['llm'], (scope) => {
    llmRef = scope.llm
    return () => { llmRef = null }
  })

  /**
   * 读会话当前上下文占用（**仅用于展示**，不参与任何准入判定）。
   *
   * 为什么不拿它做路由判定：上下文长度是**宿主该管的事**——它自己的
   * `compaction-basic` 按 `thresholdRatio` 自动压缩，比我们更清楚阈值。
   * 插件再设一个 token 上限，等于用第二套标准覆盖宿主的判断，而且
   * 无论选固定值还是比例，都会在某些模型上明显错配。
   *
   * 所以这里只把宿主报告的数字透出来给面板显示，
   * 由用户自己决定要不要新开窗口。
   *
   * `contextPressure()` 是同步的，文档明确它只适合展示用途、不用于计价——
   * 正好符合这里的用法。
   *
   * @returns 读不到时返回 `null`（宿主没有 token-meter，或调用抛错），
   *   调用方据此**整行不显示**，而不是显示「无数据」——后者会让人以为
   *   是用量还没上报，而实际可能是插件压根没接上。
   */
  function contextOccupancyOf(session) {
    const meter = tokenMeterRef
    if (meter == null || typeof meter.contextPressure !== 'function') return null
    try {
      const p = meter.contextPressure(session)
      const tokens = typeof p?.projectedTokens === 'number' ? p.projectedTokens
        : (typeof p?.pressureTokens === 'number' ? p.pressureTokens : null)
      const window = typeof p?.contextWindow === 'number' && p.contextWindow > 0 ? p.contextWindow : null
      return { tokens, contextWindow: window }
    } catch {
      return null
    }
  }

  /**
   * 目标模型的 `reasoningEffort`：只在宿主暴露能力且能安全映射时才带，
   * 否则不带（避免 `UNSUPPORTED_REASONING_EFFORT`）。turn-stopping 与
   * `agent/created` 初始化选路共用同一份映射，保证两处行为一致。
   */
  async function effortForTarget(current, target) {
    let reasoningEffort
    let effortNote = null
    const currentEffort = current?.reasoningEffort
    if (typeof currentEffort === 'string' && currentEffort !== '') {
      if (typeof llmRef?.resolveModelInfo === 'function') {
        try {
          const info = await llmRef.resolveModelInfo(target.provider, target.model)
          reasoningEffort = pickReasoningEffort(currentEffort, info?.reasoning)
          effortNote = reasoningEffort === currentEffort
            ? { from: currentEffort, to: reasoningEffort, kind: 'kept' }
            : (reasoningEffort == null
              ? { from: currentEffort, to: null, kind: 'dropped' }
              : { from: currentEffort, to: reasoningEffort, kind: 'clamped' })
        } catch {
          effortNote = { from: currentEffort, to: null, kind: 'unresolved' }
        }
      } else {
        effortNote = { from: currentEffort, to: null, kind: 'unavailable' }
      }
    }
    return { reasoningEffort, effortNote }
  }

  /**
   * 剔除只服务于指纹比对的字段，避免它们混进账本行。
   *
   * 目前只有 `responseModel`。写成函数而不是内联的 `delete`，
   * 是因为将来若有同类字段（例如供应商侧的 `responseId`），
   * 把它们集中在一处比散落在队列调用点更不容易漏。
   */
  function stripFingerprintFields(input) {
    if (input == null || typeof input !== 'object' || !('responseModel' in input)) return input
    const { responseModel: _drop, ...rest } = input
    return rest
  }

  /**
   * 价表快照在启动时解析一次：目录内容在进程生命周期内不变，
   * 每次 flush 重解析会重复做 2000 条规则的归一化。
   * `/ledger refresh` 会重建它（后续工作包）。
   */
  // 只读、同步、失败即空：目录不可用不该阻断会话（R-9）。
  const readCatalog = (dir) => {
    const out = {}
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue
        // 点开头的文件是目录级元数据（实测宿主有 `.manifest.json`，
        // 内容是 schemaVersion/files 摘要）。它不是价目表，
        // 当成 provider 会把「形状不认识」误报成故障。
        if (f.startsWith('.')) continue
        out[f.slice(0, -5)] = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      }
    } catch (error) {
      log.warn(`[cost-ledger] catalog unreadable: ${String(error?.message ?? error)}`)
    }
    return out
  }

  // 启动时把缓存文件读进来，与配置里的 scrapedPrices 合并。
  // 文件里的价覆盖配置里的同 provider 项——文件是 `/ledger refresh` 的
  // 最新产物，比配置更「新」。
  let priceCacheMtime
  const loadPriceCache = () => {
    if (!merged.scrapedPricesFile) return { ok: true, entries: [] }
    const r = readPriceCache(merged.scrapedPricesFile, {
      readFile: (p) => readFileSync(p, 'utf8'),
      stat: (p) => statSync(p),
    })
    if (!r.ok) {
      log.warn(`[cost-ledger] price cache unusable: ${r.code} ${r.detail}`)
      return { ok: true, entries: [] }
    }
    priceCacheMtime = r.mtimeMs
    return r
  }

  const applyPriceCache = (entries) => {
    // 文件里的价优先于配置里的 scrapedPrices：前者是最新拉取结果。
    const fromConfig = merged.scrapedPrices ?? []
    const byProvider = new Map()
    for (const e of fromConfig) byProvider.set(e?.provider, e)
    for (const e of entries) byProvider.set(e?.provider, e)
    merged.scrapedPrices = [...byProvider.values()].filter((e) => e?.provider)
  }

  applyPriceCache(loadPriceCache().entries ?? [])

  // 包内自带官方价表作为零配置默认值；officialPricesDir 非空覆盖它，embeddedPrices:false 禁用。
  if ((merged.officialPricesDir == null || merged.officialPricesDir === '') && merged.embeddedPrices !== false) {
    if (existsSync(EMBEDDED_OFFICIAL_PRICES_DIR)) merged.officialPricesDir = EMBEDDED_OFFICIAL_PRICES_DIR
  }

  // 形状错误先收集，等 `diagWrite` 与审计就绪后再统一上报。
  const shapeErrors = []
  const onShapeError = (e) => shapeErrors.push(e)

  let snapshots = buildSnapshots(merged, {
    readDir: readCatalog,
    onShapeError,
  })

  // 计价回调：dryRun 与真写入都要跑，否则面板/摘要永远是 0。
  const diagWrite = (rec) => {
    if (!merged.diagnostics) return
    try {
      // 诊断文件是落盘的，同样要过脱敏（T-1）。
      const safe = redactDeep({ at: new Date().toISOString(), ...rec })
      appendFileSync(merged.diagnostics, JSON.stringify(safe) + '\n')
    } catch { /* 诊断写入失败不影响主流程 */ }
  }

  // 快照指针（R-7）：`latestId` 与该 provider 最新快照对应，刷新失败标 stale。
  // 内存里保存一份供 status 读取；domain 可用时同步落盘（`snapshots` 表）。
  const pointers = new Map()

  const persistPointer = (pointer) => {
    if (!merged.dryRun && domain) {
      void domain.table('snapshots').put(pointerKeyOf(pointer.accountId, pointer.provider), pointer)
        .catch((error) => log.warn(`[cost-ledger] pointer write failed: ${String(error?.message ?? error)}`))
    }
    diagWrite({ kind: 'pointer', provider: pointer.provider, latestId: pointer.latestId, stale: pointer.stale?.code ?? null })
  }

  const recordRefreshFailure = (providerName, { reason, code }) => {
    const accountId = merged.accounts?.[0]?.id ?? providerName
    const prev = pointers.get(pointerKeyOf(accountId, providerName))
    const pointer = pointerAfterFailure({
      previous: prev,
      accountId,
      provider: providerName,
      stale: { at: new Date().toISOString(), reason, code },
    })
    pointers.set(pointerKeyOf(accountId, providerName), pointer)
    persistPointer(pointer)
    return pointer
  }

  const recordRefreshSuccess = (providerName, snapshot) => {
    const key = pointerKeyOf(snapshot.accountId, providerName)
    const pointer = pointerAfterSuccess({
      previous: pointers.get(key),
      accountId: snapshot.accountId,
      provider: providerName,
      latestId: snapshot.id,
      fetchedAt: snapshot.fetchedAt,
    })
    pointers.set(key, pointer)
    persistPointer(pointer)
    return pointer
  }

  /**
   * 最近的已计价行（供 KPI-3 计算影子节省）。
   *
   * **现在只是退路**：面板/摘要的今日数字改从 storage 读了
   * （见 `statusInput`），这里只在 domain 没开时（dryRun / 缺接缝 /
   * `open()` 还没 resolve）顶上。正常部署下它基本是空转的。
   */
  const recentRows = []
  const RECENT_ROWS_LIMIT = 2000
  /**
   * 淘汰余量：超到 `LIMIT + SLACK` 才一次性裁回 `LIMIT`。
   *
   * 部署走 `dryRun: false` 时 `rememberRows` 在 `enrich` 里被**逐行**调用，
   * 逐行 `splice(0, 1)` 每行要搬移 1999 个指针（实测约 5.5 µs/行）。
   * 批量淘汰把代价摊到每 SLACK 行一次。数组因此最多暂存 LIMIT+SLACK 行——
   * 消费方只读不改，语义不变。
   */
  const RECENT_ROWS_SLACK = 500

  const rememberRows = (rows) => {
    for (const row of rows ?? []) {
      recentRows.push(row)
    }
    if (recentRows.length > RECENT_ROWS_LIMIT + RECENT_ROWS_SLACK) {
      recentRows.splice(0, recentRows.length - RECENT_ROWS_LIMIT)
    }
  }

  /**
   * 某条路线在给定用量下的生效单价。
   *
   * 走 `settle()` 而不是自己查价目表：倍率链、分时价、规则匹配全在引擎里，
   * 这里另写一套必然漂移。算不出时返回 `null`——调用方据此退回保守路径。
   */
  function effectiveRatesOf(route, usage, ts, window) {
    if (route == null || typeof route.provider !== 'string') return null
    const picked = selectSnapshotFor(snapshots, { provider: route.provider, at: ts })
    if (!picked.ok) return null
    const priced = settle({
      snapshot: picked.snapshot,
      model: route.model,
      usage,
      // R-1 时段必须传：`contextOf` 缺省 `offPeak`，不传的话**峰段会按
      // 谷段价做决策**（带 `peaks` 的价表会算错）。
      // 当前部署的 commandcode.json 的 peaks 只覆盖 deepseek-v4 系列，
      // 所以现在不生效——但路由到那类模型就会激活。
      ctx: { window },
      snapshotRef: {
        accountId: picked.snapshot.accountId,
        provider: picked.snapshot.provider,
        id: picked.snapshot.id,
      },
    })
    return priced.ok ? (priced.pricing?.effective ?? null) : null
  }

  /**
   * 这次切换的经济性（`ledger/rewarm.js`）。
   *
   * `input` 就是刚完成的那个请求：它的 `usage.tokens.cacheRead` 正是
   * 切换会打碎的缓存规模，`input.provider/model` 是当前路线。所以**不需要
   * 额外的每会话状态**——事件本身就带着判据需要的全部输入。
   */
  function economicsOf(input, target, window) {
    const usage = input?.usage
    if (usage == null || target == null) return { ok: false, code: 'NO_USAGE_OR_TARGET' }
    const current = effectiveRatesOf({ provider: input.provider, model: input.model }, usage, input.ts, window)
    const targetRates = effectiveRatesOf(target, usage, input.ts, window)
    if (current == null || targetRates == null) return { ok: false, code: 'NO_EFFECTIVE_RATES' }
    return switchEconomics({
      tokens: usage.tokens,
      currentEffective: current,
      targetEffective: targetRates,
      // P-20：回收窗口。缺省走 rewarm.js 的默认值。
      horizon: merged.policy?.switchHorizon,
    })
  }

  /** 该路线变化是否由插件的 `switch` 审计造成（按 sessionId + 时间窗匹配）。 */
  function isPluginSwitchBetween(prev, next) {
    const sid = String(prev?.sessionId ?? '')
    if (sid === '') return false
    const t0 = Date.parse(prev?.ts ?? '')
    const t1 = Date.parse(next?.ts ?? '')
    if (!Number.isFinite(t0) || !Number.isFinite(t1)) return false
    return allAudit().some((e) => (
      e?.kind === 'switch'
      && String(e?.sessionId ?? '') === sid
      && Date.parse(e?.at ?? '') >= t0
      && Date.parse(e?.at ?? '') <= t1
    ))
  }

  /**
   * 读回账本行。`keys` 给定时只读那些桶（读取优化），否则读全部。
   *
   * 与 `/ledger export` 同一套遍历：`KvTable.keys()` 是快照迭代器，
   * 可安全在读取期间遍历。
   *
   * **读不到时返回 `null`，不是 `[]`**——调用方必须能区分「读不到」与
   * 「读到了 0 行」：把两者混同，面板会把故障显示成「今天没花钱」。
   * `/ledger` 摘要与 `/ledger --json` 的契约是「只读，永不失败」，所以这里不抛错；
   * 与 `readAudit` 的 `listAuditMonths` 抛错不同（那里有调用方接）。
   *
   * 表不支持列举也要走 null：宿主契约里 `keys()` 是有的，但假 domain
   * 与降级环境未必——直接调会抛 `TypeError` 把整个 `/ledger --json` 带崩。
   */
  function readLedgerRows(keys) {
    if (domain == null) return null
    const table = domain.table('buckets')
    if (typeof table?.keys !== 'function') return null
    const out = []
    for (const hour of table.keys()) {
      if (keys != null && !keys.has(String(hour))) continue
      const bucket = table.get(hour)
      for (const e of bucket?.entries ?? []) out.push(e)
    }
    return out
  }

  const onPrice = (r) => {
    if (r.ok) {
      stats.priced += 1
      stats.totalMicro += r.micro
      diagWrite({ kind: 'priced', micro: r.micro })
    } else {
      stats.unpriced += 1
      diagWrite({ kind: 'unpriced', code: r.code })
    }
  }

  /** 影子基准解析所需的归一化偏好配置（ADR-0014 / ADR-0015）。 */
  const pricingConfig = {
    candidates: routing.candidates,
    preferences: routing.preferences,
    baseline: routing.baseline,
  }

  /**
   * 是否允许接管路由：新写法显式 `mode: auto|locked` 或旧写法 `enabled: true`
   * 才接管；两者都缺省时保持 M1 的只读默认（旧 `routes` 配置零迁移依赖这一点）。
   * `enabled: false` / `mode: off` 一律关闭。
   */
  function routingEnabled() {
    if (merged.policy?.enabled === false || routing.policy.mode === 'off') return false
    if (merged.policy?.mode === 'auto' || merged.policy?.mode === 'locked') return true
    return merged.policy?.enabled === true
  }

  const sink = merged.dryRun || !seams.contexts.ledger
    // dryRun 的语义是「计价但**不写库**」，不是「什么都不做」——
    // 否则 /ledger --json/面板无法回答「如果写了会是多少」。
    // 缺 storage 接缝时走同一条降级路径：账本退化为内存统计（R-9）。
    ? async (batch) => {
        const priced = batch.map((row) => enrichWithPricing(row, snapshots, onPrice, {}, pricingConfig))
        rememberRows(priced)
        return { written: batch.length }
      }
    : async (batch) => {
        if (sinkError) return { written: 0, error: sinkError }
        if (!domain) return { written: 0, error: 'ledger-domain-not-open' }
        bucketSink ??= createBucketSink({
          domain,
          // localDate 是写入时定稿的本地日（04-DATA §4 规则 1），必须按配置时区
          // 换算；缺省交给 sink 的 UTC 只用于没有时区配置的调用方。
          timeZone: merged.windows?.tz ?? merged.timeZone ?? 'UTC',
          // 在写入那一刻计价并固化（R-6「写入时定稿」）。
          // 同时带上 `accounts`，让 `toLedgerEntry()` 能解析池归属（AC-DATA-04）。
          enrich: (row) => {
            const priced = enrichWithPricing(row, snapshots, onPrice, {}, pricingConfig)
            rememberRows([priced])
            return { ...priced, accounts: merged.accounts ?? [] }
          },
        })
        return bucketSink(batch)
      }

  /**
   * 审计条目在内存里也留一份：`/ledger audit` 必须能立刻回答「刚才发生了什么」，
   * 不能只依赖 storage（它可能是异步打开的，甚至根本没开）。
   * 落盘是额外一份，不是唯一一份。
   *
   * **两个 sink 必须由同一个入口写。** 此前 `switch` 审计只走 `appendAudit`、
   * 绕过了这里，于是 `auditLog` 里一条切换都没有——`todaySwitchCount()` 恒为 0、
   * KPI-4 恒显示「无数据（尚未发生切换）」、`/ledger audit` 与 `/ledger export` 都看不到切换。
   * 真机实测：诊断里 5 次 `route-switch`，`kind: audit` 一条都没有。
   */
  const auditLog = []
  /** 展示窗口上限。完整历史在 `auditHistory` 与 storage 的 audit 月桶里。 */
  const AUDIT_MEMORY_LIMIT = 200

  /**
   * 统计口径的完整审计历史 = 启动时从 storage 读回的 + 本进程产生的。
   *
   * **本进程产生的条目必须也进这里。** 早先 `persistedAudit` 只在 `open()`
   * 读一次 storage，于是本进程超过 200 条后被 `auditLog` 淘汰的条目就真丢了
   * ——实测 storage 里有 250 条，`/ledger audit 1000` 只显示 200。
   * 现在 `rememberAudit` 两个数组都写，`auditLog` 只当展示窗口。
   */
  const auditHistory = []
  const AUDIT_HISTORY_LIMIT = 10_000
  const AUDIT_HISTORY_SLACK = 2_000
  let auditHistoryDropped = 0

  /**
   * 串行化落盘链。
   *
   * 宿主的 `put` 是整条替换，且**不串行化并发写**（`ledger/write.js` 文件头
   * 的「单写者」契约）。fire-and-forget 的 `appendAudit` 在同一次
   * `session/event` 产生两条审计时会丢条目：两者 `get` 到同一个空月桶，
   * 后者覆盖前者。**实测期望落 2 条、实际 1 条。**
   *
   * 最容易触发的组合是「降级链全不可用」+「响应侧模型指纹不符」——
   * 也就是「路由按 A 报价、上游实际给 B」这个真实场景。这次改动把它放大了：
   * 改之前这两类只记内存，现在全落盘。
   */
  let auditChain = Promise.resolve()

  function persistAudit(list) {
    auditChain = auditChain
      .then(() => appendAudit(domain, list))
      .catch((error) => {
        log.warn(`[cost-ledger] audit write failed: ${String(error?.message ?? error)}`)
      })
    return auditChain
  }

  /**
   * 预期会有 domain。dryRun 或缺 ledger 接缝时 `open()` 永远不会成功，
   * 此时不攒待写队列——否则 `pendingAudit` 会无界增长。
   */
  const expectDomain = !merged.dryRun && seams.contexts.ledger

  /**
   * domain 打开前产生的审计。启动阶段的接缝与形状错误都发生在
   * `open()` resolve 之前，那时还没有可写的地方。
   *
   * **必须有上限**：`expectDomain` 只挡住「本来就不该有 domain」的情况。
   * `open()` 失败或挂起时 `domain` 永远是 null 而 `expectDomain` 仍为真，
   * 没有上限的话这个数组会跟着常驻进程无界增长。
   */
  const pendingAudit = []
  const PENDING_AUDIT_LIMIT = 2000
  let pendingAuditDropped = 0

  /**
   * @param {object[]} entries
   * @param {{persist?: boolean}} [opts]
   *   `persist: false` 表示调用方自己负责落盘——目前只有 `createGapRecorder`：
   *   它有独立的写失败计数（`stats.writeFailures`），在这里再写一遍会在
   *   月桶里留下两条同样的条目。
   */
  function rememberAudit(entries, { persist = true } = {}) {
    const list = (entries ?? []).filter((e) => e != null)
    if (list.length === 0) return

    for (const e of list) {
      auditLog.push(e)
      diagWrite({ kind: 'audit', code: e.kind, reason: e.reason })
    }
    if (auditLog.length > AUDIT_MEMORY_LIMIT) {
      auditLog.splice(0, auditLog.length - AUDIT_MEMORY_LIMIT)
    }

    // 统计口径的完整历史——`allAudit()` 的数据源。`auditLog` 只有 200 条。
    for (const e of list) auditHistory.push(e)
    if (auditHistory.length > AUDIT_HISTORY_LIMIT + AUDIT_HISTORY_SLACK) {
      const drop = auditHistory.length - AUDIT_HISTORY_LIMIT
      auditHistory.splice(0, drop)
      auditHistoryDropped += drop
      if (auditHistoryDropped === drop) {
        log.warn('[cost-ledger] 审计历史超过内存上限：丢弃最早的条目（storage 里有完整副本）')
      }
    }

    if (!persist || !expectDomain) return
    if (domain == null) {
      pendingAudit.push(...list)
      if (pendingAudit.length > PENDING_AUDIT_LIMIT) {
        const drop = pendingAudit.length - PENDING_AUDIT_LIMIT
        pendingAudit.splice(0, drop)
        pendingAuditDropped += drop
        // 只在第一次丢弃时告警：每条都喊会把日志淹掉，而「丢了多少」在下面汇总。
        if (pendingAuditDropped === drop) {
          log.warn('[cost-ledger] 账本未打开，审计只能留内存：开始丢弃最早的待写条目')
        }
      }
      return
    }
    persistAudit(list)
  }

  /** 启动时从 storage 读回的跨进程审计。只读；本进程产生的条目走 `auditLog`。 */
  /** 完整审计：统计口径的数据源。`auditLog` 是它的展示窗口子集。 */
  function allAudit() {
    return auditHistory.length > 0 ? auditHistory : auditLog
  }

  /** `/ledger audit [n]` 的取数：最新在前。`n` 缺省时全给。 */
  function recentAudit(n) {
    const all = allAudit()
    const limit = Number.isSafeInteger(n) && n > 0 ? n : all.length
    return all.slice(-limit).reverse()
  }

  /**
   * 今天的自动切换次数。
   *
   * **只是计数，不做任何拦截**：曾有的 P-03 上限已移除（见 `domain/switch.js`
   * 文件头），路由不该被人工次数上限削弱。
   *
   * 从审计推导而不是单独存计数器——审计已因为别的理由必须存在，
   * 再存一份就有两个真相。
   *
   * **统计口径**：`status` 是给人看的全局视图，拿不到稳定的当前会话 id，
   * 这里按**当天全部会话**的自动切换总数展示，措辞上说明是「今日」
   * 而非「本会话」——宁可多报也不假装精确。
   */
  function todaySwitchCount() {
    const localDate = localDateOf(Date.now(), merged.timeZone ?? 'UTC')
    return allAudit().filter((e) => (
      e?.kind === 'switch'
      && e.actor === 'system'
      && localDateOf(e.at, merged.timeZone ?? 'UTC') === localDate
    )).length
  }

  // 行级缺口：队列溢出丢行、关闭时最后一次 flush 仍失败，都要留痕
  // （04-DATA §4 规则 13）。dryRun 或 domain 未打开时只计数不写。
  const gaps = createGapRecorder({
    getDomain: () => (merged.dryRun || !seams.contexts.ledger ? null : domain),
    // 传脱敏过的 logger：缺口告警里可能带 storage 错误信息，同样是出口。
    logger: log,
    onRecord: (entry, gap) => {
      // `persist: false`：`createGapRecorder` 自己写 `appendAudit` 并统计写失败，
      // 这里再写一遍会在月桶里留下两条同样的条目。
      rememberAudit([entry], { persist: false })
      diagWrite({ kind: 'ledger-gap', code: gap.kind, lostCount: gap.lostCount, window: gap.window })
    },
  })

  // T-7：宿主目录里形状不认识的文件已在加载时被拒；这里留痕。
  // 一条 provider 一条，带错误码——「解析不出来」必须能追到具体文件。
  if (shapeErrors.length > 0) {
    rememberAudit(shapeErrors.map((e, i) => ({
      id: `shape-unsupported:${new Date().toISOString()}:${i + 1}`,
      at: new Date().toISOString(),
      kind: 'refresh',
      actor: 'system',
      reason: `${e.code}：${e.kind}/${e.provider}`,
      detail: { code: e.code, kind: e.kind, provider: e.provider, detail: e.detail },
    })))
    for (const e of shapeErrors) {
      log.warn(`[cost-ledger] shape unsupported in ${e.kind}/${e.provider}: ${e.detail}`)
    }
  }

  // R-9：探到缺接缝时立刻记审计（含接缝名与后果），并写一条诊断。
  if (seams.audit.length > 0) {
    rememberAudit(seams.audit)
    for (const seam of seams.missing) {
      log.warn(`[cost-ledger] seam missing: ${seam.name} — ${seam.missing}`)
    }
  }

  const queue = createQueue({
    batchSize: merged.batchSize,
    flushIntervalMs: merged.flushIntervalMs,
    maxPending: merged.maxPending,
    sink,
    onOverflow: (info) => gaps.onOverflow(info),
    onFlush: (result) => {
      if (result?.error) {
        stats.failed += 1
        return
      }
      stats.flushed += result?.written ?? 0
      if (merged.logEvery > 0 && stats.flushed > 0 && stats.flushed % merged.logEvery < merged.batchSize) {
        log.info(`[cost-ledger] flushed ${stats.flushed} rows, skipped ${stats.skipped}`)
      }
    },
  })

  if (!merged.dryRun && seams.contexts.ledger) {
    // 打开 ledger domain。失败不抛——账本不可用不该阻断会话（R-9），
    // 但要记录下来，后续 flush 会带 `ledger-domain-not-open` 错误。
    Promise.resolve()
      .then(() => ctx.storageDomain?.open(costLedgerDomain))
      .then((d) => {
        domain = d
        // **不在这里注册 dispose**：cordis 按注册顺序执行 disposer，
        // 而队列的 dispose 在下面注册。先关 domain 会让最后一次 flush
        // 撞上已关闭的单元（真机实测：行被丢弃并记 write-failed 缺口）。
        // 关闭统一由下面那个 effect 负责。
        // domain 打开后补写打开前攒下的审计（接缝、形状错误等）：
        // 那时还没有可写的地方。
        if (pendingAudit.length > 0) {
          // 走串行链：否则它与上面 `rememberAudit` 已经在飞的写入会并发，
          // 两者 `get` 到同一个空月桶，后者覆盖前者。
          const batch = pendingAudit.splice(0)
          persistAudit(batch)
        }
        // 跨进程审计：启动时读一次，之后本进程的条目由 `rememberAudit` 追加。
        // 读失败必须如实告警——`readAudit` 的契约是「读失败上抛」，吞掉会让
        // KPI-4 把「读不到」当成「没有切换」。
        void readAudit(d).then((entries) => {
          for (const e of entries ?? []) auditHistory.push(e)
        }).catch((error) => {
          log.warn(`[cost-ledger] audit 读回失败（KPI-4 只统计本进程）：${String(error?.message ?? error)}`)
          diagWrite({ kind: 'audit-read-failed', message: String(error?.message ?? error) })
        })

        // 打开前丢过条目就如实说出来——静默丢弃等于把「审计不全」藏起来。
        if (pendingAuditDropped > 0) {
          log.warn(`[cost-ledger] 账本打开前已丢弃 ${pendingAuditDropped} 条审计`)
          diagWrite({ kind: 'pending-audit-dropped', dropped: pendingAuditDropped })
        }
      })
      .catch((error) => {
        sinkError = `ledger-domain-open-failed: ${String(error?.message ?? error)}`
        log.error(`[cost-ledger] ${sinkError}`)
      })
  }

  /**
   * 订阅已提交事件。
   *
   * `session/event` 的回调必须**同步返回**：宿主的事件循环不应被写盘拖住，
   * 所以这里只做映射与入队，flush 由定时器驱动。
   */
  const off = ctx.on('session/event', (session, event) => {
    stats.seen += 1

    // 记下「这个会话已经跑完一个回合」——`checkSwitchAdmission` 的
    // 长会话保护据此判断是否还有资格主动切换。
    // 放在最前面：即使这条事件因为 usage 解析失败被跳过，「回合已结束」
    // 这个事实仍然成立，与记账成败无关。
    if (event?.type === 'turn/end') {
      const endedId = String(session?.header?.id ?? '')
      if (endedId !== '') startedSessions.add(endedId)
    }

    // 路线来源：观察宿主的 `model/selection`。它本身不进账本（没有 usage），
    // 但它决定了**下一行**的路线是谁选的。
    if (event?.type === 'model/selection') {
      const selId = String(session?.header?.id ?? '')
      if (selId !== '') {
        const fromPlugin = pendingPluginSelection.has(selId)
        routeSourceBySession.set(selId, fromPlugin ? 'plugin' : 'host')
        pendingPluginSelection.delete(selId)
        // 宿主/用户自己换了模型：之前记下的「插件上次想切到哪」已经过期。不清掉的话，
        // 之后这条会话上任何 MODEL_SWITCH_COMPACTION_FAILED 都会把那条**无关**的旧路线
        // 写进冷却表，而真正失败的那条不会被冷却。
        if (!fromPlugin) lastAttemptedRoute.delete(selId)
      }
    }

    // 在线订阅路径：宿主新会话的内存 header 可能尚未带默认 delegationDepth，
    // 由 mapping 在线补 0（origin=subagent 的不补）；回填/旧日志仍缺省不写。
    const mapped = toLedgerInput(event, session, { live: true })
    let input = mapped
    if (!mapped.ok) {
      // usage 缺失时按 R-6 估算，而不是丢行——估算行由 R-6a 排除出统计。
      // 其余跳过理由照旧，不尝试补救。
      const estimated = mapped.reason === 'no-usage'
        ? withEstimatedUsage(mapped.estimateInput, { estimate: merged.estimate })
        : null
      if (estimated == null) {
        stats.skipped += 1
        stats.skipReasons[mapped.reason] = (stats.skipReasons[mapped.reason] ?? 0) + 1
        return
      }
      input = estimated
      stats.estimated += 1
      diagWrite({ kind: 'estimated', seq: input.seq, tokens: input.usage.tokens })
    }

    stats.accepted += 1
    diagWrite({
      kind: 'accepted',
      seq: input.seq,
      provider: input.provider,
      model: input.model,
      tokens: input.usage.tokens,
      // 路线来源进诊断：真机上「这一行是插件切的还是宿主选的」要能直接核对。
      ...(routeSourceBySession.has(String(session?.header?.id ?? ''))
        ? { routeSource: routeSourceBySession.get(String(session?.header?.id ?? '')) }
        : {}),
    })

    // R-10 + R-2：写入时定稿 `role`/`lane`（04-DATA §4 规则 1）。
    // 两者都从事件现场确定性推导，不依赖易失内存，重放同一段日志得到同一结果。
    //
    // `lane` 是**记账元数据**（这一行本该落在哪个槽），与实际是否切换无关：
    // M1 只读时 `policy.enabled: false` 也照样记，否则账本无法回答
    // 「如果按策略跑会走哪条」。`role` 解析不出时 lane 也无从谈起。
    const role = resolveRole({ cwd: session?.header?.cwd, config: roleConfig })
    const window = classifyWindow(merged.windows, input.ts ?? event.time)

    // R-2 / R-3 / T-2 走**同一条决策链**，而不是只在记账时复述一遍规则。
    // 这样账本上的 `lane` 与实际会走的槽位永远一致——两处各写一遍必然漂移。
    //
    const eventSessionId = String(session?.header?.id ?? '')
    const decision = role.role === 'unknown'
      ? { lane: 'unknown', reason: 'role-unknown' }
      : selectRoute({
        role: role.role,
        window,
        // ADR-0010 修订 / ADR-0015：子代理按自己的 origin 命中规则，不继承父路线。
        origin: originOfSession(session),
        policy: routing.policy,
        candidates: routing.candidates,
        preferences: routing.preferences,
        accounts: merged.accounts ?? [],
        cooling,
        allowedProviders: role.allowedProviders,
        noSwitch: role.noSwitch,
        now: Date.parse(input.ts ?? event.time ?? new Date().toISOString()),
        sessionStarted: startedSessions.has(eventSessionId),
        switchOnSteering: merged.policy?.switchOnSteering === true,
      })

    // `unknown` 是合法值：role 解析不出来时不该编一个槽位。
    const lane = decision.lane ?? 'unknown'

    /**
     * M2 接线：把决策结果喂给 `agent/turn-stopping`。
     *
     * 为什么在这里缓存而不是在 turn-stopping 里现算：
     *   - 决策依赖 `role`（来自 `session.header.cwd`）、`window`（时段）、
     *     池状态与冷却，这些在 `session/event` 现场都有；
     *   - `turn-stopping` 只拿到 `{ agent, turn, signal }`，没有 cwd 与事件；
     *   - 更重要的是**可追溯**：账本记的 `lane` 与真正执行的切换必须是
     *     同一次计算的结果，分两处算必然漂移。
     *
     * 只在「有确定目标」时保留。
     *
     * **不要用 `decision.needed` 过滤**：`selectRoute()` 的 `needed` 依赖它收到的
     * `current` 参数，而记账路径刻意不传（账本不该依赖易失的运行态）。
     * 缺少 `current` 时 `needsSwitch()` 返回 `{needed: false, reason:'unknown-current'}`，
     * 于是所有决策都会被这个条件滤掉——实测过，接线一条都不触发。
     * 真正的「是否要切」由执行侧拿到 `agent.model.current()` 后再判。
     */
    if (decision.route != null) {
      pendingRoute.set(String(session?.header?.id ?? ''), {
        route: decision.route,
        reason: decision.reason,
        lane,
        role: role.role,
        /**
         * R-11 准入结论。`decision.needed` 之所以不能在这里用，是因为
         * 记账路径没有 `current`（账本不该依赖易失内存），`needed` 恒为 false。
         * 但 `admission` 是**独立算出**的：它只看审计、上下文、会话年龄，
         * 与 `current` 无关，所以在这里过滤是安全的。
         *
         * `admission === null` 表示「还没到判准入的那一步」（选到同一条路线），
         * 这种决策本来就不需要切换，交给执行侧的 `current` 比较兜底。
         */
        admission: decision.admission ?? null,
        // 偏好模式（ADR-0014）选中的候选 id；旧槽位模式为 null（不写账本/诊断）。
        candidateId: decision.candidateId ?? null,
        // 主动 / 故障 / 手动三态：
        //   manual   —— `policy.lane` 显式锁定且锁定的路线可用（`reason === 'locked'`）。
        //               用户意图优先：不受冷却、经济性、时间窗口限制。
        //   failover —— 降级链选中的（`reason` 以 `fallback:` 开头）。能跑起来优先于省钱。
        //   proactive —— 其余主动切换。由经济性决定，算不出才退回 `admission`。
        //
        // 判 `reason === 'locked'` 而不是「`policy.lane` 是否锁定」：锁定但首选
        // 不可用时会走降级链，那仍是 failover，不该被当成手动意图放行。
        kind: decision.reason === 'locked'
          ? 'manual'
          : (String(decision.reason ?? '').startsWith('fallback:') ? 'failover' : 'proactive'),
        // 手动也照算经济性：诊断里能看到「这次手动切换的重灌代价是多少」，
        // 用户据此判断锁定值不值。两个 `settle()` 的开销可以接受。
        economics: economicsOf(input, decision.route, window),
        at: Date.now(),
      })
    }

    // R-5 全链不可用（AC-REL-01）：保持当前路线，但**必须留痕**。
    // 不写审计的话，「为什么这一轮没切」就只有一个内存里的决策对象，
    // 用户和管理员都看不到。每一跳的具体原因在 `skipped` 里。
    if (decision.reason === 'ROUTE_NO_AVAILABLE_ROUTE') {
      rememberAudit([{
        id: `no-route:${eventSessionId}:${input.seq ?? 0}`,
        at: new Date().toISOString(),
        kind: 'route-no-available',
        actor: 'system',
        reason: 'ROUTE_NO_AVAILABLE_ROUTE：降级链全部不可用，保持当前路线',
        sessionId: eventSessionId,
        detail: { skipped: decision.skipped, role: role.role, lane },
      }])
      diagWrite({ kind: 'no-available-route', session: eventSessionId, skipped: decision.skipped })
    }

    // T-3 响应侧模型指纹（AC-SEC-06）：响应自称的模型与请求不符时留痕。
    // 只报告，不改路由——别名映射（`gpt-4` → `gpt-4-0613`）会造成误伤，
    // 由用户看到告警后自行决定。宿主不暴露该字段时 `status: 'unknown'`，
    // 这是能力边界而非缺陷，所以不写审计（否则每行都刷一条噪声）。
    if (typeof input.responseModel === 'string') {
      const fp = checkModelFingerprint(
        { provider: input.provider, model: input.model },
        { provider: input.provider, responseModel: input.responseModel },
      )
      if (fp.status === 'mismatch') {
        rememberAudit([modelMismatchAuditEntry({
          id: `model-mismatch:${input.sessionId}:${input.seq}`,
          at: new Date().toISOString(),
          sessionId: input.sessionId,
          seq: input.seq,
          requested: { provider: input.provider, model: fp.requestedModel },
          observed: { provider: input.provider, responseModel: fp.observedModel },
        })])
        diagWrite({ kind: 'model-mismatch', seq: input.seq, requested: fp.requestedModel, observed: fp.observedModel })
      }
    }

    // 账本行的 candidateId 必须与行上的实际路线一致：决策目标可能在
    // turn-stopping 被经济性/冷却否决（或降级），所以按实际 provider/model
    // 在候选目录里匹配，而不是照抄 `decision.candidateId`（那是目标 id，
    // 用于 switch 诊断/审计）。目录里找不到实际路线则不写。
    const rowCandidateId = candidateIdForRoute(
      { provider: input.provider, model: input.model },
      routing.candidates,
      decision.candidateId,
    )
    queue.push({
      key: idempotencyKey(input),
      // `responseModel` 只用于上面的指纹比对，不进账本行——
      // 它不在 04-DATA 的 LedgerEntry schema 里，混进去会让行多出
      // 无法被下游解释的字段。
      value: {
        ...stripFingerprintFields(input),
        role: role.role,
        lane,
        window,
        roleSource: role.source,
        // 偏好模式实际路线的候选 id（ADR-0014）；旧槽位模式缺省不写。
        ...(rowCandidateId != null ? { candidateId: rowCandidateId } : {}),
        // 没观测到选择事件时不写——「不知道」与「宿主选的」必须可区分。
        ...(routeSourceBySession.has(eventSessionId)
          ? { routeSource: routeSourceBySession.get(eventSessionId) }
          : {}),
      },
    })
  })

  /**
   * M2 路由执行：轮次边界调 `agent.model.select()`。
   *
   * 三个必须守住的边界：
   *
   * 1. **只用 `agent.model.select()`，不用界面那条 session-controller 的选模型接口。**
   *    后者会调 `agentDefaultModel` 的保存接口改写 profile 的 patch 文件
   *    （`dsh-api-session-controller/lib/index.js:774`），这正是 03 §1 红线
   *    禁止的「用默认模型保存接口做时段切换」。
   * 2. **`policy.enabled` 为 false 时一律不切。** 那是用户明确关掉了接管。
   * 3. **切换失败只记日志，不抛出。** 宿主的事件派发不能因为我们的失败而中断。
   *
   * 已知局限（实测）：`turn-stopping` 在最后一次 steering drain **之前**触发。
   * 若该回合还有 steering 续接，选择会落在同一回合的续接步上，而不是下一回合。
   *
   * 应对（R-4 的两级语义）：
   *   - **默认**：已跑完一个回合的会话不再主动切换（`sessionStarted` 关卡），
   *     把「零成本窗口」限定在新会话——这是 R-4 原文「只在**新会话**，
   *     或当前上下文 < P-19 的短会话轮次边界生效」的最严格读法。
   *   - **可选**：`policy.switchOnSteering: true` 放开这一关，用户的代价是
   *     steering 时前缀缓存会碎。
   */
  const offTurnStopping = ctx.on('agent/turn-stopping', async (payload) => {
    if (!routingEnabled()) return

    const agent = payload?.agent
    const sessionId = String(agent?.session?.header?.id ?? '')
    if (sessionId === '') return

    const pending = pendingRoute.get(sessionId)
    if (pending == null) return

    // 用完即弃：同一决策只执行一次，否则每轮都会重复切换。
    pendingRoute.delete(sessionId)

    const target = pending.route
    const current = agent.model?.current?.()
    if (current != null
      && current.provider === target.provider
      && current.model === target.model) {
      return
    }

    /**
     * R-11 准入拦截。
     *
     * 拦截在这里而不是在 `selectRoute()` 里，是因为那时还不知道
     * `agent.model.current()`——「选到的路线」与「当前路线」相同就不算切换，
     * 不该写审计。
     *
     * ## 主动切换由经济性决定，时间窗口退为退路
     *
     * 原判据是「已跑完一回合的会话不切」，理由是「新会话第一轮还没有上下文，
     * 切模型零成本」。**那个前提是错的**：前缀缓存在同一回合的第一个请求
     * 就已建立（见 `startedSessions` 的注释与真机取证）。
     *
     * 而把判据改成「已发出过带 usage 的请求」会让每个会话在 turn 1 就被标成
     * 已开始 → 永远不切，收益归零。**时间窗口这条路走不通。**
     * 真正的问题是「这次切换还值不值」，由 `ledger/rewarm.js` 算：
     * 划算就切，不划算就不切——它既能放宽也能收紧。
     *
     * 算不出经济性（缺价表 / 缺目标快照）时**退回**时间窗口闸：
     * 未知时保守，而不是突然放行一切。
     *
     * failover 放行——能跑起来优先于省钱。**但只在当前路线真的跑不起来时**，
     * 见下面 `kind` 的重判。
     */
    // 降级豁免只应成立于「当前路线真的不可用」。`selectRoute` 的 `fallback:<id>` 判据是
    // 「前面有候选被跳过」，与当前路线好不好无关：首选候选池到期 / 在冷却 / 不在白名单 /
    // 规则里写了不存在的 id，都会让后面命中的那条被标成 failover，从而整块跳过冷却与
    // 重灌经济性闸。可当前路线明明还能跑——那时切到备选仍是一次**主动**优化，该过闸。
    //
    // 这里用执行侧拿得到的 `agent.model.current()` 重新判一次；判据与选路的 `usable()` 同源。
    const currentRouteUsable = routeUsable(current, {
      accounts: merged.accounts ?? [],
      cooling,
      allowedProviders: resolveRole({ cwd: agent?.session?.header?.cwd, config: roleConfig }).allowedProviders,
    })
    const kind = pending.kind === 'failover' && currentRouteUsable ? 'proactive' : pending.kind
    const admission = kind === pending.kind
      ? pending.admission
      : checkSwitchAdmission({
        kind,
        sessionStarted: startedSessions.has(sessionId),
        switchOnSteering: merged.policy?.switchOnSteering === true,
      })

    if (kind === 'proactive') {
      // 只有 proactive 受这三道闸管。**manual 与 failover 一律放行**：
      //   manual   —— `policy.lane` 显式锁定，是用户意图。经济性闸否决它就等于
      //               「手动模式不可用」，与配置里写的东西直接矛盾。
      //   failover —— 故障降级（当前路线真的不可用），能跑起来优先于省钱。
      //
      // **迟滞先于经济性**：便宜的检查先做。经济性闸每次都独立评估，对同一对
      // 路线几乎总给同一结论，挡不住 lane 来回摆动；冷却才是防反复重灌的那道。
      const last = lastSwitchAt.get(sessionId)
      if (last != null) {
        const since = Date.now() - last
        const cooldownMs = cooldownMsOf()
        if (since < cooldownMs) {
          diagWrite({
            kind: 'route-switch-denied',
            session: sessionId,
            turn: payload?.turn,
            reason: 'SWITCH_COOLDOWN',
            target: { provider: target.provider, model: target.model },
            wanted: pending.reason,
            sinceLastSwitchMs: since,
            cooldownMs,
          })
          return
        }
      }

      const econ = pending.economics
      if (econ?.ok === true) {
        if (!econ.worthIt) {
          diagWrite({
            kind: 'route-switch-denied',
            session: sessionId,
            turn: payload?.turn,
            reason: 'REWARM_NOT_WORTH_IT',
            target: { provider: target.provider, model: target.model },
            wanted: pending.reason,
            reWarmCost: econ.reWarmCost,
            savingPerRequest: econ.savingPerRequest,
            horizon: econ.horizon,
            breakEvenRequests: econ.breakEvenRequests,
          })
          return
        }
      } else if (admission != null && admission.allowed !== true) {
        diagWrite({
          kind: 'route-switch-denied',
          session: sessionId,
          turn: payload?.turn,
          reason: admission.reason,
          target: { provider: target.provider, model: target.model },
          wanted: pending.reason,
          // 记下「为什么没能用经济性判」——否则「不切」会看起来像策略性拒绝，
          // 实际是算不出来。
          economicsUnavailable: econ?.code ?? 'NO_ECONOMICS',
        })
        return
      }
    }

    // 目标模型的 reasoningEffort：只在宿主暴露能力且能安全映射时才带，
    // 否则不带（与修复前一致，避免 UNSUPPORTED_REASONING_EFFORT）。
    // 这段 await 必须在 select() 挂号之前完成，挂号到 select() 之间不能有 await。
    const { reasoningEffort, effortNote } = await effortForTarget(current, target)

    try {
      // 记下「要切到哪」——切换失败时 `agent/request-error` 靠它找出
      // 该冷却哪条路线（宿主的 failure 不带 provider/model）。
      lastAttemptedRoute.set(sessionId, { ...target, turn: payload?.turn })
      // **必须在 select() 之前挂号**：宿主的 `agent.model.select()` 内部会向
      // session 追加 `model/selection` 事件，而 `Session.commit()` 会**同步**
      // 通知 `session/event` 观察者（dsh-session/lib/index.js:1657-1677）。
      // 先 select 后挂号会晚一步——插件自己的切换被记成 `host`，残留的
      // `pendingPluginSelection` 还会把下一次宿主选择误记成 `plugin`。
      // 实测证据：`.spike/verify-peak/cost-ledger.diag.jsonl` 里插件放行后，
      // 第二回合 accepted 行的 routeSource 仍是 `host`。
      pendingPluginSelection.add(sessionId)
      agent.model.select({
        provider: target.provider,
        model: target.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
      // 能走到 select() 说明 provider/model 至少有一项与当前不同，宿主必然
      // append 一条 `model/selection`；同步派发时上面已消费挂号，异步派发时
      // 留给后面的那条选择事件。抛错才需要清掉（见 catch）。
      // select() 成功之后才记：失败的切换不该占冷却。
      recordSwitch(sessionId, Date.now())
      diagWrite({
        kind: 'route-switch',
        session: sessionId,
        turn: payload?.turn,
        // manual 时经济性照算但不否决——记下来让用户看到「这次手动切换花了多少重灌」。
        // 降级被重判成 proactive 时记的也是重判后的 kind：这次切换确实过了闸。
        switchKind: kind,
        from: current == null ? null : { provider: current.provider, model: current.model },
        to: { provider: target.provider, model: target.model },
        reason: pending.reason,
        lane: pending.lane,
        role: pending.role,
        ...(pending.candidateId ? { candidateId: pending.candidateId } : {}),
        // reasoningEffort 的去向（保留／降档／不带）：验证「切换后 effort 不丢」
        // 靠诊断直接核对，而不是从下一回合请求反推。
        ...(effortNote == null ? {} : { reasoningEffort: effortNote }),
        // 经济性必须也留痕：只记 `route-switch-denied` 的话，「闸门放行」与
        // 「闸门压根没参与」在诊断里长得一样。实测回本只要 1.01 个请求，
        // 闸门大概率一路放行——那时只看 route-switch 会误判成「经济性闸没生效」。
        ...(pending.economics?.ok === true
          ? {
            reWarmCost: pending.economics.reWarmCost,
            savingPerRequest: pending.economics.savingPerRequest,
            breakEvenRequests: pending.economics.breakEvenRequests,
            horizon: pending.economics.horizon,
          }
          : { economicsUnavailable: pending.economics?.code ?? 'NO_ECONOMICS' }),
      })
      // 审计优先于诊断：审计是账本侧的事实来源，诊断只是排查辅助。
      //
      // 走 `rememberAudit` 而不是直接 `appendAudit`：内存与落盘必须同一个入口，
      // 否则 `auditLog` 里没有切换，`todaySwitchCount()` 与 KPI-4 恒为 0。
      // 原先的 `seams.audit.length === 0` 守卫也一并去掉——它比真正的原因
      // （`domain` 没开）宽得多，缺一个无关接缝就会跳过切换审计落盘。
      // domain 未打开时由 `rememberAudit` 攒进 `pendingAudit`，打开后补写。
      rememberAudit([{
        id: `switch:${sessionId}:${payload?.turn ?? 0}:${Date.now()}`,
        at: new Date().toISOString(),
        kind: 'switch',
        actor: 'system',
        reason: String(pending.reason ?? 'route'),
        sessionId,
        detail: {
          from: current == null ? null : { provider: current.provider, model: current.model },
          to: { provider: target.provider, model: target.model },
          ...(pending.candidateId ? { candidateId: pending.candidateId } : {}),
        },
      }])
    } catch (error) {
      pendingPluginSelection.delete(sessionId)
      log.warn(`[cost-ledger] 路由切换失败（保持当前路线）：${String(error?.message ?? error)}`)
      diagWrite({ kind: 'route-switch-failed', session: sessionId, message: String(error?.message ?? error) })
    }
  })

  /**
   * R-11 切换失败回切（AC-FUNC-11）。
   *
   * 触发面已核实（Q-6，无需实测）：`dsh-compaction-basic/lib/index.js:857-871`
   * 在 `agent/request` waterfall 里做目标路线的压力预检，失败时 throw
   * `MODEL_SWITCH_COMPACTION_FAILED`。宿主随后把它交给 `agent/request-error`
   * （`core.md:399`：失败步关闭后、回合关闭前）。
   *
   * ## 与 DSH 重试的关系（关键）
   *
   * `agent/request-error` 是 **waterfall**，`@deepseek-ai/dsh-llm-retry` 也是
   * 这条链上的一个 listener。它的行为（`dsh-llm-retry/lib/index.js:159-183`）：
   *   - 每次请求失败都会进来；
   *   - 若失败码可重试且预算未耗尽 → 退避后返回 `{kind:'retry'}`，**自己接管**；
   *   - 只有预算耗尽或码不可重试时才 `return next()`，把决定交给下游。
   *
   * 所以「重试几次才算故障」这件事**由 DSH 决定，我们不该插手**。我们要的是：
   * 等 DSH 自己放弃之后，才做冷却 + 留痕。这正是下面 `return next()` 的语义——
   * 我们只是链上的一个观察者，处理完自己的事就把决定权交回去。
   *
   * **绝不能返回 `{kind:'retry'}`**：那会抢在 DSH 之前接管重试，
   * 绕过它自己的预算与退避策略，且我们重试的是同一条失败路线，
   * 对 `MODEL_SWITCH_COMPACTION_FAILED` 这种确定性失败毫无意义。
   *
   * 之前这里 `return` 而不 `return next()` 是个真实缺陷：waterfall 中断后，
   * 下游 listener（包括 DSH 自己的重试逻辑）再也收不到事件。
   */
  const offRequestError = ctx.on('agent/request-error', ({ agent, failure }, next) => {
    // 无论我们处不处理，都必须把决定权交下去——这是 waterfall 的契约。
    const delegate = () => (typeof next === 'function' ? next() : undefined)

    if (!routingEnabled()) return delegate()

    const { code, isSwitchFailure } = classifyRequestFailure(failure)
    if (!isSwitchFailure) return delegate()

    const sessionId = String(agent?.session?.header?.id ?? '')
    // 目标路线从 `lastAttemptedRoute` 取，而不是 `pendingRoute`：
    // 后者在 `turn-stopping` 里已经「用完即弃」删掉了，这里读不到。
    // 宿主 failure 只带 code/message/status，不带 provider/model
    // （`dsh-llm/lib/types/types.ts:33-41`），所以必须自己记住目标。
    const target = lastAttemptedRoute.get(sessionId) ?? null
    const previous = agent?.model?.current?.() ?? null

    const outcome = handleSwitchFailure({
      code,
      target,
      previous,
      sessionId,
      turn: target?.turn,
      at: new Date().toISOString(),
    })

    if (outcome.coolRoute != null) {
      cooling.recordFailure({ route: outcome.coolRoute, code })
    }
    if (outcome.audit != null) {
      rememberAudit([outcome.audit])
      diagWrite({
        kind: 'switch-failed-cooled',
        code,
        session: sessionId,
        target,
      })
    }

    // 处理完仍然交回决定权：冷却名单供**下一轮**选路时使用，
    // 本回合是否重试仍由 DSH 的 retry 策略决定。
    return delegate()
  })

  /**
   * ADR-0018 后续：会话初始化选路（`agent/created`）。
   *
   * 为什么需要这一层：路由切换只在轮次边界（`turn-stopping`）执行，而宿主
   * 的子代理通常只跑一轮——首请求继承父当前路线，轮末才 `select()` 到子代理
   * 偏好，等于偏好从未作用于实际请求。`agent/created` 是宿主在释放排队输入前
   * 的串行事件（payload 含活的 `agent`），此时调用 `agent.model.select()`
   * 能让**新会话（含新 spawn 的子代理）的首个请求**直接使用偏好路线。
   *
   * 边界：
   *   - 只处理 `source === 'startup'`；`resume`/`compact` 等已有上下文/缓存的
   *     会话不在这里切，保持 ADR-0001 的轮次边界策略（已有会话不在初始化时切换）。
   *   - 新会话尚无前缀缓存，不需要重灌经济性闸；与 `selectRoute` 共用同一套
   *     角色/时段/`origin`/`mode`/`lock`/可用性选择逻辑。
   *   - 任何异常都只记日志/诊断，绝不向宿主抛出（否则会回滚会话创建）。
   */
  const offAgentCreated = ctx.on('agent/created', async (payload) => {
    try {
      if (!routingEnabled()) return
      if (payload?.source !== 'startup') return
      const agent = payload?.agent
      const session = agent?.session
      const sessionId = String(session?.header?.id ?? '')
      if (sessionId === '' || typeof agent?.model?.select !== 'function' || typeof agent?.model?.current !== 'function') return
      // 带继承事件前缀的会话（fork 子代理）**已经有前缀缓存**：创建时换模型等于把
      // 继承来的缓存作废，而这一跳不过重灌经济性闸。留给 turn-stopping 按经济性决定。
      if (session?.header?.isSeeded === true) return
      const role = resolveRole({ cwd: session?.header?.cwd, config: roleConfig })
      if (role.role === 'unknown') return
      const now = Date.now()
      const window = classifyWindow(merged.windows, now)
      const current = agent.model.current()
      const decision = selectRoute({
        role: role.role,
        window,
        origin: originOfSession(session),
        policy: routing.policy,
        candidates: routing.candidates,
        preferences: routing.preferences,
        accounts: merged.accounts ?? [],
        cooling,
        allowedProviders: role.allowedProviders,
        noSwitch: role.noSwitch,
        now,
        sessionStarted: false,
        switchOnSteering: merged.policy?.switchOnSteering === true,
      })
      const target = decision?.route
      if (target == null) return
      if (current != null && current.provider === target.provider && current.model === target.model) return
      const { reasoningEffort, effortNote } = await effortForTarget(current, target)
      // 记下「要切到哪」——首请求若以 `MODEL_SWITCH_COMPACTION_FAILED` 失败，
      // `agent/request-error` 靠它找出该冷却哪条路线（宿主的 failure 不带 provider/model）。
      // 不记的话目标恒为 null：坏路线永远不进冷却表，下个新会话又选它。
      lastAttemptedRoute.set(sessionId, { ...target, turn: 0 })
      pendingPluginSelection.add(sessionId)
      try {
        agent.model.select({
          provider: target.provider,
          model: target.model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        })
      } catch (error) {
        pendingPluginSelection.delete(sessionId)
        throw error
      }
      recordSwitch(sessionId, now)
      const switchKind = decision.reason === 'locked'
        ? 'manual'
        : (String(decision.reason ?? '').startsWith('fallback:') ? 'failover' : 'proactive')
      diagWrite({
        kind: 'route-switch',
        trigger: 'agent-created',
        session: sessionId,
        turn: 0,
        switchKind,
        from: current == null ? null : { provider: current.provider, model: current.model },
        to: { provider: target.provider, model: target.model },
        reason: decision.reason,
        lane: decision.lane,
        role: role.role,
        ...(decision.candidateId ? { candidateId: decision.candidateId } : {}),
        ...(effortNote == null ? {} : { reasoningEffort: effortNote }),
      })
      rememberAudit([{
        id: `switch:${sessionId}:init:${now}`,
        at: new Date(now).toISOString(),
        kind: 'switch',
        actor: 'system',
        reason: String(decision.reason ?? 'route'),
        sessionId,
        detail: {
          from: current == null ? null : { provider: current.provider, model: current.model },
          to: { provider: target.provider, model: target.model },
          ...(decision.candidateId ? { candidateId: decision.candidateId } : {}),
          trigger: 'agent-created',
        },
      }])
    } catch (error) {
      log.warn(`[cost-ledger] 会话初始化选路失败（保持当前路线）：${String(error?.message ?? error)}`)
      diagWrite({ kind: 'route-switch-failed', trigger: 'agent-created', message: String(error?.message ?? error) })
    }
  })

  // ADR-0018：volatile-only 配置更新由宿主提交到上面的 Volatile 引用，
  // 并通过 `loader/volatile-update` 通知。这里重新校验并只替换策略/归一化结果，
  // 不重启插件、不重建账本/队列；非法值保留上一份有效策略。
  let offVolatile = null
  if (typeof ctx?.on === 'function') {
    offVolatile = ctx.on('loader/volatile-update', () => {
      const nextPolicy = plainPolicy(validated.policy)
      const nextErrors = routingConfigErrors({ ...merged, policy: nextPolicy })
      if (nextErrors.length > 0) {
        log.error(`[cost-ledger] 配置被拒：${nextErrors.join('；')}`)
        diagWrite({ kind: 'config-rejected', stage: 'live', errors: nextErrors })
        return
      }
      const nextRouting = recomputeRouting(nextPolicy)
      const prev = routing.policy
      const changed = JSON.stringify(prev.mode ?? null) !== JSON.stringify(nextRouting.policy.mode ?? null)
        || JSON.stringify(prev.lock ?? null) !== JSON.stringify(nextRouting.policy.lock ?? null)
      merged.policy = nextPolicy
      if (!changed) return
      routing = nextRouting
      const at = new Date().toISOString()
      diagWrite({ kind: 'config-change', mode: routing.policy.mode ?? null, lock: routing.policy.lock ?? null })
      rememberAudit([{
        id: `config-change:${at}:${Date.now()}`,
        at,
        kind: 'config-change',
        actor: 'user',
        reason: 'policy',
        detail: {
          from: { mode: prev.mode ?? null, lock: prev.lock ?? null },
          to: { mode: routing.policy.mode ?? null, lock: routing.policy.lock ?? null },
        },
      }])
    })
  }

  // 生命周期：dispose 时移除订阅、刷出剩余行，并**清理定时器**。
  // 用 queue.close() 而非 flush()：前者会 clearInterval 并拒绝新入队，
  // 否则卸载后定时器仍在（违反 AC-OPS-03）。
  //
  // 关闭时最后一次 flush 若仍失败，行列才是**真的丢了**——此刻必须记
  // `LedgerGap`（04-DATA §4 规则 13）；平时 flush 失败只会退回重试，不算缺口。
  //
  // **顺序很重要**：先 flush 队列，再关 domain。反过来的话，最后一次 flush
  // 会撞上已关闭的单元，好端端的行被当成写失败丢掉（真机实测过一次）。
  // **只注册一个 disposer**：`queue.close()` 虽可重入，但两次 effect 会让
  // 第二个在 domain 关闭之后才执行，于是 flush 撞上已关闭的 handle——
  // 真机日志里表现为 `flush on a closed handle`。
  // 定时器由 `close()` 内部的 `clearInterval` 清理，不必再挂一个 effect。
  ctx.effect(() => () => {
    off?.()
    offTurnStopping?.()
    offRequestError?.()
    offAgentCreated?.()
    offVolatile?.()
    // 待执行的路由切换随 fiber 一起丢弃：运行时内存态，重启后由下一轮的
    // session/event 重新算出，不需要持久化。
    pendingRoute.clear()
    // 清空后集合为空 → `has()` 返回 false → 会话被当成**未开始** → 放行。
    // 这与「保守」相反：重启给每个已开始的会话重新开了一次切换窗口。
    startedSessions.clear()
    lastAttemptedRoute.clear()
    lastSwitchAt.clear()
    routeSourceBySession.clear()
    pendingPluginSelection.clear()
    void queue.close()
      .then(() => {
        const lost = queue.abandoned()
        if (lost.length > 0) gaps.onAbandoned(lost)
      })
      .catch((error) => log.error(`[cost-ledger] close failed: ${String(error?.message ?? error)}`))
      .finally(() => { void domain?.close?.() })
  })

  // 封存：整点后把已走完的小时桶标 sealed。默认关闭（sealIntervalMs: 0）。
  if (merged.sealIntervalMs > 0) {
    const timer = setInterval(() => {
      if (!domain) return
      void sealBuckets(domain, Date.now())
        .then((r) => { if (r.sealed > 0) log.info(`[cost-ledger] sealed ${r.sealed} buckets`) })
        .catch((error) => log.error(`[cost-ledger] seal failed: ${String(error?.message ?? error)}`))
    }, merged.sealIntervalMs)
    timer?.unref?.()
    ctx.effect(() => () => clearInterval(timer))
  }

  /**
   * `/ledger backfill`：从历史会话日志重建账本（04-DATA §7）。
   *
   * 三条边界：
   *   - 只读历史：用宿主 `readColdSessionLog`，不夺权、不改存储；
   *   - 幂等：与在线写入共用 `(sessionId, seq)`，靠 `existingKeys` 去重；
   *   - 单飞：并发触发复用同一个 run（回填要读大量历史，重复跑只是浪费）。
   *
   * dryRun 或 domain 未打开时不能回填——它是真写入，不是统计。
   */
  const backfillOnce = singleFlight(async () => {
    if (!seams.contexts.ledger) {
      return { ok: false, detail: '账本上下文不可用（缺 storage 接缝），无法回填' }
    }
    if (merged.dryRun) {
      return { ok: false, detail: 'dryRun: true 时不写库，回填无意义（先关掉 dryRun）' }
    }
    if (!domain) {
      return { ok: false, detail: '账本未打开，无法回填' }
    }
    const persistence = persistenceOf(ctx)
    if (persistence == null) {
      return { ok: false, detail: '宿主未提供 sessionPersistence，无法枚举历史会话' }
    }

    // 读历史日志的函数来源，按优先级：
    // 拿 `readColdSessionLog` 的两条路，都不能用普通 import：
    //   1. 配置注入 `merged.readColdSessionLog`（宿主/测试可直接给）；
    //   2. 从**宿主 profile 的 node_modules** 解析——本插件以 link 方式装进
    //      profile 时，模块解析会顺符号链接回到仓库，那里没有宿主的包。
    // 不用 `ctx.sessionQuery`：它不在 inject 里，读了会抛（cordis 硬约束）。
    let readColdSessionLog = merged.readColdSessionLog
    if (typeof readColdSessionLog !== 'function') {
      const { createRequire } = await import('node:module')
      const dshHome = process.env.DSH_HOME || join(process.env.HOME ?? '', '.dsh')
      const bases = [
        join(dshHome, 'profiles', 'node_modules', 'noop.js'),
        join(dshHome, 'node_modules', 'noop.js'),
        import.meta.url,
      ]
      for (const base of bases) {
        try {
          ;({ readColdSessionLog } = createRequire(base)('@deepseek-ai/dsh-session-query'))
          break
        } catch { /* 试下一个 */ }
      }
      if (typeof readColdSessionLog !== 'function') {
        return { ok: false, detail: '缺少读历史日志的能力：找不到 @deepseek-ai/dsh-session-query' }
      }
    }

    // 已有键一次性取出：回填期间没有在线写入（单飞），不必每批重扫。
    const existing = new Set()
    for (const hour of domain.table('buckets').keys()) {
      for (const e of domain.table('buckets').get(hour)?.entries ?? []) {
        existing.add(`${e.sessionId}:${e.seq}`)
      }
    }

    // 回填单独建一个 sink：它要在写入时计价，但不该把行算进在线统计。
    const backfillSink = createBucketSink({
      domain,
      timeZone: merged.windows?.tz ?? merged.timeZone ?? 'UTC',
      enrich: (row) => enrichWithPricing(row, snapshots, () => {}, {}, pricingConfig),
    })

    const report = await runBackfill({
      listSessions: async () => {
        const snaps = await persistence.list()
        return snaps.map((s) => s.header?.id ?? s.id).filter((id) => typeof id === 'string')
      },
      readSession: async (id) => {
        const cold = await readColdSessionLog(persistence, id)
        return cold.events ?? []
      },
      write: (rows) => backfillSink(rows),
      existingKeys: () => [...existing],
    })

    rememberAudit([{
      id: `backfill:${new Date().toISOString()}`,
      at: new Date().toISOString(),
      kind: 'backfill',
      actor: 'user',
      reason: `added ${report.added} / skipped ${report.skippedExisting}`,
      detail: {
        sessions: report.sessions,
        messages: report.messages,
        added: report.added,
        skippedExisting: report.skippedExisting,
        unattributable: report.unattributable,
        errors: report.errors.length,
      },
    }])

    const parts = [
      `扫描 ${report.scanned}/${report.sessions} 个会话`,
      `消息 ${report.messages}`,
      `新增 ${report.added}`,
      `已存在跳过 ${report.skippedExisting}`,
    ]
    if (report.unattributable > 0) parts.push(`无法归因 ${report.unattributable}`)
    if (report.errors.length > 0) parts.push(`读取失败 ${report.errors.length}`)
    if (!report.consistent) parts.push('⚠ 报告数字与实际不一致')

    return { ok: true, text: `回填完成：${parts.join('；')}` }
  })

  /**
   * `/ledger refresh <provider> <url>`：联网抓取并抽取价格。
   *
   * 用**当前会话的模型**做抽取——拉取是低频人工动作，成本不敏感，
   * 复用会话模型省去额外凭据与路由配置。
   *
   * 抽取结果必须过 `snapshotFromScraped` 的四关校验才入库；
   * 不过关就整份拒绝，缓存保持上一版。这样错误的价永远不会进账本。
   */
  const refreshFromUrl = singleFlight(async (arg, invocation) => {
    const [providerName, url] = String(arg ?? '').split(/\s+/).filter(Boolean)
    if (!providerName || !url) {
      return { ok: false, detail: '用法：/ledger refresh <provider> <url>' }
    }

    // 缓存新鲜且未强制刷新时，直接用缓存，避免无谓的模型调用。
    const cached = (merged.scrapedPrices ?? []).find((e) => e?.provider === providerName)
    const freshness = shouldRefresh(cached, {
      maxAgeDays: merged.priceMaxAgeDays,
      force: false,
    })
    if (!freshness.refresh && cached) {
      return { ok: true, text: `${providerName} 的价表缓存 ${freshness.ageDays} 天前拉取，仍然新鲜；加 --force 可强制重拉` }
    }

    const fetched = await fetchPricingPage(url, {
      allowedHosts: merged.allowedHosts ?? undefined,
    })
    if (!fetched.ok) {
      // 保留旧快照、指针标 stale、路由不变（R-7 / AC-FUNC-08）。
      recordRefreshFailure(providerName, { reason: fetched.detail, code: fetched.code })
      return { ok: false, detail: `${fetched.code}: ${fetched.detail}` }
    }

    const route = invocation?.agent?.model?.current?.()
    const extracted = await extractRatesWithModel({
      llm: ctx.llm,
      route,
      providerName,
      url,
      html: fetched.html,
    })
    if (!extracted.ok) {
      recordRefreshFailure(providerName, { reason: extracted.detail, code: extracted.code })
      return { ok: false, detail: `${extracted.code}: ${extracted.detail}` }
    }

    const prev = snapshots.find((s) => s.provider === providerName)
    const built = snapshotFromScraped(extracted.scraped, { previous: prev })
    if (!built.ok) {
      recordRefreshFailure(providerName, { reason: built.detail, code: built.code })
      // 整份拒绝是刻意的（错误的价不能进账本），但必须说清是哪个模型、
      // 卡在哪一关——否则用户只知道「失败了」，无从修正。
      const rejectedText = (built.rejected ?? []).length > 0
        ? '\n' + formatRejected(built.rejected)
        : ''
      return { ok: false, detail: `${built.code}: ${built.detail}${rejectedText}` }
    }

    // 落进缓存并写回文件。
    const rates = Object.fromEntries(
      built.snapshot.rules.map((r) => [r.when.model[0], r.rates.tokens]),
    )
    const entry = cacheEntryOf({
      provider: providerName,
      url,
      fetchedAt: new Date().toISOString(),
      modelCount: built.snapshot.rules.length,
      rates,
    })

    let persisted = '仅本会话生效（未配置 scrapedPricesFile）'
    if (merged.scrapedPricesFile) {
      // 写前检查文件是否被外部改过：用户可能刚手工调了价，
      // 用旧内存覆盖它等于吞掉用户的修改。
      const current = readPriceCache(merged.scrapedPricesFile, {
        readFile: (p) => readFileSync(p, 'utf8'),
        stat: (p) => statSync(p),
      })
      if (current.ok && isExternallyModified(priceCacheMtime, current.mtimeMs)) {
        return {
          ok: false,
          detail: `${merged.scrapedPricesFile} 在本次运行期间被修改过，拒绝覆盖。` +
            '确认后重跑，或先把文件里的改动合并进来',
        }
      }

      const mergedEntries = upsertPriceCache(current.ok ? current.entries : [], entry)
      const wrote = await writePriceCache(merged.scrapedPricesFile, mergedEntries)
      if (!wrote.ok) {
        return { ok: false, detail: `${wrote.code}: ${wrote.detail}` }
      }
      priceCacheMtime = statSync(merged.scrapedPricesFile).mtimeMs
      persisted = `已写入 ${merged.scrapedPricesFile}`
    }

    const pointer = recordRefreshSuccess(providerName, built.snapshot)
    merged.scrapedPrices = upsertPriceCache(merged.scrapedPrices ?? [], entry)
    snapshots = buildSnapshots(merged, { readDir: readCatalog, onShapeError })

    // 差异报告：运维真正要回答的是「加了哪些模型、哪个悄悄涨价了」，
    // 只报「N 个模型通过校验」回答不了（R-7）。
    const report = diffAgainstPrevious({
      provider: providerName,
      previous: prev,
      rules: built.snapshot.rules,
      rejected: built.rejected ?? [],
    })

    return {
      ok: true,
      text: `已从 ${url} 拉取 ${providerName}：${built.snapshot.rules.length} 个模型通过校验` +
        `${built.unchanged ? '（内容未变，沿用 ' + pointer.latestId + '）' : '（新版本 ' + pointer.latestId + '）'}\n` +
        `${formatDiffDetail(report)}\n` +
        `${persisted}\n` +
        `价表现有 ${snapshots.length} 个 provider / ` +
        `${snapshots.reduce((n, s) => n + (s.rules?.length ?? 0), 0)} 条规则`,
    }
  })

  /**
   * 面板/摘要共用的输入装配。抽成函数是为了让摘要与面板数据共用同一份数据源——
   * 两处各装一遍必然漂移。
   */
  function statusInput(invocation) {
    const now = Date.now()
    const tz = merged.timeZone ?? 'UTC'
    const today = localDateOf(now, tz)

    // 「今日」的数字一律从 **storage** 算，不是从进程内存：
    // 内存只活到重启为止，重启后 stats/recentRows 全是 0，而账在盘上。
    // 此前 `rows` 用 `stats.accepted`（本进程累计）、`savings`/`costByWindow`
    // 用 `recentRows`（本进程最近 2000 行）——同一块面板上三个不同的时间窗，
    // 而标签写的是「今日」。
    //
    // domain 没开（dryRun / 缺接缝 / open() 还没 resolve）时退回内存。
    //
    // 读不到（domain 没开 / 表不支持列举）时退回内存，并把 `source` 标成
    // 'memory'——「读不到」与「读到了 0 行」必须可区分。
    // 读全部桶：今日面板仍只筛 localDate === today；历史复盘（近 30 天）
    // 需要同一份读结果做聚合（ADR-0016）。单机体量下全量读取足够快。
    const stored = domain == null ? null : readLedgerRows(null)
    const fromStorage = stored != null
    const allRows = stored ?? recentRows
    const todayRows = allRows
      .filter((e) => today != null && localDateOf(e?.ts, tz) === today)

    let priced = 0
    let totalMicro = 0
    for (const e of todayRows) {
      const micro = e?.cost?.micro
      if (typeof micro === 'number' && Number.isFinite(micro)) {
        priced += 1
        totalMicro += micro
      }
    }

    return {
      clock: { now, timeZone: tz },
      // 上下文占用：**只展示，不参与任何路由判定**。阈值判断归宿主的
      // `compaction-basic`，插件不设第二套标准。
      occupancy: (() => {
        const session = invocation?.agent?.session
        if (session == null) return null
        const raw = contextOccupancyOf(session)
        // `occupancyOf` 的默认参数只对 undefined 生效，传 null 会解构抛错。
        return raw == null ? null : occupancyOf(raw)
      })(),
      snapshots,
      // 面板/诊断显示实际生效模式：未显式 enabled:true 或 mode:auto|locked 的旧配置
      // 在路由执行侧是只读的，不能显示成「自动接管」。
      policy: routingEnabled() ? routing.policy : { ...routing.policy, mode: 'off' },
      accounts: merged.accounts ?? [],
      candidates: routing.candidates,
      preferences: routing.preferences,
      baseline: routing.baseline,
      configSource,
      // 今天的自动切换次数（只展示，不拦截）。
      todaySwitches: todaySwitchCount(),
      // KPI-4 稳定性（AC-OPS-01）：从同一份审计推导，不另存计数器。
      // 与 `todaySwitches` 的区别：后者是**今天**的次数，
      // 前者是**历史**的可靠性（成功/失败/失败率）。
      // 吃 `allAudit()` 而不是 `auditLog`：后者只有本进程最近 200 条，
      // 喂不出「历史」——失败条目比成功稀疏，最先被挤出去，失败率会随
      // 运行时间系统性偏低。
      stability: switchStability(allAudit(), { timeZone: tz }),
      windows: merged.windows ?? null,
      seams: { missing: seams.missing },
      // 宿主默认模型（只读）：基准线能不能说成「不接管」取决于 preferred 是否就是它。
      deployDefault: (() => {
        try { return deployDefaultRef?.currentSelection?.() ?? null } catch { return null }
      })(),
      pointers: [...pointers.values()],
      ledger: {
        rows: todayRows.length,
        priced,
        unpriced: todayRows.length - priced,
        totalMicro,
        gaps: gaps.stats.gaps,
        lostCount: gaps.stats.lostCount,
        lastGap: gaps.last,
        // KPI-3：影子节省率（同角色、同单位，只统计两种成本都有的行）。
        savings: shadowSavings(todayRows, { threshold: 0.15 }),
        // 面板 D「钱花在哪了」：按 window 分组，而不是按 lane——配置一改，
        // 同样的 lane 就对应不同时段，用它反推历史会把后来的配置套到过去的行上。
        costByWindow: costByWindow(todayRows),
        // 重灌代价：切换打碎前缀缓存多付的钱。**与 `savings` 一起才构成
        // 「省了多少」的完整口径**——只看毛节省会高估。
        reWarm: reWarmReport(todayRows, { isPluginSwitch: isPluginSwitchBetween }),
        // 主/子代理与路线来源：口径与 costByWindow 相同（见 capabilities.js）。
        costByAgent: costByAgentKind(todayRows),
        costByRouteSource: costByRouteSource(todayRows),
        delegations: delegationStats(todayRows),
        // 供面板判断「这是真实历史还是只有本进程」。当前文本输出不展示它，
        // 所以不需要改面板契约。
        source: fromStorage ? 'storage' : 'memory',
      },
      history: historyReport(allRows, { now, timeZone: tz }),
      queue: queue.stats,
    }
  }

  // `/ledger` 命令：摘要 / refresh / audit / export / backfill；`--json` 供面板取结构化数据。
  // 命令 handler 不发给模型，结果由 UI 直接渲染（dsh-commands 契约）。
  const commandDefs = []
  const commandDisposers = registerCommands(ctx, {
    collect: commandDefs,
    description: makeT(merged.locale ?? 'zh')('cmd.description'),
    // `{ invocation }` 由命令层传入（才能读到当前会话的上下文占用）；
    // 拿不到 agent 时返回 null，摘要与面板数据仍要能跑——从设置页触发就是这种场景。
    getPanelData: ({ invocation, locale } = {}) => buildPanelData({
      ...statusInput(invocation),
      locale: locale ?? merged.locale ?? 'zh',
    }),
    getSummary: ({ invocation, locale } = {}) => renderSummary({
      ...statusInput(invocation),
      locale: locale ?? merged.locale ?? 'zh',
    }),
    refresh: async (arg, invocation) => {
      // 无参数：只重读本地价表（宿主目录 + 已缓存/已手写的价）。
      if (!arg) {
        const before = snapshots.length
        snapshots = buildSnapshots(merged, { readDir: readCatalog, onShapeError })
        const rules = snapshots.reduce((n, s) => n + (s.rules?.length ?? 0), 0)
        return {
          ok: true,
          text: snapshots.length === 0
            ? '价表为空：检查 catalogDir 与 manual 配置'
            : `已加载 ${snapshots.length} 个 provider（原 ${before}）/ ${rules} 条规则`,
        }
      }
      return refreshFromUrl(arg, invocation)
    },
    // 之前是无参的 `() => recentAudit()`，handler 传进来的 `n` 被丢掉了，
    // 于是 `/ledger audit 5` 和 `/ledger audit` 返回一样多。
    audit: (n) => recentAudit(n),
    backfill: () => backfillOnce(),
    export: async ({ args = [], revealSessionId = false } = {}) => {
      if (!domain) return { ok: false, detail: '账本未打开（dryRun 或 storage 不可用），没有可导出的数据' }

      // 第一个不以 `--` 开头的参数是 from，第二个是 to。
      const positional = args.filter((a) => !a.startsWith('--'))
      const range = parseRange(positional[0], positional[1])
      if (!range.ok) return { ok: false, detail: range.detail }

      const entries = []
      const table = domain.table('buckets')
      // `KvTable.keys()` 是快照迭代器（宿主契约），可安全在导出期间遍历。
      for (const hour of table.keys()) {
        const bucket = table.get(hour)
        for (const e of bucket?.entries ?? []) {
          if (inRange(e, range)) entries.push(e)
        }
      }

      const { lines, stats: st } = buildExport({
        entries,
        audit: allAudit(),
        snapshots,
        revealSessionId,
        meta: {
          pluginVersion: packageVersion,
          hostVersion: null,
          from: positional[0] ?? null,
          to: positional[1] ?? null,
        },
      })

      const out = merged.exportFile
        || join(process.cwd(), `cost-ledger-${new Date().toISOString().slice(0, 10)}.jsonl`)
      try {
        writeFileSync(out, lines.join('\n') + '\n', 'utf8')
      } catch (error) {
        return { ok: false, detail: `写文件失败：${String(error?.message ?? error)}` }
      }

      const parts = [`已导出 ${st.entries} 行到 ${out}`]
      if (revealSessionId) parts.push('⚠ 含完整会话 id（--reveal）')
      else parts.push('会话 id 已脱敏')
      if (st.snapshots > 0) parts.push(`附快照 ${st.snapshots} 份`)
      if (st.missingSnapshots.length > 0) parts.push(`⚠ 缺 ${st.missingSnapshots.length} 份被引用的快照`)
      return { ok: true, text: parts.join('；') }
    },
  })
  ctx.effect(() => () => { for (const off of commandDisposers) off?.() })

  // 启动即留痕：真机里「没报错」不等于「激活了」，要有可核对的输出。
  // 用 `diagnostics` 配置指定路径；未配置时只记 console（会被宿主吞掉）。
  //
  // 自调用必须 await——handler 在 refresh 支持联网后变成 async。
  // `summaryLines` 验摘要命令可调用；`panelRows` 验面板结构化数据可生成
  // （旧 `statusLines` 随 `/ledger status` 一起移除）。
  const writeReadyDiagnostic = async () => {
    if (typeof merged.diagnostics !== 'string' || merged.diagnostics.length === 0) return
    try {
      let summaryLines
      let panelRows
      let panelContract
      try {
        const summary = await commandDefs[0]?.handler?.({
          rawInput: '',
          attachments: [],
          signal: AbortSignal.abort(),
        })
        summaryLines = String(summary?.text ?? '').split('\n').filter((l) => l.trim()).length
        const panel = await commandDefs[0]?.handler?.({
          rawInput: '--json',
          attachments: [],
          signal: AbortSignal.abort(),
        })
        const data = JSON.parse(String(panel?.text ?? '{}'))
        panelContract = data?.contract ?? null
        panelRows = (data?.details ?? []).reduce((n, g) => n + 1 + (g.rows?.length ?? 0), 0)
        panelRows += (data?.agents?.length ?? 0) + 1
      } catch (e) {
        summaryLines = `ERROR: ${String(e?.message ?? e)}`
      }

      const line = JSON.stringify({
        at: new Date().toISOString(),
        kind: 'ready',
        snapshots: snapshots.length,
        rules: snapshots.reduce((n, s) => n + (s.rules?.length ?? 0), 0),
        models: new Set(snapshots.flatMap((s) => (s.rules ?? []).flatMap((r) => r.when?.model ?? []))).size,
        dryRun: merged.dryRun,
        commands: commandDisposers.length,
        summaryLines,
        panelContract,
        panelRows,
      })
      appendFileSync(merged.diagnostics, line + '\n')
    } catch { /* 诊断写入失败不影响主流程 */ }
  }
  void writeReadyDiagnostic()

  // 供 `/ledger` 与测试读取的只读快照。
  return { stats, queue, gaps, seams, get snapshots() { return snapshots } }
}
