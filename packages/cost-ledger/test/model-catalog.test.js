/**
 * 通用模型目录（models.yaml）规范：解析、校验、编译、与运行时配置合并、计价验证。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import {
  compileModelCatalog, parseModelCatalog, mergeCatalogIntoConfig,
} from '../src/domain/model-catalog.js'
import { buildSnapshots, apply, Config } from '../src/index.js'
import { settle } from '../src/ledger/settle.js'

const here = dirname(fileURLToPath(import.meta.url))
const EXAMPLE = join(here, '..', 'models.example.yaml')

const clean = (obj) => JSON.parse(JSON.stringify(obj))

test('模型目录：示例 YAML 可编译为 candidates / preferences / policy / accounts / snapshots', () => {
  const parsed = parseModelCatalog(readFileSync(EXAMPLE, 'utf8'))
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors))
  const v = parsed.value
  assert.deepEqual(v.candidates['acme/large'], { provider: 'acme', model: 'acme-large-v2' })
  assert.deepEqual(v.candidates['acme/mini'], { provider: 'acme', model: 'acme-mini' })
  assert.equal(v.preferences.execute.qualityFloor.attested, true)
  assert.deepEqual(v.preferences.execute.rules, [
    { match: { window: 'offPeak' }, order: ['acme/large', 'acme/mini'] },
    { match: { window: 'peak' }, order: ['acme/mini', 'acme/large'] },
  ])
  assert.equal(v.baseline, 'acme/large')
  assert.deepEqual(v.policy, { mode: 'auto', lock: { execute: 'acme/large' } })
  assert.equal(v.accounts.length, 1)
  assert.equal(v.accounts[0].pools[0].kind, 'subscription')
  assert.equal(v.snapshots.length, 1)
  assert.equal(v.snapshots[0].provider, 'acme')
  assert.equal(v.snapshots[0].rules.length, 5)
})

test('模型目录：基础价 / 峰时覆盖 / 阶梯覆盖 / 倍率 / external 计费口径正确', () => {
  const parsed = parseModelCatalog(readFileSync(EXAMPLE, 'utf8'))
  assert.equal(parsed.ok, true)
  const snap = parsed.value.snapshots[0]
  const price = (usage, ctx = {}) => settle({
    snapshot: snap,
    model: 'acme-large-v2',
    usage,
    ctx: { window: 'offPeak', ...ctx },
    snapshotRef: { provider: 'acme', id: 'v1' },
  })
  const inputOnly = (n) => ({ tokens: { input: n, output: 0 } })

  // 谷段基础价（输入 100k 未达阶梯）：$2 / 1M tokens × 100k = $0.2 = 200,000 micro
  let r = price(inputOnly(100_000))
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.cost.micro, 200_000)
  // 峰段覆盖：$4 / 1M × 100k = 400,000 micro
  r = price(inputOnly(100_000), { window: 'peak' })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.cost.micro, 400_000)
  // 阶梯（≥200001 生效）：谷段 input 覆盖为 4.0 → 1M × 4 = 4,000,000 micro
  r = price(inputOnly(1_000_000))
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.cost.micro, 4_000_000)
  // cacheRead 不受阶梯影响，峰段覆盖为 0.4 → 400,000 micro
  r = price({ tokens: { input: 0, output: 0, cacheRead: 1_000_000 } }, { window: 'peak' })
  assert.equal(r.cost.micro, 400_000)
  // 倍率修饰项 batch × 0.5：100k × $2/1M = $0.2 → $0.1 = 100,000 micro
  r = price({ tokens: { input: 100_000, output: 0 } }, { batch: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.cost.micro, 100_000)
})

test('模型目录：external 按 USD/单位书写，编译为微美元', () => {
  const parsed = parseModelCatalog(readFileSync(EXAMPLE, 'utf8'))
  const snap = parsed.value.snapshots[0]
  const r = settle({
    snapshot: snap,
    model: 'acme-large-v2',
    usage: { tokens: { input: 0, output: 0 }, external: { 'call.search': 2 } },
    ctx: { window: 'offPeak' },
    snapshotRef: { provider: 'acme', id: 'v1' },
  })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.cost.micro, 20_000) // $0.01 × 2 = $0.02
})

test('模型目录：未声明 pricing 的模型仍可作候选，但不会被伪造价格', () => {
  const compiled = compileModelCatalog({
    version: 1,
    models: { 'acme/free': { provider: 'acme', model: 'acme-free' } },
    routing: { roles: { execute: { rules: [{ order: ['acme/free'] }] } } },
  })
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors))
  assert.deepEqual(compiled.value.candidates['acme/free'], { provider: 'acme', model: 'acme-free' })
  assert.deepEqual(compiled.value.snapshots, [])
})

test('模型目录校验：版本、未知字段、模型字段与重复路线', () => {
  let r = compileModelCatalog([])
  assert.equal(r.ok, false)
  assert.match(r.errors.join('\n'), /顶层应为对象/)
  r = compileModelCatalog({ version: 2, models: { a: { provider: 'p', model: 'm' } } })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.startsWith('version:')))
  r = compileModelCatalog({ version: 1, models: { a: { provider: 'p', model: 'm' } }, extra: 1 })
  assert.ok(r.errors.some((e) => e.includes('未知顶层字段')))
  r = compileModelCatalog({ version: 1, models: { a: { provider: '', model: 'm' } } })
  assert.ok(r.errors.some((e) => e.includes('models[a].provider')))
  r = compileModelCatalog({ version: 1, models: { a: { provider: 'p', model: 'm', bogus: 1 } } })
  assert.ok(r.errors.some((e) => e.includes('未知字段')))
  r = compileModelCatalog({
    version: 1,
    models: {
      a: { provider: 'p', model: 'same' },
      b: { provider: 'p', model: 'same' },
    },
  })
  assert.ok(r.errors.some((e) => e.includes('重复使用同一路线')))
})

test('模型目录校验：pricing 字段/币种/单位/窗口/阶梯/外部计量/倍率', () => {
  const base = (pricing) => ({ version: 1, models: { a: { provider: 'p', model: 'm', pricing } } })
  let r = compileModelCatalog(base({ currency: 'EUR', rates: { input: 1 } }))
  assert.ok(r.errors.some((e) => e.includes('currency')))
  r = compileModelCatalog(base({ unit: 'per-token', rates: { input: 1 } }))
  assert.ok(r.errors.some((e) => e.includes('unit')))
  r = compileModelCatalog(base({ rates: { input: -1 } }))
  assert.ok(r.errors.some((e) => e.includes('rates.input')))
  r = compileModelCatalog(base({ rates: { bogus: 1 } }))
  assert.ok(r.errors.some((e) => e.includes('不支持的 token 单价键')))
  r = compileModelCatalog(base({ rates: { input: 1 }, windows: { midnight: { input: 0.5 } } }))
  assert.ok(r.errors.some((e) => e.includes('windows.midnight')))
  r = compileModelCatalog(base({
    rates: { input: 1 },
    tiers: [
      { promptTokensAtLeast: 200, rates: { input: 2 } },
      { promptTokensAtLeast: 100, rates: { input: 3 } },
    ],
  }))
  assert.ok(r.errors.some((e) => e.includes('严格递增')))
  r = compileModelCatalog(base({ rates: { input: 1 }, external: { search: 1 } }))
  assert.ok(r.errors.some((e) => e.includes('external.search')))
  r = compileModelCatalog(base({ rates: { input: 1 }, modifiers: [{ name: 'x', factor: 0 }] }))
  assert.ok(r.errors.some((e) => e.includes('modifiers[0].factor')))
})

test('模型目录校验：routing 引用、qualityFloor、baseline、policy.lock、accounts', () => {
  const models = {
    fast: { provider: 'p', model: 'm1' },
    cheap: { provider: 'p', model: 'm2' },
  }
  let r = compileModelCatalog({
    version: 1, models,
    routing: { roles: { execute: { rules: [{ when: { window: 'midnight' }, order: ['fast'] }] } } },
  })
  assert.ok(r.errors.some((e) => e.includes('when.window')))
  r = compileModelCatalog({
    version: 1, models,
    routing: { roles: { execute: { rules: [{ order: ['fast', 'missing'] }] } } },
  })
  assert.ok(r.errors.some((e) => e.includes('不存在的模型')))
  r = compileModelCatalog({
    version: 1, models,
    routing: { roles: { execute: { rules: [{ order: ['fast', 'cheap'] }] } } },
  })
  assert.ok(r.errors.some((e) => e.includes('qualityFloor.attested')))
  r = compileModelCatalog({
    version: 1, models,
    routing: { baseline: 'missing', roles: { execute: { rules: [{ order: ['fast'] }] } } },
  })
  assert.ok(r.errors.some((e) => e.includes('routing.baseline')))
  r = compileModelCatalog({
    version: 1, models,
    routing: { policy: { mode: 'locked' }, roles: { execute: { rules: [{ order: ['fast'] }] } } },
  })
  assert.ok(r.errors.some((e) => e.includes('routing.policy.lock')))
  r = compileModelCatalog({
    version: 1, models,
    routing: { policy: { mode: 'auto', lock: 'missing' } },
  })
  assert.ok(r.errors.some((e) => e.includes('routing.policy.lock')))
  r = compileModelCatalog({
    version: 1, models,
    accounts: [{ id: 'a', providers: 'p', pools: [{ id: 'x', kind: 'weird', periodEnd: 'not-a-date' }] }],
  })
  assert.ok(r.errors.some((e) => e.includes('accounts[0].providers')))
  assert.ok(r.errors.some((e) => e.includes('accounts[0].pools[0].kind')))
  assert.ok(r.errors.some((e) => e.includes('accounts[0].pools[0].periodEnd')))
})

test('模型目录：YAML 解析失败返回可读错误', () => {
  const r = parseModelCatalog('version: [\n  bad')
  assert.equal(r.ok, false)
  assert.match(r.errors[0], /YAML 解析失败/)
})

test('模型目录：合并配置时显式 profile 配置覆盖目录默认值', () => {
  const compiled = compileModelCatalog({
    version: 1,
    models: {
      fast: { provider: 'p', model: 'm1' },
      cheap: { provider: 'p', model: 'm2' },
    },
    routing: {
      baseline: 'fast',
      roles: {
        execute: { qualityFloor: { attested: true }, rules: [{ order: ['fast', 'cheap'] }] },
      },
      policy: { mode: 'auto', lock: { execute: 'fast' } },
    },
    accounts: [{ id: 'a', providers: ['p'], pools: [] }],
  })
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors))
  const merged = mergeCatalogIntoConfig({
    candidates: { cheap: { provider: 'custom', model: 'm3' } },
    preferences: { execute: { qualityFloor: { attested: true }, rules: [{ order: ['cheap'] }] } },
    baseline: null,
    policy: { mode: 'off', lock: { execute: 'cheap' } },
    accounts: [{ id: 'mine', providers: ['p'], pools: [] }],
  }, compiled.value)
  assert.deepEqual(merged.candidates.fast, { provider: 'p', model: 'm1' })
  assert.deepEqual(merged.candidates.cheap, { provider: 'custom', model: 'm3' })
  assert.deepEqual(merged.preferences.execute.rules, [{ order: ['cheap'] }])
  assert.equal(merged.baseline, 'fast')
  assert.deepEqual(merged.policy, { mode: 'off', lock: { execute: 'cheap' } })
  assert.equal(merged.accounts[0].id, 'mine')
  // 只写 policy.mode 时，lock 仍取目录默认
  const merged2 = mergeCatalogIntoConfig({ policy: { mode: 'locked' } }, compiled.value)
  assert.deepEqual(merged2.policy, { mode: 'locked', lock: { execute: 'fast' } })
})

test('模型目录：显式目录价覆盖 manual / 宿主目录的同模型价格', () => {
  const compiled = compileModelCatalog({
    version: 1,
    models: {
      'acme/mini': {
        provider: 'acme', model: 'acme-mini',
        pricing: { rates: { input: 0.2, output: 0.8 } },
      },
    },
  })
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors))
  const snaps = buildSnapshots({
    _catalogSnapshots: compiled.value.snapshots,
    manual: { providers: { acme: { models: { 'acme-mini': { input: 99 } } } } },
  })
  const acme = snaps.find((s) => s.provider === 'acme')
  assert.ok(acme)
  const rules = acme.rules.filter((r) => r.when?.model?.includes('acme-mini'))
  assert.equal(rules.length, 1)
  assert.equal(rules[0].rates.tokens.input, 0.2)
})

test('apply 默认加载包内自带官方价表（零配置即可计价）', () => {
  const ctx = fakeCtx()
  const r = apply(ctx, { dryRun: true, flushIntervalMs: 0 })
  assert.equal(r.rejected, undefined, JSON.stringify(r.rejected))
  const providers = r.snapshots.map((s) => s.provider)
  for (const p of ['commandcode', 'opencode-go', 'deepseek-account']) {
    assert.ok(providers.includes(p), `缺少包内官方价 provider: ${p}（实际：${providers.join(',')}）`)
  }
})

test('Config Schema 接受 catalogFile 字段', () => {
  const parsed = Config['~standard'].validate({ catalogFile: '/tmp/models.yaml' })
  assert.equal(parsed.issues, undefined)
  assert.equal(parsed.value.catalogFile, '/tmp/models.yaml')
})

function fakeCtx() {
  const listeners = []
  return {
    on(event, fn) { listeners.push({ event, fn }); return () => {} },
    effect() {},
    inject() {},
    emit(event, ...args) { for (const l of [...listeners]) if (l.event === event) l.fn(...args) },
    commands: { register() { return () => {} }, list() { return [] } },
  }
}

test('apply 集成：加载 catalogFile 后按目录路由/计价，空文件或错误目录拒绝对话', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-catalog-'))
  const file = join(dir, 'models.yaml')
  writeFileSync(file, `version: 1
models:
  acme/fast:
    provider: acme
    model: acme-fast
    pricing:
      rates:
        input: 1.0
        output: 2.0
routing:
  roles:
    execute:
      rules:
        - order: [acme/fast]
  policy:
    mode: locked
    lock:
      execute: acme/fast
`, 'utf8')

  const ctx = fakeCtx()
  const plugin = apply(ctx, {
    dryRun: true,
    flushIntervalMs: 0,
    catalogFile: file,
    embeddedPrices: false,
    timeZone: 'UTC',
  })
  assert.equal(plugin.rejected, undefined, JSON.stringify(plugin.rejected))
  assert.equal(plugin.snapshots.length, 1)
  assert.equal(plugin.snapshots[0].provider, 'acme')

  const ev = {
    seq: 1,
    time: 1_796_034_383_983,
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { id: 'm', role: 'assistant', content: [], source: { provider: 'acme', model: 'acme-fast' } },
      stream: [],
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    },
  }
  ctx.emit('session/event', { header: { id: 'session-a' } }, ev)
  await plugin.queue.flush()
  assert.equal(plugin.stats.priced, 1)
  assert.equal(plugin.stats.totalMicro, 1_000_000)

  // 不存在的文件：拒绝配置并写诊断，而不是带病运行
  const diag = join(dir, 'diag.jsonl')
  const bad = apply(fakeCtx(), {
    dryRun: true, flushIntervalMs: 0, catalogFile: join(dir, 'missing.yaml'), diagnostics: diag,
  })
  assert.ok(Array.isArray(bad.rejected) && bad.rejected[0].includes('无法读取'))
  assert.equal(existsSync(diag), true)
  assert.match(readFileSync(diag, 'utf8'), /config-rejected/)

  // 语法/字段错误：拒绝配置
  const badFile = join(dir, 'bad.yaml')
  writeFileSync(badFile, 'version: 1\nmodels: {}\n', 'utf8')
  const bad2 = apply(fakeCtx(), { dryRun: true, flushIntervalMs: 0, catalogFile: badFile })
  assert.ok(Array.isArray(bad2.rejected) && bad2.rejected.join('\n').includes('models'))
  void clean
})
