/**
 * M2 端到端验证（宿主侧）：直接调用 cost-ledger 的 apply，
 * 用一个假的 agent 句柄驱动，断言 select() 真的被调用。
 *
 * 这是「单元级但走真实接线」的验证：真实的 apply、真实的
 * session/event → turn-stopping 数据流，只有宿主句柄是假的。
 * 真机验证另做（需要真实 API key 与真实会话）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync as readFile } from 'node:fs'
import { apply } from '../src/index.js'

/** 构造一个可观测的假 ctx。 */
function fakeCtx() {
  const listeners = []
  const disposers = []
  return {
    on(event, fn) {
      listeners.push({ event, fn })
      return () => { const i = listeners.findIndex((l) => l.fn === fn); if (i >= 0) listeners.splice(i, 1) }
    },
    effect(fn) { disposers.push(fn) },
    inject() {},
    async emitAsync(event, ...args) {
      for (const l of [...listeners]) {
        if (l.event === event) await l.fn(...args)
      }
    },
    emit(event, ...args) {
      for (const l of [...listeners]) if (l.event === event) l.fn(...args)
    },
    commands: {
      register(def) { (this.defs ??= []).push(def); return () => {} },
      list() { return this.defs ?? [] },
      defs: [],
    },
    logger: { info() {}, warn() {}, error() {} },
  }
}

const SESSION = { header: { id: 'sess-m2', cwd: '/workspace/proj' } }

/** 一条带 usage 的 assistant/message。 */
function messageEvent(seq, provider = 'commandcode', model = 'z-ai/glm-5.3-flash') {
  return {
    seq,
    type: 'assistant/message',
    time: new Date().toISOString(),
    data: {
      message: { source: { provider, model } },
      // 真实形状：usage 在 event.data 上（不在 data.message 里），
      // 字段名是 inputTokens/outputTokens（见 plugin/mapping.js:49-78）。
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  }
}

/** 假 agent：记录 select() 调用。 */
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

const POLICY_ON = {
  dryRun: true,
  flushIntervalMs: 0,
  policy: { enabled: true, lane: 'auto', maxSwitchesPerDay: 4 },
  // 全周 allDay：让「是否谷段」不依赖跑测试的那一天（真实踩过：
  // 只写 ['MO'] 时，周四跑测试就落到 recommended，断言全错）。
  windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
  routes: {
    execute: {
      qualityFloor: { attested: true },
      preferred: { provider: 'commandcode', model: 'tencent/hy4-flash' },
      recommended: { provider: 'commandcode', model: 'z-ai/glm-5.3-flash' },
    },
  },
  defaults: { role: 'execute' },
  workspaces: [{ match: '/workspace/**', role: 'execute' }],
}

test('M2：时段判定产生切换意图，turn-stopping 真的调用 agent.model.select()', async () => {
  const ctx = fakeCtx()
  apply(ctx, POLICY_ON)

  // 1) 一条消息进入 → session/event 算出决策并缓存。
  //    全周 offPeak → lane0 = preferred = hy4-flash。
  ctx.emit('session/event', SESSION, messageEvent(1))

  // 2) 回合边界触发 → 应执行切换（当前是 glm，目标是 hy4）。
  const agent = fakeAgent('sess-m2', 'commandcode', 'z-ai/glm-5.3-flash')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })

  assert.equal(agent.calls.length, 1, '应当调用一次 select()')
  assert.deepEqual(agent.calls[0], { provider: 'commandcode', model: 'tencent/hy4-flash' })
})

test('M2：同一决策只执行一次（用完即弃，不会每轮重复切）', async () => {
  const ctx = fakeCtx()
  apply(ctx, POLICY_ON)
  ctx.emit('session/event', SESSION, messageEvent(1))

  const agent = fakeAgent('sess-m2', 'commandcode', 'z-ai/glm-5.3-flash')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 2 })
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 3 })

  assert.equal(agent.calls.length, 1, '缓存被删除后不应再切')
})

test('M2：policy.enabled 为 false 时绝不切换', async () => {
  const ctx = fakeCtx()
  apply(ctx, { ...POLICY_ON, policy: { enabled: false, lane: 'auto' } })
  ctx.emit('session/event', SESSION, messageEvent(1))

  const agent = fakeAgent('sess-m2', 'commandcode', 'z-ai/glm-5.3-flash')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.calls.length, 0, '关掉接管后不该切换')
})

test('M2：当前路线已等于目标时不调用 select()', async () => {
  const ctx = fakeCtx()
  apply(ctx, POLICY_ON)
  ctx.emit('session/event', SESSION, messageEvent(1))

  // 当前已是目标路线（offPeak → preferred → hy4-flash）
  const agent = fakeAgent('sess-m2', 'commandcode', 'tencent/hy4-flash')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.calls.length, 0, '同路线应无操作')
})

test('M2：select() 抛错时不向外抛（不打断宿主派发）', async () => {
  const ctx = fakeCtx()
  apply(ctx, POLICY_ON)
  ctx.emit('session/event', SESSION, messageEvent(1))

  const agent = fakeAgent('sess-m2', 'commandcode', 'z-ai/glm-5.3-flash')
  agent.model.select = () => { throw new Error('boom') }

  // 不应 reject
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
})

test('M2：不用 sessions.selectModel()——那条路会写用户默认模型', async () => {
  // 真机验证时确认过：`dsh-api-session-controller` 的 selectModel() 内部会调
  // agentDefaultModel 的保存接口改 profile 的 patch 文件。路由切换一旦走那条路，
  // 就变成「每天按时段改写用户配置」——03 §1 红线。
  //
  // 静态扫描保证实现里只出现 agent.model.select()。
  const src = readFile(new URL('../src/index.js', import.meta.url), 'utf8')
  assert.match(src, /agent\.model\.select\(/, '应当直接用 agent.model.select()')
  assert.equal(/sessions\.selectModel\s*\(/.test(src), false, '不得调用 sessions.selectModel()')
})

test('M2：turn/end 不能作为挂载点——宿主会拒绝（以注释固化原因）', async () => {
  // 真机实测：在 session/event 的 turn/end 发布过程中调 select() 会抛
  // `session append cannot reenter while another append is being published`。
  // 这不是竞态，是宿主的硬性禁止，所以挂载点只能是 agent/turn-stopping。
  const src = readFile(new URL('../src/index.js', import.meta.url), 'utf8')
  assert.match(src, /ctx\.on\('agent\/turn-stopping'/, '切换必须挂在 turn-stopping')
})

/**
 * R-4 长会话保护（D 方案：默认只对新会话切）。
 *
 * 背景：实测 `turn-stopping` 在最后一次 steering drain **之前**触发，
 * 所以「轮次边界」在 steering 场景下不成立——选择会落在同回合的续接步。
 * 默认按最严格读法处理：跑完一个回合的会话不再主动切换。
 */
test('M2/D：已跑完一个回合的会话默认不再主动切换（经济性算不出时的长会话闸）', async () => {
  const ctx = fakeCtx()
  // 冷却设为 0：确保第二次被拒的原因只能是长会话闸，而不是 SWITCH_COOLDOWN。
  apply(ctx, { ...POLICY_ON, policy: { ...POLICY_ON.policy, switchCooldownMinutes: 0 } })

  // 第一个回合：新会话，允许切。
  ctx.emit('session/event', SESSION, messageEvent(1))
  const agent = fakeAgent('sess-m2', 'commandcode', 'z-ai/glm-5.3-flash')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.calls.length, 1, '新会话的第一回合应当切')

  // 回合结束 → 会话进入「已开始」。
  ctx.emit('session/event', SESSION, { seq: 2, type: 'turn/end', data: {} })

  // 第二个回合：仍指向 preferred，但会话已开始且无价表 → 退路闸拒绝。
  ctx.emit('session/event', SESSION, messageEvent(3))
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 2 })
  assert.equal(agent.calls.length, 1, '已开始的会话不应再主动切换')
})

test('M2/A：经济性算不出时 policy.switchOnSteering 为 true 放开长会话闸', async () => {
  const ctx = fakeCtx()
  apply(ctx, {
    ...POLICY_ON,
    policy: {
      enabled: true, lane: 'auto', maxSwitchesPerDay: 4,
      switchOnSteering: true, switchCooldownMinutes: 0,
    },
  })

  ctx.emit('session/event', SESSION, messageEvent(1))
  const agent = fakeAgent('sess-m2', 'commandcode', 'z-ai/glm-5.3-flash')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.calls.length, 1, '第一回合切')

  ctx.emit('session/event', SESSION, { seq: 2, type: 'turn/end', data: {} })

  // 第二回合宿主仍在 glm：时段目标仍是 preferred(hy4)，与当前不同。
  ctx.emit('session/event', SESSION, messageEvent(3))
  const agent2 = fakeAgent('sess-m2', 'commandcode', 'z-ai/glm-5.3-flash')
  await ctx.emitAsync('agent/turn-stopping', { agent: agent2, turn: 2 })
  assert.deepEqual(agent2.calls, [{ provider: 'commandcode', model: 'tencent/hy4-flash' }],
    'switchOnSteering 应放开退路闸，让已开始会话再次切到 preferred')
})


/**
 * 上下文长度**不参与**路由准入。
 *
 * 这条曾经是「上下文超 P-19 → 拒绝主动切换」，现已移除：固定 token 上限
 * 对 1M 上下文的模型等于 3.2% 就锁死；改成比例仍是第二套阈值，与宿主
 * `compaction-basic` 的 `thresholdRatio` 互相不知道对方。上下文管理是
 * 宿主的职责，插件只把它报告出来供展示。
 *
 * 这个测试守住「不会被重新加回来」：即使 tokenMeter 报出极端占用，
 * 切换仍然照常发生。
 */
test('上下文占用不影响路由准入（只展示，不判定）', async () => {
  const ctx = fakeCtx()
  ctx.tokenMeter = {
    contextPressure: () => ({ pressureTokens: 10_000_000, projectedTokens: 12_000_000, contextWindow: 1_000_000 }),
  }
  apply(ctx, {
    ...POLICY_ON,
    policy: { enabled: true, lane: 'auto', maxSwitchesPerDay: 4, cachePrefixProtectTokens: 100_000 },
  })

  ctx.emit('session/event', SESSION, messageEvent(1))
  const agent = fakeAgent('sess-m2', 'commandcode', 'z-ai/glm-5.3-flash')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })

  assert.equal(agent.calls.length, 1, '上下文再满也不该阻止路由——那是宿主的压缩策略该管的事')
})
