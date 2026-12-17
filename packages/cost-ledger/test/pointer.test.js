/**
 * AC-FUNC-08：刷新失败保留旧快照、指针标 `stale`，路由不变。
 *
 * 三条判据拆开验：
 *   1. 失败时**不改 `latestId`**（旧快照仍然有效）；
 *   2. 指针带上 `stale`（含时间、原因、错误码）；
 *   3. 成功一次就清除 `stale`。
 *
 * 「路由不变」在 M1 只读阶段恒成立（插件从不改选择），由 lifecycle 测试
 * 的静态扫描覆盖，不在此重复。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  pointerKeyOf, pointerAfterSuccess, pointerAfterFailure, isUsable,
  describePointer, emptySnapshotPolicy,
} from '../src/pricing/pointer.js'
import { SnapshotPointer } from '../src/domain/specs.js'

const okPointer = (over = {}) => ({
  accountId: 'a',
  provider: 'p',
  latestId: 'v3',
  fetchedAt: '2026-11-01T00:00:00Z',
  ...over,
})

/* ── 键 ───────────────────────────────────────────────── */

test('指针键是 (accountId, provider)——价的作用域是三元组', () => {
  assert.equal(pointerKeyOf('a', 'p'), 'a:p')
  assert.notEqual(pointerKeyOf('a', 'p1'), pointerKeyOf('a', 'p2'))
})

/* ── 成功 ─────────────────────────────────────────────── */

test('成功后指针带 latestId 与 fetchedAt，且通过 schema', () => {
  const p = pointerAfterSuccess({ accountId: 'a', provider: 'p', latestId: 'v1', fetchedAt: '2026-12-02T00:00:00Z' })
  assert.deepEqual(p, { accountId: 'a', provider: 'p', latestId: 'v1', fetchedAt: '2026-12-02T00:00:00Z' })
  assert.doesNotThrow(() => SnapshotPointer.parse(p))
})

test('成功会清除上一次的 stale', () => {
  const stale = okPointer({ stale: { at: '2026-11-30T00:00:00Z', reason: 'timeout', code: 'SCRAPE_TIMEOUT' } })
  const p = pointerAfterSuccess({ previous: stale, accountId: 'a', provider: 'p', latestId: 'v4', fetchedAt: '2026-12-02T00:00:00Z' })
  assert.equal('stale' in p, false, '成功一次就不该再标 stale')
})

test('etag：新值覆盖旧值，缺省时沿用', () => {
  const prev = okPointer({ etag: 'old' })
  assert.equal(pointerAfterSuccess({ previous: prev, accountId: 'a', provider: 'p', latestId: 'v4', fetchedAt: 'x', etag: 'new' }).etag, 'new')
  assert.equal(pointerAfterSuccess({ previous: prev, accountId: 'a', provider: 'p', latestId: 'v4', fetchedAt: 'x' }).etag, 'old')
})

test('内容未变时只更新 fetchedAt，latestId 不变', () => {
  const prev = okPointer()
  const p = pointerAfterSuccess({ previous: prev, accountId: 'a', provider: 'p', latestId: 'v3', fetchedAt: '2026-12-02T00:00:00Z' })
  assert.equal(p.latestId, 'v3', 'hash 相同不产生新版本')
  assert.equal(p.fetchedAt, '2026-12-02T00:00:00Z', '抓取时间仍更新')
})

/* ── 失败 ─────────────────────────────────────────────── */

test('失败时保留旧 latestId——旧快照仍有效', () => {
  const prev = okPointer()
  const p = pointerAfterFailure({
    previous: prev,
    accountId: 'a',
    provider: 'p',
    stale: { at: '2026-12-02T00:00:00Z', reason: 'timeout', code: 'SCRAPE_TIMEOUT' },
  })
  assert.equal(p.latestId, 'v3', '不能清空——历史行的 snapshotRef 还指着它')
  assert.equal(p.fetchedAt, '2026-11-01T00:00:00Z', '上次成功的时间不清')
  assert.equal(p.stale.code, 'SCRAPE_TIMEOUT')
  assert.doesNotThrow(() => SnapshotPointer.parse(p))
})

test('从未成功过时失败：latestId 为 null，但仍有 stale 记录', () => {
  const p = pointerAfterFailure({
    accountId: 'a', provider: 'p',
    stale: { at: '2026-12-02T00:00:00Z', reason: 'http 401', code: 'SCRAPE_HTTP_ERROR' },
  })
  assert.equal(p.latestId, null)
  assert.equal(p.fetchedAt, null)
  assert.equal(p.stale.code, 'SCRAPE_HTTP_ERROR')
})

test('连续失败：stale 记最近一次，latestId 始终不变', () => {
  let p = okPointer()
  for (const code of ['SCRAPE_TIMEOUT', 'SCRAPE_HTTP_ERROR', 'SCRAPE_TOO_LARGE']) {
    p = pointerAfterFailure({ previous: p, accountId: 'a', provider: 'p', stale: { at: `2026-12-0${code.length}T00:00:00Z`, reason: 'r', code } })
  }
  assert.equal(p.latestId, 'v3')
  assert.equal(p.stale.code, 'SCRAPE_TOO_LARGE', '只留最近一次')
})

test('失败时不动 etag（它描述的是旧内容，仍然对）', () => {
  const prev = okPointer({ etag: 'abc' })
  const p = pointerAfterFailure({ previous: prev, accountId: 'a', provider: 'p', stale: { at: 'x', reason: 'r', code: 'C' } })
  assert.equal(p.etag, 'abc')
})

/* ── 可用性与展示 ─────────────────────────────────────── */

test('stale 不阻止计价：旧价比没价好', () => {
  const stale = okPointer({ stale: { at: 'x', reason: 'r', code: 'C' } })
  assert.equal(isUsable(stale), true)
  assert.equal(isUsable(okPointer()), true)
  assert.equal(isUsable(null), false)
  assert.equal(isUsable({ latestId: null }), false)
})

test('describePointer 给出可读状态', () => {
  assert.match(describePointer(null), /未建立/)
  assert.match(describePointer({ latestId: null, fetchedAt: null, stale: { code: 'SCRAPE_HTTP_ERROR' } }), /上次失败：SCRAPE_HTTP_ERROR/)
  assert.match(describePointer(okPointer()), /v3 fresh/)
  assert.match(describePointer(okPointer({ stale: { at: '2026-12-02T00:00:00Z', reason: 'r', code: 'C' } })), /v3 stale/)
})

test('冷启动与刷新失败要分开：从未成功过不是「失败」', () => {
  assert.equal(emptySnapshotPolicy(null), 'no-snapshot')
  assert.equal(emptySnapshotPolicy({ latestId: null }), 'no-snapshot')
  assert.equal(emptySnapshotPolicy(okPointer()), 'keep-previous')
  assert.equal(
    emptySnapshotPolicy(okPointer({ stale: { at: 'x', reason: 'r', code: 'C' } })),
    'keep-previous',
    '有旧快照时失败要保留，不是降级成空',
  )
})

/* ── 与刷新路径的时序 ─────────────────────────────────── */

test('失败前后 latestId 一致（旧快照不被丢弃）', () => {
  let p = pointerAfterSuccess({ accountId: 'a', provider: 'p', latestId: 'v3', fetchedAt: '2026-11-01T00:00:00Z' })
  const before = p.latestId
  p = pointerAfterFailure({ previous: p, accountId: 'a', provider: 'p', stale: { at: '2026-12-02T00:00:00Z', reason: '401', code: 'SCRAPE_HTTP_ERROR' } })
  assert.equal(p.latestId, before)
  assert.equal(isUsable(p), true, '仍可用于计价')
})

test('失败后再次成功：stale 清除且版本递增', () => {
  let p = pointerAfterSuccess({ accountId: 'a', provider: 'p', latestId: 'v3', fetchedAt: '2026-11-01T00:00:00Z' })
  p = pointerAfterFailure({ previous: p, accountId: 'a', provider: 'p', stale: { at: '2026-12-01T00:00:00Z', reason: 'timeout', code: 'SCRAPE_TIMEOUT' } })
  p = pointerAfterSuccess({ previous: p, accountId: 'a', provider: 'p', latestId: 'v4', fetchedAt: '2026-12-02T00:00:00Z' })
  assert.equal(p.latestId, 'v4')
  assert.equal('stale' in p, false)
  assert.doesNotThrow(() => SnapshotPointer.parse(p))
})
