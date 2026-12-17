/**
 * KPI-4 切换稳定性（AC-OPS-01）。
 *
 * 判据：失败率满足 KPI-4（< 1%）。这里只有**观测**，没有切换次数上限——
 * 曾有的 P-03 已移除（见 `domain/switch.js` 文件头）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { switchStability, renderStability } from '../src/domain/stability.js'

const at = (day, hour = 10) => `2026-12-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`

const ok = (sessionId, day, hour) => ({
  id: `sw-${sessionId}-${day}-${hour}`, at: at(day, hour), kind: 'switch', actor: 'system', sessionId,
})
const fail = (sessionId, day) => ({
  id: `fail-${sessionId}-${day}`, at: at(day), kind: 'route-switch-failed', actor: 'system', sessionId,
})


test('KPI-4：一次都没尝试时失败率是 null，不是 0', () => {
  // 0% 会被读成「很稳定」，但零次尝试什么都说明不了。
  const s = switchStability([], { timeZone: 'UTC' })
  assert.equal(s.attempts, 0)
  assert.equal(s.failureRate, null)
})

test('KPI-4：只有成功切换时失败率为 0', () => {
  const s = switchStability([ok('s1', 4, 10)], { timeZone: 'UTC' })
  assert.equal(s.succeeded, 1)
  assert.equal(s.failed, 0)
  assert.equal(s.failureRate, 0)
})

test('KPI-4：失败率按「尝试」算，不是按回合', () => {
  const entries = [ok('s1', 4, 10), ok('s1', 4, 11), fail('s1', 4)]
  const s = switchStability(entries, { timeZone: 'UTC' })
  assert.equal(s.attempts, 3, '2 成功 + 1 失败 = 3 次尝试')
  assert.equal(s.failureRate, 1 / 3)
})

test('KPI-4：失败率 < 1% 的判据', () => {
  // 200 次成功 + 1 次失败 = 0.5%
  const entries = []
  for (let i = 0; i < 200; i++) entries.push(ok('s1', 4, i % 24))
  entries.push(fail('s1', 4))
  const s = switchStability(entries, { timeZone: 'UTC' })
  assert.ok(s.failureRate < 0.01, `失败率应 < 1%，实测 ${(s.failureRate * 100).toFixed(2)}%`)
})

test('KPI-4：按本地日过滤（按配置时区，不是 UTC 截断）', () => {
  const entries = [ok('s1', 4, 10), ok('s1', 5, 10)]
  // 上海时间 12-04T10:00Z = 18:00 本地，仍在 4 日。
  const s = switchStability(entries, { timeZone: 'Asia/Shanghai', localDate: '2026-12-04' })
  assert.equal(s.attempts, 1, '只统计指定本地日')
})

test('KPI-4：用户手动切换不计入（只算 actor: system）', () => {
  const entries = [
    ok('s1', 4, 10),
    { id: 'u', at: at(4), kind: 'switch', actor: 'user', sessionId: 's1' },
  ]
  const s = switchStability(entries, { timeZone: 'UTC' })
  assert.equal(s.attempts, 1, '手动切换是用户意图，不算稳定性指标')
})

test('KPI-4：bySession 分开统计', () => {
  const entries = [ok('s1', 4, 10), ok('s1', 4, 11), ok('s2', 4, 10), fail('s2', 4)]
  const s = switchStability(entries, { timeZone: 'UTC' })
  assert.equal(s.bySession.s1.attempts, 2)
  assert.equal(s.bySession.s2.attempts, 2)
  assert.equal(s.bySession.s2.failed, 1)
})

test('KPI-4：worstSession 找出最忙的会话', () => {
  const entries = [ok('s1', 4, 10), ok('s2', 4, 10), ok('s2', 4, 11), ok('s2', 4, 12)]
  const s = switchStability(entries, { timeZone: 'UTC' })
  assert.equal(s.worstSession.sessionId, 's2')
  assert.equal(s.worstSession.attempts, 3)
})



test('KPI-4：没有 sessionId 的条目计入总数但不归因', () => {
  const entries = [
    { id: 'x', at: at(4), kind: 'switch', actor: 'system' },
  ]
  const s = switchStability(entries, { timeZone: 'UTC' })
  assert.equal(s.attempts, 1)
  assert.deepEqual(Object.keys(s.bySession), [])
})

test('renderStability：无数据时的措辞', () => {
  const lines = renderStability(switchStability([], { timeZone: 'UTC' }))
  assert.match(lines.join('\n'), /无数据/)
  assert.match(lines.join('\n'), /尚未发生切换/)
})

test('renderStability：带分母的失败率', () => {
  const s = switchStability([ok('s1', 4, 10), fail('s1', 4)], { timeZone: 'UTC' })
  const text = renderStability(s).join('\n')
  assert.match(text, /1 成功/)
  assert.match(text, /1 失败/)
  assert.match(text, /共 2 次/)
  assert.match(text, /50\.00%/, '失败率必须带分母语义')
})
