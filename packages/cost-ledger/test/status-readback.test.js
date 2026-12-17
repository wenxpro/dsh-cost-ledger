/**
 * `statusInput` 的读侧集成测试。
 *
 * 核心断言方式是**只往 storage 写、不发任何 `session/event`**：这样内存里的
 * `stats` / `recentRows` 必然是空的。如果 `/ledger status` 还能报出行数和金额，
 * 就证明它读的确实是 storage——读内存的话只能报 0。
 *
 * 这条路径此前**零覆盖**：16 个测试文件会跑 `apply()`，但没有一个通过它读
 * status（`commands.test.js` 传的是桩 `getStatus: () => 'STATUS'`）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'
import { hourKey } from '../src/ledger/write.js'
import { localDateOf } from '../src/domain/switch.js'
import { PANEL_CONTRACT } from '../src/plugin/commands.js'

const DEEPSEEK = { tokens: { input: 0.3, output: 1.2, cacheRead: 0.006 } }

/** 一条已落盘的账本行。 */
function ledgerRow({ sessionId, seq, ts, micro, route, effective, tokens, shadowMicro, window }) {
  return {
    sessionId, seq, ts, localDate: ts.slice(0, 10),
    role: 'execute', lane: 'preferred', window: window ?? 'offPeak',
    route: route ?? { provider: 'deepseek-account', model: 'deepseek-flash' },
    accountId: null, poolId: null, poolState: null,
    usage: { tokens: tokens ?? { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } },
    pricing: { snapshotRef: null, ruleId: 'r', rates: null, modifiers: [], effective: effective ?? DEEPSEEK },
    cost: { unit: 'usd', micro, asUsdMicro: micro },
    shadowCost: shadowMicro == null ? null : { unit: 'usd', micro: shadowMicro, asUsdMicro: shadowMicro },
    source: 'live',
  }
}

/** 假 ctx。`withKeys: false` 模拟表不支持列举的降级环境。 */
function makeCtx({ withKeys = true, buckets = new Map(), audit = new Map(), deferPut = false } = {}) {
  const listeners = []
  const commandDefs = []
  const table = (name) => {
    const store = name === 'buckets' ? buckets : audit
    return {
      get: (k) => store.get(k),
      // `deferPut` 模拟真机「put 真异步、写入在下一个宏任务才落位」。
      //
      // **必须这么写，否则并发丢条目测不出来**：`async (k,v) => { store.set(k,v) }`
      // 的函数体在没有 await 时**同步执行**，第一个 appendAudit 的写入立刻生效，
      // 第二个的 get 就「碰巧」读到它——回退串行链后测试仍然全绿。
      put: deferPut
        ? async (k, v) => { await new Promise((r) => setTimeout(r, 0)); store.set(k, v) }
        : async (k, v) => { store.set(k, v) },
      ...(withKeys ? { keys: () => [...store.keys()] } : {}),
    }
  }
  const ctx = {
    on: (e, f) => { listeners.push({ e, f }); return () => {} },
    effect: () => {},
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register: (d) => { commandDefs.push(d); return () => {} } },
    storageDomain: { open: async () => ({ table, close: async () => {} }) },
  }
  return { ctx, listeners, commandDefs, buckets, audit }
}

/** 跑 `/ledger --json`（面板结构化数据）。等一个宏任务让 domain 落位。 */
async function panelOf({ commandDefs }) {
  await new Promise((r) => setTimeout(r, 0))
  const def = commandDefs[0]
  const r = await def.handler({
    rawInput: '--json', attachments: [], signal: AbortSignal.abort(),
  })
  return JSON.parse(r.text)
}

const group = (data, id) => (data.details ?? []).find((g) => g.id === id)
const panelRow = (data, groupId, key) => group(data, groupId)?.rows?.find((r) => r.key === key) ?? null
const groupText = (data, groupId) => (group(data, groupId)?.rows ?? []).map((r) => `${r.key}=${r.value}`).join('\n')

/** 往 storage 的小时桶里塞行。 */
function seed(buckets, rows) {
  for (const row of rows) {
    const key = hourKey(new Date(row.ts))
    const bucket = buckets.get(key) ?? { hour: key, sealed: false, entries: [] }
    bucket.entries.push(row)
    buckets.set(key, bucket)
  }
}

const BASE_CFG = {
  flushIntervalMs: 0, batchSize: 1000,
  timeZone: 'UTC',
  policy: { enabled: false, lane: 'auto' },
}


test('statusInput 从 storage 读回今日行——不发任何事件', async () => {
  const now = new Date()
  const buckets = new Map()
  seed(buckets, [
    ledgerRow({ sessionId: 's1', seq: 1, ts: now.toISOString(), micro: 1_234_567 }),
    ledgerRow({ sessionId: 's1', seq: 2, ts: now.toISOString(), micro: 765_433 }),
  ])
  const h = makeCtx({ buckets })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })
  const data = await panelOf(h)

  // 内存里 stats/recentRows 都是空的——能报出来只可能来自 storage。
  assert.equal(panelRow(data, 'ledger', '今日行数').value, '2（可计价 2，覆盖 100.0%）')
  assert.equal(panelRow(data, 'ledger', '今日金额').value, '$2.000000')
  assert.equal(data.today.rows, 2)
})

test('statusInput 排除非今日的行', async () => {
  const now = new Date()
  const threeDaysAgo = new Date(now.getTime() - 3 * 86_400_000)
  const buckets = new Map()
  seed(buckets, [
    ledgerRow({ sessionId: 's1', seq: 1, ts: now.toISOString(), micro: 1_000_000 }),
    ledgerRow({ sessionId: 's2', seq: 1, ts: threeDaysAgo.toISOString(), micro: 9_000_000 }),
  ])
  const h = makeCtx({ buckets })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })
  const data = await panelOf(h)

  assert.equal(data.today.rows, 1, '只有今日那行')
  assert.equal(panelRow(data, 'ledger', '今日金额').value, '$1.000000', '三天前那行的 9 不得计入')
})

test('statusInput 跨 UTC 桶仍只算今日（桶键窄化不改变口径）', async () => {
  // 同一本地日的行落在两个不同 UTC 小时桶里——按桶键拼「今天」会漏，
  // 按行内 ts 过滤才对。
  const now = new Date()
  const t1 = new Date(now.getTime() - 3600_000)
  const buckets = new Map()
  seed(buckets, [
    ledgerRow({ sessionId: 's1', seq: 1, ts: t1.toISOString(), micro: 500_000 }),
    ledgerRow({ sessionId: 's1', seq: 2, ts: now.toISOString(), micro: 500_000 }),
  ])
  const h = makeCtx({ buckets })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })
  const data = await panelOf(h)
  assert.equal(data.today.rows, 2)
})

test('表不支持列举时退回内存，且 /ledger status 不抛错', async () => {
  // 假 domain 与降级环境未必有 keys()；直接调会抛 TypeError 把 status 带崩。
  const now = new Date()
  const buckets = new Map()
  seed(buckets, [ledgerRow({ sessionId: 's1', seq: 1, ts: now.toISOString(), micro: 1_000_000 })])
  const h = makeCtx({ buckets, withKeys: false })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })

  const data = await panelOf(h)
  // 退回内存 → 0 行。关键是「没崩」，而不是「报出了 storage 的数」。
  assert.equal(data.today.rows, 0)
})

test('dryRun 时走内存路径，status 仍可用', async () => {
  const h = makeCtx()
  apply(h.ctx, { ...BASE_CFG, dryRun: true })
  const data = await panelOf(h)
  assert.equal(data.today.rows, 0)
  // 读常量而不是写死版本号：契约升版时这条不该红。
  assert.equal(data.contract, PANEL_CONTRACT)
})

test('statusInput：history 汇总近 30 天（含非今日行），今日面板仍只算今日', async () => {
  const now = new Date()
  const old = new Date(now.getTime() - 3 * 86_400_000)
  const buckets = new Map()
  seed(buckets, [
    ledgerRow({ sessionId: 's1', seq: 1, ts: now.toISOString(), micro: 1_000_000 }),
    ledgerRow({ sessionId: 's2', seq: 1, ts: old.toISOString(), micro: 2_000_000 }),
  ])
  const h = makeCtx({ buckets })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })
  const data = await panelOf(h)
  assert.equal(data.today.rows, 1)
  assert.equal(data.history.totals.rows, 2)
  assert.equal(data.history.byDay.length, 2)
  const hist = group(data, 'history')
  assert.notEqual(hist.collapsed, true, '历史复盘直接展示')
  assert.ok(hist.rows.some((r) => r.value.includes('基准未知')), '旧行无 baseline 归 unknown 且不混算')
})

test('未显式 enabled/mode 的旧配置在面板显示只读（与实际不接管一致）', async () => {
  const h = makeCtx()
  apply(h.ctx, {
    ...BASE_CFG,
    dryRun: true,
    policy: {},
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' },
        recommended: { provider: 'commandcode', model: 'tencent/hy4-flash' },
      },
    },
    defaults: { role: 'execute' },
  })
  const data = await panelOf(h)
  assert.equal(data.strategy.mode, 'off')
  assert.equal(panelRow(data, 'diagnostics', '模式').value, '只读（模式关闭）')
  assert.match(data.strategy.head, /只读/)
})

test('读回的行未计价时如实报出，不按 0 计', async () => {
  const now = new Date()
  const buckets = new Map()
  const row = ledgerRow({ sessionId: 's1', seq: 1, ts: now.toISOString(), micro: 1_000_000 })
  row.cost = null
  seed(buckets, [row])
  const h = makeCtx({ buckets })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })
  const data = await panelOf(h)

  assert.match(panelRow(data, 'ledger', '今日行数').value, /^1（可计价 0/)
  assert.match(panelRow(data, 'ledger', '未计价').value, /^1 行/, '缺价必须显式报出，不能静默按 0 计')
  assert.equal(panelRow(data, 'ledger', '今日金额').value, '$0.000000')
  assert.deepEqual(data.issues.map((i) => i.code), ['unpriced'])
})

/* ── BUG-1 回归：整个本地日的行都要计入 ─────────────────────
 *
 * 第一版 hourKeysOfLocalDay 用 -14..+38 小时且只看采样点是否落在本地日。
 * 那个窗口是照「时区偏移量」想的，不是照「日在一天中的位置」——本地日最多
 * 向回 24 小时。实测本地 22:00 时 24 个桶漏 9 个（Asia/Kathmandu）、
 * 23 行报成 15 行（Asia/Karachi）：上午看着对，晚上才错，而且静默。
 *
 * 原测试全用 timeZone:'UTC' 且只种 now / now-1h 的行，全落在 -14h 内，
 * 所以全绿。 */
const ZONES = ['UTC', 'Asia/Shanghai', 'Asia/Kolkata', 'Asia/Kathmandu', 'Asia/Karachi', 'America/St_Johns']

test('statusInput：整个本地日的行全部计入（跨时区，含半小时/45 分钟偏移）', async () => {
  const now = Date.now()
  for (const tz of ZONES) {
    const rows = []
    for (let h = 0; h <= 26; h++) {
      rows.push(ledgerRow({
        sessionId: 's1', seq: h + 1,
        ts: new Date(now - h * 3_600_000).toISOString(), micro: 1000,
      }))
    }
    const buckets = new Map()
    seed(buckets, rows)
    const h = makeCtx({ buckets })
    apply(h.ctx, { ...BASE_CFG, dryRun: false, timeZone: tz })
    const data = await panelOf(h)

    const today = localDateOf(now, tz)
    const expected = rows.filter((r) => localDateOf(r.ts, tz) === today).length
    const got = data.today.rows
    assert.equal(got, expected, tz + '：期望 ' + expected + ' 行，实际 ' + got)
  }
})


/* ── BUG-2 回归：同一次事件的两条审计都要落盘 ───────────────
 *
 * 宿主的 put 是整条替换且不串行化并发写。fire-and-forget 的 appendAudit
 * 在同一次 session/event 产生两条审计时，两者 get 到同一个空月桶，
 * 后者覆盖前者——实测期望 2 条、实际 1 条。
 *
 * 触发组合是真实场景：降级链全不可用 + 响应侧模型指纹不符，
 * 也就是「路由按 A 报价、上游实际给 B」。 */
test('同一次事件产生两条审计时，两条都落盘（并发不丢）', async () => {
  const audit = new Map()
  // deferPut：真机的 put 是真异步的，测试才能复现并发覆盖
  const h = makeCtx({ audit, deferPut: true })
  apply(h.ctx, {
    ...BASE_CFG,
    dryRun: false,
    policy: { enabled: true, lane: 'auto' },
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'p', model: 'm' },
        recommended: { provider: 'p', model: 'm2' },
      },
    },
    defaults: { role: 'execute' },
    // 池已过期 → 两条路线都不可用 → ROUTE_NO_AVAILABLE_ROUTE
    accounts: [{
      id: 'a', providers: ['p'],
      pools: [{ id: 'pool', covers: ['*'], periodEnd: '2020-01-01T00:00:00Z' }],
    }],
  })
  await new Promise((r) => setTimeout(r, 0))

  const onEvent = h.listeners.find((l) => l.e === 'session/event').f
  onEvent(
    { header: { id: 's1', cwd: '/x' } },
    {
      seq: 1, time: Date.now(), type: 'assistant/message',
      data: {
        turn: 1, step: 1,
        // responseModel 与请求的 model 不符 → model-mismatch
        message: { source: { provider: 'p', model: 'm', responseModel: 'other' } },
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    },
  )
  await new Promise((r) => setTimeout(r, 20))

  const entries = [...audit.values()].flatMap((b) => b.entries ?? [])
  const kinds = entries.map((e) => e.kind).sort()
  assert.deepEqual(
    kinds,
    ['route-no-available', 'route/model-mismatch'],
    '两条审计都必须落盘；只落一条说明并发写互相覆盖了',
  )
})


/* ── BUG-3 回归：本进程超过 200 条后统计不能丢 ──────────────
 *
 * `persistedAudit` 原本只在 open() 读一次 storage，于是本进程超过 200 条后
 * 被 auditLog 淘汰的条目就真丢了——实测 storage 250 条、`/ledger audit 1000`
 * 只显示 200。`auditHistory` 现在由 rememberAudit 一并写入。 */
test('本进程产生超过 200 条审计时，/ledger audit 仍能全部取回', async () => {
  const h = makeCtx()
  apply(h.ctx, { ...BASE_CFG, dryRun: true })
  await new Promise((r) => setTimeout(r, 0))

  const onEvent = h.listeners.find((l) => l.e === 'session/event').f
  for (let i = 1; i <= 250; i++) {
    onEvent(
      { header: { id: 's1', cwd: '/x' } },
      {
        seq: i, time: Date.now(), type: 'assistant/message',
        data: {
          turn: 1, step: i,
          message: { source: { provider: 'p', model: 'm', responseModel: 'other' } },
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      },
    )
  }

  const def = h.commandDefs[0]
  const r = await def.handler({ rawInput: 'audit 1000', attachments: [], signal: AbortSignal.abort() })
  const lines = String(r.text).trim().split('\n').filter((l) => l.trim())
  assert.equal(lines.length, 250, '250 条审计必须全部取回，而不是被 200 条窗口截断')
})


/* ── BUG-5 回归：峰段必须用峰段价 ─────────────────────────
 *
 * `contextOf` 缺省 `window: 'offPeak'`。`settle()` 不传 `ctx.window` 时，
 * 峰段的成本与决策都按**谷段价**算。
 *
 * 当前部署的 commandcode.json 的 peaks 只覆盖 deepseek-v4 系列，
 * 所以现在不生效——但路由到那类模型就会激活，静默算错。 */
const PEAK_SNAPSHOTS = [{
  accountId: 'a', provider: 'p', id: 'v1', fetchedAt: '2026-12-01T00:00:00Z',
  rules: [
    {
      id: 'm:offPeak',
      when: { model: ['m'], window: 'offPeak' },
      rates: { tokens: { input: 0.1, output: 0.1, cacheRead: 0.01 } },
    },
    {
      id: 'm:peak',
      when: { model: ['m'], window: 'peak' },
      rates: { tokens: { input: 1.0, output: 1.0, cacheRead: 0.1 } },
    },
  ],
}]

test('峰段的行按峰段价计价（不按谷段价）', async () => {
  const buckets = new Map()
  const h = makeCtx({ buckets })
  // 不配 `windows` → `classifyWindow` 恒返回 'peak'（R-1 的保守兜底）
  const applied = apply(h.ctx, { ...BASE_CFG, dryRun: false, snapshots: PEAK_SNAPSHOTS })
  await new Promise((r) => setTimeout(r, 0))

  const onEvent = h.listeners.find((l) => l.e === 'session/event').f
  onEvent(
    { header: { id: 's1', cwd: '/x' } },
    {
      seq: 1, time: Date.now(), type: 'assistant/message',
      data: {
        turn: 1, step: 1,
        message: { source: { provider: 'p', model: 'm' } },
        usage: { inputTokens: 1000, outputTokens: 100 },
      },
    },
  )
  await applied.queue.flush()

  const row = [...buckets.values()].flatMap((b) => b.entries ?? [])[0]
  assert.ok(row, '行必须落盘')
  assert.equal(row.window, 'peak')
  // 峰段 input 价 1.0；退回谷段价会得到 0.1。
  assert.equal(
    row.pricing.effective.tokens.input, 1.0,
    '峰段必须用峰段价——缺 ctx.window 会退回 offPeak 的 0.1',
  )
  // 1000×1.0 + 100×1.0 = 1100 micro（谷段价会是 110）
  assert.equal(row.cost.micro, 1100)
})


/* ── BUG-5 决策路径回归：经济性必须用峰段价 ───────────────
 *
 * 记账路径已由上面那条测试守住；这条守决策路径——`economicsOf` 里的
 * `settle()` 同样要传 `ctx.window`，否则 `contextOf` 缺省 offPeak，
 * 峰段会按谷段价决定「值不值得切」。
 *
 * 通过诊断里的 `reWarmCost` 观察：峰段应为 4000，退回谷段价会是 400。 */
const DECISION_SNAPSHOTS = [{
  accountId: 'a', provider: 'p', id: 'v1', fetchedAt: '2026-12-01T00:00:00Z',
  rules: [
    { id: 'cur:offPeak', when: { model: ['cur'], window: 'offPeak' }, rates: { tokens: { input: 0.1, output: 0.1, cacheRead: 0.01 } } },
    { id: 'cur:peak', when: { model: ['cur'], window: 'peak' }, rates: { tokens: { input: 1.0, output: 1.0, cacheRead: 0.1 } } },
    { id: 'tgt:offPeak', when: { model: ['tgt'], window: 'offPeak' }, rates: { tokens: { input: 0.05, output: 0.05, cacheRead: 0.005 } } },
    { id: 'tgt:peak', when: { model: ['tgt'], window: 'peak' }, rates: { tokens: { input: 0.5, output: 0.5, cacheRead: 0.05 } } },
  ],
}]

test('峰段的经济性用峰段价（决策路径，不按谷段价）', async () => {
  const diag = join(tmpdir(), 'dsh-peak-decision-diag.jsonl')
  try { unlinkSync(diag) } catch { /* 首次运行没有该文件 */ }

  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push({ e, f }); return () => {} },
    effect: () => {},
    inject: () => {},
    commands: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, {
    flushIntervalMs: 0,
    dryRun: true,
    diagnostics: diag,
    policy: { enabled: true, lane: 'auto', switchHorizon: 1 },
    snapshots: DECISION_SNAPSHOTS,
    // offPeak 为空 → classifyWindow 恒返回 'peak'
    windows: { tz: 'UTC', offPeak: [] },
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'p', model: 'cur' },
        recommended: { provider: 'p', model: 'tgt' },
      },
    },
    defaults: { role: 'execute' },
  })

  const onEvent = listeners.find((l) => l.e === 'session/event').f
  const onStop = listeners.find((l) => l.e === 'agent/turn-stopping').f

  onEvent(
    { header: { id: 's1', cwd: '/x' } },
    {
      seq: 1, time: Date.now(), type: 'assistant/message',
      data: {
        message: { source: { provider: 'p', model: 'cur' } },
        usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 10000, cacheWriteTokens: 0 },
      },
    },
  )
  const agent = {
    session: { header: { id: 's1' } },
    model: { current: () => ({ provider: 'p', model: 'cur' }), select: () => {} },
  }
  await onStop({ agent, turn: 1 })

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const denied = lines.find((l) => l.kind === 'route-switch-denied')
  assert.ok(denied, '应当拒绝：重灌远大于单请求节省')
  assert.equal(denied.reason, 'REWARM_NOT_WORTH_IT')
  // 峰段：10000 × (0.5 − 0.1) = 4000；退回谷段价会得到 10000 × (0.05 − 0.01) = 400
  assert.equal(
    denied.reWarmCost, 4000,
    '决策路径必须用峰段价——缺 ctx.window 会退回 offPeak 的 400',
  )
  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }
})


/* ── 迟滞回归：冷却期内不再主动切换 ─────────────────────────
 *
 * 经济性闸每次独立评估，对同一对路线几乎总给同一结论，挡不住 lane 来回
 * 摆动。冷却才是防反复重灌的那道。实测两次插件切换相隔 14.75 分钟，
 * 默认 30 分钟能挡住；峰谷边界相隔 11–13 小时，不会被误伤。 */
const HYST_SNAPSHOTS = [{
  accountId: 'a', provider: 'p', id: 'v1', fetchedAt: '2026-12-01T00:00:00Z',
  rules: [
    { id: 'cur:offPeak', when: { model: ['cur'], window: 'offPeak' }, rates: { tokens: { input: 1.0, output: 1.0, cacheRead: 0.1 } } },
    { id: 'cur:peak', when: { model: ['cur'], window: 'peak' }, rates: { tokens: { input: 1.0, output: 1.0, cacheRead: 0.1 } } },
    { id: 'tgt:offPeak', when: { model: ['tgt'], window: 'offPeak' }, rates: { tokens: { input: 0.5, output: 0.5, cacheRead: 0.05 } } },
    { id: 'tgt:peak', when: { model: ['tgt'], window: 'peak' }, rates: { tokens: { input: 0.5, output: 0.5, cacheRead: 0.05 } } },
  ],
}]

async function twoSwitches(cooldownMinutes) {
  const diag = join(tmpdir(), 'dsh-hyst-diag-' + String(cooldownMinutes) + '.jsonl')
  try { unlinkSync(diag) } catch { /* 首次运行没有该文件 */ }
  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push({ e, f }); return () => {} },
    effect: () => {}, inject: () => {},
    commands: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  const policy = { enabled: true, lane: 'auto', switchHorizon: 10 }
  if (cooldownMinutes != null) policy.switchCooldownMinutes = cooldownMinutes
  apply(ctx, {
    flushIntervalMs: 0, dryRun: true, diagnostics: diag, policy,
    snapshots: HYST_SNAPSHOTS,
    windows: { tz: 'UTC', offPeak: [] },
    routes: { execute: { qualityFloor: { attested: true }, preferred: { provider: 'p', model: 'cur' }, recommended: { provider: 'p', model: 'tgt' } } },
    defaults: { role: 'execute' },
  })
  const onEvent = listeners.find((l) => l.e === 'session/event').f
  const onStop = listeners.find((l) => l.e === 'agent/turn-stopping').f
  const calls = []
  let current = { provider: 'p', model: 'cur' }
  const agent = {
    session: { header: { id: 's1' } },
    model: { current: () => ({ ...current }), select: (s) => { calls.push(s); current = { ...s } } },
  }
  const evt = (seq) => ({
    seq, time: Date.now(), type: 'assistant/message',
    data: {
      message: { source: { provider: 'p', model: 'cur' } },
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 0 },
    },
  })
  // 第一次：cur -> tgt
  onEvent({ header: { id: 's1', cwd: '/x' } }, evt(1))
  await onStop({ agent, turn: 1 })
  // 第二次：宿主把模型拉回 cur，lane 又指向 tgt——想再切一次
  current = { provider: 'p', model: 'cur' }
  onEvent({ header: { id: 's1', cwd: '/x' } }, evt(2))
  await onStop({ agent, turn: 2 })

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }
  return { calls, lines }
}

test('迟滞：默认冷却期内第二次主动切换被拒（SWITCH_COOLDOWN）', async () => {
  const { calls, lines } = await twoSwitches(undefined)
  assert.equal(calls.length, 1, '只切一次')
  const denied = lines.find((l) => l.kind === 'route-switch-denied')
  assert.ok(denied, '第二次必须留下拒绝记录')
  assert.equal(denied.reason, 'SWITCH_COOLDOWN')
  assert.equal(denied.cooldownMs, 30 * 60_000, '默认 30 分钟')
  assert.ok(denied.sinceLastSwitchMs >= 0 && denied.sinceLastSwitchMs < denied.cooldownMs)
})

test('迟滞：switchCooldownMinutes: 0 时不拦（关闭迟滞）', async () => {
  const { calls } = await twoSwitches(0)
  assert.equal(calls.length, 2, '冷却设为 0 时两次都切')
})

test('迟滞：冷却只挡主动切换，failover 永远放行', async () => {
  // 故障降级能跑起来优先于省钱——冷却不该拦住它。
  // 构造真正的 failover：lane0 = recommended = tgt，但 tgt 的池已过期；
  // 降级链落到 preferred = cur（池可用）→ reason = `fallback:preferred`
  // → pending.kind = 'failover' → 整个冷却与经济性块都跳过。
  const diag = join(tmpdir(), 'dsh-hyst-failover-diag.jsonl')
  try { unlinkSync(diag) } catch { /* 首次运行没有该文件 */ }
  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push({ e, f }); return () => {} },
    effect: () => {}, inject: () => {},
    commands: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, {
    flushIntervalMs: 0, dryRun: true, diagnostics: diag,
    policy: { enabled: true, lane: 'auto', switchHorizon: 10 },
    snapshots: HYST_SNAPSHOTS,
    windows: { tz: 'UTC', offPeak: [] },
    routes: { execute: { qualityFloor: { attested: true }, preferred: { provider: 'p', model: 'cur' }, recommended: { provider: 'p', model: 'tgt' } } },
    defaults: { role: 'execute' },
    accounts: [{
      id: 'a', providers: ['p'],
      pools: [
        { id: 'pool-tgt', covers: ['tgt'], periodEnd: '2020-01-01T00:00:00Z' },
        { id: 'pool-cur', covers: ['cur'] },
      ],
    }],
  })
  const onEvent = listeners.find((l) => l.e === 'session/event').f
  const onStop = listeners.find((l) => l.e === 'agent/turn-stopping').f
  const calls = []
  const agent = {
    session: { header: { id: 's1' } },
    // 当前在 tgt（池已过期）→ 降级到 cur
    model: { current: () => ({ provider: 'p', model: 'tgt' }), select: (s) => calls.push(s) },
  }
  const evt = (seq) => ({
    seq, time: Date.now(), type: 'assistant/message',
    data: {
      message: { source: { provider: 'p', model: 'tgt' } },
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 0 },
    },
  })
  onEvent({ header: { id: 's1', cwd: '/x' } }, evt(1))
  await onStop({ agent, turn: 1 })
  onEvent({ header: { id: 's1', cwd: '/x' } }, evt(2))
  await onStop({ agent, turn: 2 })

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }

  assert.equal(calls.length, 2, '两次 failover 都必须放行，冷却不该拦')
  const cooldown = lines.filter((l) => l.reason === 'SWITCH_COOLDOWN')
  assert.equal(cooldown.length, 0, 'failover 路径不该出现冷却拒绝')
  const switches = lines.filter((l) => l.kind === 'route-switch')
  assert.equal(switches.length, 2)
})

test('降级豁免只成立于当前路线真的不可用：当前路线可用时重判成 proactive 并过闸', async () => {
  // 首选候选池到期 → 后面命中的那条被标成 `fallback:<id>`（kind=failover）。
  // 但当前路线（host，无池覆盖）还跑得起来——那时切到备选仍是一次**主动**优化，
  // 该过冷却与经济性闸，不能因为「前面有候选被跳过」就整块跳过。
  const diag = join(tmpdir(), 'dsh-degrade-gated-diag.jsonl')
  try { unlinkSync(diag) } catch { /* 首次运行没有该文件 */ }
  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push({ e, f }); return () => {} },
    effect: () => {}, inject: () => {},
    commands: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, {
    flushIntervalMs: 0, dryRun: true, diagnostics: diag,
    policy: { enabled: true, lane: 'auto', switchHorizon: 10 },
    snapshots: HYST_SNAPSHOTS,
    windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
    // 谷段 lane0 = preferred = tgt；tgt 的池已过期 → 降级到 recommended = cur
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'p', model: 'tgt' },
        recommended: { provider: 'p', model: 'cur' },
      },
    },
    defaults: { role: 'execute' },
    accounts: [{
      id: 'a', providers: ['p'],
      pools: [
        { id: 'pool-tgt', covers: ['tgt'], periodEnd: '2020-01-01T00:00:00Z' },
        { id: 'pool-cur', covers: ['cur'] },
      ],
    }],
  })
  const onEvent = listeners.find((l) => l.e === 'session/event').f
  const onStop = listeners.find((l) => l.e === 'agent/turn-stopping').f
  const calls = []
  const agent = {
    session: { header: { id: 's1', cwd: '/x' } },
    // current 固定成 host（不随 select 变），两个回合都会尝试切到 cur。
    model: { current: () => ({ provider: 'p', model: 'host' }), select: (s) => { calls.push(s) } },
  }
  const evt = (seq) => ({
    seq, time: Date.now(), type: 'assistant/message',
    data: {
      message: { source: { provider: 'p', model: 'host' } },
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 0 },
    },
  })
  onEvent({ header: { id: 's1', cwd: '/x' } }, evt(1))
  await onStop({ agent, turn: 1 })
  onEvent({ header: { id: 's1', cwd: '/x' } }, evt(2))
  await onStop({ agent, turn: 2 })

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }

  assert.equal(calls.length, 1, '回合 1 放行、回合 2 被冷却拦住')
  const sw = lines.filter((l) => l.kind === 'route-switch')
  assert.equal(sw.length, 1)
  assert.equal(sw[0].reason, 'fallback:cur', '选路侧仍如实记降级链')
  assert.equal(sw[0].switchKind, 'proactive', '当前路线可用时按主动切换过闸')
  const denied = lines.filter((l) => l.kind === 'route-switch-denied')
  assert.equal(denied.length, 1)
  assert.equal(denied[0].reason, 'SWITCH_COOLDOWN')
})


/* ── 手动模式：policy.lane 锁定时豁免经济性闸 ───────────────
 *
 * 用户明确要「也提供手动选择的模式」。原先 `policy.lane` 锁定后经济性闸
 * 照样否决，等于手动模式不可用——与配置里写的东西直接矛盾。
 *
 * 同一份数据、同一份价表：经济性算出来「不划算」（horizon=1 时
 * saving 105 < reWarm 400）。差别只在 lane 是否锁定。 */
async function oneSwitchWithLane(lane) {
  const diag = join(tmpdir(), 'dsh-manual-' + lane + '-diag.jsonl')
  try { unlinkSync(diag) } catch { /* 首次运行没有该文件 */ }
  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push({ e, f }); return () => {} },
    effect: () => {}, inject: () => {},
    commands: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, {
    flushIntervalMs: 0, dryRun: true, diagnostics: diag,
    // horizon: 1 让经济性判定为「不划算」，好把 lane 的差别隔离出来
    policy: { enabled: true, lane, switchHorizon: 1 },
    snapshots: HYST_SNAPSHOTS,
    windows: { tz: 'UTC', offPeak: [] },
    routes: { execute: { qualityFloor: { attested: true }, preferred: { provider: 'p', model: 'cur' }, recommended: { provider: 'p', model: 'tgt' } } },
    defaults: { role: 'execute' },
  })
  const onEvent = listeners.find((l) => l.e === 'session/event').f
  const onStop = listeners.find((l) => l.e === 'agent/turn-stopping').f
  const calls = []
  const agent = {
    session: { header: { id: 's1' } },
    model: { current: () => ({ provider: 'p', model: 'cur' }), select: (s) => calls.push(s) },
  }
  onEvent({ header: { id: 's1', cwd: '/x' } }, {
    seq: 1, time: Date.now(), type: 'assistant/message',
    data: {
      message: { source: { provider: 'p', model: 'cur' } },
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 0 },
    },
  })
  await onStop({ agent, turn: 1 })
  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }
  return { calls, lines }
}

test('手动：lane: auto 时经济性闸拒绝（REWARM_NOT_WORTH_IT）', async () => {
  const { calls, lines } = await oneSwitchWithLane('auto')
  assert.equal(calls.length, 0, '不划算就不切')
  const denied = lines.find((l) => l.kind === 'route-switch-denied')
  assert.ok(denied, '必须留下拒绝记录')
  assert.equal(denied.reason, 'REWARM_NOT_WORTH_IT')
})

test('手动：lane: recommended 锁定时豁免经济性闸，照切', async () => {
  const { calls, lines } = await oneSwitchWithLane('recommended')
  assert.equal(calls.length, 1, '显式锁定是用户意图，经济性不该否决')
  const sw = lines.find((l) => l.kind === 'route-switch')
  assert.ok(sw, '必须留下切换记录')
  assert.equal(sw.switchKind, 'manual')
  assert.equal(sw.reason, 'locked')
  // 经济性照算并记下来：用户能看到这次手动切换的重灌代价
  assert.equal(typeof sw.reWarmCost, 'number')
  assert.equal(sw.reWarmCost, 400, '1000 × (0.5 − 0.1)')
})

test('手动：lane: preferred 锁定到另一条路线时也豁免', async () => {
  const { calls, lines } = await oneSwitchWithLane('preferred')
  // preferred = cur，当前就在 cur 上 → 同路线，不切（不是被闸拒绝）
  assert.equal(calls.length, 0)
  assert.equal(lines.filter((l) => l.kind === 'route-switch-denied').length, 0,
    '同路线不该留下拒绝记录')
})

test('手动：锁定但首选不可用时走降级链，那是 failover 不是 manual', async () => {
  // 判据必须是 `decision.reason === 'locked'`，不能只看 `policy.lane` 是否锁定：
  // 锁定的首选路线不可用时会落到降级链，那仍是**故障降级**（能跑起来优先），
  // 不该被当成用户意图放行——否则冷却与经济性都被绕过了。
  const diag = join(tmpdir(), 'dsh-manual-fallback-diag.jsonl')
  try { unlinkSync(diag) } catch { /* 首次运行没有该文件 */ }
  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push({ e, f }); return () => {} },
    effect: () => {}, inject: () => {},
    commands: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, {
    flushIntervalMs: 0, dryRun: true, diagnostics: diag,
    // 锁定到 recommended，但 recommended 的池已过期 → 落到 preferred
    policy: { enabled: true, lane: 'recommended', switchHorizon: 1 },
    snapshots: HYST_SNAPSHOTS,
    windows: { tz: 'UTC', offPeak: [] },
    routes: { execute: { qualityFloor: { attested: true }, preferred: { provider: 'p', model: 'cur' }, recommended: { provider: 'p', model: 'tgt' } } },
    defaults: { role: 'execute' },
    accounts: [{
      id: 'a', providers: ['p'],
      pools: [
        { id: 'pool-tgt', covers: ['tgt'], periodEnd: '2020-01-01T00:00:00Z' },
        { id: 'pool-cur', covers: ['cur'] },
      ],
    }],
  })
  const onEvent = listeners.find((l) => l.e === 'session/event').f
  const onStop = listeners.find((l) => l.e === 'agent/turn-stopping').f
  const calls = []
  const agent = {
    session: { header: { id: 's1' } },
    // 当前在 tgt（池已过期）→ 降级到 cur
    model: { current: () => ({ provider: 'p', model: 'tgt' }), select: (s) => calls.push(s) },
  }
  onEvent({ header: { id: 's1', cwd: '/x' } }, {
    seq: 1, time: Date.now(), type: 'assistant/message',
    data: {
      message: { source: { provider: 'p', model: 'tgt' } },
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 0 },
    },
  })
  await onStop({ agent, turn: 1 })
  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  try { unlinkSync(diag) } catch { /* 清理失败不影响断言 */ }

  const sw = lines.find((l) => l.kind === 'route-switch')
  assert.ok(sw, 'failover 必须放行')
  assert.equal(sw.switchKind, 'failover', '降级链不是用户意图，不能算 manual')
  assert.match(String(sw.reason), /^fallback:/, 'reason 必须是降级链')
  assert.equal(calls.length, 1)
})


/* ── 面板渲染：重灌代价与最忙会话 ───────────────────────────
 *
 * 这两项原先「算了没人消费」：reWarmReport 每次 /ledger status 都算，
 * 但 commands.js 零引用；bySession/worstSession 算了、测了，UI 一行不显示。 */
const HY4_RATES = { tokens: { input: 0.07, output: 0.281, cacheRead: 0.003 } }

test('面板渲染重灌代价（只算插件造成的切换，宿主侧切换单独标出）', async () => {
  const now = Date.now()
  const tPrev = new Date(now - 3_600_000).toISOString()
  const tNext = new Date(now - 1_800_000).toISOString()
  const tHost = new Date(now - 900_000).toISOString()
  const tHostNext = new Date(now - 600_000).toISOString()
  const buckets = new Map()
  seed(buckets, [
    // 插件造成的切换：deepseek -> hy4
    // 切换前那一行必须有 cacheRead，否则没有缓存可打碎、重灌代价是 0。
    ledgerRow({ sessionId: 's1', seq: 1, ts: tPrev, micro: 1000, tokens: { input: 100, output: 10, cacheRead: 1000, cacheWrite: 0 } }),
    ledgerRow({ sessionId: 's1', seq: 2, ts: tNext, micro: 500, route: { provider: 'commandcode', model: 'tencent/hy4-flash' }, effective: HY4_RATES }),
    // 宿主侧手动切回：hy4 -> deepseek（审计里没有对应 switch）
    ledgerRow({ sessionId: 's1', seq: 3, ts: tHost, micro: 500, route: { provider: 'commandcode', model: 'tencent/hy4-flash' }, effective: HY4_RATES }),
    ledgerRow({ sessionId: 's1', seq: 4, ts: tHostNext, micro: 1000 }),
  ])
  const audit = new Map()
  audit.set('202612', {
    month: '202612',
    entries: [{
      id: 'sw1', kind: 'switch', actor: 'system', reason: 'selected', sessionId: 's1',
      // 落在 tPrev 与 tNext 之间 → 归因到第一次切换
      at: new Date(now - 2_700_000).toISOString(),
      detail: { from: { model: 'deepseek-flash' }, to: { model: 'tencent/hy4-flash' } },
    }],
  })
  const h = makeCtx({ buckets, audit })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })
  const data = await panelOf(h)

  // 只有第一次切换是插件干的：cacheRead 1000 × (0.07 − 0.006) = 64
  const line = panelRow(data, 'ledger', '重灌代价').value
  assert.match(line, /^1 次切换共 \$0\.000064/, line)
  assert.match(line, /另有 1 次宿主侧切换未计入/, '宿主侧切换必须单独标出，不能混进插件账上')
})

test('面板渲染最忙会话（会话 id 脱敏）', async () => {
  const now = Date.now()
  const buckets = new Map()
  seed(buckets, [ledgerRow({ sessionId: 's1', seq: 1, ts: new Date(now).toISOString(), micro: 1000 })])
  const audit = new Map()
  audit.set('202612', {
    month: '202612',
    entries: [
      { id: 'a', kind: 'switch', actor: 'system', sessionId: 'session-secret-abc', at: new Date(now).toISOString(), reason: 'selected' },
      { id: 'b', kind: 'switch', actor: 'system', sessionId: 'session-secret-abc', at: new Date(now).toISOString(), reason: 'selected' },
      { id: 'c', kind: 'switch', actor: 'system', sessionId: 'session-other', at: new Date(now).toISOString(), reason: 'selected' },
    ],
  })
  const h = makeCtx({ buckets, audit })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })
  const data = await panelOf(h)
  const worst = panelRow(data, 'diagnostics', '最忙会话').value
  assert.match(worst, /^\S+ 切换 2 次$/, worst)
  const text = JSON.stringify(data)
  assert.ok(!text.includes('session-secret-abc'), '会话 id 必须脱敏，不能原值出现在输出里')
  assert.ok(!text.includes('session-other'), '同上')
})

test('时段对比：峰段走了非 preferred 路线时显示基准与节省', async () => {
  // preferred = deepseek-flash。峰段实际走 hy4（更便宜），影子成本按 preferred 算
  // 更高——这正是「切过去省了多少」的直接证据。
  const now = Date.now()
  const buckets = new Map()
  seed(buckets, [
    ledgerRow({
      sessionId: 's1', seq: 1, ts: new Date(now).toISOString(), micro: 300,
      route: { provider: 'commandcode', model: 'tencent/hy4-flash' },
      effective: HY4_RATES,
      shadowMicro: 900,
      window: 'peak',
    }),
  ])
  const h = makeCtx({ buckets })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })
  const data = await panelOf(h)
  // 时段组给「实际 · 基准 · 省」三段；这个测试没有配置偏好规则，也没有宿主默认模型，
  // 基准措辞是「按基准算」。
  assert.equal(panelRow(data, 'windows', '峰段').value, '实际 $0.000300 · 按基准算 $0.000900 · 省 $0.000600（1 行）')
  assert.equal(data.baseline.line, '按基准算 $0.000900')
})

test('时段对比：影子覆盖不全时不给节省数字', async () => {
  const now = Date.now()
  const buckets = new Map()
  seed(buckets, [
    // 影子只覆盖一部分行 → 不可比，不显示
    ledgerRow({ sessionId: 's1', seq: 1, ts: new Date(now).toISOString(), micro: 300, shadowMicro: 900 }),
    ledgerRow({ sessionId: 's1', seq: 2, ts: new Date(now).toISOString(), micro: 300 }),
  ])
  const h = makeCtx({ buckets })
  apply(h.ctx, { ...BASE_CFG, dryRun: false })
  const data = await panelOf(h)
  // 基准金额照常显示（那是事实），但**不给节省数字**：覆盖不全时相减失真。
  assert.equal(data.savings.net, null)
  assert.equal(data.savings.comparable, false)
  // 覆盖不全时主代理行的节省是「省 —」；时段行避免「省 $」
  assert.ok(data.agents.length === 0 || data.agents.every((a) => a.savingMicro == null && /省 —|saved —/.test(a.savingText)))
  const windowsText = groupText(data, 'windows')
  assert.doesNotMatch(windowsText, /省 \$/)
})
