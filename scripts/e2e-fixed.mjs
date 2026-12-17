#!/usr/bin/env node
/**
 * 端到端验收：把 fixed fixture 走完整链路，断言结果与独立实现一致。
 *
 * 与 real-data.test.js 的区别：
 *   - 那个依赖 `$HOME/.dsh/sessions` 的真实日志，CI 里没有，会 skip；
 *   - 这个用**固定 fixture**，任何机器上都能跑，因此能进 CI。
 *
 * fixture 是从真实会话里抽出的 usage 行（已脱敏），
 * 期望值由 `scripts/probe-micro-rounding.py` 的同一算法（Python Fraction）算出。
 *
 * 用法：
 *   node scripts/e2e-fixed.mjs
 * 退出码非 0 表示不一致。
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { toLedgerInput } from '../packages/cost-ledger/src/plugin/mapping.js'
import { createBucketSink } from '../packages/cost-ledger/src/ledger/write.js'
import { settle } from '../packages/cost-ledger/src/ledger/settle.js'
import { selectSnapshotFor } from '../packages/cost-ledger/src/pricing/select.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 固定价表：与 docs/archive/evidence/M1-schema-computation.md §4.6 一致。 */
const RATES = {
  'commandcode/deepseek/deepseek-v4.1-flash': { input: 0.15, output: 0.6, cacheRead: 0.003 },
  'commandcode/z-ai/glm-5.3-flash': { input: 0.15, output: 0.5, cacheRead: 0.03 },
  'commandcode/google/gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15 },
  'commandcode-claude/claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'commandcode-claude/claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'deepseek-account/deepseek-flash': { input: 0.3, output: 1.2, cacheRead: 0.006 },
}

/** 按 provider 组装快照（价的作用域是 (accountId, provider, model)，04 规则 11h）。 */
function buildSnapshots() {
  const byProvider = new Map()
  for (const [key, rates] of Object.entries(RATES)) {
    const i = key.indexOf('/')
    const provider = key.slice(0, i)
    const model = key.slice(i + 1)
    if (!byProvider.has(provider)) byProvider.set(provider, [])
    byProvider.get(provider).push({ model, rates })
  }
  return [...byProvider.entries()].map(([provider, models]) => ({
    id: 'v1',
    accountId: provider,
    provider,
    fetchedAt: '2026-11-01T00:00:00Z',
    rules: models.map((m) => ({
      id: `${provider}:${m.model}`,
      when: { model: [m.model] },
      rates: { tokens: m.rates },
    })),
  }))
}

const fixturePath = join(ROOT, 'scripts/fixtures/e2e-usage.json')
const rows = JSON.parse(readFileSync(fixturePath, 'utf8'))
const snapshots = buildSnapshots()

/** 模拟宿主事件：把 fixture 行包成 assistant/message。 */
const toEvent = (r) => ({
  seq: r.seq,
  time: Date.parse(r.ts),
  type: 'assistant/message',
  data: {
    turn: 1,
    step: 1,
    message: { source: { provider: r.provider, model: r.model } },
    stream: [],
    usage: r.usage,
  },
})


// 1) 映射
// 幂等键是 (sessionId, seq)。fixture 跨多个真实会话，seq 会重复，
// 所以每行必须用**它自己的**会话 id，不能统一用 'e2e'。
const mapped = []
for (const r of rows) {
  const m = toLedgerInput(toEvent(r), { header: { id: r.session } })
  if (!m.ok) {
    console.error(`映射失败 seq=${r.seq}: ${m.reason}`)
    process.exit(1)
  }
  mapped.push(m)
}

if (mapped.length !== rows.length) {
  console.error(`映射行数 ${mapped.length} ≠ fixture ${rows.length}`)
  process.exit(1)
}

// 2) 写桶（带计价）
const store = new Map()
const domain = {
  table: () => ({ get: (k) => store.get(k), put: async (k, v) => { store.set(k, v) } }),
}
const enrich = (row) => {
  const picked = selectSnapshotFor(snapshots, { provider: row.provider, at: row.ts })
  if (!picked.ok) return row
  const s = picked.snapshot
  const priced = settle({
    snapshot: s,
    model: row.model,
    usage: row.usage,
    snapshotRef: { accountId: s.accountId, provider: s.provider, id: s.id },
  })
  return priced.ok ? { ...row, pricing: priced.pricing, cost: priced.cost } : row
}
const sink = createBucketSink({ domain, enrich })
const w1 = await sink(mapped)

// 3) 重放，必须全部幂等
const w2 = await sink(mapped)

// 4) 汇总
const all = [...store.values()].flatMap((b) => b.entries)
const pricedRows = all.filter((e) => e.cost != null)
const totalMicro = pricedRows.reduce((n, e) => n + e.cost.micro, 0)

const expected = JSON.parse(readFileSync(join(ROOT, 'scripts/fixtures/e2e-expected.json'), 'utf8'))

const failures = []
const check = (name, got, want) => {
  if (got !== want) failures.push(`${name}: 实际 ${got}，期望 ${want}`)
}

check('写入行数', w1.written, expected.written)
check('重放写入行数', w2.written, 0)
check('重放跳过行数', w2.skipped, expected.written)
check('可计价行数', pricedRows.length, expected.pricedRows)
check('合计微单位', totalMicro, expected.totalMicro)
check('小时桶数', store.size, expected.buckets)

for (const f of failures) console.error(`ERROR ${f}`)
if (failures.length === 0) {
  console.log(
    `通过：${w1.written} 行 → ${store.size} 桶，合计 ${totalMicro} 微；` +
    `重放 ${w2.written} 写入 / ${w2.skipped} 跳过`,
  )
}
process.exit(failures.length === 0 ? 0 : 1)
