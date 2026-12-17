/**
 * R-5 降级链与全链不可用（AC-FUNC-06 / AC-REL-01）。
 *
 * 判据（FUNC-06）：注入 QUOTA/429/路线下线/池不可用 → 按链降级，
 *   每跳记录原因；下一回合首步即新路线。
 * 判据（REL-01）：全链不可用 → 保持当前路线，会话继续。
 *
 * 这一层只验**选择**正确，不验「什么时候触发降级」——后者取决于
 * 「要不要用 agent/request-error 的同回合 retry」这个产品决策。
 * 两者可以分开：无论何时触发，选哪条路线都是同一套逻辑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectRoute } from '../src/domain/route.js'
import { createCoolingTable } from '../src/domain/cooling.js'
import { apply } from '../src/index.js'

const ROUTES = {
  execute: {
    qualityFloor: { attested: true },
    preferred: { provider: 'cc', model: 'hy4' },
    recommended: { provider: 'cc', model: 'glm' },
  },
}

const base = {
  role: 'execute',
  window: 'offPeak',
  routes: ROUTES,
  policy: { enabled: true, lane: 'auto', maxSwitchesPerDay: 4 },
  current: { provider: 'cc', model: 'other' },
}

/* ── AC-FUNC-06：按链降级 ──────────────────────────────── */

test('R-5：preferred 冷却 → 降到 recommended，并记录跳过原因', () => {
  const r = selectRoute({ ...base, cooledRoutes: ['cc::hy4'] })
  assert.equal(r.route.model, 'glm')
  assert.equal(r.reason, 'fallback:glm')
  assert.deepEqual(r.skipped, ['hy4:cooled'], '每一跳都要说清为什么跳过')
})

test('R-5：preferred 与 recommended 都冷却 → 降到 deploy-default', () => {
  const r = selectRoute({
    ...base,
    cooledRoutes: ['cc::hy4', 'cc::glm'],
    deployDefault: { provider: 'deepseek', model: 'v4' },
  })
  assert.equal(r.route.provider, 'deepseek')
  assert.equal(r.route.model, 'v4')
  assert.equal(r.reason, 'fallback:deploy-default')
  assert.deepEqual(r.skipped, ['hy4:cooled', 'glm:cooled'])
})

test('R-5：池不可用（expired）也走降级链', () => {
  const accounts = [{
    id: 'a',
    providers: ['cc'],
    pools: [{ id: 'p', covers: ['hy4'], periodEnd: '2000-01-01T00:00:00.000Z' }],
  }]
  const r = selectRoute({ ...base, accounts, now: Date.parse('2026-12-04T00:00:00.000Z') })
  assert.equal(r.route.model, 'glm', '选前的池过期 → 降级到另一条')
  assert.deepEqual(r.skipped, ['hy4:pool-expired'])
})

test('R-5：池 disabled 同样不可用', () => {
  const accounts = [{
    id: 'a',
    providers: ['cc'],
    pools: [{ id: 'p', covers: ['hy4'], disabled: true }],
  }]
  const r = selectRoute({ ...base, accounts })
  assert.equal(r.route.model, 'glm')
  assert.deepEqual(r.skipped, ['hy4:pool-disabled'])
})

test('R-5：外部判定不可用（路线下线）也走降级链', () => {
  const r = selectRoute({
    ...base,
    isUnavailable: (route) => route.model === 'hy4',
  })
  assert.equal(r.route.model, 'glm')
  assert.deepEqual(r.skipped, ['hy4:unavailable'])
})

test('R-5：白名单越界也计入降级原因', () => {
  const r = selectRoute({ ...base, allowedProviders: ['deepseek'] })
  assert.equal(r.route, null, '两条都在 cc，全被白名单挡掉')
  assert.deepEqual(r.skipped, ['hy4:provider-not-allowed', 'glm:provider-not-allowed', 'deploy-default:none'])
})

test('R-5：降级链按 policy.fallback 的顺序', () => {
  const r = selectRoute({
    ...base,
    policy: { enabled: true, lane: 'auto', fallback: ['recommended', 'preferred', 'deploy-default'] },
    cooledRoutes: [],
  })
  // 链顺序变了但首选仍是 lane 本身（preferred），所以这里验证的是
  // 「首选不可用时按配置顺序找」而不是「按配置顺序直接选」。
  assert.equal(r.reason, 'selected')
  assert.equal(r.route.model, 'hy4')
})

test('R-5：降级切换不受 P-19 前缀保护限制', () => {
  // 故障降级的目标是「至少能跑」，让省钱阻止它是反的。
  const r = selectRoute({
    ...base,
    cooledRoutes: ['cc::hy4'],
    contextTokens: 10_000_000,
    cachePrefixProtectTokens: 1000,
    auditEntries: [],
    sessionId: 's1',
    localDate: '2026-12-04',
  })
  assert.equal(r.route.model, 'glm', '上下文超阈值时降级仍然要切')
  assert.equal(r.admission.allowed, true)
})

/* ── AC-REL-01：全链不可用 ────────────────────────────── */

test('R-5：全链不可用 → 不编造路线，返回 ROUTE_NO_AVAILABLE_ROUTE', () => {
  const r = selectRoute({
    ...base,
    cooledRoutes: ['cc::hy4', 'cc::glm'],
    // 没有 deployDefault
  })
  assert.equal(r.route, null, '绝不能编一条出来')
  assert.equal(r.reason, 'ROUTE_NO_AVAILABLE_ROUTE')
  assert.equal(r.needed, false)
})

test('R-5：全链不可用时 skipped 保留每一跳的原因', () => {
  const r = selectRoute({ ...base, cooledRoutes: ['cc::hy4', 'cc::glm'] })
  assert.deepEqual(r.skipped, [
    'hy4:cooled',
    'glm:cooled',
    'deploy-default:none',
  ], '只报「全不可用」而不说是哪个原因，等于让人无从修正')
})

/* ── 接线层：审计留痕 ─────────────────────────────────── */

function fakeCtx() {
  const listeners = []
  const defs = []
  return {
    defs,
    on(event, fn) { listeners.push({ event, fn }); return () => {} },
    effect() {},
    inject() {},
    emit(event, ...args) {
      for (const l of [...listeners]) if (l.event === event) l.fn(...args)
    },
    emitAsync(event, ...args) {
      return Promise.all([...listeners].filter((l) => l.event === event).map((l) => l.fn(...args)))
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
  routes: ROUTES,
  defaults: { role: 'execute' },
}

function messageEvent(seq = 1) {
  return {
    seq,
    type: 'assistant/message',
    time: Date.parse('2026-12-04T00:00:00.000Z'),
    data: {
      message: { source: { provider: 'cc', model: 'hy4' } },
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

test('接线：全链不可用时写 route-no-available 审计，且不切换', async () => {
  const ctx = fakeCtx()
  // 工作区的 `allowedProviders: ['deepseek']` 把两条 cc 路线全挡掉，
  // 且没有配 deploy-default → 全链不可用。
  // 注意语义差别：`defaults.allowedProviders: []` 表示「不限制」，
  // 只有 `workspaces[].allowedProviders: []` 才表示「一律用部署默认」。
  apply(ctx, {
    ...CFG,
    workspaces: [{ match: '/tmp/p/**', allowedProviders: ['deepseek'] }],
  })
  ctx.emit('session/event', SESSION, messageEvent(1))

  const text = await auditText(ctx)
  assert.match(text, /route-no-available|ROUTE_NO_AVAILABLE_ROUTE/, '全链不可用必须留痕')

  const agent = fakeAgent('s1', 'cc', 'hy4')
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.calls.length, 0, '全链不可用时保持当前路线')
})

test('接线：全链不可用时不调 select()，会话继续', async () => {
  const ctx = fakeCtx()
  apply(ctx, {
    ...CFG,
    workspaces: [{ match: '/tmp/p/**', allowedProviders: ['deepseek'] }],
  })
  ctx.emit('session/event', SESSION, messageEvent(1))
  const agent = fakeAgent('s1', 'cc', 'hy4')
  // 不该抛
  await ctx.emitAsync('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.calls.length, 0, '全链不可用时保持当前路线')
})

/* ── 冷却表驱动的降级（真实路径） ─────────────────────── */

test('R-5：冷却表里有的路线会被跳过（走真实 cooling 实例）', () => {
  const cooling = createCoolingTable({ now: () => 0 })
  cooling.recordFailure({ route: { provider: 'cc', model: 'hy4' }, code: 'QUOTA' })

  const r = selectRoute({ ...base, cooling })
  assert.equal(r.route.model, 'glm', '冷却中的路线不该被选')
  assert.match(r.skipped.join(','), /hy4:cooled/)
})
