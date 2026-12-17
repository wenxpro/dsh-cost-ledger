/**
 * AC-COMPLIANCE-01：导出默认脱敏会话 id（T-6、04-DATA §8/§9）。
 *
 * 判据只有一句「默认脱敏」，但要能证明三件事：
 *   1. 默认导出里**找不到**原始会话 id；
 *   2. 显式开关才输出原值，且开关不改变其他字段；
 *   3. 脱敏稳定（同一会话多次导出的哈希前缀一致），否则跨文件无法关联。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  EXPORT_VERSION, SESSION_HASH_LEN, hashSessionId, redactEntry, redactAudit,
  snapshotRefsOf, pickReferencedSnapshots, buildExport, parseRange, inRange,
} from '../src/ledger/export.js'

const SID = 'sess-9f3a1c2e-very-distinctive-id'

const entry = (over = {}) => ({
  sessionId: SID,
  seq: 1,
  ts: '2026-12-02T10:00:00Z',
  role: 'execute',
  lane: 'recommended',
  route: { provider: 'p', model: 'm' },
  usage: { tokens: { input: 10, output: 5 } },
  pricing: { snapshotRef: { accountId: 'a', provider: 'p', id: 'v1' }, ruleId: 'r', rates: null, modifiers: [], effective: null },
  cost: { unit: 'usd', micro: 100 },
  source: 'live',
  ...over,
})

/* ── 哈希 ─────────────────────────────────────────────── */

test('哈希是定长十六进制前缀，不含原值', () => {
  const h = hashSessionId(SID)
  assert.equal(h.length, SESSION_HASH_LEN)
  assert.match(h, /^[0-9a-f]+$/)
  assert.equal(SID.includes(h), false)
  assert.equal(h.includes('sess'), false, '不要保留可识别前缀')
})

test('同一会话哈希稳定，不同会话可区分', () => {
  assert.equal(hashSessionId(SID), hashSessionId(SID))
  assert.notEqual(hashSessionId(SID), hashSessionId('another-session'))
})

test('空 id 不 panic，给出明确占位', () => {
  assert.equal(hashSessionId(''), '<empty>')
  assert.equal(hashSessionId(undefined), '<empty>')
})

/* ── 单行脱敏 ─────────────────────────────────────────── */

test('默认脱敏：原始会话 id 不出现在脱敏后的行里', () => {
  const out = redactEntry(entry())
  assert.notEqual(out.sessionId, SID)
  assert.equal(JSON.stringify(out).includes(SID), false, '整行 JSON 里都不该有原值')
})

test('显式开关才输出原值', () => {
  const out = redactEntry(entry(), { revealSessionId: true })
  assert.equal(out.sessionId, SID)
})

test('脱敏不改动其他字段', () => {
  const before = entry()
  const out = redactEntry(before)
  for (const k of Object.keys(before)) {
    if (k === 'sessionId') continue
    assert.deepEqual(out[k], before[k], `字段 ${k} 不该被改动`)
  }
})

test('没有 sessionId 的行原样返回（不新增字段）', () => {
  const e = entry({ sessionId: undefined })
  assert.deepEqual(redactEntry(e), e)
})

test('审计条目在导出里嵌一层 entry，避免自带 kind 覆盖信封', () => {
  const { lines } = buildExport({
    audit: [{ id: 'x', at: '2026-12-02T10:00:00Z', kind: 'backfill', actor: 'system', reason: 'r' }],
  })
  const row = JSON.parse(lines[1])
  assert.equal(row.kind, 'audit', '信封 kind 不被 entry.kind 覆盖')
  assert.equal(row.entry.kind, 'backfill', '原始种类保留在 entry 里')
})

test('审计条目的顶层与 detail.sessionId 都脱敏', () => {
  const a = { id: 'x', at: '2026-12-02T10:00:00Z', kind: 'backfill', actor: 'system', reason: 'r', sessionId: SID, detail: { sessionId: SID, other: 1 } }
  const out = redactAudit(a)
  assert.equal(out.sessionId, hashSessionId(SID))
  assert.equal(out.detail.sessionId, hashSessionId(SID))
  assert.equal(out.detail.other, 1, '其他 detail 字段不动')
  assert.equal(JSON.stringify(out).includes(SID), false)
})

/* ── 快照引用 ─────────────────────────────────────────── */

test('快照引用按 (accountId, provider) 分组——id 只在该作用域唯一', () => {
  const refs = snapshotRefsOf([
    entry({ pricing: { snapshotRef: { accountId: 'a', provider: 'p1', id: 'v1' } } }),
    entry({ pricing: { snapshotRef: { accountId: 'a', provider: 'p2', id: 'v1' } } }),
    entry({ pricing: null }),
  ])
  assert.deepEqual([...refs.keys()].sort(), ['a:p1', 'a:p2'])
})

test('只挑被引用的快照，不整份导出', () => {
  const snapshots = [
    { accountId: 'a', provider: 'p', id: 'v1' },
    { accountId: 'a', provider: 'p', id: 'v2' },
    { accountId: 'a', provider: 'p', id: 'v3' },
  ]
  const refs = snapshotRefsOf([entry()])
  const used = pickReferencedSnapshots(snapshots, refs)
  assert.deepEqual(used.map((s) => s.id), ['v1'])
})

/* ── 导出内容 ─────────────────────────────────────────── */

test('导出顺序：meta → snapshot → ledger → audit', () => {
  const { lines } = buildExport({
    entries: [entry()],
    audit: [{ id: 'x', at: '2026-12-02T10:00:00Z', kind: 'backfill', actor: 'system', reason: 'r' }],
    snapshots: [{ accountId: 'a', provider: 'p', id: 'v1' }],
    meta: { pluginVersion: '0.1.0', hostVersion: '0.2.2-rc.5' },
  })
  const kinds = lines.map((l) => JSON.parse(l).kind)
  assert.deepEqual(kinds, ['meta', 'snapshot', 'ledger', 'audit'])
  assert.equal(JSON.parse(lines[0]).v, EXPORT_VERSION)
})

test('默认导出：整个文件里找不到原始会话 id', () => {
  const { lines, stats } = buildExport({
    entries: [entry(), entry({ seq: 2 })],
    audit: [{ id: 'x', at: '2026-12-02T10:00:00Z', kind: 'backfill', actor: 'system', reason: 'r', sessionId: SID }],
    snapshots: [{ accountId: 'a', provider: 'p', id: 'v1' }],
  })
  const text = lines.join('\n')
  assert.equal(text.includes(SID), false, 'T-6：默认导出不得含可关联的原始 id')
  assert.equal(stats.entries, 2)
  assert.equal(JSON.parse(lines[0]).redacted, true)
})

test('显式开关时保留原值，且 meta 标明未脱敏', () => {
  const { lines } = buildExport({ entries: [entry()], revealSessionId: true })
  const text = lines.join('\n')
  assert.equal(text.includes(SID), true)
  assert.equal(JSON.parse(lines[0]).redacted, false)
})

test('同一会话的两行得到相同的哈希前缀（跨行可关联）', () => {
  const { lines } = buildExport({ entries: [entry({ seq: 1 }), entry({ seq: 2 })] })
  const ids = lines.map((l) => JSON.parse(l)).filter((o) => o.kind === 'ledger').map((o) => o.sessionId)
  assert.equal(ids[0], ids[1])
})

test('provenance 原样保留（接收方要靠它判断能否入账）', () => {
  const provenance = { cost: { from: 'unavailable', reason: 'PRICE_MISSING', recoverable: true } }
  const { lines } = buildExport({ entries: [entry({ provenance })] })
  const row = lines.map((l) => JSON.parse(l)).find((o) => o.kind === 'ledger')
  assert.deepEqual(row.provenance, provenance)
})

test('引用到的快照缺失时，stats 报出来而不是静默', () => {
  const { stats } = buildExport({ entries: [entry()], snapshots: [] })
  assert.deepEqual(stats.missingSnapshots, ['a:p:v1'])
})

/* ── 时间区间 ─────────────────────────────────────────── */

test('parseRange：两端可缺省，非法值报错', () => {
  assert.deepEqual(parseRange(undefined, undefined), { ok: true, from: null, to: null })
  assert.equal(parseRange('bad', undefined).ok, false)
  assert.equal(parseRange(undefined, 'bad').ok, false)
  assert.equal(parseRange('2026-12-02T00:00:00Z', '2026-12-01T00:00:00Z').ok, false, 'from 晚于 to')
})

test('inRange 含端点，无区间时全通过', () => {
  const e = entry({ ts: '2026-12-02T10:00:00Z' })
  assert.equal(inRange(e, { from: null, to: null }), true)
  assert.equal(inRange(e, { from: Date.parse('2026-12-02T10:00:00Z'), to: null }), true, '左端含')
  assert.equal(inRange(e, { from: Date.parse('2026-12-02T10:00:01Z'), to: null }), false)
  assert.equal(inRange(e, { from: null, to: Date.parse('2026-12-02T10:00:00Z') }), true, '右端含')
})

test('非法 ts 不进任何区间', () => {
  assert.equal(inRange({ ts: 'bad' }, { from: Date.parse('2020-01-01T00:00:00Z'), to: null }), false)
})
