/**
 * 账本写入：把队列里的行并入小时桶。
 *
 * 存储布局见 04-DATA §2：`cost_ledger` domain 的 `buckets` 表键是 `YYYYMMDDHH`（UTC），
 * 值是 `{ hour, sealed, entries[] }`。选小时桶是因为 single 布局会在每次追加时
 * 重写整份账本（ADR-0009）。
 *
 * **单写者**：宿主的单元不串行化并发写（`subsystems/storage.md:47`），
 * 顺序由调用方保证。所以本模块只应由 `queue.js` 的单一 flush 链调用，
 * 不自带并发控制。
 *
 * **幂等**：桶内已有 `(sessionId, seq)` 时跳过——重放与回填都不会重复。
 *
 * 不 import 宿主：`domain` 由调用方传入，测试里可以传假的。
 */

import { resolvePoolAttribution, withPoolProvenance } from './pool-attribution.js'

/** 事件时间 → 小时桶键（UTC）。粒度为 P-18（1 小时，UTC）。 */
export function hourKey(ts) {
  const d = ts instanceof Date ? ts : new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}`
}

/** 一行入账所需的最小字段，用来判断是否可写。 */
export function isWritableRow(row) {
  return (
    typeof row?.sessionId === 'string' && row.sessionId.length > 0 &&
    Number.isSafeInteger(row?.seq) &&
    typeof row?.ts === 'string' && row.ts.length > 0 &&
    typeof row?.provider === 'string' &&
    typeof row?.model === 'string' &&
    row?.usage?.tokens != null
  )
}

/**
 * 把一行映射到 `LedgerEntry`。
 *
 * 注意**不是**在写时才计价：`pricing` / `cost` 必须由调用方用 `settle()`
 * 先算好并随行带过来。这里只做形状转换，不查快照——
 * 否则「写入时定稿」（R-6）就破了。
 */
/**
 * 按 IANA 时区把 ISO 时刻换算成 `YYYY-MM-DD`。
 *
 * **不能**对 UTC ISO 直接 `slice(0, 10)`——那在非 UTC 时区会差一天，
 * 而 `localDate` 是写入时定稿的字段，事后无法修正（04 §4 规则 1）。
 */
export function localDateOf(ts, timeZone = 'UTC') {
  const d = ts instanceof Date ? ts : new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d)
    return parts
  } catch {
    return d.toISOString().slice(0, 10)
  }
}

export function toLedgerEntry(row, { role, lane, window, localDate, timeZone = 'UTC', accounts, now } = {}) {
  const tokens = row.usage.tokens
  const usage = { tokens: { input: tokens.input ?? 0, output: tokens.output ?? 0 } }
  if (tokens.cacheRead) usage.tokens.cacheRead = tokens.cacheRead
  if (tokens.cacheWrite) usage.tokens.cacheWrite = tokens.cacheWrite
  if (tokens.imageOutput) usage.tokens.imageOutput = tokens.imageOutput

  // R-6 池归属：写入时定稿，之后不重算（04-DATA §4 规则 1）。
  // 只有无法唯一确定时才标 `provenance.poolId`，否则按池对账永远不可用。
  // `accounts` 可由调用方显式给，也可随行携带（sink 的 enrich 把它挂在行上，
  // 避免让 `createBucketSink` 多一个与账本无关的配置参数）。
  const attribution = resolvePoolAttribution(
    { provider: row.provider, model: row.model },
    accounts ?? row.accounts ?? [],
    { now: now ?? (Date.parse(String(row.ts ?? '')) || Date.now()) },
  )
  const provenance = withPoolProvenance(row.provenance, attribution)

  return {
    sessionId: row.sessionId,
    seq: row.seq,
    ts: row.ts,
    localDate: localDate ?? localDateOf(row.ts, timeZone),
    // R-10/R-2 在入队时已解析好，随行带过来；缺省才是 unknown。
    role: role ?? row.role ?? 'unknown',
    lane: lane ?? row.lane ?? 'unknown',
    // 时段与 lane 一样在入队时定稿，之后不重算（04-DATA §4 规则 1）。
    // 缺失时留 undefined 而不是编一个 'peak'——编出来的时段会被当成事实。
    window: window ?? row.window,
    route: { provider: row.provider, model: row.model },
    accountId: attribution.accountId,
    poolId: attribution.poolId,
    poolState: attribution.poolState,
    usage,
    pricing: row.pricing ?? null,
    cost: row.cost ?? null,
    shadowCost: row.shadowCost ?? null,
    ...(row.baseline != null && typeof row.baseline === 'object'
      && typeof row.baseline.provider === 'string' && row.baseline.provider !== ''
      && typeof row.baseline.model === 'string' && row.baseline.model !== ''
      ? {
        baseline: {
          provider: row.baseline.provider,
          model: row.baseline.model,
          ...(typeof row.baseline.candidateId === 'string' && row.baseline.candidateId !== ''
            ? { candidateId: row.baseline.candidateId }
            : {}),
        },
      }
      : {}),
    source: row.source ?? 'live',
    // 自代理归因与路线来源：只在有值时写，缺省与「未知」等价（04 规则 11）。
    ...(row.origin === 'subagent' ? { origin: 'subagent' } : {}),
    ...(typeof row.parentSession === 'string' && row.parentSession !== '' ? { parentSession: row.parentSession } : {}),
    ...(Number.isSafeInteger(row.delegationDepth) && row.delegationDepth >= 0 ? { delegationDepth: row.delegationDepth } : {}),
    ...(row.routeSource === 'plugin' || row.routeSource === 'host' ? { routeSource: row.routeSource } : {}),
    // 偏好模式（ADR-0014）实际选中的候选 id；旧槽位模式缺省不写。
    ...(typeof row.candidateId === 'string' && row.candidateId !== '' ? { candidateId: row.candidateId } : {}),
    // 降级标注必须随行落盘，否则 capabilities() 读不到来源（R-6a）。
    // 但空对象与缺省等价（04-DATA 规则 11）：写 `provenance: {}` 会让每行多出
    // 空壳字段，AC-DATA-12 要求「行体积与无该字段时一致」。
    ...(provenance && Object.keys(provenance).length > 0
      ? { provenance }
      : {}),
  }
}

/**
 * 创建一个 sink，把批次并入小时桶。
 *
 * @param {object} opts
 * @param {{ table: (name: string) => { get: Function, put: Function } }} opts.domain 已打开的 ledger domain
 * @param {(row) => object} [opts.enrich] 行增强（补 role/lane/pricing/ledger）
 * @returns {(batch: object[]) => Promise<{written:number, skipped?:number, error?:string}>}
 */
export function createBucketSink({ domain, enrich, timeZone = 'UTC' } = {}) {
  if (!domain) throw new TypeError('createBucketSink: domain is required')

  return async function sink(batch) {
    if (!Array.isArray(batch) || batch.length === 0) return { written: 0, skipped: 0 }

    // 按小时桶分组；同一批可能跨小时（flush 间隔大于整点）。
    const groups = new Map()
    let invalid = 0

    for (const row of batch) {
      const prepared = enrich ? enrich(row) : row
      if (!isWritableRow(prepared)) { invalid += 1; continue }
      const key = hourKey(prepared.ts)
      if (key == null) { invalid += 1; continue }
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(prepared)
    }

    const table = domain.table('buckets')
    let written = 0
    let dup = 0

    for (const [hour, rows] of groups) {
      // 读-改-写：宿主的 `put` 是整条替换，不是部分合并。
      let bucket = table.get(hour)
      if (bucket == null) bucket = { hour, sealed: false, entries: [] }

      // 封存的桶不再追加（04 §4 规则 3）。迟到行应走 backfill 路径。
      if (bucket.sealed) { dup += rows.length; continue }

      const seen = new Set(bucket.entries.map((e) => `${e.sessionId}:${e.seq}`))
      const fresh = []
      for (const row of rows) {
        const k = `${row.sessionId}:${row.seq}`
        if (seen.has(k)) { dup += 1; continue }
        seen.add(k)
        fresh.push(toLedgerEntry(row, { accounts: row.accounts ?? [], timeZone }))
      }

      if (fresh.length === 0) continue

      await table.put(hour, { ...bucket, entries: bucket.entries.concat(fresh) })
      written += fresh.length
    }

    return { written, skipped: invalid + dup }
  }
}
