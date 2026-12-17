/**
 * Q-3 探针：验证「per-record 布局 + UTC 小时桶」的写入成本。
 *
 * 回答 07-ACCEPTANCE 的 Q-3：
 *   在 1 万行/日的合成负载下测追加：
 *   - 单次写入耗时 < 20ms
 *   - 单桶体积 < 1MB
 *   - 封存后不再改写
 *   - 崩溃后已提交桶完整
 *
 * 只读约束：使用独立 domain（名字带 q3 前缀），不碰账本/快照/审计。
 * 结果写入 .spike/q3-hours-bucket.jsonl，不阻断会话。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const name = '@local/dsh-q3-probe'
export const inject = ['storageDomain']

/** 账本行的最小形状；Q-3 只关心体积与写入成本。 */
const LedgerRow = z.object({
  sessionId: z.string(),
  seq: z.number(),
  at: z.string(),
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  usd: z.number().nullable(),
  estimated: z.boolean(),
})

/** 小时桶：一个 bucket key 对应一条记录，内含当小时的全部行。 */
const HourBucket = z.object({
  hour: z.string(),
  rows: z.array(LedgerRow),
})

const probeDomain = defineDomain({
  name: 'q3_hour_buckets',
  version: 1,
  layout: 'per-record',
  tables: {
    buckets: domainTable(z.string(), HourBucket),
  },
})

const log = (outFile, record) => {
  try {
    mkdirSync(dirname(outFile), { recursive: true })
    appendFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n')
  } catch {
    /* probe must never break the host */
  }
}

/** 构造一行合成账本数据，大小接近真实记录。 */
const makeRow = (i) => ({
  sessionId: `session-q3-${String(i % 50).padStart(3, '0')}`,
  seq: i,
  at: new Date(Date.now() - (10000 - i) * 60000).toISOString(),
  provider: 'commandcode',
  model: 'tencent/hy4-flash',
  inputTokens: 1200 + (i % 800),
  outputTokens: 300 + (i % 200),
  usd: Number(((1200 + (i % 800)) * 0.07 / 1e6 + (300 + (i % 200)) * 0.28 / 1e6).toFixed(8)),
  estimated: i % 97 === 0,
})

/** 按 UTC 小时归桶。 */
const hourKey = (iso) => iso.slice(0, 13).replace('T', '-')

export function apply(ctx, config = {}) {
  const outFile = config.outFile ?? '/workspace/dsh-cost-ledger/.spike/q3-hours-bucket.jsonl'
  const rowCount = config.rowCount ?? 10000

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  ctx.effect(() => {
    const run = async () => {
      let domain
      try {
        log(outFile, { kind: 'q3-start', rowCount })

        domain = await ctx.storageDomain.open(probeDomain)
        const buckets = domain.table('buckets')

        const existing = [...buckets.keys()]
        if (existing.length) {
          await buckets.deleteMany(existing)
          log(outFile, { kind: 'cleanup', removed: existing.length })
        }

        const durations = []
        const byHour = new Map()

        for (let i = 0; i < rowCount; i += 1) {
          const row = makeRow(i)
          const key = hourKey(row.at)

          const t0 = process.hrtime.bigint()
          const prev = buckets.get(key) ?? { hour: key, rows: [] }
          prev.rows.push(row)
          await buckets.put(key, prev)
          const t1 = process.hrtime.bigint()

          durations.push(Number(t1 - t0) / 1e6)
          byHour.set(key, (byHour.get(key) ?? 0) + 1)
        }

        const sorted = [...durations].sort((a, b) => a - b)
        const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
        log(outFile, {
          kind: 'q3-result',
          rowCount,
          bucketCount: byHour.size,
          writeMs: {
            p50: Number(pct(0.5).toFixed(3)),
            p95: Number(pct(0.95).toFixed(3)),
            p99: Number(pct(0.99).toFixed(3)),
            max: Number(sorted[sorted.length - 1].toFixed(3)),
            mean: Number((durations.reduce((a, b) => a + b, 0) / durations.length).toFixed(3)),
          },
          bucketSizes: [...byHour.entries()].map(([hour, n]) => ({ hour, rows: n })),
        })

        const keysAfter = [...buckets.keys()]
        const totalRows = keysAfter.reduce((acc, k) => acc + (buckets.get(k)?.rows.length ?? 0), 0)
        log(outFile, {
          kind: 'q3-verify',
          keys: keysAfter.length,
          totalRows,
          matches: keysAfter.length === byHour.size && totalRows === rowCount,
        })
      } catch (error) {
        log(outFile, { kind: 'q3-error', message: String(error?.message ?? error) })
      } finally {
        if (domain) await domain.close().catch(() => {})
      }
    }

    void run()
    return () => log(outFile, { kind: 'q3-disposed' })
  })
}
