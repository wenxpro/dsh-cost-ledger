import test from 'node:test'
import assert from 'node:assert/strict'

import { shadowSavings } from '../src/ledger/capabilities.js'

/**
 * KPI-3 / AC-DATA-08：影子成本节省 = 1 − Σ实际 ÷ Σ影子（同角色、同单位）。
 */

/** 比率是浮点数，断言用近似：0.2 实际是 0.19999999999999996。 */
const near = (actual, expected, eps = 1e-9) =>
  assert.ok(Math.abs(actual - expected) < eps, `期望 ${expected}，实际 ${actual}`)

const row = (actual, shadow, unit = 'usd', role = 'execute') => ({
  role,
  ...(actual == null ? {} : { cost: { unit, micro: actual } }),
  ...(shadow == null ? {} : { shadowCost: { unit, micro: shadow } }),
})

test('基本比率：实际 80、影子 100 → 省 20%', () => {
  const r = shadowSavings([row(80, 100)])
  assert.equal(r.byUnit.usd.actual, 80)
  assert.equal(r.byUnit.usd.shadow, 100)
  near(r.byUnit.usd.savingRatio, 0.2)
  assert.equal(r.paired, 1)
})

test('多行累加后再算比率，不是各自比率的平均', () => {
  // 平均各自的比率会被小额行主导；KPI-3 的定义是「总额之比」。
  const r = shadowSavings([row(10, 100), row(900, 1000)])
  assert.equal(r.byUnit.usd.actual, 910)
  assert.equal(r.byUnit.usd.shadow, 1100)
  near(r.byUnit.usd.savingRatio, 1 - 910 / 1100)
})

test('只看同时有两种成本的行', () => {
  // 缺影子的行若把实际成本算进分子，节省率会虚高——
  // 等于宣称省了一笔本来就没法比的账。
  const r = shadowSavings([
    row(80, 100),          // 可配对
    row(500, null),        // 有实际、无影子
  ])
  assert.equal(r.byUnit.usd.actual, 80, '缺影子的行不参与')
  assert.equal(r.paired, 1)
  assert.equal(r.unpaired, 1)
})

test('只有影子没有实际成本的行也不参与', () => {
  const r = shadowSavings([row(null, 100)])
  assert.equal(r.paired, 0)
  assert.equal(r.unpaired, 0)
  assert.deepEqual(r.byUnit, {})
})

test('按单位分组，不跨单位相加', () => {
  const r = shadowSavings([
    row(80, 100, 'usd'),
    row(40, 50, 'credits:cc'),
  ])
  assert.equal(r.byUnit.usd.actual, 80)
  assert.equal(r.byUnit['credits:cc'].actual, 40)
  assert.equal(r.paired, 2)
})

test('实际与影子单位不一致时不计入（没法相减）', () => {
  const e = { role: 'execute', cost: { unit: 'usd', micro: 80 }, shadowCost: { unit: 'credits:cc', micro: 100 } }
  const r = shadowSavings([e])
  assert.equal(r.paired, 0)
  assert.equal(r.unpaired, 1)
})

test('按角色过滤：跨角色比较没有意义', () => {
  const r = shadowSavings([
    row(80, 100, 'usd', 'execute'),
    row(10, 100, 'usd', 'design'),
  ], { role: 'execute' })

  assert.equal(r.byUnit.usd.actual, 80, '只统计 execute')
  assert.equal(r.paired, 1)
})

test('影子为 0 时比率是 null，不是 0 也不是 Infinity', () => {
  // 「影子是免费的」与「没数据」是两回事，1 − x/0 没有意义。
  const r = shadowSavings([row(100, 0)])
  assert.equal(r.byUnit.usd.savingRatio, null)
})

test('实际比影子贵 → 负比率（切换反而更贵）', () => {
  const r = shadowSavings([row(120, 100)])
  near(r.byUnit.usd.savingRatio, -0.2)
})

test('达到阈值时 meets 为 true', () => {
  // KPI-3 阈值：节省 ≥ 15%。
  const r = shadowSavings([row(80, 100)], { threshold: 0.15 })
  assert.equal(r.threshold, 0.15)
  assert.equal(r.meets, true)
})

test('未达阈值时 meets 为 false', () => {
  const r = shadowSavings([row(95, 100)], { threshold: 0.15 })
  assert.equal(r.meets, false, '只省 5%，不到 15%')
})

test('多单位时取最差的那个判定达标', () => {
  // 避免「一个单位达标就宣布整体达标」。
  const r = shadowSavings([
    row(50, 100, 'usd'),          // 省 50%
    row(99, 100, 'credits:cc'),   // 只省 1%
  ], { threshold: 0.15 })

  assert.equal(r.meets, false, '按最差的那个算')
})

test('没有可配对行时 meets 为 null，不是 false', () => {
  // 「没数据」与「不达标」必须可区分，否则会把「还没跑」当成「失败」。
  const r = shadowSavings([row(100, null)], { threshold: 0.15 })
  assert.equal(r.meets, null)
})

test('空输入不报错', () => {
  const r = shadowSavings([])
  assert.deepEqual(r.byUnit, {})
  assert.equal(r.paired, 0)
  assert.equal(r.unpaired, 0)
})

test('非数组输入不报错', () => {
  const r = shadowSavings(null)
  assert.equal(r.paired, 0)
})

test('不传 threshold 时没有 meets 字段', () => {
  const r = shadowSavings([row(80, 100)])
  assert.equal('meets' in r, false, '没要求判定就不给判定')
})

test('KPI-3 的真实场景：走 recommended 而非 preferred', () => {
  // 实际走 glm-flash（0.15/M），preferred 是 sonnet（2.0/M），1M input。
  // 实际 150000 微，影子 2000000 微 → 省 92.5%。
  const r = shadowSavings([row(150_000, 2_000_000)], { threshold: 0.15 })
  near(r.byUnit.usd.savingRatio, 0.925)
  assert.equal(r.meets, true)
})
