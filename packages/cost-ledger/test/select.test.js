/**
 * 快照选择：事件时间之前生效的最新一版。
 *
 * 依据 02-ARCHITECTURE R-6：「取该步事件时间 `time` 之前生效的最新快照」。
 * 关键是**不能按 id 排序**——回填会补出 fetchedAt 更早但 id 更大的版本。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectSnapshot, selectSnapshotFor } from '../src/pricing/select.js'

const snap = (id, fetchedAt, provider = 'p') => ({ id, fetchedAt, provider, accountId: 'a' })

/* ── 时间比较 ─────────────────────────────────────────── */

test('选事件时间之前的最新一版', () => {
  const list = [
    snap('v1', '2026-12-01T00:00:00Z'),
    snap('v2', '2026-12-02T00:00:00Z'),
    snap('v3', '2026-12-03T00:00:00Z'),
  ]
  const r = selectSnapshot(list, '2026-12-02T12:00:00Z')
  assert.equal(r.ok, true)
  assert.equal(r.snapshot.id, 'v2')
})

test('事件时间早于所有快照 → 无适用版本', () => {
  const list = [snap('v1', '2026-12-02T00:00:00Z')]
  const r = selectSnapshot(list, '2026-12-01T00:00:00Z')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no-snapshot-before-event')
})

test('抓取时刻恰好等于事件时刻时算「之前」（<=）', () => {
  const list = [snap('v1', '2026-12-02T00:00:00.000Z')]
  const r = selectSnapshot(list, '2026-12-02T00:00:00.000Z')
  assert.equal(r.ok, true)
  assert.equal(r.snapshot.id, 'v1')
})

test('同一抓取时刻取 id 更大的', () => {
  const list = [
    snap('v1', '2026-12-02T00:00:00Z'),
    snap('v2', '2026-12-02T00:00:00Z'),
  ]
  const r = selectSnapshot(list, '2026-12-02T01:00:00Z')
  assert.equal(r.snapshot.id, 'v2')
})

/* ── 不能按 id 排序 ───────────────────────────────────── */

test('回填补出的高 id、早时间版本按时间生效，不按 id', () => {
  // v5 是后来回填的，fetchedAt 反而更早。事件时间在两者之间。
  const list = [
    snap('v2', '2026-12-01T00:00:00Z'),
    snap('v5', '2026-11-20T00:00:00Z'),
  ]
  const r = selectSnapshot(list, '2026-11-25T00:00:00Z')
  assert.equal(r.snapshot.id, 'v5', '应按时间选 v5，而不是「id 更大就是更新」')
})

test('时钟回拨：低 id 但晚时间的版本后生效', () => {
  const list = [
    snap('v9', '2026-11-01T00:00:00Z'),
    snap('v3', '2026-11-10T00:00:00Z'),
  ]
  const r = selectSnapshot(list, '2026-11-15T00:00:00Z')
  assert.equal(r.snapshot.id, 'v3', '晚抓取的 v3 才是最新生效版本')
})

/* ── 输入健壮性 ───────────────────────────────────────── */

test('空列表与 null 返回 no-snapshot', () => {
  for (const v of [[], null, undefined]) {
    const r = selectSnapshot(v, '2026-12-02T00:00:00Z')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'no-snapshot')
  }
})

test('非法事件时间返回 invalid-time', () => {
  const r = selectSnapshot([snap('v1', '2026-12-01T00:00:00Z')], 'not-a-date')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'invalid-time')
})

test('fetchedAt 不可解析的快照被跳过，不猜', () => {
  const list = [
    snap('v1', 'not-a-date'),
    snap('v2', '2026-12-01T00:00:00Z'),
  ]
  const r = selectSnapshot(list, '2026-12-02T00:00:00Z')
  assert.equal(r.snapshot.id, 'v2')
})

test('接受 Date 与毫秒数作为事件时间', () => {
  const list = [snap('v1', '2026-12-01T00:00:00Z')]
  assert.equal(selectSnapshot(list, new Date('2026-12-02T00:00:00Z')).snapshot.id, 'v1')
  assert.equal(selectSnapshot(list, Date.parse('2026-12-02T00:00:00Z')).snapshot.id, 'v1')
})

/* ── provider 作用域 ──────────────────────────────────── */

test('按 provider 过滤后再选，不跨 provider 比较', () => {
  const list = [
    snap('v1', '2026-12-01T00:00:00Z', 'alpha'),
    snap('v2', '2026-12-02T00:00:00Z', 'beta'),
  ]
  const r = selectSnapshotFor(list, { provider: 'alpha', at: '2026-12-03T00:00:00Z' })
  assert.equal(r.snapshot.id, 'v1', 'alpha 只有 v1')

  const r2 = selectSnapshotFor(list, { provider: 'beta', at: '2026-12-03T00:00:00Z' })
  assert.equal(r2.snapshot.id, 'v2')
})

test('provider 无匹配快照时明确报错', () => {
  const list = [snap('v1', '2026-12-01T00:00:00Z', 'alpha')]
  const r = selectSnapshotFor(list, { provider: 'gamma', at: '2026-12-03T00:00:00Z' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no-snapshot-for-provider')
})
