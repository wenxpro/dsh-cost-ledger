#!/usr/bin/env node
/**
 * KPI-1 覆盖率抽样（AC-DATA-05）。
 *
 * 分母 = 真实会话日志里带 usage 的 `assistant/message` 行数
 * 分子 = `costStatistics` 为真的账本行数（估算行与缺口行不入）
 *
 * 用法：
 *   python3 scripts/export-real-usage.py --out /tmp/real-usage.json
 *   node scripts/measure-coverage.mjs /tmp/real-usage.json [--manual 配置文件] [--official 目录]
 *
 * 不给 `--official` 时只用宿主目录——这正是默认配置，
 * 也是真实用户第一次装上插件时的状态（覆盖率会很低，这是**预期**：
 * 宿主目录不认识 `commandcode` 这类自建网关）。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname
const { settle } = await import(join(ROOT, 'packages/cost-ledger/src/ledger/settle.js'))
const { selectSnapshotFor } = await import(join(ROOT, 'packages/cost-ledger/src/pricing/select.js'))
const { capabilities } = await import(join(ROOT, 'packages/cost-ledger/src/ledger/capabilities.js'))
const { buildSnapshots } = await import(join(ROOT, 'packages/cost-ledger/src/index.js'))
const { classifyWindow } = await import(join(ROOT, 'packages/cost-ledger/src/domain/window.js'))

const usagePath = process.argv[2]
const manualFlag = process.argv.indexOf('--manual')
const manualPath = manualFlag > 0 ? process.argv[manualFlag + 1] : null
const officialFlag = process.argv.indexOf('--official')
const officialDir = officialFlag > 0 ? process.argv[officialFlag + 1] : null

if (!usagePath || !existsSync(usagePath)) {
  console.error('用法：node scripts/measure-coverage.mjs <real-usage.json> [--manual <file>] [--official <dir>]')
  process.exit(2)
}

const rows = JSON.parse(readFileSync(usagePath, 'utf8'))
const catalogDir = process.env.PI_AI_CATALOG_DIR
  ?? join(process.env.HOME ?? '', '.dsh/profiles/node_modules/@earendil-works/pi-ai/dist/providers/data')

const readDir = (dir) => {
  const out = {}
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json') || f.startsWith('.')) continue
    out[f.slice(0, -5)] = JSON.parse(readFileSync(join(dir, f), 'utf8'))
  }
  return out
}

const manual = manualPath ? JSON.parse(readFileSync(manualPath, 'utf8')) : null
const snapshots = buildSnapshots(
  {
    catalogDir,
    ...(officialDir ? { officialPricesDir: officialDir } : {}),
    ...(manual ? { manual } : {}),
  },
  { readDir, onShapeError: (e) => console.error('形状被拒:', e.provider, e.detail) },
)

/**
 * 分时价判定：`settle` 的 `window` 来自上下文，而不是从行里推。
 *
 * 真实账本行带 `ts`，据此判定当刻属于 peak 还是 offPeak——
 * 这正是 R-1 的用途。没有 `ts` 时退回 `offPeak`（非高峰占 17/24 小时，
 * 且抓取到的表内价就是非高峰价，兜底选它偏差最小）。
 */
const windowOf = (r) => {
  const ts = r.ts ?? r.timestamp
  if (!ts) return 'offPeak'
  try {
    return classifyWindow(PEAK_CONFIG, new Date(ts))
  } catch {
    return 'offPeak'
  }
}

/**
 * 官方页给出的高峰时段：01–04 与 06–10 UTC，周一至周五。
 *
 * 这是 commandcode 官方定价页写的口径（`peak ... 01–04 & 06–10 UTC, Mon–Fri`）。
 * 所以非高峰 = 工作日 00–01、04–06、10–24，加上全天周末。
 *
 * **跨午夜必须写 `to: '00:00'`，不能写 `'24:00'`**：R-1 的时间只接受 00:00–23:59，
 * `24:00` 会让整组窗口被校验拒绝，而 `classifyWindow` 在校验失败时退化为
 * `peak`（保守方向）——不报错，但所有行都按高峰价算。
 * 这个坑真实踩过：19:52 周三本应是 offPeak，却被判成 peak。
 */
const PEAK_CONFIG = {
  tz: 'UTC',
  offPeak: [
    { days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '00:00', to: '01:00' },
    { days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '04:00', to: '06:00' },
    { days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '10:00', to: '00:00' },
    { days: ['SA', 'SU'], allDay: true },
  ],
}

let denominator = 0
let numerator = 0
const reasons = {}
const byPair = {}

for (const r of rows) {
  denominator += 1
  const key = `${r.provider}/${r.model}`
  const pair = (byPair[key] ??= { total: 0, priced: 0 })
  pair.total += 1

  const usage = { tokens: { input: r.input, output: r.output } }
  if (r.cacheRead > 0) usage.tokens.cacheRead = r.cacheRead
  if (r.cacheWrite > 0) usage.tokens.cacheWrite = r.cacheWrite

  const picked = selectSnapshotFor(snapshots, { provider: r.provider, at: Date.now() })
  if (!picked.ok) {
    reasons[picked.reason] = (reasons[picked.reason] ?? 0) + 1
    continue
  }

  const priced = settle({
    snapshot: picked.snapshot,
    model: r.model,
    usage,
    window: windowOf(r),
    snapshotRef: {
      accountId: picked.snapshot.accountId,
      provider: picked.snapshot.provider,
      id: picked.snapshot.id,
    },
  })
  if (!priced.ok) {
    reasons[priced.code] = (reasons[priced.code] ?? 0) + 1
    continue
  }

  if (capabilities({ cost: priced.cost, usage, provenance: {} }).costStatistics) {
    numerator += 1
    pair.priced += 1
  } else {
    reasons['capabilities-false'] = (reasons['capabilities-false'] ?? 0) + 1
  }
}

const pct = denominator === 0 ? 0 : (numerator / denominator) * 100
const srcLabel = [
  '宿主目录',
  officialDir ? `official(${officialDir})` : null,
  manualPath ? `manual(${manualPath})` : null,
].filter(Boolean).join(' + ')
console.log(`价源：${srcLabel}`)
console.log(`覆盖率：${numerator}/${denominator} = ${pct.toFixed(2)}%  （KPI-1 要求 ≥ 99%）`)
if (Object.keys(reasons).length > 0) console.log('未计入原因：', JSON.stringify(reasons, null, 2))
console.log('按 provider/model：')
for (const [key, v] of Object.entries(byPair).sort((a, b) => b[1].total - a[1].total)) {
  console.log(`  ${String(v.total).padStart(4)} 行  ${(v.priced / v.total * 100).toFixed(1).padStart(5)}%  ${key}`)
}

// 覆盖率不达标时以非零退出，便于 CI 或手工检查据此判断。
process.exit(pct >= 99 ? 0 : 1)
