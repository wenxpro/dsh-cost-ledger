/**
 * 偏好规则（ADR-0014 / ADR-0015）：路线目录 + 偏好规则 + 执行模式。
 *
 * 纯函数、不碰宿主。把「用户想要什么」（`preferences[role].rules[].order`）与
 * 「什么时候用哪组」（`match.window` / `match.origin`）、「怎么执行」
 * （`policy.mode`）分开：
 *
 *   - **只有一套规则解析器**：`routes[role].preferred/recommended` 旧槽位
 *     配置在加载时由 `normalizeRoutingConfig()` 编译成等价的偏好规则，
 *     之后运行时、选路、状态/面板与校验都只认偏好模型。
 *   - **顺序即偏好**：插件不按价格重排候选（ADR-0007 / R-8）。
 *   - **子代理独立路由**（ADR-0010 修订）：每个会话（主代理或子代理）按自己
 *     的 `role + window + origin` 命中规则；`match.origin` 可取
 *     `main` / `subagent`，用来给子代理指定不同的模型顺序。
 *   - 锁定的 `candidateId` 不可用时按规则顺序 failover；钱不够时不降级。
 */

export const PREFERENCE_MODES = ['auto', 'locked', 'off']
export const ORIGINS = ['main', 'subagent']

/** 角色配置既支持 `{ rules, qualityFloor }` 也支持直接给 rules 数组。 */
export function rulesOf(spec) {
  if (Array.isArray(spec)) return spec
  if (spec != null && typeof spec === 'object' && Array.isArray(spec.rules)) return spec.rules
  return []
}

export function hasPreferenceRules(preferences, role) {
  return rulesOf(preferences?.[role]).length > 0
}

/**
 * 会话的 origin 归类：`subagent` 为自代理，其余为 `main`。
 *
 * 判据与账本归因一致（`ledger/capabilities.js`）：`header.origin === 'subagent'`
 * 或 `delegationDepth > 0`；缺省按主代理处理（老会话没有该字段）。
 */
export function originOfSession(sessionOrHeader) {
  const header = sessionOrHeader?.header ?? sessionOrHeader ?? {}
  if (header.origin === 'subagent') return 'subagent'
  if (Number.isSafeInteger(header.delegationDepth) && header.delegationDepth > 0) return 'subagent'
  return 'main'
}

/**
 * 清理候选目录：只保留形状正确（provider/model 均为非空字符串）的路线，
 * 值只保留 provider/model（与旧 `pick()` 一致，不让额外字段泄漏进账本）。
 *
 * @param {object} candidates
 * @returns {Map<string, {provider: string, model: string}>}
 */
export function cleanCandidates(candidates) {
  const out = new Map()
  for (const [id, raw] of Object.entries(candidates ?? {})) {
    if (typeof id !== 'string' || id === '') continue
    if (raw == null || typeof raw !== 'object') continue
    if (typeof raw.provider !== 'string' || raw.provider === '') continue
    if (typeof raw.model !== 'string' || raw.model === '') continue
    out.set(id, { provider: raw.provider, model: raw.model })
  }
  return out
}

/**
 * 实际路线对应的候选 id（账本行用）：优先用提示的目标候选 id（若它的路线就是实际路线），
 * 否则在目录中找同 `(provider, model)` 的候选；找不到返回 undefined（不编造）。
 *
 * 为什么账本不直接用决策目标 id：主动切换可能在接线层被经济性/冷却否决，
 * 或目标候选不可用走了 fallback；此时行上的 `route` 仍是当前实际路线，
 * `candidateId` 必须与 `route` 一致，否则回放会把「想切的」当成「实际走的」。
 */
export function candidateIdForRoute(route, candidates, hintId) {
  if (route == null || typeof route.provider !== 'string' || typeof route.model !== 'string') return undefined
  const catalog = candidates instanceof Map ? candidates : cleanCandidates(candidates)
  if (typeof hintId === 'string' && hintId !== '') {
    const hinted = catalog.get(hintId)
    if (hinted && hinted.provider === route.provider && hinted.model === route.model) return hintId
  }
  for (const [id, candidate] of catalog) {
    if (candidate.provider === route.provider && candidate.model === route.model) return id
  }
  return undefined
}

/** 当前有效执行模式（`off` 也覆盖旧的总开关 `enabled: false`）。 */
export function effectiveMode(policy) {
  if (policy?.enabled === false) return 'off'
  if (policy?.mode === 'off') return 'off'
  if (policy?.mode === 'locked') return 'locked'
  if (policy?.mode === 'auto') return 'auto'
  return policy?.lane === 'preferred' || policy?.lane === 'recommended' ? 'locked' : 'auto'
}

/** `policy.lock` 对某角色生效的候选 id；没有锁定时返回 null。 */
export function resolveLockId(lock, role) {
  if (typeof lock === 'string' && lock !== '') return lock
  if (lock != null && typeof lock === 'object' && !Array.isArray(lock)) {
    const id = lock[role]
    return typeof id === 'string' && id !== '' ? id : null
  }
  return null
}

function isValidRoute(route) {
  return route != null && typeof route === 'object'
    && typeof route.provider === 'string' && route.provider !== ''
    && typeof route.model === 'string' && route.model !== ''
}

/** `match` 只允许 window/origin 两个受控条件；拼错键名必须报错，不能静默变成「匹配全部」。 */
function isValidMatch(match) {
  if (match == null) return true
  if (typeof match !== 'object' || Array.isArray(match)) return false
  for (const key of Object.keys(match)) {
    if (key !== 'window' && key !== 'origin') return false
  }
  return true
}

const LEGACY_FALLBACK = ['preferred', 'recommended', 'deploy-default']

/** 为旧槽位路线生成可读且不冲突的 candidate id（优先用模型名）。 */
function legacyCandidateId(route, catalog) {
  const same = (entry) => entry != null
    && entry.provider === route.provider && entry.model === route.model
  const modelId = route.model
  if (same(catalog[modelId])) return modelId
  if (catalog[modelId] == null) return modelId
  const providerModel = `${route.provider}/${route.model}`
  if (same(catalog[providerModel])) return providerModel
  if (catalog[providerModel] == null) return providerModel
  let n = 2
  while (catalog[`${providerModel}#${n}`] != null) n += 1
  return `${providerModel}#${n}`
}

/**
 * 把旧槽位配置与偏好配置统一成**唯一**的偏好模型。
 *
 * - 显式 `preferences` 原样保留；配置了偏好规则的角色忽略同名旧 `routes[role]`。
 * - 其余 `routes[role]`（`preferred` / `recommended`）编译为候选 + 规则：
 *   - 谷段顺序：`preferred` → 其余降级槽（默认 `recommended`）；
 *   - 峰段顺序：`recommended` → 其余降级槽（默认 `preferred`）；
 *   - 默认规则按 `preferred` 开头（仅用于影子基准与未知时段兜底）；
 *   - `policy.lane: preferred|recommended` 编译为 `mode: 'locked'` + 按角色映射的 `lock`；
 *   - `policy.enabled: false` 编译为 `mode: 'off'`；
 *   - 旧 `policy.fallback` 槽位顺序编译进对应规则顺序（末项仍是隐式 `deploy-default`）。
 * - 旧配置未显式写 `baseline` 时，按角色把 `preferred` 映射为基准候选，保持影子口径不变。
 *
 * 输出对象只含 `{ candidates, preferences, baseline, policy }`；调用方在加载时
 * 校验原始配置（保留旧错误码），之后运行时只用这里的归一化结果。
 */
export function normalizeRoutingConfig({
  routes = {}, candidates = {}, preferences = {}, baseline = null, policy = {},
} = {}) {
  const catalog = {}
  for (const [id, raw] of Object.entries(candidates ?? {})) {
    if (typeof id !== 'string' || id === '') continue
    if (!isValidRoute(raw)) continue
    catalog[id] = { provider: raw.provider, model: raw.model }
  }

  const prefs = {}
  for (const [role, spec] of Object.entries(preferences ?? {})) {
    prefs[role] = spec
  }

  const legacyRoles = []
  const legacyIds = new Map()
  const legacyPreferred = {}

  for (const [role, spec] of Object.entries(routes ?? {})) {
    if (hasPreferenceRules(preferences, role)) continue
    legacyRoles.push(role)
    if (spec == null || typeof spec !== 'object') {
      prefs[role] = { rules: [] }
      continue
    }

    const slots = new Map()
    for (const slot of ['preferred', 'recommended']) {
      const route = spec[slot]
      if (!isValidRoute(route)) continue
      const id = legacyCandidateId(route, catalog)
      catalog[id] = { provider: route.provider, model: route.model }
      slots.set(slot, id)
      legacyIds.set(`${role}:${slot}`, id)
    }
    // 旧配置允许 fallback 里引用额外槽名（不常见）；一并编译，避免静默丢配置。
    const configuredFallback = Array.isArray(policy?.fallback) && policy.fallback.length > 0
      ? policy.fallback
      : LEGACY_FALLBACK
    for (const entry of configuredFallback) {
      if (typeof entry !== 'string' || entry === 'deploy-default') continue
      if (slots.has(entry)) continue
      const route = spec[entry]
      if (!isValidRoute(route)) continue
      const id = legacyCandidateId(route, catalog)
      catalog[id] = { provider: route.provider, model: route.model }
      slots.set(entry, id)
      legacyIds.set(`${role}:${entry}`, id)
    }

    if (slots.has('preferred')) legacyPreferred[role] = slots.get('preferred')

    const chain = Array.isArray(policy?.fallback) && policy.fallback.length > 0
      ? policy.fallback
      : LEGACY_FALLBACK
    const orderForLane = (lane) => {
      const out = []
      const push = (slot) => {
        const id = slots.get(slot)
        if (id != null && !out.includes(id)) out.push(id)
      }
      push(lane)
      for (const entry of chain) {
        if (entry === 'deploy-default' || entry === lane) continue
        push(entry)
      }
      return out
    }

    const lockedLegacy = policy?.lane === 'preferred' || policy?.lane === 'recommended'
    const rules = []
    if (lockedLegacy) {
      rules.push({ match: { window: 'offPeak' }, order: orderForLane(policy.lane) })
      rules.push({ match: { window: 'peak' }, order: orderForLane(policy.lane) })
      rules.push({ order: orderForLane(policy.lane) })
    } else {
      const offOrder = orderForLane('preferred')
      const peakOrder = orderForLane('recommended')
      rules.push({ match: { window: 'offPeak' }, order: offOrder })
      rules.push({ match: { window: 'peak' }, order: peakOrder })
      rules.push({ order: offOrder })
    }
    const compiledSpec = {
      rules,
      ...(spec.qualityFloor != null ? { qualityFloor: spec.qualityFloor } : {}),
    }
    prefs[role] = compiledSpec
  }

  // 策略：只保留新模型字段；旧 enabled/lane/fallback 编译后丢弃。
  const policyOut = { ...(policy ?? {}) }
  const rawLane = policy?.lane
  const legacyLocked = rawLane === 'preferred' || rawLane === 'recommended'
  if (policy?.enabled === false) policyOut.mode = 'off'
  else if (policy?.mode == null) policyOut.mode = legacyLocked ? 'locked' : 'auto'
  if (policyOut.mode === 'locked' && policy?.mode == null && legacyLocked) {
    const lock = {}
    for (const role of legacyRoles) {
      const id = legacyIds.get(`${role}:${rawLane}`)
      if (id != null) lock[role] = id
    }
    policyOut.lock = Object.keys(lock).length > 0 ? lock : null
  }
  delete policyOut.lane
  delete policyOut.fallback
  delete policyOut.enabled

  // 基准：显式配置优先；旧槽位角色的 preferred 作为按角色默认基准保留。
  let baselineOut = baseline
  if (legacyRoles.length > 0) {
    if (baseline == null) {
      baselineOut = Object.keys(legacyPreferred).length > 0 ? { ...legacyPreferred } : null
    } else if (baseline != null && typeof baseline === 'object' && !Array.isArray(baseline)) {
      baselineOut = { ...legacyPreferred, ...baseline }
    }
  }

  return { candidates: catalog, preferences: prefs, baseline: baselineOut, policy: policyOut }
}

/**
 * 为 `role + window + origin` 命中第一条偏好规则，并把 `order` 解析成候选条目。
 *
 * `match` 缺省/空对象为默认规则；支持 `match.window ∈ {offPeak, peak}` 与
 * `match.origin ∈ {main, subagent}`。带 `origin` 条件的规则只匹配给出了对应
 * origin 的调用；不带 `origin` 的规则匹配任何来源。
 * 条目形状：有效 `{id, route}`；无效 `{id, error: 'unknown-candidate' | 'invalid-candidate'}`。
 *
 * @returns {{ok: true, ruleIndex: number, entries: object[]} | {ok: false, reason: string, ruleIndex: null, entries: []}}
 */
export function resolveRule({ role, window, origin, preferences, candidates } = {}) {
  const rules = rulesOf(preferences?.[role])
  const catalog = candidates instanceof Map ? candidates : cleanCandidates(candidates)

  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]
    if (rule == null || typeof rule !== 'object') continue
    const match = rule.match
    if (match != null) {
      if (!isValidMatch(match)) continue
      if (match.window != null && match.window !== 'offPeak' && match.window !== 'peak') continue
      if (match.window != null && match.window !== window) continue
      if (match.origin != null) {
        if (!ORIGINS.includes(match.origin)) continue
        if (origin == null || match.origin !== origin) continue
      }
    }
    const order = Array.isArray(rule.order) ? rule.order : []
    const entries = order.map((id) => {
      if (typeof id !== 'string' || id === '' || !catalog.has(id)) {
        return { id: typeof id === 'string' ? id : String(id), error: 'unknown-candidate' }
      }
      return { id, route: { ...catalog.get(id) } }
    })
    return { ok: true, ruleIndex: i, entries }
  }
  return { ok: false, reason: 'no-preference-rule', ruleIndex: null, entries: [] }
}

/**
 * 影子基准路线（ADR-0014 §2.5 / ADR-0015）：
 *   显式 `baseline`（字符串或按角色映射）> 偏好规则中第一条默认规则的首个候选
 *   （无默认规则取第一条规则）。
 *
 * 旧配置的 `preferred` 已由 `normalizeRoutingConfig()` 编译为默认规则首候选 /
 * 显式基准，这里不再直接读取旧 `routes`。
 *
 * @returns {{provider: string, model: string} | null}
 */
export function baselineRouteOf(role, { candidates, preferences, baseline } = {}) {
  if (typeof role !== 'string' || role === '' || role === 'unknown') return null
  const catalog = cleanCandidates(candidates)
  const byId = (id) => (
    typeof id === 'string' && id !== '' && catalog.has(id) ? { ...catalog.get(id) } : null
  )

  if (typeof baseline === 'string' && baseline !== '') {
    const picked = byId(baseline)
    if (picked) return picked
  } else if (baseline != null && typeof baseline === 'object' && !Array.isArray(baseline)) {
    const picked = byId(baseline[role])
    if (picked) return picked
  }

  const rules = rulesOf(preferences?.[role])
  if (rules.length > 0) {
    const defaultRule = rules.find((r) => (
      r != null && typeof r === 'object'
      && (r.match == null || (typeof r.match === 'object' && Object.keys(r.match).length === 0))
    ))
    const rule = defaultRule ?? rules.find((r) => r != null && typeof r === 'object')
    for (const id of Array.isArray(rule?.order) ? rule.order : []) {
      const picked = byId(id)
      if (picked) return picked
    }
  }
  return null
}

/**
 * 偏好配置校验（保存即校验；旧槽位配置另由 `validateQualityGate` 校验后编译）。
 *
 * @returns {string[]} 错误码列表，空表示通过
 */
export function validatePreferenceConfig({
  routes,
  candidates,
  preferences,
  baseline,
  policy,
} = {}) {
  const errors = []
  const hasCandidates = candidates != null && typeof candidates === 'object' && !Array.isArray(candidates)
  const hasPreferences = preferences != null && typeof preferences === 'object' && !Array.isArray(preferences)
  const prefRoles = hasPreferences ? Object.keys(preferences) : []

  // 1) 候选目录
  const catalog = new Map()
  if (hasCandidates) {
    for (const [id, raw] of Object.entries(candidates)) {
      if (raw == null || typeof raw !== 'object' || Array.isArray(raw)
        || typeof raw.provider !== 'string' || raw.provider === ''
        || typeof raw.model !== 'string' || raw.model === '') {
        errors.push(`candidates[${id}]:invalid-route`)
        continue
      }
      catalog.set(id, raw)
    }
  } else if (candidates != null) {
    errors.push('candidates:invalid')
  }

  // 2) 偏好规则
  if (hasPreferences) {
    for (const role of prefRoles) {
      const spec = preferences[role]
      const rules = rulesOf(spec)
      if (rules.length === 0) {
        errors.push(`preferences[${role}]:rules-missing`)
        continue
      }
      const routeKeys = new Set()
      for (let i = 0; i < rules.length; i += 1) {
        const rule = rules[i]
        if (rule == null || typeof rule !== 'object' || Array.isArray(rule)) {
          errors.push(`preferences[${role}][${i}]:invalid-rule`)
          continue
        }
        if (rule.match != null) {
          if (!isValidMatch(rule.match)
            || (rule.match.window != null && rule.match.window !== 'offPeak' && rule.match.window !== 'peak')
            || (rule.match.origin != null && !ORIGINS.includes(rule.match.origin))) {
            errors.push(`preferences[${role}][${i}]:invalid-match`)
          }
        }
        if (!Array.isArray(rule.order) || rule.order.length === 0) {
          errors.push(`preferences[${role}][${i}]:order-missing`)
          continue
        }
        for (const id of rule.order) {
          if (typeof id !== 'string' || !catalog.has(id)) {
            errors.push(`preferences[${role}][${i}]:unknown-candidate:${String(id)}`)
            continue
          }
          const route = catalog.get(id)
          routeKeys.add(`${route.provider}::${route.model}`)
        }
      }
      if (routeKeys.size > 1 && spec?.qualityFloor?.attested !== true) {
        errors.push(`preferences[${role}]:quality-floor-not-attested`)
      }
    }
  } else if (preferences != null) {
    errors.push('preferences:invalid')
  }

  // 3) 基准
  const checkCandidateRef = (id, code) => {
    if (typeof id !== 'string' || id === '' || !catalog.has(id)) errors.push(`${code}:${String(id)}`)
  }
  if (baseline != null) {
    if (typeof baseline === 'string') {
      checkCandidateRef(baseline, 'baseline:unknown-candidate')
    } else if (typeof baseline === 'object' && !Array.isArray(baseline)) {
      for (const [role, id] of Object.entries(baseline)) {
        if (typeof id !== 'string' || !catalog.has(id)) {
          errors.push(`baseline[${role}]:unknown-candidate:${String(id)}`)
        }
      }
    } else {
      errors.push('baseline:invalid')
    }
  }

  // 4) 模式 / 锁定
  const mode = policy?.mode
  if (mode != null && !PREFERENCE_MODES.includes(mode)) errors.push('policy.mode:invalid')
  if (prefRoles.length > 0 && (policy?.lane === 'preferred' || policy?.lane === 'recommended')) {
    // 显式偏好规则不能与旧锁定 lane 混用；否则 lane 会被静默忽略，用户以为锁定了。
    errors.push(mode == null ? 'policy.mode:required' : 'policy.lane:conflict')
  }
  const lock = policy?.lock
  if (mode === 'locked' && lock == null) {
    errors.push('policy.lock:missing')
  } else if (lock != null) {
    if (typeof lock === 'string') {
      checkCandidateRef(lock, 'policy.lock:unknown-candidate')
    } else if (lock === null) {
      // 允许显式 null（未覆盖任何角色）；运行时按 auto 处理。
    } else if (typeof lock === 'object' && !Array.isArray(lock)) {
      for (const [role, id] of Object.entries(lock)) {
        if (typeof id !== 'string' || !catalog.has(id)) {
          errors.push(`policy.lock[${role}]:unknown-candidate:${String(id)}`)
        }
      }
    } else {
      errors.push('policy.lock:invalid')
    }
  }

  // 5) 旧 routes 仍要满足质量门——由调用方对未配置 preferences 的角色调用 validateQualityGate。
  void routes
  return errors
}
