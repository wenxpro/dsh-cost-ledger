import test from 'node:test'
import assert from 'node:assert/strict'

import { appendAudit, readAudit } from '../src/ledger/gaps.js'
import { switchAuditEntry } from '../src/domain/switch.js'

/**
 * 审计的写入与读回集成验证。
 *
 * 计数**不存内存**，完全由审计推导——「重启不丢」不是靠持久化一个计数器，
 * 而是靠「根本没有可丢的东西」。这里用假 domain 模拟跨进程读回。
 */

/** 内存版 domain：模拟宿主 `domain.table(name).get/put/keys` 形状。 */
const makeDomain = () => {
  const tables = new Map()
  return {
    table(name) {
      if (!tables.has(name)) tables.set(name, new Map())
      const store = tables.get(name)
      return {
        get: (key) => store.get(key),
        put: async (key, value) => { store.set(key, value) },
        keys: () => [...store.keys()],
      }
    },
  }
}

const sw = (id, at, over = {}) => switchAuditEntry({
  id,
  at,
  sessionId: 's1',
  from: { provider: 'cc', model: 'a' },
  to: { provider: 'cc', model: 'b' },
  reason: 'window',
  ...over,
})

test('审计写入后能读回', async () => {
  const domain = makeDomain()
  await appendAudit(domain, [sw('1', '2026-12-02T01:00:00Z')])

  const entries = await readAudit(domain)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].kind, 'switch')
})

test('跨月分桶后计数仍正确', async () => {
  // 审计按月分桶；跨月的条目要能被一起读回，否则每月初计数会归零。
  const domain = makeDomain()
  await appendAudit(domain, [
    sw('1', '2026-12-31T20:00:00Z'),
    sw('2', '2027-01-01T01:00:00Z'),
  ])

  const entries = await readAudit(domain)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].id, '1', '返回应按时间升序')
  assert.equal(entries[1].id, '2')
})

test('读回按时间升序，便于直接取最新', async () => {
  const domain = makeDomain()
  await appendAudit(domain, [
    sw('c', '2026-12-02T03:00:00Z'),
    sw('a', '2026-12-02T01:00:00Z'),
    sw('b', '2026-12-02T02:00:00Z'),
  ])

  const entries = await readAudit(domain)
  assert.deepEqual(entries.map((e) => e.id), ['a', 'b', 'c'])
})

test('指定月桶时只读那一个', async () => {
  const domain = makeDomain()
  await appendAudit(domain, [
    sw('1', '2026-12-02T01:00:00Z'),
    sw('2', '2027-01-02T01:00:00Z'),
  ])

  const entries = await readAudit(domain, { months: ['202612'] })
  assert.deepEqual(entries.map((e) => e.id), ['1'])
})

test('空审计返回空数组，不是错误', async () => {
  const entries = await readAudit(makeDomain())
  assert.deepEqual(entries, [])
})

test('domain 缺失时抛错，不静默返回空', async () => {
  // 「查不到」与「查到 0 条」必须可区分：把不可读当成 0 会让切换上限静默失效。
  await assert.rejects(() => readAudit(null), /domain is required/)
})

test('多个会话的审计互不干扰', async () => {
  const domain = makeDomain()
  await appendAudit(domain, [
    sw('1', '2026-12-02T01:00:00Z', { sessionId: 's1' }),
    sw('2', '2026-12-02T02:00:00Z', { sessionId: 's2' }),
    sw('3', '2026-12-02T03:00:00Z', { sessionId: 's1' }),
  ])

  const entries = await readAudit(domain)
  const countOf = (sessionId) => entries.filter((e) => e.kind === 'switch' && e.sessionId === sessionId).length
  assert.equal(countOf('s1'), 2)
  assert.equal(countOf('s2'), 1)
})

test('宿主表不支持列举时抛错，不静默返回空', async () => {
  // 与「domain 缺失」同一条原则，往下一层：列举失败 ≠ 没有审计。
  // 吞成 [] 会让切换统计拿到「没有审计」的假结论。
  const domain = { table: () => ({ get: () => undefined, put: async () => {} }) }
  await assert.rejects(() => readAudit(domain), /不支持列举/)
})

test('宿主表 keys() 抛错时向上传播，不吞成空数组', async () => {
  const domain = {
    table: () => ({
      get: () => undefined,
      put: async () => {},
      keys() { throw new Error('storage backend does not support listing') },
    }),
  }
  await assert.rejects(() => readAudit(domain), /does not support listing/)
})

test('显式指定 months 时不依赖 keys()', async () => {
  // 给了月桶就不必列举——这条路径必须仍然可用。
  const domain = { table: () => ({ get: () => undefined, put: async () => {} }) }
  const entries = await readAudit(domain, { months: ['202612'] })
  assert.deepEqual(entries, [])
})
