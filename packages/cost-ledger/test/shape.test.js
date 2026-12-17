/**
 * AC-SEC-05（T-7）：每个 `kind` 的真实响应夹具、归一化黄金输出、结构变化报错。
 *
 * 三部分：
 *   1. **真实夹具**：`test/fixtures/shapes/` 下的三份文件直接取自宿主
 *      pi-ai 目录（`cerebras` / `minimax` / `deepseek`），不是手写的；
 *   2. **黄金输出**：归一化后的规则逐条比对——固定下来，防止解析悄悄漂移；
 *   3. **结构变化**：字段改名、嵌套层级变化、全 0 价等都要报
 *      `PRICING_SHAPE_UNSUPPORTED`，而不是「尽力解析出一部分」。
 *
 * 第 3 点最要紧：部分解析比全错更危险，因为它看起来像成功了。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  Codes, checkHostCatalogShape, checkManualShape, checkScrapedCacheShape, resolveUnit, SHAPE_CHECKS,
} from '../src/pricing/shape.js'
import { snapshotsFromCatalog } from '../src/pricing/catalog.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = (name) => JSON.parse(readFileSync(join(here, 'fixtures/shapes', name), 'utf8'))

/** 与夹具文件对应的真实 provider 名——`snapshotsFromCatalog` 用它建快照。 */
const FIXTURES = {
  cerebras: 'host-with-cache.json',
  minimax: 'host-with-tiers.json',
  deepseek: 'host-deepseek.json',
}

/* ── 1. 真实夹具能过形状检查 ──────────────────────────── */

for (const [provider, file] of Object.entries(FIXTURES)) {
  test(`真实夹具 ${provider}（${file}）通过形状检查`, () => {
    const raw = fixture(file)
    const r = checkHostCatalogShape(raw)
    assert.equal(r.ok, true, r.detail)
    assert.ok(r.priced > 0, '至少有一个带价条目')
  })
}

/* ── 2. 黄金输出：归一化结果固定下来 ──────────────────── */

test('cerebras：chat 模型的四项价被原样归一化', () => {
  const snaps = snapshotsFromCatalog({ cerebras: fixture(FIXTURES.cerebras) })
  assert.equal(snaps.length, 1)
  const [snap] = snaps
  assert.equal(snap.provider, 'cerebras')
  assert.equal(snap.unit, 'per-token')
  assert.equal(snap.formatVersion, 2)

  const rule = snap.rules.find((r) => r.when.model.includes('gpt-oss-120b'))
  assert.ok(rule, '应归一化出 gpt-oss-120b')
  // 黄金值直接取自夹具文件的 cost 字段
  assert.equal(rule.rates.tokens.input, 0.35)
  assert.equal(rule.rates.tokens.output, 0.75)
  assert.equal(rule.rates.tokens.cacheRead, 0.35)
})

test('minimax：tiers 展开为互斥区间，阈值换算为 >=', () => {
  const snaps = snapshotsFromCatalog({ minimax: fixture(FIXTURES.minimax) })
  assert.equal(snaps.length, 1)
  const [snap] = snaps

  const tiered = snap.rules.filter((r) => r.when.promptTokensAtLeast != null)
  assert.ok(tiered.length > 0, '应有分段规则')
  for (const r of tiered) {
    // 宿主 `inputTokensAbove: N` 严格大于 → 我们 `promptTokensAtLeast: N+1`
    assert.ok(Number.isInteger(r.when.promptTokensAtLeast))
    assert.ok(r.when.promptTokensAtLeast >= 1)
  }
  // 低档区间必须存在（否则小于阈值的请求会没规则可命中）
  const base = snap.rules.filter((r) => r.when.promptTokensBelow != null && r.when.promptTokensAtLeast == null)
  assert.ok(base.length > 0, '阈值以下应有基础规则')
})

test('deepseek：外部计量（搜索按次）不被当成 token 价', () => {
  const snaps = snapshotsFromCatalog({ deepseek: fixture('host-deepseek.json') })
  assert.equal(snaps.length, 1)
  const [snap] = snaps
  for (const r of snap.rules) {
    const keys = Object.keys(r.rates.tokens ?? {})
    assert.ok(keys.every((k) => ['input', 'output', 'cacheRead', 'cacheWrite', 'imageOutput'].includes(k)))
  }
})

test('黄金输出：三份夹具的规则数固定（解析漂移会被发现）', () => {
  const counts = {}
  for (const [provider, file] of Object.entries(FIXTURES)) {
    counts[provider] = snapshotsFromCatalog({ [provider]: fixture(file) })[0]?.rules.length ?? 0
  }
  assert.deepEqual(counts, { cerebras: 2, minimax: 5, deepseek: 2 })
})

test('归一化结果通过 PriceSnapshot 的规则形状要求', () => {
  for (const [provider, file] of Object.entries(FIXTURES)) {
    const [snap] = snapshotsFromCatalog({ [provider]: fixture(file) })
    for (const r of snap.rules) {
      assert.ok(Array.isArray(r.when.model) && r.when.model.length > 0)
      assert.ok(r.rates.tokens != null, `${provider}: 规则缺 tokens`)
    }
  }
})

/* ── 3. 结构变化 → PRICING_SHAPE_UNSUPPORTED ──────────── */

test('顶层不是对象 → 报错', () => {
  for (const bad of [null, 42, 'x', [], undefined]) {
    const r = checkHostCatalogShape(bad)
    assert.equal(r.ok, false)
    assert.equal(r.code, Codes.SHAPE_UNSUPPORTED)
  }
})

test('目录为空 → 报错（可能抓错了文件）', () => {
  const r = checkHostCatalogShape({})
  assert.equal(r.ok, false)
  assert.equal(r.code, Codes.SHAPE_UNSUPPORTED)
})

test('bucket 不是对象 → 报错', () => {
  assert.equal(checkHostCatalogShape({ api: [] }).code, Codes.SHAPE_UNSUPPORTED)
  assert.equal(checkHostCatalogShape({ api: 'x' }).code, Codes.SHAPE_UNSUPPORTED)
})

test('cost 改名（结构变化）→ 报错，而不是「解析出 0 条规则」', () => {
  // 模拟上游把 `cost` 改成 `pricing`
  const renamed = {
    'anthropic-messages': {
      'chat:m': { id: 'm', provider: 'p', pricing: { input: 1, output: 2 } },
    },
  }
  const r = checkHostCatalogShape(renamed)
  assert.equal(r.ok, false)
  assert.equal(r.code, Codes.SHAPE_UNSUPPORTED)
  assert.match(r.detail, /没有任何一个带价/)
})

test('cost 存在但一个数值都没有（字段再嵌套一层）→ 报错', () => {
  const nested = {
    api: { 'chat:m': { id: 'm', cost: { usd: { input: 1 } } } },
  }
  const r = checkHostCatalogShape(nested)
  assert.equal(r.ok, false)
  assert.equal(r.code, Codes.SHAPE_UNSUPPORTED)
  assert.match(r.detail, /cost 没有任何数值字段/)
})

test('cost 不是对象（比如字符串）→ 报错', () => {
  const r = checkHostCatalogShape({ api: { 'chat:m': { id: 'm', cost: '1.0' } } })
  assert.equal(r.ok, false)
  assert.equal(r.code, Codes.SHAPE_UNSUPPORTED)
})

test('模型条目不是对象 → 报错', () => {
  const r = checkHostCatalogShape({ api: { 'chat:m': 42 } })
  assert.equal(r.ok, false)
})

test('没有 cost 的条目被容忍（宿主目录里确实有纯元数据条目）', () => {
  const r = checkHostCatalogShape({
    api: {
      'chat:a': { id: 'a', cost: { input: 1 } },
      'chat:b': { id: 'b' },   // 无 cost
    },
  })
  assert.equal(r.ok, true)
  assert.equal(r.priced, 1)
  assert.equal(r.models, 2)
})

/* ── manual 源 ────────────────────────────────────────── */

test('manual：合法形状通过', () => {
  const r = checkManualShape({
    providers: { commandcode: { models: { 'deepseek-v4-pro': { input: 0.28, output: 1.1 } } } },
  })
  assert.equal(r.ok, true)
  assert.equal(r.models, 1)
})

test('manual：缺 providers / 空 providers → 报错', () => {
  assert.equal(checkManualShape({}).code, Codes.SHAPE_UNSUPPORTED)
  assert.equal(checkManualShape({ providers: {} }).code, Codes.SHAPE_UNSUPPORTED)
  assert.equal(checkManualShape({ providers: [] }).code, Codes.SHAPE_UNSUPPORTED)
})

test('manual：单价含非数值 → 报错（不能静默跳过）', () => {
  const r = checkManualShape({
    providers: { p: { models: { m: { input: '0.1', output: 1 } } } },
  })
  assert.equal(r.ok, false)
  assert.match(r.detail, /非数值/)
})

test('manual：模型单价为空对象 → 报错', () => {
  assert.equal(checkManualShape({ providers: { p: { models: { m: {} } } } }).ok, false)
})

/* ── 抓取缓存 ─────────────────────────────────────────── */

test('抓取缓存：数组形状通过', () => {
  const r = checkScrapedCacheShape([
    { provider: 'p', rates: { m: { input: 1, output: 2 } } },
  ])
  assert.equal(r.ok, true)
})

test('抓取缓存：不是数组 / 缺 provider / rates 形状错 → 报错', () => {
  assert.equal(checkScrapedCacheShape({}).code, Codes.SHAPE_UNSUPPORTED)
  assert.equal(checkScrapedCacheShape([{ rates: {} }]).code, Codes.SHAPE_UNSUPPORTED)
  assert.equal(checkScrapedCacheShape([{ provider: 'p', rates: [] }]).code, Codes.SHAPE_UNSUPPORTED)
  assert.equal(checkScrapedCacheShape([{ provider: 'p', rates: { m: 'x' } }]).code, Codes.SHAPE_UNSUPPORTED)
})

/* ── 单位判定 ─────────────────────────────────────────── */

test('单位：显式声明直接采用', () => {
  assert.deepEqual(resolveUnit({ unit: 'per-token' }), { ok: true, unit: 'per-token' })
  assert.equal(resolveUnit({ unit: 'ratio' }).unit, 'ratio')
  assert.equal(resolveUnit({ unit: 'quota' }).unit, 'quota')
})

test('单位：宿主的 cost 结构隐含 per-token，标记 assumed', () => {
  const r = resolveUnit({ api: { 'chat:m': { cost: { input: 1 } } } })
  assert.equal(r.ok, true)
  assert.equal(r.unit, 'per-token')
  assert.equal(r.assumed, true)
})

test('单位：判不出时报 UNIT_UNRESOLVED，不默认 per-token', () => {
  const r = resolveUnit({ something: 'else' })
  assert.equal(r.ok, false)
  assert.equal(r.code, Codes.UNIT_UNRESOLVED)
})

/* ── 检查器注册表完整 ─────────────────────────────────── */

test('每个已实现的 kind 都有形状检查器', () => {
  assert.deepEqual(Object.keys(SHAPE_CHECKS).sort(), ['host-catalog', 'manual', 'scraped-cache'])
  for (const fn of Object.values(SHAPE_CHECKS)) assert.equal(typeof fn, 'function')
})

/* ── 与 buildSnapshots 的接线 ─────────────────────────── */

import { buildSnapshots, apply } from '../src/index.js'

test('buildSnapshots：形状坏的文件被拒并上报，好的照常加载', () => {
  const errors = []
  const snaps = buildSnapshots(
    { catalogDir: '/fake' },
    {
      readDir: () => ({
        cerebras: fixture(FIXTURES.cerebras),
        broken: { api: { 'chat:x': { id: 'x', pricing: { input: 1 } } } },  // cost 改名
      }),
      onShapeError: (e) => errors.push(e),
    },
  )

  assert.equal(snaps.length, 1, '只有好文件产出快照')
  assert.equal(snaps[0].provider, 'cerebras')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].code, Codes.SHAPE_UNSUPPORTED)
  assert.equal(errors[0].provider, 'broken')
})

test('buildSnapshots：没有 onShapeError 时也不崩（只是没人记录）', () => {
  assert.doesNotThrow(() => buildSnapshots(
    { catalogDir: '/fake' },
    { readDir: () => ({ broken: { api: { 'chat:x': { cost: 'nope' } } } }) },
  ))
})

test('点开头的元数据文件不算 provider（真实目录有 .manifest.json）', async () => {
  // 跳过点文件发生在 `readCatalog`（apply 内），所以这里走 apply 而不是 buildSnapshots。
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'shape-dot-'))
  try {
    writeFileSync(join(dir, '.manifest.json'), JSON.stringify({ schemaVersion: 6, files: {} }))
    writeFileSync(join(dir, 'cerebras.json'), JSON.stringify(fixture(FIXTURES.cerebras)))

    const warns = []
    const ctx = {
      on: () => () => {}, effect: () => {}, inject: () => {},
      logger: { info() {}, warn: (m) => warns.push(m), error() {} },
      commands: { register: () => () => {} },
    }
    const r = apply(ctx, { dryRun: true, flushIntervalMs: 0, catalogDir: dir, embeddedPrices: false })
    assert.equal(r.snapshots.length, 1, '只认 cerebras')
    assert.equal(warns.filter((m) => m.includes('shape unsupported')).length, 0, '元数据文件不该被报形状错误')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
