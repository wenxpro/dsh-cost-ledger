import test from 'node:test'
import assert from 'node:assert/strict'

import { enrichWithPricing } from '../src/index.js'
import { toLedgerEntry } from '../src/ledger/write.js'
import { savingsOf } from '../src/ledger/shadow.js'

/**
 * 影子成本的端到端验证（AC-DATA-08）。
 *
 * `shadow.test.js` 只验纯函数；这里验**插件真的把它挂到账本行上**。
 *
 * 真机上 headless 的 `session/event` 订阅不稳定（同一命令时有时无），
 * 所以这条路径用 `enrichWithPricing` 直接验证——它是事件处理里
 * 「计价 + 影子成本」的同一段逻辑，只是不经过订阅。
 */

const snapshots = [{
  id: 'v1',
  accountId: 'acme',
  provider: 'acme',
  fetchedAt: '2026-11-01T00:00:00Z',
  rules: [
    { id: 'r:cheap', when: { model: ['cheap'] }, rates: { tokens: { input: 0.1 } } },
    { id: 'r:exp', when: { model: ['expensive'] }, rates: { tokens: { input: 1 } } },
  ],
}]

const ROUTES = {
  execute: {
    qualityFloor: { attested: true },
    preferred: { provider: 'acme', model: 'expensive' },
    recommended: { provider: 'acme', model: 'cheap' },
  },
}

const row = (over = {}) => ({
  sessionId: 's1',
  seq: 1,
  ts: '2026-12-02T12:00:00Z',
  role: 'execute',
  lane: 'recommended',
  provider: 'acme',
  model: 'cheap',
  usage: { tokens: { input: 1_000_000 } },
  ...over,
})

test('实际走 cheap，影子按 preferred 的 expensive 算', () => {
  const out = enrichWithPricing(row(), snapshots, () => {}, ROUTES)

  assert.ok(out.cost, '实际成本应算出')
  assert.equal(out.cost.micro, 100_000, '0.1 USD/M × 1M')
  assert.ok(out.shadowCost, '应带影子成本')
  assert.equal(out.shadowCost.micro, 1_000_000, '1 USD/M × 1M')
})

test('影子成本高于实际成本 → 切换确实省了钱', () => {
  const out = enrichWithPricing(row(), snapshots, () => {}, ROUTES)
  const saved = savingsOf(out.cost, out.shadowCost)

  assert.deepEqual(saved, { unit: 'usd', micro: 900_000 }, '省 0.9 USD')
})

test('没有配置 routes 时不写 shadowCost', () => {
  const out = enrichWithPricing(row(), snapshots, () => {}, undefined)
  assert.ok(out.cost, '实际成本照常算')
  assert.equal(out.shadowCost, undefined, '没有 preferred 就没有反事实')
})

test('role 为 unknown 时不写 shadowCost', () => {
  // 影子成本依赖 role 找 preferred；role 都不知道时不能凭空挑一条路线。
  const out = enrichWithPricing(row({ role: 'unknown' }), snapshots, () => {}, ROUTES)
  assert.equal(out.shadowCost, undefined)
})

test('该角色没有 preferred 时不写 shadowCost', () => {
  const routes = { design: { preferred: { provider: 'acme', model: 'cheap' } } }
  const out = enrichWithPricing(row(), snapshots, () => {}, routes)
  assert.equal(out.shadowCost, undefined)
})

test('preferred 的价算不出时不写 0，而是完全没有该字段', () => {
  // 用 0 会让节省额虚高到全部（正是 AC-DATA-03 禁止的「用替代值凑数」）。
  const routes = {
    execute: {
      qualityFloor: { attested: true },
      preferred: { provider: 'acme', model: 'no-such-model' },
      recommended: { provider: 'acme', model: 'cheap' },
    },
  }
  const out = enrichWithPricing(row(), snapshots, () => {}, routes)

  assert.ok(out.cost)
  assert.equal(out.shadowCost, undefined, '算不出就不写，不写 0')
})

test('preferred 与实际同一条路线时影子等于实际，节省为 0', () => {
  const routes = {
    execute: {
      preferred: { provider: 'acme', model: 'cheap' },
      recommended: { provider: 'acme', model: 'expensive' },
    },
  }
  const out = enrichWithPricing(row(), snapshots, () => {}, routes)

  assert.equal(out.shadowCost.micro, out.cost.micro)
  assert.deepEqual(savingsOf(out.cost, out.shadowCost), { unit: 'usd', micro: 0 })
})

test('shadowCost 经过 toLedgerEntry 后仍是合法 Money', () => {
  const out = enrichWithPricing(row(), snapshots, () => {}, ROUTES)
  const entry = toLedgerEntry(
    { ...out, role: 'execute', lane: 'recommended' },
    { role: 'execute', lane: 'recommended', localDate: '2026-12-02', timeZone: 'UTC' },
  )

  assert.equal(entry.shadowCost.unit, 'usd')
  assert.equal(entry.shadowCost.micro, 1_000_000)
  assert.equal(typeof entry.shadowCost.asUsdMicro, 'number')
})

test('计价失败时不写任何成本字段', () => {
  const events = []
  const out = enrichWithPricing(row({ model: 'ghost' }), snapshots, (e) => events.push(e), ROUTES)

  assert.equal(out.cost, undefined)
  assert.equal(out.shadowCost, undefined)
  assert.ok(events.some((e) => !e.ok), '失败要上报')
})
