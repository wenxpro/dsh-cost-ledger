import test from 'node:test'
import assert from 'node:assert/strict'

import { poolStateOf, adjustLane, poolUsable, DEFAULT_EXPIRY_WINDOW_DAYS } from '../src/domain/pool.js'

const NOW = Date.parse('2026-12-02T12:00:00Z')
const DAY = 86_400_000

test('poolStateOf: disabled 优先级最高，压过 expired', () => {
  // 停用是明确的用户意图，不该被日期判断覆盖。
  const pool = { disabled: true, periodEnd: '2020-01-01T00:00:00Z' }
  assert.equal(poolStateOf(pool, { now: NOW }), 'disabled')
})

test('poolStateOf: disabled 压过 active', () => {
  const pool = { disabled: true, periodEnd: '2030-01-01T00:00:00Z' }
  assert.equal(poolStateOf(pool, { now: NOW }), 'disabled')
})

test('poolStateOf: 过了 periodEnd 是 expired', () => {
  const pool = { periodEnd: '2026-12-02T11:59:59Z' }
  assert.equal(poolStateOf(pool, { now: NOW }), 'expired')
})

test('poolStateOf: 恰好等于 periodEnd 也算 expired', () => {
  // 判据是 `now >= periodEnd`，等号算过期而不是「还有效」。
  const pool = { periodEnd: '2026-12-02T12:00:00Z' }
  assert.equal(poolStateOf(pool, { now: NOW }), 'expired')
})

test('poolStateOf: 距到期不足 P-05 是 expiring', () => {
  const pool = { periodEnd: new Date(NOW + 2 * DAY).toISOString() }
  assert.equal(poolStateOf(pool, { now: NOW }), 'expiring')
})

test('poolStateOf: 恰好等于 P-05 边界也是 expiring', () => {
  const pool = { periodEnd: new Date(NOW + DEFAULT_EXPIRY_WINDOW_DAYS * DAY).toISOString() }
  assert.equal(poolStateOf(pool, { now: NOW }), 'expiring', '判据是 <=，等号算 expiring')
})

test('poolStateOf: 超过 P-05 是 active', () => {
  const pool = { periodEnd: new Date(NOW + 10 * DAY).toISOString() }
  assert.equal(poolStateOf(pool, { now: NOW }), 'active')
})

test('poolStateOf: 没有 periodEnd 是 active', () => {
  assert.equal(poolStateOf({}, { now: NOW }), 'active')
  assert.equal(poolStateOf({ periodEnd: null }, { now: NOW }), 'active')
  assert.equal(poolStateOf(null, { now: NOW }), 'disabled', 'null 池当作不可用')
})

test('poolStateOf: periodEnd 非法时退化为 active，不静默失效', () => {
  // 配置写错是配置的问题；运行期兜底不该让用户的池凭空失效。
  // 保存即校验负责拦住非法日期。
  assert.equal(poolStateOf({ periodEnd: 'not-a-date' }, { now: NOW }), 'active')
})

test('poolStateOf: 到期窗口可配置', () => {
  const pool = { periodEnd: new Date(NOW + 5 * DAY).toISOString() }
  assert.equal(poolStateOf(pool, { now: NOW, expiryWindowDays: 7 }), 'expiring')
  assert.equal(poolStateOf(pool, { now: NOW, expiryWindowDays: 1 }), 'active')
})

test('poolStateOf: 池级 expiryWindowDays 覆盖全局默认', () => {
  // 不同订阅的到期提醒窗口可以不同，池自己的配置优先。
  const pool = { periodEnd: new Date(NOW + 5 * DAY).toISOString(), expiryWindowDays: 7 }
  assert.equal(poolStateOf(pool, { now: NOW }), 'expiring')
  assert.equal(poolStateOf(pool, { now: NOW, expiryWindowDays: 1 }), 'expiring', '池级优先')
})

test('adjustLane: preferred 池 expiring 时覆盖时段判定', () => {
  // 订阅到期前没用完就是浪费，预付成本优先于峰谷价。
  assert.equal(
    adjustLane({ lane0: 'recommended', preferredPool: 'expiring', recommendedPool: 'active' }),
    'preferred',
  )
})

test('adjustLane: preferred 不 expiring 时看 recommended', () => {
  assert.equal(
    adjustLane({ lane0: 'preferred', preferredPool: 'active', recommendedPool: 'expiring' }),
    'recommended',
  )
})

test('adjustLane: 两个都 expiring 时 preferred 优先', () => {
  assert.equal(
    adjustLane({ lane0: 'recommended', preferredPool: 'expiring', recommendedPool: 'expiring' }),
    'preferred',
  )
})

test('adjustLane: 都不 expiring 时保持时段判定的结果', () => {
  assert.equal(
    adjustLane({ lane0: 'recommended', preferredPool: 'active', recommendedPool: 'active' }),
    'recommended',
  )
  assert.equal(
    adjustLane({ lane0: 'preferred', preferredPool: 'active', recommendedPool: 'active' }),
    'preferred',
  )
})

test('adjustLane: expired 池不触发槽位调整', () => {
  // 过期让路线整个不可用，属 R-5 降级范畴，不是「尽量用完」。
  assert.equal(
    adjustLane({ lane0: 'preferred', preferredPool: 'expired', recommendedPool: 'active' }),
    'preferred',
  )
})

test('poolUsable: active 与 expiring 可用', () => {
  assert.equal(poolUsable('active'), true)
  assert.equal(poolUsable('expiring'), true)
  assert.equal(poolUsable('expired'), false)
  assert.equal(poolUsable('disabled'), false)
})
