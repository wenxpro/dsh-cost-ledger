/**
 * R-5 路线冷却与池耗尽提示。
 *
 * 详见 docs/02-ARCHITECTURE.md 的 R-5。纯函数与一个内存态容器，不碰宿主。
 *
 * 核心约束（ADR-0013）：
 *   - 额度类失败（`QUOTA` / `ACCOUNT_QUOTA`）**只**触发路线冷却，
 *     **不**改池状态。池状态是配置驱动的确定性判定（R-3），
 *     不该被运行期观测反推——那会让「为什么这个池不可用」变成不可解释。
 *   - 同一池内冷却窗口里出现额度类失败的不同路线数达到 P-07 时，
 *     只**提示** `pool/exhaustion-suspected`，同样不改状态。
 *
 * 冷却只在内存里：进程重启后冷却消失。理由与 ADR-0013 一致——
 * 冷却是对「刚刚不行」的短期记忆，重启后重试一次是合理的，
 * 也为「用户临时改了配置」留出立即生效的空间。
 */

/** P-06：路线冷却时长（默认 30 分钟）。 */
export const DEFAULT_ROUTE_COOLDOWN_MS = 30 * 60_000

/** P-07：同一池内冷却窗口里触发提示的不同路线数。 */
export const DEFAULT_POOL_SUSPECT_ROUTES = 3

/**
 * 额度类失败：这些 code 触发路线冷却。
 *
 * `MODEL_SWITCH_COMPACTION_FAILED` 也归这里，理由是它的**确定性**：
 * 目标路线的上下文窗口装不下当前历史，重试多少次都一样。这与
 * `RATE_LIMIT`（等一会儿就好）和 `SERVER`（偶发）有本质区别——
 * 后者要连续 P-08 次才冷却，前者一次就该冷却。
 *
 * 依据：`dsh-compaction-basic/lib/index.js:857-871` 在 `agent/request`
 * waterfall 里预检目标路线的压力预算，不通过就 throw；
 * `core.md:399` 的 `agent/request-error` 能观察到它。
 */
const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'MODEL_SWITCH_COMPACTION_FAILED'])

/** 连续失败类：连续 P-08 次才冷却，不是单次就冷却。 */
const TRANSIENT_CODES = new Set(['RATE_LIMIT', 'SERVER'])

/** P-08：连续失败多少次才冷却。 */
export const DEFAULT_CONSECUTIVE_FAILURES = 3

/**
 * 判定一个失败码是否为额度类。
 *
 * 单独导出：调用方（`turn/end` 处理器）要先知道「这是不是额度问题」，
 * 才决定走哪条记录路径。
 */
export function isQuotaCode(code) {
  return QUOTA_CODES.has(String(code ?? ''))
}

/** 判定是否为可累计的瞬时失败。 */
export function isTransientCode(code) {
  return TRANSIENT_CODES.has(String(code ?? ''))
}

/**
 * 创建内存冷却表。
 *
 * @param {{ cooldownMs?: number, consecutiveFailures?: number, now?: () => number }} [opts]
 */
export function createCoolingTable({
  cooldownMs = DEFAULT_ROUTE_COOLDOWN_MS,
  consecutiveFailures = DEFAULT_CONSECUTIVE_FAILURES,
  now = Date.now,
} = {}) {
  /** @type {Map<string, {until: number, code: string}>} */
  const cooled = new Map()
  /** @type {Map<string, number>} 连续瞬时失败计数，key 是路线键 */
  const streak = new Map()
  /** @type {Map<string, Set<string>>} 池 → 冷却中的路线集合 */
  const poolCooledRoutes = new Map()

  /** 路线键：provider + model 才能唯一确定一条路线。 */
  const keyOf = (route) => `${route?.provider ?? '?'}::${route?.model ?? '?'}`

  return {
    /**
     * 记录一次失败，返回是否因此进入/延长冷却。
     *
     * @param {object} input
     * @param {{provider: string, model: string}} input.route
     * @param {string} [input.poolId] 失败路线所属的池（用于 P-07 统计）
     * @param {string} input.code 失败码
     * @returns {{ cooled: boolean, reason?: string, poolSuspect?: boolean }}
     */
    recordFailure({ route, poolId, code }) {
      const key = keyOf(route)

      if (isQuotaCode(code)) {
        const at = now()
        cooled.set(key, { until: at + cooldownMs, code })
        streak.delete(key)

        // 额度类失败带池归属：累计到 P-07 就提示，但不改池状态。
        let poolSuspect = false
        if (typeof poolId === 'string' && poolId.length > 0) {
          const set = poolCooledRoutes.get(poolId) ?? new Set()
          set.add(key)
          poolCooledRoutes.set(poolId, set)
          poolSuspect = set.size >= DEFAULT_POOL_SUSPECT_ROUTES
        }
        return { cooled: true, reason: 'quota', poolSuspect }
      }

      if (isTransientCode(code)) {
        const n = (streak.get(key) ?? 0) + 1
        streak.set(key, n)
        if (n >= consecutiveFailures) {
          cooled.set(key, { until: now() + cooldownMs, code })
          streak.delete(key)
          return { cooled: true, reason: 'consecutive' }
        }
        return { cooled: false }
      }

      // 其他失败不影响冷却：把「不认识」当成「不行」会让偶发错误永久禁掉路线。
      return { cooled: false }
    },

    /** 成功一次就清掉连续失败计数——它统计的是「连续」不是「累计」。 */
    recordSuccess({ route }) {
      streak.delete(keyOf(route))
    },

    /** 该路线当前是否在冷却中。 */
    isCooled(route) {
      const key = keyOf(route)
      const entry = cooled.get(key)
      if (!entry) return false
      if (now() >= entry.until) {
        cooled.delete(key)
        return false
      }
      return true
    },

    /** 某池当前冷却中的不同路线数（P-07 的判据输入）。 */
    cooledRouteCountOf(poolId) {
      return poolCooledRoutes.get(poolId)?.size ?? 0
    },

    /** 清空所有冷却（重启语义；也给测试用）。 */
    clear() {
      cooled.clear()
      streak.clear()
      poolCooledRoutes.clear()
    },
  }
}

/**
 * `turn/end` 的失败是否应触发路线冷却。
 *
 * 三个条件任一成立才记录：
 *   - 额度类（`QUOTA` / `ACCOUNT_QUOTA`）→ 立即冷却
 *   - 瞬时类（`RATE_LIMIT` / `SERVER`）→ 累计，到 P-08 冷却
 *   - 其余 → 不记录
 *
 * 返回 `false` 时**不写审计**：偶发的未知错误写审计会淹没真正的问题。
 */
export function shouldRecordFailure(code) {
  return isQuotaCode(code) || isTransientCode(code)
}
