/**
 * 影子成本（KPI-3 / AC-DATA-08）。
 *
 * 定义（docs/07-ACCEPTANCE.md）：
 *   「影子成本 = 同 token 按 preferred 路线**当时**价格；该价缺失 → `null`」
 *
 * 为什么需要它：KPI-3 要回答「自动切换到底省了多少钱」，就必须知道
 * 「如果没切，这批 token 要花多少」。这个数只能靠历史价格算，
 * 用今天的价去重算历史会得出错误的节省额。
 *
 * 三个容易做错的地方：
 *
 *   1. **必须用当时的快照**。不是「现在 preferred 的价」，而是「那一刻
 *      preferred 的价」。价格变了，节省额就变了，回放必须可复现。
 *
 *   2. **平台费只算一次**。`external`（按次/按页）是请求本身的成本，
 *      与实际走哪条路线无关。若影子成本也把它算进去，节省额会被虚增
 *      或虚减——它应该在两条路线之间相互抵消。
 *      因此这里**只计 token 部分**，与账本行的 `cost` 相比时需要注意口径。
 *
 *   3. **缺失就是 null，不是 0**。`null` 表示「算不出」，0 表示「免费」。
 *      用 0 会让节省额虚高（等于宣称省了全部），这与 R-6 的
 *      「不静默按 0 计」一致。
 *
 * 纯函数，不碰宿主。
 */

import { priceOf, contextOf } from '../pricing/engine.js'

/**
 * 计算影子成本。
 *
 * @param {object} input
 * @param {object} input.usage 实际用量（与账本行同源）
 * @param {{provider: string, model: string}} input.preferredRoute 该角色的 preferred 路线
 * @param {object[]} input.snapshots 当时的快照集合（必须包含 preferred 的可计价版本）
 * @param {(snapshots: object[], q: {provider: string, at: string}) => object} input.selectSnapshot
 *   快照选择函数，由调用方注入——保持本模块纯函数性质
 * @param {string} [input.at] 行时刻（ISO），用于选「当时」的快照
 * @param {object} [input.ctx] 计价上下文（window / batch / speed …）
 * @param {string} [input.unit] 记账单位
 * @returns {{ ok: true, shadowCost: object } | { ok: false, code: string, detail?: string }}
 */
export function shadowCostOf({
  usage, preferredRoute, snapshots, selectSnapshot, at = new Date().toISOString(), ctx = {}, unit = 'usd',
}) {
  // 没有 preferred 路线就没有「如果没切」这个反事实。
  // 这不是错误，是配置如此（用户没区分 preferred / recommended）。
  if (!preferredRoute || typeof preferredRoute.provider !== 'string') {
    return { ok: false, code: 'SHADOW_NO_PREFERRED' }
  }

  if (typeof selectSnapshot !== 'function') {
    return { ok: false, code: 'SHADOW_NO_SELECTOR' }
  }

  const picked = selectSnapshot(snapshots ?? [], { provider: preferredRoute.provider, at })
  if (!picked?.ok) {
    // 当时没有可用的 preferred 快照 → 算不出。不退回最新快照：
    // 那会用今天的价去解释昨天的账。
    return { ok: false, code: 'SHADOW_NO_SNAPSHOT', detail: picked?.reason }
  }

  const priceCtx = contextOf({
    model: preferredRoute.model,
    usage,
    ...ctx,
  })
  const priced = priceOf(picked.snapshot, priceCtx, usage)
  if (!priced.ok) {
    return { ok: false, code: priced.code, detail: priced.detail }
  }

  return {
    ok: true,
    shadowCost: unit === 'usd'
      ? { unit, micro: priced.micro, asUsdMicro: priced.micro }
      : { unit, micro: priced.micro },
  }
}

/**
 * 影子节省额：影子成本 − 实际成本。
 *
 * 正数＝切换省了钱（preferred 更贵），负数＝切换反而更贵。
 *
 * **减法方向容易写反**：影子成本是「如果没切要花多少」，
 * 实际成本是「实际花了多少」，节省 = 影子 − 实际。
 * 写成 `实际 − 影子` 会让符号整体反过来，而两边的数值都「看起来合理」。
 *
 * **单位必须一致**才能相减。跨记账单位（如 credits 与 usd）时返回 `null`：
 * 换算率不是本模块能决定的，硬算会给出一个看起来精确的错数。
 *
 * @param {{unit: string, micro: number} | null} actual
 * @param {{unit: string, micro: number} | null} shadow
 * @returns {{ unit: string, micro: number } | null}
 */
export function savingsOf(actual, shadow) {
  if (!isMoney(actual) || !isMoney(shadow)) return null
  if (actual.unit !== shadow.unit) return null
  return { unit: actual.unit, micro: shadow.micro - actual.micro }
}

/** 金额形状检查：单位非空字符串、微单位是有限数。 */
function isMoney(m) {
  return m != null
    && typeof m.unit === 'string' && m.unit.length > 0
    && typeof m.micro === 'number' && Number.isFinite(m.micro)
}
