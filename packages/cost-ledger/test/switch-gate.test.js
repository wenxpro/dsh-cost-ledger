/**
 * R-4 / R-11 主动切换的闸门优先级（统一语义）：
 *
 *   1. 迟滞（冷却）先于经济性；
 *   2. 经济性**可算**时它是主判据：划算就切（不再看长会话闸），
 *      不划算就拒（即使 `switchOnSteering: true` 也不放开）；
 *   3. 经济性**算不出**（缺价表 / 缺目标快照）时，才退回长会话闸：
 *      已跑完一回合默认拒（`ROUTE_SWITCH_SESSION_STARTED`），
 *      `policy.switchOnSteering: true` 才放行。
 *
 * 之前文档与测试把 `switchOnSteering` 描述成「放开长会话保护」，容易
 * 被读成它也管经济性路径。这里把四种组合逐一钉死。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'

const ECONOMICS_SNAPSHOTS = [{
  accountId: 'a', provider: 'p', id: 'v1', fetchedAt: '2026-12-01T00:00:00Z',
  rules: [
    { id: 'cur:offPeak', when: { model: ['cur'], window: 'offPeak' }, rates: { tokens: { input: 1.0, output: 1.0, cacheRead: 0.1 } } },
    { id: 'cur:peak', when: { model: ['cur'], window: 'peak' }, rates: { tokens: { input: 1.0, output: 1.0, cacheRead: 0.1 } } },
    { id: 'tgt:offPeak', when: { model: ['tgt'], window: 'offPeak' }, rates: { tokens: { input: 0.5, output: 0.5, cacheRead: 0.05 } } },
    { id: 'tgt:peak', when: { model: ['tgt'], window: 'peak' }, rates: { tokens: { input: 0.5, output: 0.5, cacheRead: 0.05 } } },
  ],
}]

let fileSeq = 0

/**
 * 已跑完一回合的会话（收到过 `turn/end`），当前路线 `cur`，时段指向 `tgt`。
 * 建好 `session/event` 决策后返回 `agent/turn-stopping` 的触发函数与诊断读取器。
 */
function startedSessionScenario({ switchOnSteering, snapshots, horizon = 10 }) {
  fileSeq += 1
  const diag = join(tmpdir(), `dsh-switch-gate-${process.pid}-${fileSeq}.jsonl`)
  try { unlinkSync(diag) } catch { /* 首次运行没有该文件 */ }
  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push({ e, f }); return () => {} },
    effect: () => {}, inject: () => {},
    commands: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  const cfg = {
    flushIntervalMs: 0,
    dryRun: true,
    diagnostics: diag,
    policy: {
      enabled: true, lane: 'auto',
      switchHorizon: horizon,
      switchCooldownMinutes: 0,
      switchOnSteering,
    },
    windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'p', model: 'tgt' },
        recommended: { provider: 'p', model: 'cur' },
      },
    },
    defaults: { role: 'execute' },
  }
  if (snapshots != null) cfg.snapshots = snapshots
  apply(ctx, cfg)

  const onEvent = listeners.find((l) => l.e === 'session/event').f
  const onStop = listeners.find((l) => l.e === 'agent/turn-stopping').f
  const session = { header: { id: `sess-gate-${fileSeq}`, cwd: '/x' } }

  // 先标记回合已结束（startedSessions），再喂一条消息触发决策路径；
  // 此时 `sessionStarted` 为 true，经济性/长会话闸才会被真正评估。
  onEvent(session, { seq: 1, time: Date.now(), type: 'turn/end', data: {} })
  onEvent(session, {
    seq: 2, time: Date.now(), type: 'assistant/message',
    data: {
      message: { source: { provider: 'p', model: 'cur' } },
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 0 },
    },
  })

  const calls = []
  let current = { provider: 'p', model: 'cur' }
  const agent = {
    session,
    model: {
      current: () => ({ ...current }),
      select: (s) => { calls.push(s); current = { ...s } },
    },
  }
  const run = async () => {
    await onStop({ agent, turn: 2 })
    const lines = readFileSync(diag, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }
    return lines
  }
  return { calls, run }
}

test('闸门：经济性可算且划算 → 已开始会话也切（switchOnSteering 默认 false）', async () => {
  const { calls, run } = startedSessionScenario({
    switchOnSteering: false, snapshots: ECONOMICS_SNAPSHOTS, horizon: 10,
  })
  const lines = await run()
  assert.deepEqual(calls, [{ provider: 'p', model: 'tgt' }], '经济性划算时应放行，不受长会话闸限制')
  assert.equal(lines.some((l) => l.kind === 'route-switch'), true, '应留下切换诊断')
  assert.equal(lines.some((l) => l.kind === 'route-switch-denied'), false, '不应出现拒绝诊断')
})

test('闸门：经济性可算但不划算 → 即使 switchOnSteering: true 也拒（REWARM_NOT_WORTH_IT）', async () => {
  const { calls, run } = startedSessionScenario({
    switchOnSteering: true, snapshots: ECONOMICS_SNAPSHOTS, horizon: 1,
  })
  const lines = await run()
  assert.equal(calls.length, 0, '不划算时不得切换——switchOnSteering 不覆盖经济性结论')
  const denied = lines.find((l) => l.kind === 'route-switch-denied')
  assert.ok(denied, '应留下拒绝诊断')
  assert.equal(denied.reason, 'REWARM_NOT_WORTH_IT')
  assert.equal(lines.some((l) => l.kind === 'route-switch'), false, '不应出现切换诊断')
})

test('闸门：经济性算不出 + 已开始会话 + switchOnSteering 默认 → 拒（ROUTE_SWITCH_SESSION_STARTED）', async () => {
  const { calls, run } = startedSessionScenario({ switchOnSteering: false })
  const lines = await run()
  assert.equal(calls.length, 0, '缺价表时退回长会话闸，默认不切')
  const denied = lines.find((l) => l.kind === 'route-switch-denied')
  assert.ok(denied, '应留下拒绝诊断')
  assert.equal(denied.reason, 'ROUTE_SWITCH_SESSION_STARTED')
  assert.ok(denied.economicsUnavailable, '应说明经济性不可算，而不是假装策略性拒绝')
})

test('闸门：经济性算不出 + 已开始会话 + switchOnSteering: true → 放行', async () => {
  const { calls, run } = startedSessionScenario({ switchOnSteering: true })
  const lines = await run()
  assert.deepEqual(calls, [{ provider: 'p', model: 'tgt' }], '退路闸被 switchOnSteering 放开')
  assert.equal(lines.some((l) => l.kind === 'route-switch'), true, '应留下切换诊断')
  assert.equal(lines.some((l) => l.kind === 'route-switch-denied'), false, '不应出现拒绝诊断')
})
