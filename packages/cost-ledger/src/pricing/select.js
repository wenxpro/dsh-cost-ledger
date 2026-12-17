/**
 * 快照选择：给定一个 provider 的快照列表与事件时间，选出该生效的那一版。
 *
 * 依据 02-ARCHITECTURE R-6：
 *   「取该步事件时间 `time` 之前生效的最新快照」。
 *
 * 三个字段的语义（04-DATA §3）：
 *   - `fetchedAt`：抓取时刻，是所有权的起点；
 *   - `id`：`vN`，N 单调递增；
 *   - `formatVersion`：格式版本，与生效时间无关。
 *
 * **不能用 `id` 排序代替时间排序**：回填可能补出 `fetchedAt` 更早但 `id` 更大的版本，
 * 反之抓取时钟回拨也会造成 `id` 与时间不同序。排序以 `fetchedAt` 为准，
 * `id` 只作为同一时刻的稳定次序。
 *
 * 纯函数，不读存储、不读时钟。
 */

/**
 * @param {Array<{id:string, fetchedAt:string, provider?:string}>} snapshots 候选快照
 * @param {string|number|Date} at 事件时间
 * @returns {{ok:true, snapshot:object} | {ok:false, reason:string}}
 */
export function selectSnapshot(snapshots, at) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return { ok: false, reason: 'no-snapshot' }
  }

  const atMs = toMs(at)
  if (atMs == null) return { ok: false, reason: 'invalid-time' }

  let best = null
  let bestMs = -Infinity

  for (const s of snapshots) {
    const ms = toMs(s?.fetchedAt)
    // 抓取时间不可解析的快照一律不参与——宁可无价，也不猜用哪一版。
    if (ms == null) continue
    // 「之前生效」= 抓取时间 <= 事件时间。严格大于的不算。
    if (ms > atMs) continue
    if (ms > bestMs || (ms === bestMs && versionOf(s) > versionOf(best))) {
      best = s
      bestMs = ms
    }
  }

  if (best == null) return { ok: false, reason: 'no-snapshot-before-event' }
  return { ok: true, snapshot: best }
}

/** 按 provider 分组后再选：同一时刻不跨 provider 比较。 */
export function selectSnapshotFor(snapshots, { provider, at }) {
  const scoped = (snapshots ?? []).filter((s) => s?.provider === provider)
  if (scoped.length === 0) return { ok: false, reason: 'no-snapshot-for-provider' }
  return selectSnapshot(scoped, at)
}

/** `v12` → 12；解析不出返回 0。 */
function versionOf(s) {
  const m = /^v(\d+)$/.exec(s?.id ?? '')
  return m ? Number(m[1]) : 0
}

/** ISO 字符串 / Date / 毫秒数 → 毫秒；不可解析返回 null。 */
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
