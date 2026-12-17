/**
 * 插件骨架：入口接线与写入队列。
 *
 * 只测能脱离宿主的部分：
 *   - `apply()` 的接线（订阅、映射、入队）用假的 ctx；
 *   - `createQueue()` 的幂等、批量、失败重试、生命周期。
 *
 * 真实宿主加载与 storage 写入不在本文件范围。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, name, inject, Config } from '../src/index.js'
import { createQueue } from '../src/plugin/queue.js'
import { AuditBucket } from '../src/domain/specs.js'

const SESSION = { header: { id: 'session-a' } }

const messageEvent = (seq = 1, over = {}) => ({
  seq,
  time: 1_796_034_383_983,
  type: 'assistant/message',
  data: {
    turn: 1,
    step: 1,
    message: { id: 'm', role: 'assistant', content: [], source: { provider: 'p', model: 'm1' } },
    stream: [],
    usage: { inputTokens: 100, outputTokens: 20 },
    ...over,
  },
})

/** 最小的假 ctx：只提供 apply 用到的东西。 */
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
    emit(event, ...args) {
      for (const l of [...listeners]) if (l.event === event) l.fn(...args)
    },
    dispose() { for (const d of disposers) { const off = d(); if (typeof off === 'function') off() } },
    get listenerCount() { return listeners.length },
    // 插件声明了 inject: ['commands']，真机里 ctx.commands 由宿主注入；
    // 测试的假 ctx 必须提供同形服务，否则 apply 会像真机那样拒绝执行。
    commands: {
      register(def) { (this.defs ??= []).push(def); return () => {} },
      list() { return this.defs ?? [] },
      defs: [],
    },
  }
}

/* ── 入口契约 ─────────────────────────────────────────── */

test('插件入口导出 name / apply', () => {
  assert.equal(name, '@wenxpro/dsh-cost-ledger')
  assert.equal(typeof apply, 'function')
  assert.ok(Array.isArray(inject))
})

test('enabled: false 时不订阅任何事情', () => {
  const ctx = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.listenerCount, 0)
})

/* ── 配置 schema（真机盲区：此前没有任何测试 import 过 Config）── */

test('Config 接受 windows，并原样带进 merged 配置', () => {
  const windows = {
    tz: 'Asia/Shanghai',
    offPeak: [{ days: ['MO'], from: '22:00', to: '08:00' }],
  }
  const parsed = Config['~standard'].validate({ windows })
  assert.equal(parsed.issues, undefined)
  assert.deepEqual(parsed.value.windows, windows)
})

test('Config 未给 windows 时为空值（判定恒 peak）', () => {
  const parsed = Config['~standard'].validate({})
  // schemastery 对 `default(null)` 不产出键，得到的是 undefined；
  // apply() 里用 `?? null` 统一成 null，两条路径都落到「未配置」分支。
  assert.equal(parsed.value.windows ?? null, null)
})

/* ── 接线 ─────────────────────────────────────────────── */

test('订阅 session/event、agent/turn-stopping、agent/request-error，带 usage 的消息被接受', () => {
  const ctx = fakeCtx()
  const { stats } = apply(ctx, { dryRun: true, flushIntervalMs: 0 })
  // 五个订阅，各管一件事，不是重复订阅：
  //   session/event          → 记账 + 算决策
  //   agent/turn-stopping    → 执行切换
  //   agent/request-error    → 切换失败时冷却目标路线（AC-FUNC-11）
  //   agent/created          → 新会话/新子代理首请求前按偏好选路（ADR-0018）
  //   loader/volatile-update → 宿主提交 policy.mode/lock 热更新（ADR-0018）
  assert.equal(ctx.listenerCount, 5)

  ctx.emit('session/event', SESSION, messageEvent(1))
  ctx.emit('session/event', SESSION, messageEvent(2))
  assert.equal(stats.seen, 2)
  assert.equal(stats.accepted, 2)
  assert.equal(stats.skipped, 0)
})

test('非 assistant/message 被跳过并归类原因', () => {
  const ctx = fakeCtx()
  const { stats } = apply(ctx, { dryRun: true, flushIntervalMs: 0 })

  ctx.emit('session/event', SESSION, { seq: 1, type: 'assistant/attempt', data: {} })
  ctx.emit('session/event', SESSION, { seq: 2, type: 'turn/end', data: {} })
  // 无 usage
  const noUsage = messageEvent(3)
  delete noUsage.data.usage
  ctx.emit('session/event', SESSION, noUsage)

  assert.equal(stats.accepted, 0)
  assert.equal(stats.skipped, 3)
  assert.equal(stats.skipReasons['not-assistant-message'], 2)
  assert.equal(stats.skipReasons['no-usage'], 1)
})

test('重放同一事件不重复入队', () => {
  const ctx = fakeCtx()
  const { queue, stats } = apply(ctx, { dryRun: true, flushIntervalMs: 0 })
  const ev = messageEvent(7)
  ctx.emit('session/event', SESSION, ev)
  ctx.emit('session/event', SESSION, { ...ev })  // 同一 seq，重放

  assert.equal(stats.accepted, 2)      // 映射层接受两次
  assert.equal(queue.stats.pushed, 1)  // 队列层去重一次
  assert.equal(queue.stats.deduped, 1)
})

/* ── AC-DATA-13：溢出经 apply 走到缺口计数 ────────────── */

test('队列溢出被记成 LedgerGap，lostCount 等于丢弃行数', () => {
  const ctx = fakeCtx()
  // dryRun + 不自动 flush：行会一直留在队列里，直到超过 maxPending。
  const { gaps, queue } = apply(ctx, { dryRun: true, flushIntervalMs: 0, batchSize: 1_000, maxPending: 2 })

  for (let i = 1; i <= 5; i += 1) ctx.emit('session/event', SESSION, messageEvent(i))

  assert.equal(queue.stats.dropped, 3, '上限 2，推 5 条应丢 3 条')
  assert.equal(gaps.stats.gaps, 3)
  assert.equal(gaps.stats.lostCount, 3, '缺口总数与实际丢弃数一致')
  assert.equal(gaps.last.kind, 'queue-overflow')
  assert.ok(gaps.last.window.from <= gaps.last.window.to)
})

test('dryRun 下缺口只计数不写 storage（没有 domain 可用）', () => {
  const ctx = fakeCtx()
  const { gaps } = apply(ctx, { dryRun: true, flushIntervalMs: 0, batchSize: 1_000, maxPending: 1 })
  for (let i = 1; i <= 3; i += 1) ctx.emit('session/event', SESSION, messageEvent(i))
  assert.equal(gaps.stats.gaps, 2)
  assert.equal(gaps.stats.writeFailures, 0, '没有 domain 不是写失败')
})

/* ── 队列 ─────────────────────────────────────────────── */

test('队列按 batchSize 自动 flush', async () => {
  const batches = []
  const q = createQueue({
    batchSize: 2,
    flushIntervalMs: 0,
    sink: async (b) => { batches.push(b.length); return { written: b.length } },
  })
  q.push({ key: 'a:1', value: { n: 1 } })
  q.push({ key: 'a:2', value: { n: 2 } })
  await q.flush()
  assert.deepEqual(batches, [2])
  assert.equal(q.stats.written, 2)
})

test('幂等键重复时丢弃并计数', () => {
  const q = createQueue({ batchSize: 10, flushIntervalMs: 0, sink: async (b) => ({ written: b.length }) })
  assert.equal(q.push({ key: 'k', value: {} }), true)
  assert.equal(q.push({ key: 'k', value: {} }), false)
  assert.equal(q.stats.deduped, 1)
})

test('写入失败时整批退回队首，且可重试', async () => {
  let attempt = 0
  const q = createQueue({
    batchSize: 10,
    flushIntervalMs: 0,
    sink: async (b) => {
      attempt += 1
      if (attempt === 1) return { written: 0, error: 'disk-full' }
      return { written: b.length }
    },
  })
  q.push({ key: 'a:1', value: { n: 1 } })
  q.push({ key: 'a:2', value: { n: 2 } })

  const r1 = await q.flush()
  assert.equal(r1.error, 'disk-full')
  assert.equal(q.stats.failedBatches, 1)
  assert.equal(q.size, 2, '失败后行应退回队列')

  const r2 = await q.flush()
  assert.equal(r2.written, 2, '重试成功')
  assert.equal(q.size, 0)
})

test('失败退回后重试不会被去重挡住', async () => {
  let attempt = 0
  const q = createQueue({
    batchSize: 10,
    flushIntervalMs: 0,
    sink: async (b) => {
      attempt += 1
      return attempt === 1 ? { written: 0, error: 'x' } : { written: b.length }
    },
  })
  q.push({ key: 'a:1', value: { n: 1 } })
  await q.flush()            // 失败
  await q.flush()            // 重试
  assert.equal(q.stats.written, 1)
})

test('sink 抛异常时按失败处理，不冒泡', async () => {
  const q = createQueue({
    batchSize: 10,
    flushIntervalMs: 0,
    sink: async () => { throw new Error('boom') },
  })
  q.push({ key: 'a:1', value: {} })
  const r = await q.flush()
  assert.match(r.error, /boom/)
  assert.equal(q.stats.failedBatches, 1)
})

test('并发 flush 复用同一个 Promise，不产生两批', async () => {
  let calls = 0
  const q = createQueue({
    batchSize: 100,
    flushIntervalMs: 0,
    sink: async (b) => { calls += 1; await new Promise((r) => setTimeout(r, 5)); return { written: b.length } },
  })
  q.push({ key: 'a:1', value: {} })
  const [x, y] = await Promise.all([q.flush(), q.flush()])
  assert.equal(calls, 1)
  assert.equal(x.written, 1)
  assert.equal(y.written, 1)
})

test('close 会 flush 剩余行并停止定时器', async () => {
  const q = createQueue({ batchSize: 100, flushIntervalMs: 10_000, sink: async (b) => ({ written: b.length }) })
  q.push({ key: 'a:1', value: {} })
  await q.close()
  assert.equal(q.stats.written, 1)
  assert.equal(q.push({ key: 'a:2', value: {} }), false, '关闭后不再接受')
})

test('空队列 flush 立即返回', async () => {
  const q = createQueue({ batchSize: 10, flushIntervalMs: 0, sink: async () => ({ written: 0 }) })
  assert.deepEqual(await q.flush(), { written: 0 })
})

/* ── 生命周期 ─────────────────────────────────────────── */

test('dispose 时移除订阅并 flush', async () => {
  const ctx = fakeCtx()
  apply(ctx, { dryRun: true, flushIntervalMs: 0 })
  ctx.emit('session/event', SESSION, messageEvent(1))
  ctx.dispose()
  assert.equal(ctx.listenerCount, 0, '订阅应被移除')
})

test('dryRun 不调用 storage，但记录 flushed', async () => {
  const ctx = fakeCtx()
  const { queue, stats } = apply(ctx, { dryRun: true, batchSize: 1, flushIntervalMs: 0 })
  ctx.emit('session/event', SESSION, messageEvent(1))
  await queue.flush()
  assert.equal(queue.stats.written, 1)
  assert.equal(stats.failed, 0)
})

/* ── 真写入路径（假 storage）───────────────────────────── */

/** 带 storage.domain.open 的假 ctx。按表名分发，buckets 与 audit 各自独立。 */
function fakeCtxWithStorage({ openFails = false } = {}) {
  const base = fakeCtx()
  const tables = new Map()
  const tableOf = (name) => {
    if (!tables.has(name)) tables.set(name, new Map())
    return tables.get(name)
  }
  let opened = 0
  let closed = 0
  // 服务名是 `ctx.storageDomain`（DomainFacility 直接挂在 ctx 上），
  // 不是 `ctx.storage.domain` —— 真机实测，见 M1-backfill-cli 的证据。
  base.storageDomain = {
    async open(spec) {
      if (openFails) throw new Error('backend-not-found')
      opened += 1
      return {
        name: spec.name,
        table(name) {
          const store = tableOf(name)
          return { get: (k) => store.get(k), put: async (k, v) => { store.set(k, v) } }
        },
        async close() { closed += 1 },
      }
    },
  }
  base._store = tableOf('buckets')
  base._audit = tableOf('audit')
  base._counts = () => ({ opened, closed })
  return base
}

/** 等微任务队列清空，让 open() 的 Promise 链跑完。 */
const tick = () => new Promise((r) => setTimeout(r, 0))

test('dryRun: false 时打开 ledger domain 并真写入', async () => {
  const ctx = fakeCtxWithStorage()
  const { queue } = apply(ctx, { dryRun: false, batchSize: 10, flushIntervalMs: 0 })
  await tick()                                   // 等 open 完成
  assert.equal(ctx._counts().opened, 1)

  ctx.emit('session/event', SESSION, messageEvent(1))
  await queue.flush()

  assert.equal(queue.stats.written, 1)
  const bucket = ctx._store.get('2026113010')    // messageEvent 的 time
  assert.ok(bucket, '应写入对应小时桶')
  assert.equal(bucket.entries.length, 1)
  assert.equal(bucket.entries[0].route.model, 'm1')
})

test('domain 未打开时 flush 带明确错误，不静默丢行', async () => {
  const ctx = fakeCtxWithStorage({ openFails: true })
  const { queue } = apply(ctx, { dryRun: false, batchSize: 10, flushIntervalMs: 0 })
  await tick()

  ctx.emit('session/event', SESSION, messageEvent(1))
  const r = await queue.flush()
  assert.match(r.error, /ledger-domain-open-failed/)
  assert.equal(queue.size, 1, '行应退回队列等待重试')
})

test('dispose 时先 flush 队列、再关 domain（顺序不能反）', async () => {
  const ctx = fakeCtxWithStorage()
  const { queue } = apply(ctx, { dryRun: false, batchSize: 10, flushIntervalMs: 0 })
  await tick()

  ctx.emit('session/event', SESSION, messageEvent(1))
  ctx.dispose()
  // 关闭是异步的：先 flush，再 close domain。反过来的话最后一批行会撞上
  // 已关闭的单元，被当成写失败丢掉（真机实测过一次）。
  await queue.close()
  await tick()

  assert.equal(ctx._counts().closed, 1)
  assert.equal(queue.size, 0, '关闭前应已把行刷出去')
  assert.equal(queue.stats.written, 1)
})

/* ── AC-DATA-13：缺口落到 audit 表（真写入路径）───────── */

test('队列溢出在真写入模式下把 LedgerGap 写进 audit 月桶', async () => {
  const ctx = fakeCtxWithStorage()
  const { gaps } = apply(ctx, {
    dryRun: false, batchSize: 1_000, flushIntervalMs: 0, maxPending: 1,
  })
  await tick()   // 等 domain 打开

  for (let i = 1; i <= 3; i += 1) ctx.emit('session/event', SESSION, messageEvent(i))
  await tick()   // 等缺口写入的 Promise

  assert.equal(gaps.stats.gaps, 2, '上限 1，推 3 条应丢 2 条')
  const months = [...ctx._audit.keys()]
  assert.equal(months.length, 1, '同一月的缺口进同一个桶')
  const bucket = ctx._audit.get(months[0])
  assert.equal(bucket.entries.length, 2)
  for (const e of bucket.entries) {
    assert.equal(e.kind, 'ledger-gap')
    assert.equal(e.reason, 'queue-overflow')
    assert.equal(e.detail.gap.lostCount, 1)
  }
  assert.doesNotThrow(() => AuditBucket.parse(bucket))
})

test('关闭时最后一次 flush 仍失败 → 残留行记成 write-failed 缺口', async () => {
  // 用一开始就写不进去的 storage：`bucketSink` 会被缓存，
  // 中途替换 domain 不会生效（这正是它 `??=` 的语义）。
  const ctx = fakeCtx()
  ctx.storageDomain = {
    async open() {
      return {
        name: 'cost_ledger',
        table: () => ({ get: () => undefined, put: async () => { throw new Error('disk full') } }),
        async close() {},
      }
    },
  }
  const { queue, gaps } = apply(ctx, { dryRun: false, batchSize: 1_000, flushIntervalMs: 0 })
  await tick()

  ctx.emit('session/event', SESSION, messageEvent(1))
  const r = await queue.flush()      // 失败，行退回队列
  assert.match(r.error, /disk full/)
  assert.equal(gaps.stats.gaps, 0, '重试期间不算缺口')

  await queue.close()               // 关闭，仍失败
  const lost = queue.abandoned()
  assert.equal(lost.length, 1)
  gaps.onAbandoned(lost)
  assert.equal(gaps.stats.gaps, 1)
  assert.equal(gaps.stats.lostCount, 1)
  assert.equal(gaps.last.kind, 'write-failed')
})

/* ── 队列容量上限与幂等关闭（ADR-0013 评审发现）────── */

test('超过 maxPending 时丢最旧并计数', () => {
  const q = createQueue({
    batchSize: 1000, flushIntervalMs: 0, maxPending: 3,
    sink: async (b) => ({ written: b.length }),
  })
  for (let i = 1; i <= 5; i += 1) q.push({ key: `a:${i}`, value: { n: i } })
  assert.equal(q.size, 3, '不应无界增长')
  assert.equal(q.stats.dropped, 2)
  assert.equal(q.stats.pushed, 5)
})

test('丢弃的行会清除去重键，允许重新入队', () => {
  const q = createQueue({
    batchSize: 1000, flushIntervalMs: 0, maxPending: 2,
    sink: async (b) => ({ written: b.length }),
  })
  q.push({ key: 'a:1', value: {} })
  q.push({ key: 'a:2', value: {} })
  q.push({ key: 'a:3', value: {} })   // 挤掉 a:1
  assert.equal(q.push({ key: 'a:1', value: {} }), true, '被丢弃的键应可重新入队')
})

test('onOverflow 回调提供被丢弃的行', () => {
  const dropped = []
  const q = createQueue({
    batchSize: 1000, flushIntervalMs: 0, maxPending: 1,
    onOverflow: (e) => dropped.push(e.dropped),
    sink: async (b) => ({ written: b.length }),
  })
  q.push({ key: 'a:1', value: { n: 1 } })
  q.push({ key: 'a:2', value: { n: 2 } })
  assert.deepEqual(dropped, [{ n: 1 }])
})

test('close 幂等，重复调用共用同一个 Promise', async () => {
  const q = createQueue({
    batchSize: 100, flushIntervalMs: 10_000,
    sink: async (b) => ({ written: b.length }),
  })
  q.push({ key: 'a:1', value: {} })
  const [r1, r2] = await Promise.all([q.close(), q.close()])
  assert.equal(r1.written, 1)
  assert.equal(r2.written, 1)
})

test('close 之后定时器不再触发写入', async () => {
  let calls = 0
  const q = createQueue({
    batchSize: 100, flushIntervalMs: 5,
    sink: async (b) => { calls += 1; return { written: b.length } },
  })
  await q.close()
  const before = calls
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(calls, before, '关闭后不应再有定时 flush')
})
