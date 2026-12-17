/**
 * 自代理归因与路线来源（ADR-0010 §7 的 (c)）。
 *
 * 三层各测各的：
 *   - 映射层：会话头部里的 `origin` / `parentSession` / `delegationDepth` 原样搬进行入参；
 *   - 写入层：落盘时带上，缺省不写（空壳字段会让行体积无谓变大）；
 *   - 聚合层：主/子/未知、插件/宿主/未知、委派统计。
 * 外加一条走真实接线的集成测试：宿主的 `model/selection` 归 host，
 * 插件自己 `select()` 之后的那条归 plugin。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { toLedgerInput } from '../src/plugin/mapping.js'
import { toLedgerEntry } from '../src/ledger/write.js'
import { LedgerEntry } from '../src/domain/specs.js'
import { costByAgentKind, costByRouteSource, delegationStats } from '../src/ledger/capabilities.js'
import { baselineLabel, summarizeSavings, collectIssues } from '../src/plugin/commands.js'
import { apply } from '../src/index.js'

const event = (seq) => ({
  seq,
  type: 'assistant/message',
  time: Date.now(),
  data: {
    message: { source: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' } },
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
  },
})

/* ── 映射层 ─────────────────────────────────────────────── */

test('映射：自代理头部的 origin / parentSession / delegationDepth 搬进行入参', () => {
  const r = toLedgerInput(event(1), {
    header: { id: 'child', origin: 'subagent', parentSession: 'parent', delegationDepth: 1 },
  })
  assert.equal(r.ok, true)
  assert.equal(r.origin, 'subagent')
  assert.equal(r.parentSession, 'parent')
  assert.equal(r.delegationDepth, 1)
})

test('映射：顶层会话只带 delegationDepth: 0，不带 origin / parentSession', () => {
  const r = toLedgerInput(event(2), { header: { id: 'main', delegationDepth: 0 } })
  assert.equal(r.ok, true)
  assert.equal(r.delegationDepth, 0)
  assert.equal('origin' in r, false)
  assert.equal('parentSession' in r, false)
})

test('映射：头部没有这些字段时一个都不写（旧宿主 / 旧会话）', () => {
  const r = toLedgerInput(event(3), { header: { id: 'x' } })
  assert.equal(r.ok, true)
  assert.equal('origin' in r, false)
  assert.equal('parentSession' in r, false)
  assert.equal('delegationDepth' in r, false)
})

test('映射：仅凭 parentSession 存在不算自代理（普通 fork 也会带）', () => {
  const r = toLedgerInput(event(4), { header: { id: 'fork', parentSession: 'p' } })
  assert.equal(r.ok, true)
  assert.equal(r.parentSession, 'p')
  assert.equal('origin' in r, false)
})

test('映射：在线新建会话头部缺 delegationDepth 时补 0（主代理）；回填仍不写', () => {
  // 宿主实时新建会话的内存 header 可能还没带默认 delegationDepth，
  // 在线路径按 host 语义（非 subagent 即主代理）补 0，避免前几行掉进「未归因」。
  const live = toLedgerInput(event(5), { header: { id: 'new-main' } }, { live: true })
  assert.equal(live.ok, true)
  assert.equal(live.delegationDepth, 0)
  assert.equal('origin' in live, false)

  const backfill = toLedgerInput(event(5), { header: { id: 'old' } })
  assert.equal(backfill.ok, true)
  assert.equal('delegationDepth' in backfill, false)

  const child = toLedgerInput(event(6), { header: { id: 'child', origin: 'subagent' } }, { live: true })
  assert.equal(child.ok, true)
  assert.equal(child.origin, 'subagent')
  assert.equal('delegationDepth' in child, false)
})

/* ── 写入层 ─────────────────────────────────────────────── */

const baseRow = {
  sessionId: 's1', seq: 1, ts: new Date().toISOString(),
  provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash',
  usage: { tokens: { input: 100, output: 20 } },
}

test('写入：归因与路线来源落盘', () => {
  const entry = toLedgerEntry({
    ...baseRow,
    origin: 'subagent', parentSession: 'p1', delegationDepth: 2, routeSource: 'plugin',
  })
  assert.equal(entry.origin, 'subagent')
  assert.equal(entry.parentSession, 'p1')
  assert.equal(entry.delegationDepth, 2)
  assert.equal(entry.routeSource, 'plugin')
  assert.equal(LedgerEntry.safeParse(entry).success, true, 'schema 必须接受新字段')
})

test('写入：缺省不写空壳，且旧行仍能通过 schema', () => {
  const entry = toLedgerEntry(baseRow)
  assert.equal('origin' in entry, false)
  assert.equal('parentSession' in entry, false)
  assert.equal('delegationDepth' in entry, false)
  assert.equal('routeSource' in entry, false)
  assert.equal(LedgerEntry.safeParse(entry).success, true)
})

test('写入：非法路线来源被丢弃（只认 plugin / host）', () => {
  const entry = toLedgerEntry({ ...baseRow, routeSource: 'whatever' })
  assert.equal('routeSource' in entry, false)
})

/* ── 聚合层 ─────────────────────────────────────────────── */

const row = (over = {}) => ({
  sessionId: 's', seq: 1, ts: new Date().toISOString(), localDate: '2026-12-15',
  role: 'execute', lane: 'recommended', window: 'peak',
  route: { provider: 'commandcode', model: 'm' },
  accountId: null, poolId: null, poolState: null,
  usage: { tokens: { input: 10, output: 1 } },
  pricing: null,
  cost: { unit: 'usd', micro: 100, asUsdMicro: 100 },
  shadowCost: { unit: 'usd', micro: 300, asUsdMicro: 300 },
  source: 'live',
  ...over,
})

test('聚合：主/子/未知按 delegationDepth 与 origin 判定', () => {
  const g = costByAgentKind([
    row({ sessionId: 'a', delegationDepth: 0 }),
    row({ sessionId: 'b', origin: 'subagent', delegationDepth: 1 }),
    row({ sessionId: 'c' }), // 旧行：未知
  ])
  assert.equal(g.main.usd.rows, 1)
  assert.equal(g.subagent.usd.rows, 1)
  assert.equal(g.unknown.usd.rows, 1)
})

test('聚合：路线来源只认 plugin / host，其余归 unknown', () => {
  const g = costByRouteSource([
    row({ routeSource: 'plugin' }),
    row({ routeSource: 'host' }),
    row({}),
  ])
  assert.equal(g.plugin.usd.rows, 1)
  assert.equal(g.host.usd.rows, 1)
  assert.equal(g.unknown.usd.rows, 1)
})

test('聚合：委派统计只数有归因的行', () => {
  const d = delegationStats([
    row({ sessionId: 'c1', origin: 'subagent', parentSession: 'p1', delegationDepth: 1 }),
    row({ sessionId: 'c1', origin: 'subagent', parentSession: 'p1', delegationDepth: 1 }),
    row({ sessionId: 'c2', delegationDepth: 2, parentSession: 'p1' }),
    row({ sessionId: 'm1', delegationDepth: 0 }),
    row({ sessionId: 'old' }),
  ])
  assert.equal(d.childSessions, 2)
  assert.equal(d.parentSessions, 1)
  assert.equal(d.rows, 3)
})

/* ── 渲染侧的纯函数 ─────────────────────────────────────── */

test('基准线：基准路线就是宿主默认时才叫「不接管」', () => {
  const dd = { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' }
  assert.equal(baselineLabel({ execute: dd }, dd), '不接管')
  assert.equal(baselineLabel({ execute: { provider: 'commandcode', model: 'other' } }, dd), '按基准算')
  assert.equal(baselineLabel({ execute: dd }, null), '按基准算')
})

test('节省分量：覆盖不全不给净值，完整时扣重灌', () => {
  const full = summarizeSavings({
    savings: { byUnit: { usd: { actual: 100, shadow: 300, savingRatio: 0.667, rows: 2 } }, paired: 2, unpaired: 0 },
    reWarm: { reWarmMicro: 50, switches: 1 },
  })
  assert.equal(full.kind, 'single')
  assert.equal(full.gross, 200)
  assert.equal(full.net, 150)
  assert.equal(full.comparable, true)

  const partial = summarizeSavings({
    savings: { byUnit: { usd: { actual: 100, shadow: 300, savingRatio: 0.667, rows: 1 } }, paired: 1, unpaired: 1 },
    reWarm: { reWarmMicro: 0, switches: 0 },
  })
  assert.equal(partial.comparable, false)
  assert.equal(partial.net, null, '覆盖不全时不给净值')

  assert.equal(summarizeSavings({}).kind, 'none')
  assert.equal(summarizeSavings({
    savings: { byUnit: { usd: { actual: 1, shadow: 2, rows: 1 }, ccu: { actual: 1, shadow: 2, rows: 1 } }, paired: 2, unpaired: 0 },
  }).kind, 'multi-unit')
})

test('异常收集：平时为空，有事才出现', () => {
  assert.deepEqual(collectIssues({ ledger: { rows: 1, unpriced: 0, gaps: 0 }, seams: { missing: [] }, pointers: [] }), [])
  const issues = collectIssues({
    ledger: { unpriced: 2, gaps: 1 },
    seams: { missing: [{ name: 'x' }] },
    pointers: [{ stale: { code: 'E' } }],
    stability: { failureRate: 0.05 },
  })
  assert.equal(issues.length, 5)
})

/* ── 接线：路线来源 ─────────────────────────────────────── */

function fakeCtx() {
  const listeners = []
  return {
    on(event, fn) { listeners.push({ event, fn }); return () => {} },
    effect() {},
    inject() {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register(def) { (this.defs ??= []).push(def); return () => {} }, defs: [] },
    emit(event, ...args) { for (const l of [...listeners]) if (l.event === event) l.fn(...args) },
    async emitAsync(event, ...args) { for (const l of [...listeners]) if (l.event === event) await l.fn(...args) },
  }
}

function fakeAgent(sessionId, provider, model) {
  const calls = []
  let current = { provider, model }
  return {
    calls,
    session: { header: { id: sessionId } },
    model: {
      current() { return { ...current } },
      select(selection) { calls.push(selection); current = { ...selection } },
    },
  }
}

test('接线：宿主的 model/selection 归 host，插件 select() 之后的那条归 plugin', async () => {
  const diag = join(tmpdir(), `dsh-route-source-${Date.now()}.jsonl`)
  const ctx = fakeCtx()
  apply(ctx, {
    dryRun: true,
    flushIntervalMs: 0,
    diagnostics: diag,
    policy: { enabled: true, lane: 'recommended' },
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' },
        recommended: { provider: 'commandcode', model: 'tencent/hy4-flash' },
      },
    },
    defaults: { role: 'execute' },
  })

  // 宿主侧选择（创建时继承 / 钉住 / 用户手动）→ 下一行归 host。
  ctx.emit('session/event', { header: { id: 's-host' } }, { seq: 1, type: 'model/selection', time: Date.now(), data: {} })
  ctx.emit('session/event', { header: { id: 's-host' } }, event(2))

  // 插件自己切：决策 → turn-stopping 里 select() → 随后那条选择归 plugin。
  ctx.emit('session/event', { header: { id: 's-plugin' } }, event(1))
  const agent = fakeAgent('s-plugin', 'commandcode', 'deepseek/deepseek-v4.1-flash')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.calls.length, 1, '锁定 lane 时应当真的切（manual 不被经济性否决）')
  ctx.emit('session/event', { header: { id: 's-plugin' } }, { seq: 2, type: 'model/selection', time: Date.now(), data: {} })
  ctx.emit('session/event', { header: { id: 's-plugin' } }, event(3))

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const accepted = lines.filter((l) => l.kind === 'accepted')
  const host = accepted.find((l) => l.seq === 2)
  const plugin = accepted.find((l) => l.seq === 3)
  assert.equal(host.routeSource, 'host')
  assert.equal(plugin.routeSource, 'plugin')

  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }
})

test('接线：select() 同步派发 model/selection 时仍归 plugin，且不残留误标下一次宿主选择', async () => {
  // 真实宿主 `agent.model.select()` 内部 `session.append()` 同步通知
  // `session/event`（dsh-session/lib/index.js:1657-1677）。旧的「select 之后
  // 再挂号」在这个时序下晚一步：插件切换会被记成 host，残留挂号还会把随后
  // 宿主的真实选择误记成 plugin。这里用同步 emit 的假 agent 忠实复现时序。
  const diag = join(tmpdir(), `dsh-route-source-sync-${Date.now()}.jsonl`)
  const ctx = fakeCtx()
  apply(ctx, {
    dryRun: true,
    flushIntervalMs: 0,
    diagnostics: diag,
    policy: { enabled: true, lane: 'recommended' },
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' },
        recommended: { provider: 'commandcode', model: 'tencent/hy4-flash' },
      },
    },
    defaults: { role: 'execute' },
  })

  const session = { header: { id: 's-sync' } }
  ctx.emit('session/event', session, event(1))
  let current = { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' }
  const calls = []
  const agent = {
    session,
    model: {
      current() { return { ...current } },
      select(selection) {
        calls.push(selection)
        current = { ...selection }
        ctx.emit('session/event', session, {
          seq: 2, type: 'model/selection', time: Date.now(), data: selection,
        })
      },
    },
  }

  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(calls.length, 1, '锁定 lane 时应真的切换')

  // 插件切换之后的账本行 → plugin
  ctx.emit('session/event', session, event(3))
  // 宿主再自己选择（继承 / 钉住 / 用户手动）→ host，不能被残留挂号误标
  ctx.emit('session/event', session, {
    seq: 4, type: 'model/selection', time: Date.now(), data: {},
  })
  ctx.emit('session/event', session, event(5))

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const accepted = lines.filter((l) => l.kind === 'accepted')
  assert.equal(accepted.find((l) => l.seq === 3)?.routeSource, 'plugin')
  assert.equal(accepted.find((l) => l.seq === 5)?.routeSource, 'host')

  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }
})

test('接线：select() 抛错时清掉插件挂号，后续宿主选择仍归 host', async () => {
  const diag = join(tmpdir(), `dsh-route-source-throw-${Date.now()}.jsonl`)
  const ctx = fakeCtx()
  apply(ctx, {
    dryRun: true,
    flushIntervalMs: 0,
    diagnostics: diag,
    policy: { enabled: true, lane: 'recommended' },
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' },
        recommended: { provider: 'commandcode', model: 'tencent/hy4-flash' },
      },
    },
    defaults: { role: 'execute' },
  })

  const session = { header: { id: 's-throw' } }
  ctx.emit('session/event', session, event(1))
  const agent = {
    session,
    model: {
      current() { return { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' } },
      select() { throw new Error('select failed') },
    },
  }

  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  ctx.emit('session/event', session, {
    seq: 2, type: 'model/selection', time: Date.now(), data: {},
  })
  ctx.emit('session/event', session, event(3))

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const accepted = lines.filter((l) => l.kind === 'accepted')
  assert.equal(accepted.find((l) => l.seq === 3)?.routeSource, 'host')

  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }
})
