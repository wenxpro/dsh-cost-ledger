/**
 * AC-OPS-03：卸载后无残留定时器、下一轮回到部署默认模型。
 *
 * 判据是「真机观测（句柄/日志）」。可自动化的部分是**句柄**：
 * 用假的 `setInterval` / `clearInterval` 记录创建与清理是否配对，
 * 并检查 `ctx.effect` 的 disposer 是否全部被调用。
 *
 * 「下一轮回到部署默认模型」在 M1 只读阶段**天然成立**：插件从不调用
 * `saveSelection()`（03 §1 红线），所以卸载后宿主本来就没有可残留的选择。
 * 测试用静态扫描证明这一点，而不是假装能观测。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const SRC = join(here, '..', 'src')

/** 安装可观测的定时器桩，返回恢复函数与计数。 */
function instrumentTimers() {
  const realSet = globalThis.setInterval
  const realClear = globalThis.clearInterval
  const live = new Set()
  const counts = { created: 0, cleared: 0 }

  globalThis.setInterval = (fn, ms, ...rest) => {
    const id = realSet(fn, ms, ...rest)
    counts.created += 1
    live.add(id)
    return id
  }
  globalThis.clearInterval = (id) => {
    counts.cleared += 1
    live.delete(id)
    return realClear(id)
  }

  return {
    counts,
    live,
    restore() {
      globalThis.setInterval = realSet
      globalThis.clearInterval = realClear
    },
  }
}

const fakeCtx = () => {
  const disposers = []
  const listeners = []
  return {
    on: (e, f) => { listeners.push(f); return () => {} },
    effect: (f) => { disposers.push(f) },
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register: () => () => {} },
    storageDomain: {
      open: async () => ({
        table: () => ({ get: () => undefined, put: async () => {} }),
        close: async () => {},
      }),
    },
    _disposers: disposers,
    _listeners: listeners,
    dispose() {
      // cordis 按注册顺序执行，这里照做（不是 reverse）。
      for (const d of disposers) { const off = d(); if (typeof off === 'function') off() }
    },
  }
}

/* ── 定时器 ───────────────────────────────────────────── */

test('dispose 后零存活定时器（队列 flush + 封存都清）', async () => {
  const t = instrumentTimers()
  try {
    const ctx = fakeCtx()
    const { queue } = apply(ctx, { dryRun: false, flushIntervalMs: 5_000, sealIntervalMs: 60_000 })

    assert.equal(t.counts.created, 2, '应有 2 个定时器：队列 flush、封存检查')
    assert.equal(t.live.size, 2)

    ctx.dispose()
    await queue.close()
    await new Promise((r) => setTimeout(r, 50))

    assert.equal(t.live.size, 0, '没有任何定时器残留')
  } finally {
    t.restore()
  }
})

test('flushIntervalMs: 0 时不创建队列定时器', () => {
  const t = instrumentTimers()
  try {
    const ctx = fakeCtx()
    apply(ctx, { dryRun: true, flushIntervalMs: 0, sealIntervalMs: 0 })
    assert.equal(t.counts.created, 0, '两个间隔都为 0 就不该有定时器')
  } finally {
    t.restore()
  }
})

test('只开封存时也只有一个定时器，且卸载清理', async () => {
  const t = instrumentTimers()
  try {
    const ctx = fakeCtx()
    const { queue } = apply(ctx, { dryRun: true, flushIntervalMs: 0, sealIntervalMs: 60_000 })
    assert.equal(t.counts.created, 1)
    ctx.dispose()
    await queue.close()
    assert.equal(t.live.size, 0)
  } finally {
    t.restore()
  }
})

test('重复 dispose 不抛错（disposer 幂等）', async () => {
  const t = instrumentTimers()
  try {
    const ctx = fakeCtx()
    const { queue } = apply(ctx, { dryRun: false, flushIntervalMs: 5_000 })
    ctx.dispose()
    await queue.close()
    assert.doesNotThrow(() => ctx.dispose())
    assert.equal(t.live.size, 0)
  } finally {
    t.restore()
  }
})

test('dispose 时 domain 被关闭', async () => {
  const t = instrumentTimers()
  try {
    let closed = 0
    const ctx = fakeCtx()
    ctx.storageDomain = {
      open: async () => ({
        table: () => ({ get: () => undefined, put: async () => {} }),
        async close() { closed += 1 },
      }),
    }
    const { queue } = apply(ctx, { dryRun: false, flushIntervalMs: 0 })
    await new Promise((r) => setTimeout(r, 0))

    ctx.dispose()
    await queue.close()
    await new Promise((r) => setTimeout(r, 50))

    assert.equal(closed, 1, 'domain 应被关闭一次')
  } finally {
    t.restore()
  }
})

/* ── effect 全部登记 ──────────────────────────────────── */

test('每个 effect 都在 dispose 时被调用（不遗漏清理）', async () => {
  const t = instrumentTimers()
  try {
    const ctx = fakeCtx()
    const { queue } = apply(ctx, {
      dryRun: false, flushIntervalMs: 5_000, sealIntervalMs: 60_000,
    })
    await new Promise((r) => setTimeout(r, 0))

    let called = 0
    const wrapped = ctx._disposers.map((d) => () => { called += 1; return d() })
    ctx._disposers.length = 0
    ctx._disposers.push(...wrapped)

    ctx.dispose()
    await queue.close()
    assert.equal(called, wrapped.length)
  } finally {
    t.restore()
  }
})

/* ── 「下一轮回到部署默认模型」───────────────────────── */

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (name.endsWith('.js')) out.push(p)
  }
  return out
}

test('插件从不调用 saveSelection()——所以卸载后没有可残留的选择', () => {
  for (const f of walk(SRC)) {
    const text = readFileSync(f, 'utf8')
    assert.equal(
      /saveSelection\s*\(/.test(text), false,
      `${f}: 调用了 saveSelection()，违反 03 §1 红线（会写用户配置）`,
    )
  }
})

test('插件不写任何 model/selection 事件', () => {
  for (const f of walk(SRC)) {
    const text = readFileSync(f, 'utf8')
    // 允许读 `model/selection` 做兼容判断，但不得 emit / append。
    assert.equal(/emit\s*\(\s*['"]model\/selection/.test(text), false, `${f}: emit model/selection`)
    assert.equal(/append\w*\(\s*['"]model\/selection/.test(text), false, `${f}: append model/selection`)
  }
})

test('卸载后命令 disposer 被调用（/ledger 不再可派发）', async () => {
  const t = instrumentTimers()
  try {
    const offs = []
    const ctx = fakeCtx()
    ctx.commands = { register: () => { const off = () => offs.push(1); return off } }
    const { queue } = apply(ctx, { dryRun: true, flushIntervalMs: 0 })
    assert.ok(offs.length === 0, 'dispose 前不该注销')

    ctx.dispose()
    await queue.close()
    assert.equal(offs.length, 1, '命令 disposer 应被调用一次')
  } finally {
    t.restore()
  }
})
