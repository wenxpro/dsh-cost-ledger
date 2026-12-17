/**
 * 价表加载：默认源 = 宿主内置目录 + 本地 `manual` 覆写（ADR-0013）。
 *
 * 依据 `02-ARCHITECTURE` R-7：M1 不依赖任何外部网络即可记账。
 *
 * 宿主目录形状（实测 `pi-ai/dist/providers/data/*.json`）：
 *
 * ```json
 * { "<api>": { "chat:<modelId>": {
 *     "id": "<modelId>", "provider": "<provider>",
 *     "cost": { "input": 0.33, "output": 2.75, "cacheRead": 0.0825, "cacheWrite": 0,
 *               "tiers"?: [{ "inputTokensAbove": 100000, ... }],
 *               "imageOutput"?: 40 },
 *     "contextWindow": 1000000 } } }
 * ```
 *
 * 单价单位是 **USD / 1M tokens**，与 `RateTable.tokens.*` 的语义一致。
 *
 * 本模块不读文件系统——目录内容由调用方传入，因此可单测。
 */

/** 宿主 `cost` 键 → 我们的 `RateTable.tokens` 键。 */
const COST_KEYS = {
  input: 'input',
  output: 'output',
  cacheRead: 'cacheRead',
  cacheWrite: 'cacheWrite',
  imageOutput: 'imageOutput',
}

/**
 * 把一个宿主模型的 `cost` 对象转成规则列表。
 *
 * - `tiers` 的 `inputTokensAbove: N` 是**严格大于**，归一化为
 *   `promptTokensAtLeast: N + 1`（见 03 归一化契约）。
 * - 没有 `tiers` 时产出一条无长度条件的规则。
 * - 只搬运存在的键，缺失的维度不写成 0（缺价 ≠ 免费）。
 */
export function rulesFromCost(cost, { model, provider, accountId }) {
  if (!cost || typeof cost !== 'object') return []

  const rateOf = (src) => {
    const out = {}
    for (const [hostKey, ourKey] of Object.entries(COST_KEYS)) {
      const v = src?.[hostKey]
      if (typeof v === 'number' && Number.isFinite(v)) out[ourKey] = v
    }
    return out
  }

  const base = rateOf(cost)
  const tiers = Array.isArray(cost.tiers) ? cost.tiers : []

  if (tiers.length === 0) {
    if (Object.keys(base).length === 0) return []
    return [{
      id: `${accountId}:${provider}:${model}`,
      when: { model: [model] },
      rates: { tokens: base },
    }]
  }

  // 分段：宿主语义是「最高命中阈值作用于整个请求」。
  // 展开为互斥区间：第 i 档的 rates = 基础价 + 前 i 档逐层覆盖，
  // 这样低档用的是基础价，高档只覆盖它显式给出的维度。
  const sorted = [...tiers]
    .filter((t) => typeof t?.inputTokensAbove === 'number')
    .sort((a, b) => a.inputTokensAbove - b.inputTokensAbove)

  const rules = []
  let inherited = { ...base }

  // 最低档的「阈值以下」区间：用基础价。
  if (sorted.length > 0 && Object.keys(base).length > 0) {
    rules.push({
      id: `${accountId}:${provider}:${model}@base`,
      when: { model: [model], promptTokensBelow: sorted[0].inputTokensAbove + 1 },
      rates: { tokens: { ...base } },
    })
  }

  sorted.forEach((tier, i) => {
    inherited = { ...inherited, ...rateOf(tier) }
    if (Object.keys(inherited).length === 0) return
    const when = { model: [model], promptTokensAtLeast: tier.inputTokensAbove + 1 }
    const next = sorted[i + 1]
    if (next) when.promptTokensBelow = next.inputTokensAbove + 1
    rules.push({
      id: `${accountId}:${provider}:${model}@above${tier.inputTokensAbove + 1}`,
      when,
      rates: { tokens: { ...inherited } },
    })
  })

  return rules
}

/**
 * 从宿主目录原始 JSON 构造快照列表。
 *
 * 一个 provider 一份快照（价的作用域是 `(accountId, provider, model)`，规则 11h）。
 *
 * @param {Record<string, unknown>} catalogFiles  `{ '<provider>': parsedJson }`
 * @param {{ accountId?: string, fetchedAt?: string }} opts
 */
export function snapshotsFromCatalog(catalogFiles, { accountId, fetchedAt = new Date(0).toISOString() } = {}) {
  const byProvider = new Map()

  for (const [provider, raw] of Object.entries(catalogFiles ?? {})) {
    if (!raw || typeof raw !== 'object') continue
    const rules = []

    // 形状：{ "<api>": { "chat:<id>": model } }
    for (const apiBucket of Object.values(raw)) {
      if (!apiBucket || typeof apiBucket !== 'object') continue
      for (const model of Object.values(apiBucket)) {
        if (!model || typeof model !== 'object') continue
        if (typeof model.id !== 'string' || !model.cost) continue
        // 只收 chat 类型：非 chat 模型的成本结构不同（按张/按页），不混进 token 规则。
        if (model.type != null && model.type !== 'chat') continue
        const modelProvider = typeof model.provider === 'string' ? model.provider : provider
        if (modelProvider !== provider) continue
        rules.push(...rulesFromCost(model.cost, {
          model: model.id,
          provider,
          accountId: accountId ?? provider,
        }))
      }
    }

    if (rules.length === 0) continue
    byProvider.set(provider, {
      id: 'v1',
      accountId: accountId ?? provider,
      provider,
      fetchedAt,
      formatVersion: 2,
      unit: 'per-token',
      rules,
      entries: [...new Set(rules.flatMap((r) => r.when.model))].map((m) => ({
        model: m,
        availability: 'ok',
      })),
    })
  }

  return [...byProvider.values()]
}

/**
 * 把 `manual` 覆写应用到快照上。
 *
 * 覆写按 `(provider, model)` 匹配：同名规则整条替换，新模型追加。
 * 语义是「本地说了算」——用于自定义折扣或宿主未收录的模型。
 *
 * @param {object[]} snapshots  `snapshotsFromCatalog` 的结果
 * @param {{ providers?: Record<string, { models?: Record<string, object> }> }} manual
 */
export function applyManualOverrides(snapshots, manual) {
  const providers = manual?.providers
  if (!providers || typeof providers !== 'object') return snapshots

  return (snapshots ?? []).map((snap) => {
    const override = providers[snap.provider]
    if (!override?.models || typeof override.models !== 'object') return snap

    const kept = snap.rules.filter((r) => {
      const models = r.when?.model ?? []
      return !models.some((m) => Object.hasOwn(override.models, m))
    })

    const added = []
    for (const [model, spec] of Object.entries(override.models)) {
      if (!spec || typeof spec !== 'object') continue
      added.push({
        id: `manual:${snap.provider}:${model}`,
        when: { model: [model] },
        rates: { tokens: { ...spec } },
      })
    }

    return { ...snap, rules: [...kept, ...added] }
  })
}

/**
 * `manual` 里出现、但宿主目录未收录的 provider → 新建快照。
 *
 * 这是 `manual` 的主要用途：宿主目录只覆盖它认识的服务商，
 * `commandcode` 这类自建 provider 不在里面。若只做覆盖，
 * 写进 `manual` 的价格会**静默无效**（曾经如此）。
 *
 * 新建的快照 `fetchedAt` 取 epoch，与 `snapshotsFromCatalog` 一致——
 * 表示「一直有效」，不参与「哪版更新」的比较。
 *
 * @param {object[]} snapshots 已有快照
 * @param {{ providers?: Record<string, { models?: Record<string, object> }> }} manual
 * @param {{ fetchedAt?: string }} [opts]
 */
export function addManualOnlyProviders(snapshots, manual, { fetchedAt = new Date(0).toISOString() } = {}) {
  const providers = manual?.providers
  if (!providers || typeof providers !== 'object') return snapshots

  const known = new Set((snapshots ?? []).map((s) => s?.provider))
  const added = []

  for (const [provider, override] of Object.entries(providers)) {
    if (known.has(provider)) continue
    if (!override?.models || typeof override.models !== 'object') continue

    const rules = []
    for (const [model, spec] of Object.entries(override.models)) {
      if (!spec || typeof spec !== 'object') continue
      rules.push({
        id: `manual:${provider}:${model}`,
        when: { model: [model] },
        rates: { tokens: { ...spec } },
      })
    }
    if (rules.length === 0) continue

    added.push({
      id: 'v1',
      accountId: provider,
      provider,
      fetchedAt,
      formatVersion: 2,
      unit: 'per-token',
      rules,
      entries: [...new Set(rules.flatMap((r) => r.when.model))].map((m) => ({
        model: m,
        availability: 'ok',
      })),
    })
  }

  return [...(snapshots ?? []), ...added]
}
