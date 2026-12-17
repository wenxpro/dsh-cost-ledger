/**
 * 抓取结果缓存。
 *
 * 定价是月级变动，不需要每次启动都联网。缓存让「拉一次、用很久」成立，
 * 也让离线可用。
 *
 * 缓存文件是**纯 JSON**，人可以直接看、直接改、也可以直接删掉重拉。
 * 不加密、不做压缩——这是用户的本地账本，可审计比省体积重要。
 */

/**
 * @param {{ provider: string, url: string, fetchedAt: string, modelCount: number,
 *           rawDigest?: string, rates: Record<string, Record<string, number>> }} entry
 */
export function cacheEntryOf({ provider, url, fetchedAt, modelCount, rawDigest, rates }) {
  return { provider, url, fetchedAt, modelCount, rawDigest: rawDigest ?? null, rates }
}

/**
 * 判断缓存是否该刷新。
 *
 * 三条件任一成立就刷新：
 *   - 没有缓存
 *   - 超过 maxAgeDays
 *   - 强制刷新（用户手动 `/ledger refresh`）
 *
 * @param {{ fetchedAt?: string } | null | undefined} entry
 * @param {{ now?: number, maxAgeDays?: number, force?: boolean }} [opts]
 */
export function shouldRefresh(entry, { now = Date.now(), maxAgeDays = 30, force = false } = {}) {
  if (force) return { refresh: true, reason: 'forced' }
  if (!entry || typeof entry.fetchedAt !== 'string') return { refresh: true, reason: 'no-cache' }

  const at = Date.parse(entry.fetchedAt)
  if (!Number.isFinite(at)) return { refresh: true, reason: 'bad-timestamp' }

  const ageMs = now - at
  // 时钟回拨（缓存时间在未来）视为可疑，重新拉取而不是当新鲜。
  if (ageMs < 0) return { refresh: true, reason: 'clock-skew' }

  if (ageMs > maxAgeDays * 86_400_000) return { refresh: true, reason: 'expired' }
  return { refresh: false, reason: 'fresh', ageDays: Math.floor(ageMs / 86_400_000) }
}

/**
 * 把一份缓存转为 `manual` 形状，让 `manual` 成为**唯一的覆写入口**。
 *
 * 这样抓取结果不走单独的代码路径：它最终变成 manual，与用户手写的价
 * 走同一套匹配逻辑，也就同样能覆盖宿主目录、同样能为未收录的 provider 建价。
 *
 * @param {Array<{ provider: string, rates: Record<string, Record<string, number>> }>} entries
 * @returns {{ providers: Record<string, { models: Record<string, Record<string, number>> }> }}
 */
export function cacheAsManual(entries) {
  const providers = {}
  for (const entry of entries ?? []) {
    if (typeof entry?.provider !== 'string' || !entry.rates) continue
    providers[entry.provider] = { models: { ...entry.rates } }
  }
  return { providers }
}

/**
 * 合并多份 manual，后者覆盖前者（同 provider 同 model）。
 *
 * 顺序即优先级：用户手写 > 抓取缓存。手写永远可以说得上话——
 * 否则用户改了缓存文件又被抓取结果盖掉，会以为配置坏了。
 *
 * @param {...({ providers?: Record<string, { models?: Record<string, object> }> } | null | undefined)} sources
 */
export function mergeManual(...sources) {
  const providers = {}
  for (const src of sources) {
    for (const [provider, spec] of Object.entries(src?.providers ?? {})) {
      providers[provider] ??= { models: {} }
      Object.assign(providers[provider].models, spec?.models ?? {})
    }
  }
  return { providers }
}
