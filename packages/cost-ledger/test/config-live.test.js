/**
 * ADR-0018：宿主 live Config 接缝（policy.mode/lock volatile）与热更新校验。
 *
 * 覆盖：
 *   1. Config schema 暴露 volatile 字段并拒绝跨字段非法策略（保存前校验）；
 *   2. apply 接受宿主预校验后的 Volatile 配置，`loader/volatile-update`
 *      后只替换归一化策略（不重启），面板/选路读到新值；
 *   3. 非法热更新保留上一份有效策略并落诊断；
 *   4. 策略变化写 `config-change` 审计。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config, apply } from '../src/index.js'

const WRITE = Symbol.for('cosmokit.volatile.write')

const CANDIDATES = {
  'ds-flash': { provider: 'cc', model: 'deepseek-v4.1-flash' },
  'hy4-flash': { provider: 'cc', model: 'tencent/hy4-flash' },
}
const BASE_CONFIG = {
  dryRun: true,
  flushIntervalMs: 0,
  policy: { mode: 'auto' },
  windows: {
    tz: 'UTC',
    offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }],
  },
  candidates: CANDIDATES,
  preferences: {
    execute: {
      qualityFloor: { attested: true },
      rules: [{ order: ['ds-flash', 'hy4-flash'] }],
    },
  },
  defaults: { role: 'execute' },
}

function fakeCtx() {
  const listeners = []
  const commands = []
  return {
    on(event, fn) {
      listeners.push({ event, fn })
      return () => {
        const i = listeners.findIndex((l) => l.fn === fn)
        if (i >= 0) listeners.splice(i, 1)
      }
    },
    effect() {},
    inject() {},
    logger: { info() {}, warn() {}, error() {} },
    commands: {
      register(def) { commands.push(def); return () => {} },
    },
    emit(event, ...args) {
      for (const l of [...listeners]) if (l.event === event) l.fn(...args)
    },
    commandsList: commands,
    listenerCount() { return listeners.length },
  }
}

test('Config：policy.mode/lock 为 volatile；结构/跨字段非法值在保存前被拒', () => {
  const schema = Config.toJSON()
  const root = Object.values(schema.refs).find((node) => node.type === 'object' && node.dict?.policy)
  const policyRef = root?.dict?.policy
  const policyNode = schema.refs[policyRef]
  assert.equal(policyNode?.meta?.volatile, undefined, 'policy 本身不是整块 volatile')
  assert.equal(schema.refs[policyNode.dict.mode]?.meta?.volatile, true)
  assert.equal(schema.refs[policyNode.dict.lock]?.meta?.volatile, true)

  // 旧字段（enabled/lane）与未声明的 switchOnSteering 仍被保留，不因 schema 改写丢失。
  const legacy = Config['~standard'].validate({
    policy: { enabled: true, lane: 'auto', switchOnSteering: true },
  })
  assert.equal(legacy.issues, undefined)
  assert.equal(legacy.value.policy.enabled, true)
  assert.equal(legacy.value.policy.lane, 'auto')
  assert.equal(legacy.value.policy.switchOnSteering, true)
  assert.equal(legacy.value.policy.mode.get(), undefined)

  const missingLock = Config['~standard'].validate({ ...BASE_CONFIG, policy: { mode: 'locked' } })
  assert.deepEqual(missingLock.issues?.map((i) => i.message), ['policy.lock:missing'])

  const unknownLock = Config['~standard'].validate({ ...BASE_CONFIG, policy: { mode: 'locked', lock: 'nope' } })
  assert.deepEqual(unknownLock.issues?.map((i) => i.message), ['policy.lock:unknown-candidate:nope'])

  const badMode = Config['~standard'].validate({ ...BASE_CONFIG, policy: { mode: 'manual' } })
  assert.equal(badMode.issues?.length, 1)
  assert.match(badMode.issues[0].message, /policy\.mode/)

  const conflict = Config['~standard'].validate({
    ...BASE_CONFIG,
    policy: { mode: undefined, lane: 'preferred' },
  })
  assert.deepEqual(conflict.issues?.map((i) => i.message), ['policy.mode:required'])
})

test('live：loader/volatile-update 更新 mode/lock 后热切换，写 config-change 审计', async () => {
  const diag = join(tmpdir(), `dsh-config-live-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`)
  try { unlinkSync(diag) } catch { /* 首次没有 */ }
  const cfg = { ...BASE_CONFIG, diagnostics: diag }
  const validated = Config['~standard'].validate(cfg)
  assert.equal(validated.issues, undefined, JSON.stringify(validated.issues))
  const ctx = fakeCtx()
  apply(ctx, validated.value)

  const panel = async () => JSON.parse((await ctx.commandsList[0].handler({
    rawInput: '--json', attachments: [], signal: AbortSignal.abort(),
  })).text)
  const before = await panel()
  assert.equal(before.strategy.mode, 'auto')
  assert.equal(before.strategy.configSource, 'preferences')
  assert.equal(before.strategy.roles[0].baseline, 'ds-flash')

  // 模拟宿主 Loader._commitVolatile：写入引用值后发出事件。
  validated.value.policy.mode[WRITE]('locked')
  validated.value.policy.lock[WRITE]({ execute: 'hy4-flash' })
  ctx.emit('loader/volatile-update', [['policy', 'mode'], ['policy', 'lock']])

  const after = await panel()
  assert.equal(after.strategy.mode, 'locked')
  assert.deepEqual(after.strategy.lock, { execute: 'hy4-flash' })
  assert.equal(after.strategy.roles[0].lockId, 'hy4-flash')
  assert.match(after.strategy.head, /锁定 hy4-flash/)

  const audit = await ctx.commandsList[0].handler({
    rawInput: 'audit 5', attachments: [], signal: AbortSignal.abort(),
  })
  assert.match(audit.text, /config-change\s+policy/, audit.text)

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(lines.some((l) => l.kind === 'config-change' && l.mode === 'locked'))
  try { unlinkSync(diag) } catch { /* 清理 */ }
})

test('live：非法热更新保留上一份有效策略并写 config-rejected 诊断', async () => {
  const diag = join(tmpdir(), `dsh-config-reject-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`)
  try { unlinkSync(diag) } catch { /* 首次没有 */ }
  const cfg = { ...BASE_CONFIG, diagnostics: diag }
  const validated = Config['~standard'].validate(cfg)
  const ctx = fakeCtx()
  apply(ctx, validated.value)

  validated.value.policy.mode[WRITE]('locked')
  validated.value.policy.lock[WRITE]({ execute: 'unknown' })
  ctx.emit('loader/volatile-update', [['policy', 'lock']])

  const panel = JSON.parse((await ctx.commandsList[0].handler({
    rawInput: '--json', attachments: [], signal: AbortSignal.abort(),
  })).text)
  assert.equal(panel.strategy.mode, 'auto', '非法更新不应替换有效策略')
  assert.equal(panel.strategy.lock, null)

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(lines.some((l) => l.kind === 'config-rejected' && l.stage === 'live'))
  assert.ok(!lines.some((l) => l.kind === 'config-change'))
  try { unlinkSync(diag) } catch { /* 清理 */ }
})
