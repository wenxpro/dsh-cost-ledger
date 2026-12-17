/**
 * `/ledger export` 的导出格式与脱敏。
 *
 * 规格见 04-DATA §8（敏感数据）与 §9（导出格式）。
 *
 * 三条硬约束：
 *   1. **默认脱敏**：`sessionId` 换成哈希前缀，必须显式开关才输出原值（T-6）。
 *   2. **附带被引用的快照**：否则历史行无法复算（04 §9）。
 *   3. **保留 `provenance` 原样**：接收方要靠它判断哪些行可入账。
 *
 * 脱敏用 `sha256` 的十六进制前缀，不是重编号：重编号在多次导出之间不稳定，
 * 接收方无法跨文件关联同一会话。
 *
 * 纯函数，不碰文件系统。
 */

import { createHash } from 'node:crypto'

/** 导出格式版本。改字段语义时递增。 */
export const EXPORT_VERSION = 2

/** 脱敏后的 id 长度。8 位十六进制足以在本机区分会话，又不构成可逆标识。 */
export const SESSION_HASH_LEN = 8

/**
 * 会话 id → 哈希前缀。
 *
 * 用 `sha256` 而不是简单截断：会话 id 本身可能含时间或用户信息，
 * 直接截断会泄漏前缀。加固定盐也无必要——这不是防暴力破解的场景，
 * 而是「不让导出文件里直接出现可搜索的原值」。
 */
export function hashSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return '<empty>'
  return createHash('sha256').update(sessionId).digest('hex').slice(0, SESSION_HASH_LEN)
}

/**
 * 按开关脱敏一行。
 *
 * `revealSessionId: true` 时原样返回；否则替换 `sessionId`。
 * **不改动其他字段**——审计的 `detail.sessionId` 由调用方单独过一遍（见 `redactAudit`）。
 */
export function redactEntry(entry, { revealSessionId = false } = {}) {
  if (revealSessionId || entry == null || typeof entry !== 'object') return entry
  if (entry.sessionId == null) return entry
  return { ...entry, sessionId: hashSessionId(entry.sessionId) }
}

/**
 * 审计条目脱敏：顶层 `sessionId` 与 `detail.sessionId` 都要处理。
 *
 * `detail` 是自由结构，只处理已知字段名，不做递归猜测——
 * 递归会把审计里合法的结构（如 `detail.gap.window`）也扫一遍，
 * 徒增开销却抓不到未知字段名。新增敏感字段时在这里登记。
 */
export function redactAudit(entry, { revealSessionId = false } = {}) {
  if (revealSessionId || entry == null || typeof entry !== 'object') return entry
  const out = { ...entry }
  if (out.sessionId != null) out.sessionId = hashSessionId(out.sessionId)
  if (out.detail && typeof out.detail === 'object' && out.detail.sessionId != null) {
    out.detail = { ...out.detail, sessionId: hashSessionId(out.detail.sessionId) }
  }
  return out
}

/**
 * 收集一组账本行引用到的快照。
 *
 * 键是 `(accountId, provider)`——快照 id 只在该作用域内唯一（04-DATA 规则 11h）。
 * 返回 `{ [accountId:provider]: Set<id> }`。
 */
export function snapshotRefsOf(entries) {
  const out = new Map()
  for (const e of entries ?? []) {
    const ref = e?.pricing?.snapshotRef
    if (ref == null || ref.id == null) continue
    const key = `${ref.accountId ?? ''}:${ref.provider ?? ''}`
    if (!out.has(key)) out.set(key, new Set())
    out.get(key).add(ref.id)
  }
  return out
}

/**
 * 从可用快照里挑出被引用的那些。
 *
 * @param {object[]} snapshots 形如 `{ accountId, provider, id, ... }`
 * @param {Map<string, Set<string>>} refs `snapshotRefsOf` 的结果
 * @returns {object[]}
 */
export function pickReferencedSnapshots(snapshots, refs) {
  const out = []
  for (const s of snapshots ?? []) {
    const key = `${s?.accountId ?? ''}:${s?.provider ?? ''}`
    const ids = refs.get(key)
    if (ids?.has(s.id)) out.push(s)
  }
  return out
}

/**
 * 生成导出内容（JSON Lines）。
 *
 * 顺序：`meta` → `snapshot*` → `ledger*` → `audit*`。
 * 快照在账本之前，接收方可以边读边校验引用是否存在。
 *
 * @param {object} input
 * @param {object[]} [input.entries]  账本行
 * @param {object[]} [input.audit]    审计条目
 * @param {object[]} [input.snapshots] 可用快照
 * @param {object} [input.meta]       `{ pluginVersion, hostVersion, at, from, to }`
 * @param {boolean} [input.revealSessionId]
 * @returns {{lines: string[], stats: object}}
 */
export function buildExport({
  entries = [], audit = [], snapshots = [], meta = {}, revealSessionId = false,
} = {}) {
  const lines = []
  const refs = snapshotRefsOf(entries)
  const used = pickReferencedSnapshots(snapshots, refs)

  lines.push(JSON.stringify({
    v: EXPORT_VERSION,
    kind: 'meta',
    at: meta.at ?? new Date().toISOString(),
    pluginVersion: meta.pluginVersion ?? null,
    hostVersion: meta.hostVersion ?? null,
    from: meta.from ?? null,
    to: meta.to ?? null,
    redacted: !revealSessionId,
    counts: { entries: entries.length, audit: audit.length, snapshots: used.length },
  }))

  for (const s of used) lines.push(JSON.stringify({ v: EXPORT_VERSION, kind: 'snapshot', ...s }))
  for (const e of entries) {
    lines.push(JSON.stringify({ v: EXPORT_VERSION, kind: 'ledger', ...redactEntry(e, { revealSessionId }) }))
  }
  // 审计条目**自带** `kind`（如 `backfill`、`seam-missing`），会覆盖信封的判别字段，
  // 因此必须嵌一层。摊平后读的人分不清「这是审计，种类是 audit」还是「种类是 backfill」。
  for (const a of audit) {
    lines.push(JSON.stringify({ v: EXPORT_VERSION, kind: 'audit', entry: redactAudit(a, { revealSessionId }) }))
  }

  return {
    lines,
    stats: {
      entries: entries.length,
      audit: audit.length,
      snapshots: used.length,
      // 有引用但没找到快照的：导出不完整，调用方应告警而不是静默。
      missingSnapshots: [...refs].flatMap(([key, ids]) => {
        const have = new Set(used.filter((s) => `${s.accountId ?? ''}:${s.provider ?? ''}` === key).map((s) => s.id))
        return [...ids].filter((id) => !have.has(id)).map((id) => `${key}:${id}`)
      }),
    },
  }
}

/**
 * 解析 `[from] [to]` 时间区间。两端都可缺省；
 * 给了但解析不了就报错，不静默忽略。
 */
export function parseRange(from, to) {
  const parse = (v, name) => {
    if (v == null || v === '') return null
    const t = Date.parse(v)
    if (Number.isNaN(t)) return { error: `${name} 不是合法时间：${v}` }
    return t
  }
  const a = parse(from, 'from')
  const b = parse(to, 'to')
  if (a?.error) return { ok: false, detail: a.error }
  if (b?.error) return { ok: false, detail: b.error }
  if (a != null && b != null && a > b) return { ok: false, detail: 'from 晚于 to' }
  return { ok: true, from: a, to: b }
}

/** 按时间区间过滤账本行（含端点，按 `ts`）。 */
export function inRange(entry, range) {
  if (range?.from == null && range?.to == null) return true
  const t = Date.parse(entry?.ts)
  if (Number.isNaN(t)) return false
  if (range.from != null && t < range.from) return false
  if (range.to != null && t > range.to) return false
  return true
}
