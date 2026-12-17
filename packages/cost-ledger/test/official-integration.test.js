import test from 'node:test'
import assert from 'node:assert/strict'

import { buildSnapshots } from '../src/index.js'

/**
 * 官方价目录接入的端到端行为。
 *
 * 这些用例锁住两个**真机上才发现**的缺陷：
 *   1. `readDir` 返回的键已去掉 `.json`，若再按扩展名过滤会整目录被跳过
 *      （表现为覆盖率一直是 0%，但没有任何报错）；
 *   2. 同一账户下的别名 provider（`commandcode-claude`）不展开就永远「无快照」。
 */

const officialFile = {
  _meta: { source: 'https://example.test', provider: 'acme', aliases: ['acme-claude'] },
  peaks: {
    m1: {
      input: 3,
      output: 12,
      windows: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '01:00', to: '04:00' }],
    },
  },
  providers: {
    acme: {
      models: {
        m1: { input: 1.5, output: 6, cacheRead: 0.15 },
        m2: { input: 0.2, output: 0.8 },
      },
    },
  },
}

/** `readDir` 的键按宿主约定去掉扩展名。 */
const readDirOf = (files) => () => files

const snapOf = (snaps, provider) => snaps.find((s) => s.provider === provider)
const rulesOf = (snap, model) => (snap.rules ?? []).filter((r) => r.when?.model?.includes(model))

test('officialPricesDir: 目录键无扩展名时仍能加载', () => {
  // 这就是那个 bug：若按 `.json` 过滤，`acme` 会被整份跳过。
  const snaps = buildSnapshots(
    { officialPricesDir: '/prices' },
    { readDir: readDirOf({ acme: officialFile }) },
  )
  assert.ok(snapOf(snaps, 'acme'), '官方目录的 provider 应生成快照')
})

test('officialPricesDir: 别名 provider 也生成快照', () => {
  const snaps = buildSnapshots(
    { officialPricesDir: '/prices' },
    { readDir: readDirOf({ acme: officialFile }) },
  )
  const alias = snapOf(snaps, 'acme-claude')
  assert.ok(alias, '别名 provider 应存在')
  assert.equal(rulesOf(alias, 'm2').length > 0, true, '别名应带同一份价表')
})

test('officialPricesDir: 未配置时不影响既有行为', () => {
  const snaps = buildSnapshots({}, { readDir: readDirOf({ acme: officialFile }) })
  assert.deepEqual(snaps, [], '未配置 officialPricesDir 时不该凭空加载价格')
})

test('分时价展开成互补的 offPeak / peak 两条', () => {
  const snaps = buildSnapshots(
    { officialPricesDir: '/prices' },
    { readDir: readDirOf({ acme: officialFile }) },
  )
  const m1 = rulesOf(snapOf(snaps, 'acme'), 'm1')

  const offPeak = m1.find((r) => r.when.window === 'offPeak')
  const peak = m1.find((r) => r.when.window === 'peak')

  assert.ok(offPeak, '必须有 window=offPeak 的规则')
  assert.ok(peak, '必须有 window=peak 的规则')
  assert.equal(offPeak.rates.tokens.input, 1.5, '非高峰价 = 表内价')
  assert.equal(peak.rates.tokens.input, 3, '高峰价来自 peaks')
})

test('基础规则必须显式写 offPeak，不能省略 window', () => {
  // 省略 window 意味着恒命中：高峰时两条规则会同时提供 input/output，
  // 引擎报 PRICING_RULE_CONFLICT，整行算不出价。这个 bug 真机验证时才发现。
  const snaps = buildSnapshots(
    { officialPricesDir: '/prices' },
    { readDir: readDirOf({ acme: officialFile }) },
  )
  const m1 = rulesOf(snapOf(snaps, 'acme'), 'm1')

  assert.equal(m1.length, 2, '分时模型恰好两条规则')
  for (const rule of m1) {
    assert.notEqual(rule.when.window, undefined, `${rule.id} 缺 window 会与另一条同时命中`)
  }
  assert.deepEqual(
    m1.map((r) => r.when.window).sort(),
    ['offPeak', 'peak'],
    '两条规则的 window 必须互补',
  )
})

test('时段未知时按非高峰计，不会 PRICING_NO_RULE', () => {
  // `contextOf` 把缺省时段归一化为 offPeak，所以分时模型在任何上下文都能算价。
  const snaps = buildSnapshots(
    { officialPricesDir: '/prices' },
    { readDir: readDirOf({ acme: officialFile }) },
  )
  const m1 = rulesOf(snapOf(snaps, 'acme'), 'm1')
  const offPeak = m1.find((r) => r.when.window === 'offPeak')

  assert.ok(offPeak, '未知时段要能命中一条，否则回填与覆盖率抽样全线失败')
})

test('非分时模型只有一条规则', () => {
  const snaps = buildSnapshots(
    { officialPricesDir: '/prices' },
    { readDir: readDirOf({ acme: officialFile }) },
  )
  const m2 = rulesOf(snapOf(snaps, 'acme'), 'm2')
  assert.equal(m2.length, 1, '没有 peaks 的模型不该被展开')
  assert.equal(m2[0].when.window, undefined)
})

test('坏文件被跳过并上报，不拖垮整份价表', () => {
  const errors = []
  const snaps = buildSnapshots(
    { officialPricesDir: '/prices' },
    {
      readDir: readDirOf({
        good: officialFile,
        // 让 officialToManual 抛错：providers 不是对象会被 Object.entries 拒。
        bad: { providers: 'not-an-object', _meta: { aliases: 'also-wrong' } },
      }),
      onShapeError: (e) => errors.push(e),
    },
  )

  assert.ok(snapOf(snaps, 'acme'), '好文件应正常加载')
  assert.ok(errors.length > 0, '坏文件必须上报，不能静默吞掉')
  assert.equal(errors[0].kind, 'official-prices')
})
