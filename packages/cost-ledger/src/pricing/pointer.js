/**
 * 快照指针（`SnapshotPointer`）的维护：R-7 / AC-FUNC-08。
 *
 * 契约（04-DATA §4 规则 8、02 R-7）：
 *   - 快照**不可变**，指针**易变**。`stale` / `etag` / `latestId` 只在指针上。
 *   - 刷新失败时：**保留旧快照**，指针标 `stale`，路由不变。
 *   - 刷新成功且内容相同时：只更新指针的 `fetchedAt`，不产生新版本。
 *
 * 这里只做纯逻辑（决定指针该长什么样），写盘由调用方负责。
 */

/** 指针的存储键：`${accountId}:${provider}`（价的作用域，04 规则 11h）。 */
export function pointerKeyOf(accountId, provider) {
  return `${accountId}:${provider}`
}

/**
 * 刷新成功后的指针。
 *
 * @param {object} input
 * @param {object} [input.previous] 旧指针
 * @param {string} input.accountId
 * @param {string} input.provider
 * @param {string} input.latestId 该快照的 id（`vN`）
 * @param {string} input.fetchedAt
 * @param {boolean} [input.unchanged] 内容是否未变（hash 相同）
 * @param {string} [input.etag]
 * @returns {object} 新指针；**不带 `stale`**（成功即清除上一次的失败标记）
 */
export function pointerAfterSuccess({ previous, accountId, provider, latestId, fetchedAt, etag }) {
  const pointer = {
    accountId,
    provider,
    latestId,
    fetchedAt,
    // 成功一次就清掉 stale：留着会让「现在到底新不新」永远没有答案。
  }
  if (etag != null) pointer.etag = etag
  else if (previous?.etag != null) pointer.etag = previous.etag
  return pointer
}

/**
 * 刷新失败后的指针。
 *
 * **关键约束：不改 `latestId`**——旧快照仍然有效，只是不再新鲜。
 * 若把 `latestId` 清空，历史行引用的快照会变成「不存在」，
 * 而账本行的 `pricing` 已固化，两者会不一致。
 *
 * @param {object} input
 * @param {object} [input.previous] 旧指针
 * @param {string} input.accountId
 * @param {string} input.provider
 * @param {{at: string, reason: string, code: string}} input.stale
 * @returns {object}
 */
export function pointerAfterFailure({ previous, accountId, provider, stale }) {
  const base = previous ?? { accountId, provider, latestId: null, fetchedAt: null }
  return {
    ...base,
    accountId,
    provider,
    latestId: base.latestId ?? null,
    fetchedAt: base.fetchedAt ?? null,
    stale,
  }
}

/**
 * 指针是否可用于计价。
 *
 * `stale` **不阻止**计价：用旧价记账总比不记好，且历史行本来就按写入时
 * 的价格固化。指针的作用是告诉用户「这个价可能过时了」，不是拒绝服务。
 */
export function isUsable(pointer) {
  if (pointer == null) return false
  if (pointer.latestId == null) return false
  return true
}

/**
 * 给人看的状态描述。面板诊断分组与诊断共用。
 *
 * @param {object|null} pointer
 * @returns {string}
 */
export function describePointer(pointer) {
  if (pointer == null) return '未建立（从未刷新过）'
  if (pointer.latestId == null) {
    return pointer.stale ? `无可用快照（上次失败：${pointer.stale.code}）` : '无可用快照'
  }
  const fresh = pointer.stale
    ? `stale（${pointer.stale.at} 起，${pointer.stale.code}）`
    : 'fresh'
  return `${pointer.latestId} ${fresh}，抓取于 ${pointer.fetchedAt ?? '未知'}`
}

/**
 * 刷新失败时的降级判定：是否需要把「空快照」也算进去。
 *
 * 只在**从来没有成功过**时才有意义：一次都没拉到价时，
 * 账本只能记 `cost = null`；这不该被当成「刷新失败」——
 * 那会让冷启动看起来像故障。
 */
export function emptySnapshotPolicy(pointer) {
  if (pointer?.latestId != null) return 'keep-previous'
  return 'no-snapshot'
}
