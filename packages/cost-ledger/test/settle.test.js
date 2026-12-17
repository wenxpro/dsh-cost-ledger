/**
 * AC-DATA-02：价格更新后历史行的 `price`/`cost` 不变。
 *
 * 判据（07-ACCEPTANCE）：「价格更新后历史行的 `price`/`cost` 不变」，
 * 证据类型「集成测试（改价后重放）」。
 *
 * 测的是两件事：
 *   1. 固化的 `pricing` 与 `cost` 不随快照变化——结算函数不查「当前价」；
 *   2. 能从行本身重放出同一金额——`replay()` 只读 `entry.pricing`，
 *      不碰任何快照。
 *
 * 这里不用假快照仓库，而是直接用两组不同的快照对象模拟「改价前/后」，
 * 因为结算函数是纯函数：只要它不接受第二个「当前快照」参数，
 * 就不可能被外部改价影响。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { settle, replay } from '../src/ledger/settle.js'
import { LedgerEntry } from '../src/domain/specs.js'

/** 改价前的快照：Haiku 短上下文价。 */
const SNAP_BEFORE = {
  accountId: 'anthropic',
  provider: 'anthropic',
  rules: [{
    id: 'haiku-standard',
    when: { model: ['claude-haiku-5.5'] },
    rates: { tokens: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
  }],
}

/** 改价后的快照：同一条规则，单价翻倍。 */
const SNAP_AFTER = {
  accountId: 'anthropic',
  provider: 'anthropic',
  rules: [{
    id: 'haiku-standard',
    when: { model: ['claude-haiku-5.5'] },
    rates: { tokens: { input: 0.2, output: 1.0, cacheRead: 0.02, cacheWrite: 0.25 } },
  }],
}

const USAGE = { tokens: { input: 4, output: 870, cacheWrite: 39_417 } }
const MODEL = 'claude-haiku-5.5'
const REF = { accountId: 'anthropic', provider: 'anthropic', id: 'v1' }

/** 造一行账本数据（用 fixed 快照结算）。 */
const entryFrom = (snapshot, ref = REF) => {
  const s = settle({ snapshot, model: MODEL, usage: USAGE, snapshotRef: ref })
  assert.equal(s.ok, true, `settle 失败：${s.code} ${s.detail}`)
  return {
    sessionId: 's1',
    seq: 1,
    ts: '2026-12-01T10:00:00Z',
    localDate: '2026-12-01',
    role: 'execute',
    lane: 'preferred',
    route: { provider: 'anthropic', model: MODEL },
    accountId: 'anthropic',
    poolId: 'anthropic-api',
    poolState: 'active',
    usage: USAGE,
    pricing: s.pricing,
    cost: s.cost,
    shadowCost: null,
    source: 'live',
  }
}

test('结算结果符合 schema', () => {
  const e = entryFrom(SNAP_BEFORE)
  assert.doesNotThrow(() => LedgerEntry.parse(e))
})

test('改价后重新结算新行得到新价，但不影响已写入的行', () => {
  const before = entryFrom(SNAP_BEFORE, { ...REF, id: 'v1' })
  const after = entryFrom(SNAP_AFTER, { ...REF, id: 'v2' })

  // 同一份 usage，改价前后金额不同——说明确实是两个价。
  assert.notEqual(before.cost.micro, after.cost.micro)
  // 4×0.1 + 870×0.5 + 39417×0.125 = 5362.525 → 5363
  assert.equal(before.cost.micro, 5363)
  // 4×0.2 + 870×1.0 + 39417×0.25 = 10725.05 → 10725
  assert.equal(after.cost.micro, 10_725)

  // 历史行原封不动：对象未被共享引用改写的证据是重放仍给旧价。
  const r = replay(before)
  assert.equal(r.ok, true)
  assert.equal(r.micro, before.cost.micro)
})

test('replay 只依赖行本身：不接收也不查任何快照', () => {
  const e = entryFrom(SNAP_BEFORE)
  // replay 的签名只有一个参数——这是结构上的保证。
  assert.equal(replay.length, 1)

  // 重放结果与固化金额一致。
  const r = replay(e)
  assert.equal(r.ok, true)
  assert.equal(r.micro, e.cost.micro)
})

test('replay 重放出的是精确值，可用于对账而非重放舍入', () => {
  const e = entryFrom(SNAP_BEFORE)
  const r = replay(e)
  assert.equal(r.ok, true)
  // 精确值 5362.525 微 = 214501/40（交叉相乘验证，不依赖约分形式）
  const expectedNum = 214_501n
  const expectedDen = 40n
  assert.equal(r.numerator * expectedDen, expectedNum * r.denominator)
  assert.equal(r.micro, 5363) // 舍入后
})

test('pricing 固化了 ruleId 与 effective，足以还原算法', () => {
  const e = entryFrom(SNAP_BEFORE)
  assert.equal(e.pricing.ruleId, 'haiku-standard')
  assert.deepEqual(e.pricing.snapshotRef, REF)
  // effective 是「单价 × 倍率链」的结果；无倍率时等于原价。
  assert.equal(e.pricing.effective.tokens.input, 0.1)
  assert.equal(e.pricing.effective.tokens.output, 0.5)
  assert.equal(e.pricing.effective.tokens.cacheWrite, 0.125)
})

test('pricing 记录了生效倍率，可解释 cost 的来源', () => {
  const snap = {
    accountId: 'deepseek',
    provider: 'deepseek',
    rules: [{
      id: 'ds-peak',
      when: { model: ['deepseek-flash'] },
      rates: { tokens: { input: 0.3, output: 1.2 } },
      modifiers: [{ name: 'off-peak', factor: 0.5, when: { window: 'off-peak' } }],
    }],
  }
  const s = settle({
    snapshot: snap,
    model: 'deepseek-flash',
    usage: { tokens: { input: 1_000_000, output: 0 } },
    ctx: { window: 'off-peak' },
  })
  assert.equal(s.ok, true)
  assert.equal(s.cost.micro, 150_000) // 1e6 × 0.3 × 0.5
  assert.equal(s.pricing.modifiers.length, 1)
  assert.equal(s.pricing.modifiers[0].name, 'off-peak')
  // effective 已含倍率：0.15，不是原始 0.3
  assert.equal(s.pricing.effective.tokens.input, 0.15)
})

test('pricing.effective 缺失的行无法重放，报 PRICING_NOT_EXACT 而非回退到当前价', () => {
  const e = entryFrom(SNAP_BEFORE)
  e.pricing = { ...e.pricing, effective: null }
  const r = replay(e)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_NOT_EXACT')
})

test('pricing 为 null 的行无法重放', () => {
  const e = entryFrom(SNAP_BEFORE)
  e.pricing = null
  const r = replay(e)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICING_NOT_EXACT')
})

test('结算失败时不构造替代金额（R-6：静默按 0 计会让覆盖率虚高）', () => {
  const noRate = {
    accountId: 'x',
    provider: 'x',
    rules: [{ id: 'r', when: { model: ['m'] }, rates: { tokens: { input: 1 } } }],
  }
  // usage 里有 output 但规则没给 output 价
  const s = settle({ snapshot: noRate, model: 'm', usage: { tokens: { input: 10, output: 5 } } })
  assert.equal(s.ok, false)
  assert.equal(s.code, 'PRICING_UNPRICED_USAGE')
  assert.equal(s.cost, null)
  assert.equal(s.pricing, null)
})

test('没有任何规则命中时报 PRICING_NO_RULE，cost 为 null', () => {
  const snap = {
    accountId: 'x',
    provider: 'x',
    rules: [{ id: 'r', when: { model: ['other'] }, rates: { tokens: { input: 1 } } }],
  }
  const s = settle({ snapshot: snap, model: 'm', usage: { tokens: { input: 10 } } })
  assert.equal(s.ok, false)
  assert.equal(s.code, 'PRICING_NO_RULE')
  assert.equal(s.cost, null)
})

test('同一份行重放多次结果稳定（幂等）', () => {
  const e = entryFrom(SNAP_BEFORE)
  const a = replay(e)
  const b = replay(e)
  assert.equal(a.micro, b.micro)
  assert.equal(a.numerator, b.numerator)
  assert.equal(a.denominator, b.denominator)
})
