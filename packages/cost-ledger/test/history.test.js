/**
 * 历史复盘聚合（M3 / ADR-0016）：按日/角色/时段/候选/来源分组，
 * 按基准分组给节省结论，基准未知不混算，样本不足明确标注。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  historyReport, baselineKeyOf, HISTORY_DAYS, HISTORY_MIN_SAMPLES,
} from '../src/ledger/history.js'

const NOW = Date.parse('2026-12-15T12:00:00Z')

function row({
  ts = '2026-12-15T10:00:00Z', role = 'execute', window = 'peak', candidateId = 'hy4',
  origin, delegationDepth, routeSource, unit = 'usd', actual = 100, shadow = null,
  baseline, costStatistics = true,
} = {}) {
  return {
    sessionId: 's', seq: 1, ts, localDate: ts.slice(0, 10),
    role, lane: 'recommended', window, route: { provider: 'cc', model: candidateId },
    ...(candidateId ? { candidateId } : {}),
    ...(origin ? { origin } : {}),
    ...(delegationDepth != null ? { delegationDepth } : {}),
    ...(routeSource ? { routeSource } : {}),
    cost: { unit, micro: actual, asUsdMicro: actual },
    shadowCost: shadow == null ? null : { unit, micro: shadow, asUsdMicro: shadow },
    ...(baseline ? { baseline } : {}),
    ...(costStatistics ? {} : { provenance: { cost: { from: 'estimated' } } }),
  }
}

test('历史：默认窗口 30 个自然日、最小样本 30；只统计窗口内的行', () => {
  assert.equal(HISTORY_DAYS, 30)
  assert.equal(HISTORY_MIN_SAMPLES, 30)
  const report = historyReport([
    row({ ts: '2026-12-15T10:00:00Z', actual: 100 }),
    row({ ts: '2026-12-01T10:00:00Z', actual: 200 }),
    row({ ts: '2026-11-16T10:00:00Z', actual: 300 }), // 窗口第一天
    row({ ts: '2026-11-15T23:59:59Z', actual: 900 }), // 窗口外
    row({ ts: '2026-10-01T10:00:00Z', actual: 900 }), // 窗口外
  ], { now: NOW, timeZone: 'UTC' })
  assert.equal(report.totals.rows, 3)
  assert.equal(report.fromDate, '2026-11-16')
  assert.equal(report.toDate, '2026-12-15')
  assert.deepEqual(report.byDay.map((d) => d.date), ['2026-11-16', '2026-12-01', '2026-12-15'])
  assert.equal(report.byDay[2].actual.usd, 100)
  assert.equal(report.charts.length, 1)
  assert.equal(report.charts[0].dates.length, 30)
  assert.equal(report.charts[0].dates[0], '2026-11-16')
  assert.equal(report.charts[0].dates.at(-1), '2026-12-15')
})

test('历史：按基准分组，基准未知不混入任何基准组的节省结论', () => {
  const base = { provider: 'cc', model: 'm-base', candidateId: 'base' }
  const other = { provider: 'cc', model: 'm-other' }
  const report = historyReport([
    row({ ts: '2026-12-15T10:00:00Z', actual: 80, shadow: 100, baseline: base }),
    row({ ts: '2026-12-14T10:00:00Z', actual: 160, shadow: 200, baseline: base }),
    row({ ts: '2026-12-15T10:00:00Z', actual: 90, shadow: 100, baseline: other }),
    row({ ts: '2026-12-15T10:00:00Z', actual: 300, shadow: 500 }), // 旧行无 baseline
  ], { now: NOW, timeZone: 'UTC', minSamples: 2 })

  const byKey = Object.fromEntries(report.baselines.map((b) => [b.key, b]))
  assert.equal(baselineKeyOf({ baseline: base }), 'candidate:base')
  assert.equal(baselineKeyOf({ baseline: other }), 'route:cc::m-other')
  assert.equal(baselineKeyOf({}), 'unknown')

  const g1 = byKey['candidate:base']
  assert.equal(g1.rows, 2)
  assert.equal(g1.paired, 2)
  assert.ok(Math.abs(g1.savings.usd.savingRatio - 0.2) < 1e-12)
  assert.equal(g1.sampleSufficient, true, '2 行达到测试阈值')
  assert.equal(g1.candidateId, 'base')

  const g2 = byKey['route:cc::m-other']
  assert.equal(g2.paired, 1)
  assert.equal(g2.sampleSufficient, false)
  assert.equal(g2.candidateId, null)

  const unknown = byKey.unknown
  assert.equal(unknown.comparable, false)
  assert.equal(unknown.paired, 0)
  assert.deepEqual(unknown.savings, {})
  assert.equal(unknown.actual.usd, 300)
})

test('历史：按角色/时段/候选/来源分组；不可信成本行不进金额统计', () => {
  const report = historyReport([
    row({ role: 'execute', window: 'peak', candidateId: 'hy4', routeSource: 'plugin', actual: 100 }),
    row({ role: 'design', window: 'offPeak', candidateId: 'ds', routeSource: 'host', actual: 50 }),
    row({ role: 'execute', window: 'peak', candidateId: 'hy4', routeSource: 'plugin', actual: 999, costStatistics: false }),
    row({ window: 'offPeak', candidateId: 'ds', origin: 'subagent', delegationDepth: 1, actual: 20 }),
    row({ window: 'offPeak', candidateId: 'ds', delegationDepth: 0, actual: 10 }),
  ], { now: NOW, timeZone: 'UTC' })

  assert.equal(report.totals.rows, 5)
  assert.equal(report.totals.priced, 4, '估算行不计入成本统计')
  assert.equal(report.byRole.execute.usd.rows, 3)
  assert.equal(report.byRole.execute.usd.actual, 130)
  assert.equal(report.byWindow.peak.usd.rows, 1)
  assert.equal(report.byWindow.peak.usd.actual, 100)
  assert.equal(report.byWindow.offPeak.usd.actual, 80)
  assert.equal(report.byCandidate.hy4.usd.actual, 100)
  assert.equal(report.bySource.plugin.usd.actual, 100)
  assert.equal(report.byOrigin.subagent.usd.rows, 1)
  assert.equal(report.byOrigin.main.usd.rows, 1)
  assert.equal(report.byOrigin.unknown.usd.rows, 2)
  assert.equal(report.byPool.unknown.usd.rows, 4)
})

test('历史：多单位分别聚合，不跨单位合计', () => {
  const report = historyReport([
    row({ actual: 100, shadow: 200, baseline: { provider: 'cc', model: 'm' }, unit: 'usd' }),
    row({ actual: 50, shadow: 100, baseline: { provider: 'cc', model: 'm' }, unit: 'credits:cc' }),
  ], { now: NOW, timeZone: 'UTC' })
  assert.equal(report.totals.actual.usd, 100)
  assert.equal(report.totals.actual['credits:cc'], 50)
  const g = report.baselines[0]
  assert.equal(g.savings.usd.savingRatio, 0.5)
  assert.equal(g.savings['credits:cc'].savingRatio, 0.5)
  assert.equal(report.byDay[0].actual.usd, 100)
})

test('历史图表：旧行未记录基准但有同单位影子时画基准线，实际线含全部可信行', () => {
  const report = historyReport([
    row({ ts: '2026-12-14T10:00:00Z', actual: 100, shadow: 200 }),
    row({ ts: '2026-12-15T10:00:00Z', actual: 300, shadow: 400 }),
    row({ ts: '2026-12-15T11:00:00Z', actual: 999, shadow: 999, costStatistics: false }),
    row({ ts: '2026-12-15T12:00:00Z', actual: 50, shadow: null }),
  ], { now: NOW, timeZone: 'UTC' })

  assert.equal(report.charts.length, 1)
  const chart = report.charts[0]
  assert.equal(chart.unit, 'usd')
  assert.deepEqual(chart.baseline, { key: 'shadow', pairedRows: 2 })
  assert.equal(chart.series.length, 2)
  const actual = chart.series.find((s) => s.kind === 'actual')
  const baseline = chart.series.find((s) => s.kind === 'baseline')
  assert.deepEqual(actual.points, [
    { date: '2026-12-14', micro: 100, rows: 1 },
    { date: '2026-12-15', micro: 350, rows: 2 },
  ])
  assert.deepEqual(baseline.points, [
    { date: '2026-12-14', micro: 200, rows: 1 },
    { date: '2026-12-15', micro: 400, rows: 1 },
  ])
  assert.deepEqual(chart.coverage, {
    rows: 3,
    pairedRows: 2,
    unknownBaselineRows: 3,
    knownBaselineRows: 0,
    shadowRows: 2,
    daysWithData: 2,
  })
  assert.deepEqual(chart.totals, {
    actualMicro: 450,
    baselineMicro: 600,
    pairedActualMicro: 400,
    rows: 3,
    allActualMicro: 450,
    allRows: 3,
  })
  assert.equal(chart.otherBaselines, 0)
  assert.equal(chart.yMaxMicro, 400)
  assert.equal(chart.yStepMicro, 100)
})

test('历史图表：基准样本不足阈值不影响图表双线，按基准明细仍标样本不足', () => {
  const base = { provider: 'cc', model: 'm-base', candidateId: 'ds-flash' }
  const report = historyReport([
    row({ ts: '2026-12-14T10:00:00Z', actual: 80, shadow: 100, baseline: base }),
    row({ ts: '2026-12-14T11:00:00Z', actual: 30, shadow: 40 }),
    row({ ts: '2026-12-15T10:00:00Z', actual: 20, shadow: 25 }),
  ], { now: NOW, timeZone: 'UTC', minSamples: 2 })

  const chart = report.charts[0]
  assert.deepEqual(chart.baseline, { key: 'shadow', pairedRows: 3 })
  assert.equal(chart.series.length, 2)
  assert.deepEqual(chart.series.find((s) => s.kind === 'actual').points, [
    { date: '2026-12-14', micro: 110, rows: 2 },
    { date: '2026-12-15', micro: 20, rows: 1 },
  ])
  assert.deepEqual(chart.series.find((s) => s.kind === 'baseline').points, [
    { date: '2026-12-14', micro: 140, rows: 2 },
    { date: '2026-12-15', micro: 25, rows: 1 },
  ])
  assert.equal(chart.coverage.rows, 3)
  assert.equal(chart.coverage.knownBaselineRows, 1)
  assert.equal(chart.coverage.unknownBaselineRows, 2)
  assert.equal(chart.coverage.pairedRows, 3)
  const g = report.baselines.find((b) => b.key === 'candidate:ds-flash')
  assert.equal(g.paired, 1)
  assert.equal(g.sampleSufficient, false)
})

test('历史图表：已知基准与旧行的影子统一按日汇总，实际线含全部可信行', () => {
  const base = { provider: 'cc', model: 'm-base', candidateId: 'ds-flash' }
  const report = historyReport([
    row({ ts: '2026-12-14T10:00:00Z', actual: 80, shadow: 100, baseline: base }),
    row({ ts: '2026-12-15T10:00:00Z', actual: 160, shadow: 200, baseline: base }),
    row({ ts: '2026-12-15T11:00:00Z', actual: 30, shadow: 40 }),
    row({ ts: '2026-12-15T12:00:00Z', actual: 70, shadow: 90 }),
  ], { now: NOW, timeZone: 'UTC', minSamples: 2 })

  const chart = report.charts[0]
  assert.deepEqual(chart.baseline, { key: 'shadow', pairedRows: 4 })
  assert.equal(chart.baseline.fallback, undefined)
  const actual = chart.series.find((s) => s.kind === 'actual')
  const baseline = chart.series.find((s) => s.kind === 'baseline')
  assert.deepEqual(actual.points, [
    { date: '2026-12-14', micro: 80, rows: 1 },
    { date: '2026-12-15', micro: 260, rows: 3 },
  ])
  assert.deepEqual(baseline.points, [
    { date: '2026-12-14', micro: 100, rows: 1 },
    { date: '2026-12-15', micro: 330, rows: 3 },
  ])
  assert.equal(chart.coverage.rows, 4)
  assert.equal(chart.coverage.unknownBaselineRows, 2)
  assert.equal(chart.coverage.pairedRows, 4)
  assert.deepEqual(chart.totals, {
    actualMicro: 340,
    baselineMicro: 430,
    pairedActualMicro: 340,
    rows: 4,
    allActualMicro: 340,
    allRows: 4,
  })
})

test('历史图表：基准线按日汇总所有同单位配对影子，不按基准组拆线', () => {
  const base = { provider: 'cc', model: 'm-base', candidateId: 'ds-flash' }
  const other = { provider: 'cc', model: 'm-other' }
  const report = historyReport([
    row({ ts: '2026-12-14T10:00:00Z', actual: 80, shadow: 100, baseline: base }),
    row({ ts: '2026-12-14T11:00:00Z', actual: 30, shadow: 40, baseline: base }),
    row({ ts: '2026-12-15T10:00:00Z', actual: 50, shadow: 60, baseline: other }),
    row({ ts: '2026-12-15T11:00:00Z', actual: 70, shadow: 90 }),
  ], { now: NOW, timeZone: 'UTC', minSamples: 2 })

  const chart = report.charts[0]
  assert.deepEqual(chart.baseline, { key: 'shadow', pairedRows: 4 })
  assert.deepEqual(chart.series.find((s) => s.kind === 'actual').points, [
    { date: '2026-12-14', micro: 110, rows: 2 },
    { date: '2026-12-15', micro: 120, rows: 2 },
  ])
  assert.deepEqual(chart.series.find((s) => s.kind === 'baseline').points, [
    { date: '2026-12-14', micro: 140, rows: 2 },
    { date: '2026-12-15', micro: 150, rows: 2 },
  ])
  assert.equal(chart.coverage.pairedRows, 4)
  assert.equal(chart.coverage.knownBaselineRows, 3)
  assert.equal(chart.coverage.unknownBaselineRows, 1)
  // 按基准分组仍独立保留在 baselines 明细里
  const otherGroup = report.baselines.find((b) => b.key === 'route:cc::m-other')
  assert.equal(otherGroup.paired, 1)
  assert.equal(otherGroup.sampleSufficient, false)
})

test('历史图表：不可信成本行不进实际线也不进基准线，两条线同日同口径', () => {
  const base = { provider: 'cc', model: 'm-base', candidateId: 'ds-flash' }
  const other = { provider: 'cc', model: 'm-other' }
  const report = historyReport([
    row({ ts: '2026-12-14T10:00:00Z', actual: 80, shadow: 100, baseline: base }),
    row({ ts: '2026-12-15T10:00:00Z', actual: 160, shadow: 200, baseline: base }),
    row({ ts: '2026-12-15T11:00:00Z', actual: 300, shadow: 500, baseline: base, costStatistics: false }),
    row({ ts: '2026-12-15T12:00:00Z', actual: 90, shadow: 100, baseline: other }),
    row({ ts: '2026-12-15T13:00:00Z', actual: 40, shadow: 50 }),
  ], { now: NOW, timeZone: 'UTC', minSamples: 2 })

  const chart = report.charts[0]
  assert.deepEqual(chart.baseline, { key: 'shadow', pairedRows: 4 })
  assert.equal(chart.series.length, 2)
  assert.deepEqual(chart.series.find((s) => s.kind === 'actual').points, [
    { date: '2026-12-14', micro: 80, rows: 1 },
    { date: '2026-12-15', micro: 290, rows: 3 },
  ])
  assert.deepEqual(chart.series.find((s) => s.kind === 'baseline').points, [
    { date: '2026-12-14', micro: 100, rows: 1 },
    { date: '2026-12-15', micro: 350, rows: 3 },
  ])
  assert.deepEqual(chart.coverage, {
    rows: 4,
    pairedRows: 4,
    unknownBaselineRows: 1,
    knownBaselineRows: 3,
    shadowRows: 4,
    daysWithData: 2,
  })
  assert.deepEqual(chart.totals, {
    actualMicro: 370,
    baselineMicro: 450,
    pairedActualMicro: 370,
    rows: 4,
    allActualMicro: 370,
    allRows: 4,
  })
})

test('历史图表：部分配对时实际线含全部可信行，基准线只取配对行', () => {
  const base = { provider: 'cc', model: 'm', candidateId: 'base' }
  const report = historyReport([
    row({ ts: '2026-12-14T10:00:00Z', actual: 100, shadow: 200, baseline: base }),
    row({ ts: '2026-12-15T10:00:00Z', actual: 300, shadow: null, baseline: base }),
    row({ ts: '2026-12-15T11:00:00Z', actual: 50, shadow: 60 }),
  ], { now: NOW, timeZone: 'UTC', minSamples: 5 })

  const chart = report.charts[0]
  assert.deepEqual(chart.baseline, { key: 'shadow', pairedRows: 2 })
  assert.deepEqual(chart.series.find((s) => s.kind === 'actual').points, [
    { date: '2026-12-14', micro: 100, rows: 1 },
    { date: '2026-12-15', micro: 350, rows: 2 },
  ])
  assert.deepEqual(chart.series.find((s) => s.kind === 'baseline').points, [
    { date: '2026-12-14', micro: 200, rows: 1 },
    { date: '2026-12-15', micro: 60, rows: 1 },
  ])
  assert.equal(chart.coverage.rows, 3)
  assert.equal(chart.coverage.pairedRows, 2)
  assert.equal(chart.coverage.daysWithData, 2)
  assert.deepEqual(chart.totals, {
    actualMicro: 450,
    baselineMicro: 260,
    pairedActualMicro: 150,
    rows: 3,
    allActualMicro: 450,
    allRows: 3,
  })
})

test('历史图表：按单位分图，多单位不合计', () => {
  const base = { provider: 'cc', model: 'm', candidateId: 'base' }
  const report = historyReport([
    row({ ts: '2026-12-15T10:00:00Z', actual: 100, shadow: 200, baseline: base, unit: 'usd' }),
    row({ ts: '2026-12-15T11:00:00Z', actual: 100, shadow: 200, baseline: base, unit: 'usd' }),
    row({ ts: '2026-12-15T12:00:00Z', actual: 50, shadow: 100, baseline: base, unit: 'credits:cc' }),
  ], { now: NOW, timeZone: 'UTC', minSamples: 1 })

  assert.equal(report.charts.length, 2)
  assert.deepEqual(report.charts.map((c) => c.unit), ['usd', 'credits:cc'])
  const usd = report.charts.find((c) => c.unit === 'usd')
  const credits = report.charts.find((c) => c.unit === 'credits:cc')
  assert.equal(usd.totals.actualMicro, 200)
  assert.equal(usd.totals.baselineMicro, 400)
  assert.equal(usd.totals.pairedActualMicro, 200)
  assert.equal(credits.totals.actualMicro, 50)
  assert.equal(credits.totals.baselineMicro, 100)
  assert.equal(credits.totals.pairedActualMicro, 50)
  assert.deepEqual(credits.baseline, { key: 'shadow', pairedRows: 1 })
})

test('历史图表：影子成本不可信时不画基准线', () => {
  const base = { provider: 'cc', model: 'm', candidateId: 'base' }
  const report = historyReport([
    {
      ...row({ actual: 100, shadow: 200, baseline: base }),
      provenance: { shadowCost: { from: 'estimated' } },
    },
  ], { now: NOW, timeZone: 'UTC', minSamples: 1 })

  const chart = report.charts[0]
  assert.equal(chart.baseline, null)
  assert.equal(chart.series.length, 1)
  assert.equal(chart.coverage.pairedRows, 0)
  assert.equal(chart.coverage.shadowRows, 1)
  assert.equal(chart.coverage.knownBaselineRows, 1)
  assert.deepEqual(chart.totals, {
    actualMicro: 100,
    baselineMicro: null,
    pairedActualMicro: null,
    rows: 1,
    allActualMicro: 100,
    allRows: 1,
  })
})

test('历史：空输入返回零值结构，不抛错', () => {
  const report = historyReport([], { now: NOW, timeZone: 'UTC' })
  assert.equal(report.totals.rows, 0)
  assert.deepEqual(report.baselines, [])
  assert.deepEqual(report.byDay, [])
  assert.deepEqual(report.charts, [])
  assert.equal(report.dayGroups, undefined)
})
