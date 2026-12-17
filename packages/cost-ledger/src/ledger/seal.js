/**
 * 封存与维护：把已结束的小时桶标 `sealed`。
 *
 * 依据 04-DATA §4 规则 3：
 *   「过点后 `sealed = true`，后续迟到事件（回填）写入对应桶或标
 *    `source: 'backfill'` 追加」。
 *
 * 以及 §5「保留与汇总作业由 `ctx.interval` 每 P-15 执行一次」。
 *
 * **封存不是删除**，只是禁止再追加实时行。迟到行必须走 backfill 路径，
 * 因为它们的 `pricing` 要用**当时**的快照算，不能跟实时行混在一起。
 *
 * 纯函数 + 一个薄 IO 包装，不 import 宿主。
 */

/** 小时的结束时刻（UTC，毫秒）。`2026120210` → 2026-12-02T11:00:00Z。 */
export function hourEndMs(hour) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})$/.exec(String(hour ?? ''))
  if (!m) return null
  const [, y, mo, d, h] = m
  const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h))
  if (Number.isNaN(t)) return null
  return t + 3_600_000
}

/** 当前时刻之前已经走完的小时桶键列表（含边界判定）。 */
export function sealableBuckets(keys, at) {
  const atMs = toMs(at)
  if (atMs == null) return []
  return (keys ?? []).filter((k) => {
    const end = hourEndMs(k)
    return end != null && end <= atMs
  })
}

/**
 * 计算封存计划，不写任何东西。
 *
 * @returns {{toSeal: string[], alreadySealed: string[], invalid: string[]}}
 */
export function planSealing(buckets, at) {
  const atMs = toMs(at)
  const toSeal = []
  const alreadySealed = []
  const invalid = []

  for (const [key, bucket] of buckets ?? []) {
    if (hourEndMs(key) == null) { invalid.push(key); continue }
    if (bucket?.sealed === true) { alreadySealed.push(key); continue }
    const end = hourEndMs(key)
    // 整点之后才封存：本小时的实时行还可能继续进来。
    if (atMs != null && end <= atMs) toSeal.push(key)
  }
  return { toSeal, alreadySealed, invalid }
}

/**
 * 执行封存。只 `put` 需要改动的桶，不碰其他桶。
 *
 * @param {{ table: Function }} domain 已打开的 ledger domain
 * @param {string|number|Date} at 判定时刻（默认由调用方传入，本函数不读时钟）
 */
export async function sealBuckets(domain, at) {
  if (!domain) throw new TypeError('sealBuckets: domain is required')
  const table = domain.table('buckets')

  const entries = []
  for (const [key, value] of table.entries()) entries.push([key, value])

  const { toSeal, alreadySealed, invalid } = planSealing(entries, at)

  let sealed = 0
  for (const key of toSeal) {
    const bucket = table.get(key)
    if (bucket == null || bucket.sealed === true) continue
    await table.put(key, { ...bucket, sealed: true })
    sealed += 1
  }

  return { sealed, alreadySealed: alreadySealed.length, invalid: invalid.length }
}

function toMs(v) {
  if (v == null) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime()
  if (typeof v === 'string') {
    const t = Date.parse(v)
    return Number.isNaN(t) ? null : t
  }
  return null
}
