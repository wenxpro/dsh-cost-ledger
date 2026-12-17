import test from 'node:test'
import assert from 'node:assert/strict'

import {
  switchAuditEntry, needsSwitch, localDateOf,
} from '../src/domain/switch.js'

test('needsSwitch: 同一条路线不需要切', () => {
  const r = needsSwitch({ provider: 'cc', model: 'm' }, { provider: 'cc', model: 'm' })
  assert.equal(r.needed, false)
  assert.equal(r.reason, 'same-route')
})

test('needsSwitch: 模型不同需要切', () => {
  assert.equal(needsSwitch({ provider: 'cc', model: 'a' }, { provider: 'cc', model: 'b' }).needed, true)
})

test('needsSwitch: provider 不同需要切', () => {
  assert.equal(needsSwitch({ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }).needed, true)
})

test('needsSwitch: 当前路线未知时不切', () => {
  // 「不知道在哪」的情况下乱切比不切更危险。
  assert.equal(needsSwitch(null, { provider: 'cc', model: 'm' }).needed, false)
  assert.equal(needsSwitch(undefined, { provider: 'cc', model: 'm' }).reason, 'unknown-current')
})

test('needsSwitch: 目标为空时不切', () => {
  assert.equal(needsSwitch({ provider: 'cc', model: 'm' }, null).needed, false)
  assert.equal(needsSwitch({ provider: 'cc', model: 'm' }, null).reason, 'no-target')
})

test('switchAuditEntry: 形状满足 AuditEntry 的必需字段', () => {
  const e = switchAuditEntry({
    id: 'sw-1',
    at: '2026-12-02T10:00:00Z',
    sessionId: 's1',
    from: { provider: 'cc', model: 'a' },
    to: { provider: 'cc', model: 'b' },
    reason: 'window',
  })

  assert.equal(e.kind, 'switch')
  assert.equal(e.actor, 'system')
  assert.equal(e.sessionId, 's1')
  assert.deepEqual(e.detail.from, { provider: 'cc', model: 'a' })
  assert.deepEqual(e.detail.to, { provider: 'cc', model: 'b' })
})

test('switchAuditEntry: 不写 undefined 字段', () => {
  const e = switchAuditEntry({
    id: 'sw-1',
    at: '2026-12-02T10:00:00Z',
    sessionId: 's1',
    from: { provider: 'cc', model: 'a' },
    to: { provider: 'cc', model: 'b' },
    reason: 'window',
  })
  assert.equal('accountId' in e, false)
  assert.equal('poolId' in e, false)
})

test('localDateOf: 按配置时区换算，不是 UTC 截断', () => {
  // 2026-12-02T23:30Z 在 UTC+8 是 12-03。
  assert.equal(localDateOf('2026-12-02T23:30:00Z', 'Asia/Shanghai'), '2026-12-03')
  assert.equal(localDateOf('2026-12-02T23:30:00Z', 'UTC'), '2026-12-02')
})

test('localDateOf: 非法时间返回 null', () => {
  assert.equal(localDateOf('nope'), null)
  assert.equal(localDateOf(null), null)
})

test('localDateOf: 未知时区退回 UTC 截断', () => {
  assert.equal(localDateOf('2026-12-02T23:30:00Z', 'Not/AZone'), '2026-12-02')
})
