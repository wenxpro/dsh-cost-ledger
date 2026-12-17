/**
 * R-6a 能力判定：一行账本数据可用于哪些用途。
 *
 * 规则集中在 docs/02-ARCHITECTURE.md 的 R-6a。这里是唯一实现，
 * 消费方只读派生结果，不得自行判断 provenance。
 *
 * 三个独立维度：
 *   unreliable    — 值本身不可靠（estimated / unavailable）→ 阻断涉及该字段的用途
 *   unattributed  — 归属不确定（inferred）→ 只阻断按归属切分的用途
 *   unconvertible — 金额单位无换算率 → 阻断跨单位合计
 */

/** 会让值本身不可靠的来源。 */
const UNRELIABLE = new Set(['estimated', 'unavailable'])

/** 会让所属归类不可靠的来源。 */
const UNATTRIBUTED = new Set(['inferred'])

/**
 * @param {object} entry 账本行（见 docs/04-DATA.md 的 LedgerEntry）
 * @returns {{costStatistics:boolean, reconciliation:boolean, poolAttribution:boolean, crossPoolTotal:boolean, shadowComparison:boolean, display:boolean}}
 */
export function capabilities(entry) {
  const p = entry?.provenance ?? {}

  const unreliable = (field) => {
    const v = p[field]
    return v ? UNRELIABLE.has(v.from) : false
  }
  const unattributed = (field) => {
    const v = p[field]
    return v ? UNATTRIBUTED.has(v.from) : false
  }

  // 成本统计只需要本行金额正确，不关心池归属。
  // 记账单位可以是任意形式（usd / ccu:x / points:y），不做统一假设。
  const costStatistics =
    entry?.cost != null &&
    !unreliable('cost') &&
    !unreliable('usage.tokens.output')

  // 对账按池比较 computed vs billed，池归属不确定时结果不可用。
  const reconciliation =
    costStatistics &&
    !unreliable('usage.tokens.input') &&
    !unreliable('usage.tokens.cacheRead') &&
    !unattributed('poolId')

  // 跨池合计还需要金额能换算到共同单位。
  const crossPoolTotal =
    costStatistics &&
    entry?.cost?.asUsdMicro != null &&
    !unreliable('cost.asUsdMicro')

  return {
    costStatistics,
    reconciliation,
    poolAttribution: !unattributed('poolId'),
    crossPoolTotal,
    shadowComparison: entry?.shadowCost != null && !unreliable('shadowCost'),
    display: true,
  }
}

/** 该行是否完全可信（不携带任何降级标注）。 */
export function isFullyTrusted(entry) {
  return !entry?.provenance || Object.keys(entry.provenance).length === 0
}

/**
 * 汇总一批行的降级情况，供 HourlyRollup.degraded 使用。
 * 返回 { [LedgerField]: { [from]: count } }，无降级时返回空对象。
 */
export function summarizeDegraded(entries) {
  const out = {}
  for (const e of entries ?? []) {
    for (const [field, prov] of Object.entries(e?.provenance ?? {})) {
      const bucket = (out[field] ??= {})
      bucket[prov.from] = (bucket[prov.from] ?? 0) + 1
    }
  }
  return out
}

/**
 * 汇总一批行的金额，按记账单位分组。
 * 返回 { cost, shadowCost, asUsdMicro, shadowAsUsdMicro, unconverted }。
 *
 * 无法换算的行计入 `unconverted` 而不是被静默丢弃——
 * 汇总数字的覆盖面必须可解释。
 */
export function sumMoney(entries) {
  const cost = {}
  const shadowCost = {}
  let asUsdMicro = 0
  let shadowAsUsdMicro = 0
  let unconverted = 0

  for (const e of entries ?? []) {
    if (e?.cost == null) continue
    cost[e.cost.unit] = (cost[e.cost.unit] ?? 0) + e.cost.micro

    if (e.cost.asUsdMicro != null) {
      asUsdMicro += e.cost.asUsdMicro
    } else {
      unconverted += 1
    }

    if (e.shadowCost != null) {
      shadowCost[e.shadowCost.unit] = (shadowCost[e.shadowCost.unit] ?? 0) + e.shadowCost.micro
      if (e.shadowCost.asUsdMicro != null) shadowAsUsdMicro += e.shadowCost.asUsdMicro
    }
  }

  return { cost, shadowCost, asUsdMicro, shadowAsUsdMicro, unconverted }
}

/**
 * KPI-3 影子节省率（上线后观测口径）。
 *
 * 定义（docs/01-PRD.md KPI-3）：
 *   `节省 = 1 − Σ实际成本 ÷ Σ影子成本`（同角色、同单位）
 *
 * 三个必须做对的地方：
 *
 *   1. **只统计同时有两种成本的行**。有的行有实际成本但算不出影子
 *      （preferred 价缺失），把它的实际成本计进分子会让节省率虚高——
 *      等于宣称「省了一笔本来就没法比的账」。
 *
 *   2. **按单位分组，不跨单位相加**。credits 与 usd 的换算率不是这里的职责，
 *      混算会得出一个看起来精确的错数。
 *
 *   3. **同角色**。跨角色比较没有意义：设计任务与执行任务的基线价格不同。
 *
 * 影子成本为 0 时返回 `null` 而不是 0 或 Infinity：
 * 「影子是免费的」与「没数据」是两回事，而 1 − x/0 没有意义。
 *
 * @param {object[]} entries 账本行
 * @param {{ role?: string }} [opts] 限定角色；缺省统计全部
 * @returns {{
 *   byUnit: Record<string, { actual: number, shadow: number, savingRatio: number|null, rows: number }>,
 *   paired: number,
 *   unpaired: number,
 *   threshold?: number,
 *   meets?: boolean|null,
 * }}
 */
export function shadowSavings(entries, { role, threshold } = {}) {
  const byUnit = {}
  let paired = 0
  let unpaired = 0

  for (const e of entries ?? []) {
    if (role != null && e?.role !== role) continue

    const hasActual = e?.cost != null && typeof e.cost.micro === 'number'
    const hasShadow = e?.shadowCost != null && typeof e.shadowCost.micro === 'number'

    if (!hasActual || !hasShadow) {
      // 有实际成本但缺影子：计入「无法配对」，不参与比率。
      if (hasActual) unpaired += 1
      continue
    }
    // 单位不一致没法相减，同样不计入。
    if (e.cost.unit !== e.shadowCost.unit) { unpaired += 1; continue }

    const unit = e.cost.unit
    byUnit[unit] ??= { actual: 0, shadow: 0, savingRatio: null, rows: 0 }
    byUnit[unit].actual += e.cost.micro
    byUnit[unit].shadow += e.shadowCost.micro
    byUnit[unit].rows += 1
    paired += 1
  }

  for (const v of Object.values(byUnit)) {
    // 影子为 0：分母为零，比率无意义。保留 null 而不是编一个数。
    v.savingRatio = v.shadow === 0 ? null : 1 - v.actual / v.shadow
  }

  const out = { byUnit, paired, unpaired }
  if (typeof threshold === 'number') {
    out.threshold = threshold
    // 有多个单位时无法给出单一总评：取**最差**的那个，
    // 避免「一个单位达标就宣布整体达标」。
    const ratios = Object.values(byUnit).map((v) => v.savingRatio).filter((r) => r != null)
    out.meets = ratios.length === 0 ? null : Math.min(...ratios) >= threshold
  }
  return out
}

/**
 * 按给定维度分组的成本。
 *
 * 口径与原来的 `costByWindow` 完全一致（只统计 `costStatistics` 为真的行；
 * 影子只在有值时累加，由 `rows` / `shadowRows` 判断可比性）。抽出来是为了让
 * 「时段」「主/子代理」「路线来源」三张表共用同一套口径——三处各写一遍必然漂移。
 *
 * @param {object[]} entries 账本行
 * @param {(entry: object) => string} groupOf 分组键
 * @returns {Record<string, Record<string, { actual: number, shadow: number, rows: number, shadowRows: number }>>}
 */
export function costByGroup(entries, groupOf) {
  const out = {}
  for (const e of entries ?? []) {
    if (!capabilities(e).costStatistics) continue
    const cost = e?.cost
    if (cost == null || typeof cost.micro !== 'number') continue

    const g = String(groupOf(e))
    out[g] ??= {}
    out[g][cost.unit] ??= { actual: 0, shadow: 0, rows: 0, shadowRows: 0 }
    const slot = out[g][cost.unit]
    slot.actual += cost.micro
    if (e?.shadowCost != null && typeof e.shadowCost.micro === 'number' && e.shadowCost.unit === cost.unit) {
      slot.shadow += e.shadowCost.micro
      slot.shadowRows += 1
    }
    slot.rows += 1
  }
  return out
}

/**
 * 主代理 / 自代理 / 未知。
 *
 * 判据是 `delegationDepth`（顶层 0，自代理是父深度 + 1）与 `origin`。
 * **缺字段归 `unknown`**：加这些字段之前写入的行可能主也可能子，
 * 编一个「主代理」会把未知变成事实。
 */
export const costByAgentKind = (entries) => costByGroup(entries, (e) => {
  if (e?.origin === 'subagent') return 'subagent'
  if (Number.isSafeInteger(e?.delegationDepth)) return e.delegationDepth > 0 ? 'subagent' : 'main'
  return 'unknown'
})

/** 路线来源：插件切换 / 宿主选择（创建时继承、`agentOptions` 钉住、用户手动）/ 未知。 */
export const costByRouteSource = (entries) => costByGroup(entries, (e) => (
  e?.routeSource === 'plugin' || e?.routeSource === 'host' ? e.routeSource : 'unknown'
))

/**
 * 委派统计：今天出现过多少个自代理会话、多少个父会话。
 *
 * 只数**有归因的行**——旧行不参与，否则会把历史行算成今天的委派。
 */
export function delegationStats(entries) {
  const children = new Set()
  const parents = new Set()
  let rows = 0
  for (const e of entries ?? []) {
    const isChild = e?.origin === 'subagent'
      || (Number.isSafeInteger(e?.delegationDepth) && e.delegationDepth > 0)
    if (!isChild) continue
    rows += 1
    if (typeof e?.sessionId === 'string') children.add(e.sessionId)
    if (typeof e?.parentSession === 'string' && e.parentSession !== '') parents.add(e.parentSession)
  }
  return { childSessions: children.size, parentSessions: parents.size, rows }
}

/**
 * 按写入时段分组的成本。
 *
 * 面板要回答「钱花在哪了」——哪个时段走了哪条路线、花了多少。这个对比
 * 只有在**按 `window` 分组**时才讲得通，
 * 按 `lane` 分不行：配置一改，同样的 `lane` 就对应不同时段，用它反推历史
 * 会把后来的配置套到过去的行上。
 *
 * 两个必须做对的地方：
 *
 *   1. **只统计 `costStatistics` 为真的行**（R-6a）。估算行与缺口行的金额
 *      不可靠，混进来会让对比失真。
 *   2. **缺 `window` 的行单独归到 `unknown`，不并进 peak 或 offPeak**。
 *      那些是加这个字段之前写入的行，编一个时段等于把「不知道」变成「事实」。
 *
 * 按单位分组，不跨单位相加——credits 与 usd 的换算率不是这里的职责。
 *
 * @param {object[]} entries 账本行
 * @returns {Record<string, Record<string, { actual: number, shadow: number, rows: number }>>}
 *   形如 `{ offPeak: { usd: { actual, shadow, rows } }, peak: {...}, unknown: {...} }`
 */
export const costByWindow = (entries) => costByGroup(entries, (e) => (
  e?.window === 'peak' || e?.window === 'offPeak' ? e.window : 'unknown'
))
