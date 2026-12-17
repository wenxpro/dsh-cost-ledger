/**
 * 结算：把一次计价的结果固化成账本行。
 *
 * 核心不变量（R-6「写入时定稿」，AC-DATA-02）：
 *   `pricing` 与 `cost` 在写入时确定，之后不随快照更新而改变。
 *   价格表更新只影响之后的请求；历史行仍可用 `pricing` 里的
 *   `rates` / `modifiers` / `effective` 还原当时的算法。
 *
 * 因此本模块**不做**任何「按当前价重算」的动作。要重算对账，
 * 走 `replay()`：它用行内固化的 `pricing` 复原结算上下文，
 * 而不是去查最新快照。
 */

import { priceOf, exactPriceOf, contextOf } from '../pricing/engine.js'

/**
 * 从计价引擎的结果构造 `pricing` 字段。
 *
 * 只记录**参与结算的键**（`effective` 来自 `priceOf`，已按此过滤），
 * 不复制整张价目表——行体积与「该行实际用了哪些价」成正比。
 *
 * `effective` 是「单价 × 生效倍率链」的结果，配合 `modifiers` 即可
 * 反推原始单价，因此 `rates` 留空（schema 允许 null）。
 */
export function applicationOf(priceResult, { snapshotRef } = {}) {
  if (!priceResult?.ok) return null
  const ref = snapshotRef
    ? { accountId: snapshotRef.accountId, provider: snapshotRef.provider, id: snapshotRef.id }
    : null
  return {
    snapshotRef: ref,
    // 多条规则同时命中时只放得下首条；完整列表在 `modifiers` 的 rule 字段里可追。
    ruleId: priceResult.rules?.[0] ?? null,
    rates: null,
    modifiers: priceResult.modifiers ?? [],
    effective: priceResult.effective ?? null,
  }
}

/**
 * 结算一行：算价 + 固化留痕。
 *
 * 返回 `{ ok: true, cost, pricing }` 或引擎的失败对象。
 * 失败时**不**构造替代金额——静默按 0 计会让覆盖率虚高（R-6）。
 */
export function settle({ snapshot, model, usage, ctx: extraCtx = {}, unit = 'usd', snapshotRef }) {
  const ctx = contextOf({ model, usage, ...extraCtx })
  const priced = priceOf(snapshot, ctx, usage)

  if (!priced.ok) {
    return {
      ok: false,
      code: priced.code,
      detail: priced.detail,
      pricing: null,
      cost: null,
    }
  }

  // `usd` 记账单位下 asUsdMicro 与 micro 等值；否则由调用方给出换算。
  // 缺它是 `capabilities().crossPoolTotal` 恒为 false 的直接原因。
  const cost = unit === 'usd'
    ? { unit, micro: priced.micro, asUsdMicro: priced.micro }
    : { unit, micro: priced.micro }

  return {
    ok: true,
    cost,
    pricing: applicationOf(priced, { snapshotRef }),
    rules: priced.rules,
  }
}

/**
 * 用行内固化的 `pricing` 重算金额（对账用）。
 *
 * **不查最新快照**——这是 AC-DATA-02 的关键：重放必须只依赖行本身。
 * 若 `pricing.effective` 缺失（旧行或计价失败的行），无法重算，
 * 返回 `PRICING_NOT_EXACT` 而不是回退到当前价。
 *
 * `effective` 已经是「单价 × 倍率链」的结果，所以重放时把它当单价直接用，
 * 不再叠加 `modifiers`——否则会乘两遍。
 *
 * 返回 `{ numerator, denominator, micro }`，与 `exactPriceOf` 同形。
 */
export function replay(entry) {
  const pricing = entry?.pricing
  if (!pricing || !pricing.effective) {
    return {
      ok: false,
      code: 'PRICING_NOT_EXACT',
      detail: 'pricing.effective is missing; cannot recompute from the row alone',
    }
  }

  const effective = pricing.effective
  const rates = { tokens: {}, external: {} }
  for (const [k, v] of Object.entries(effective.tokens ?? {})) rates.tokens[k] = v
  for (const [k, v] of Object.entries(effective.external ?? {})) rates.external[k] = v

  const snapshot = {
    rules: [{
      id: pricing.ruleId ?? 'replay',
      rates,
    }],
  }

  const usage = entry.usage
  const ctx = contextOf({ model: entry.route?.model, usage })
  const exact = exactPriceOf(snapshot, ctx, usage)

  if (!exact.ok) return exact
  return { ok: true, numerator: exact.numerator, denominator: exact.denominator, micro: exact.micro }
}
