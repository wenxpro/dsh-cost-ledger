/**
 * R-6 池归属（AC-DATA-04）。
 *
 * 判据：池归属按 R-6 顺序解析；无匹配池 → `poolId: null` 且
 * `provenance.poolId` 标 `inferred`。
 *
 * 关键区分：**只有无法唯一确定时才标 `inferred`**。如果每行都标，
 * `capabilities().poolAttribution` 恒为 false，按池对账就永远不可用
 * （见 02-ARCHITECTURE R-6a）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolvePoolAttribution, withPoolProvenance } from '../src/ledger/pool-attribution.js'
import { toLedgerEntry } from '../src/ledger/write.js'

const FUTURE = '2099-01-01T00:00:00.000Z'
const PAST = '2000-01-01T00:00:00.000Z'
const NOW = Date.parse('2026-12-04T00:00:00.000Z')

const accounts = [
  {
    id: 'acc-cc',
    providers: ['commandcode'],
    pools: [
      { id: 'cc-sub', covers: ['tencent/hy4-flash'], periodEnd: FUTURE },
      { id: 'cc-api', kind: 'api' },
    ],
  },
]

test('R-6：命中订阅池 → poolId 确定，不标 inferred', () => {
  const a = resolvePoolAttribution(
    { provider: 'commandcode', model: 'tencent/hy4-flash' },
    accounts,
    { now: NOW },
  )
  assert.equal(a.accountId, 'acc-cc')
  assert.equal(a.poolId, 'cc-sub')
  assert.equal(a.poolState, 'active')
  assert.equal(a.inferred, false, '唯一命中是确定性推导，不该标 inferred')
})

test('R-6：模型不被任何池覆盖 → 退回账户的 API 池', () => {
  const a = resolvePoolAttribution(
    { provider: 'commandcode', model: 'z-ai/glm-5.3-flash' },
    accounts,
    { now: NOW },
  )
  assert.equal(a.poolId, 'cc-api', '没有 covers 命中时归 API 池')
  assert.equal(a.inferred, false, 'API 池是确定答案')
})

test('R-6：covers 支持 * 兜底', () => {
  const a = resolvePoolAttribution(
    { provider: 'commandcode', model: 'anything' },
    [{ id: 'a', providers: ['commandcode'], pools: [{ id: 'p', covers: ['*'], periodEnd: FUTURE }] }],
    { now: NOW },
  )
  assert.equal(a.poolId, 'p')
  assert.equal(a.inferred, false)
})

test('R-6：过期池不参与归属', () => {
  const a = resolvePoolAttribution(
    { provider: 'commandcode', model: 'tencent/hy4-flash' },
    [{ id: 'a', providers: ['commandcode'], pools: [{ id: 'p', covers: ['tencent/hy4-flash'], periodEnd: PAST }] }],
    { now: NOW },
  )
  // 池过期 → 不命中；账户里也没有 API 池 → 归属不可判定。
  assert.equal(a.poolId, null)
  assert.equal(a.inferred, true)
})

test('R-6：无匹配池且无 API 池 → poolId null 且标 inferred', () => {
  const a = resolvePoolAttribution(
    { provider: 'commandcode', model: 'unknown-model' },
    [{ id: 'a', providers: ['commandcode'], pools: [{ id: 'sub', covers: ['other'], periodEnd: FUTURE }] }],
    { now: NOW },
  )
  assert.equal(a.accountId, 'a', '账户仍是确定的')
  assert.equal(a.poolId, null, '池无法确定')
  assert.equal(a.inferred, true)
  assert.equal(a.by, 'R-6/pool-order')
})

test('R-6：provider 不属于任何账户 → 标 inferred', () => {
  const a = resolvePoolAttribution(
    { provider: 'openrouter', model: 'x' },
    accounts,
    { now: NOW },
  )
  assert.equal(a.accountId, null)
  assert.equal(a.poolId, null)
  assert.equal(a.inferred, true)
})

test('R-6：没有 accounts 配置 → 不标 inferred（池功能未启用是确定事实）', () => {
  const a = resolvePoolAttribution({ provider: 'commandcode', model: 'm' }, [], { now: NOW })
  // 关键区分：没配账户 ≠ 配了账户但池归属不明。前者 `poolId: null` 是确定的，
  // 标 inferred 会让不用池的用户每行都带 provenance，按池对账能力永远为假。
  assert.equal(a.inferred, false)
  assert.equal(a.poolId, null)
})

test('R-6：配置顺序即优先级，取第一个命中', () => {
  const a = resolvePoolAttribution(
    { provider: 'cc', model: 'm' },
    [{
      id: 'a',
      providers: ['cc'],
      pools: [
        { id: 'first', covers: ['m'], periodEnd: FUTURE },
        { id: 'second', covers: ['m'], periodEnd: FUTURE },
      ],
    }],
    { now: NOW },
  )
  assert.equal(a.poolId, 'first')
  assert.equal(a.inferred, false, '有顺序就有唯一答案，不算无法判定')
})

test('withPoolProvenance：只在 inferred 时写标注', () => {
  assert.equal(withPoolProvenance(undefined, { inferred: false }), undefined, '确定归属不写 provenance')
  const p = withPoolProvenance(undefined, { inferred: true, by: 'R-6/pool-order' })
  assert.deepEqual(p, { poolId: { from: 'inferred', by: 'R-6/pool-order' } })
})

test('withPoolProvenance：不覆盖已有 provenance', () => {
  const existing = { 'usage.tokens.input': { from: 'estimated', bound: 'low' } }
  const p = withPoolProvenance(existing, { inferred: true, by: 'R-6/pool-order' })
  assert.deepEqual(p['usage.tokens.input'], existing['usage.tokens.input'])
  assert.ok(p.poolId, '原有标注保留，新的追加')
})

/* ── 落到账本行上 ─────────────────────────────────────── */

function row(provider = 'commandcode', model = 'tencent/hy4-flash') {
  return {
    sessionId: 's1',
    seq: 1,
    ts: '2026-12-04T00:00:00.000Z',
    provider,
    model,
    usage: { tokens: { input: 10, output: 5 } },
  }
}

test('toLedgerEntry：解析出池时写 accountId/poolId/poolState，且不带 provenance', () => {
  const e = toLedgerEntry(row(), { accounts, now: NOW })
  assert.equal(e.accountId, 'acc-cc')
  assert.equal(e.poolId, 'cc-sub')
  assert.equal(e.poolState, 'active')
  assert.equal(e.provenance, undefined, '确定归属不写 provenance（AC-DATA-12）')
})

test('toLedgerEntry：归属不可判定时标 provenance.poolId', () => {
  const e = toLedgerEntry(row('commandcode', 'unknown-model'), {
    accounts: [{ id: 'a', providers: ['commandcode'], pools: [{ id: 'sub', covers: ['other'], periodEnd: FUTURE }] }],
    now: NOW,
  })
  assert.equal(e.poolId, null)
  assert.deepEqual(e.provenance.poolId, { from: 'inferred', by: 'R-6/pool-order' })
})

test('toLedgerEntry：没有 accounts 时不写空 provenance', () => {
  const e = toLedgerEntry(row(), {})
  assert.equal(e.poolId, null)
  // AC-DATA-12：空对象与缺省等价，不该出现 `provenance: {}`。
  assert.equal(e.provenance, undefined)
})
