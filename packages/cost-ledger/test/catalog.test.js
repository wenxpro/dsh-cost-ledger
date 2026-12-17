/**
 * 价表加载：宿主目录 → 快照规则（ADR-0013 的默认源）。
 *
 * 关键语义：
 *   - 宿主 `tiers.inputTokensAbove: N` 是**严格大于**，归一化为 `promptTokensAtLeast: N + 1`；
 *   - 缺价维度不写成 0（缺价 ≠ 免费）；
 *   - 一个 provider 一份快照（价的作用域含 provider，规则 11h）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rulesFromCost, snapshotsFromCatalog, applyManualOverrides, addManualOnlyProviders } from '../src/pricing/catalog.js'
import { buildSnapshots } from '../src/index.js'
import { priceOf, contextOf } from '../src/pricing/engine.js'

const BASE = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }

/* ── 单模型规则 ───────────────────────────────────────── */

test('无 tiers 时产出一条无条件规则', () => {
  const rules = rulesFromCost(BASE, { model: 'm', provider: 'p', accountId: 'a' })
  assert.equal(rules.length, 1)
  assert.deepEqual(rules[0].when, { model: ['m'] })
  assert.deepEqual(rules[0].rates.tokens, BASE)
})

test('只搬运存在的键，缺失维度不写 0', () => {
  const rules = rulesFromCost({ input: 1, output: 2 }, { model: 'm', provider: 'p', accountId: 'a' })
  assert.deepEqual(rules[0].rates.tokens, { input: 1, output: 2 })
  assert.equal(rules[0].rates.tokens.cacheRead, undefined, '缺价 ≠ 免费')
})

test('无 cost 或空 cost 不产生规则', () => {
  assert.deepEqual(rulesFromCost(null, { model: 'm', provider: 'p', accountId: 'a' }), [])
  assert.deepEqual(rulesFromCost({}, { model: 'm', provider: 'p', accountId: 'a' }), [])
})

/* ── 分段（tiers）────────────────────────────────────── */

test('单档 tiers 产出 base + above 两条', () => {
  const rules = rulesFromCost(
    { ...BASE, tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5 }] },
    { model: 'm', provider: 'p', accountId: 'a' },
  )
  assert.equal(rules.length, 2)
  const [base, above] = rules
  assert.equal(base.when.promptTokensBelow, 100_001, '严格大于 N ⇔ 至少 N+1')
  assert.equal(base.rates.tokens.input, 0.1, '低档用基础价')
  assert.equal(above.when.promptTokensAtLeast, 100_001)
  assert.equal(above.rates.tokens.input, 0.5)
})

test('高档继承低档未覆盖的维度', () => {
  const rules = rulesFromCost(
    { ...BASE, tiers: [{ inputTokensAbove: 100_000, input: 0.5 }] },   // 只覆盖 input
    { model: 'm', provider: 'p', accountId: 'a' },
  )
  const above = rules.find((r) => r.when.promptTokensAtLeast != null)
  assert.equal(above.rates.tokens.input, 0.5, '被覆盖')
  assert.equal(above.rates.tokens.output, 0.5, '未覆盖则继承基础价')
  assert.equal(above.rates.tokens.cacheWrite, 0.125)
})

test('两档 tiers 产出三条互斥规则', () => {
  const rules = rulesFromCost(
    { ...BASE, tiers: [
      { inputTokensAbove: 100_000, input: 0.5 },
      { inputTokensAbove: 200_000, input: 1 },
    ] },
    { model: 'm', provider: 'p', accountId: 'a' },
  )
  assert.equal(rules.length, 3)
  assert.equal(rules[1].when.promptTokensBelow, 200_001, '第一档上界 = 第二档下界')
  assert.equal(rules[2].when.promptTokensBelow, undefined, '最高档无上界')
})

/* ── 与引擎的边界一致性 ───────────────────────────────── */

test('阈值边界：N 走基础价，N+1 走高档（与宿主严格大于一致）', () => {
  const snap = {
    rules: rulesFromCost(
      { ...BASE, tiers: [{ inputTokensAbove: 100_000, input: 0.5 }] },
      { model: 'm', provider: 'p', accountId: 'a' },
    ),
  }
  const at = (n) => {
    const usage = { tokens: { input: n, output: 0 } }
    return priceOf(snap, contextOf({ model: 'm', usage }), usage)
  }
  assert.equal(at(100_000).micro, 10_000, '恰好等于阈值仍用基础价')
  assert.equal(at(100_001).micro, 50_001, '超过阈值改走高档')
})

test('分段规则互斥：任一用量只命中一条', () => {
  const snap = {
    rules: rulesFromCost(
      { ...BASE, tiers: [{ inputTokensAbove: 1000, input: 1 }, { inputTokensAbove: 2000, input: 2 }] },
      { model: 'm', provider: 'p', accountId: 'a' },
    ),
  }
  for (const n of [1, 999, 1000, 1001, 1999, 2000, 2001, 10_000]) {
    const usage = { tokens: { input: n, output: 0 } }
    const r = priceOf(snap, contextOf({ model: 'm', usage }), usage)
    assert.equal(r.ok, true, `n=${n}`)
    assert.equal(r.rules.length, 1, `n=${n} 应只命中一条，实际 ${r.rules.join(',')}`)
  }
})

/* ── 目录 → 快照 ──────────────────────────────────────── */

const CATALOG = {
  anthropic: {
    'anthropic-messages': {
      'chat:claude-haiku-5-5': {
        id: 'claude-haiku-5-5', provider: 'anthropic', type: 'chat',
        cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
      },
    },
  },
  openrouter: {
    'openrouter': {
      'chat:z-ai/glm-5.3-flash': {
        id: 'z-ai/glm-5.3-flash', provider: 'openrouter', type: 'chat',
        cost: { input: 0.15, output: 0.5, cacheRead: 0.03 },
      },
    },
  },
}

test('一个 provider 一份快照，provider 必填', () => {
  const snaps = snapshotsFromCatalog(CATALOG)
  assert.equal(snaps.length, 2)
  for (const s of snaps) {
    assert.equal(typeof s.provider, 'string')
    assert.equal(s.formatVersion, 2)
    assert.equal(s.unit, 'per-token')
  }
  assert.deepEqual(snaps.map((s) => s.provider).sort(), ['anthropic', 'openrouter'])
})

test('非 chat 类型的模型不入 token 规则', () => {
  const snaps = snapshotsFromCatalog({
    p: { api: {
      'chat:ok': { id: 'ok', provider: 'p', type: 'chat', cost: { input: 1 } },
      'image:img': { id: 'img', provider: 'p', type: 'image', cost: { input: 9 } },
    } },
  })
  const models = snaps[0].rules.flatMap((r) => r.when.model)
  assert.deepEqual(models, ['ok'])
})

test('provider 与所属目录不一致的模型被跳过', () => {
  const snaps = snapshotsFromCatalog({
    a: { api: { 'chat:x': { id: 'x', provider: 'b', type: 'chat', cost: { input: 1 } } } },
  })
  assert.equal(snaps.length, 0)
})

test('entries 覆盖所有规则涉及的模型', () => {
  const [snap] = snapshotsFromCatalog(CATALOG)
  const models = new Set(snap.rules.flatMap((r) => r.when.model))
  assert.deepEqual(snap.entries.map((e) => e.model).sort(), [...models].sort())
})

test('空目录与畸形输入不抛错', () => {
  assert.deepEqual(snapshotsFromCatalog({}), [])
  assert.deepEqual(snapshotsFromCatalog(null), [])
  assert.deepEqual(snapshotsFromCatalog({ p: null }), [])
})

/* ── manual 覆写 ──────────────────────────────────────── */

test('manual 覆写整条替换同名模型的规则', () => {
  const snaps = snapshotsFromCatalog(CATALOG)
  const out = applyManualOverrides(snaps, {
    providers: { anthropic: { models: { 'claude-haiku-5-5': { input: 0.8, output: 4 } } } },
  })
  const a = out.find((s) => s.provider === 'anthropic')
  const rule = a.rules.find((r) => r.when.model.includes('claude-haiku-5-5'))
  assert.deepEqual(rule.rates.tokens, { input: 0.8, output: 4 })
  assert.equal(rule.id.startsWith('manual:'), true)
})

test('manual 可追加宿主未收录的模型', () => {
  const snaps = snapshotsFromCatalog(CATALOG)
  const out = applyManualOverrides(snaps, {
    providers: { openrouter: { models: { 'new-model': { input: 1, output: 2 } } } },
  })
  const o = out.find((s) => s.provider === 'openrouter')
  assert.ok(o.rules.some((r) => r.when.model.includes('new-model')))
  assert.ok(o.rules.some((r) => r.when.model.includes('z-ai/glm-5.3-flash')), '其他模型保留')
})

test('manual 不影响未提及的 provider', () => {
  const snaps = snapshotsFromCatalog(CATALOG)
  const out = applyManualOverrides(snaps, { providers: { anthropic: { models: {} } } })
  const o = out.find((s) => s.provider === 'openrouter')
  assert.deepEqual(o.rules, snaps.find((s) => s.provider === 'openrouter').rules)
})

test('manual 为空或畸形时原样返回', () => {
  const snaps = snapshotsFromCatalog(CATALOG)
  assert.deepEqual(applyManualOverrides(snaps, null), snaps)
  assert.deepEqual(applyManualOverrides(snaps, {}), snaps)
})

/* ── buildSnapshots：配置优先级 ───────────────────────── */


test('显式 snapshots 优先于 catalogDir', () => {
  const explicit = [{ id: 'v1', provider: 'p', fetchedAt: '2020-01-01T00:00:00Z', rules: [], entries: [] }]
  const got = buildSnapshots({ snapshots: explicit, catalogDir: '/x' }, { readDir: () => CATALOG })
  assert.equal(got.length, 1)
  assert.equal(got[0].provider, 'p')
})

test('catalogDir + readDir 时解析目录', () => {
  const got = buildSnapshots({ catalogDir: '/x' }, { readDir: () => CATALOG })
  assert.equal(got.length, 2)
  assert.deepEqual(got.map((s) => s.provider).sort(), ['anthropic', 'openrouter'])
})

test('catalogDir 但无 readDir 时返回空（不猜）', () => {
  assert.deepEqual(buildSnapshots({ catalogDir: '/x' }), [])
})

test('空配置返回空数组，不编造', () => {
  assert.deepEqual(buildSnapshots({}), [])
  assert.deepEqual(buildSnapshots(null), [])
})

test('manual 覆写在两条路径上都生效', () => {
  const manual = { providers: { anthropic: { models: { 'claude-haiku-5-5': { input: 0.01 } } } } }
  const viaCatalog = buildSnapshots({ catalogDir: '/x', manual }, { readDir: () => CATALOG })
  const viaExplicit = buildSnapshots({ snapshots: snapshotsFromCatalog(CATALOG), manual })
  const pick = (snaps) => snaps.find((s) => s.provider === 'anthropic')
    .rules.find((r) => r.id.startsWith('manual:')).rates.tokens
  assert.deepEqual(pick(viaCatalog), { input: 0.01 })
  assert.deepEqual(pick(viaExplicit), { input: 0.01 })
})

/* ── manual 独占 provider（宿主目录里没有的）────────────── */

test('manual 能为宿主目录里没有的 provider 建立快照', () => {
  const snaps = addManualOnlyProviders([], {
    providers: { commandcode: { models: { 'z-ai/glm-5.3-flash': { input: 0.15, output: 0.5 } } } },
  })
  assert.equal(snaps.length, 1)
  assert.equal(snaps[0].provider, 'commandcode')
  assert.equal(snaps[0].rules.length, 1)
  assert.deepEqual(snaps[0].rules[0].when.model, ['z-ai/glm-5.3-flash'])
})

test('补出来的快照能被 priceOf 直接使用', () => {
  const [snap] = addManualOnlyProviders([], {
    providers: {
      commandcode: { models: { 'z-ai/glm-5.3-flash': { input: 0.15, output: 0.5 } } },
    },
  })
  const usage = { tokens: { input: 1_000_000, output: 0 } }
  const r = priceOf(snap, contextOf({ model: 'z-ai/glm-5.3-flash', usage }), usage)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.micro, 150_000)
})

test('已有 provider 不会被 addManualOnlyProviders 重复创建', () => {
  const existing = [{ id: 'v1', accountId: 'anthropic', provider: 'anthropic', fetchedAt: '2026-01-01T00:00:00Z', formatVersion: 2, unit: 'per-token', rules: [], entries: [] }]
  const out = addManualOnlyProviders(existing, {
    providers: { anthropic: { models: { x: { input: 1 } } } },
  })
  assert.equal(out.length, 1)
  assert.equal(out[0].rules.length, 0)
})

test('没有 provider 的 manual 不会新增快照', () => {
  assert.deepEqual(addManualOnlyProviders([], {}), [])
  assert.deepEqual(addManualOnlyProviders([], { providers: {} }), [])
  assert.deepEqual(addManualOnlyProviders([], { providers: { x: {} } }), [])
})

test('buildSnapshots：manual-only provider 经 addManualOnlyProviders 生效', () => {
  const snaps = buildSnapshots({
    manual: { providers: { commandcode: { models: { m: { input: 2 } } } } },
  })
  assert.equal(snaps.length, 1)
  assert.equal(snaps[0].provider, 'commandcode')
})

test('buildSnapshots：manual 同时覆盖已有 + 补充缺失', () => {
  const snaps = buildSnapshots({
    snapshots: [{
      id: 'v1', accountId: 'anthropic', provider: 'anthropic', fetchedAt: '2026-01-01T00:00:00Z',
      formatVersion: 2, unit: 'per-token',
      rules: [{ id: 'r', when: { model: ['m'] }, rates: { tokens: { input: 5 } } }],
      entries: [{ model: 'm', availability: 'ok' }],
    }],
    manual: {
      providers: {
        anthropic: { models: { m: { input: 9 } } },
        commandcode: { models: { n: { input: 3 } } },
      },
    },
  })
  assert.equal(snaps.length, 2)
  assert.deepEqual(snaps.find((s) => s.provider === 'anthropic').rules[0].rates.tokens, { input: 9 })
  assert.deepEqual(snaps.find((s) => s.provider === 'commandcode').rules[0].rates.tokens, { input: 3 })
})
