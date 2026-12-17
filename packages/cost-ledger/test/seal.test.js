/**
 * 封存：整点后把已走完的小时桶标 sealed。
 *
 * 依据 04-DATA §4 规则 3：过点后 `sealed = true`，迟到事件走 backfill。
 * 封存不删数据，只禁止实时追加。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hourEndMs, planSealing, sealBuckets } from '../src/ledger/seal.js'

const bucket = (hour, entries = [], sealed = false) => ({ hour, sealed, entries })

function fakeDomain(buckets) {
  const store = new Map(Object.entries(buckets))
  const puts = []
  return {
    table(name) {
      assert.equal(name, 'buckets')
      return {
        get: (k) => store.get(k),
        entries: () => store.entries(),
        put: async (k, v) => { puts.push(k); store.set(k, v) },
      }
    },
    _store: store,
    _puts: puts,
  }
}

/* ── 小时结束时刻 ─────────────────────────────────────── */

test('hourEndMs 返回该小时的下一个整点', () => {
  assert.equal(hourEndMs('2026120210'), Date.UTC(2026, 11, 2, 11))
  assert.equal(hourEndMs('2026010100'), Date.UTC(2026, 0, 1, 1))
  assert.equal(hourEndMs('2026123123'), Date.UTC(2027, 0, 1, 0), '跨年')
})

test('非法键返回 null', () => {
  for (const bad of ['', '2026', 'abcdefgh', null, undefined, '202612021']) {
    assert.equal(hourEndMs(bad), null, String(bad))
  }
})

/* ── 封存计划（纯函数）───────────────────────────────── */

test('整点之后才封存：本小时未结束不封', () => {
  const buckets = [['2026120210', bucket('2026120210')]]
  // 10:30，本小时尚未走完
  const r = planSealing(buckets, Date.UTC(2026, 11, 2, 10, 30))
  assert.deepEqual(r.toSeal, [])
})

test('恰好整点时封存（end <= at）', () => {
  const buckets = [['2026120210', bucket('2026120210')]]
  const r = planSealing(buckets, Date.UTC(2026, 11, 2, 11))
  assert.deepEqual(r.toSeal, ['2026120210'])
})

test('已封存的桶不重复封', () => {
  const buckets = [
    ['2026120209', bucket('2026120209', [], true)],
    ['2026120210', bucket('2026120210')],
  ]
  const r = planSealing(buckets, Date.UTC(2026, 11, 2, 12))
  assert.deepEqual(r.toSeal, ['2026120210'])
  assert.deepEqual(r.alreadySealed, ['2026120209'])
})

test('非法键单独归类，不影响其他', () => {
  const buckets = [
    ['bad-key', bucket('bad-key')],
    ['2026120210', bucket('2026120210')],
  ]
  const r = planSealing(buckets, Date.UTC(2026, 11, 2, 12))
  assert.deepEqual(r.toSeal, ['2026120210'])
  assert.deepEqual(r.invalid, ['bad-key'])
})

test('非法时刻返回空计划，不误封', () => {
  const buckets = [['2026120210', bucket('2026120210')]]
  const r = planSealing(buckets, 'not-a-time')
  assert.deepEqual(r.toSeal, [])
})

/* ── 执行封存 ─────────────────────────────────────────── */

test('只 put 需要改动的桶，不碰其他', async () => {
  const d = fakeDomain({
    '2026120209': bucket('2026120209', [{ seq: 1 }]),
    '2026120210': bucket('2026120210', [{ seq: 2 }]),
    '2026120211': bucket('2026120211', [{ seq: 3 }]),
  })
  // 11:00 整点：09、10 都已走完，11 刚开始
  const r = await sealBuckets(d, Date.UTC(2026, 11, 2, 11))
  assert.equal(r.sealed, 2)
  assert.deepEqual(d._puts, ['2026120209', '2026120210'])
  assert.equal(d._store.get('2026120209').sealed, true)
  assert.equal(d._store.get('2026120210').sealed, true)
  assert.equal(d._store.get('2026120211').sealed, false, '未结束的不封')
})

test('封存保留原有 entries', async () => {
  const entries = [{ seq: 1 }, { seq: 2 }]
  const d = fakeDomain({ '2026120210': bucket('2026120210', entries) })
  await sealBuckets(d, Date.UTC(2026, 11, 3))
  const b = d._store.get('2026120210')
  assert.equal(b.sealed, true)
  assert.deepEqual(b.entries, entries)
})

test('重复封存是幂等的', async () => {
  const d = fakeDomain({ '2026120210': bucket('2026120210') })
  await sealBuckets(d, Date.UTC(2026, 11, 3))
  const r2 = await sealBuckets(d, Date.UTC(2026, 11, 3))
  assert.equal(r2.sealed, 0)
  assert.equal(r2.alreadySealed, 1)
  assert.equal(d._puts.length, 1, '第二次不应再 put')
})

test('空集合正常返回', async () => {
  const d = fakeDomain({})
  const r = await sealBuckets(d, Date.UTC(2026, 11, 3))
  assert.equal(r.sealed, 0)
  assert.deepEqual(d._puts, [])
})

test('domain 缺失时报错', async () => {
  await assert.rejects(() => sealBuckets(null, Date.UTC(2026, 11, 3)), /domain is required/)
})

/* ── 与写入的配合 ─────────────────────────────────────── */

test('封存后实时写入被拒，迟到行走 backfill（由调用方分支）', async () => {
  const d = fakeDomain({ '2026120210': bucket('2026120210', [{ seq: 1 }]) })
  await sealBuckets(d, Date.UTC(2026, 11, 3))

  // createBucketSink 在桶 sealed 时会跳过——这是 write.js 的行为
  const { createBucketSink } = await import('../src/ledger/write.js')
  const sink = createBucketSink({ domain: d })
  const r = await sink([{
    sessionId: 's', seq: 2, ts: '2026-12-02T10:30:00.000Z',
    provider: 'p', model: 'm', usage: { tokens: { input: 1, output: 1 } },
  }])
  assert.equal(r.written, 0)
  assert.equal(r.skipped, 1)
  assert.equal(d._store.get('2026120210').entries.length, 1, '封存后不再追加')
})
