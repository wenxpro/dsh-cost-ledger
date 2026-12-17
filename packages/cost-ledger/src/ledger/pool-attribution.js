/**
 * R-6 池归属解析（ADR-0008）。
 *
 * 规格见 docs/02-ARCHITECTURE「R-6 记账」的池归属条目。纯函数，不碰宿主。
 *
 * 顺序：路线 → 账户（`accounts[].providers` 含该 provider）→ 池。
 * 在该账户的池里，取配置顺序中第一个 `covers` 命中该模型且状态为
 * `active`/`expiring` 的订阅池；没有则归该账户的 API 池；账户里没有
 * API 池则 `poolId = null`。
 *
 * **什么时候标 `inferred`**：只有「无匹配池」或「多候选无法判定」才标。
 * 解析出唯一池属于确定性推导，不标——否则每行都带 provenance，
 * `poolAttribution` 能力永远为 false，按池对账就永远不可用。
 *
 * 为什么「无匹配池」也要标：`poolId = null` 本身可能意味着两件不同的事——
 * 「这个 provider 没有配账户」与「配了账户但没有池覆盖这个模型」。
 * 前者是配置缺失，后者是归属不可判定。对账需要区分这两者。
 */

import { poolStateOf, poolUsable } from '../domain/pool.js'

/** 账户里表示「API 计费」而非订阅池的标记。 */
const API_POOL_KINDS = new Set(['api', 'payg', 'usage'])

/**
 * 解析一条路线的池归属。
 *
 * @param {{provider: string, model?: string}} route
 * @param {object[]} accounts `accounts[]` 配置
 * @param {{now?: number}} [opts]
 * @returns {{
 *   accountId: string | null,
 *   poolId: string | null,
 *   poolState: string | null,
 *   inferred: boolean,
 *   by?: string,
 * }}
 */
export function resolvePoolAttribution(route, accounts, opts = {}) {
  const { now = Date.now() } = opts
  const provider = route?.provider
  const model = route?.model
  const none = (inferred, by) => ({
    accountId: null, poolId: null, poolState: null, inferred, ...(by ? { by } : {}),
  })

  if (typeof provider !== 'string' || provider === '') return none(true, 'R-6/no-route')

  // 「没有配置任何账户」与「配置了账户但这个 provider 没有归属」是两件事：
  // 前者意味着**池功能没启用**，`poolId: null` 是确定的事实，不该标 inferred——
  // 否则不用池的用户每一行都带 provenance，`capabilities().poolAttribution`
  // 恒为 false，按池对账能力永远判定为不可用（AC-DATA-12 同理）。
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return { accountId: null, poolId: null, poolState: null, inferred: false }
  }

  // 1. 找账户：配置顺序即优先级，取第一个声明了这个 provider 的。
  const account = accounts.find((a) => Array.isArray(a?.providers) && a.providers.includes(provider))
  if (!account) return none(true, 'R-6/no-account-for-provider')

  const accountId = typeof account.id === 'string' ? account.id : null
  const pools = Array.isArray(account.pools) ? account.pools : []

  // 2. 订阅池：第一个 `covers` 命中且状态可用的。
  //    `covers` 支持模型名与 `'*'` 兜底。
  const matched = []
  for (const pool of pools) {
    if (!coversModel(pool, model)) continue
    const state = poolStateOf(pool, { now })
    if (!poolUsable(state)) continue
    matched.push({ pool, state })
  }

  // 3. 多候选且无法按配置顺序唯一确定——「配置顺序」本身就是确定性规则，
  //    所以第一个命中即答案。真正无法判定的是「多个池的 covers 完全等价」，
  //    但那种情况下顺序仍然给出唯一答案，因此只有「零候选」才标 inferred。
  if (matched.length > 0) {
    const { pool, state } = matched[0]
    return {
      accountId,
      poolId: typeof pool.id === 'string' ? pool.id : null,
      poolState: state,
      inferred: false,
    }
  }

  // 4. 退回账户的 API 池。
  const apiPool = pools.find((p) => isApiPool(p))
  if (apiPool) {
    return {
      accountId,
      poolId: typeof apiPool.id === 'string' ? apiPool.id : null,
      poolState: poolStateOf(apiPool, { now }),
      inferred: false,
    }
  }

  // 5. 有账户但没有可归的池：归属不可判定。
  //    `accountId` 仍然给出——账户是确定的，只有池不确定。
  return {
    accountId,
    poolId: null,
    poolState: null,
    inferred: true,
    by: 'R-6/pool-order',
  }
}

/** 池是否覆盖该模型。 */
function coversModel(pool, model) {
  const covers = pool?.covers
  if (!Array.isArray(covers) || covers.length === 0) return false
  if (covers.includes('*')) return true
  return typeof model === 'string' && covers.includes(model)
}

/**
 * 是否是 API（按量计费）池。
 *
 * 判定分两步：先看显式 `kind`，再看「没有 `covers` 也没有 `periodEnd`」
 * 这个形态特征——订阅池按定义有到期日与覆盖范围，两者都没有的池
 * 只能是按量计费的。
 */
function isApiPool(pool) {
  if (typeof pool?.kind === 'string' && API_POOL_KINDS.has(pool.kind)) return true
  const hasCovers = Array.isArray(pool?.covers) && pool.covers.length > 0
  const hasPeriod = pool?.periodEnd != null && pool.periodEnd !== ''
  return !hasCovers && !hasPeriod
}

/**
 * 把归属结果并入行的 `provenance`。
 *
 * 只在 `inferred` 为真时写标注——这是 AC-DATA-04 的判据，
 * 也是 AC-DATA-12「全部字段可信时不写 provenance」的要求。
 *
 * @param {object} provenance 现有 provenance（可能为 undefined）
 * @param {{inferred: boolean, by?: string}} attribution
 * @returns {object|undefined}
 */
export function withPoolProvenance(provenance, attribution) {
  if (!attribution?.inferred) return provenance
  return {
    ...(provenance ?? {}),
    poolId: { from: 'inferred', by: attribution.by ?? 'R-6/pool-order' },
  }
}
