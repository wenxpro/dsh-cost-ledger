/**
 * 切换相关的基础件：审计条目形状、是否需要切、本地日换算。
 *
 * **这里没有切换次数上限。** 曾有的 P-03（每会话每本地日 4 次）已移除：
 * 它不是原始需求，是 2026-11-30 那次「文档整改草稿」写进架构的，
 * 没有任何地方说明为什么要限制切换次数，而且与路由本身的目标相悖——
 * 路由存在的意义就是按时段选更便宜的路线，人为设上限等于削弱它。
 * 计数仍然从审计推导（见 `stability.js`），那是为了可观测性，不是为了拦截。
 */

/** 哪些切换算「自动」。用户手动切换不算。 */
export const AUTO_ACTOR = 'system'

/**
 * P-21：同一会话两次**主动**切换的最小间隔（迟滞）。
 *
 * 为什么需要：经济性闸每次决策都独立评估，且重灌代价与单请求节省都和
 * `cacheRead` 成正比——**比值是路线对的常数，与会话状态无关**。所以只要
 * 算得出经济性，闸门对同一对路线几乎总给同一个结论。lane 若因时段翻转、
 * 池到期、冷却条目过期在两轮之间摆动，就会 A→B→A 反复切，每次付一次重灌。
 *
 * 实测 `session-<redacted>` 两次插件切换相隔 **14.75 分钟**；峰谷边界相隔
 * 11–13 小时，所以 30 分钟只挡反复切，不挡正常的峰谷切换。
 *
 * 故障降级（failover）不受此限制——能跑起来优先于省钱。
 */
export const DEFAULT_SWITCH_COOLDOWN_MS = 30 * 60_000

/**
 * 构造一条 `switch` 审计条目。
 *
 * `id` 由调用方给：需要可预测性（幂等重放时同一条不该产生两条审计）。
 *
 * @param {object} input
 * @param {string} input.id
 * @param {string} input.at ISO 时间
 * @param {string} input.sessionId
 * @param {{provider: string, model: string}} input.from
 * @param {{provider: string, model: string}} input.to
 * @param {string} input.reason 为什么切（`window` / `pool-expiring` / …）
 * @param {'system'|'user'} [input.actor]
 */
export function switchAuditEntry({
  id, at, sessionId, from, to, reason, actor = AUTO_ACTOR, accountId, poolId,
}) {
  return {
    id,
    at,
    kind: 'switch',
    actor,
    reason,
    sessionId,
    ...(accountId ? { accountId } : {}),
    ...(poolId ? { poolId } : {}),
    detail: {
      from: { provider: from?.provider ?? null, model: from?.model ?? null },
      to: { provider: to?.provider ?? null, model: to?.model ?? null },
    },
  }
}

/**
 * 判定是否需要切换。
 *
 * 「目标与当前相同 → 无操作」这条看似显然，但漏掉它会让每一轮都写一条审计，
 * 一天的额度瞬间耗尽，而且日志里全是「切成同一个模型」的噪声。
 *
 * @returns {{ needed: boolean, reason?: string }}
 */
export function needsSwitch(current, target) {
  if (!target || typeof target.provider !== 'string') {
    return { needed: false, reason: 'no-target' }
  }
  if (!current || typeof current.provider !== 'string') {
    // 当前路线未知：不做主动切换，否则会在「不知道在哪」的情况下乱切。
    return { needed: false, reason: 'unknown-current' }
  }
  if (current.provider === target.provider && (current.model ?? null) === (target.model ?? null)) {
    return { needed: false, reason: 'same-route' }
  }
  return { needed: true }
}

/**
 * 时区 → 已构造的 `Intl.DateTimeFormat` 缓存。
 *
 * 构造 `Intl.DateTimeFormat` 的成本比复用高两个数量级（实测同一进程里
 * 每条审计重建 vs 复用 = 2.54ms vs 0.067ms，80 条为一批）。
 * 统计与准入会对**每条审计**调一次 `localDateOf()`，
 * 所以这个缓存不是微优化，是 KPI-5（`decide()` p99 < 5ms）的前提——
 * 2000 条审计的历史会让单次决策从 0.002ms 涨到 1.3ms。
 *
 * 缓存无上限的理由：时区是配置里的有限集合（实际就一个），
 * 不存在被用户输入打爆的风险。
 */
const formatterCache = new Map()

function formatterFor(timeZone) {
  const key = String(timeZone)
  let f = formatterCache.get(key)
  if (f == null) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: key, year: 'numeric', month: '2-digit', day: '2-digit',
    })
    formatterCache.set(key, f)
  }
  return f
}

/** ISO 时间 → 本地日 `YYYY-MM-DD`。非法时间返回 null（不参与统计，而不是算成今天）。 */
export function localDateOf(at, timeZone = 'UTC') {
  const ms = typeof at === 'number' ? at : Date.parse(String(at ?? ''))
  if (!Number.isFinite(ms)) return null
  try {
    return formatterFor(timeZone).format(new Date(ms))
  } catch {
    // 时区非法时退回 UTC 截断，而不是抛错——配置写错不该让决策链失败。
    return new Date(ms).toISOString().slice(0, 10)
  }
}

