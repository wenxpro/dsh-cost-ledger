/**
 * KPI-5 基准：`decide()` 的耗时分布（AC-PERF-01）。
 *
 * 判据：`p99 < 5ms`。
 *
 * 为什么单独写基准而不是用普通单测的耗时：`node --test` 的报告里那个数字
 * 包含模块加载与断言开销，与「决策本身的成本」不是一回事。这里只计
 * `selectRoute()` 的同步耗时，并且**用真实规模的配置**（多角色、多池、
 * 有审计历史）——空配置跑出来的数字没有参考价值。
 *
 * 注意：基准在 CI 机器上会有噪声，所以判据留了较大余量（5ms 对实测的
 * 数十微秒），它守的是「数量级不能变」，不是「精确性能」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectRoute } from '../src/domain/route.js'

/** 贴近真实形态的配置：3 个角色 × 2 条路线 + 2 个账户 × 2 个池。 */
function realisticConfig() {
  const route = (p, m) => ({ provider: p, model: m })
  return {
    routes: {
      execute: {
        preferred: route('commandcode', 'tencent/hy4-flash'),
        recommended: route('commandcode', 'z-ai/glm-5.3-flash'),
      },
      design: {
        preferred: route('commandcode', 'anthropic/claude-sonnet-5'),
        recommended: route('commandcode', 'openai/gpt-6'),
      },
      review: {
        preferred: route('commandcode', 'tencent/hy4-flash'),
        recommended: route('commandcode', 'z-ai/glm-5.3-flash'),
      },
    },
    accounts: [
      {
        id: 'cc',
        providers: ['commandcode'],
        pools: [
          { id: 'cc-sub', covers: ['tencent/hy4-flash'], periodEnd: '2099-01-01T00:00:00.000Z' },
          { id: 'cc-api', kind: 'api' },
        ],
      },
      { id: 'or', providers: ['openrouter'], pools: [{ id: 'or-api', kind: 'api' }] },
    ],
    policy: { enabled: true, lane: 'auto', maxSwitchesPerDay: 4 },
  }
}

/** 造 N 条当日审计：真实场景里一天最多几十条切换。 */
function auditHistory(n) {
  const out = []
  for (let i = 0; i < n; i++) {
    out.push({
      id: `sw-${i}`,
      at: '2026-12-04T10:00:00.000Z',
      kind: 'switch',
      actor: 'system',
      reason: 'window',
      sessionId: 'sess-bench',
    })
    // 掺入非 switch 条目，模拟真实审计里还有 refresh / seam-missing / gap。
    out.push({
      id: `other-${i}`,
      at: '2026-12-04T10:00:00.000Z',
      kind: 'refresh',
      actor: 'system',
    })
  }
  return out
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, i)]
}

test('KPI-5：decide() p99 < 5ms（真实规模配置）', () => {
  const cfg = realisticConfig()
  const audit = auditHistory(40)
  const call = () => selectRoute({
    role: 'execute',
    window: 'offPeak',
    routes: cfg.routes,
    policy: cfg.policy,
    accounts: cfg.accounts,
    current: { provider: 'commandcode', model: 'z-ai/glm-5.3-flash' },
    auditEntries: audit,
    sessionId: 'sess-bench',
    localDate: '2026-12-04',
    maxSwitchesPerDay: 4,
    contextTokens: 8_000,
    cachePrefixProtectTokens: 32_768,
    sessionStarted: false,
    switchOnSteering: false,
    now: Date.parse('2026-12-04T10:00:00.000Z'),
  })

  // 预热：让 JIT 与 Intl 缓存就位，否则前几次会被算进去。
  // `localDateOf()` 里的 `Intl.DateTimeFormat` 构造很贵，真实运行时只在
  // 每次决策调一次——这里必须如实计入，不能因为想好看而预先算好。
  for (let i = 0; i < 200; i++) call()

  const samples = []
  const iterations = 2000
  for (let i = 0; i < iterations; i++) {
    const t0 = process.hrtime.bigint()
    call()
    const t1 = process.hrtime.bigint()
    samples.push(Number(t1 - t0) / 1e6) // ns → ms
  }

  samples.sort((a, b) => a - b)
  const p50 = percentile(samples, 50)
  const p99 = percentile(samples, 99)
  const max = samples[samples.length - 1]

  // 打印出来供证据文档引用（`node --test` 会保留控制台输出）。
  console.log(`KPI-5 decide(): p50=${p50.toFixed(4)}ms p99=${p99.toFixed(4)}ms max=${max.toFixed(4)}ms (n=${iterations})`)

  assert.ok(p99 < 5, `p99 应 < 5ms，实测 ${p99.toFixed(4)}ms`)
})

test('KPI-5：没有审计历史时更快（P-03 计数不扫空表）', () => {
  const cfg = realisticConfig()
  const call = () => selectRoute({
    role: 'execute',
    window: 'offPeak',
    routes: cfg.routes,
    policy: cfg.policy,
    accounts: cfg.accounts,
    current: { provider: 'commandcode', model: 'z-ai/glm-5.3-flash' },
    auditEntries: [],
    sessionId: 'sess-bench',
    localDate: '2026-12-04',
    now: Date.parse('2026-12-04T10:00:00.000Z'),
  })

  for (let i = 0; i < 200; i++) call()
  const samples = []
  for (let i = 0; i < 1000; i++) {
    const t0 = process.hrtime.bigint()
    call()
    samples.push(Number(process.hrtime.bigint() - t0) / 1e6)
  }
  samples.sort((a, b) => a - b)
  const p99 = percentile(samples, 99)
  console.log(`KPI-5 decide() 空审计: p99=${p99.toFixed(4)}ms`)
  assert.ok(p99 < 5, `空审计时 p99 也应 < 5ms，实测 ${p99.toFixed(4)}ms`)
})
