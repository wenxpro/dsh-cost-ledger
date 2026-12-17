/**
 * 账本写入：小时桶分组、幂等、封存。
 *
 * 用假的 domain 对象测试，不触碰宿主 storage。
 * 桶键规则见 04-DATA §2（`YYYYMMDDHH` UTC），封存见 §4 规则 3。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hourKey, isWritableRow, toLedgerEntry, createBucketSink, localDateOf } from '../src/ledger/write.js'
import { capabilities } from '../src/ledger/capabilities.js'
import { LedgerEntry } from '../src/domain/specs.js'

/** 记录 put 调用的假 domain。 */
function fakeDomain() {
  const store = new Map()
  const puts = []
  return {
    table(name) {
      assert.equal(name, 'buckets')
      return {
        get: (k) => store.get(k),
        put: async (k, v) => { puts.push(k); store.set(k, v) },
      }
    },
    _store: store,
    _puts: puts,
  }
}

const row = (over = {}) => ({
  sessionId: 's1',
  seq: 1,
  ts: '2026-12-02T10:34:56.000Z',
  provider: 'commandcode',
  model: 'deepseek/deepseek-v4.1-flash',
  usage: { tokens: { input: 100, output: 20 } },
  ...over,
})

/* ── 桶键 ─────────────────────────────────────────────── */

test('小时桶键是 YYYYMMDDHH（UTC）', () => {
  assert.equal(hourKey('2026-12-02T10:34:56.000Z'), '2026120210')
  assert.equal(hourKey('2026-01-05T00:00:00.000Z'), '2026010500')
  assert.equal(hourKey(new Date('2026-12-02T23:59:59.999Z')), '2026120223')
})

test('非法时间返回 null，不产生畸形键', () => {
  assert.equal(hourKey('not-a-date'), null)
  assert.equal(hourKey(undefined), null)
})

/* ── 行校验 ───────────────────────────────────────────── */

test('完整行可写', () => {
  assert.equal(isWritableRow(row()), true)
})

test('缺 sessionId / seq / ts / provider / model / usage 任一都不可写', () => {
  const cases = [
    { sessionId: '' },
    { seq: undefined },
    { seq: 1.5 },
    { ts: '' },
    { provider: undefined },
    { model: undefined },
    { usage: undefined },
    { usage: { tokens: null } },
  ]
  for (const patch of cases) {
    assert.equal(isWritableRow(row(patch)), false, JSON.stringify(patch))
  }
})

/* ── 行转换 ───────────────────────────────────────────── */

test('转换成 LedgerEntry 并通过 schema', () => {
  const e = toLedgerEntry(row({ usage: { tokens: { input: 4, output: 870, cacheRead: 100, cacheWrite: 39417 } } }))
  assert.equal(e.route.provider, 'commandcode')
  assert.equal(e.route.model, 'deepseek/deepseek-v4.1-flash')
  assert.equal(e.usage.tokens.cacheRead, 100)
  assert.equal(e.usage.tokens.cacheWrite, 39417)
  assert.equal(e.localDate, '2026-12-02')
  assert.doesNotThrow(() => LedgerEntry.parse(e))
})

test('写入时定稿：pricing/ledger 由调用方带来，这里不重算', () => {
  const pricing = {
    snapshotRef: { accountId: 'a', provider: 'p', id: 'v1' },
    ruleId: 'r', rates: null, modifiers: [], effective: { tokens: { input: 0.15 } },
  }
  const e = toLedgerEntry(row({ pricing, cost: { unit: 'usd', micro: 12345 } }))
  assert.deepEqual(e.pricing, pricing)
  assert.equal(e.cost.micro, 12345)
})

test('没有 pricing/ledger 时写成 null，不编造', () => {
  const e = toLedgerEntry(row())
  assert.equal(e.pricing, null)
  assert.equal(e.cost, null)
  assert.equal(e.shadowCost, null)
})

/* ── AC-DATA-12：全部字段可信时不写 provenance ─────────── */

test('全部字段可信时整行不出现 provenance 键', () => {
  const e = toLedgerEntry(row())
  assert.equal('provenance' in e, false, '不写空壳字段，否则每行多 2 字节以上')
  assert.equal(LedgerEntry.parse(e).provenance, undefined)
})

test('空 provenance 对象等价于缺省，不落盘', () => {
  const withEmpty = toLedgerEntry(row({ provenance: {} }))
  const without = toLedgerEntry(row())
  assert.equal('provenance' in withEmpty, false, '空对象与缺省等价（04-DATA 规则 11）')
  assert.equal(
    JSON.stringify(withEmpty).length,
    JSON.stringify(without).length,
    '行体积必须一致',
  )
})

test('有降级标注时 provenance 原样落盘', () => {
  const provenance = { 'usage.tokens.output': { from: 'estimated', estimator: 'tokenMeter/chars4' } }
  const e = toLedgerEntry(row({ provenance }))
  assert.deepEqual(e.provenance, provenance)
  assert.equal(LedgerEntry.parse(e).provenance['usage.tokens.output'].from, 'estimated')
})

test('落盘后的桶里没有空 provenance：逐行核对 JSON 键', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d })
  await sink([
    row({ seq: 1 }),
    row({ seq: 2, provenance: {} }),
    row({
      seq: 3,
      provenance: { cost: { from: 'unavailable', reason: 'no-snapshot-for-provider', recoverable: true } },
    }),
  ])

  const entries = d._store.get('2026120210').entries
  assert.equal(entries.length, 3)
  assert.equal('provenance' in entries[0], false, 'seq 1：全可信 → 无该键')
  assert.equal('provenance' in entries[1], false, 'seq 2：空对象 → 无该键')
  assert.equal(entries[2].provenance.cost.from, 'unavailable', 'seq 3：有降级 → 保留')

  const bytes = entries.map((e) => JSON.stringify(e).length)
  assert.equal(bytes[0], bytes[1], '可信行与空 provenance 行体积一致')
  for (const e of entries) {
    if ('provenance' in e) assert.ok(Object.keys(e.provenance).length > 0)
  }
})

/* ── 写入语义 ─────────────────────────────────────────── */

test('同一小时的批次合并进同一个桶', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d })
  const r = await sink([row({ seq: 1 }), row({ seq: 2 }), row({ seq: 3 })])
  assert.equal(r.written, 3)
  assert.deepEqual(d._puts, ['2026120210'])
  assert.equal(d._store.get('2026120210').entries.length, 3)
})

test('跨小时的批次分成多个桶', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d })
  const r = await sink([
    row({ seq: 1, ts: '2026-12-02T10:00:00.000Z' }),
    row({ seq: 2, ts: '2026-12-02T11:00:00.000Z' }),
  ])
  assert.equal(r.written, 2)
  assert.deepEqual(d._puts.sort(), ['2026120210', '2026120211'])
})

test('追加到已有桶时保留原有行', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d })
  await sink([row({ seq: 1 })])
  await sink([row({ seq: 2 })])
  const bucket = d._store.get('2026120210')
  assert.equal(bucket.entries.length, 2)
  assert.deepEqual(bucket.entries.map((e) => e.seq), [1, 2])
})

test('桶内已存在的 (sessionId, seq) 被跳过——重放不重复', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d })
  await sink([row({ seq: 1 })])
  const r = await sink([row({ seq: 1 }), row({ seq: 2 })])
  assert.equal(r.written, 1)
  assert.equal(r.skipped, 1)
  assert.equal(d._store.get('2026120210').entries.length, 2)
})

test('封存的桶不再追加，计入 skipped', async () => {
  const d = fakeDomain()
  d._store.set('2026120210', { hour: '2026120210', sealed: true, entries: [] })
  const sink = createBucketSink({ domain: d })
  const r = await sink([row({ seq: 1 })])
  assert.equal(r.written, 0)
  assert.equal(r.skipped, 1)
  assert.deepEqual(d._puts, [], '不应写封存的桶')
})

test('非法行计入 skipped，不阻塞同批其他行', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d })
  const r = await sink([row({ seq: 1 }), row({ seq: 2, provider: undefined })])
  assert.equal(r.written, 1)
  assert.equal(r.skipped, 1)
})

test('空批次立即返回，不调用 domain', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d })
  assert.deepEqual(await sink([]), { written: 0, skipped: 0 })
  assert.deepEqual(d._puts, [])
})

test('enrich 可以补 role/lane/ledger', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({
    domain: d,
    enrich: (r) => ({ ...r, cost: { unit: 'usd', micro: 999 } }),
  })
  await sink([row({ seq: 1 })])
  assert.equal(d._store.get('2026120210').entries[0].cost.micro, 999)
})

test('domain 缺失时构造即报错', () => {
  assert.throws(() => createBucketSink({}), /domain is required/)
})

/* ── 计价接入：写入时定稿（R-6 / AC-DATA-02）─────────── */

import { settle } from '../src/ledger/settle.js'
import { selectSnapshotFor } from '../src/pricing/select.js'

const SNAP = {
  id: 'v1',
  accountId: 'commandcode',
  provider: 'commandcode',
  fetchedAt: '2026-11-01T00:00:00Z',
  rules: [{
    id: 'flash',
    when: { model: ['deepseek/deepseek-v4.1-flash'] },
    rates: { tokens: { input: 0.15, output: 0.6, cacheRead: 0.003 } },
  }],
}

/** 与 index.js 的 enrichWithPricing 同构：选快照 → settle → 带上 pricing/ledger。 */
const enrichRow = (row, snapshots) => {
  const picked = selectSnapshotFor(snapshots, { provider: row.provider, at: row.ts })
  if (!picked.ok) return row
  const s = picked.snapshot
  const priced = settle({
    snapshot: s,
    model: row.model,
    usage: row.usage,
    snapshotRef: { accountId: s.accountId, provider: s.provider, id: s.id },
  })
  if (!priced.ok) return row
  return { ...row, pricing: priced.pricing, cost: priced.cost }
}

test('enrich 在写入时计价并把 pricing/ledger 固化进行里', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d, enrich: (r) => enrichRow(r, [SNAP]) })
  await sink([row({ seq: 1, provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash',
    usage: { tokens: { input: 1_000_000, output: 0 } } })])
  const entry = d._store.get('2026120210').entries[0]
  // 1e6 × 0.15 = 150000 微
  assert.equal(entry.cost.micro, 150_000)
  assert.equal(entry.pricing.ruleId, 'flash')
  assert.equal(entry.pricing.snapshotRef.id, 'v1')
  assert.equal(entry.pricing.effective.tokens.input, 0.15)
})

test('无适用快照时 pricing/ledger 保持 null，不编造金额', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d, enrich: (r) => enrichRow(r, []) })
  await sink([row({ seq: 1 })])
  const entry = d._store.get('2026120210').entries[0]
  assert.equal(entry.cost, null)
  assert.equal(entry.pricing, null)
})

test('计价失败（缺单价）时保留 null，不写 0', async () => {
  const d = fakeDomain()
  const noCacheRate = {
    ...SNAP,
    rules: [{ ...SNAP.rules[0], rates: { tokens: { input: 0.15, output: 0.6 } } }],
  }
  const sink = createBucketSink({ domain: d, enrich: (r) => enrichRow(r, [noCacheRate]) })
  await sink([row({ seq: 1, provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash',
    usage: { tokens: { input: 100, output: 10, cacheRead: 5000 } } })])
  const entry = d._store.get('2026120210').entries[0]
  assert.equal(entry.cost, null, '缺缓存价应整行为 null，不是 0')
  assert.equal(entry.pricing, null)
})

test('固化后的行价格变了也不重算（写入时定稿）', async () => {
  const d = fakeDomain()
  const sinkA = createBucketSink({ domain: d, enrich: (r) => enrichRow(r, [SNAP]) })
  await sinkA([row({ seq: 1, provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash',
    usage: { tokens: { input: 1_000_000, output: 0 } } })])
  const before = d._store.get('2026120210').entries[0].cost.micro

  // 换一张贵一倍的快照再写同一行（不同 seq）
  const pricier = {
    ...SNAP,
    id: 'v2',
    fetchedAt: '2026-12-01T00:00:00Z',
    rules: [{ ...SNAP.rules[0], rates: { tokens: { input: 0.3, output: 1.2, cacheRead: 0.006 } } }],
  }
  const sinkB = createBucketSink({ domain: d, enrich: (r) => enrichRow(r, [SNAP, pricier]) })
  await sinkB([row({ seq: 2, provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash',
    usage: { tokens: { input: 1_000_000, output: 0 } } })])

  const entries = d._store.get('2026120210').entries
  assert.equal(entries[0].cost.micro, before, '旧行不变')
  assert.equal(entries[1].cost.micro, 300_000, '新行按新价')
  assert.notEqual(entries[0].pricing.snapshotRef.id, entries[1].pricing.snapshotRef.id)
})

/* ── 架构收敛后的三处拼接修复（ADR-0013 评审发现）──── */

test('USD 结算同时写 asUsdMicro，使跨池合计可用', () => {
  const s = settle({
    snapshot: SNAP,
    model: 'deepseek/deepseek-v4.1-flash',
    usage: { tokens: { input: 1000, output: 0 } },
  })
  assert.equal(s.ok, true)
  assert.equal(s.cost.unit, 'usd')
  assert.equal(s.cost.micro, 150)
  assert.equal(s.cost.asUsdMicro, 150, 'usd 单位下 asUsdMicro 与 micro 等值')
})

test('非 USD 单位不伪造 asUsdMicro', () => {
  const s = settle({
    snapshot: SNAP,
    model: 'deepseek/deepseek-v4.1-flash',
    usage: { tokens: { input: 1000, output: 0 } },
    unit: 'ccu:anthropic',
  })
  assert.equal(s.cost.asUsdMicro, undefined, '换算率未知时缺省，不能自证')
})

test('asUsdMicro 使 capabilities().crossPoolTotal 为真', () => {
  const s = settle({
    snapshot: SNAP, model: 'deepseek/deepseek-v4.1-flash',
    usage: { tokens: { input: 1000, output: 0 } },
  })
  const entry = toLedgerEntry({
    sessionId: 's', seq: 1, ts: '2026-12-02T10:00:00Z',
    provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash',
    usage: { tokens: { input: 1000, output: 0 } }, cost: s.cost, pricing: s.pricing,
  })
  assert.equal(capabilities(entry).crossPoolTotal, true)
})

test('provenance 随行落盘，不被丢弃', () => {
  const prov = { pricing: { from: 'unavailable', reason: 'PRICING_NO_RULE', recoverable: true } }
  const e = toLedgerEntry({
    sessionId: 's', seq: 1, ts: '2026-12-02T10:00:00Z',
    provider: 'p', model: 'm', usage: { tokens: { input: 1, output: 1 } }, provenance: prov,
  })
  assert.deepEqual(e.provenance, prov)
  assert.doesNotThrow(() => LedgerEntry.parse(e))
})

test('无 provenance 时不写空对象，保持行体积', () => {
  const e = toLedgerEntry({
    sessionId: 's', seq: 1, ts: '2026-12-02T10:00:00Z',
    provider: 'p', model: 'm', usage: { tokens: { input: 1, output: 1 } },
  })
  assert.equal(e.provenance, undefined)
})

test('localDate 按配置时区计算，不是 UTC 截断', () => {
  // 2026-12-02T23:30Z 在上海是 12-03 07:30
  assert.equal(localDateOf('2026-12-02T23:30:00Z', 'Asia/Shanghai'), '2026-12-03')
  assert.equal(localDateOf('2026-12-02T23:30:00Z', 'UTC'), '2026-12-02')
  // 柏林冬季 UTC+1
  assert.equal(localDateOf('2026-12-02T23:30:00Z', 'Europe/Berlin'), '2026-12-03')
})

test('localDate 时区非法时回退 UTC，不抛错', () => {
  assert.equal(localDateOf('2026-12-02T10:00:00Z', 'Not/AZone'), '2026-12-02')
})

test('toLedgerEntry 使用传入时区而非 UTC 截断', () => {
  const e = toLedgerEntry(
    { sessionId: 's', seq: 1, ts: '2026-12-02T23:30:00Z', provider: 'p', model: 'm',
      usage: { tokens: { input: 1, output: 1 } } },
    { timeZone: 'Asia/Shanghai' },
  )
  assert.equal(e.localDate, '2026-12-03')
})

test('createBucketSink 写入时用配置时区定稿 localDate', async () => {
  const d = fakeDomain()
  const sink = createBucketSink({ domain: d, timeZone: 'Asia/Shanghai' })
  await sink([row({ ts: '2026-12-02T23:30:00Z' })])
  const entry = d._store.get('2026120223').entries[0]
  assert.equal(entry.localDate, '2026-12-03')
})
