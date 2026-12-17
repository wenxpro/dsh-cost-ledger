/**
 * 重灌代价（cache re-warm cost）与切换经济性。
 *
 * 切换模型会让前缀缓存失效：本该按 `cacheRead` 计的 token 被重新按
 * `input` 计。多付的金额就是重灌代价。
 *
 * ## 为什么它必须参与路由决策
 *
 * R-4 原先的保护是「只在新会话切」，理由是「新会话第一轮还没有上下文，
 * 此时切模型零成本」。**这个前提是错的**（2026-12-13 真机取证）：
 * 前缀缓存在**同一回合内的第一个请求**就已建立，而 `turn-stopping`
 * 永远发生在至少一次请求之后——所以「零成本窗口」根本不存在。
 * 实测 `session-<redacted>`：turn 1 有 4 个请求、`cacheRead` 涨到 25,344，
 * `model/selection` 早于第一次 `turn/end` **3 毫秒**。
 *
 * 而把判据改成「已发出过带 usage 的请求」会让每个会话在 turn 1 就被
 * 标成已开始 → 永远不切，收益归零。**时间窗口这条路走不通。**
 *
 * 真正的问题是经济性的：这次切换还值不值。
 *
 *   重灌代价   = 缓存规模 × (目标 input 价 − 当前 cacheRead 价)
 *   单请求节省 = 同一批 token 按当前路线算 − 按目标路线算
 *   切换划算   ⇔ 单请求节省 × 预期剩余请求数 > 重灌代价
 *
 * 实测（当前 deepseek-flash → 目标 hy4-flash，单请求平均节省 1,290 micro）：
 *   缓存  5,000 token → 重灌   320 micro → 回本 0.2 个请求
 *   缓存 25,000 token → 重灌 1,600 micro → 回本 1.2 个请求
 *   缓存 50,000 token → 重灌 3,200 micro → 回本 2.5 个请求
 *
 * 所以「长会话不切」对这一对路线是**过度保守**——它拦掉的是本来能赚钱的
 * 切换。换一对价差小的路线结论可能相反，这正是必须按路线对算的原因。
 *
 * ## 三个必须做对的地方
 *
 *   1. **减项是当前路线的 cacheRead 价，不是目标的。** 不切换时那些 token
 *      按**当前**路线的 cacheRead 计；切换后按**目标**路线的 input 计。
 *      写成减目标的 cacheRead 会高估——实测高估 4.7%（1,698 vs 1,622）。
 *   2. **只算 token 部分。** 平台费（`external`）与走哪条路线无关，
 *      切换前后相互抵消——与 `ledger/shadow.js` 同一口径。
 *   3. **缺失就是 null，不是 0。** 算不出时不编造（R-6）。
 *
 * 纯函数，不碰宿主。
 */

/** P-20：主动切换的回收窗口——预期这个会话还会发多少个请求。 */
export const DEFAULT_SWITCH_HORIZON = 4

/**
 * 用量是否可用：每个键都必须是**有限非负数**。
 *
 * 三类必须拒绝的输入（verifier 实测都会静默出错）：
 *   - `NaN` / `Infinity`：`typeof NaN === 'number'` 会绕过朴素类型检查，
 *     于是经济性返回 `ok:true` 而数值是 NaN——「算不出」被报成「算过了，不划算」。
 *   - 字符串（`'25344'`）：typeof 检查把它当成「没有缓存」，重灌代价静默为 0，
 *     **闸门会以为切换免费而直接放行**。
 *   - 负数：会让 `reWarmMicro` 被负数抵减，报表少报重灌量且不留痕。
 */
function usableTokens(tokens) {
  if (tokens == null || typeof tokens !== 'object') return false
  for (const n of Object.values(tokens)) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return false
  }
  return true
}

/**
 * 一批 token 按给定单价算出的金额（micro）。
 *
 * 单价单位是 USD / 1M tokens，所以 `micro = Σ tokens × rate`
 * （实测与账本 `cost.micro` 误差 < 1 micro）。
 *
 * @param {object} tokens `usage.tokens`
 * @param {object} effective `pricing.effective` 形状（`{ tokens: {...} }`）
 * @returns {number|null} 缺单价时返回 `null`，不按 0 计
 */
export function priceTokens(tokens, effective) {
  if (!usableTokens(tokens)) return null
  const rates = effective?.tokens
  if (rates == null) return null
  // 图片输出是 `output` 的替代（先按 imageOutput 计，剩余才按 output），
  // 而用量里没有这个拆分——算不出就如实返回 null，不猜一个比例。
  if (rates.imageOutput != null) return null

  const t = tokens ?? {}
  let sum = 0
  // **按 token 键遍历，不是按单价键。** `effective` 只记录「参与结算的键」
  // （`applicationOf` 的设计：行体积与「该行实际用了哪些价」成正比），所以
  // 某个 token 量大、但那份 `effective` 里没这个键时，按单价键遍历会把它
  // **静默漏掉**。真机上就踩到了：seq 72 那行 `cacheRead=0`，它的
  // `effective` 因此没有 cacheRead 单价，用它给切换前的 25,344 个
  // cacheRead token 计价会少算 76 micro——一个看起来合理的错数。
  for (const [key, n] of Object.entries(t)) {
    if (typeof n !== 'number' || n === 0) continue
    const rate = rates[key]
    // 有量没价：算不出。不按 0 计——那会让「省了多少」虚高。
    if (typeof rate !== 'number') return null
    sum += n * rate
  }
  return sum
}

/**
 * 重灌代价：切换后本该命中缓存的 token 被重新按 input 计，多付多少。
 *
 * @param {object} tokens 当前已热的缓存规模（取 `cacheRead`）
 * @param {object} targetEffective **目标**路线的 `pricing.effective`
 * @param {object} currentEffective **当前**路线的 `pricing.effective`
 * @returns {number|null}
 */
export function reWarmCostOf(tokens, targetEffective, currentEffective) {
  // 用量不可用时返回 null，**不是 0**——「算不出」与「切换免费」必须可区分，
  // 否则闸门会在该拒绝时放行。实测字符串 cacheRead 会让旧的
  // `typeof cached !== 'number' → return 0` 分支把代价静默记成 0。
  if (!usableTokens(tokens)) return null

  const cached = tokens.cacheRead ?? 0
  if (cached === 0) return 0

  const targetInput = targetEffective?.tokens?.input
  if (typeof targetInput !== 'number') return null

  const currentCacheRead = currentEffective?.tokens?.cacheRead
  // 当前路线没有 cacheRead 价：它压根不缓存，所以「不打碎缓存」这个
  // 反事实不成立——没有可省的重灌，返回 0 而不是 null。
  if (currentCacheRead == null) return 0
  if (typeof currentCacheRead !== 'number') return null

  // 重新计费的 token 按目标路线的 input 计；**但目标若对 cacheWrite 计价，
  // 那些 token 也可能被按 cacheWrite 计**（官方价表里 commandcode 有 26 个、
  // opencode-go 有 9 个模型 cacheWrite > 0）。实测 hy4-flash 走的是 input，
  // 无法从数据判定该用哪个——**取两者较大值**：宁可高估重灌（少切），
  // 不可低估（错切）。当前路线对 deepseek cacheWrite=0，恰好无差。
  const targetCacheWrite = targetEffective?.tokens?.cacheWrite
  const rebillRate = typeof targetCacheWrite === 'number'
    ? Math.max(targetInput, targetCacheWrite)
    : targetInput

  const diff = rebillRate - currentCacheRead
  // 异常价表（重计价比 cacheRead 还便宜）不编造负代价。
  return diff <= 0 ? 0 : cached * diff
}

/**
 * 一次切换的经济性。
 *
 * @param {object} input
 * @param {object} input.tokens 刚完成的那个请求的 `usage.tokens`
 * @param {object} input.currentEffective 当前路线的生效单价
 * @param {object} input.targetEffective 目标路线的生效单价
 * @param {number} [input.horizon] 预期还会发多少个请求（P-20）
 * @returns {{ok: true, reWarmCost: number, savingPerRequest: number,
 *   expectedSaving: number, horizon: number, worthIt: boolean,
 *   breakEvenRequests: number|null} | {ok: false, code: string}}
 */
export function switchEconomics({
  tokens, currentEffective, targetEffective, horizon = DEFAULT_SWITCH_HORIZON,
}) {
  // 用量缺失/不可用一律 ok:false——不能把「没数据」报成「不划算」。
  if (!usableTokens(tokens)) return { ok: false, code: 'NO_USABLE_TOKENS' }

  const reWarmCost = reWarmCostOf(tokens, targetEffective, currentEffective)
  if (reWarmCost == null) return { ok: false, code: 'REWARM_UNPRICED' }

  const now = priceTokens(tokens, currentEffective)
  const then = priceTokens(tokens, targetEffective)
  if (now == null || then == null) return { ok: false, code: 'SAVING_UNPRICED' }

  const savingPerRequest = now - then
  const n = Number.isFinite(horizon) && horizon > 0 ? horizon : DEFAULT_SWITCH_HORIZON
  const expectedSaving = savingPerRequest * n

  return {
    ok: true,
    reWarmCost,
    savingPerRequest,
    expectedSaving,
    horizon: n,
    // 相等时偏保守：不切。切了也只是打平，却白付一次缓存失效。
    worthIt: expectedSaving > reWarmCost,
    // 回本所需的请求数——给面板与诊断看，不是判据。
    // 节省为负（切过去更贵）时无意义，留 null。
    breakEvenRequests: savingPerRequest > 0 ? reWarmCost / savingPerRequest : null,
  }
}

/**
 * 路线键：provider + model 才唯一确定一条路线。
 *
 * **落盘行有 `route`；内存行没有**——`rememberRows` 存的是 `enrichWithPricing`
 * 的结果，形状是 `{provider, model, usage, pricing, cost, …}`。只认 `route`
 * 的话，dryRun / domain 没开时的内存退路上所有路线变化都会被跳过，
 * `switches` 恒为 0——与「算不出」不可区分，报表会静默说谎。
 */
function routeKeyOf(entry) {
  const r = entry?.route
  const provider = r?.provider ?? entry?.provider
  const model = r?.model ?? entry?.model
  if (typeof provider !== 'string') return null
  return `${provider}::${model ?? '?'}`
}

/**
 * 扫一批账本行，找出路线变化点并累计重灌代价。
 *
 * 报表侧用。判据只能来自行内固化的 `pricing.effective`（写入时定稿），
 * 不查最新快照——与 `settle()` 的 R-6 同一理由。
 *
 * @param {object[]} entries 账本行
 * @param {{isPluginSwitch?: (prev: object, next: object) => boolean}} [opts]
 *   判定这次路线变化是否由插件造成。**缺省时全部计入，那会高估**：
 *   真机上 `session-<redacted>` 的 seq 719 那次变化是宿主侧手动切回
 *   （诊断与审计在该时刻都没有 `route-switch`），不是插件干的。
 * **不出回本周期**：它需要「切换前的用量按目标路线算」，而路线变化点的
 * 两行费率集天然不匹配——`next.pricing.effective` 只含**那一行实际用到**的
 * 键（seq 72 那行 `cacheRead=0`，所以没有 cacheRead 单价），用它给切换前的
 * 用量计价会静默少算。回本周期由决策侧算（两侧费率都来自同一份 usage 的
 * `settle()`），不在报表里硬凑。
 *
 * @returns {{reWarmMicro: number, switches: number, unattributed: number,
 *   unpriced: number, duplicateSeq: number}}
 */
export function reWarmReport(entries, { isPluginSwitch } = {}) {
  const bySession = new Map()
  for (const e of entries ?? []) {
    const sid = String(e?.sessionId ?? '')
    if (sid === '') continue
    if (!bySession.has(sid)) bySession.set(sid, [])
    bySession.get(sid).push(e)
  }

  let reWarmMicro = 0
  let switches = 0
  let unattributed = 0
  let unpriced = 0
  let duplicateSeq = 0

  for (const rows of bySession.values()) {
    // `seq` 不保证连续（真机上 62 行跨 seq 23..1316），但顺序可靠。
    rows.sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))

    // 同 (sessionId, seq) 重复时只认第一条：否则 backfill/重放或分桶重写
    // 造成的重复行会被当成「路线变化」，计入一笔幻影重灌。
    const seenSeq = new Set()
    const unique = []
    for (const r of rows) {
      const k = r?.seq
      if (seenSeq.has(k)) { duplicateSeq += 1; continue }
      seenSeq.add(k)
      unique.push(r)
    }

    for (let i = 1; i < unique.length; i++) {
      const prev = unique[i - 1]
      const next = unique[i]
      if (routeKeyOf(prev) === routeKeyOf(next)) continue
      if (routeKeyOf(prev) == null || routeKeyOf(next) == null) continue

      if (typeof isPluginSwitch === 'function' && !isPluginSwitch(prev, next)) {
        unattributed += 1
        continue
      }

      // 只需要两个单价：目标的 input 与当前的 cacheRead——两者在路线变化点
      // 几乎总是齐的（切换后第一行必然有 input，切换前一行必然有 cacheRead）。
      const cost = reWarmCostOf(
        prev?.usage?.tokens,
        next?.pricing?.effective,
        prev?.pricing?.effective,
      )
      if (cost == null) { unpriced += 1; continue }

      reWarmMicro += cost
      switches += 1
    }
  }

  return { reWarmMicro, switches, unattributed, unpriced, duplicateSeq }
}
