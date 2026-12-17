/**
 * AC-DATA-13：写失败 / 队列溢出 → audit 记 `LedgerGap`，`lostCount` 与实际缺口一致。
 *
 * 判据来自 04-DATA §4 规则 13 与 §3 的 `LedgerGap` 形状。
 * 用假 domain 测试，不触碰宿主 storage。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  monthKeyOf, makeLedgerGap, auditEntryOf, appendAudit, createGapRecorder,
} from '../src/ledger/gaps.js'
import { AuditBucket, LedgerGap } from '../src/domain/specs.js'
import { createQueue } from '../src/plugin/queue.js'

/** 记录 put 的假 domain；`failPut` 让写入抛错。 */
function fakeDomain({ failPut = false } = {}) {
  const store = new Map()
  const puts = []
  return {
    table(name) {
      assert.equal(name, 'audit')
      return {
        get: (k) => store.get(k),
        put: async (k, v) => {
          if (failPut) throw new Error('disk full')
          puts.push(k)
          store.set(k, v)
        },
      }
    },
    _store: store,
    _puts: puts,
  }
}

const flush = () => new Promise((r) => setImmediate(r))

/* ── 月桶键 ───────────────────────────────────────────── */

test('审计月桶键是 YYYYMM（UTC）', () => {
  assert.equal(monthKeyOf('2026-12-02T10:34:56.000Z'), '202612')
  assert.equal(monthKeyOf(new Date('2027-01-01T00:00:00.000Z')), '202701')
})

test('非法时间返回 null，不产生畸形键', () => {
  assert.equal(monthKeyOf('not-a-date'), null)
})

/* ── 缺口形状 ─────────────────────────────────────────── */

test('缺口通过 LedgerGap schema 校验', () => {
  const gap = makeLedgerGap('queue-overflow', {
    rows: [{ ts: '2026-12-02T10:00:00.000Z' }],
  })
  assert.doesNotThrow(() => LedgerGap.parse(gap))
  assert.equal(gap.kind, 'queue-overflow')
  assert.equal(gap.lostCount, 1)
  assert.equal(gap.recoverable, true)
  assert.deepEqual(gap.window, { from: '2026-12-02T10:00:00.000Z', to: '2026-12-02T10:00:00.000Z' })
})

test('lostCount 默认等于行数，也可显式给出（行与被丢次数不同时）', () => {
  const rows = [{ ts: '2026-12-02T10:00:00.000Z' }, { ts: '2026-12-02T10:05:00.000Z' }]
  assert.equal(makeLedgerGap('write-failed', { rows }).lostCount, 2)
  assert.equal(makeLedgerGap('write-failed', { rows, lostCount: 7 }).lostCount, 7)
})

test('缺口窗口取被丢行的最早与最晚时刻', () => {
  const gap = makeLedgerGap('queue-overflow', {
    rows: [
      { ts: '2026-12-02T10:05:00.000Z' },
      { ts: '2026-12-02T10:00:00.000Z' },
      { ts: '2026-12-02T10:09:00.000Z' },
    ],
  })
  assert.equal(gap.window.from, '2026-12-02T10:00:00.000Z')
  assert.equal(gap.window.to, '2026-12-02T10:09:00.000Z')
})

test('没有可用时间时不编造窗口，返回 null', () => {
  assert.equal(makeLedgerGap('queue-overflow', { rows: [] }), null)
  assert.equal(makeLedgerGap('queue-overflow', { rows: [{ ts: 'bad' }] }), null)
  assert.equal(makeLedgerGap('queue-overflow', { rows: [{ ts: '2026-12-02T10:00:00.000Z' }], lostCount: 0 }), null)
})

test('affectedBuckets 存在时去重排序，缺省时不出现该字段', () => {
  const rows = [{ ts: '2026-12-02T10:00:00.000Z' }]
  const withBuckets = makeLedgerGap('write-failed', { rows, affectedBuckets: ['2026120211', '2026120210', '2026120211'] })
  assert.deepEqual(withBuckets.affectedBuckets, ['2026120210', '2026120211'])
  assert.equal('affectedBuckets' in makeLedgerGap('write-failed', { rows }), false)
})

test('审计条目带 reason 与 detail.gap，通过 AuditEntry 校验', () => {
  const gap = makeLedgerGap('queue-overflow', { rows: [{ ts: '2026-12-02T10:00:00.000Z' }] })
  const entry = auditEntryOf(gap, { id: 'x' })
  assert.equal(entry.kind, 'ledger-gap')
  assert.equal(entry.actor, 'system')
  assert.equal(entry.reason, 'queue-overflow')
  assert.deepEqual(entry.detail.gap, gap)
  assert.doesNotThrow(() => AuditBucket.parse({ month: '202612', entries: [entry] }))
})

/* ── 月桶追加 ─────────────────────────────────────────── */

test('appendAudit 按 YYYYMM 分桶并保留原有条目', async () => {
  const d = fakeDomain()
  const row = { ts: '2026-12-02T10:00:00.000Z' }
  const first = auditEntryOf(makeLedgerGap('queue-overflow', { rows: [row] }), { id: 'a' })
  const second = auditEntryOf(makeLedgerGap('queue-overflow', { rows: [row] }), { id: 'b' })
  await appendAudit(d, [first])
  await appendAudit(d, [second])

  // 追加是读-改-写：同一个桶被 put 两次，但第二次带着前一条。
  assert.deepEqual(d._puts, ['202612', '202612'])
  const bucket = d._store.get('202612')
  assert.equal(bucket.month, '202612')
  assert.deepEqual(bucket.entries.map((e) => e.id), ['a', 'b'])
  assert.doesNotThrow(() => AuditBucket.parse(bucket))
})

test('跨月的条目写进各自的月桶', async () => {
  const d = fakeDomain()
  const atDec = '2026-12-31T23:00:00.000Z'
  const atJan = '2027-01-01T01:00:00.000Z'
  await appendAudit(d, [
    auditEntryOf(makeLedgerGap('queue-overflow', { rows: [{ ts: atDec }], at: atDec }), { id: 'a' }),
    auditEntryOf(makeLedgerGap('queue-overflow', { rows: [{ ts: atJan }], at: atJan }), { id: 'b' }),
  ])
  assert.deepEqual(d._puts.sort(), ['202612', '202701'])
  assert.equal(d._store.get('202612').entries[0].id, 'a')
  assert.equal(d._store.get('202701').entries[0].id, 'b')
})

test('月桶按条目时刻 at 分组，不按缺口窗口分组', async () => {
  // 缺口的 window 指向历史时刻（行本该落的位置），而 at 是「发现缺口的时刻」。
  // 审计归到发现月份，否则补记上月缺口会写进已封存的旧月桶。
  const d = fakeDomain()
  const gap = makeLedgerGap('write-failed', {
    rows: [{ ts: '2026-11-30T23:00:00.000Z' }],
    at: '2026-12-01T00:30:00.000Z',
  })
  await appendAudit(d, [auditEntryOf(gap, { id: 'a' })])
  assert.deepEqual(d._puts, ['202612'])
  assert.equal(d._store.get('202612').entries[0].detail.gap.window.from, '2026-11-30T23:00:00.000Z')
})

/* ── 记录器 ───────────────────────────────────────────── */

test('lostCount 与实际缺口一致：丢 N 行累计 N', () => {
  const rec = createGapRecorder()
  for (let i = 0; i < 3; i += 1) {
    rec.onOverflow({ dropped: { ts: `2026-12-02T10:0${i}:00.000Z` } })
  }
  assert.equal(rec.stats.gaps, 3)
  assert.equal(rec.stats.lostCount, 3, '每条缺口 lostCount = 1，累计 3')
  assert.equal(rec.last.kind, 'queue-overflow')
})

test('没有行可丢时不记缺口（不虚报）', () => {
  const rec = createGapRecorder()
  assert.equal(rec.onOverflow({}), null)
  assert.equal(rec.onAbandoned([]), null)
  assert.equal(rec.stats.gaps, 0)
})

test('domain 可用时写入 audit 月桶', async () => {
  const d = fakeDomain()
  const rec = createGapRecorder({ getDomain: () => d })
  rec.onOverflow({ dropped: { ts: '2026-12-02T10:00:00.000Z' } })
  await flush()

  const bucket = d._store.get('202612')
  assert.equal(bucket.entries.length, 1)
  assert.equal(bucket.entries[0].kind, 'ledger-gap')
  assert.equal(bucket.entries[0].detail.gap.lostCount, 1)
})

test('getDomain 现取：创建时还没有 domain，后来打开也能写', async () => {
  let domain = null
  const rec = createGapRecorder({ getDomain: () => domain })

  rec.onOverflow({ dropped: { ts: '2026-12-02T10:00:00.000Z' } })
  await flush()
  assert.equal(rec.stats.gaps, 1, '计数照记')

  const d = fakeDomain()
  domain = d
  rec.onOverflow({ dropped: { ts: '2026-12-02T10:01:00.000Z' } })
  await flush()
  assert.equal(d._store.get('202612').entries.length, 1, '只有第二条落到盘上')
})

test('审计写失败不抛，只计数并告警', async () => {
  const warns = []
  const rec = createGapRecorder({
    getDomain: () => fakeDomain({ failPut: true }),
    logger: { warn: (m) => warns.push(m) },
  })
  rec.onOverflow({ dropped: { ts: '2026-12-02T10:00:00.000Z' } })
  await flush()

  assert.equal(rec.stats.writeFailures, 1)
  assert.match(warns[0], /ledger-gap audit write failed/)
  assert.equal(rec.stats.gaps, 1, '缺口本身仍被记下')
})

/* ── 与队列联动：端到端 ────────────────────────────────── */

test('队列溢出：lostCount 等于被丢弃的行数', async () => {
  const rec = createGapRecorder()
  const q = createQueue({
    batchSize: 1_000,
    flushIntervalMs: 0,
    sink: async () => ({ written: 0 }),
    maxPending: 3,
    onOverflow: (info) => rec.onOverflow(info),
  })

  for (let i = 0; i < 6; i += 1) {
    q.push({ key: `s:${i}`, value: { sessionId: 's', seq: i, ts: `2026-12-02T10:0${i}:00.000Z` } })
  }

  assert.equal(q.stats.dropped, 3, '上限 3，推 6 条应丢 3 条')
  assert.equal(rec.stats.gaps, 3)
  assert.equal(rec.stats.lostCount, 3, '缺口总数必须等于实际丢弃数')
})

test('队列关闭后仍留在队列里的行才记缺口，平时 flush 失败不记', async () => {
  let fails = true
  const rec = createGapRecorder()
  const q = createQueue({
    batchSize: 10,
    flushIntervalMs: 0,
    sink: async (batch) => (fails ? { written: 0, error: 'disk full' } : { written: batch.length }),
  })

  q.push({ key: 'a', value: { ts: '2026-12-02T10:00:00.000Z' } })
  await q.flush()
  assert.equal(q.stats.failedBatches, 1)
  assert.equal(rec.stats.gaps, 0, 'flush 失败只是退回重试，不是缺口')

  // 关闭时仍失败 → 此刻行被真正放弃
  await q.close()
  const lost = q.abandoned()
  assert.equal(lost.length, 1)
  rec.onAbandoned(lost)
  assert.equal(rec.stats.gaps, 1)
  assert.equal(rec.stats.lostCount, 1)
  assert.equal(rec.last.kind, 'write-failed')

  // 反例：关闭时写入成功，队列里没有残留 → 不记缺口
  fails = false
  const ok = createQueue({ batchSize: 10, flushIntervalMs: 0, sink: async (b) => ({ written: b.length }) })
  const rec2 = createGapRecorder()
  ok.push({ key: 'b', value: { ts: '2026-12-02T10:00:00.000Z' } })
  await ok.close()
  assert.deepEqual(ok.abandoned(), [])
  if (ok.abandoned().length > 0) rec2.onAbandoned(ok.abandoned())
  assert.equal(rec2.stats.gaps, 0)
})
