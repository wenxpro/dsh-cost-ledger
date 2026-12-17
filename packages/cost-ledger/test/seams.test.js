/**
 * AC-FUNC-10：移除一个 required 接缝 → 依赖上下文只读、写 `SEAM_MISSING`、会话可继续。
 *
 * 判据（R-9 / 03 §1）：
 *   - 缺接缝 → **只停用依赖它的上下文**，不牵连其他，也不抛错终止会话；
 *   - 审计写 `SEAM_MISSING` 并含接缝名；
 *   - 探测要查**形状**（存在且是函数），不是只查 `!= null`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SEAMS, probeSeams, contextsFrom, seamAuditEntries, assessSeams, seamByName,
} from '../src/plugin/seams.js'
import { AuditBucket } from '../src/domain/specs.js'
import { apply } from '../src/index.js'

/** 完整的假 ctx：三条接缝都在。 */
const fullCtx = () => ({
  on: () => () => {},
  commands: { register: () => () => {} },
  storageDomain: { open: async () => ({}) },
})

/* ── 探测 ─────────────────────────────────────────────── */

test('三条接缝齐全时 ok，缺列表为空', () => {
  const p = probeSeams(fullCtx())
  assert.equal(p.ok, true)
  assert.deepEqual(p.missing, [])
  assert.equal(p.present.length, SEAMS.length)
})

test('缺 storage 只报它自己，其他仍可用', () => {
  const ctx = fullCtx()
  delete ctx.storageDomain
  const p = probeSeams(ctx, { dryRun: false })
  assert.equal(p.ok, false)
  assert.deepEqual(p.missing.map((s) => s.name), ['ctx.storageDomain.open'])
})

test('dryRun: true 时 storage 不是必需接缝，缺失不算降级', () => {
  const ctx = fullCtx()
  delete ctx.storageDomain
  const p = probeSeams(ctx, { dryRun: true })
  assert.equal(p.ok, true, 'dryRun 不写库，缺 storage 是合法配置')
  assert.deepEqual(p.missing, [])
  assert.equal(contextsFrom(p).ledger, true)

  const a = assessSeams(ctx, { dryRun: true })
  assert.equal(a.ok, true)
  assert.deepEqual(a.audit, [], '不虚报 seam-missing 审计')
})

test('dryRun: false 时同样的 ctx 会报缺失（对照）', () => {
  const ctx = fullCtx()
  delete ctx.storageDomain
  assert.equal(probeSeams(ctx, { dryRun: false }).ok, false)
  assert.equal(probeSeams(ctx, {}).ok, false, '未给配置时按全部必需处理')
})

test('形状不对等于缺失：register 存在但不是函数', () => {
  const ctx = fullCtx()
  ctx.commands.register = 'not-a-function'
  const p = probeSeams(ctx)
  assert.deepEqual(p.missing.map((s) => s.name), ['ctx.commands.register'])
})

test('探测本身抛错按缺失处理，不让会话崩', () => {
  const ctx = fullCtx()
  Object.defineProperty(ctx, 'storageDomain', {
    get() { throw new Error('boom') },
  })
  const p = probeSeams(ctx)
  assert.equal(p.ok, false)
  assert.ok(p.missing.some((s) => s.name === 'ctx.storageDomain.open'))
})

test('空 ctx 三条全缺，且每条都带缺失后果', () => {
  const p = probeSeams({})
  assert.equal(p.missing.length, SEAMS.length)
  for (const s of p.missing) assert.ok(s.missing.length > 0, `${s.name} 应说明缺了会怎样`)
})

/* ── 上下文判定：永不半切换 ──────────────────────────── */

test('缺 storage → 只关账本，surface 仍开', () => {
  const ctx = fullCtx()
  delete ctx.storageDomain
  const c = contextsFrom(probeSeams(ctx))
  assert.equal(c.ledger, false)
  assert.equal(c.surface, true)
})

test('缺 commands → 只关 surface', () => {
  const ctx = fullCtx()
  delete ctx.commands
  const c = contextsFrom(probeSeams(ctx))
  assert.equal(c.surface, false)
  assert.equal(c.ledger, true)
})

test('缺 ctx.on → 账本停用（收不到事件就没有行）', () => {
  const ctx = fullCtx()
  delete ctx.on
  const c = contextsFrom(probeSeams(ctx))
  assert.equal(c.ledger, false)
})

/* ── 审计 ─────────────────────────────────────────────── */

test('每条缺失接缝一条审计，含接缝名与后果', () => {
  const ctx = fullCtx()
  delete ctx.storageDomain
  const entries = seamAuditEntries(probeSeams(ctx), { at: '2026-12-02T10:00:00.000Z' })

  assert.equal(entries.length, 1)
  const [e] = entries
  assert.equal(e.kind, 'seam-missing')
  assert.equal(e.actor, 'system')
  assert.match(e.reason, /ctx\.storageDomain\.open/)
  assert.equal(e.detail.seam, 'ctx.storageDomain.open')
  assert.equal(e.detail.context, 'ledger')
  assert.ok(e.detail.consequence.length > 0)
  assert.doesNotThrow(() => AuditBucket.parse({ month: '202612', entries }))
})

test('不合并缺失项：缺两个就两条，各自带名字', () => {
  const ctx = fullCtx()
  delete ctx.storageDomain
  delete ctx.commands
  const entries = seamAuditEntries(probeSeams(ctx), { at: '2026-12-02T10:00:00Z' })
  assert.equal(entries.length, 2)
  assert.notEqual(entries[0].detail.seam, entries[1].detail.seam)
})

test('齐全时不产生审计条目', () => {
  assert.deepEqual(seamAuditEntries(probeSeams(fullCtx())), [])
})

/* ── 清单自洽 ─────────────────────────────────────────── */

test('清单项可反查，未知名字返回 null', () => {
  assert.equal(seamByName('ctx.commands.register').context, 'surface')
  assert.equal(seamByName('not.a.seam'), null)
})

test('所有清单项都是 required 且有 probe 函数', () => {
  for (const s of SEAMS) {
    assert.equal(s.required, true, `${s.name}: 本清单只收必需接缝`)
    assert.equal(typeof s.probe, 'function')
  }
})

/* ── 与 apply 的联动 ─────────────────────────────────── */

test('缺 storage 时 apply 不抛错，账本降级为内存统计（会话可继续）', () => {
  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push(f); return () => {} },
    effect: () => {},
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register: () => () => {} },
    // 无 storage
  }
  const r = apply(ctx, { dryRun: false, flushIntervalMs: 0 })
  assert.ok(r.queue, '插件仍激活')
  assert.equal(r.seams.contexts.ledger, false)
  assert.equal(r.seams.ok, false)

  // 事件照常被接受并计价（不写库）
  listeners[0]({ header: { id: 's' } }, {
    seq: 1,
    time: Date.now(),
    type: 'assistant/message',
    data: {
      turn: 1, step: 1,
      message: { source: { provider: 'anthropic', model: 'claude-haiku-4-5' } },
      stream: [],
      usage: { inputTokens: 10, outputTokens: 5 },
    },
  })
  assert.equal(r.stats.accepted, 1)
})

test('接缝审计进 /ledger audit 的取数结果', async () => {
  const defs = []
  const ctx = {
    on: () => () => {},
    effect: () => {},
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register: (d) => { defs.push(d); return () => {} } },
    // 无 storage，且 dryRun: false —— 此时 storage 是必需接缝。
  }
  apply(ctx, { dryRun: false, flushIntervalMs: 0 })

  const r = await defs[0].handler({ rawInput: 'audit', attachments: [], signal: AbortSignal.abort() })
  assert.equal(r.kind, 'success')
  assert.match(r.text, /seam-missing/)
})

test('接缝齐全时 /ledger audit 说「暂无审计记录」', async () => {
  const defs = []
  const ctx = {
    on: () => () => {},
    effect: () => {},
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register: (d) => { defs.push(d); return () => {} } },
    storageDomain: { open: async () => ({ table: () => ({ get: () => undefined, put: async () => {} }), close: async () => {} }) },
  }
  apply(ctx, { dryRun: true, flushIntervalMs: 0 })
  const r = await defs[0].handler({ rawInput: 'audit', attachments: [], signal: AbortSignal.abort() })
  assert.match(r.text, /暂无审计记录/)
})

test('assessSeams 一次给出 ok / missing / contexts / audit', () => {
  const ctx = fullCtx()
  delete ctx.commands
  const a = assessSeams(ctx)
  assert.equal(a.ok, false)
  assert.equal(a.contexts.surface, false)
  assert.equal(a.audit.length, 1)
})
