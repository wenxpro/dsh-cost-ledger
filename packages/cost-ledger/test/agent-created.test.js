/**
 * ADR-0018 后续：`agent/created` 会话初始化选路（首请求前生效）。
 *
 * 重点：
 *   - 新会话 / 新 spawn 子代理（source: startup）在首请求前就 `select()` 到
 *     偏好路线，子代理按 `match.origin: subagent` 命中自己的顺序；
 *   - 只处理 startup；resume/clear/compact 不切（保护已有缓存/上下文）；
 *   - 失败只记日志/诊断，绝不向宿主抛出（否则会回滚会话创建）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../src/index.js'

function fakeCtx({ llm } = {}) {
  const listeners = []
  const commands = []
  const disposers = []
  return {
    on(event, fn) {
      listeners.push({ event, fn })
      return () => {
        const i = listeners.findIndex((l) => l.fn === fn)
        if (i >= 0) listeners.splice(i, 1)
      }
    },
    effect(fn) { disposers.push(fn) },
    inject(names, cb) {
      if (llm !== undefined && names.includes('llm')) cb({ llm })
    },
    async emitAsync(event, ...args) {
      for (const l of [...listeners]) {
        if (l.event === event) await l.fn(...args)
      }
    },
    emit(event, ...args) {
      for (const l of [...listeners]) if (l.event === event) l.fn(...args)
    },
    commands: { register(def) { commands.push(def); return () => {} } },
    commandsList: commands,
    dispose() {
      for (const d of disposers) {
        const off = d()
        if (typeof off === 'function') off()
      }
    },
    logger: { info() {}, warn() {}, error() {} },
  }
}

const CANDIDATES = {
  'ds-flash': { provider: 'commandcode', model: 'deepseek-v4.1-flash' },
  'hy4-flash': { provider: 'commandcode', model: 'tencent/hy4-flash' },
}

const BASE_CONFIG = {
  dryRun: true,
  flushIntervalMs: 0,
  policy: { mode: 'auto' },
  windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
  candidates: CANDIDATES,
  preferences: {
    execute: {
      qualityFloor: { attested: true },
      rules: [
        { match: { origin: 'subagent' }, order: ['hy4-flash', 'ds-flash'] },
        { match: { origin: 'main' }, order: ['ds-flash', 'hy4-flash'] },
        { order: ['ds-flash', 'hy4-flash'] },
      ],
    },
  },
  defaults: { role: 'execute' },
  workspaces: [{ match: '/repo/**', role: 'execute' }],
}

function fakeAgent(sessionId, provider, model, header = {}) {
  const calls = []
  let current = { provider, model }
  return {
    calls,
    session: { header: { id: sessionId, cwd: '/repo/x', ...header } },
    model: {
      current() { return { ...current } },
      select(selection) { calls.push(selection); current = { ...selection } },
    },
  }
}

test('agent/created：新会话首请求前按偏好 select，留诊断/审计', async () => {
  const diag = join(tmpdir(), `dsh-agent-created-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`)
  try { unlinkSync(diag) } catch { /* 首次没有 */ }
  const ctx = fakeCtx()
  apply(ctx, { ...BASE_CONFIG, diagnostics: diag })

  const agent = fakeAgent('s-main', 'commandcode', 'qwen3.8-flash', { delegationDepth: 0 })
  await ctx.emitAsync('agent/created', { agent, source: 'startup' })

  assert.deepEqual(agent.calls, [{ provider: 'commandcode', model: 'deepseek-v4.1-flash' }])

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const sw = lines.find((l) => l.kind === 'route-switch' && l.trigger === 'agent-created')
  assert.ok(sw, '应记录 agent-created 路由切换')
  assert.equal(sw.session, 's-main')
  assert.equal(sw.candidateId, 'ds-flash')
  assert.equal(sw.role, 'execute')
  assert.deepEqual(sw.to, { provider: 'commandcode', model: 'deepseek-v4.1-flash' })

  const audit = await ctx.commandsList[0].handler({
    rawInput: 'audit 5', attachments: [], signal: AbortSignal.abort(),
  })
  assert.match(audit.text, /switch\s+selected/, audit.text)
  try { unlinkSync(diag) } catch { /* 清理 */ }
})

test('agent/created：子代理按 origin: subagent 命中自己的候选顺序', async () => {
  const ctx = fakeCtx()
  apply(ctx, BASE_CONFIG)
  const main = fakeAgent('s-main', 'commandcode', 'qwen3.8-flash', { delegationDepth: 0 })
  const sub = fakeAgent('s-sub', 'commandcode', 'qwen3.8-flash', {
    origin: 'subagent', parentSession: 's-main', delegationDepth: 1,
  })
  await ctx.emitAsync('agent/created', { agent: main, source: 'startup' })
  await ctx.emitAsync('agent/created', { agent: sub, source: 'startup' })

  assert.deepEqual(main.calls, [{ provider: 'commandcode', model: 'deepseek-v4.1-flash' }])
  assert.deepEqual(sub.calls, [{ provider: 'commandcode', model: 'tencent/hy4-flash' }])
})

test('agent/created：反例——子代理无专属规则时走默认规则，不沿用主规则', async () => {
  const ctx = fakeCtx()
  apply(ctx, {
    ...BASE_CONFIG,
    preferences: {
      execute: {
        qualityFloor: { attested: true },
        rules: [
          { match: { origin: 'main' }, order: ['ds-flash', 'hy4-flash'] },
          { order: ['hy4-flash', 'ds-flash'] },
        ],
      },
    },
  })
  const main = fakeAgent('s-main', 'commandcode', 'qwen3.8-flash', { delegationDepth: 0 })
  const sub = fakeAgent('s-sub', 'commandcode', 'qwen3.8-flash', { origin: 'subagent', delegationDepth: 1 })
  await ctx.emitAsync('agent/created', { agent: main, source: 'startup' })
  await ctx.emitAsync('agent/created', { agent: sub, source: 'startup' })
  assert.deepEqual(main.calls, [{ provider: 'commandcode', model: 'deepseek-v4.1-flash' }])
  assert.deepEqual(sub.calls, [{ provider: 'commandcode', model: 'tencent/hy4-flash' }])
})

test('agent/created：resume/clear/compact 不切（保护已有缓存/上下文）', async () => {
  const ctx = fakeCtx()
  apply(ctx, BASE_CONFIG)
  for (const source of ['resume', 'clear', 'compact']) {
    const agent = fakeAgent(`s-${source}`, 'commandcode', 'qwen3.8-flash')
    await ctx.emitAsync('agent/created', { agent, source })
    assert.equal(agent.calls.length, 0, `${source} 不应在初始化时切换`)
  }
})

test('agent/created：isSeeded 会话（继承前缀缓存）不在创建时切换', async () => {
  const ctx = fakeCtx()
  apply(ctx, BASE_CONFIG)
  const agent = fakeAgent('s-seeded', 'commandcode', 'qwen3.8-flash', {
    delegationDepth: 1, isSeeded: true,
  })
  await ctx.emitAsync('agent/created', { agent, source: 'startup' })
  assert.equal(agent.calls.length, 0, '带继承前缀的会话应留给 turn-stopping 按经济性决定')
})

test('agent/created：首请求切换失败（MODEL_SWITCH_COMPACTION_FAILED）冷却刚选中的目标路线', async () => {
  const diag = join(tmpdir(), `dsh-agent-created-fail-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`)
  try { unlinkSync(diag) } catch { /* 首次没有 */ }
  const ctx = fakeCtx()
  apply(ctx, { ...BASE_CONFIG, diagnostics: diag })
  const agent = fakeAgent('s-fail', 'commandcode', 'qwen3.8-flash')
  await ctx.emitAsync('agent/created', { agent, source: 'startup' })
  assert.deepEqual(agent.calls[0], { provider: 'commandcode', model: 'deepseek-v4.1-flash' })

  ctx.emit('agent/request-error', {
    agent,
    failure: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'boom' },
  })
  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const cooled = lines.find((l) => l.kind === 'switch-failed-cooled')
  assert.deepEqual(cooled?.target, { provider: 'commandcode', model: 'deepseek-v4.1-flash', turn: 0 })
  const audit = await ctx.commandsList[0].handler({
    rawInput: 'audit 5', attachments: [], signal: AbortSignal.abort(),
  })
  assert.match(audit.text, /route-switch-failed\s+.*已冷却/, audit.text)

  // 冷却生效：下一个新会话避开刚失败的 ds-flash，降级到 hy4-flash。
  const next = fakeAgent('s-next', 'commandcode', 'qwen3.8-flash')
  await ctx.emitAsync('agent/created', { agent: next, source: 'startup' })
  assert.deepEqual(next.calls[0], { provider: 'commandcode', model: 'tencent/hy4-flash' })
  try { unlinkSync(diag) } catch { /* 清理 */ }
})

test('agent/created：当前路线已是目标 / policy 关闭 / 角色未知时不调用 select', async () => {
  const ctx = fakeCtx()
  apply(ctx, BASE_CONFIG)
  const same = fakeAgent('s-same', 'commandcode', 'deepseek-v4.1-flash')
  await ctx.emitAsync('agent/created', { agent: same, source: 'startup' })
  assert.equal(same.calls.length, 0)

  const ctxNoDefaults = fakeCtx()
  apply(ctxNoDefaults, { ...BASE_CONFIG, defaults: {}, workspaces: [] })
  const unknown = fakeAgent('s-unknown', 'commandcode', 'qwen3.8-flash')
  await ctxNoDefaults.emitAsync('agent/created', { agent: unknown, source: 'startup' })
  assert.equal(unknown.calls.length, 0)

  const ctxOff = fakeCtx()
  apply(ctxOff, { ...BASE_CONFIG, policy: { mode: 'off' } })
  const off = fakeAgent('s-off', 'commandcode', 'qwen3.8-flash')
  await ctxOff.emitAsync('agent/created', { agent: off, source: 'startup' })
  assert.equal(off.calls.length, 0, 'mode: off 不该接管')
})

test('agent/created：select 抛错不向外抛（不阻断宿主会话创建）', async () => {
  const ctx = fakeCtx()
  apply(ctx, BASE_CONFIG)
  const agent = fakeAgent('s-boom', 'commandcode', 'qwen3.8-flash')
  agent.model.select = () => { throw new Error('boom') }
  await assert.doesNotReject(() => ctx.emitAsync('agent/created', { agent, source: 'startup' }))
})

test('agent/created：保留/降档 reasoningEffort（与 turn-stopping 共用映射）', async () => {
  const ctx = fakeCtx({
    llm: {
      resolveModelInfo: async () => ({
        reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] },
      }),
    },
  })
  apply(ctx, BASE_CONFIG)
  const agent = fakeAgent('s-effort', 'commandcode', 'qwen3.8-flash')
  agent.model.current = () => ({ provider: 'commandcode', model: 'qwen3.8-flash', reasoningEffort: 'max' })
  await ctx.emitAsync('agent/created', { agent, source: 'startup' })
  assert.deepEqual(agent.calls[0], {
    provider: 'commandcode', model: 'deepseek-v4.1-flash', reasoningEffort: 'high',
  })
})
