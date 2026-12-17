import test from 'node:test'
import assert from 'node:assert/strict'

import { buildSnapshots } from '../src/index.js'
import { settle } from '../src/ledger/settle.js'

/**
 * 分时价的端到端结算行为。
 *
 * 前一个测试文件只验规则形状；这里验**算出来的钱对不对**。
 * 规则形状对但金额错是完全可能的——`PRICING_RULE_CONFLICT` 只在真正调用
 * `settle` 时才暴露，形状断言看不出来。
 */

const officialFile = {
  _meta: { source: 'https://example.test', provider: 'acme' },
  peaks: {
    m1: {
      input: 0.3,
      output: 1.2,
      windows: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '01:00', to: '04:00' }],
    },
  },
  providers: {
    acme: { models: { m1: { input: 0.15, output: 0.6, cacheRead: 0.03 } } },
  },
}

const readDirOf = (files) => () => files
const snapsOf = () => buildSnapshots(
  { officialPricesDir: '/prices' },
  { readDir: readDirOf({ acme: officialFile }) },
)

const price = (window) => settle({
  snapshot: snapsOf().find((s) => s.provider === 'acme'),
  model: 'm1',
  usage: { tokens: { input: 1_000_000, output: 0 } },
  ...(window ? { ctx: { window } } : {}),
  snapshotRef: { accountId: 'acme', provider: 'acme', id: 'v1' },
})

test('高峰价恰好是非高峰的两倍（按 1M input 验算）', () => {
  const off = price('offPeak')
  const peak = price('peak')

  assert.equal(off.ok, true, `offPeak 应成功：${off.code ?? ''}`)
  assert.equal(peak.ok, true, `peak 应成功：${peak.code ?? ''}`)

  // 0.15 USD/M × 1M = 150000 微；高峰 0.3 USD/M × 1M = 300000 微。
  assert.equal(off.cost.micro, 150_000)
  assert.equal(peak.cost.micro, 300_000)
  assert.equal(peak.cost.micro, off.cost.micro * 2)
})

test('两个时段都成功，不出现 RULE_CONFLICT', () => {
  // 这是真机才发现的缺陷：基础规则省略 window 时会与 peak 同时命中，
  // 引擎报 PRICING_RULE_CONFLICT，整行算不出钱。
  for (const w of ['offPeak', 'peak']) {
    const r = price(w)
    assert.equal(r.ok, true, `${w} 不应冲突：${r.code ?? ''}`)
    assert.doesNotMatch(String(r.code ?? ''), /CONFLICT/)
  }
})

test('时段未知时按非高峰计', () => {
  const r = price() // 不传 window
  assert.equal(r.ok, true, `未传时段应能算价：${r.code ?? ''}`)
  assert.equal(r.cost.micro, 150_000, '未知时段用表内价（非高峰）')
  assert.match(r.pricing.ruleId, /offPeak/)
})

test('命中高峰规则时 ruleId 可追溯', () => {
  const r = price('peak')
  assert.match(r.pricing.ruleId, /:peak$/, 'ruleId 必须能指出命中的是高峰规则')
})

test('分时规则不影响非分时模型', () => {
  const withBoth = {
    ...officialFile,
    providers: { acme: { models: { ...officialFile.providers.acme.models, m2: { input: 1, output: 2 } } } },
  }
  const snaps = buildSnapshots(
    { officialPricesDir: '/prices' },
    { readDir: readDirOf({ acme: withBoth }) },
  )
  const snap = snaps.find((s) => s.provider === 'acme')
  const m2Rules = snap.rules.filter((r) => r.when?.model?.includes('m2'))

  assert.equal(m2Rules.length, 1, 'm2 没有分时价，不该被展开成两条')

  const r = settle({
    snapshot: snap,
    model: 'm2',
    usage: { tokens: { input: 1_000_000, output: 0 } },
    snapshotRef: { accountId: 'acme', provider: 'acme', id: 'v1' },
  })
  assert.equal(r.ok, true)
  assert.equal(r.cost.micro, 1_000_000, '1 USD/M × 1M = 1000000 微')
})
