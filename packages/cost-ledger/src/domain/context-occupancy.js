/**
 * 上下文占用的**展示**（不参与任何判定）。
 *
 * ## 为什么这里没有阈值
 *
 * 早先 R-11 用固定 32768 token 作 P-19 前缀缓存保护阈值，导致 1M 上下文的
 * 模型在 3.2% 时就永久禁止主动切换。改成按 `contextWindow` 的比例后仍然
 * 是「第二套阈值」——而上下文管理本就是宿主的职责：
 * `dsh-compaction-basic` 按 provider 自己的 `thresholdRatio`（默认 0.8）
 * 决定何时压缩，它比插件更清楚每个模型的实际容量与代价。
 *
 * 插件再设一个上限，无论选固定值还是比例，都会在某些模型上明显错配；
 * 更糟的是它与宿主的判断**互相不知道对方**，用户会遇到「插件说能切、
 * 宿主马上要压缩」这种自相矛盾的状态。
 *
 * 所以这里只做一件事：把宿主报告的数字算成百分比给人看。
 * 要不要新开窗口、要不要压缩，是用户和宿主的事。
 *
 * ## 数据来源
 *
 * `ctx.tokenMeter.contextPressure(session)` 返回 `pressureTokens`（最近一次
 * 请求的实际提示词大小）、`projectedTokens`（下一次请求的估算）、
 * `contextWindow`（模型容量，可能缺席）。优先用 `projectedTokens`，因为它
 * 反映的是**即将发生**的请求——那才是用户关心的。
 */

/**
 * 把原始占用数字整理成可展示的形状。
 *
 * 不设任何阈值，只判断「能不能算出百分比」。
 *
 * @param {{tokens?: number|null, contextWindow?: number|null}} input
 * @returns {{
 *   known: boolean,
 *   tokens: number | null,
 *   contextWindow: number | null,
 *   ratio: number | null,
 * }}
 */
export function occupancyOf({ tokens, contextWindow } = {}) {
  const hasTokens = typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0
  const hasWindow = typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0

  return {
    known: hasTokens && hasWindow,
    tokens: hasTokens ? tokens : null,
    contextWindow: hasWindow ? contextWindow : null,
    // 只算百分比，不给任何「够不够」的判断。
    ratio: hasTokens && hasWindow ? tokens / contextWindow : null,
  }
}

/**
 * 渲染成面板诊断分组的一行。
 *
 * 措辞取舍：
 *   - 容量未知时明说「容量未知」，不假装百分比；
 *   - 不出现「建议」「应该」这类词——这个模块只陈述事实，
 *     由用户自己决定要不要新开窗口。
 *
 * @param {ReturnType<typeof occupancyOf>} occ
 * @returns {string}
 */
const ZH_FALLBACK = {
  'diag.context': '上下文',
  'occ.unknown': '未知',
  'occ.noData': '无数据（宿主尚未报告用量）',
  'occ.noWindow': '{tokens}（容量未声明）',
  'occ.line': '{tokens} / {window}（{pct}%）',
}

function fallbackT(key, vars) {
  const template = ZH_FALLBACK[key] ?? key
  if (vars == null) return template
  return template.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m))
}

export function occupancyRow(occ, t) {
  const tr = typeof t === 'function' ? t : fallbackT
  const key = tr('diag.context')
  if (occ == null) return { key, value: tr('occ.unknown') }

  const fmt = (n) => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
    if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}K`
    return String(n)
  }

  if (occ.tokens == null) return { key, value: tr('occ.noData') }
  if (occ.contextWindow == null) {
    return { key, value: tr('occ.noWindow', { tokens: fmt(occ.tokens) }) }
  }

  const pct = (occ.ratio * 100).toFixed(0)
  return {
    key,
    value: tr('occ.line', {
      tokens: fmt(occ.tokens),
      window: fmt(occ.contextWindow),
      pct,
    }),
  }
}

export function renderOccupancy(occ, t) {
  const row = occupancyRow(occ, t)
  return `  ${row.key}    ${row.value}`
}
