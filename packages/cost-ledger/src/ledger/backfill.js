/**
 * 回填（backfill）：从历史会话日志重建账本（04-DATA §7）。
 *
 * 两个目的：① 插件装上第一天就有历史曲线；② 存储损坏后的重建。
 *
 * 四条硬约束：
 *   1. **幂等**：与在线写入共用 `(sessionId, seq)`；已存在的行跳过，
 *      重复执行不产生重复（AC-DATA-10 的判据）。
 *   2. **只读历史**：用 `readColdSessionLog`（03 §1 已登记「已用」），
 *      它明确不夺权、不改存储。
 *   3. **不编造未知**：当时的 `role`/`lane`/`poolState` 不可知 →
 *      `'unknown'`/`null`，并在 `provenance` 标 `inferred`。
 *   4. **单飞**：并发触发复用同一个 run。
 *
 * 纯逻辑 + 注入的 IO，可脱离宿主单测。
 */

import { toLedgerInput } from '../plugin/mapping.js'

/**
 * 把一条历史事件转成回填行。
 *
 * 与在线路径的区别：
 *   - `source: 'backfill'`；
 *   - `role`/`lane` 一律 `unknown`，并在 `provenance` 标 `inferred`
 *     （在线路径能从 `session.header.cwd` + R-10 现场推导，历史日志里没有当时的配置）；
 *   - `poolState` 为 `null`（当时的池状态不可知）。
 *
 * @param {object} event
 * @param {object} session `{ header: { id, cwd? } }`
 * @returns {{ok: true, row: object} | {ok: false, reason: string}}
 */
export function toBackfillRow(event, session) {
  const input = toLedgerInput(event, session)
  if (!input.ok) return { ok: false, reason: input.reason, estimateInput: input.estimateInput }

  return {
    ok: true,
    row: {
      ...input,
      source: 'backfill',
      role: 'unknown',
      lane: 'unknown',
      poolState: null,
      provenance: {
        role: { from: 'inferred', by: 'backfill/no-session-metadata' },
        lane: { from: 'inferred', by: 'backfill/no-session-metadata' },
      },
    },
  }
}

/**
 * 执行一次回填。
 *
 * @param {object} opts
 * @param {(sessionId: string) => Promise<object[]>} opts.readSession
 *   读一个会话的完整事件流（宿主侧封装 `readColdSessionLog`）
 * @param {() => Promise<string[]>} [opts.listSessions] 枚举会话 id；缺省不从日志发现
 * @param {string[]} [opts.sessions] 显式指定要回填的会话
 * @param {(rows: object[]) => Promise<{written: number, skipped?: number}>} opts.write
 *   写入一批行（复用 `createBucketSink`）
 * @param {(row: object) => object} [opts.enrich] 补 `pricing`/`cost`
 * @param {(row: object) => string} [opts.existingKeys] 取已有行的键，用于去重
 * @param {number} [opts.batchSize] 每批写多少行
 * @returns {Promise<object>} 报告
 */
export async function runBackfill({
  readSession,
  listSessions,
  sessions,
  write,
  enrich,
  existingKeys,
  batchSize = 200,
  onProgress,
} = {}) {
  if (typeof readSession !== 'function') throw new TypeError('runBackfill: readSession is required')
  if (typeof write !== 'function') throw new TypeError('runBackfill: write is required')

  const ids = sessions ?? (listSessions ? await listSessions() : [])
  const report = {
    sessions: ids.length,
    scanned: 0,
    events: 0,
    messages: 0,
    added: 0,
    skippedExisting: 0,
    skippedOther: 0,
    unattributable: 0,
    written: 0,
    errors: [],
    skipReasons: Object.create(null),
  }

  // 已有键只在启动时取一次：回填期间不会有新的在线写入（单飞），
  // 且每次 batch 后自己把新键加进去，不必反复扫全表。
  const seen = new Set(existingKeys?.() ?? [])

  let batch = []
  const flushBatch = async () => {
    if (batch.length === 0) return
    const rows = enrich ? batch.map((r) => enrich(r)) : batch
    const r = await write(rows)
    report.written += r?.written ?? 0
    batch = []
  }

  for (const id of ids) {
    let events
    try {
      events = await readSession(id)
    } catch (error) {
      // 单个会话读不出来不该中断整次回填——报告里记下来即可。
      report.errors.push({ sessionId: id, error: String(error?.message ?? error) })
      continue
    }

    report.scanned += 1
    report.events += events.length

    for (const event of events) {
      if (event?.type !== 'assistant/message') continue
      report.messages += 1

      const r = toBackfillRow(event, { header: { id } })
      if (!r.ok) {
        // 缺 usage 的历史消息：无法可靠估算（没有当时的 tokenMeter 语义），
        // 记为「无法归因」而不是编一个数。
        if (r.reason === 'no-usage') report.unattributable += 1
        else report.skippedOther += 1
        report.skipReasons[r.reason] = (report.skipReasons[r.reason] ?? 0) + 1
        continue
      }

      if (r.row.provider == null || r.row.model == null) {
        report.unattributable += 1
        continue
      }

      const key = `${r.row.sessionId}:${r.row.seq}`
      if (seen.has(key)) {
        report.skippedExisting += 1
        continue
      }
      seen.add(key)

      report.added += 1
      batch.push(r.row)
      if (batch.length >= batchSize) {
        await flushBatch()
        onProgress?.(report)
      }
    }
  }

  await flushBatch()

  // 「报告数字与实际一致」是可验判据，拆成两条能独立证伪的等式：
  //   ① 每条消息都恰好落到一个分类里（不重不漏）
  //   ② 声称「新增」的行数等于实际写成功的行数
  const classified = report.added + report.skippedExisting + report.skippedOther + report.unattributable
  report.consistent = classified === report.messages && report.written === report.added

  return report
}

/**
 * 单飞包装：并发调用复用同一个 Promise（04-DATA §7）。
 *
 * 回填会读大量历史、写大量行，两个并发 run 除了重复劳动还会互相踩
 * 去重集合。单飞是这里唯一正确的并发语义。
 */
export function singleFlight(fn) {
  let running = null
  return (...args) => {
    if (running) return running
    running = Promise.resolve()
      .then(() => fn(...args))
      .finally(() => { running = null })
    return running
  }
}
