import test from 'node:test'
import assert from 'node:assert/strict'

import { shadowCostOf, savingsOf } from '../src/ledger/shadow.js'
import { selectSnapshotFor } from '../src/pricing/select.js'

/**
 * AC-DATA-08：影子成本 = 同 token 按 preferred 路线**当时**价格；缺失 → null。
 */

/** 造一份只含一条规则的最小快照。 */
const snap = (provider, rates, { id = 'v1', fetchedAt = '2026-01-01T00:00:00Z' } = {}) => ({
  id,
  accountId: provider,
  provider,
  fetchedAt,
  rules: [{ id: `${provider}:r`, when: { model: ['m'] }, rates: { tokens: rates } }],
})

const USAGE = { tokens: { input: 1_000_000, output: 0 } }

test('影子成本按 preferred 路线计价', () => {
  const r = shadowCostOf({
    usage: USAGE,
    preferredRoute: { provider: 'exp', model: 'm' },
    snapshots: [snap('exp', { input: 5 })],
    selectSnapshot: selectSnapshotFor,
    at: '2026-06-01T00:00:00Z',
  })

  assert.equal(r.ok, true)
  assert.equal(r.shadowCost.micro, 5_000_000, '5 USD/M × 1M = 5000000 微')
  assert.equal(r.shadowCost.unit, 'usd')
})

test('没有 preferred 路线时不编造影子成本', () => {
  // 用户没区分 preferred / recommended 时，不存在「如果没切」这个反事实。
  const r = shadowCostOf({
    usage: USAGE,
    preferredRoute: null,
    snapshots: [snap('exp', { input: 1 })],
    selectSnapshot: selectSnapshotFor,
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SHADOW_NO_PREFERRED')
})

test('找不到当时快照时返回 null 而不是 0', () => {
  // `null` 表示「算不出」，0 表示「免费」。用 0 会让节省额虚高到全部。
  const r = shadowCostOf({
    usage: USAGE,
    preferredRoute: { provider: 'missing', model: 'm' },
    snapshots: [snap('other', { input: 1 })],
    selectSnapshot: selectSnapshotFor,
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SHADOW_NO_SNAPSHOT')
})

test('preferred 快照里没有该模型的规则时返回 PRICING_NO_RULE', () => {
  const r = shadowCostOf({
    usage: USAGE,
    preferredRoute: { provider: 'exp', model: 'unknown-model' },
    snapshots: [snap('exp', { input: 1 })],
    selectSnapshot: selectSnapshotFor,
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_NO_RULE')
})

test('用「当时」的快照，不是最新快照', () => {
  // 关键判据：价格变了，影子成本要跟着当时的价格走，否则回放不可复现。
  const old = snap('exp', { input: 1 }, { id: 'v1', fetchedAt: '2026-01-01T00:00:00Z' })
  const fresh = snap('exp', { input: 9 }, { id: 'v2', fetchedAt: '2026-11-01T00:00:00Z' })
  const snapshots = [old, fresh]

  const atOld = shadowCostOf({
    usage: USAGE, preferredRoute: { provider: 'exp', model: 'm' },
    snapshots, selectSnapshot: selectSnapshotFor, at: '2026-03-01T00:00:00Z',
  })
  const atNew = shadowCostOf({
    usage: USAGE, preferredRoute: { provider: 'exp', model: 'm' },
    snapshots, selectSnapshot: selectSnapshotFor, at: '2026-12-01T00:00:00Z',
  })

  assert.equal(atOld.shadowCost.micro, 1_000_000, '当时用的是 v1 的价')
  assert.equal(atNew.shadowCost.micro, 9_000_000, '后来用 v2 的价')
})

test('缓存读单独计价，不按 input 替代', () => {
  // 缺 cacheRead 会让影子成本失真；这里验证它真的用 cacheRead 的单价。
  const r = shadowCostOf({
    usage: { tokens: { input: 1_000_000, cacheRead: 1_000_000 } },
    preferredRoute: { provider: 'exp', model: 'm' },
    snapshots: [snap('exp', { input: 1, cacheRead: 0.1 })],
    selectSnapshot: selectSnapshotFor,
    at: '2026-06-01T00:00:00Z',
  })
  assert.equal(r.ok, true)
  assert.equal(r.shadowCost.micro, 1_100_000, '1M×1 + 1M×0.1 = 1.1 USD')
})

test('计价上下文（时段）会传给影子计价', () => {
  const s = {
    id: 'v1', accountId: 'exp', provider: 'exp', fetchedAt: '2026-01-01T00:00:00Z',
    rules: [
      { id: 'r:off', when: { model: ['m'], window: 'offPeak' }, rates: { tokens: { input: 1 } } },
      { id: 'r:peak', when: { model: ['m'], window: 'peak' }, rates: { tokens: { input: 3 } } },
    ],
  }
  const off = shadowCostOf({
    usage: USAGE, preferredRoute: { provider: 'exp', model: 'm' },
    snapshots: [s], selectSnapshot: selectSnapshotFor, at: '2026-06-01T00:00:00Z',
    ctx: { window: 'offPeak' },
  })
  const peak = shadowCostOf({
    usage: USAGE, preferredRoute: { provider: 'exp', model: 'm' },
    snapshots: [s], selectSnapshot: selectSnapshotFor, at: '2026-06-01T00:00:00Z',
    ctx: { window: 'peak' },
  })

  assert.equal(off.shadowCost.micro, 1_000_000)
  assert.equal(peak.shadowCost.micro, 3_000_000)
})

test('缺少选择函数时明确报错，不静默返回 null', () => {
  const r = shadowCostOf({
    usage: USAGE,
    preferredRoute: { provider: 'exp', model: 'm' },
    snapshots: [],
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SHADOW_NO_SELECTOR')
})

/* ── 节省额 ── */

test('savingsOf: 实际比影子便宜时为正（切换省了钱）', () => {
  // 实际花 1000，若没切要花 3000 → 省 2000。
  const s = savingsOf({ unit: 'usd', micro: 1000 }, { unit: 'usd', micro: 3000 })
  assert.deepEqual(s, { unit: 'usd', micro: 2000 })
})

test('savingsOf: 实际比影子贵时为负', () => {
  // 切到更贵的路线：实际 3000，若没切只要 1000 → 亏 2000。
  const s = savingsOf({ unit: 'usd', micro: 3000 }, { unit: 'usd', micro: 1000 })
  assert.deepEqual(s, { unit: 'usd', micro: -2000 })
})

test('savingsOf: 两者相同时节省为 0', () => {
  const s = savingsOf({ unit: 'usd', micro: 1000 }, { unit: 'usd', micro: 1000 })
  assert.deepEqual(s, { unit: 'usd', micro: 0 }, '走了 preferred 本身，节省额应为 0')
})

test('savingsOf: 缺任一侧时返回 null', () => {
  assert.equal(savingsOf(null, { unit: 'usd', micro: 1 }), null)
  assert.equal(savingsOf({ unit: 'usd', micro: 1 }, null), null)
})

test('savingsOf: 跨单位不硬算', () => {
  // credits 与 usd 的换算率不是本模块能决定的，硬算会给出看起来精确的错数。
  const s = savingsOf({ unit: 'credits:cc', micro: 1000 }, { unit: 'usd', micro: 500 })
  assert.equal(s, null)
})

test('savingsOf: 金额形状非法时返回 null', () => {
  assert.equal(savingsOf({ unit: '', micro: 1 }, { unit: 'usd', micro: 1 }), null)
  assert.equal(savingsOf({ unit: 'usd', micro: NaN }, { unit: 'usd', micro: 1 }), null)
})
