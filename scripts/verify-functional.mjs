/**
 * 功能验证：在**宿主同款环境**（spike profile 的 node_modules）里，
 * 用真实宿主目录 + 真实 usage 数值跑完整链路。
 *
 * 与单元测试的区别：这里 import 的是宿主解析出的依赖（schemastery、
 * storage-domain），走的是 apply 的真实入口。
 */
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const { apply } = await import(join(ROOT, 'packages/cost-ledger/src/index.js'))

const diag = join(ROOT, '.spike/functional-diag.jsonl')
try { (await import('node:fs')).mkdirSync(dirname(diag), { recursive: true }); (await import('node:fs')).unlinkSync(diag) } catch {}

const listeners = []
const commands = []
const ctx = {
  on: (e, f) => { listeners.push(f); return () => {} },
  effect: () => {},
  // cordis 的 `ctx.inject(deps, cb)` 是「依赖可用才跑，不可用就一直等」。
  // 假 ctx 里没有 tokenMeter，所以永不回调——与真机未装 token-meter 一致。
  // 缺这个方法会让 `apply()` 在 `ctx.inject` 处直接抛 TypeError：
  // 自 6e4d8ef（2026-12-12）加了 tokenMeter 注入起，本脚本就一直红着。
  inject: () => {},
  logger: { info() {}, warn() {}, error() {} },
  commands: { register: (d) => { commands.push(d); return () => {} } },
}

const r = apply(ctx, {
  dryRun: true,
  flushIntervalMs: 0,
  catalogDir: process.env.HOME + '/.dsh/profiles/node_modules/@earendil-works/pi-ai/dist/providers/data',
  // 本脚本固定核对宿主目录 42 个 provider 的规则数；显式关闭包内官方价，避免叠加。
  embeddedPrices: false,
  diagnostics: diag,
  policy: { enabled: false, lane: 'auto' },
  timeZone: 'Asia/Shanghai',
  accounts: [{ id: 'commandcode', pools: [{ id: 'cc-sub', periodEnd: '2026-12-15T00:00:00Z' }] }],
})

console.log('=== 1. 价表加载 ===')
console.log(`快照 ${r.snapshots.length}，规则 ${r.snapshots.reduce((n, s) => n + s.rules.length, 0)}`)

console.log('\n=== 2. 事件进入 ===')
// 真实数值：会话 cae8dbea 的一条 usage
const ev = {
  seq: 9001, time: Date.now(), type: 'assistant/message',
  data: {
    turn: 1, step: 1,
    message: { source: { provider: 'commandcode-claude', model: 'claude-sonnet-5-5' } },
    stream: [],
    usage: { inputTokens: 1000, outputTokens: 300, cacheReadTokens: 8000, cacheWriteTokens: 5000 },
  },
}
// commandcode-claude 不在 pi-ai 目录里，应报 unpriced
listeners[0]({ header: { id: 's1' } }, ev)
await r.queue.flush()
console.log(`accepted=${r.stats.accepted} priced=${r.stats.priced} unpriced=${r.stats.unpriced}`)

console.log('\n=== 3. 用 anthropic provider 验证真计价 ===')
const ev2 = {
  seq: 9002, time: Date.now(), type: 'assistant/message',
  data: {
    turn: 1, step: 1,
    message: { source: { provider: 'anthropic', model: 'claude-haiku-4-5' } },
    stream: [],
    usage: { inputTokens: 1000, outputTokens: 300, cacheReadTokens: 8000, cacheWriteTokens: 5000 },
  },
}
listeners[0]({ header: { id: 's2' } }, ev2)
await r.queue.flush()
console.log(`priced=${r.stats.priced} totalMicro=${r.stats.totalMicro} (${r.stats.unpriced} unpriced)`)

console.log('\n=== 4. 命令输出 ===')
const summary = await commands[0].handler({ rawInput: '', attachments: [], signal: AbortSignal.abort() })
console.log(summary.text)
const panelRes = await commands[0].handler({ rawInput: '--json', attachments: [], signal: AbortSignal.abort() })
const panel = JSON.parse(panelRes.text)
console.log(`面板契约 ${panel.contract}；今日 ${panel.today.rows} 行 / ${panel.today.total}；详情分组 ${panel.details.map((g) => g.id).join(', ')}`)
const removed = await commands[0].handler({ rawInput: 'status', attachments: [], signal: AbortSignal.abort() })

console.log('\n=== 5. 诊断留痕 ===')
const lines = (await import('node:fs')).readFileSync(diag, 'utf8').trim().split('\n')
for (const l of lines) console.log(l)

/* ── 断言：失败即非 0 退出 ─────────────────────────── */

const failures = []
const check = (name, got, want) => {
  if (got !== want) failures.push(`${name}: 实际 ${got}，期望 ${want}`)
}

check('价表快照数', r.snapshots.length, 42)
check('规则总数', r.snapshots.reduce((n, s) => n + s.rules.length, 0), 2016)
check('事件接受数', r.stats.accepted, 2)
// 有 Command Code 目录时，commandcode-claude 也能计价 → 两行都算出
check('可计价行数', r.stats.priced, 1)
check('未计价行数', r.stats.unpriced, 1)
check('注册命令数', commands.length, 1)

// `/ledger` 摘要与 `/ledger --json` 面板数据必须含关键字段（ADR-0015）。
if (summary.kind !== 'success' || !summary.text.includes('今日')) failures.push('摘要缺今日花费')
if (r.stats.unpriced > 0 && !summary.text.includes('未计价')) failures.push('有未计价行但摘要未提示')
if (panel.contract !== 'dcl-panel/2') failures.push(`面板契约错误：${panel.contract}`)
const diagRows = (panel.details.find((g) => g.id === 'diagnostics')?.rows ?? []).map((x) => `${x.key}=${x.value}`).join('\n')
for (const probe of ['价表', '个池']) {
  if (!diagRows.includes(probe)) failures.push(`面板诊断缺「${probe}」`)
}
if (!panel.details.some((g) => g.id === 'ledger')) failures.push('面板详情缺账本组')
if (!panel.issues.some((i) => i.code === 'unpriced')) failures.push('面板首屏异常缺未计价提示')
if (removed.kind !== 'error') failures.push('`/ledger status` 子命令应已移除')

if (failures.length > 0) {
  console.error('\n失败：')
  for (const f of failures) console.error('  ' + f)
  process.exit(1)
}
console.log('\n全部断言通过。')
