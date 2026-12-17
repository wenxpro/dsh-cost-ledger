/**
 * R-3 池状态判定与槽位调整。
 *
 * 详见 docs/02-ARCHITECTURE.md 的 R-3。纯函数，不读配置、不碰宿主。
 *
 * 设计要点：
 *   - 状态判定是**自上而下取第一个命中**，顺序即优先级。写成「或」的判断
 *     会让 `disabled` 与 `expired` 同时成立时不知道取哪个。
 *   - 槽位调整只在 `policy.lane == 'auto'` 时生效。用户显式指定 lane
 *     是他的意图表达，不该被池状态推翻。
 *   - `creditValue` 不参与任何决策（R-8）——它只用于展示。
 */

/** P-05：到期前多久算 `expiring`，单位天。可被池自己的 `expiryWindowDays` 覆盖。 */
export const DEFAULT_EXPIRY_WINDOW_DAYS = 3

/**
 * 判定单个池的状态。
 *
 * 优先级（自上而下，取第一个命中）：
 *   1. `disabled`  用户停用 → 无论日期如何都停用
 *   2. `expired`   配置了 `periodEnd` 且 `now >= periodEnd`
 *   3. `expiring`  配置了 `periodEnd` 且距到期 <= 到期窗口
 *   4. `active`    其他
 *
 * **为什么 `disabled` 排最前**：停用是明确的用户意图，不该被「还没到期」
 * 或「已过期」的日期判断覆盖。反过来说，一个已过期的池被用户重新启用后，
 * 仍然因为过了期而不可用——这符合「配置不改就不该复活」的直觉。
 *
 * **为什么 `periodEnd` 非法时按 `active`**：配置写错是配置的问题，
 * 运行期兜底不该让用户的池凭空失效。保存即校验负责拦住非法日期。
 *
 * @param {{ state?: string, disabled?: boolean, periodEnd?: string, expiryWindowDays?: number }} pool
 * @param {{ now?: number, expiryWindowDays?: number }} [opts]
 * @returns {'active'|'expiring'|'expired'|'disabled'}
 */
export function poolStateOf(pool, opts = {}) {
  // 兼容旧的 `(pool, now)` 调用形式：第二个参数是数字时当时间戳。
  const { now = Date.now(), expiryWindowDays } = typeof opts === 'number' ? { now: opts } : opts

  if (!pool || typeof pool !== 'object') return 'disabled'
  if (pool.disabled === true || pool.state === 'disabled') return 'disabled'

  const end = periodEndMs(pool)
  if (end == null) return 'active'

  if (now >= end) return 'expired'

  // 池级 `expiryWindowDays` 优先于全局默认：不同订阅的到期提醒窗口可以不同。
  const days = numberOr(pool.expiryWindowDays, numberOr(expiryWindowDays, DEFAULT_EXPIRY_WINDOW_DAYS))
  if (end - now <= days * 86_400_000) return 'expiring'
  return 'active'
}

/**
 * R-3 的槽位调整（仅 `lane == 'auto'` 时调用）。
 *
 *   1. `preferred` 的池 `expiring` → `preferred`（到期前尽量消耗，覆盖时段判定）
 *   2. 否则 `recommended` 的池 `expiring` → `recommended`
 *   3. 否则 `lane0`（时段判定给的初值）
 *
 * **为什么 `expiring` 要覆盖时段判定**：订阅到期前没用完就是浪费，
 * 而时段判定只关心价格。两者冲突时「避免浪费」优先——这是预付成本，
 * 与按量计费的峰谷价不同。
 *
 * `expired` 的池不在这里处理：它让路线整个不可用，属于 R-5 的降级范畴。
 *
 * @param {object} input
 * @param {string} input.lane0 时段判定给出的初值（`preferred` 或 `recommended`）
 * @param {'active'|'expiring'|'expired'|'disabled'} input.preferredPool
 * @param {'active'|'expiring'|'expired'|'disabled'} input.recommendedPool
 * @returns {'preferred'|'recommended'}
 */
export function adjustLane({ lane0, preferredPool, recommendedPool }) {
  const validLane = lane0 === 'recommended' ? 'recommended' : 'preferred'

  if (preferredPool === 'expiring') return 'preferred'
  if (recommendedPool === 'expiring') return 'recommended'
  return validLane
}

/**
 * 池是否可用（`expired` / `disabled` 不可用）。
 *
 * 单独成函数是因为 R-5 的降级链要看它，而 R-3 的槽位调整不需要——
 * 后者只在 `expiring` 上做文章。把两者混在一个函数里会让
 * 「池可用性」这个更基础的判断散落在调用点。
 */
export function poolUsable(state) {
  return state === 'active' || state === 'expiring'
}

/** `periodEnd` → 毫秒时间戳；缺失或非法返回 null。 */
function periodEndMs(pool) {
  const raw = pool?.periodEnd
  if (raw == null || raw === '') return null

  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string') return null

  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
