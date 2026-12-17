/**
 * 用真实官方价格验证计价引擎。
 *
 * 数据来源：docs/archive/evidence/M1-pricing-shapes.md
 * 单价单位：USD / 1M tokens，故 微美元 = tokens × 单价。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { priceOf, exactPriceOf, contextOf, findRational, rationalOf } from '../src/pricing/engine.js'

/* ── 真实定价快照 ───────────────────────────────────────── */

const HAIKU = {
  accountId: 'anthropic',
  unit: 'per-token',
  rules: [
    {
      id: 'haiku-short',
      when: { model: ['claude-haiku-5.5'], promptTokensBelow: 100_000 },
      rates: { tokens: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 } },
      modifiers: [
        { name: 'batch', factor: 0.5, when: { batch: true } },
        { name: 'residency-us', factor: 1.1, when: { residency: 'us' } },
        { name: 'fast', factor: 2, when: { speed: 'fast' } },
      ],
    },
    {
      id: 'haiku-long',
      when: { model: ['claude-haiku-5.5'], promptTokensAtLeast: 100_000 },
      rates: { tokens: { input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05 } },
      modifiers: [
        { name: 'batch', factor: 0.5, when: { batch: true } },
        { name: 'residency-us', factor: 1.1, when: { residency: 'us' } },
      ],
    },
  ],
}

const DEEPSEEK = {
  accountId: 'deepseek',
  unit: 'per-token',
  rules: [
    {
      id: 'ds-offpeak',
      when: { model: ['deepseek-flash'], window: 'off-peak' },
      rates: { tokens: { input: 0.15, output: 0.6, cacheRead: 0.003 } },
    },
    {
      id: 'ds-peak',
      when: { model: ['deepseek-flash'], window: 'peak' },
      rates: { tokens: { input: 0.3, output: 1.2, cacheRead: 0.006 } },
    },
    {
      id: 'search-per-call',
      when: { model: ['deepseek-flash'] },
      rates: { external: { 'call.search': 750 } },
    },
  ],
}

const cost = (snap, opts) => {
  const usage = opts.usage
  const ctx = contextOf({ model: opts.model, usage, ...opts })
  const r = priceOf(snap, ctx, usage)
  assert.equal(r.ok, true, r.detail)
  return r
}

/* ── Anthropic Haiku 5.5 ────────────────────────────────── */

test('Haiku 短请求：50000×0.1 + 1000×0.5 = 5500', () => {
  const r = cost(HAIKU, { model: 'claude-haiku-5.5', usage: { tokens: { input: 50_000, output: 1_000 } } })
  assert.equal(r.micro, 5_500)
  assert.deepEqual(r.rules, ['haiku-short'])
  assert.deepEqual(r.modifiers, [])
})

test('Haiku 长请求：触发高价档，整条按高价 62500', () => {
  const r = cost(HAIKU, { model: 'claude-haiku-5.5', usage: { tokens: { input: 120_000, output: 1_000 } } })
  assert.equal(r.micro, 62_500)
  assert.deepEqual(r.rules, ['haiku-long'])
})

test('Haiku 分段边界：99999 用低价，100000 用高价', () => {
  const below = cost(HAIKU, { model: 'claude-haiku-5.5', usage: { tokens: { input: 99_999, output: 0 } } })
  const at = cost(HAIKU, { model: 'claude-haiku-5.5', usage: { tokens: { input: 100_000, output: 0 } } })
  assert.deepEqual(below.rules, ['haiku-short'])
  assert.deepEqual(at.rules, ['haiku-long'])
  assert.equal(below.micro, Math.round(99_999 * 0.1))
  assert.equal(at.micro, Math.round(100_000 * 0.5))
})

test('Haiku 缓存读写：prompt length 计入缓存，仍走短档', () => {
  const r = cost(HAIKU, {
    model: 'claude-haiku-5.5',
    usage: { tokens: { input: 0, output: 0, cacheWrite: 10_000, cacheRead: 50_000 } },
  })
  assert.equal(r.micro, Math.round(10_000 * 0.125 + 50_000 * 0.01)) // 1750
  assert.deepEqual(r.rules, ['haiku-short'])
})

test('Haiku 批量折扣：只在 batch 时生效，0.5×', () => {
  const plain = cost(HAIKU, { model: 'claude-haiku-5.5', usage: { tokens: { input: 50_000, output: 1_000 } } })
  const batch = cost(HAIKU, {
    model: 'claude-haiku-5.5', batch: true,
    usage: { tokens: { input: 50_000, output: 1_000 } },
  })
  assert.equal(plain.micro, 5_500)
  assert.equal(batch.micro, 2_750)
  assert.deepEqual(batch.modifiers.map((m) => m.name), ['batch'])
})

test('Haiku 倍率可叠加：batch × residency × fast = 1.1×', () => {
  const r = cost(HAIKU, {
    model: 'claude-haiku-5.5', batch: true, residency: 'us', speed: 'fast',
    usage: { tokens: { input: 50_000, output: 1_000 } },
  })
  // 0.5 × 1.1 × 2 = 1.1
  assert.equal(r.micro, Math.round(5_500 * 1.1)) // 6050
  assert.deepEqual(r.modifiers.map((m) => m.name).sort(), ['batch', 'fast', 'residency-us'])
})

test('Haiku 地域加成单独生效：1.1×', () => {
  const r = cost(HAIKU, {
    model: 'claude-haiku-5.5', residency: 'us',
    usage: { tokens: { input: 50_000, output: 1_000 } },
  })
  assert.equal(r.micro, Math.round(5_500 * 1.1)) // 6050
  assert.deepEqual(r.modifiers.map((m) => m.name), ['residency-us'])
})

/* ── DeepSeek ───────────────────────────────────────────── */

test('DeepSeek 谷时：1e6×0.15 + 1e5×0.6 = 210000', () => {
  const r = cost(DEEPSEEK, {
    model: 'deepseek-flash', window: 'off-peak',
    usage: { tokens: { input: 1_000_000, output: 100_000 } },
  })
  assert.equal(r.micro, 210_000)
  assert.deepEqual(r.rules.sort(), ['ds-offpeak', 'search-per-call'])
})

test('DeepSeek 峰时正好是谷时的 2 倍', () => {
  const use = { tokens: { input: 1_000_000, output: 100_000 } }
  const off = cost(DEEPSEEK, { model: 'deepseek-flash', window: 'off-peak', usage: use })
  const peak = cost(DEEPSEEK, { model: 'deepseek-flash', window: 'peak', usage: use })
  assert.equal(peak.micro, 2 * off.micro)
  assert.equal(peak.micro, 420_000)
})

test('DeepSeek 缓存命中价与未命中价并存', () => {
  const r = cost(DEEPSEEK, {
    model: 'deepseek-flash', window: 'off-peak',
    usage: { tokens: { input: 1_000_000, output: 0, cacheRead: 1_000_000 } },
  })
  // 1e6×0.15 + 1e6×0.003
  assert.equal(r.micro, Math.round(1_000_000 * 0.15 + 1_000_000 * 0.003))
})

test('DeepSeek 搜索按次：与 token 费用相加，不互相吞掉', () => {
  const r = cost(DEEPSEEK, {
    model: 'deepseek-flash', window: 'off-peak',
    usage: { tokens: { input: 100, output: 50 }, external: { 'call.search': 1 } },
  })
  // token 100×0.15 + 50×0.6 = 45；搜索 1×750；合计 795
  assert.equal(r.micro, 795)
  assert.deepEqual(r.rules.sort(), ['ds-offpeak', 'search-per-call'])
})

test('有用量却无单价 → PRICING_UNPRICED_USAGE，不静默按 0 计', () => {
  // DeepSeek 只有 peak/off-peak 两条 token 规则。传入其他 window 时
  // 只命中 search-per-call，token 单价缺失——必须报错而非算成 0。
  const usage = { tokens: { input: 1000, output: 100 } }
  const r = priceOf(DEEPSEEK, contextOf({ model: 'deepseek-flash', usage, window: 'any' }), usage)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_UNPRICED_USAGE')
  assert.match(r.detail, /usage\.tokens\.input/)
})

test('用量为 0 的字段缺单价不算错误', () => {
  const usage = { tokens: { input: 1000, output: 100, cacheRead: 0 } }
  const r = priceOf(DEEPSEEK, contextOf({ model: 'deepseek-flash', usage, window: 'off-peak' }), usage)
  assert.equal(r.ok, true)
  assert.equal(r.micro, Math.round(1000 * 0.15 + 100 * 0.6))
})

/* ── 错误路径 ───────────────────────────────────────────── */

test('无规则命中 → PRICING_NO_RULE', () => {
  const usage = { tokens: { input: 1000, output: 100 } }
  const r = priceOf(DEEPSEEK, contextOf({ model: 'unknown-model', usage }), usage)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_NO_RULE')
})

test('两条命中规则提供同一单价键 → PRICING_RULE_CONFLICT', () => {
  const bad = {
    rules: [
      { id: 'a', when: { model: ['m'] }, rates: { tokens: { input: 1 } } },
      { id: 'b', when: { model: ['m'] }, rates: { tokens: { input: 2 } } },
    ],
  }
  const usage = { tokens: { input: 1000 } }
  const r = priceOf(bad, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_RULE_CONFLICT')
  assert.match(r.detail, /tokens\.input/)
})

test('互斥的分段条件不会冲突', () => {
  const usage = { tokens: { input: 150_000 } }
  const r = priceOf(HAIKU, contextOf({ model: 'claude-haiku-5.5', usage }), usage)
  assert.equal(r.ok, true)
  assert.deepEqual(r.rules, ['haiku-long'])
})


/* ── Modifier.appliesTo：倍率只作用于指定键 ────────────── */

test('appliesTo：缓存写倍率不影响 output', () => {
  // Anthropic「缓存写 1h = 2× 输入价」，输出价不受影响
  const snap = {
    rules: [{
      id: 'haiku',
      when: { model: ['claude-haiku-5.5'] },
      rates: { tokens: { input: 0.1, output: 0.5, cacheWrite: 0.125 } },
      modifiers: [{
        name: 'cache-write-1h',
        factor: 2,
        when: { cacheDuration: '1h' },
        appliesTo: ['tokens.cacheWrite', 'tokens.input'],
      }],
    }],
  }
  const usage = { tokens: { input: 0, output: 1000, cacheWrite: 10_000 } }
  const r = priceOf(snap, contextOf({ model: 'claude-haiku-5.5', usage, cacheDuration: '1h' }), usage)
  assert.equal(r.ok, true)
  // 10000 × 0.125 × 2 = 2500；1000 × 0.5 = 500（不被乘）
  assert.equal(r.micro, 3000)
  assert.equal(r.effective.tokens.output, 0.5)
  assert.equal(r.effective.tokens.cacheWrite, 0.25)
})

test('appliesTo 缺省时作用于全部键（保持原有语义）', () => {
  const snap = {
    rules: [{
      id: 'r',
      when: { model: ['m'] },
      rates: { tokens: { input: 1, output: 2 } },
      modifiers: [{ name: 'batch', factor: 0.5, when: { batch: true } }],
    }],
  }
  const usage = { tokens: { input: 100, output: 100 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage, batch: true }), usage)
  assert.equal(r.micro, 150)  // (100×1 + 100×2) × 0.5
})

/* ── exactPriceOf：有理数精确重算 ─────────────────────── */

test('精确重算：1.1 倍率还原为 11/10', () => {
  const snap = {
    rules: [{
      id: 'r', when: { model: ['m'] },
      rates: { tokens: { input: 100 } },
      modifiers: [{ name: 'residency', factor: 1.1, appliesTo: ['tokens.input'] }],
    }],
  }
  const usage = { tokens: { input: 650 } }
  const r = exactPriceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.ok, true)
  // 650 × 100 × 1.1 = 71500；结果是约分后的 71500/1，不是 715000/10。
  assert.equal(r.numerator, 71500n)
  assert.equal(r.denominator, 1n)
  assert.equal(Number(r.numerator) / Number(r.denominator), 71_500)
})

test('精确重算：从源算，不从已舍入的 micro 反推', () => {
  // 0.7 微 × 1.1 = 0.77 微。旧实现从 Math.round(0.77)=1 反推，
  // 得到 10n/10n = 1，比真值高 30%。这条用例锁死那个缺陷。
  const snap = {
    rules: [{
      id: 'r', when: { model: ['m'] },
      rates: { tokens: { input: 0.7 } },
      modifiers: [{ name: 'residency', factor: 1.1, appliesTo: ['tokens.input'] }],
    }],
  }
  const usage = { tokens: { input: 1 } }
  const r = exactPriceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.ok, true)
  assert.equal(r.numerator, 77n)
  assert.equal(r.denominator, 100n)
  assert.equal(r.micro, 1) // 0.77 舍入到 1（展示用），但精确值保留为 77/100
})

test('精确重算：无法表示的倍率报 PRICING_NOT_EXACT', () => {
  // Math.PI 是有限 double，能精确还原成有理数（十进制表示），
  // 因此不再报错——这是有意的行为变化：能精确就别假装精确不了。
  // 真正不可表示的是非有限数（NaN / Infinity）。
  const snap = {
    rules: [{
      id: 'r', when: { model: ['m'] },
      rates: { tokens: { input: 100 } },
      modifiers: [{ name: 'broken', factor: Number.NaN, appliesTo: ['tokens.input'] }],
    }],
  }
  const usage = { tokens: { input: 100 } }
  const r = exactPriceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_NOT_EXACT')
})

test('精确重算：有限浮点倍率都能还原（含 Math.PI 与次微单价）', () => {
  for (const factor of [Math.PI, 0.00075, 0.000225, 0.000045, 1 / 3]) {
    const snap = {
      rules: [{
        id: 'r', when: { model: ['m'] },
        rates: { tokens: { input: 1 } },
        modifiers: [{ name: 'm', factor, appliesTo: ['tokens.input'] }],
      }],
    }
    const usage = { tokens: { input: 1_000_000 } }
    const r = exactPriceOf(snap, contextOf({ model: 'm', usage }), usage)
    assert.equal(r.ok, true, `${factor} 应可还原`)
    // 精确值与浮点直算的相对误差应在 1e-12 内
    const got = Number(r.numerator) / Number(r.denominator)
    assert.ok(Math.abs(got - 1_000_000 * factor) / (1_000_000 * factor) < 1e-12)
  }
})

test('rationalOf：十进制精确还原，覆盖试分母法的盲区', () => {
  assert.deepEqual(rationalOf(0.5), { num: 1n, den: 2n })
  assert.deepEqual(rationalOf(1.1), { num: 11n, den: 10n })
  assert.deepEqual(rationalOf(0.00075), { num: 3n, den: 4000n })
  assert.deepEqual(rationalOf(0.000225), { num: 9n, den: 40000n })
  assert.deepEqual(rationalOf(1e-7), { num: 1n, den: 10_000_000n })
  assert.equal(rationalOf(Number.NaN), null)
  assert.equal(rationalOf(Number.POSITIVE_INFINITY), null)
})

test('findRational 覆盖常见倍率', () => {
  assert.deepEqual(findRational(0.5), [1, 2])
  assert.deepEqual(findRational(1.1), [11, 10])
  assert.deepEqual(findRational(0.7), [7, 10])
  assert.deepEqual(findRational(1 / 3), [1, 3])
  assert.equal(findRational(Math.PI), null)
})

test('findRational 的已知盲区：次微单价无法用试分母还原', () => {
  // 这三条是真实官方单价（按次 $0.00075、按页 $0.000225、按字符 $0.000045）。
  // 试到分母 10000 都不整除，因此精确重算必须走 rationalOf。
  assert.equal(findRational(0.00075), null)
  assert.equal(findRational(0.000225), null)
  assert.equal(findRational(0.000045), null)
})

/* ── 倍率作用域：跨规则不得越界 ───────────────────────── */

test('修正项只作用于本规则提供的键，不越界到别的规则', () => {
  // 实测反例：DeepSeek 谷时 0.5× 若越界到搜索费，会漏算 375 微美元。
  const snap = {
    rules: [
      {
        id: 'token',
        when: { model: ['deepseek-flash'] },
        rates: { tokens: { input: 0.3, output: 1.2 } },
        modifiers: [{ name: 'off-peak', factor: 0.5, when: { window: 'off-peak' } }],
      },
      {
        id: 'search',
        when: { model: ['deepseek-flash'] },
        rates: { external: { 'call.search': 750 } },
      },
    ],
  }
  const usage = { tokens: { input: 1_000_000, output: 100_000 }, external: { 'call.search': 1 } }
  const r = priceOf(snap, contextOf({ model: 'deepseek-flash', window: 'off-peak', usage }), usage)
  assert.equal(r.ok, true)
  // token: (1e6×0.3 + 1e5×1.2) × 0.5 = 210000；搜索: 750（不打折）
  assert.equal(r.micro, 210_750)
  assert.equal(r.effective.external['call.search'], 750)
  assert.equal(r.effective.tokens.input, 0.15)
})

test('appliesTo 显式列出跨规则的键也不生效', () => {
  // 作用域的第二道闸：即使写了 appliesTo，也只在自己提供的键上生效。
  const snap = {
    rules: [
      {
        id: 'token',
        when: { model: ['m'] },
        rates: { tokens: { input: 1 } },
        modifiers: [{ name: 'batch', factor: 0.5, appliesTo: ['tokens.input', 'external.call.search'] }],
      },
      { id: 'search', when: { model: ['m'] }, rates: { external: { 'call.search': 100 } } },
    ],
  }
  const usage = { tokens: { input: 10 }, external: { 'call.search': 1 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage, batch: true }), usage)
  assert.equal(r.micro, 105) // 10×1×0.5 + 100
})

/* ── 倍率组合：顺序无关与可交换性 ─────────────────────── */

test('倍率连乘与顺序无关（有理数结算下严格相等）', () => {
  const factors = [1.1, 0.5, 2, 1.25, 0.9, 1.15, 0.85, 1.05]
  const mk = (fs) => ({
    rules: [{
      id: 'r', when: { model: ['m'] },
      rates: { tokens: { input: 0.7 } },
      modifiers: fs.map((f, i) => ({ name: 'm' + i, factor: f })),
    }],
  })
  const usage = { tokens: { input: 999_999 } }
  const fwd = priceOf(mk(factors), contextOf({ model: 'm', usage }), usage)
  const rev = priceOf(mk([...factors].reverse()), contextOf({ model: 'm', usage }), usage)
  assert.equal(fwd.micro, rev.micro)
  // 精确值也必须相同
  const ef = exactPriceOf(mk(factors), contextOf({ model: 'm', usage }), usage)
  const er = exactPriceOf(mk([...factors].reverse()), contextOf({ model: 'm', usage }), usage)
  assert.equal(ef.numerator * er.denominator, er.numerator * ef.denominator)
})

test('appliesTo 与多规则叠加：作用域互不串味', () => {
  const snap = {
    rules: [
      {
        id: 'a', when: { model: ['m'] },
        rates: { tokens: { input: 1, output: 2 } },
        modifiers: [{ name: 'batch', factor: 0.5, when: { batch: true }, appliesTo: ['tokens.input'] }],
      },
      {
        id: 'b', when: { model: ['m'] },
        rates: { external: { 'call.search': 100 } },
        modifiers: [{ name: 'promo', factor: 3, appliesTo: ['external.call.search'] }],
      },
    ],
  }
  const usage = { tokens: { input: 100, output: 100 }, external: { 'call.search': 1 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage, batch: true }), usage)
  assert.equal(r.micro, 550) // 100×0.5 + 100×2 + 100×3
})

test('倍率作用于 external 计量', () => {
  const snap = {
    rules: [{
      id: 'r', when: { model: ['m'] },
      rates: { external: { 'call.search': 1000 } },
      modifiers: [{ name: 'bulk', factor: 0.8 }],
    }],
  }
  const usage = { tokens: { input: 0, output: 0 }, external: { 'call.search': 5 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.micro, 4000) // 5 × 1000 × 0.8
  assert.equal(r.effective.external['call.search'], 800)
})

/* ── 数值精度边界 ─────────────────────────────────────── */

test('长倍率链不累积误差：40 层 1.1 与精确值逐位一致', () => {
  const snap = {
    rules: [{
      id: 'r', when: { model: ['m'] },
      rates: { tokens: { input: 1 } },
      modifiers: Array.from({ length: 40 }, (_, i) => ({ name: 'm' + i, factor: 1.1 })),
    }],
  }
  const usage = { tokens: { input: 1 } }
  const r = exactPriceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.ok, true)
  // 精确值 = 11^40 / 10^40，约分后分母仍是 10^40 的因子
  const truth = rationalOf(1.1)
  let num = 1n
  let den = 1n
  for (let i = 0; i < 40; i += 1) { num *= truth.num; den *= truth.den }
  assert.equal(r.numerator * den, num * r.denominator) // 交叉相乘比较，避免依赖约分形式
})

test('极端 token 数仍在安全整数内：4M input × 最高单价', () => {
  const snap = { rules: [{ id: 'r', when: { model: ['m'] }, rates: { tokens: { input: 15 } } }] }
  const usage = { tokens: { input: 4_000_000 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.micro, 60_000_000) // $60
  assert.ok(r.micro < Number.MAX_SAFE_INTEGER)
  // 余量：还能放大约 1.5 亿倍
  assert.ok(Number.MAX_SAFE_INTEGER / r.micro > 1e8)
})

test('次微单价单行归零但不报错（归零是量级问题，不是缺陷）', () => {
  // $0.003/1M × 1 token = 0.003 微，舍入到 0
  const snap = { rules: [{ id: 'r', when: { model: ['m'] }, rates: { tokens: { cacheRead: 0.003 } } }] }
  const usage = { tokens: { input: 0, output: 0, cacheRead: 1 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.ok, true)
  assert.equal(r.micro, 0)
  // 但精确值不为零，对账时可用
  const e = exactPriceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(e.ok, true)
  assert.ok(e.numerator > 0n)
})

/* ── 用量校验 ─────────────────────────────────────────── */

test('负数或非整数用量被拒绝，不静默取整', () => {
  const snap = { rules: [{ id: 'r', when: { model: ['m'] }, rates: { tokens: { input: 1 } } }] }
  for (const input of [-100, 1.5, Number.NaN]) {
    const usage = { tokens: { input } }
    const r = priceOf(snap, contextOf({ model: 'm', usage }), usage)
    assert.equal(r.ok, false, `input=${input} 应被拒绝`)
    assert.equal(r.code, 'PRICING_INVALID_USAGE')
  }
})

/* ── 宿主实测：cacheWrite 的语义 ──────────────────────── */

test('cacheWrite 是本次新建量，与 input/cacheRead 并列相加', () => {
  // 实测（archive/evidence/M1-schema-computation.md）：
  //   total = input + output + cacheRead + cacheWrite，727/727 全等
  // 因此计价时四者各自乘自己的单价再相加，不做任何相减或去重。
  const snap = {
    rules: [{
      id: 'r', when: { model: ['claude-haiku-5.5'] },
      rates: { tokens: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
    }],
  }
  // 取自会话 04cf4006 seq 97 的真实一行
  const usage = { tokens: { input: 4, output: 870, cacheWrite: 39_417 } }
  const r = priceOf(snap, contextOf({ model: 'claude-haiku-5.5', usage }), usage)
  assert.equal(r.ok, true)
  // 4×0.1 + 870×0.5 + 39417×0.125 = 0.4 + 435 + 4927.125 = 5362.525 → 5363
  assert.equal(r.micro, 5363)
})

test('cacheWrite 计入 promptTokens（分段判定口径）', () => {
  const ctx = contextOf({
    model: 'm',
    usage: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 100_000 } },
  })
  assert.equal(ctx.promptTokens, 100_000)
})

/* ── imageOutput：output 的子集（证据 §2.9.1 / ADR-0012 §9.1）── */

const IMAGE_SNAP = {
  rules: [{
    id: 'image',
    when: { model: ['gpt-image-1'] },
    rates: { tokens: { output: 10, imageOutput: 50 } },
  }],
}

test('imageOutput 从 output 中拆出，不重复计价', () => {
  // 对照证据 §2.9.1 的四行缺陷表：并列计价会多算，子集才对。
  const cases = [
    { output: 1000, imageOutput: 1000, expected: 50_000 },
    { output: 1000, imageOutput: 300, expected: 22_000 },
    { output: 1000, imageOutput: 0, expected: 10_000 },
    { output: 500, imageOutput: 200, expected: (500 - 200) * 10 + 200 * 50 },
  ]
  for (const { output, imageOutput, expected } of cases) {
    const usage = { tokens: { input: 0, output, imageOutput } }
    const r = priceOf(IMAGE_SNAP, contextOf({ model: 'gpt-image-1', usage }), usage)
    assert.equal(r.ok, true, `output=${output} image=${imageOutput}`)
    assert.equal(r.micro, expected, `output=${output} image=${imageOutput}`)
  }
})

test('imageOutput 超过 output 被拒绝，不静默截断', () => {
  // 宿主用 Math.min 截断、LiteLLM 用 max(0,…) 补零；我们报错（ADR-0012 §9.1）。
  const usage = { tokens: { input: 0, output: 500, imageOutput: 2000 } }
  const r = priceOf(IMAGE_SNAP, contextOf({ model: 'gpt-image-1', usage }), usage)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_INVALID_USAGE')
  assert.match(r.detail, /imageOutput/)
})

test('缺 imageOutput 单价时全部 output 按 output 计', () => {
  const snap = {
    rules: [{ id: 'r', when: { model: ['m'] }, rates: { tokens: { output: 10 } } }],
  }
  const usage = { tokens: { input: 0, output: 1000, imageOutput: 300 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.ok, true)
  assert.equal(r.micro, 10_000) // 全部 1000 走 output 价，不报 PRICING_UNPRICED_USAGE
})

test('imageOutput 与精确重算一致', () => {
  const usage = { tokens: { input: 0, output: 1000, imageOutput: 300 } }
  const ctx = contextOf({ model: 'gpt-image-1', usage })
  const r = priceOf(IMAGE_SNAP, ctx, usage)
  const e = exactPriceOf(IMAGE_SNAP, ctx, usage)
  assert.equal(r.micro, e.micro)
  // 700×10 + 300×50 = 22000，精确值应是整数
  assert.equal(e.numerator, 22_000n)
  assert.equal(e.denominator, 1n)
})

test('imageOutput 上的倍率只作用于 imageOutput 价', () => {
  const snap = {
    rules: [{
      id: 'r',
      when: { model: ['m'] },
      rates: { tokens: { output: 10, imageOutput: 50 } },
      modifiers: [{ name: 'promo', factor: 0.5, appliesTo: ['tokens.imageOutput'] }],
    }],
  }
  const usage = { tokens: { input: 0, output: 1000, imageOutput: 300 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage }), usage)
  // 700×10 + 300×50×0.5 = 7000 + 7500 = 14500
  assert.equal(r.micro, 14_500)
  assert.equal(r.effective.tokens.output, 10)
  assert.equal(r.effective.tokens.imageOutput, 25)
})

/* ── cacheDuration：缺失时不约束（证据 §2.9.2 / ADR-0012 §9.2）── */

test('cacheDuration 缺失时不约束，规则仍然命中', () => {
  // 宿主不透出 cacheWrite1h，ctx.cacheDuration 恒为 undefined。
  // 若判不命中，整条规则连同单价一起消失，该行 cost = null。
  const snap = {
    rules: [{
      id: 'r',
      when: { model: ['m'], cacheDuration: '1h' },
      rates: { tokens: { input: 1 } },
    }],
  }
  const usage = { tokens: { input: 100 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage }), usage) // 不给 cacheDuration
  assert.equal(r.ok, true)
  assert.equal(r.micro, 100)
})

test('cacheDuration 已知且不匹配时仍然不命中', () => {
  const snap = {
    rules: [{
      id: 'r',
      when: { model: ['m'], cacheDuration: '1h' },
      rates: { tokens: { input: 1 } },
    }],
  }
  const usage = { tokens: { input: 100 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage, cacheDuration: '5m' }), usage)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_NO_RULE')
})

test('cacheDuration 已知且匹配时命中', () => {
  const snap = {
    rules: [{
      id: 'r',
      when: { model: ['m'], cacheDuration: '1h' },
      rates: { tokens: { input: 1 } },
    }],
  }
  const usage = { tokens: { input: 100 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage, cacheDuration: '1h' }), usage)
  assert.equal(r.ok, true)
  assert.equal(r.micro, 100)
})

/* ── 缓存价缺失不得用 input 价替代（证据 §2.10）────────── */

test('缺 cacheRead 价必须报错，不得用 input 价替代', () => {
  // 原设计规定「缓存价缺失按 input 价替代，标 substituted/bias:over」。
  // 实测推翻：input 价是 cacheRead 价的 5–50 倍，全量替代让合计从
  // $7.235 涨到 $41.665（+476%），且 Haiku 的 cacheWrite 反而低估 18%。
  // 所以引擎必须报错，不能悄悄替代——这条用例防止有人「优化」回去。
  const snap = {
    rules: [{ id: 'r', when: { model: ['m'] }, rates: { tokens: { input: 0.1, output: 0.5 } } }],
  }
  const usage = { tokens: { input: 1200, output: 300, cacheRead: 8000 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_UNPRICED_USAGE')
  assert.match(r.detail, /cacheRead/)
})

test('缺 cacheWrite 价同样报错，不得替代', () => {
  const snap = {
    rules: [{ id: 'r', when: { model: ['m'] }, rates: { tokens: { input: 0.1, output: 0.5 } } }],
  }
  const usage = { tokens: { input: 4, output: 870, cacheWrite: 39_417 } }
  const r = priceOf(snap, contextOf({ model: 'm', usage }), usage)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_UNPRICED_USAGE')
  assert.match(r.detail, /cacheWrite/)
})

test('替代方案会高估多少：input 价是 cacheRead 价的 10 倍时', () => {
  // 这条不是测引擎，而是把「为什么不能替代」量化成可执行的数字，
  // 防止结论随时间漂移。Haiku 的真实价：input 0.1 / cacheRead 0.01。
  const correct = { rules: [{ id: 'r', when: { model: ['m'] }, rates: { tokens: { input: 0.1, output: 0.5, cacheRead: 0.01 } } }] }
  const usage = { tokens: { input: 0, output: 0, cacheRead: 8000 } }
  const good = priceOf(correct, contextOf({ model: 'm', usage }), usage)
  assert.equal(good.ok, true)
  assert.equal(good.micro, 80) // 8000 × 0.01 = 80 微

  // 若按 input 价替代：8000 × 0.1 = 800 微，高估 10 倍。
  const substituted = 8000 * 0.1
  assert.equal(substituted / good.micro, 10)
})
