/**
 * 行级写入队列。
 *
 * 三个约束来自 R-6 / AC-DATA-09：
 *   1. **幂等**：同一个 `(sessionId, seq)` 只入队一次，重放不产生重复行；
 *   2. **不阻塞事件循环**：`push()` 是同步的，写盘由 `flush()` 异步完成；
 *   3. **不静默丢**：写入失败时把整批行退回并计数，由调用方决定是否写
 *      `LedgerGap`（R-6 的「行级缺口」）。
 *
 * 纯逻辑，不 import 宿主。`sink` 由调用方注入，测试里可以传假的。
 */

/**
 * @param {object} opts
 * @param {number} opts.batchSize      每批最多多少行
 * @param {number} opts.flushIntervalMs 定时 flush 间隔；0 表示不自动 flush
 * @param {(batch: object[]) => Promise<{written:number, error?:string}>} opts.sink
 * @param {(result: object) => void} [opts.onFlush]
 */
export function createQueue({
  batchSize = 64,
  flushIntervalMs = 5_000,
  sink,
  onFlush,
  maxPending = 10_000,
  onOverflow,
} = {}) {
  if (typeof sink !== 'function') throw new TypeError('createQueue: sink must be a function')

  /** 待写入的行，按入队顺序。 */
  let pending = []
  /** 已入队过的幂等键。只保留最近 N 个，避免无限增长。 */
  const seen = new Set()
  const SEEN_LIMIT = 100_000

  let timer = null
  let flushing = null
  let closed = false

  const stats = { pushed: 0, deduped: 0, dropped: 0, written: 0, failedBatches: 0 }

  const remember = (key) => {
    seen.add(key)
    if (seen.size > SEEN_LIMIT) {
      // Set 保持插入顺序，删最早的 1/4。
      const drop = Math.floor(SEEN_LIMIT / 4)
      let i = 0
      for (const k of seen) {
        seen.delete(k)
        if (++i >= drop) break
      }
    }
  }

  /** 同步入队。重复键直接丢弃并计数。 */
  function push(row) {
    if (closed) return false
    const key = row?.key
    if (key != null) {
      if (seen.has(key)) {
        stats.deduped += 1
        return false
      }
      remember(key)
    }
    // 容量上限：存储长期故障时不能无界增长（R-6「队列溢出丢最旧并计数」）。
    // pending 保留 key 才能清掉去重记录，否则被丢的行永远无法重新入队。
    if (pending.length >= maxPending) {
      const dropped = pending.shift()
      stats.dropped += 1
      if (dropped?.key != null) seen.delete(dropped.key)
      onOverflow?.({ dropped: dropped?.value, pending: pending.length })
    }
    pending.push({ key: key ?? null, value: row?.value ?? row })
    stats.pushed += 1
    if (pending.length >= batchSize) void flush()
    return true
  }

  /**
   * 把当前待写行全部刷出去。
   *
   * 并发安全：已在 flush 时复用同一个 Promise，不会产生两批并行写。
   * 失败时把该批行**放回队首**，保持顺序，并记录失败批次数。
   */
  function flush() {
    if (flushing) return flushing
    if (pending.length === 0) return Promise.resolve({ written: 0 })

    const entryBatch = pending
    const batch = entryBatch.map((e) => e.value)
    pending = []
    flushing = (async () => {
      let result
      try {
        result = await sink(batch)
      } catch (error) {
        result = { written: 0, error: String(error?.message ?? error) }
      }

      if (result?.error) {
        // 放回队首：保持顺序，且下次 flush 会重试。
        pending = entryBatch.concat(pending)
        stats.failedBatches += 1
        // 失败的行不再视为「已入队」，否则重试会被去重挡掉。
        for (const e of entryBatch) if (e.key != null) seen.delete(e.key)
      } else {
        stats.written += result?.written ?? batch.length
      }

      flushing = null
      onFlush?.(result ?? { written: batch.length })
      return result ?? { written: batch.length }
    })()

    return flushing
  }

  function start() {
    if (timer || flushIntervalMs <= 0) return
    timer = setInterval(() => { void flush() }, flushIntervalMs)
    // Node 下不要因为这个定时器阻止进程退出。
    timer?.unref?.()
  }

  let closing = null
  /** 幂等关闭：清理定时器、拒绝新入队，并刷出剩余行。 */
  function close() {
    if (closing) return closing
    closed = true
    if (timer) { clearInterval(timer); timer = null }
    closing = flush().finally(() => { flushing = null })
    return closing
  }

  /**
   * 关闭后仍留在队列里的行——它们是真的没写成（重试也没有下一轮了）。
   *
   * 必须在 `close()` 的 Promise 完成后取：flush 失败会把行退回 `pending`，
   * 提前取会漏掉这些行。调用方据此记 `LedgerGap`（04-DATA §4 规则 13）。
   */
  function abandoned() {
    return pending.map((e) => e.value)
  }

  start()

  return {
    push,
    flush,
    close,
    abandoned,
    get size() { return pending.length },
    get stats() { return { ...stats, pending: pending.length } },
  }
}
