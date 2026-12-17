/**
 * 切换模型时保留 `reasoningEffort`。
 *
 * 真机问题（M2-peak-switch-live §5）：宿主 `select()` 是整体替换，插件只传
 * `{provider, model}` 会把部署里的 `max` 清空。修复不只是把 effort 原样带上：
 * 目标模型未必支持该档位（hy4-flash 只声明 high），所以先查宿主
 * `llm.resolveModelInfo()` 的 `reasoning.efforts` 再映射。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { pickReasoningEffort } from '../src/domain/effort.js'
import { apply } from '../src/index.js'

/* ── 纯映射 ─────────────────────────────────────────────── */

const efforts = (...ids) => ({ efforts: ids.map((id) => ({ id, name: id })) })

test('effort：目标支持当前档位 → 原样保留', () => {
  assert.equal(pickReasoningEffort('max', efforts('low', 'high', 'max')), 'max')
  assert.equal(pickReasoningEffort('medium', efforts('low', 'medium', 'high')), 'medium')
})

test('effort：目标不支持当前档位 → 取不超过当前档位的最高档（max → high）', () => {
  assert.equal(pickReasoningEffort('max', efforts('off', 'high')), 'high')
  assert.equal(pickReasoningEffort('xhigh', efforts('low', 'medium', 'high', 'max')), 'high')
})

test('effort：当前在思考档时不把 off 当降档候选', () => {
  assert.equal(pickReasoningEffort('max', efforts('off', 'high')), 'high')
  assert.equal(pickReasoningEffort('low', efforts('off', 'high')), 'high')
})

test('effort：目标声明的 defaultEffort 优先于按档位夹取', () => {
  assert.equal(pickReasoningEffort('max', { ...efforts('low', 'high'), defaultEffort: 'low' }), 'low')
})

test('effort：目标没有 reasoning 能力 / 当前没有 effort → 不带该字段', () => {
  assert.equal(pickReasoningEffort('max', undefined), undefined)
  assert.equal(pickReasoningEffort('max', {}), undefined)
  assert.equal(pickReasoningEffort('max', { efforts: [] }), undefined)
  assert.equal(pickReasoningEffort(undefined, efforts('low', 'high')), undefined)
  assert.equal(pickReasoningEffort('', efforts('low', 'high')), undefined)
})

/* ── 接线：select() 收到的 selection / 诊断 ─────────────── */

function fakeCtx({ llm } = {}) {
  const listeners = []
  return {
    on(event, fn) { listeners.push({ event, fn }); return () => {} },
    effect() {},
    inject(names, cb) {
      if (llm !== undefined && names.includes('llm')) cb({ llm })
    },
    logger: { info() {}, warn() {}, error() {} },
    commands: { register() { return () => {} } },
    emit(event, ...args) { for (const l of [...listeners]) if (l.event === event) l.fn(...args) },
    async emitAsync(event, ...args) { for (const l of [...listeners]) if (l.event === event) await l.fn(...args) },
  }
}

function cfg(diag) {
  return {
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
  }
}

async function switchWith({ llm, currentEffort = 'max', turn = 1 } = {}) {
  const diag = join(tmpdir(), `dsh-effort-${Date.now()}-${Math.random()}.jsonl`)
  const ctx = fakeCtx({ llm })
  apply(ctx, cfg(diag))
  const session = { header: { id: 's-effort' } }
  ctx.emit('session/event', session, {
    seq: 1, type: 'assistant/message', time: Date.now(),
    data: {
      message: { source: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' } },
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  })
  const calls = []
  const agent = {
    session,
    model: {
      current: () => ({
        provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash',
        ...(currentEffort == null ? {} : { reasoningEffort: currentEffort }),
      }),
      select: (selection) => calls.push(selection),
    },
  }
  await ctx.emitAsync('agent/turn-stopping', { agent, turn })
  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }
  return { calls, sw: lines.find((l) => l.kind === 'route-switch'), lines }
}

test('接线：max 遇到只支持 high 的目标 → select 带 high，诊断记 clamped', async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: efforts('high') }) }
  const { calls, sw } = await switchWith({ llm })
  assert.deepEqual(calls[0], { provider: 'commandcode', model: 'tencent/hy4-flash', reasoningEffort: 'high' })
  assert.deepEqual(sw.reasoningEffort, { from: 'max', to: 'high', kind: 'clamped' })
})

test('接线：目标支持原档位 → 原样保留，诊断记 kept', async () => {
  const llm = { resolveModelInfo: async () => ({ reasoning: efforts('low', 'high', 'max') }) }
  const { calls, sw } = await switchWith({ llm })
  assert.equal(calls[0].reasoningEffort, 'max')
  assert.deepEqual(sw.reasoningEffort, { from: 'max', to: 'max', kind: 'kept' })
})

test('接线：目标非 reasoning 模型 → 不带 effort，诊断记 dropped', async () => {
  const llm = { resolveModelInfo: async () => ({}) }
  const { calls, sw } = await switchWith({ llm })
  assert.equal('reasoningEffort' in calls[0], false)
  assert.deepEqual(sw.reasoningEffort, { from: 'max', to: null, kind: 'dropped' })
})

test('接线：没有 llm 服务或 resolveModelInfo 抛错 → 回退为不传，切换本身照常执行', async () => {
  const noService = await switchWith({})
  assert.deepEqual(noService.calls[0], { provider: 'commandcode', model: 'tencent/hy4-flash' })
  assert.deepEqual(noService.sw.reasoningEffort, { from: 'max', to: null, kind: 'unavailable' })

  const failing = await switchWith({ llm: { resolveModelInfo: async () => { throw new Error('boom') } } })
  assert.deepEqual(failing.calls[0], { provider: 'commandcode', model: 'tencent/hy4-flash' })
  assert.deepEqual(failing.sw.reasoningEffort, { from: 'max', to: null, kind: 'unresolved' })
})

test('接线：当前没有 effort → 不查询、不带字段、诊断不写 effort', async () => {
  let queried = 0
  const llm = { resolveModelInfo: async () => { queried += 1; return { reasoning: efforts('high') } } }
  const { calls, sw } = await switchWith({ llm, currentEffort: null })
  assert.deepEqual(calls[0], { provider: 'commandcode', model: 'tencent/hy4-flash' })
  assert.equal('reasoningEffort' in sw, false)
  assert.equal(queried, 0)
})
