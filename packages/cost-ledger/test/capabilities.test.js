/**
 * AC-DATA-11：来源变体的能力判定正确。
 * AC-DATA-12：全部字段可信时不写 provenance。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  capabilities, isFullyTrusted, summarizeDegraded, sumMoney,
} from '../src/ledger/capabilities.js'
import {
  LedgerEntry, ValueProvenance, PriceSnapshot, SnapshotPointer,
} from '../src/domain/specs.js'

/** 一行完全可信的账本数据（USD 计价）。 */
const baseEntry = () => ({
  sessionId: 'session-a',
  seq: 42,
  ts: '2026-12-01T10:00:00Z',
  localDate: '2026-12-01',
  role: 'execute',
  lane: 'preferred',
  route: { provider: 'commandcode', model: 'tencent/hy4-flash' },
  accountId: 'commandcode',
  poolId: 'cc-api',
  poolState: 'active',
  usage: { tokens: { input: 1200, output: 300, cacheRead: 8000 } },
  pricing: {
    snapshotRef: { accountId: 'commandcode', provider: 'commandcode', id: 'v3' },
    ruleId: 'flash-standard',
    rates: { tokens: { input: 0.07, output: 0.28 } },
    modifiers: [],
    effective: { tokens: { input: 0.07, output: 0.28 } },
  },
  cost: { unit: 'usd', micro: 412, asUsdMicro: 412 },
  shadowCost: { unit: 'usd', micro: 610, asUsdMicro: 610 },
  source: 'live',
})

test('全字段可信：六项能力全开，且不产生 provenance', () => {
  const e = baseEntry()
  assert.equal(e.provenance, undefined)
  assert.equal(isFullyTrusted(e), true)
  assert.deepEqual(capabilities(e), {
    costStatistics: true,
    reconciliation: true,
    poolAttribution: true,
    crossPoolTotal: true,
    shadowComparison: true,
    display: true,
  })
})

test('estimated 阻断统计能力，但不影响展示', () => {
  const e = baseEntry()
  e.provenance = {
    'usage.tokens.output': {
      from: 'estimated',
      estimator: 'tokenMeter/chars4',
      bound: { relative: 0.7, direction: 'under' },
    },
  }
  const c = capabilities(e)
  assert.equal(c.costStatistics, false)
  assert.equal(c.reconciliation, false)
  assert.equal(c.display, true)
  assert.equal(c.poolAttribution, true)
})

test('provenance 的字段路径必须带 usage. 前缀（文档曾写成 tokens.output）', () => {
  // 02-ARCHITECTURE 的 R-6a 代码块一度写成 'tokens.output'，与 04-DATA 的
  // LedgerField 不一致。这条用例锁死正确路径并证明错误路径不会静默生效：
  //   - 正确路径 'usage.tokens.output'：schema 接受，且确实关闭 costStatistics；
  //   - 错误路径 'tokens.output'：schema 拒绝，capabilities 也读不到
  //     （会静默返回 true，正是危险之处，所以必须靠 schema 拦）。
  const ok = baseEntry()
  ok.provenance = {
    'usage.tokens.output': { from: 'estimated', estimator: 'tokenMeter', bound: { direction: 'under' } },
  }
  assert.doesNotThrow(() => LedgerEntry.parse(ok))
  assert.equal(capabilities(ok).costStatistics, false)

  const wrong = baseEntry()
  wrong.provenance = {
    'tokens.output': { from: 'estimated', estimator: 'tokenMeter', bound: { direction: 'under' } },
  }
  // 错误路径不会被 schema 接受——这是唯一的防线，不能被"宽松化"改掉。
  assert.throws(() => LedgerEntry.parse(wrong))
})

test('unavailable 阻断对应能力', () => {
  const e = baseEntry()
  e.cost = null
  e.pricing = null
  e.provenance = {
    pricing: { from: 'unavailable', reason: 'PRICING_NO_RULE', recoverable: true },
    cost: { from: 'unavailable', reason: 'PRICE_MISSING', recoverable: true },
  }
  const c = capabilities(e)
  assert.equal(c.costStatistics, false)
  assert.equal(c.reconciliation, false)
  assert.equal(c.crossPoolTotal, false)
  assert.equal(c.shadowComparison, true)
})

test('substituted 不阻断任何能力（偏差方向已知）', () => {
  const e = baseEntry()
  e.provenance = {
    pricing: { from: 'substituted', substitute: 'input-price', bias: 'over' },
  }
  const c = capabilities(e)
  assert.equal(c.costStatistics, true)
  assert.equal(c.reconciliation, true)
  assert.equal(c.crossPoolTotal, true)
})

test('inferred 只阻断归属相关的两项', () => {
  const e = baseEntry()
  e.provenance = { poolId: { from: 'inferred', by: 'R-6/pool-order' } }
  const c = capabilities(e)
  assert.equal(c.poolAttribution, false)
  assert.equal(c.reconciliation, false)
  assert.equal(c.costStatistics, true)
  assert.equal(c.crossPoolTotal, true)
})

test('积分不可换算：阻断跨池合计，但成本统计仍可用', () => {
  const e = baseEntry()
  e.cost = { unit: 'points:somesite', micro: 3000000 } // 无 asUsdMicro
  const c = capabilities(e)
  assert.equal(c.costStatistics, true)
  assert.equal(c.crossPoolTotal, false)
  assert.equal(c.reconciliation, true)
})

test('derived 不阻断任何能力', () => {
  const e = baseEntry()
  e.provenance = { cost: { from: 'derived', rule: 'R-6/ledger' } }
  const c = capabilities(e)
  assert.equal(c.costStatistics, true)
  assert.equal(c.reconciliation, true)
})

test('多种降级叠加时取最严结果', () => {
  const e = baseEntry()
  e.cost = { unit: 'points:x', micro: 100 }
  e.provenance = {
    'usage.tokens.output': { from: 'estimated', estimator: 'x' },
    poolId: { from: 'inferred', by: 'R-6/pool-order' },
    pricing: { from: 'substituted', substitute: 'input-price', bias: 'over' },
  }
  const c = capabilities(e)
  assert.equal(c.costStatistics, false)
  assert.equal(c.reconciliation, false)
  assert.equal(c.poolAttribution, false)
  assert.equal(c.crossPoolTotal, false)
  assert.equal(c.display, true)
})

test('空 provenance 对象等价于缺省', () => {
  const e = baseEntry()
  e.provenance = {}
  assert.equal(isFullyTrusted(e), true)
  assert.equal(capabilities(e).costStatistics, true)
})

/* ── sumMoney：多单位汇总 ─────────────────────────────── */

test('sumMoney 按单位分组，不可换算的单独计数', () => {
  const rows = [
    { cost: { unit: 'usd', micro: 100, asUsdMicro: 100 } },
    { cost: { unit: 'usd', micro: 250, asUsdMicro: 250 } },
    { cost: { unit: 'ccu:anthropic', micro: 40, asUsdMicro: 400 } },
    { cost: { unit: 'points:x', micro: 900 } },          // 不可换算
    { cost: null },                                       // 无金额，跳过
  ]
  const r = sumMoney(rows)
  assert.deepEqual(r.cost, { usd: 350, 'ccu:anthropic': 40, 'points:x': 900 })
  assert.equal(r.asUsdMicro, 750)
  assert.equal(r.unconverted, 1)
})

test('sumMoney 空输入返回零值', () => {
  assert.deepEqual(sumMoney([]), {
    cost: {}, shadowCost: {}, asUsdMicro: 0, shadowAsUsdMicro: 0, unconverted: 0,
  })
})

test('summarizeDegraded 按字段×来源计数', () => {
  const mk = (prov) => ({ ...baseEntry(), provenance: prov })
  const rows = [
    mk({ 'usage.tokens.output': { from: 'estimated', estimator: 'x' } }),
    mk({ 'usage.tokens.output': { from: 'estimated', estimator: 'x' } }),
    mk({ pricing: { from: 'substituted', substitute: 'input-price', bias: 'over' } }),
    baseEntry(),
  ]
  assert.deepEqual(summarizeDegraded(rows), {
    'usage.tokens.output': { estimated: 2 },
    pricing: { substituted: 1 },
  })
})

/* ── AC-DATA-12：schema 层面的稀疏约束 ─────────────────── */

test('LedgerEntry 接受省略 provenance 的行', () => {
  assert.doesNotThrow(() => LedgerEntry.parse(baseEntry()))
})

test('LedgerEntry 接受部分字段标注', () => {
  const e = baseEntry()
  e.provenance = { poolId: { from: 'inferred', by: 'R-6/pool-order' } }
  assert.doesNotThrow(() => LedgerEntry.parse(e))
})

test('LedgerEntry 接受非 token 用量', () => {
  const e = baseEntry()
  e.usage = { tokens: { input: 100, output: 50 }, external: { 'call.search': 1 } }
  e.pricing = {
    snapshotRef: { accountId: 'deepseek', provider: 'deepseek', id: 'v2' },
    ruleId: 'search-per-call',
    rates: { external: { 'call.search': 750 } },
    modifiers: [],
    effective: { external: { 'call.search': 750 } },
  }
  e.cost = { unit: 'usd', micro: 750, asUsdMicro: 750 }
  assert.doesNotThrow(() => LedgerEntry.parse(e))

  const p = LedgerEntry.parse(e)
  assert.equal(p.usage.external['call.search'], 1)
  assert.equal(p.pricing.ruleId, 'search-per-call')
})

test('LedgerEntry 拒绝未登记的字段路径', () => {
  const e = baseEntry()
  e.provenance = { 'usage.secretField': { from: 'inferred', by: 'x' } }
  assert.throws(() => LedgerEntry.parse(e))
})

test('LedgerEntry 接受任意记账单位', () => {
  for (const unit of ['usd', 'ccu:anthropic', 'credits:zhipu', 'points:somesite']) {
    const e = baseEntry()
    e.cost = { unit, micro: 1000 }
    assert.doesNotThrow(() => LedgerEntry.parse(e), unit)
  }
})

test('LedgerEntry 记录命中的规则与倍率，价格更新后仍可还原', () => {
  const e = baseEntry()
  e.pricing = {
    snapshotRef: { accountId: 'anthropic', provider: 'anthropic', id: 'v7' },
    ruleId: 'haiku-long-context',
    rates: { tokens: { input: 0.5, output: 2.5 } },
    modifiers: [{ name: 'batch', factor: 0.5 }],
    effective: { tokens: { input: 0.25, output: 1.25 } },
  }
  const p = LedgerEntry.parse(e)
  assert.equal(p.pricing.ruleId, 'haiku-long-context')
  assert.equal(p.pricing.modifiers[0].factor, 0.5)
  assert.equal(p.pricing.effective.tokens.input, 0.25)
})

test('ValueProvenance 拒绝未知变体', () => {
  assert.throws(() => ValueProvenance.parse({ from: 'guessed' }))
})

test('ValueProvenance 各变体可通过', () => {
  const cases = [
    { from: 'derived', rule: 'R-6/ledger' },
    { from: 'estimated', estimator: 'tokenMeter/chars4' },
    { from: 'substituted', substitute: 'input-price', bias: 'over' },
    { from: 'inferred', by: 'R-6/pool-order' },
    { from: 'unavailable', reason: 'PRICE_MISSING', recoverable: true },
  ]
  for (const c of cases) assert.doesNotThrow(() => ValueProvenance.parse(c), JSON.stringify(c))
})

/* ── R-6a 补充：池归属的标注条件 ───────────────────────── */

test('唯一池解析：不标 provenance，零开销', () => {
  const e = baseEntry()
  assert.equal(isFullyTrusted(e), true)
  const c = capabilities(e)
  assert.equal(c.poolAttribution, true)
  assert.equal(c.reconciliation, true)
})

test('无匹配池：poolId 为 null 且标 inferred', () => {
  const e = baseEntry()
  e.poolId = null
  e.provenance = { poolId: { from: 'inferred', by: 'R-6/pool-order' } }
  const c = capabilities(e)
  assert.equal(c.poolAttribution, false)
  assert.equal(c.reconciliation, false)
  assert.equal(c.costStatistics, true)
})

/* ── 金额的安全整数约束（evidence §4.4 / 04 规则 11g）────── */

test('Money.micro 拒绝超出安全整数的金额', () => {
  const e = baseEntry()
  e.cost = { unit: 'usd', micro: Number.MAX_SAFE_INTEGER + 2 }
  assert.throws(() => LedgerEntry.parse(e))

  const ok = baseEntry()
  ok.cost = { unit: 'usd', micro: Number.MAX_SAFE_INTEGER }
  assert.doesNotThrow(() => LedgerEntry.parse(ok))
})

test('Money.micro 拒绝非整数金额', () => {
  const e = baseEntry()
  e.cost = { unit: 'usd', micro: 12.5 }
  assert.throws(() => LedgerEntry.parse(e))
})

/* ── Usage 的 imageOutput 维度（证据 §2.8 / §2.9.1）────── */

test('Usage 接受 imageOutput 用量与对应单价', () => {
  const e = baseEntry()
  // imageOutput 是 output 的子集，必须 <= output（ADR-0012 §9.1）
  e.usage = { tokens: { input: 10, output: 1000, imageOutput: 1000 } }
  e.pricing = {
    snapshotRef: { accountId: 'openrouter', provider: 'openrouter', id: 'v1' },
    ruleId: 'image-output',
    rates: { tokens: { output: 0, imageOutput: 9.820359 } },
    modifiers: [],
    effective: { tokens: { output: 0, imageOutput: 9.820359 } },
  }
  assert.doesNotThrow(() => LedgerEntry.parse(e))
  assert.equal(LedgerEntry.parse(e).usage.tokens.imageOutput, 1000)
})

test('Usage 拒绝 imageOutput > output', () => {
  const e = baseEntry()
  e.usage = { tokens: { input: 10, output: 500, imageOutput: 2000 } }
  assert.throws(() => LedgerEntry.parse(e), /imageOutput 是 output 的子集/)
})

/* ── 价的作用域含 provider（04 规则 11h / evidence §2.7）── */

test('snapshotRef 缺少 provider 被拒绝', () => {
  const e = baseEntry()
  e.pricing = {
    // 旧形状：只有 accountId + id
    snapshotRef: { accountId: 'commandcode', id: 'v3' },
    ruleId: 'r',
    rates: { tokens: { input: 1 } },
    modifiers: [],
    effective: { tokens: { input: 1 } },
  }
  assert.throws(() => LedgerEntry.parse(e))
})

test('snapshotRef 带 provider 才通过，且保留原值', () => {
  const e = baseEntry()
  e.pricing = {
    snapshotRef: { accountId: 'commandcode', provider: 'commandcode-claude', id: 'v7' },
    ruleId: 'r',
    rates: { tokens: { input: 1 } },
    modifiers: [],
    effective: { tokens: { input: 1 } },
  }
  const p = LedgerEntry.parse(e)
  assert.equal(p.pricing.snapshotRef.provider, 'commandcode-claude')
  assert.equal(p.pricing.snapshotRef.accountId, 'commandcode')
})

test('PriceSnapshot 与 SnapshotPointer 都要求 provider', () => {
  const snap = {
    id: 'v1',
    accountId: 'acct',
    provider: 'prov',
    fetchedAt: '2026-12-01T00:00:00Z',
    source: { kind: 'json', url: 'https://example.invalid/p.json' },
    formatVersion: 2,
    unit: 'per-token',
    base: {},
    rules: [],
    entries: [],
    hash: 'deadbeef',
  }
  assert.doesNotThrow(() => PriceSnapshot.parse(snap))

  const noProv = { ...snap }
  delete noProv.provider
  assert.throws(() => PriceSnapshot.parse(noProv), '缺 provider 的快照必须被拒绝')

  const ptr = { accountId: 'acct', provider: 'prov', latestId: 'v1', fetchedAt: '2026-12-01T00:00:00Z' }
  assert.doesNotThrow(() => SnapshotPointer.parse(ptr))

  const ptrNoProv = { accountId: 'acct', latestId: 'v1', fetchedAt: null }
  assert.throws(() => SnapshotPointer.parse(ptrNoProv), '缺 provider 的指针必须被拒绝')
})
