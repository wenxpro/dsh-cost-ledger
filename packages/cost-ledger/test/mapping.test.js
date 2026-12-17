/**
 * AC-DATA-01 的映射部分：从宿主事件到账本行入参。
 *
 * 判据（R-6）：「每个带 usage 的 `assistant/message` 恰好一行；
 * 重放不重复；`assistant/attempt` 不计数」。
 *
 * 这里只测**纯函数映射**，不涉及 storage。storage 层的幂等要等插件骨架。
 *
 * 所有形状取自真实会话日志实测（见 docs/archive/evidence/M1-event-mapping.md）：
 *   - `assistant/message`：`data.{turn,step,message,stream,usage}` + 可选 `interrupted`
 *   - provider/model 在 `data.message.source`
 *   - `assistant/attempt`：`data.{turn,step,stream}`，**没有 usage 字段**
 *   - 无 usage 的 `assistant/message` 必定 `interrupted: true`（2/752）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  toLedgerInput, idempotencyKey, partitionEvents,
} from '../src/plugin/mapping.js'

const SESSION = { header: { id: 'session-abc' } }

/** 最小合法 assistant/message 事件。 */
const messageEvent = (over = {}) => ({
  seq: 17,
  // 事件信封的真实字段：type / seq / time / surfaceOp / data
  time: 1_796_034_383_983,
  surfaceOp: 'append',
  type: 'assistant/message',
  data: {
    turn: 1,
    step: 1,
    message: {
      id: 'm1',
      role: 'assistant',
      content: [],
      source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
    },
    stream: [],
    usage: { inputTokens: 11565, outputTokens: 214, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 11779 },
    ...over,
  },
})

/* ── 正常路径 ─────────────────────────────────────────── */

test('带 usage 的 assistant/message 映射成一行', () => {
  const r = toLedgerInput(messageEvent(), SESSION)
  assert.equal(r.ok, true)
  assert.equal(r.sessionId, 'session-abc')
  assert.equal(r.seq, 17)
  assert.equal(r.provider, 'deepseek-account')
  assert.equal(r.model, 'deepseek-flash')
  assert.equal(r.usage.tokens.input, 11565)
  assert.equal(r.usage.tokens.output, 214)
  // 全 0 的缓存维度不带上，行更小
  assert.equal(r.usage.tokens.cacheRead, undefined)
  assert.equal(r.usage.tokens.cacheWrite, undefined)
})

test('非零缓存维度才写入 tokens', () => {
  const e = messageEvent({
    usage: { inputTokens: 4, outputTokens: 870, cacheReadTokens: 100, cacheWriteTokens: 39417 },
  })
  const r = toLedgerInput(e, SESSION)
  assert.equal(r.ok, true)
  assert.equal(r.usage.tokens.cacheRead, 100)
  assert.equal(r.usage.tokens.cacheWrite, 39417)
})

test('保留 turn / step 供排查', () => {
  const r = toLedgerInput(messageEvent(), SESSION)
  assert.equal(r.turn, 1)
  assert.equal(r.step, 1)
})

test('时间戳取自事件信封的 time（毫秒），不是 data 里', () => {
  // 实测信封字段：{ type, seq, time, surfaceOp, data }，没有 at/ts。
  const r = toLedgerInput(messageEvent(), SESSION)
  assert.equal(r.ts, new Date(1_796_034_383_983).toISOString())
  assert.match(r.ts, /^\d{4}-\d{2}-\d{2}T/)

  const noTime = messageEvent()
  delete noTime.time
  assert.equal(toLedgerInput(noTime, SESSION).ts, null)
})

/* ── 排除规则 ─────────────────────────────────────────── */

test('assistant/attempt 不计数（实测没有 usage 字段）', () => {
  const attempt = { seq: 18, type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [] } }
  const r = toLedgerInput(attempt, SESSION)
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'not-assistant-message')
})

test('其他类型事件全部跳过', () => {
  for (const type of ['user/message', 'tool/result', 'turn/end', 'model/selection', 'llm/retry']) {
    const r = toLedgerInput({ seq: 1, type, data: {} }, SESSION)
    assert.equal(r.ok, false, type)
    assert.equal(r.reason, 'not-assistant-message', type)
  }
})

test('无 usage 的 assistant/message 跳过（实测全部 interrupted）', () => {
  const e = messageEvent({ interrupted: true })
  delete e.data.usage
  const r = toLedgerInput(e, SESSION)
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no-usage')
})

test('四个计数全 0 时跳过，避免 0 成本行污染 KPI-1 分母', () => {
  const e = messageEvent({
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
  })
  const r = toLedgerInput(e, SESSION)
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'zero-usage')
})

test('并发下 usage 全 0 但 totalTokens 非 0 仍按 0 处理', () => {
  // totalTokens 不参与计价（它是派生值），只认四个维度。
  const e = messageEvent({
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 999 },
  })
  assert.equal(toLedgerInput(e, SESSION).reason, 'zero-usage')
})

test('缺 message.source 时跳过，不猜测 provider', () => {
  const e = messageEvent()
  delete e.data.message.source
  const r = toLedgerInput(e, SESSION)
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'missing-source')
})

test('source 只有 provider 没有 model 也跳过', () => {
  const e = messageEvent()
  e.data.message.source = { kind: 'model', provider: 'p' }
  assert.equal(toLedgerInput(e, SESSION).reason, 'missing-source')
})

test('缺会话 id 或 seq 时跳过（做不了幂等键）', () => {
  assert.equal(toLedgerInput(messageEvent(), { header: {} }).reason, 'missing-session-id')
  assert.equal(toLedgerInput(messageEvent(), {}).reason, 'missing-session-id')
  const noSeq = messageEvent()
  delete noSeq.seq
  assert.equal(toLedgerInput(noSeq, SESSION).reason, 'missing-seq')
})

/* ── 幂等 ─────────────────────────────────────────────── */

test('幂等键是 (sessionId, seq)', () => {
  const a = toLedgerInput(messageEvent(), SESSION)
  const b = toLedgerInput(messageEvent(), { header: { id: 'session-abc' } })
  assert.equal(idempotencyKey(a), idempotencyKey(b))
  assert.equal(idempotencyKey(a), 'session-abc:17')

  // 换会话或换 seq 才是不同行
  const other = toLedgerInput(messageEvent(), { header: { id: 'session-xyz' } })
  assert.notEqual(idempotencyKey(a), idempotencyKey(other))
})

test('重放同一段事件流产生相同键集合（不重复计数）', () => {
  const events = [messageEvent({ }), { ...messageEvent(), seq: 18 }]
  const first = partitionEvents(events, SESSION).accepted.map(idempotencyKey)
  const second = partitionEvents(events, SESSION).accepted.map(idempotencyKey)
  assert.deepEqual(first, second)
  assert.equal(new Set(first).size, 2)
})

/* ── 批量与统计 ───────────────────────────────────────── */

test('partitionEvents 分开给出接受与跳过，并带上原因', () => {
  const events = [
    messageEvent(),
    { seq: 18, type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [] } },
    { seq: 19, type: 'turn/end', data: {} },
    (() => { const e = messageEvent(); e.seq = 20; delete e.data.usage; return e })(),
  ]
  const { accepted, skipped } = partitionEvents(events, SESSION)
  assert.equal(accepted.length, 1)
  assert.equal(skipped.length, 3)
  assert.deepEqual(skipped.map((s) => s.reason), [
    'not-assistant-message', 'not-assistant-message', 'no-usage',
  ])
})

test('空输入与 null 不抛错', () => {
  assert.deepEqual(partitionEvents([], SESSION), { accepted: [], skipped: [] })
  assert.deepEqual(partitionEvents(null, SESSION), { accepted: [], skipped: [] })
})

/* ── 数值健壮性 ───────────────────────────────────────── */

test('负数与小数计数按 0 处理，不产生非法用量', () => {
  const e = messageEvent({
    usage: { inputTokens: -5, outputTokens: 1.5, cacheReadTokens: 100, totalTokens: 0 },
  })
  const r = toLedgerInput(e, SESSION)
  assert.equal(r.ok, true)
  assert.equal(r.usage.tokens.input, 0)
  assert.equal(r.usage.tokens.output, 0)
  assert.equal(r.usage.tokens.cacheRead, 100)
})
