/**
 * T-3 响应侧模型指纹（AC-SEC-06）。
 *
 * 判据：响应侧可得的 `model` 与请求路线不一致时写 `route/model-mismatch`
 * 审计并提示；宿主不暴露该信息时记 `N/A` + 触发条件。
 *
 * 依据（源码核实）：`@deepseek-ai/dsh-llm-pi-ai/lib/index.js:225-226`
 * 把响应体的 `model` 填进 `source.model`，自称身份放在 `source.responseModel`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkModelFingerprint, modelMismatchAuditEntry } from '../src/plugin/fingerprint.js'
import { toLedgerInput } from '../src/plugin/mapping.js'
import { apply } from '../src/index.js'

test('T-3：完全一致 → match', () => {
  const r = checkModelFingerprint(
    { provider: 'commandcode', model: 'tencent/hy4-flash' },
    { provider: 'commandcode', responseModel: 'tencent/hy4-flash' },
  )
  assert.equal(r.status, 'match')
})

test('T-3：供应商前缀差异不算不一致', () => {
  // 同一模型在不同接口下会带或不带供应商前缀，这不是上游换模型。
  const r = checkModelFingerprint(
    { provider: 'commandcode', model: 'tencent/hy4-flash' },
    { provider: 'commandcode', responseModel: 'hy4-flash' },
  )
  assert.equal(r.status, 'match')
})

test('T-3：大小写差异不算不一致', () => {
  const r = checkModelFingerprint(
    { provider: 'cc', model: 'DeepSeek-V4' },
    { provider: 'cc', responseModel: 'deepseek-v4' },
  )
  assert.equal(r.status, 'match')
})

test('T-3：确实换了模型 → mismatch', () => {
  const r = checkModelFingerprint(
    { provider: 'cc', model: 'tencent/hy4-flash' },
    { provider: 'cc', responseModel: 'z-ai/glm-5.3-flash' },
  )
  assert.equal(r.status, 'mismatch')
  assert.equal(r.reason, 'ROUTE_MODEL_MISMATCH')
  assert.equal(r.requestedModel, 'tencent/hy4-flash')
  assert.equal(r.observedModel, 'z-ai/glm-5.3-flash')
})

test('T-3：别名映射（gpt-4 → gpt-4-0613）判为 mismatch', () => {
  // 这是**有意**判为不一致的：我们按 gpt-4 的价报价，实际由 gpt-4-0613 服务。
  // 价格通常相同，但用户有权知道，所以告警而不是静默接受。
  const r = checkModelFingerprint(
    { provider: 'openai', model: 'gpt-4' },
    { provider: 'openai', responseModel: 'gpt-4-0613' },
  )
  assert.equal(r.status, 'mismatch')
})

test('T-3：不做模糊匹配（gpt-4 与 gpt-4o 是不同模型）', () => {
  const r = checkModelFingerprint(
    { provider: 'openai', model: 'gpt-4' },
    { provider: 'openai', responseModel: 'gpt-4o' },
  )
  assert.equal(r.status, 'mismatch', '前缀相似不代表同一模型')
})

test('T-3：宿主不暴露 responseModel → unknown，不写审计', () => {
  const r = checkModelFingerprint(
    { provider: 'cc', model: 'tencent/hy4-flash' },
    { provider: 'cc' },
  )
  assert.equal(r.status, 'unknown')
  assert.equal(r.reason, 'host-does-not-expose-response-model')
  // 这是能力边界，不是事件——每行都记一条会把审计淹掉。
})

test('T-3：请求侧没有 model → unknown', () => {
  const r = checkModelFingerprint({ provider: 'cc' }, { responseModel: 'x' })
  assert.equal(r.status, 'unknown')
  assert.equal(r.reason, 'no-requested-model')
})

test('T-3：审计条目形状', () => {
  const e = modelMismatchAuditEntry({
    id: 'model-mismatch:s1:5',
    at: '2026-12-04T00:00:00.000Z',
    sessionId: 's1',
    seq: 5,
    requested: { provider: 'cc', model: 'hy4' },
    observed: { provider: 'cc', responseModel: 'glm' },
  })
  assert.equal(e.kind, 'route/model-mismatch')
  assert.equal(e.actor, 'system')
  assert.equal(e.sessionId, 's1')
  assert.equal(e.detail.seq, 5)
  assert.equal(e.detail.requested.model, 'hy4')
  assert.equal(e.detail.observed.responseModel, 'glm')
  assert.match(e.reason, /hy4/)
  assert.match(e.reason, /glm/)
})

/* ── mapping 侧：从事件里取 responseModel ─────────────── */

function messageEvent(source, seq = 1) {
  return {
    seq,
    type: 'assistant/message',
    time: Date.parse('2026-12-04T00:00:00.000Z'),
    data: {
      message: { source },
      usage: { inputTokens: 10, outputTokens: 5 },
    },
  }
}
const SESSION = { header: { id: 's1', cwd: '/tmp/p' } }

test('mapping：有 responseModel 时带出来', () => {
  const r = toLedgerInput(
    messageEvent({ provider: 'cc', model: 'hy4', responseModel: 'glm' }),
    SESSION,
  )
  assert.equal(r.ok, true)
  assert.equal(r.responseModel, 'glm')
})

test('mapping：没有 responseModel 时不写该字段', () => {
  const r = toLedgerInput(messageEvent({ provider: 'cc', model: 'hy4' }), SESSION)
  assert.equal(r.ok, true)
  assert.equal('responseModel' in r, false, '缺省与空字符串都该不落键')
})

test('mapping：responseModel 为空字符串时不写', () => {
  const r = toLedgerInput(messageEvent({ provider: 'cc', model: 'hy4', responseModel: '' }), SESSION)
  assert.equal('responseModel' in r, false)
})

/* ── 接线层：mismatch 时真的写审计 ────────────────────── */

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
    commands: { register: (d) => { defs.push(d); return () => {} }, list: () => defs },
    logger: { info() {}, warn() {}, error() {} },
  }
}

const CFG = {
  dryRun: true,
  flushIntervalMs: 0,
  policy: { enabled: false, lane: 'auto' },
  windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
  // 两条路线都必须给：配置校验要求 `preferred` 与 `recommended` 同时存在
  // （`route-missing` 会让整份配置被拒，插件完全不注册命令）。
  routes: {
    execute: {
      qualityFloor: { attested: true },
      preferred: { provider: 'cc', model: 'hy4' },
      recommended: { provider: 'cc', model: 'glm' },
    },
  },
  defaults: { role: 'execute' },
}

/** 从 `/ledger audit` 的输出里取条目（用真实的命令实现，不另写一套断言）。 */
async function auditEntries(ctx) {
  const cmd = ctx.defs.find((d) => d.name === 'ledger')
  assert.ok(cmd, '/ledger 命令应当注册')
  const out = await cmd.handler({ args: ['audit'], rawInput: 'audit' })
  const text = typeof out === 'string' ? out : (out?.text ?? out?.result?.text ?? JSON.stringify(out))
  return String(text)
}

test('接线：responseModel 与请求不符时写 route/model-mismatch 审计', async () => {
  const ctx = fakeCtx()
  apply(ctx, CFG)
  ctx.emit('session/event', SESSION, messageEvent({ provider: 'cc', model: 'hy4', responseModel: 'glm' }))

  const text = await auditEntries(ctx)
  assert.match(text, /model-mismatch/, '审计里应当出现 model-mismatch')
  assert.match(text, /hy4/)
  assert.match(text, /glm/)
})

test('接线：响应模型一致时**不**写 model-mismatch 审计', async () => {
  const ctx = fakeCtx()
  apply(ctx, CFG)
  ctx.emit('session/event', SESSION, messageEvent({ provider: 'cc', model: 'hy4', responseModel: 'hy4' }))

  const text = await auditEntries(ctx)
  assert.equal(/model-mismatch/.test(text), false, '一致时不该有该审计条目')
})
