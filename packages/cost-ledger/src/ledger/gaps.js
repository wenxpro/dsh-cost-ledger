/**
 * 行级缺口（`LedgerGap`）的记账。
 *
 * 为什么单独有此模块：`provenance` 只能标注**已写入**的行，
 * 「本该有一行却没写成」它表达不了。缺口语义见 04-DATA §4 规则 13。
 *
 * 三个不变量：
 *   1. **不丢数**：`lostCount` 必须等于实际缺口。溢出丢一行记 1，
 *      写失败整批退回归 0（行还在队列里，下一轮会重试）。
 *   2. **可恢复性如实标注**：队列溢出丢的是内存里的行，会话日志里还在 →
 *      `recoverable: true`；storage 写入长期失败同样是可重放的。
 *   3. **永不阻塞**：记账失败只告警，不抛给调用方（R-9「账本不可用不该阻断会话」）。
 *
 * 纯逻辑 + 注入的 IO，可单测。
 */

/** `YYYYMM` 月桶键（04-DATA §2）。 */
export function monthKeyOf(ts) {
  const d = ts instanceof Date ? ts : new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}`
}

/**
 * 溢出窗口：用被丢行的时间范围表示。
 *
 * 只有一个瞬时（首行被丢）时 `from === to`——这是如实记录，
 * 不为了好看去编一个「前后各一分钟」的区间。
 */
function windowOf(rows) {
  const times = []
  for (const r of rows) {
    const t = r?.ts ?? r?.time
    const ms = t == null ? NaN : (t instanceof Date ? t.getTime() : new Date(t).getTime())
    if (Number.isFinite(ms)) times.push(ms)
  }
  if (times.length === 0) return null
  const from = Math.min(...times)
  const to = Math.max(...times)
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

/**
 * 构造 `LedgerGap`（04-DATA §3 的形状）。
 *
 * @param {'queue-overflow'|'write-failed'|'crash'|'backfill-skipped'} kind
 * @param {{ rows?: object[], lostCount?: number, at?: string, affectedBuckets?: string[], recoverable?: boolean }} info
 * @returns {object|null} 无法确定窗口时返回 null（不编造）
 */
export function makeLedgerGap(kind, { rows = [], lostCount, at, affectedBuckets, recoverable = true } = {}) {
  const count = lostCount ?? rows.length
  if (!Number.isSafeInteger(count) || count <= 0) return null

  const window = windowOf(rows)
  if (window == null) return null

  const gap = {
    at: at ?? new Date().toISOString(),
    kind,
    lostCount: count,
    window,
    recoverable,
  }
  if (affectedBuckets != null && affectedBuckets.length > 0) {
    gap.affectedBuckets = [...new Set(affectedBuckets)].sort()
  }
  return gap
}

/**
 * 把 `LedgerGap` 转成 audit 条目（`kind: 'ledger-gap'`）。
 *
 * 缺口本体放 `detail.gap`，而不是摊平进 `detail`：
 * `LedgerGap` 有 `window` / `lostCount` 这类结构化字段，摊平会与
 * `AuditEntry` 的顶层字段（`at` / `kind`）撞名，读的时候分不清谁是谁。
 */
export function auditEntryOf(gap, { id, at = gap.at } = {}) {
  const month = monthKeyOf(at)
  return {
    id: id ?? `ledger-gap:${at}:${month}`,
    at,
    kind: 'ledger-gap',
    actor: 'system',
    reason: gap.kind,
    detail: { gap },
  }
}

/**
 * 把一批 audit 条目并入月桶并写回。
 *
 * 与 `createBucketSink` 同一套读-改-写语义：`put` 整条替换，
 * 所以必须先 `get` 再拼 `entries`。写入失败**向上抛**——
 * 调用方（`createGapRecorder`）负责决定是否降级。
 */
export async function appendAudit(domain, entries) {
  if (!domain) throw new TypeError('appendAudit: domain is required')
  if (!Array.isArray(entries) || entries.length === 0) return { written: 0 }

  const table = domain.table('audit')
  const groups = new Map()
  for (const e of entries) {
    const key = monthKeyOf(e.at)
    if (key == null) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(e)
  }

  let written = 0
  for (const [month, rows] of groups) {
    const bucket = table.get(month) ?? { month, entries: [] }
    await table.put(month, { ...bucket, entries: bucket.entries.concat(rows) })
    written += rows.length
  }
  return { written }
}

/**
 * 读回最近的 audit 条目。
 *
 * 切换统计**从审计推导**而不是单独存一个计数器——
 * 审计已经因为别的理由必须存在，再存一份就有两个真相。
 * 代价是每次统计要扫一遍当天的条目，但一天最多几十条。
 *
 * 返回按 `at` 升序；`months` 可指定要读的月桶（缺省读全部已有键）。
 * 读失败向上抛：调用方需要知道「查不到」与「查到了 0 条」的区别——
 * 把不可读当成 0 会让统计静默失真。
 *
 * @param {object} domain
 * @param {{ months?: string[] }} [opts]
 * @returns {Promise<object[]>}
 */
export async function readAudit(domain, { months } = {}) {
  if (!domain) throw new TypeError('readAudit: domain is required')
  const table = domain.table('audit')

  const keys = Array.isArray(months) ? months : listAuditMonths(table)
  const out = []
  for (const key of keys) {
    const bucket = table.get(key)
    for (const e of bucket?.entries ?? []) out.push(e)
  }

  return out.sort((a, b) => String(a?.at ?? '').localeCompare(String(b?.at ?? '')))
}

/**
 * 已有月桶的键。
 *
 * **列举失败必须向上抛**：`readAudit` 的契约写着「读失败向上抛，调用方需要
 * 知道『查不到』与『查到了 0 条』的区别」，而这里把失败吞成 `[]` 正好抹掉
 * 这个区别——宿主表列举不了时，调用方会拿到一个「没有审计」的假结论，
 * 切换统计随之静默失真。
 *
 * 宿主表压根不提供 `keys()` 也算「读不了」，同样上抛。
 */
function listAuditMonths(table) {
  if (typeof table?.keys !== 'function') {
    throw new TypeError('readAudit: 宿主 audit 表不支持列举（缺 keys()），无法确定要读哪些月桶')
  }
  return [...table.keys()]
}

/**
 * 创建一个缺口记录器：把 `LedgerGap` 转成 audit 并写盘。
 *
 * 设计取舍：**不缓冲**。缺口是低频事件（溢出/写失败），而它本身记录的是
 * 「丢了多少行」——再引入一层可能丢东西的队列就自相矛盾了。
 *
 * `domain` 可为 null（dryRun 或 storage 未打开）：此时只计数不写，
 * 并把最近一次缺口留在 `last` 供面板诊断分组展示。
 */
export function createGapRecorder({ domain = null, getDomain, logger, now = () => new Date(), onRecord } = {}) {
  const stats = { gaps: 0, lostCount: 0, writeFailures: 0 }
  let last = null
  let seq = 0

  // `domain` 在插件里是异步打开的，创建记录器时还没拿到。
  // 因此允许传 `getDomain()` 现取，而不是在创建那一刻快照 null。
  const domainOf = () => (typeof getDomain === 'function' ? getDomain() : domain)

  function record(gap) {
    if (gap == null) return null
    stats.gaps += 1
    stats.lostCount += gap.lostCount
    last = gap

    const entry = auditEntryOf(gap, {
      id: `ledger-gap:${gap.at}:${++seq}`,
      at: gap.at,
    })
    onRecord?.(entry, gap)

    const target = domainOf()
    if (target == null) return gap

    // 不 await：调用方（队列回调）不能因为审计写盘而被拖住。
    Promise.resolve()
      .then(() => appendAudit(target, [entry]))
      .catch((error) => {
        stats.writeFailures += 1
        logger?.warn?.(`[cost-ledger] ledger-gap audit write failed: ${String(error?.message ?? error)}`)
      })
    return gap
  }

  return {
    record,
    stats,
    get last() { return last },
    /** 队列溢出回调：一次丢一行，逐条记（`lostCount` 与丢的行数一致）。 */
    onOverflow({ dropped } = {}) {
      if (dropped == null) return null
      return record(makeLedgerGap('queue-overflow', { rows: [dropped], at: now().toISOString() }))
    },
    /**
     * 写失败**只在行被真正放弃时**才记缺口。
     *
     * 队列在 flush 失败时会把整批退回并重试，此刻并没有丢——记一条
     * `lostCount: 0` 的缺口既失真又会让 KPI-1 的差额算错。
     * 真正的缺口出现在关闭时最后一次 flush 仍失败：调用方用
     * `queue.size` 作为 `lostCount` 传进来。
     */
    onAbandoned(rows, { kind = 'write-failed', at } = {}) {
      if (!Array.isArray(rows) || rows.length === 0) return null
      return record(makeLedgerGap(kind, { rows, at: at ?? now().toISOString() }))
    },
  }
}
