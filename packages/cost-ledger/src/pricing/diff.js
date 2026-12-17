/**
 * 刷新差异报告：抓取结果与上一版快照比，到底变了什么（R-7）。
 *
 * 为什么单独抽出来：只报「成功 / 失败」回答不了运维真正问的问题——
 * 「订阅商是不是加了新模型？」「哪个模型悄悄涨价了？」
 * 「上次那批被拒的是哪几个，为什么？」
 *
 * 四个分类互斥且完备：
 *   added    上一版没有的模型
 *   changed  两边都有、但单价不同的模型
 *   same     两边都有且单价相同
 *   rejected 本次未通过校验的（无法采纳）
 *
 * 互斥性很重要：一个模型不能同时出现在 `changed` 和 `same` 里，
 * 否则「变了几个」这个数字就没法用。
 *
 * 纯函数，不做 IO。
 */

/**
 * `RateTable.tokens` 里参与比较的键。
 *
 * 只比这几个：`external`（按次/按页）与 `imageOutput` 的变化同样重要，
 * 但它们不在 token 维度上，比较逻辑要分开写——见 `diffRates`。
 */
const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite']

/**
 * 比较两套单价，返回变化明细。
 *
 * **精度**：单价是小数，`0.1 + 0.2 !== 0.3` 这类浮点噪声会让「未变」被误判成
 * 「变了」。用相对容差而不是严格相等——价源给的是有限位小数，
 * 差异小于 1e-9 视为没变。
 *
 * @param {Record<string, number>} [before]
 * @param {Record<string, number>} [after]
 * @returns {{ field: string, before: number|null, after: number|null, ratio: number|null }[]}
 */
export function diffRates(before, after) {
  const out = []
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])

  for (const key of [...keys].sort()) {
    const b = before?.[key]
    const a = after?.[key]
    if (!isFiniteNumber(b) && !isFiniteNumber(a)) continue
    if (sameNumber(b, a)) continue

    // 比值只在两边都为正时才有意义；其余（0↔非0、缺失→有值）给 null。
    const ratio = isPositive(b) && isPositive(a) ? Math.max(a / b, b / a) : null
    out.push({
      field: key,
      before: isFiniteNumber(b) ? b : null,
      after: isFiniteNumber(a) ? a : null,
      ratio,
    })
  }
  return out
}

/**
 * 生成差异报告。
 *
 * @param {object} input
 * @param {string} input.provider
 * @param {object} [input.previous] 上一版快照（`PriceSnapshot`）
 * @param {object[]} [input.rules] 本次通过校验、准备入库的规则
 * @param {object[]} [input.rejected] 本次被拒的模型 `[{model, code, detail}]`
 * @returns {{
 *   provider: string,
 *   added: {model: string, rates: object}[],
 *   changed: {model: string, changes: object[]}[],
 *   same: string[],
 *   rejected: object[],
 *   counts: {added:number, changed:number, same:number, rejected:number},
 *   hasChanges: boolean,
 * }}
 */
export function diffAgainstPrevious({ provider, previous, rules = [], rejected = [] } = {}) {
  const beforeByModel = ratesByModel(previous)
  const afterByModel = ratesByModel({ rules })

  const added = []
  const changed = []
  const same = []

  for (const [model, afterRates] of afterByModel) {
    if (!beforeByModel.has(model)) {
      added.push({ model, rates: afterRates })
      continue
    }
    const changes = diffRates(beforeByModel.get(model), afterRates)
    if (changes.length > 0) changed.push({ model, changes })
    else same.push(model)
  }

  const counts = {
    added: added.length,
    changed: changed.length,
    same: same.length,
    rejected: rejected.length,
  }

  return {
    provider,
    added: added.sort((a, b) => a.model.localeCompare(b.model)),
    changed: changed.sort((a, b) => a.model.localeCompare(b.model)),
    same: same.sort(),
    rejected: [...rejected],
    counts,
    // 「有变化」不含被拒：被拒的没有采纳，不算变了。
    hasChanges: counts.added > 0 || counts.changed > 0,
  }
}

/**
 * 把报告压成一行可读文本，供 `/ledger refresh` 直接展示。
 *
 * 没有变化时明确说「未变」，而不是什么都不说——那会被读成「不知道」。
 */
export function formatDiff(report) {
  const { counts } = report
  const parts = []
  if (counts.added > 0) parts.push(`新增 ${counts.added}`)
  if (counts.changed > 0) parts.push(`变动 ${counts.changed}`)
  parts.push(`未变 ${counts.same}`)
  if (counts.rejected > 0) parts.push(`被拒 ${counts.rejected}`)
  return `${report.provider}：${parts.join(' / ')}`
}

/**
 * 把报告展开成多行细节：只列有变化的模型，`same` 不逐条列。
 *
 * `same` 逐条列会把输出淹没——28 个没变的模型对一个真实问题毫无帮助。
 */
export function formatDiffDetail(report, { limit = 10 } = {}) {
  const lines = [formatDiff(report)]

  for (const { model, rates } of report.added.slice(0, limit)) {
    lines.push(`  + ${model}  input=${rates.input} output=${rates.output}`)
  }
  if (report.added.length > limit) lines.push(`  + …还有 ${report.added.length - limit} 个新增`)

  for (const { model, changes } of report.changed.slice(0, limit)) {
    const desc = changes.map((c) => {
      const arrow = `${c.before ?? '—'} → ${c.after ?? '—'}`
      return c.ratio != null ? `${c.field} ${arrow}（${c.ratio.toFixed(1)}×）` : `${c.field} ${arrow}`
    }).join('，')
    lines.push(`  ~ ${model}  ${desc}`)
  }
  if (report.changed.length > limit) lines.push(`  ~ …还有 ${report.changed.length - limit} 个变动`)

  for (const r of report.rejected.slice(0, limit)) {
    lines.push(`  x ${r.model}  ${r.code}：${r.detail}`)
  }
  if (report.rejected.length > limit) lines.push(`  x …还有 ${report.rejected.length - limit} 个被拒`)

  return lines.join('\n')
}

/**
 * 只格式化被拒清单。用于「整份拒绝」的失败路径——
 * 那里没有任何 added/changed，套用 `formatDiffDetail` 会输出无意义的「未变 0」。
 *
 * @param {object[]} rejected `[{model, code, detail}]`
 */
export function formatRejected(rejected, { limit = 10 } = {}) {
  const list = rejected ?? []
  if (list.length === 0) return ''
  const lines = [`被拒 ${list.length} 个模型：`]
  for (const r of list.slice(0, limit)) {
    lines.push(`  x ${r.model}  ${r.code}：${r.detail}`)
  }
  if (list.length > limit) lines.push(`  x …还有 ${list.length - limit} 个`)
  return lines.join('\n')
}

/* ── 内部 ─────────────────────────────────────────────── */

/** 快照的规则 → `Map<model, tokens>`；一个模型可能命中多条规则，取第一条。 */
function ratesByModel(source) {
  const out = new Map()
  for (const rule of source?.rules ?? []) {
    const rates = rule?.rates?.tokens
    if (rates == null) continue
    for (const model of rule?.when?.model ?? []) {
      // 分段规则会让同一模型出现多次；`diffAgainstPrevious` 只比较基础档，
      // 因此先到先得（`rulesFromCost` 把基础档排在前面）。
      if (!out.has(model)) out.set(model, rates)
    }
  }
  return out
}

const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v)
const isPositive = (v) => isFiniteNumber(v) && v > 0

/** 相对容差比较：价源是有限位小数，1e-9 以下的差异是浮点噪声。 */
function sameNumber(a, b) {
  if (!isFiniteNumber(a) || !isFiniteNumber(b)) return a === b
  if (a === b) return true
  const scale = Math.max(Math.abs(a), Math.abs(b))
  return Math.abs(a - b) <= scale * 1e-9
}

/** 供测试与文档引用：参与比较的 token 维度。 */
export { TOKEN_KEYS }
