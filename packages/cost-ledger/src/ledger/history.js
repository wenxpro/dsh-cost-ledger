/**
 * 长期复盘聚合（M3 / ADR-0016、ADR-0017）。
 *
 * 纯函数：把一段日期窗口内的账本行按日、角色、时段、候选、来源、基准分组，
 * 并生成面板图表所需的按单位序列。
 *
 * 四条口径：
 *   1. **金额只统计 `costStatistics` 为真的行**（R-6a），和面板一致；
 *   2. **基准分组**：每行的 `baseline`（写入时定稿）决定它属于哪组；旧行缺失归
 *      「unknown」，不混入任何基准组的节省结论；
 *   3. **样本量**：只有配对的 `shadowCost` 行数 ≥ minSamples 才认为该基准组
 *      样本充足，否则明确标 `sampleSufficient: false`，不给「最优」结论；
 *   4. **图表**：实际线取该单位全部可信行的实际花费；基准线取同单位可信配对行
 *      记录的 shadowCost（逐日汇总），有配对行就画双线，不按基准组拆线。按基准
 *      分组的统计与样本阈值仍用于 `baselines` 明细与节省结论。不同单位不混画。
 */

import { localDateOf } from './write.js'
import { capabilities, costByGroup, shadowSavings, sumMoney } from './capabilities.js'

export const HISTORY_DAYS = 30
export const HISTORY_MIN_SAMPLES = 30
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** 行所属的基准分组键：候选 id 优先，其次 provider/model，缺失归 unknown。 */
export function baselineKeyOf(entry) {
  const b = entry?.baseline
  if (b == null || typeof b !== 'object'
    || typeof b.provider !== 'string' || b.provider === ''
    || typeof b.model !== 'string' || b.model === '') return 'unknown'
  if (typeof b.candidateId === 'string' && b.candidateId !== '') return `candidate:${b.candidateId}`
  return `route:${b.provider}::${b.model}`
}

function originKind(entry) {
  if (entry?.origin === 'subagent') return 'subagent'
  if (Number.isSafeInteger(entry?.delegationDepth)) {
    return entry.delegationDepth > 0 ? 'subagent' : 'main'
  }
  return 'unknown'
}

/** 按本地日取行的日期；localDate 非法时按 ts + 时区现算。 */
function dateOf(entry, timeZone) {
  const local = entry?.localDate
  if (typeof local === 'string' && DATE_RE.test(local)) return local
  return localDateOf(entry?.ts, timeZone)
}

/** 在 `YYYY-MM-DD` 上加减天数；用 UTC 正午避免夏令时把日期推偏。 */
function shiftDate(date, delta) {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + delta, 12)).toISOString().slice(0, 10)
}

/** 同单位、可信的实际/影子成本对。 */
function isPaired(entry) {
  if (!capabilities(entry).costStatistics) return false
  if (!capabilities(entry).shadowComparison) return false
  const cost = entry?.cost
  const shadow = entry?.shadowCost
  return cost != null && shadow != null
    && typeof cost.micro === 'number'
    && typeof shadow.micro === 'number'
    && cost.unit === shadow.unit
}

function summarizeRows(rows) {
  const trusted = rows.filter((e) => capabilities(e).costStatistics)
  const pairedRows = trusted.filter(isPaired)
  const money = sumMoney(trusted)
  const pairedMoney = sumMoney(pairedRows)
  const savings = shadowSavings(pairedRows)
  return {
    rows: rows.length,
    priced: trusted.length,
    actual: money.cost,
    // 基准金额只含配对行，避免把未配对的实际成本拿去和影子成本做差。
    shadow: pairedMoney.shadowCost,
    pairedActual: pairedMoney.cost,
    savings: savings.byUnit,
    paired: pairedRows.length,
    unpaired: trusted.length - pairedRows.length,
  }
}

/** 4 段左右的 nice y 轴；返回整数微单位，避免图表上出现 0.30000000000000004。 */
function niceScale(max) {
  if (!Number.isFinite(max) || max <= 0) return { maxMicro: 0, stepMicro: 0 }
  const raw = max / 4
  const mag = 10 ** Math.floor(Math.log10(raw))
  const norm = raw / mag
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag
  const top = Math.ceil(max / step) * step
  return { maxMicro: Math.round(top), stepMicro: Math.max(1, Math.round(step)) }
}

/** 按日聚合一组行；只返回有数据的日期，缺日期自然断开（不补 0）。 */
function pointsOf(entries, dates, timeZone, pick) {
  const byDate = new Map()
  for (const entry of entries) {
    const date = dateOf(entry, timeZone)
    if (date == null) continue
    const slot = byDate.get(date) ?? { micro: 0, rows: 0 }
    slot.micro += pick(entry)
    slot.rows += 1
    byDate.set(date, slot)
  }
  return dates
    .filter((date) => byDate.has(date))
    .map((date) => ({ date, ...byDate.get(date) }))
}

/**
 * 按记账单位生成图表。
 *
 * 实际线 = 该单位全部可信行的实际花费（真实账本数据）。
 * 基准线 = 账本里同单位、可信配对行的 `shadowCost`（逐日汇总；未配对行不补 0）。
 * 不按基准组拆线，也不使用标签/徽标提示口径；按基准分组的明细仍在 `baselines`。
 */
function buildCharts(rows, dates, timeZone, minSamples) {
  const trusted = rows.filter((entry) => (
    capabilities(entry).costStatistics
    && entry?.cost != null
    && typeof entry.cost.micro === 'number'
    && typeof entry.cost.unit === 'string'
  ))
  const units = [...new Set(trusted.map((entry) => entry.cost.unit))].sort()
  const charts = []

  for (const unit of units) {
    const list = trusted.filter((entry) => entry.cost.unit === unit)
    const allRows = list.length
    const allActualMicro = list.reduce((n, entry) => n + entry.cost.micro, 0)
    const unknownBaselineRows = list.filter((entry) => baselineKeyOf(entry) === 'unknown').length
    const knownBaselineRows = allRows - unknownBaselineRows
    const shadowRows = list.filter((entry) => (
      entry.shadowCost != null && typeof entry.shadowCost.micro === 'number'
    )).length
    const paired = list.filter(isPaired)

    const actualPoints = pointsOf(list, dates, timeZone, (entry) => entry.cost.micro)
    const baselinePoints = paired.length > 0
      ? pointsOf(paired, dates, timeZone, (entry) => entry.shadowCost.micro)
      : []
    const series = [{ kind: 'actual', points: actualPoints }]
    if (paired.length > 0) series.push({ kind: 'baseline', points: baselinePoints })

    const max = Math.max(0, ...series.flatMap((s) => s.points.map((point) => point.micro)))
    const scale = niceScale(max)
    const pairedActualMicro = paired.reduce((n, entry) => n + entry.cost.micro, 0)
    const baselineMicro = paired.length > 0
      ? paired.reduce((n, entry) => n + entry.shadowCost.micro, 0)
      : null
    const baseline = paired.length > 0
      ? { key: 'shadow', pairedRows: paired.length }
      : null
    const coverage = {
      rows: allRows,
      pairedRows: paired.length,
      unknownBaselineRows,
      knownBaselineRows,
      shadowRows,
      daysWithData: actualPoints.length,
    }
    const totals = {
      actualMicro: allActualMicro,
      baselineMicro,
      pairedActualMicro: paired.length > 0 ? pairedActualMicro : null,
      rows: allRows,
      allActualMicro,
      allRows,
    }

    charts.push({
      unit,
      dates,
      yMaxMicro: scale.maxMicro,
      yStepMicro: scale.stepMicro,
      series,
      baseline,
      coverage,
      totals,
      otherBaselines: 0,
      minSamples,
    })
  }

  // 图内行数多的单位优先；客户端最多画 2 张。
  charts.sort((a, b) => b.totals.rows - a.totals.rows || a.unit.localeCompare(b.unit))
  return charts
}

/**
 * @param {object[]} entries 账本行（可含窗口外历史行）
 * @param {object} [opts]
 * @param {number} [opts.now] 当前毫秒时间
 * @param {string} [opts.timeZone] IANA 时区（本地日按它算）
 * @param {number} [opts.days] 回看天数（30 个本地自然日，含今天）
 * @param {number} [opts.minSamples] 基准组节省结论的最小配对样本数
 */
export function historyReport(entries = [], {
  now = Date.now(),
  timeZone = 'UTC',
  days = HISTORY_DAYS,
  minSamples = HISTORY_MIN_SAMPLES,
} = {}) {
  const span = Number.isSafeInteger(days) && days > 0 ? days : HISTORY_DAYS
  const minimum = Number.isSafeInteger(minSamples) && minSamples > 0 ? minSamples : HISTORY_MIN_SAMPLES
  const toDate = localDateOf(now, timeZone) ?? localDateOf(Date.now(), timeZone) ?? '1970-01-01'
  const fromDate = shiftDate(toDate, -(span - 1))
  const dates = Array.from({ length: span }, (_, i) => shiftDate(fromDate, i))

  const rows = (entries ?? []).filter((entry) => {
    const date = dateOf(entry, timeZone)
    return date != null && date >= fromDate && date <= toDate
  })

  const totals = summarizeRows(rows)

  // 按本地日分组（用行内定稿的 localDate；缺失时现场按 ts + timeZone 算）。
  const dayGroups = new Map()
  for (const entry of rows) {
    const date = dateOf(entry, timeZone)
    if (date == null) continue
    if (!dayGroups.has(date)) dayGroups.set(date, [])
    dayGroups.get(date).push(entry)
  }
  const byDay = [...dayGroups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, list]) => {
      const s = summarizeRows(list)
      return { date, rows: s.rows, priced: s.priced, actual: s.actual }
    })

  // 基准分组：跨基准不合并节省结论，缺失基准归 unknown。
  const baselineGroups = new Map()
  for (const entry of rows) {
    const key = baselineKeyOf(entry)
    if (!baselineGroups.has(key)) baselineGroups.set(key, [])
    baselineGroups.get(key).push(entry)
  }
  const baselines = [...baselineGroups.entries()].map(([key, list]) => {
    const s = summarizeRows(list)
    const known = key !== 'unknown'
    const sample = list.find((e) => baselineKeyOf(e) === key)?.baseline ?? null
    return {
      key,
      provider: known && typeof sample?.provider === 'string' ? sample.provider : null,
      model: known && typeof sample?.model === 'string' ? sample.model : null,
      candidateId: known && typeof sample?.candidateId === 'string' ? sample.candidateId : null,
      rows: s.rows,
      priced: s.priced,
      actual: s.actual,
      pairedActual: known ? s.pairedActual : {},
      shadow: known ? s.shadow : {},
      savings: known ? s.savings : {},
      paired: known ? s.paired : 0,
      unpaired: known ? s.unpaired : 0,
      comparable: known,
      sampleSufficient: known && s.paired >= minimum,
    }
  }).sort((a, b) => {
    // 已知基准按配对行数降序，unknown 最后
    if (a.comparable !== b.comparable) return a.comparable ? -1 : 1
    return b.paired - a.paired || a.key.localeCompare(b.key)
  })

  return {
    days: span,
    minSamples: minimum,
    fromDate,
    toDate,
    totals,
    baselines,
    byDay,
    byRole: costByGroup(rows, (e) => e?.role ?? 'unknown'),
    byWindow: costByGroup(rows, (e) => e?.window ?? 'unknown'),
    byCandidate: costByGroup(rows, (e) => e?.candidateId ?? 'unknown'),
    byOrigin: costByGroup(rows, originKind),
    byPool: costByGroup(rows, (e) => e?.poolId ?? 'unknown'),
    bySource: costByGroup(rows, (e) => e?.routeSource ?? 'unknown'),
    charts: buildCharts(rows, dates, timeZone, minimum),
  }
}
