/**
 * AC-FUNC-04 的 20 轮观测（本地，不调真实 API）。
 *
 * 判据：切换只发生在轮次边界、**每轮至多一次**、不打断当前回合；
 *   上下文长度不参与准入（P-19 已移除，配置残留也不应拦住切换）。
 *
 * 与 `verify-m2-live.mjs` 的分工：
 *   - 那个脚本用真实 API 跑 1 轮，验证**端到端链路通不通**（要花钱）；
 *   - 本脚本用真实的 `apply()` + 真实事件顺序跑 20 轮，验证**不变量成立**
 *     （不花钱，可以随时跑）。
 *
 * 为什么这样能替代真机观测：不变量是「每轮事件序列下选择的行为」，
 * 与模型是否真的回了话无关。真机才会暴露的是网络/凭据/宿主版本问题，
 * 那些由 live 脚本负责。两层合起来覆盖 FULL 判据里可自动化的部分。
 *
 * 用法：`node scripts/verify-20-rounds.mjs`
 */
import { apply } from '../packages/cost-ledger/src/index.js'

const SESSION = { header: { id: 'sess-20r', cwd: '/tmp/proj' } }
const ROUTES = {
  execute: {
    qualityFloor: { attested: true },
    preferred: { provider: 'cc', model: 'hy4' },
    recommended: { provider: 'cc', model: 'glm' },
  },
}

/** 每轮的事件数量与时间戳递增，模拟真实会话的单调 seq。 */
let seq = 0
const nextSeq = () => ++seq
const now = () => Date.parse('2026-12-04T00:00:00.000Z') + seq * 1000

function assistantMessage(model = 'glm') {
  const n = nextSeq()
  return {
    seq: n,
    type: 'assistant/message',
    time: now(),
    data: {
      message: { source: { provider: 'cc', model } },
      usage: { inputTokens: 10, outputTokens: 5 },
    },
  }
}

function turnEnd() {
  return { seq: nextSeq(), type: 'turn/end', time: now(), data: {} }
}

/** 最小可用 ctx：只实现插件真正用到的那些。 */
function makeCtx() {
  const listeners = []
  return {
    on(event, fn) { listeners.push({ event, fn }); return () => {} },
    effect() {},
    emit(event, ...args) {
      for (const l of [...listeners]) if (l.event === event) l.fn(...args)
    },
    emitAsync(event, ...args) {
      return Promise.all([...listeners].filter((l) => l.event === event).map((l) => l.fn(...args)))
    },
    // cordis 的 `ctx.inject(deps, cb)` 是「依赖可用才跑，不可用就一直等」。
    // 假 ctx 里没有 tokenMeter，所以永不回调——与真机未装 token-meter 一致。
    // 缺这个方法会让 `apply()` 在 `ctx.inject` 处直接抛 TypeError：自 6e4d8ef
    // （2026-12-12）起本脚本就一直红着，而它正是验 R-4 路由不变量的那道闸。
    inject() {},
    commands: { register: () => () => {}, list: () => [] },
    logger: { info() {}, warn() {}, error() {} },
  }
}

/**
 * 假 agent。
 *
 * `resetTo` 用于场景 2：每轮开始前把「当前模型」拉回 glm，制造
 * 「每轮都有得切」的条件。**不能**用包装 `select()` 的方式做——
 * 那样会把 `calls` 的记录也一起吞掉（第一版就踩了这个坑：
 * 20 轮统计全是 0，看起来像「不变量成立」，其实是没记录）。
 */
function makeAgent(sessionId, provider = 'cc', model = 'glm') {
  const calls = []
  let current = { provider, model }
  return {
    calls,
    session: { header: { id: sessionId } },
    resetTo(p, m) { current = { provider: p, model: m } },
    model: {
      current() { return { ...current } },
      select(s) { calls.push({ ...s, atTurn: currentTurn }); current = { ...s } },
    },
  }
}

let currentTurn = 0

/* ── 场景 1：默认策略（只对新会话切）──────────────────── */

async function scenarioDefault() {
  const ctx = makeCtx()
  apply(ctx, {
    dryRun: true,
    flushIntervalMs: 0,
    policy: { enabled: true, lane: 'auto', maxSwitchesPerDay: 99 },
    windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
    routes: ROUTES,
    defaults: { role: 'execute' },
  })

  const agent = makeAgent('sess-20r')
  const perTurn = []
  for (let turn = 1; turn <= 20; turn++) {
    currentTurn = turn
    ctx.emit('session/event', SESSION, assistantMessage('glm'))
    await ctx.emitAsync('agent/turn-stopping', { agent, turn })
    ctx.emit('session/event', SESSION, turnEnd())
    perTurn.push({ turn, switches: agent.calls.filter((c) => c.atTurn === turn).length })
  }
  return { perTurn, agent }
}

/* ── 场景 2：switchOnSteering（放开长会话保护）────────── */

async function scenarioSteering() {
  seq = 0
  currentTurn = 0
  // 会话 id 必须与 `session/event` 里的 `SESSION.header.id` **一致**：
  // 插件用 `session.header.id` 缓存决策、用 `agent.session.header.id` 取回，
  // 两者不同就永远读不到（第一版踩过：20 轮全是 0 次切换）。
  const SESSION_ID = 'sess-20r-steer'
  const session = { header: { id: SESSION_ID, cwd: '/tmp/proj' } }
  const ctx = makeCtx()
  apply(ctx, {
    dryRun: true,
    flushIntervalMs: 0,
    // `switchCooldownMinutes: 0`：本场景验的是「每轮至多一次」，与 P-21 冷却**正交**。
    // 不关掉的话 20 轮会被冷却挡成 1 次，而本脚本自己的守卫
    // 「20 轮里确实发生了切换（否则不变量平凡成立）」会红——它防的正是
    // 「一次都没切所以不变量平凡成立」，冷却让这个守卫误报。
    // 冷却本身由 status-readback.test.js 的三条迟滞测试守着。
    policy: {
      enabled: true, lane: 'auto', maxSwitchesPerDay: 99,
      switchOnSteering: true, switchCooldownMinutes: 0,
    },
    windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
    routes: ROUTES,
    defaults: { role: 'execute' },
  })

  const agent = makeAgent(SESSION_ID)
  const perTurn = []
  for (let turn = 1; turn <= 20; turn++) {
    currentTurn = turn
    // 每轮开始前把当前模型拉回 glm：否则第一轮切到 hy4 之后，
    // 后面几轮的目标都是 hy4，`needsSwitch` 判同路线 → 不切，
    // 统计出来全是 0，不变量平凡成立但什么也没验到。
    agent.resetTo('cc', 'glm')
    ctx.emit('session/event', session, assistantMessage('glm'))
    await ctx.emitAsync('agent/turn-stopping', { agent, turn })
    ctx.emit('session/event', session, turnEnd())
    perTurn.push({ turn, switches: agent.calls.filter((c) => c.atTurn === turn).length })
  }
  return { perTurn, agent }
}

/* ── 场景 3：上下文不参与准入（P-19 已移除） ───────────── */

async function scenarioContextIgnored() {
  seq = 0
  currentTurn = 0
  const ctx = makeCtx()
  ctx.tokenMeter = {
    contextPressure: () => ({ pressureTokens: 10_000_000, contextWindow: 1_000_000 }),
  }
  apply(ctx, {
    dryRun: true,
    flushIntervalMs: 0,
    policy: {
      enabled: true, lane: 'auto', maxSwitchesPerDay: 99,
      switchOnSteering: true, cachePrefixProtectTokens: 1000,
    },
    windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
    routes: ROUTES,
    defaults: { role: 'execute' },
  })

  const session = { header: { id: 'sess-p19', cwd: '/tmp/proj' } }
  const agent = makeAgent('sess-p19')
  let switches = 0
  for (let turn = 1; turn <= 20; turn++) {
    currentTurn = turn
    ctx.emit('session/event', session, assistantMessage('glm'))
    await ctx.emitAsync('agent/turn-stopping', { agent, turn })
    ctx.emit('session/event', session, turnEnd())
    switches += agent.calls.filter((c) => c.atTurn === turn).length
  }
  return { switches, agent }
}

/* ── 跑 ──────────────────────────────────────────────── */

const a = await scenarioDefault()
const b = await scenarioSteering()
const c = await scenarioContextIgnored()

const maxPerTurn = (rows) => Math.max(0, ...rows.map((r) => r.switches))
const total = (rows) => rows.reduce((n, r) => n + r.switches, 0)

console.log('=== AC-FUNC-04：20 轮观测 ===\n')

console.log('场景 1：默认策略（未配价表 → 时间窗口退路）')
console.log(`  总切换 ${total(a.perTurn)} 次，单轮最多 ${maxPerTurn(a.perTurn)} 次`)
console.log(`  每轮明细 ${a.perTurn.map((r) => r.switches).join(',')}`)

console.log('\n场景 2：switchOnSteering（每轮都放开）')
console.log(`  总切换 ${total(b.perTurn)} 次，单轮最多 ${maxPerTurn(b.perTurn)} 次`)
console.log(`  每轮明细 ${b.perTurn.map((r) => r.switches).join(',')}`)

console.log('\n场景 3：上下文不参与准入（残留 cachePrefixProtectTokens 不应拦住首轮切换）')
console.log(`  总切换 ${c.switches} 次（应为 1：首轮切换后目标已满足）`)

const checks = [
  ['场景 1：没有单轮多次切换', maxPerTurn(a.perTurn) <= 1],
  // 本场景没有配价表 → 经济性算不出 → 落到时间窗口退路，所以「只第一轮切」成立。
  // 有价表时主判据是经济性，不再是会话年龄（见 status-readback.test.js）。
  ['场景 1：只有第一轮发生切换（时间窗口退路：未配价表）', total(a.perTurn) === 1],
  ['场景 2：每轮至多一次切换', maxPerTurn(b.perTurn) <= 1],
  ['场景 2：20 轮里确实发生了切换（否则不变量平凡成立）', total(b.perTurn) >= 10],
  ['场景 3：上下文不参与准入（首轮仍发生切换，残留 P-19 配置不拦住）', c.switches === 1],
]

console.log('\n=== 判定 ===')
let ok = true
for (const [name, pass] of checks) {
  console.log(` ${pass ? '✅' : '❌'} ${name}`)
  if (!pass) ok = false
}

console.log(`\n${ok ? '全部通过。' : '有未通过项。'}`)
process.exit(ok ? 0 : 1)
