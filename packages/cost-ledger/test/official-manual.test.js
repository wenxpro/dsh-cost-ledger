import test from 'node:test'
import assert from 'node:assert/strict'

import { officialToManual, peakRulesOf } from '../src/pricing/official-manual.js'

const officialFixture = {
  _meta: { source: 'https://example.test', provider: 'acme', modelCount: 2 },
  peaks: {
    'deepseek/deepseek-v4.1-flash': {
      input: 0.3,
      output: 1.2,
      windows: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '01:00', to: '04:00' }],
    },
  },
  providers: {
    acme: {
      models: {
        'deepseek/deepseek-v4.1-flash': { input: 0.15, output: 0.6, cacheRead: 0.003 },
        'z-ai/glm-5.3-flash': { input: 0.15, output: 0.5, cacheRead: 0.03 },
      },
    },
  },
}

test('officialToManual: 产出可直接用的 providers', () => {
  const { providers } = officialToManual(officialFixture)
  assert.deepEqual(providers.acme.models['z-ai/glm-5.3-flash'], {
    input: 0.15, output: 0.5, cacheRead: 0.03,
  })
})

test('officialToManual: `_meta` 与 `peaks` 不混进单价表', () => {
  const { providers } = officialToManual(officialFixture)
  const models = providers.acme.models
  for (const [model, rates] of Object.entries(models)) {
    for (const key of Object.keys(rates)) {
      assert.doesNotMatch(key, /^_/, `${model} 的 rates 混进了元数据键 ${key}`)
    }
  }
})

test('officialToManual: 分时价单独交出去，不进 rates', () => {
  const { providers, windowed } = officialToManual(officialFixture)
  assert.equal(providers.acme.models['deepseek/deepseek-v4.1-flash'].input, 0.15, '基础价应保留非高峰值')
  assert.equal(windowed['deepseek/deepseek-v4.1-flash'].input, 0.3, '高峰价应单独给出')
})

test('officialToManual: 丢弃非数值字段', () => {
  const { providers } = officialToManual({
    providers: { acme: { models: { m: { input: 1, output: 2, _note: 'x', cacheRead: 'oops' } } } },
  })
  assert.deepEqual(providers.acme.models.m, { input: 1, output: 2 })
})

test('peakRulesOf: 每个分时模型两条规则，靠 window 区分', () => {
  const baseModels = { m: { input: 0.15, output: 0.6 } }
  const rules = peakRulesOf({ m: { input: 0.3, output: 1.2, windows: [] } }, { provider: 'acme', baseModels })

  assert.equal(rules.length, 2)
  const offPeak = rules.find((r) => r.when.window === 'offPeak')
  const peak = rules.find((r) => r.when.window === 'peak')

  assert.deepEqual(offPeak.rates.tokens, { input: 0.15, output: 0.6 })
  assert.deepEqual(peak.rates.tokens, { input: 0.3, output: 1.2 })
})

test('peakRulesOf: peak 与 offPeak 互补且完备', () => {
  // 两条规则的 window 必须恰好覆盖 R-1 的两个取值，否则有一半时间算不出价。
  const rules = peakRulesOf({ m: { input: 2, output: 4, windows: [] } }, {
    provider: 'acme', baseModels: { m: { input: 1, output: 2 } },
  })
  const windowsSeen = new Set(rules.map((r) => r.when.window))
  assert.deepEqual([...windowsSeen].sort(), ['offPeak', 'peak'])
})

test('peakRulesOf: 基础价里没有的模型不生成规则', () => {
  const rules = peakRulesOf({ ghost: { input: 1, output: 2, windows: [] } }, {
    provider: 'acme', baseModels: {},
  })
  assert.deepEqual(rules, [], '没有基础价就没有可叠加的对象，不能凭空造规则')
})

test('officialToManual: 别名的 provider 也拿到同一份价表', () => {
  // 实测：`commandcode` 与 `commandcode-claude` 是同一账户的两条 provider，
  // 官方页只有一份价。不展开别名会有 18 行永久算不出钱。
  const withAlias = {
    ...officialFixture,
    _meta: { ...officialFixture._meta, aliases: ['acme-claude'] },
  }
  const { providers } = officialToManual(withAlias)

  assert.ok(providers['acme-claude'], '别名 provider 应存在')
  assert.deepEqual(
    providers['acme-claude'].models,
    providers.acme.models,
    '别名应与主 provider 有相同的模型表',
  )
})
