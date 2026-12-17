/**
 * R-2 路线选择 + R-5 降级链（唯一解析器：偏好规则）。
 *
 * 详见 docs/02-ARCHITECTURE.md 的 R-2 / R-3 / R-5。纯函数，不碰宿主。
 *
 * 决策顺序（每一步都可能短路后面的）：
 *   1. `policy.mode: off`（或旧 `enabled: false`）→ 不接管，返回 `reason: 'disabled'`
 *   2. `noSwitch`（工作区 `allowedProviders: []`）→ 一律部署默认，仍返回记账用 `lane`
 *   3. 角色偏好规则按 `window + origin` 命中第一条，`order` 即偏好/降级顺序
 *      （池 `expiring` 在 `auto` 下提前，组内保持用户顺序）
 *   4. `locked`：先试锁定的 `candidateId`（manual，用户意图优先），不可用再按规则顺序 failover
 *   5. 全部不可用 → 隐式终点 `deploy-default`（宿主当前选择）
 *
 * 为什么锁定跳过池到期提升：用户显式锁定某候选就是「我就要它」。
 * 再拿池到期去改他的选择，等于配置里的字面意思不算数。
 *
 * 旧槽位配置（`routes[role].preferred/recommended` + `policy.lane/fallback`）
 * 由 `normalizeRoutingConfig()` 在入口编译成偏好规则，本函数不再另走一套逻辑。
 */

import { poolStateOf, poolUsable } from './pool.js'
import { needsSwitch } from './switch.js'
import {
  normalizeRoutingConfig, cleanCandidates, resolveRule, resolveLockId as lockIdOf,
} from './preferences.js'

/** 旧槽位默认降级链（仅作兼容导出；运行时顺序由偏好规则的 `order` 决定）。 */
export const DEFAULT_FALLBACK = ['preferred', 'recommended', 'deploy-default']

/**
 * R-11 退路准入：**经济性算不出时**，一次主动切换是否被允许。
 *
 * 主动切换的主判据在接线层 `economicsOf()`（重灌经济性）：
 *   - 经济性可算且划算 → 切（不看本函数的长会话闸）；
 *   - 经济性可算且不划算 → 拒（`REWARM_NOT_WORTH_IT`，`switchOnSteering` 不覆盖它）；
 *   - 经济性算不出（缺价表 / 缺目标快照）→ 才落到本函数的时间窗口闸。
 *
 * 两道关（详见 R-4 / R-11）：
 *   1. 长会话保护（退路闸）：已跑完一回合的会话默认不切（`switchOnSteering` 为 false 时）
 *   2. 路线冷却（R-5）：冷却中的路线不能作为目标
 *
 * 第二条已在 `selectRoute` 里通过 `usable()` 处理；这里只管第一条。
 *
 * **没有切换次数上限。** 曾有的 P-03 已移除，理由见 `switch.js` 文件头。
 *
 * **主动 vs 故障**的区分很关键：故障降级是为了让请求能继续，
 * 而长会话保护是为了省钱。让省钱阻止「至少能跑」是反的。
 *
 * **上下文长度不在这里判定**。曾有过 `P-19`（固定 token 上限）作前缀缓存
 * 保护，已移除：固定值对 1M 上下文的模型等于 3.2% 就锁死，按比例仍是与
 * 宿主 `compaction-basic` 冲突的第二套阈值。上下文管理是宿主的职责，
 * 插件只把占用数字展示出来。
 *
 * **第 1 条的存在理由**（R-4 / ADR-0013）：主动切换的收益是省钱，
 * 代价是打碎前缀缓存。已开始的会话已经累积了缓存，中途换模型等于
 * 全额重灌。实测 `turn-stopping` 在最后一次 steering drain **之前**触发，
 * 所以「轮次边界」这个前提在 steering 场景下并不成立——选择会落在
 * 同一回合的续接步上。默认按最严格读法处理：**经济性未知时，已开始的会话不切**。
 *
 * @param {object} input
 * @param {'proactive'|'failover'} input.kind
 * @param {boolean} [input.sessionStarted] 该会话是否已跑完至少一个回合（收到 `turn/end`）
 * @param {boolean} [input.switchOnSteering] 经济性算不出时，是否允许已开始的会话主动切换
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function checkSwitchAdmission({
  kind,
  sessionStarted,
  switchOnSteering = false,
}) {
  // 故障降级不受任何保护限制：能跑起来优先于省钱。
  if (kind === 'failover') {
    return { allowed: true }
  }

  // 退路长会话闸：经济性算不出时，已开始的会话默认不切（R-4 / ADR-0013）。
  // 只有显式开启 `switchOnSteering` 才允许——那是用户明确接受了
  // 「steering 时缓存会碎」这个代价。
  if (sessionStarted === true && switchOnSteering !== true) {
    return { allowed: false, reason: 'ROUTE_SWITCH_SESSION_STARTED' }
  }

  return { allowed: true }
}

/**
 * 选路线（唯一偏好规则解析器）。
 *
 * @param {object} input
 * @param {string} input.role R-10 解析出的角色
 * @param {'offPeak'|'peak'} input.window R-1 判定结果
 * @param {'main'|'subagent'} [input.origin] 会话来源（ADR-0010 修订 / ADR-0015）；缺省不匹配带 origin 条件的规则
 * @param {object} [input.routes] 旧槽位配置（加载时编译成偏好规则）
 * @param {object} [input.candidates] 偏好候选目录
 * @param {object} [input.preferences] 角色偏好规则
 * @param {object} [input.policy] `{ mode, lock, enabled, lane, fallback }`（后三者旧写法编译为 mode/lock/规则顺序）
 * @param {object[]} [input.accounts] 账户与池配置（R-3 用）
 * @param {object} [input.cooling] `createCoolingTable()` 的实例（R-5 用）
 * @param {object} [input.deployDefault] 宿主当前选择（`deploy-default` 用）
 * @param {string[]} [input.cooledRoutes] 已在冷却的路线键（可选，便于测试注入）
 * @param {(route: object) => boolean} [input.isUnavailable] 外部判定路线不可用
 * @param {number} [input.now]
 * @returns {{
 *   lane: string|null,
 *   route: {provider: string, model: string} | null,
 *   reason: string,
 *   lane0: string,
 *   skipped: string[],
 *   routeKey: string | null,
 *   needed: boolean,
 *   admission: object|null,
 *   candidateId?: string|null,
 * }}
 */
export function selectRoute({
  role,
  window,
  origin,
  routes = {},
  policy = {},
  candidates = {},
  preferences = {},
  accounts = [],
  cooling,
  deployDefault,
  cooledRoutes,
  isUnavailable,
  current,
  /** T-2：工作区允许的 provider 白名单；`null` = 不限制。 */
  allowedProviders,
  /** T-2：工作区 `allowedProviders: []` → 一律部署默认，不切换。 */
  noSwitch = false,
  /** 该会话是否已跑完至少一个回合（收到 `turn/end`；R-4 退路长会话闸用）。 */
  sessionStarted,
  /** 经济性算不出时，是否允许已开始的会话主动切换（`policy.switchOnSteering`）。 */
  switchOnSteering = false,
  now = Date.now(),
} = {}) {
  const cfg = normalizeRoutingConfig({ routes, candidates, preferences, policy })
  const mode = cfg.policy.mode

  const empty = (reason) => ({
    lane: null, route: null, reason, lane0: 'preferred', skipped: [], routeKey: null,
    needed: false, admission: null, candidateId: null,
  })

  // 1. 只读模式：不接管路由。这不是错误，是用户明确关掉了。
  if (mode === 'off') return empty('disabled')

  // 1b. 工作区声明「不切换」（`allowedProviders: []`）。
  //     `lane` 是记账元数据（这一行本该落在哪个槽），与「要不要切」无关。
  const lane0 = window === 'offPeak' ? 'preferred' : 'recommended'
  if (noSwitch) {
    return {
      lane: lane0,
      route: null,
      reason: 'workspace-no-switch',
      lane0,
      skipped: [],
      routeKey: null,
      needed: false,
      admission: null,
      candidateId: null,
    }
  }

  return selectPreferenceRoute({
    role, window, origin, lane0,
    candidates: cfg.candidates,
    preferences: cfg.preferences,
    policy: cfg.policy,
    accounts, cooling, deployDefault, cooledRoutes, isUnavailable, current,
    allowedProviders, sessionStarted, switchOnSteering, now,
  })
}

/**
 * 偏好规则选路。候选来自 `preferences[role]` 命中的 `order`，`candidateId`
 * 随结果返回。
 *
 * 顺序：可达性过滤（缺候选/白名单/池不可用/冷却/外部不可用）→
 * 命中规则内按 `order`（`auto` 时池 `expiring` 提前，组内保持用户顺序）→
 * `locked` 先试锁定候选（可用即 manual），不可用再按规则顺序 failover →
 * 全不可用后固定兜底 `deploy-default`。经济性/冷却闸在接线层，不在本函数，
 * 且被否决时停在当前路线、不继续沿 order 降级。
 */
function selectPreferenceRoute({
  role, window, origin, lane0, candidates, preferences, policy, accounts,
  cooling, deployDefault, cooledRoutes, isUnavailable, current, allowedProviders,
  sessionStarted, switchOnSteering, now,
}) {
  const skipped = []
  const lane = lane0
  const catalog = cleanCandidates(candidates)
  let mode = policy?.mode === 'locked' ? 'locked' : 'auto'
  let lockId = null
  if (mode === 'locked') {
    lockId = lockIdOf(policy?.lock, role)
    // `policy.lock` 未覆盖该角色（按角色映射时）→ 该角色按 auto 处理。
    if (lockId == null) mode = 'auto'
  }
  const cooled = cooledRouteKeySet(cooling, cooledRoutes)

  const usable = (candidate) => {
    if (!candidate || typeof candidate.provider !== 'string') return 'missing-route'
    if (Array.isArray(allowedProviders) && allowedProviders.length > 0
      && !allowedProviders.includes(candidate.provider)) {
      return 'provider-not-allowed'
    }
    if (cooled.has(routeKeyOf(candidate))) return 'cooled'
    const poolState = poolStateForRoute(candidate, accounts, now)
    if (poolState != null && !poolUsable(poolState)) return `pool-${poolState}`
    if (typeof isUnavailable === 'function' && isUnavailable(candidate)) return 'unavailable'
    return null
  }

  const make = (entry, reason) => {
    const route = pick(entry.route)
    const need = needsSwitch(current, route)
    const admission = checkSwitchAdmission({
      kind: reason.startsWith('fallback:') ? 'failover' : 'proactive',
      sessionStarted,
      switchOnSteering,
    })
    return {
      lane,
      route,
      reason: !need.needed
        ? (need.reason === 'same-route' ? 'same-route' : reason)
        : (admission.allowed ? reason : (admission.reason ?? 'admission-denied')),
      lane0,
      skipped,
      routeKey: routeKeyOf(route),
      needed: need.needed,
      admission,
      candidateId: entry.id ?? null,
    }
  }

  const fail = (reason) => ({
    lane, route: null, reason, lane0, skipped, routeKey: null,
    needed: false, admission: null, candidateId: null,
  })

  const resolved = resolveRule({
    role, window, origin, preferences, candidates: catalog,
  })
  if (!resolved.ok) return fail('no-preference-rule')

  const ruleEntries = []
  for (const entry of resolved.entries) {
    if (entry.error != null) {
      skipped.push(`${entry.id}:${entry.error}`)
      continue
    }
    ruleEntries.push(entry)
  }

  // locked：先试锁定候选；不可用则标记跳过，后面按规则顺序 failover。
  if (mode === 'locked') {
    const lockRoute = catalog.get(lockId)
    if (!lockRoute) {
      skipped.push(`lock:${lockId}:unknown-candidate`)
    } else {
      const why = usable(lockRoute)
      if (why == null) return make({ id: lockId, route: lockRoute }, 'locked')
      skipped.push(`lock:${lockId}:${why}`)
    }
  }

  // 规则顺序（auto 时按池到期提升：expiring 组在前，组内保持用户顺序）。
  let ordered = ruleEntries
  if (mode !== 'locked' && ruleEntries.length > 1) {
    const expiring = []
    const rest = []
    for (const entry of ruleEntries) {
      const pool = findPool(entry.route.provider, accounts, entry.route.model)
      const state = pool == null ? null : poolStateOf(pool, { now })
      if (state === 'expiring') expiring.push(entry)
      else rest.push(entry)
    }
    if (expiring.length > 0) ordered = [...expiring, ...rest]
  }

  const failedBefore = () => skipped.length > 0
  for (const entry of ordered) {
    const why = usable(entry.route)
    if (why == null) {
      const reason = mode === 'locked' || failedBefore()
        ? `fallback:${entry.id}`
        : 'selected'
      return make(entry, reason)
    }
    skipped.push(`${entry.id}:${why}`)
  }

  // 全不可用 → deploy-default 终点（只读宿主当前选择）。
  if (deployDefault != null && typeof deployDefault.provider === 'string') {
    const why = usable(deployDefault)
    if (why == null) {
      return make({ id: null, route: { provider: deployDefault.provider, model: deployDefault.model } }, 'fallback:deploy-default')
    }
    skipped.push(`deploy-default:${why}`)
  } else {
    skipped.push('deploy-default:none')
  }
  return fail('ROUTE_NO_AVAILABLE_ROUTE')
}

/**
 * 一条路线现在是否可用——与选路时的 `usable()` 同一套判据（白名单 / 冷却 / 池）。
 *
 * 供执行侧判断「当前路线是否还跑得起来」：降级豁免（failover 不受冷却与重灌经济性闸管）
 * 只应成立于当前路线**真的不可用**时。首选候选不可用并不代表当前路线坏了。
 *
 * @param {{provider: string, model?: string}} route
 * @param {{accounts?: object[], cooling?: object, allowedProviders?: string[], now?: number}} ctx
 * @returns {boolean}
 */
export function routeUsable(route, { accounts = [], cooling, allowedProviders, now = Date.now() } = {}) {
  if (!route || typeof route.provider !== 'string') return false
  if (Array.isArray(allowedProviders) && allowedProviders.length > 0
    && !allowedProviders.includes(route.provider)) {
    return false
  }
  if (typeof cooling?.isCooled === 'function'
    && cooling.isCooled({ provider: route.provider, model: route.model })) {
    return false
  }
  const poolState = poolStateForRoute(route, accounts, now)
  if (poolState != null && !poolUsable(poolState)) return false
  return true
}

/** 路线键：provider + model 才唯一确定一条路线。 */
export function routeKeyOf(route) {
  if (!route || typeof route.provider !== 'string') return null
  return `${route.provider}::${route.model ?? '?'}`
}

/** 只保留对外暴露的字段，避免把配置里的额外属性带进账本。 */
function pick(route) {
  return { provider: route.provider, model: route.model }
}

/** 冷却集合：优先用注入的数组，其次问冷却表。 */
function cooledRouteKeySet(cooling, injected) {
  if (Array.isArray(injected)) return new Set(injected)
  return {
    has: (key) => (typeof cooling?.isCooled === 'function' ? cooling.isCooled(parseRouteKey(key)) : false),
  }
}

function parseRouteKey(key) {
  if (typeof key !== 'string') return null
  const [provider, model] = key.split('::')
  return { provider, model }
}

/** 路线 → 所属池的状态；找不到池返回 `undefined`。 */
function poolStateForRoute(route, accounts, now) {
  if (!route || typeof route.provider !== 'string') return undefined
  const pool = findPool(route.provider, accounts, route.model)
  if (!pool) return undefined
  return poolStateOf(pool, { now })
}

/**
 * 按 R-6 找路线的归属池：账户顺序即优先级，池顺序即优先级，
 * 取第一个 `covers` 命中的。
 *
 * `covers` 支持模型名或 `'*'` 兜底。
 */
function findPool(provider, accounts, model) {
  for (const account of accounts ?? []) {
    const providers = account?.providers ?? []
    if (!providers.includes(provider)) continue

    for (const pool of account?.pools ?? []) {
      const covers = pool?.covers ?? []
      if (covers.includes('*')) return pool
      if (typeof model === 'string' && covers.includes(model)) return pool
    }
  }
  return null
}
