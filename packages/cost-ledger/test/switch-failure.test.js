/**
 * R-11 切换失败回切与冷却（AC-FUNC-11）。
 *
 * Q-6 已核实（无需实测）：`MODEL_SWITCH_COMPACTION_FAILED` 由
 * `dsh-compaction-basic/lib/index.js:857-871` 在 `agent/request` waterfall 里
 * throw，宿主随后交给 `agent/request-error`（`core.md:399`）。
 *
 * 关键设计判断：**「回切」不靠 select()**。此刻请求已失败、waterfall 已跑完，
 * 再改选择没有意义。真正生效的是冷却——下一次请求不再选目标路线，
 * 而当前路线本来就是上一路线（宿主保留旧 header）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isSwitchFailure, handleSwitchFailure, classifyRequestFailure, SWITCH_FAILURE_CODE,
} from '../src/domain/switch-failure.js'
import { apply } from '../src/index.js'

test('R-11：只有 MODEL_SWITCH_COMPACTION_FAILED 算切换失败', () => {
  assert.equal(isSwitchFailure('MODEL_SWITCH_COMPACTION_FAILED'), true)
  assert.equal(isSwitchFailure('CONTEXT_WINDOW_EXCEEDED'), false)
  assert.equal(isSwitchFailure(''), false)
  assert.equal(isSwitchFailure(undefined), false)
})

test('R-11：classifyRequestFailure 从 failure 取 code', () => {
  const r = classifyRequestFailure({ code: SWITCH_FAILURE_CODE, message: 'boom' })
  assert.equal(r.code, SWITCH_FAILURE_CODE)
  assert.equal(r.isSwitchFailure, true)
})

test('R-11：没有 code 时不算切换失败', () => {
  const r = classifyRequestFailure({ message: 'unknown' })
  assert.equal(r.isSwitchFailure, false)
})

test('R-11：切换失败 → 冷却目标路线', () => {
  const out = handleSwitchFailure({
    code: SWITCH_FAILURE_CODE,
    target: { provider: 'cc', model: 'hy4' },
    previous: { provider: 'cc', model: 'glm' },
    sessionId: 's1',
    turn: 3,
    at: '2026-12-04T00:00:00.000Z',
  })
  assert.equal(out.handled, true)
  assert.deepEqual(out.coolRoute, { provider: 'cc', model: 'hy4' })
  assert.equal(out.audit.kind, 'route-switch-failed')
  assert.equal(out.audit.sessionId, 's1')
  assert.deepEqual(out.audit.detail.cooled, { provider: 'cc', model: 'hy4' })
  assert.deepEqual(out.audit.detail.previous, { provider: 'cc', model: 'glm' })
})

test('R-11：非切换失败不处理', () => {
  const out = handleSwitchFailure({
    code: 'RATE_LIMIT',
    target: { provider: 'cc', model: 'hy4' },
    sessionId: 's1',
    at: '2026-12-04T00:00:00.000Z',
  })
  assert.equal(out.handled, false)
  assert.equal(out.coolRoute, null)
  assert.equal(out.audit, null)
})

test('R-11：目标路线信息不全时无法冷却（但仍是切换失败）', () => {
  const out = handleSwitchFailure({
    code: SWITCH_FAILURE_CODE,
    target: { provider: 'cc' }, // 缺 model
    sessionId: 's1',
    at: '2026-12-04T00:00:00.000Z',
  })
  assert.equal(out.handled, true)
  assert.equal(out.coolRoute, null, '冷却表按 provider::model 索引，缺一不可')
  assert.equal(out.audit.kind, 'route-switch-failed')
  assert.match(out.audit.reason, /目标路线未知，未冷却/)
})

/* ── 接线层 ───────────────────────────────────────────── */

function fakeCtx() {
  const listeners = []
  const defs = []
  return {
    defs,
    listeners,
    on(event, fn) { listeners.push({ event, fn }); return () => {} },
    effect() {},
    inject() {},
    emit(event, ...args) {
      for (const l of [...listeners]) if (l.event === event) l.fn(...args)
    },
    emitAsync(event, ...args) {
      return Promise.all([...listeners].filter((l) => l.event === event).map((l) => l.fn(...args)))
    },
    /**
     * 模拟 waterfall 派发：把 `next` 作为最后一个参数传进去。
     * 返回每个 listener 的返回值，便于断言它们是否把决定权交下去了。
     */
    waterfall(event, ...args) {
      const results = []
      for (const l of [...listeners]) {
        if (l.event !== event) continue
        let calledNext = false
        const next = () => { calledNext = true; return undefined }
        results.push({ r: l.fn(...args, next), calledNext: () => calledNext })
      }
      return results
    },
    commands: { register: (d) => { defs.push(d); return () => {} }, list: () => defs },
    logger: { info() {}, warn() {}, error() {} },
  }
}

const SESSION = { header: { id: 's1', cwd: '/tmp/p' } }

const CFG = {
  dryRun: true,
  flushIntervalMs: 0,
  policy: { enabled: true, lane: 'auto', maxSwitchesPerDay: 4, switchOnSteering: true },
  windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
  routes: {
    execute: {
      qualityFloor: { attested: true },
      preferred: { provider: 'cc', model: 'hy4' },
      recommended: { provider: 'cc', model: 'glm' },
    },
  },
  defaults: { role: 'execute' },
}

function messageEvent(seq = 1) {
  return {
    seq,
    type: 'assistant/message',
    time: Date.parse('2026-12-04T00:00:00.000Z'),
    data: {
      message: { source: { provider: 'cc', model: 'glm' } },
      usage: { inputTokens: 10, outputTokens: 5 },
    },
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
      select(s) { calls.push(s); current = { ...s } },
    },
  }
}

async function auditText(ctx) {
  const cmd = ctx.defs.find((d) => d.name === 'ledger')
  assert.ok(cmd, '/ledger 命令应当注册')
  const out = await cmd.handler({ args: ['audit'], rawInput: 'audit' })
  return String(typeof out === 'string' ? out : (out?.text ?? JSON.stringify(out)))
}

test('接线：切换失败后目标路线进入冷却，且写审计', async () => {
  const ctx = fakeCtx()
  apply(ctx, CFG)

  // 1) 造一轮切换，让 lastAttemptedRoute 记下目标。
  ctx.emit('session/event', SESSION, messageEvent(1))
  const agent = fakeAgent('s1', 'cc', 'glm')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.calls.length, 1, '应当先发生一次切换')
  assert.deepEqual(agent.calls[0], { provider: 'cc', model: 'hy4' })

  // 2) 宿主报告切换失败。
  ctx.emit('agent/request-error', {
    agent,
    failure: { code: SWITCH_FAILURE_CODE, message: 'context compaction failed' },
  })

  // `/ledger audit` 只渲染 `at/kind/reason`（不含 detail），所以这里断言
  // 「有这条审计」；被冷却的路线由下一条测试行为验证——
  // 那才是真正重要的：冷却有没有实际生效。
  const text = await auditText(ctx)
  assert.match(text, /route-switch-failed/, '应当写切换失败审计')
})

test('接线：非切换失败不写审计、不冷却', async () => {
  const ctx = fakeCtx()
  apply(ctx, CFG)

  ctx.emit('session/event', SESSION, messageEvent(1))
  const agent = fakeAgent('s1', 'cc', 'glm')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })

  ctx.emit('agent/request-error', {
    agent,
    failure: { code: 'RATE_LIMIT', message: 'slow down' },
  })

  const text = await auditText(ctx)
  assert.equal(/switch-failed/.test(text), false, '普通失败不该被当成切换失败')
})

test('接线：policy.enabled 为 false 时不处理切换失败', async () => {
  const ctx = fakeCtx()
  apply(ctx, { ...CFG, policy: { ...CFG.policy, enabled: false } })

  const agent = fakeAgent('s1', 'cc', 'glm')
  ctx.emit('agent/request-error', {
    agent,
    failure: { code: SWITCH_FAILURE_CODE, message: 'x' },
  })
  // 不该抛，也不该写审计。
  const text = await auditText(ctx)
  assert.equal(/switch-failed/.test(text), false)
})

test('接线：冷却后下一轮不再选那条路线', async () => {
  const ctx = fakeCtx()
  apply(ctx, CFG)

  // 第一次切换 → 目标 hy4，随后失败 → hy4 冷却。
  ctx.emit('session/event', SESSION, messageEvent(1))
  const agent = fakeAgent('s1', 'cc', 'glm')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  ctx.emit('agent/request-error', {
    agent,
    failure: { code: SWITCH_FAILURE_CODE, message: 'x' },
  })

  // 第二轮：决策应避开冷却中的 hy4，走降级链。
  ctx.emit('session/event', SESSION, messageEvent(2))
  const agent2 = fakeAgent('s1', 'cc', 'glm')
  await ctx.emitAsync('agent/turn-stopping', { agent: agent2, turn: 2 })

  // 冷却生效时不该再切到 hy4。
  const target = agent2.calls[0]
  assert.ok(
    target == null || target.model !== 'hy4',
    `冷却中的路线不该被再次选中，实际切到 ${JSON.stringify(target)}`,
  )
})

test('接线：宿主自行改模型会清掉过期目标，后续切换失败不误冷却', async () => {
  const diag = join(tmpdir(), `dsh-switch-hostsel-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`)
  try { unlinkSync(diag) } catch { /* 首次没有 */ }
  const ctx = fakeCtx()
  apply(ctx, { ...CFG, diagnostics: diag })

  ctx.emit('session/event', SESSION, messageEvent(1))
  const agent = fakeAgent('s1', 'cc', 'glm')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.calls.length, 1, '应当先发生一次切换')

  // 先消费插件这次切换的同步 model/selection，再模拟宿主/用户自行改到别的模型。
  ctx.emit('session/event', SESSION, {
    seq: 2, type: 'model/selection', time: Date.now(), data: { provider: 'cc', model: 'hy4' },
  })
  ctx.emit('session/event', SESSION, {
    seq: 3, type: 'model/selection', time: Date.now(), data: { provider: 'cc', model: 'host-pick' },
  })
  ctx.emit('agent/request-error', {
    agent,
    failure: { code: SWITCH_FAILURE_CODE, message: 'x' },
  })

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  try { unlinkSync(diag) } catch { /* 清理 */ }
  const cooled = lines.find((l) => l.kind === 'switch-failed-cooled')
  assert.ok(cooled, '仍应记录切换失败')
  assert.equal(cooled.target, null, '宿主改模型后过期目标应已清除，不该误冷却旧路线')
  const text = await auditText(ctx)
  assert.match(text, /route-switch-failed/)
  assert.match(text, /未冷却/)
})

/* ── 与 DSH 重试的关系（waterfall 契约）────────────────── */

test('waterfall：处理切换失败后必须调用 next()，把决定权交回 DSH', () => {
  const ctx = fakeCtx()
  apply(ctx, CFG)

  ctx.emit('session/event', SESSION, messageEvent(1))
  const agent = fakeAgent('s1', 'cc', 'glm')

  const results = ctx.waterfall('agent/request-error', {
    agent,
    failure: { code: SWITCH_FAILURE_CODE, message: 'x' },
  })
  assert.ok(results.length > 0, '应当有 listener')
  for (const r of results) {
    assert.equal(r.calledNext(), true, '处理完必须 next()——否则 DSH 自己的重试逻辑收不到事件')
    assert.notEqual(r.r?.kind, 'retry', '绝不能返回 retry 抢 DSH 的重试')
  }
})

test('waterfall：非切换失败也必须 next()', () => {
  const ctx = fakeCtx()
  apply(ctx, CFG)
  const agent = fakeAgent('s1', 'cc', 'glm')

  const results = ctx.waterfall('agent/request-error', {
    agent,
    failure: { code: 'RATE_LIMIT', message: 'slow' },
  })
  for (const r of results) {
    assert.equal(r.calledNext(), true, '不归我们管的失败更要交下去')
  }
})

test('waterfall：policy.enabled 为 false 时同样 next()', () => {
  const ctx = fakeCtx()
  apply(ctx, { ...CFG, policy: { ...CFG.policy, enabled: false } })
  const agent = fakeAgent('s1', 'cc', 'glm')

  const results = ctx.waterfall('agent/request-error', {
    agent,
    failure: { code: SWITCH_FAILURE_CODE, message: 'x' },
  })
  for (const r of results) {
    assert.equal(r.calledNext(), true, '关掉接管不等于拦住事件')
  }
})

test('waterfall：next() 缺失时不崩（老版本宿主/直接调用场景）', () => {
  const ctx = fakeCtx()
  apply(ctx, CFG)
  const agent = fakeAgent('s1', 'cc', 'glm')

  // 不传 next：宿主契约里它总是存在的，但直接调用（测试/探针）可能没有。
  assert.doesNotThrow(() => {
    ctx.emit('agent/request-error', {
      agent,
      failure: { code: SWITCH_FAILURE_CODE, message: 'x' },
    })
  })
})
