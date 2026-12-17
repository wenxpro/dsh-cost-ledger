/**
 * 用真实会话数据端到端验证计价引擎。
 *
 * 与 pricing.test.js 的区别：那里的输入是手工构造的边界用例，
 * 这里把 ~/.dsh/sessions 里抽出的真实 usage 行直接喂给引擎，
 * 断言「引擎输出的 micro」与「精确值」逐行一致。
 *
 * 单价按 **(provider, model)** 选取，不是只按模型名。理由（实测）：
 * 同一个模型名在不同 provider 下单价不同——1358 个模型 id 里 281 个跨 provider
 * 重名，其中 276 个单价不一致，最大差 5.9 倍。只按模型名查价是歧义的。
 *
 * 数据由 scripts/export-real-usage.py 生成，通过环境变量 REAL_USAGE_JSON
 * 指定路径；缺失时跳过（不静默通过）。
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { test } from 'node:test'
import { priceOf, exactPriceOf, contextOf } from '../src/pricing/engine.js'

const DATA = process.env.REAL_USAGE_JSON

/**
 * 真实官方单价（USD / 1M tokens，微美元 = tokens × 单价），按 (provider, model) 分组。
 *
 * 来源：
 *   commandcode / commandcode-claude → @commandcode/harness/dist/index.js 的 pricing 块
 *   deepseek-account                 → pi-ai dist/providers/data/deepseek.json
 *
 * deepseek-flash 的目录值是峰时价，谷时为其一半；历史行没有窗口信息，统一用目录值。
 */
const RATES = {
  'commandcode/deepseek/deepseek-v4.1-flash': { input: 0.15, output: 0.6, cacheRead: 0.003 },
  'commandcode/z-ai/glm-5.3-flash': { input: 0.15, output: 0.5, cacheRead: 0.03 },
  'commandcode/google/gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15 },
  'commandcode-claude/claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'commandcode-claude/claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'deepseek-account/deepseek-flash': { input: 0.3, output: 1.2, cacheRead: 0.006 },
}

/** 按 (provider, model) 造一个单规则快照。 */
const snapshotFor = (provider, model) => {
  const rates = RATES[`${provider}/${model}`]
  if (!rates) return null
  return {
    accountId: provider,
    provider,
    rules: [{
      id: `${provider}:${model}`,
      when: { model: [model] },
      rates: { tokens: { ...rates } },
    }],
  }
}

const realRows = (() => {
  if (!DATA || !existsSync(DATA)) return null
  return JSON.parse(readFileSync(DATA, 'utf8'))
})()

/** 把一行真实 usage 转成引擎输入。 */
const usageOf = (r) => {
  const tokens = { input: r.input || 0, output: r.output || 0 }
  if (r.cacheRead) tokens.cacheRead = r.cacheRead
  if (r.cacheWrite) tokens.cacheWrite = r.cacheWrite
  return { tokens }
}

test('真实数据存在（缺失则跳过，不静默通过）', (t) => {
  if (!realRows) {
    t.skip(`未提供 REAL_USAGE_JSON（${DATA ?? '未设置'}）`)
    return
  }
  assert.ok(Array.isArray(realRows) && realRows.length > 0, '真实数据为空')
})

test('真实 usage 逐行：引擎 micro 与精确值一致', (t) => {
  if (!realRows) return t.skip('无真实数据')

  let checked = 0
  const mismatches = []
  let sumEngineMicro = 0

  for (const r of realRows) {
    const snap = snapshotFor(r.provider, r.model)
    if (!snap) continue

    const usage = usageOf(r)
    const ctx = contextOf({ model: r.model, usage })
    const r1 = priceOf(snap, ctx, usage)
    const r2 = exactPriceOf(snap, ctx, usage)

    if (!r1.ok) {
      mismatches.push({ ...r, code: r1.code, detail: r1.detail })
      continue
    }

    // priceOf 与 exactPriceOf 必须给出同一结论
    assert.equal(r1.micro, r2.micro, `${r.session} seq${r.seq}: priceOf 与 exactPriceOf 不一致`)

    // 与精确值比较：|engine − exact| ≤ 0.5 微（舍入上界）
    const exactMicro = Number(r2.numerator) / Number(r2.denominator)
    if (Math.abs(exactMicro - r1.micro) > 0.5 + 1e-9) {
      mismatches.push({ ...r, exactMicro, engine: r1.micro, diff: exactMicro - r1.micro })
    }
    checked += 1
    sumEngineMicro += r1.micro
  }

  assert.ok(checked > 0, '没有可校验的真实行')
  assert.deepEqual(mismatches.slice(0, 5), [], `有 ${mismatches.length} 行不一致`)
  console.log(`  ✓ 校验 ${checked} 条真实行，引擎合计 ${sumEngineMicro} 微`)
})

test('真实行里没有出现单行归零', (t) => {
  if (!realRows) return t.skip('无真实数据')

  let zeroed = 0
  let total = 0
  for (const r of realRows) {
    const snap = snapshotFor(r.provider, r.model)
    if (!snap) continue
    const usage = usageOf(r)
    const ctx = contextOf({ model: r.model, usage })
    const res = priceOf(snap, ctx, usage)
    if (!res.ok) continue
    total += 1
    const ex = exactPriceOf(snap, ctx, usage)
    const exactMicro = Number(ex.numerator) / Number(ex.denominator)
    if (exactMicro > 0 && res.micro === 0) zeroed += 1
  }
  assert.equal(zeroed, 0, `${total} 条真实行里出现 ${zeroed} 条归零`)
  console.log(`  ✓ ${total} 条真实行，0 条归零`)
})

test('大用量行不越安全整数', (t) => {
  if (!realRows) return t.skip('无真实数据')
  let max = 0
  for (const r of realRows) {
    const snap = snapshotFor(r.provider, r.model)
    if (!snap) continue
    const usage = usageOf(r)
    const res = priceOf(snap, contextOf({ model: r.model, usage }), usage)
    if (res.ok) max = Math.max(max, res.micro)
  }
  assert.ok(max <= Number.MAX_SAFE_INTEGER, `最大单行 ${max} 越界`)
  console.log(`  ✓ 最大单行 ${max} 微 = $${(max / 1e6).toFixed(6)}`)
})

test('同一模型名在两家 provider 下金额不同（provider 是价的作用域）', (t) => {
  if (!realRows) return t.skip('无真实数据')

  // deepseek/deepseek-v4.1-flash 在真实目录里同时出现在 vercel-ai-gateway(0.3)
  // 与 openrouter(0.0507)；我们实际用的是 commandcode(0.15)。
  const row = realRows.find((r) => r.model === 'deepseek/deepseek-v4.1-flash')
  assert.ok(row, '真实数据里应有该模型的行')

  const usage = usageOf(row)
  const ctx = contextOf({ model: row.model, usage })

  const mine = snapshotFor('commandcode', row.model)
  const cheap = {
    accountId: 'openrouter',
    provider: 'openrouter',
    rules: [{
      id: 'or',
      when: { model: [row.model] },
      rates: { tokens: { input: 0.0507, output: 0.2028, cacheRead: 0.001014 } },
    }],
  }

  const a = priceOf(mine, ctx, usage)
  const b = priceOf(cheap, ctx, usage)
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.notEqual(a.micro, b.micro, '两家 provider 的金额应不同')
  console.log(`  ✓ commandcode=${a.micro} 微 vs openrouter=${b.micro} 微`)
})

test('缺 cacheRead 单价必须报错，不能按 0 计', (t) => {
  if (!realRows) return t.skip('无真实数据')

  // 拿一条真实 usage，但故意去掉 cacheRead 单价。
  // 静默按 0 会让成本严重偏低，所以引擎必须报 PRICING_UNPRICED_USAGE。
  const real = realRows.find((r) => (r.cacheRead || 0) > 0)
  assert.ok(real, '真实数据里应有带 cacheRead 的行')

  const snap = {
    accountId: real.provider,
    provider: real.provider,
    rules: [{
      id: 'no-cache-rate',
      when: { model: [real.model] },
      rates: { tokens: { input: 0.15, output: 0.6 } },
    }],
  }
  const usage = usageOf(real)
  const res = priceOf(snap, contextOf({ model: real.model, usage }), usage)
  assert.equal(res.ok, false)
  assert.equal(res.code, 'PRICING_UNPRICED_USAGE')
  assert.match(res.detail, /usage\.tokens\.cacheRead/)
  console.log(`  ✓ 缺价时正确报错：${res.code}`)
})
