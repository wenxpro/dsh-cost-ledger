/**
 * 价格缓存的落盘层。
 *
 * 设计与取舍：
 *   - 用户也能直接编辑这个文件，所以写入前必须检查「文件是否被外部改过」；
 *     否则插件会用旧内存状态覆盖用户的手工修改。
 *   - 原子写走宿主的 `@deepseek-ai/dsh-atomic-write`：同目录临时 inode + rename，
 *     不会留下半截文件，也不会跟随被替换目标上的符号链接。
 *   - 不加 fsync —— 与宿主的取舍一致。丢一次价缓存是可以重拉的，不值得为此付代价。
 *
 * 文件形状是**纯 JSON 数组**，不是 YAML：便于用户直接看、直接改，
 * 也便于 diff。
 */

/**
 * 读价格缓存文件。
 *
 * 文件不存在视为「没有缓存」，不是错误——首次运行就是这种状态。
 * 内容损坏则报错：静默当成空会让插件以为没拉过，掩盖掉用户的编辑错误。
 *
 * @param {string} path
 * @param {{ readFile?: (p: string) => string }} [io]
 * @returns {{ ok: true, entries: object[], mtimeMs?: number } | { ok: false, code: string, detail: string }}
 */
export function readPriceCache(path, { readFile, stat } = {}) {
  if (typeof path !== 'string' || path.length === 0) {
    return { ok: true, entries: [] }
  }
  if (typeof readFile !== 'function') {
    return { ok: true, entries: [] }
  }

  let text
  try {
    text = readFile(path)
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, entries: [] }
    return { ok: false, code: 'PRICE_CACHE_UNREADABLE', detail: String(err?.message ?? err) }
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return {
      ok: false,
      code: 'PRICE_CACHE_BAD_JSON',
      detail: `${path} 不是合法 JSON：${String(err?.message ?? err)}`,
    }
  }

  if (!Array.isArray(parsed)) {
    return { ok: false, code: 'PRICE_CACHE_SHAPE', detail: `${path} 的顶层应为数组` }
  }

  // 逐条校验形状：坏一条就整份拒绝，避免「一半可用一半不可用」的模糊状态。
  for (const [i, entry] of parsed.entries()) {
    if (typeof entry?.provider !== 'string' || entry.provider.length === 0) {
      return { ok: false, code: 'PRICE_CACHE_SHAPE', detail: `第 ${i} 条缺 provider` }
    }
    if (!entry.rates || typeof entry.rates !== 'object' || Array.isArray(entry.rates)) {
      return { ok: false, code: 'PRICE_CACHE_SHAPE', detail: `第 ${i} 条（${entry.provider}）缺 rates` }
    }
  }

  let mtimeMs
  if (typeof stat === 'function') {
    try { mtimeMs = stat(path).mtimeMs } catch { /* 文件刚被删，按无 mtime 处理 */ }
  }

  return { ok: true, entries: parsed, mtimeMs }
}

/**
 * 合并一份新拉取的缓存进已有数组。
 *
 * 同 provider 整条替换，其它 provider 保持不动——这样刷新 A 家不会
 * 清掉 B 家的价。
 *
 * @param {object[]} existing
 * @param {{ provider: string }} entry
 */
export function upsertPriceCache(existing, entry) {
  const rest = (existing ?? []).filter((e) => e?.provider !== entry?.provider)
  return [...rest, entry]
}

/**
 * 判断文件是否在内存快照之后被改过。
 *
 * 用于避免覆盖用户的手工编辑。文件读取时间缺失（如刚创建）时不判为冲突。
 *
 * @param {number | undefined} loadedMtimeMs  上次读入时的 mtime
 * @param {number | undefined} currentMtimeMs 当前 mtime
 */
export function isExternallyModified(loadedMtimeMs, currentMtimeMs) {
  if (typeof loadedMtimeMs !== 'number' || typeof currentMtimeMs !== 'number') return false
  // 文件系统 mtime 精度可能低于写入间隔，留 1ms 容差避免自己写完判成冲突。
  return currentMtimeMs > loadedMtimeMs + 1
}

/**
 * 写回价格缓存文件（原子替换）。
 *
 * @param {string} path
 * @param {object[]} entries
 * @param {{ writeFileAtomic?: Function, mode?: number }} [opts]
 */
export async function writePriceCache(path, entries, { writeFileAtomic, mode = 0o600 } = {}) {
  if (typeof path !== 'string' || path.length === 0) {
    return { ok: false, code: 'PRICE_CACHE_NO_PATH', detail: '未配置 scrapedPricesFile' }
  }

  const text = JSON.stringify(entries ?? [], null, 2) + '\n'
  try {
    if (typeof writeFileAtomic === 'function') {
      await writeFileAtomic(path, text, { mode })
    } else {
      await atomicWriteFallback(path, text, mode)
    }
  } catch (err) {
    return { ok: false, code: 'PRICE_CACHE_WRITE_FAILED', detail: String(err?.message ?? err) }
  }
  return { ok: true, bytes: text.length }
}

/**
 * 自带的原子替换：同目录临时文件 + rename。
 *
 * 宿主的 `dsh-atomic-write` 是独立包，插件的解析路径上不一定能 import 到，
 * 所以这里实现等价语义而不是回退到 `fs.writeFile`（那会留下半截文件的风险）：
 *   - 临时文件用 `wx` 打开：拒绝跟随被预先放置的符号链接
 *   - 同一目录：保证 rename 不跨文件系统，从而保持原子性
 *   - 失败时删掉临时文件，不留下垃圾
 *
 * 不做 fsync —— 与宿主取舍一致：丢一次价缓存可以重拉，不值得为它付代价。
 */
async function atomicWriteFallback(path, text, mode) {
  const { open, rename, unlink } = await import('node:fs/promises')
  const { dirname, basename, join } = await import('node:path')
  const { randomBytes } = await import('node:crypto')

  const dir = dirname(path)
  const tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`)

  let handle
  try {
    handle = await open(tmp, 'wx', mode)
    await handle.writeFile(text, 'utf8')
  } finally {
    await handle?.close()
  }

  try {
    await rename(tmp, path)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

/**
 * 把缓存文件里的数组降成 `buildSnapshots` 认识的 `scrapedPrices` 形状。
 *
 * 缓存文件用数组是为了可读与可 diff；`buildSnapshots` 收的也是数组，
 * 但只用到 `provider` 与 `rates` 两个字段——这里显式挑出来，
 * 避免把 `url` `fetchedAt` 等元数据带进快照（快照该只有价）。
 *
 * @param {object[]} entries
 */
export function cacheRatesOf(entries) {
  return (entries ?? [])
    .filter((e) => typeof e?.provider === 'string' && e.rates && typeof e.rates === 'object')
    .map((e) => ({ provider: e.provider, rates: e.rates }))
}
