/**
 * 按写入时段分组的成本（面板 D「钱花在哪了」的数据源）。
 *
 * 重点守住两条：
 *   - 缺 `window` 的行归 `unknown`，不并进 peak / offPeak（不编造时段）
 *   - 只统计 `costStatistics` 为真的行（R-6a）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { costByWindow } from '../src/ledger/capabilities.js'

const row = (over = {}) => ({
  window: 'offPeak',
  cost: { unit: 'usd', micro: 100 },
  shadowCost: { unit: 'usd', micro: 100 },
  ...over,
})

test('按时段分组，金额与行数各自累加', () => {
  const out = costByWindow([
    row({ window: 'offPeak', cost: { unit: 'usd', micro: 100 }, shadowCost: { unit: 'usd', micro: 100 } }),
    row({ window: 'offPeak', cost: { unit: 'usd', micro: 50 }, shadowCost: { unit: 'usd', micro: 50 } }),
    row({ window: 'peak', cost: { unit: 'usd', micro: 300 }, shadowCost: { unit: 'usd', micro: 100 } }),
  ])
  assert.deepEqual(out.offPeak.usd, { actual: 150, shadow: 150, rows: 2, shadowRows: 2 })
  assert.deepEqual(out.peak.usd, { actual: 300, shadow: 100, rows: 1, shadowRows: 1 })
})

test('shadowRows 记录影子覆盖的行数——与 rows 不等时相减会失真', () => {
  // 三行里只有一行有影子成本。shadow 只覆盖那一行，与 actual（覆盖三行）
  // 直接相减会得出「省了两行的钱」的假结论。报表必须能看出覆盖不全。
  const out = costByWindow([
    row({ window: 'peak', cost: { unit: 'usd', micro: 100 }, shadowCost: { unit: 'usd', micro: 400 } }),
    row({ window: 'peak', cost: { unit: 'usd', micro: 100 }, shadowCost: null }),
    row({ window: 'peak', cost: { unit: 'usd', micro: 100 }, shadowCost: null }),
  ])
  const slot = out.peak.usd
  assert.equal(slot.rows, 3)
  assert.equal(slot.shadowRows, 1, '只有一行有影子')
  assert.equal(slot.actual, 300)
  assert.equal(slot.shadow, 400, 'shadow 只累加有值的那行')
  assert.notEqual(slot.shadowRows, slot.rows, '调用方据此判断不可比')
})

test('缺 window 的行归 unknown，不并进任何时段', () => {
  // 那些是加 window 字段之前写入的行。编一个时段等于把「不知道」变成「事实」。
  const out = costByWindow([row({ window: undefined, cost: { unit: 'usd', micro: 7 } })])
  assert.ok(out.unknown, '应出现 unknown 分组')
  assert.equal(out.offPeak, undefined, '不得并进 offPeak')
  assert.equal(out.peak, undefined, '不得并进 peak')
  assert.equal(out.unknown.usd.actual, 7)
})

test('非法 window 值同样归 unknown', () => {
  const out = costByWindow([row({ window: 'rush-hour' })])
  assert.ok(out.unknown)
  assert.equal(out.peak, undefined)
})

test('估算行不计入（R-6a costStatistics 为假）', () => {
  const out = costByWindow([
    row({ provenance: { cost: { from: 'estimated' } }, cost: { unit: 'usd', micro: 999 } }),
    row({ cost: { unit: 'usd', micro: 1 } }),
  ])
  assert.equal(out.offPeak.usd.actual, 1, '估算行的 999 不得混入')
  assert.equal(out.offPeak.usd.rows, 1)
})

test('缺 cost 的行跳过，不按 0 计', () => {
  const out = costByWindow([row({ cost: null }), row({ cost: { unit: 'usd', micro: 5 } })])
  assert.equal(out.offPeak.usd.actual, 5)
  assert.equal(out.offPeak.usd.rows, 1)
})

test('单位不同的 shadow 不累加', () => {
  const out = costByWindow([row({ cost: { unit: 'usd', micro: 10 }, shadowCost: { unit: 'credits:x', micro: 99 } })])
  assert.equal(out.offPeak.usd.shadow, 0, '跨单位不能相加')
})

test('多单位各自成组，不跨单位相加', () => {
  const out = costByWindow([
    row({ cost: { unit: 'usd', micro: 10 }, shadowCost: { unit: 'usd', micro: 10 } }),
    row({ cost: { unit: 'credits:x', micro: 20 }, shadowCost: { unit: 'credits:x', micro: 20 } }),
  ])
  assert.equal(out.offPeak.usd.actual, 10)
  assert.equal(out.offPeak['credits:x'].actual, 20)
})

test('空输入返回空对象', () => {
  assert.deepEqual(costByWindow([]), {})
  assert.deepEqual(costByWindow(undefined), {})
})
