import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createCoolingTable, isQuotaCode, isTransientCode, shouldRecordFailure,
  DEFAULT_ROUTE_COOLDOWN_MS,
} from '../src/domain/cooling.js'

const route = (model = 'm1') => ({ provider: 'acme', model })

/** 可控时钟：冷却测试不能依赖真实时间。 */
const clockOf = (start = 1_000_000) => {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms }, at: () => t }
}

test('isQuotaCode: 只认 QUOTA 与 ACCOUNT_QUOTA', () => {
  assert.equal(isQuotaCode('QUOTA'), true)
  assert.equal(isQuotaCode('ACCOUNT_QUOTA'), true)
  assert.equal(isQuotaCode('RATE_LIMIT'), false)
  assert.equal(isQuotaCode('SERVER'), false)
  assert.equal(isQuotaCode(''), false)
  assert.equal(isQuotaCode(undefined), false)
})

test('isTransientCode: 只认 RATE_LIMIT 与 SERVER', () => {
  assert.equal(isTransientCode('RATE_LIMIT'), true)
  assert.equal(isTransientCode('SERVER'), true)
  assert.equal(isTransientCode('QUOTA'), false)
})

test('shouldRecordFailure: 未知错误码不记录', () => {
  // 偶发的未知错误写审计会淹没真正的问题。
  assert.equal(shouldRecordFailure('SOMETHING_ELSE'), false)
  assert.equal(shouldRecordFailure('QUOTA'), true)
  assert.equal(shouldRecordFailure('RATE_LIMIT'), true)
})

test('额度失败立即进入冷却', () => {
  const c = createCoolingTable({ now: clockOf().now })
  const r = c.recordFailure({ route: route(), code: 'QUOTA' })

  assert.equal(r.cooled, true)
  assert.equal(r.reason, 'quota')
  assert.equal(c.isCooled(route()), true)
})

test('冷却是按路线维度的，不波及其他模型', () => {
  const c = createCoolingTable({ now: clockOf().now })
  c.recordFailure({ route: route('m1'), code: 'QUOTA' })

  assert.equal(c.isCooled(route('m1')), true)
  assert.equal(c.isCooled(route('m2')), false)
})

test('冷却到期后自动失效', () => {
  const clock = clockOf()
  const c = createCoolingTable({ now: clock.now, cooldownMs: 1000 })

  c.recordFailure({ route: route(), code: 'QUOTA' })
  assert.equal(c.isCooled(route()), true)

  clock.advance(1000)
  assert.equal(c.isCooled(route()), false, '到点即失效（判据是 now >= until）')
})

test('冷却时长可配置', () => {
  const clock = clockOf()
  const c = createCoolingTable({ now: clock.now, cooldownMs: 500 })

  c.recordFailure({ route: route(), code: 'QUOTA' })
  clock.advance(499)
  assert.equal(c.isCooled(route()), true)
  clock.advance(1)
  assert.equal(c.isCooled(route()), false)
})

test('瞬时失败要累计到 P-08 才冷却', () => {
  const c = createCoolingTable({ now: clockOf().now, consecutiveFailures: 3 })

  assert.equal(c.recordFailure({ route: route(), code: 'RATE_LIMIT' }).cooled, false)
  assert.equal(c.recordFailure({ route: route(), code: 'RATE_LIMIT' }).cooled, false)
  const third = c.recordFailure({ route: route(), code: 'RATE_LIMIT' })

  assert.equal(third.cooled, true)
  assert.equal(third.reason, 'consecutive')
})

test('成功一次就清掉连续计数——统计的是「连续」不是「累计」', () => {
  const c = createCoolingTable({ now: clockOf().now, consecutiveFailures: 3 })

  c.recordFailure({ route: route(), code: 'RATE_LIMIT' })
  c.recordFailure({ route: route(), code: 'RATE_LIMIT' })
  c.recordSuccess({ route: route() })

  // 清零后要重新累计满 3 次才冷却。
  assert.equal(c.recordFailure({ route: route(), code: 'RATE_LIMIT' }).cooled, false)
  assert.equal(c.recordFailure({ route: route(), code: 'RATE_LIMIT' }).cooled, false)
})

test('QUOTA 达到 P-07 个不同路线时提示池疑似耗尽', () => {
  const c = createCoolingTable({ now: clockOf().now })

  assert.equal(c.recordFailure({ route: route('a'), poolId: 'p1', code: 'QUOTA' }).poolSuspect, false)
  assert.equal(c.recordFailure({ route: route('b'), poolId: 'p1', code: 'QUOTA' }).poolSuspect, false)
  assert.equal(c.recordFailure({ route: route('c'), poolId: 'p1', code: 'QUOTA' }).poolSuspect, true)
})

test('同一路线重复失败不重复计入池的路线数', () => {
  const c = createCoolingTable({ now: clockOf().now })

  for (let i = 0; i < 5; i += 1) {
    c.recordFailure({ route: route('a'), poolId: 'p1', code: 'QUOTA' })
  }
  assert.equal(c.cooledRouteCountOf('p1'), 1, '「不同路线数」要按集合算，不是次数')
})

test('池提示只影响提示，不改池状态', () => {
  // ADR-0013 的关键约束：池状态是配置驱动的确定性判定（R-3），
  // 不该被运行期观测反推——那会让「为什么这个池不可用」变成不可解释。
  const c = createCoolingTable({ now: clockOf().now })
  for (const m of ['a', 'b', 'c']) {
    c.recordFailure({ route: route(m), poolId: 'p1', code: 'QUOTA' })
  }

  // 冷却表根本不提供「改池状态」的能力——这是刻意的结构性约束。
  assert.equal(typeof c.setPoolState, 'undefined', '冷却表不该有修改池状态的入口')
})

test('不同池的路线数分开统计', () => {
  const c = createCoolingTable({ now: clockOf().now })

  c.recordFailure({ route: route('a'), poolId: 'p1', code: 'QUOTA' })
  c.recordFailure({ route: route('b'), poolId: 'p2', code: 'QUOTA' })

  assert.equal(c.cooledRouteCountOf('p1'), 1)
  assert.equal(c.cooledRouteCountOf('p2'), 1)
})

test('没有 poolId 时不参与池统计', () => {
  const c = createCoolingTable({ now: clockOf().now })
  c.recordFailure({ route: route(), code: 'QUOTA' })
  assert.equal(c.cooledRouteCountOf('p1'), 0)
})

test('clear() 清空全部状态', () => {
  const c = createCoolingTable({ now: clockOf().now })
  c.recordFailure({ route: route(), poolId: 'p1', code: 'QUOTA' })
  c.clear()

  assert.equal(c.isCooled(route()), false)
  assert.equal(c.cooledRouteCountOf('p1'), 0)
})

test('默认冷却时长是 P-06 的 30 分钟', () => {
  assert.equal(DEFAULT_ROUTE_COOLDOWN_MS, 30 * 60_000)
})
