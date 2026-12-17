/**
 * AC-COMPAT-01：已登记的旧 domain 版本可读且不被重写；更高版本被拒绝。
 *
 * 判据（R-9 / 04 §6）：
 *   - 读取按 `version` 与 `compatibleVersions`：登记过的旧版本直接可读；
 *   - 不重写已存数据；
 *   - 拒绝更高版本，不猜测字段。
 *
 * **责任划分**：版本校验由宿主的 `defineDomain` / `DomainFacility` 执行
 * （`@deepseek-ai/dsh-storage-domain`）。本仓库的责任只有两件：
 *   1. 声明正确的 `version` 与 `compatibleVersions`；
 *   2. 保证新字段一律可选，使旧数据能被当前 schema 解析。
 *
 * 因此这里测的是**契约**，不是完整集成。真正的「打开旧版本 domain」
 * 需要宿主 storage backend，属插件骨架阶段。
 *
 * 证据：[M1-compat-versioning](../docs/archive/evidence/M1-compat-versioning.md)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defineDomain, descriptorOf } from '@deepseek-ai/dsh-storage-domain'
import {
  ALL_DOMAINS, SCHEMA_VERSION, LedgerEntry, PriceSnapshot, SnapshotPointer,
} from '../src/domain/specs.js'

/* ── 1. 声明正确性 ─────────────────────────────────────── */

test('单 domain 的 version 与 SCHEMA_VERSION 一致（ADR-0013 合并后）', () => {
  assert.equal(ALL_DOMAINS.length, 1, 'ADR-0013 把五个 domain 收敛为一个 cost_ledger')
  for (const d of ALL_DOMAINS) {
    assert.equal(d.name, 'cost_ledger')
    assert.equal(d.version, SCHEMA_VERSION, `${d.name} 的 version 与常量不一致`)
  }
})

test('单 domain 承载四张表', () => {
  const [d] = ALL_DOMAINS
  assert.deepEqual(Object.keys(d.tables).sort(), ['audit', 'buckets', 'sessions', 'snapshots'])
})

test('v1 时 compatibleVersions 必须为空或不声明', () => {
  // 宿主规则：compatibleVersions 的每一项必须 < version。
  // v1 没有更低的版本可兼容，因此不应声明任何项。
  for (const d of ALL_DOMAINS) {
    const compat = d.compatibleVersions ?? []
    assert.deepEqual(compat, [], `${d.name} 在 v1 不应声明 compatibleVersions`)
  }
})

test('descriptorOf 不泄漏 compatibleVersions（v1）', () => {
  for (const d of ALL_DOMAINS) {
    const desc = descriptorOf(d)
    assert.equal(desc.compatibleVersions, undefined, `${d.name}`)
    assert.equal(desc.version, SCHEMA_VERSION)
  }
})

/* ── 2. 宿主对非法声明的拒绝 ───────────────────────────── */

test('宿主拒绝 compatibleVersions 中的项 >= version', () => {
  // 这是宿主 defineDomain 的硬约束，不是我们的实现。
  // 写这条是为了锁死「不能把当前版本写进兼容列表」这个易错点。
  assert.throws(
    () => defineDomain({
      name: 'test_domain_a',
      version: 2,
      layout: 'single',
      compatibleVersions: [2],
      tables: { t: { valueSchema: LedgerEntry } },
    }),
    /compatibleVersions entries must be non-negative integers below version/,
  )
})

test('宿主拒绝负数 version', () => {
  assert.throws(
    () => defineDomain({
      name: 'test_domain_b',
      version: -1,
      layout: 'single',
      tables: { t: { valueSchema: LedgerEntry } },
    }),
    /version must be a non-negative integer/,
  )
})

test('宿主接受合法的升版声明', () => {
  // 未来升到 v2 时保留 v1 可读的正确写法。
  const d = defineDomain({
    name: 'test_domain_c',
    version: 2,
    compatibleVersions: [1],
    layout: 'per-record',
    tables: { t: { valueSchema: LedgerEntry } },
  })
  assert.equal(d.version, 2)
  assert.deepEqual(d.compatibleVersions, [1])
  // descriptorOf 会带上它，供 storage backend 决定是否放行
  assert.deepEqual(descriptorOf(d).compatibleVersions, [1])
})

/* ── 3. 新字段必须可选，旧数据才能被当前 schema 解析 ───── */

test('新增字段都是 optional：v1 的最小行能被当前 schema 解析', () => {
  // 这是「旧版本可读」的实质：schema 只增可选字段，不删不改必填。
  const minimal = {
    sessionId: 's',
    seq: 0,
    ts: '2026-12-01T00:00:00Z',
    localDate: '2026-12-01',
    role: 'execute',
    lane: 'preferred',
    route: { provider: 'p', model: 'm' },
    accountId: null,
    poolId: null,
    poolState: null,
    usage: { tokens: { input: 1, output: 1 } },
    pricing: null,
    cost: null,
    shadowCost: null,
    source: 'live',
  }
  assert.doesNotThrow(() => LedgerEntry.parse(minimal))
})

test('v1 行不含后续新增字段时也能解析（前向兼容的具体形态）', () => {
  // cacheRead/cacheWrite/imageOutput/provenance 都是后来加的，全部 optional。
  const e = {
    sessionId: 's', seq: 1, ts: '2026-12-01T00:00:00Z', localDate: '2026-12-01',
    role: 'execute', lane: 'preferred',
    route: { provider: 'p', model: 'm' },
    accountId: 'a', poolId: null, poolState: null,
    usage: { tokens: { input: 1, output: 1 } },
    pricing: null, cost: null, shadowCost: null, source: 'live',
  }
  const parsed = LedgerEntry.parse(e)
  assert.equal(parsed.usage.tokens.cacheRead, undefined)
  assert.equal(parsed.usage.tokens.cacheWrite, undefined)
  assert.equal(parsed.usage.tokens.imageOutput, undefined)
  assert.equal(parsed.provenance, undefined)
})

test('PriceSnapshot 的 provider 是必填——这是破坏性变更，必须升 formatVersion', () => {
  // provider 加入时没升 domain version，而是靠「旧快照不迁移，只降级可读」
  // 处理（ADR-0012 §8）。这条用例记录这个选择：缺少 provider 的快照
  // 不会被当前 schema 接受，必须经降级路径转换。
  const snap = {
    id: 'v1', accountId: 'a', fetchedAt: '2026-12-01T00:00:00Z',
    source: { kind: 'http', url: 'https://x' },
    formatVersion: 2, unit: 'per-token', base: {},
    rules: [], entries: [], hash: 'h',
  }
  assert.throws(() => PriceSnapshot.parse(snap), /provider/)

  const withProvider = { ...snap, provider: 'a' }
  assert.doesNotThrow(() => PriceSnapshot.parse(withProvider))
})

test('formatVersion 必须是字面量 2；旧快照须先经降级转换才能解析', () => {
  // 04 §6：旧快照不迁移，只「降级可读」，读时标
  // provenance.pricing = { from: 'substituted', substitute: 'legacy-snapshot', bias: 'unknown' }。
  // 注意这**不是**说旧快照能直接过当前 schema——schema 只认 formatVersion 2。
  // 降级转换必须发生在解析之前（把 formatVersion 1 → 2、补 provider），
  // 再由 schema 校验。这条用例锁住「不在这里放宽字面量」。
  const base = {
    id: 'v1', accountId: 'a', provider: 'a', fetchedAt: '2026-12-01T00:00:00Z',
    source: { kind: 'http', url: 'https://x' },
    unit: 'per-token', base: {}, rules: [], entries: [], hash: 'h',
  }
  assert.doesNotThrow(() => PriceSnapshot.parse({ ...base, formatVersion: 2 }))
  assert.throws(() => PriceSnapshot.parse({ ...base, formatVersion: 1 }))
})

test('SnapshotPointer 同样要求 provider，与 PriceSnapshot 作用域一致', () => {
  const ptr = {
    accountId: 'a',
    latestId: null,
    fetchedAt: null,
  }
  assert.throws(() => SnapshotPointer.parse(ptr), /provider/)
  assert.doesNotThrow(() => SnapshotPointer.parse({ ...ptr, provider: 'a' }))
})

/* ── 4. dataset 不进 domain 的边界 ─────────────────────── */

test('domain 声明不包含非法表名（宿主规则）', () => {
  // 宿主用 UNIT_NAME_RE 校验，含非法字符会在 defineDomain 抛错。
  // 这条守住「以后加表不能起奇怪名字」。
  assert.throws(
    () => defineDomain({
      name: 'test_domain_d',
      version: 1,
      layout: 'single',
      tables: { 'bad-name': { valueSchema: LedgerEntry } },
    }),
    /table name 'bad-name'/,
  )
})
