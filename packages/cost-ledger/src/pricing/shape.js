/**
 * 定价源的形状检测与错误码（AC-SEC-05 / T-7）。
 *
 * 判据：「每个 `kind` 有真实响应夹具与归一化黄金输出；结构变化 →
 * `PRICING_SHAPE_UNSUPPORTED`」。
 *
 * 为什么需要它：定价源是外部输入。字段改名、嵌套层数变化、单位从
 * 「每 1M」变成「每 1K」，都不会让代码报错——只会算出**看起来正常但错几十倍**
 * 的数字。账本照常记账，覆盖率 100%，而金额是错的。
 *
 * 因此每个适配器在归一化**之前**先过一道形状检查：
 * 结构不认识就整份拒绝并报 `PRICING_SHAPE_UNSUPPORTED`，
 * 而不是「尽力解析出能解析的部分」——部分解析比全错更危险，
 * 因为它看起来像成功了。
 *
 * 纯函数，不读文件、不发请求。
 */

/** 03 §5 里的错误码，集中在这里以免各处手写字符串写错。 */
export const Codes = {
  SHAPE_UNSUPPORTED: 'PRICING_SHAPE_UNSUPPORTED',
  UNIT_UNRESOLVED: 'PRICING_UNIT_UNRESOLVED',
  NO_RULE: 'PRICING_NO_RULE',
  RULE_CONFLICT: 'PRICING_RULE_CONFLICT',
}

const fail = (code, detail, extra = {}) => ({ ok: false, code, detail, ...extra })

/**
 * 宿主目录（`host-catalog`）的形状检查。
 *
 * 实测形状：`{ "<api>": { "chat:<id>": { id, provider, cost: {...} } } }`
 * （43 个真实文件，见 M1-catalog-loading）。
 *
 * 检查项：
 *   - 顶层是对象，且至少有一个 api bucket；
 *   - 每个 bucket 是对象；
 *   - 模型条目的 `cost` 若是对象，必须至少有一个数值键。
 *
 * **不**因为「某个模型没有 cost」而整份拒绝——宿主目录里确实存在
 * 只有元数据没有价的条目，跳过它们是对的。整份拒绝只留给「结构不像目录」。
 */
export function checkHostCatalogShape(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(Codes.SHAPE_UNSUPPORTED, `宿主目录顶层应为对象，收到 ${typeName(raw)}`)
  }

  const buckets = Object.values(raw)
  if (buckets.length === 0) {
    return fail(Codes.SHAPE_UNSUPPORTED, '宿主目录为空：至少应有一个 api bucket')
  }

  let modelCount = 0
  let pricedCount = 0

  for (const [apiName, bucket] of Object.entries(raw)) {
    if (bucket == null || typeof bucket !== 'object' || Array.isArray(bucket)) {
      return fail(Codes.SHAPE_UNSUPPORTED, `bucket「${apiName}」应为对象，收到 ${typeName(bucket)}`)
    }

    for (const [key, model] of Object.entries(bucket)) {
      if (model == null || typeof model !== 'object' || Array.isArray(model)) {
        return fail(Codes.SHAPE_UNSUPPORTED, `bucket「${apiName}」的条目「${key}」应为对象`)
      }
      modelCount += 1
      if (model.cost == null) continue
      if (typeof model.cost !== 'object' || Array.isArray(model.cost)) {
        return fail(Codes.SHAPE_UNSUPPORTED, `「${key}」的 cost 应为对象，收到 ${typeName(model.cost)}`)
      }
      // `cost` 存在但一个数值都没有 —— 结构变了（可能改名成 `pricing`/`rates`）。
      if (!Object.values(model.cost).some((v) => typeof v === 'number')) {
        return fail(
          Codes.SHAPE_UNSUPPORTED,
          `「${key}」的 cost 没有任何数值字段（键：${Object.keys(model.cost).join(',') || '空'}）`,
        )
      }
      pricedCount += 1
    }
  }

  if (pricedCount === 0) {
    return fail(Codes.SHAPE_UNSUPPORTED, `${modelCount} 个条目里没有任何一个带价——结构可能已变`)
  }

  return { ok: true, models: modelCount, priced: pricedCount }
}

/**
 * `manual` 源的形状检查。
 *
 * 形状：`{ providers: { <provider>: { models: { <model>: { input, output, ... } } } } }`
 *
 * 用户手写的文件更容易出错，所以检查要更具体：至少给出一个 provider，
 * 且每个 model 的值必须是「全是数字」的对象。
 */
export function checkManualShape(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(Codes.SHAPE_UNSUPPORTED, `manual 顶层应为对象，收到 ${typeName(raw)}`)
  }
  if (raw.providers == null) {
    return fail(Codes.SHAPE_UNSUPPORTED, 'manual 缺 providers 字段')
  }
  if (typeof raw.providers !== 'object' || Array.isArray(raw.providers)) {
    return fail(Codes.SHAPE_UNSUPPORTED, `manual.providers 应为对象，收到 ${typeName(raw.providers)}`)
  }

  const providers = Object.entries(raw.providers)
  if (providers.length === 0) {
    return fail(Codes.SHAPE_UNSUPPORTED, 'manual.providers 为空')
  }

  let modelCount = 0
  for (const [provider, spec] of providers) {
    if (spec?.models == null) continue
    if (typeof spec.models !== 'object' || Array.isArray(spec.models)) {
      return fail(Codes.SHAPE_UNSUPPORTED, `manual.providers.${provider}.models 应为对象`)
    }
    for (const [model, rates] of Object.entries(spec.models)) {
      if (rates == null || typeof rates !== 'object' || Array.isArray(rates)) {
        return fail(Codes.SHAPE_UNSUPPORTED, `manual 的 ${provider}/${model} 应为对象`)
      }
      const nums = Object.values(rates)
      if (nums.length === 0) {
        return fail(Codes.SHAPE_UNSUPPORTED, `manual 的 ${provider}/${model} 没有任何单价`)
      }
      if (!nums.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        return fail(Codes.SHAPE_UNSUPPORTED, `manual 的 ${provider}/${model} 含非数值单价`)
      }
      modelCount += 1
    }
  }

  if (modelCount === 0) {
    return fail(Codes.SHAPE_UNSUPPORTED, 'manual 里没有任何模型单价')
  }

  return { ok: true, providers: providers.length, models: modelCount }
}

/**
 * 抓取缓存（`scrapedPrices`）的形状检查。
 *
 * 形状：`[{ provider, url, fetchedAt, modelCount, rawDigest?, rates: { model: {...} } }]`
 *
 * 缓存是本插件自己写的，理论上不会变形；但它是磁盘上的文件，
 * 用户可能手改，也可能是旧版本写的。检查成本很低。
 */
export function checkScrapedCacheShape(raw) {
  if (!Array.isArray(raw)) {
    return fail(Codes.SHAPE_UNSUPPORTED, `抓取缓存应为数组，收到 ${typeName(raw)}`)
  }
  for (const [i, entry] of raw.entries()) {
    if (entry == null || typeof entry !== 'object') {
      return fail(Codes.SHAPE_UNSUPPORTED, `抓取缓存第 ${i} 项应为对象`)
    }
    if (typeof entry.provider !== 'string' || entry.provider.length === 0) {
      return fail(Codes.SHAPE_UNSUPPORTED, `抓取缓存第 ${i} 项缺 provider`)
    }
    if (entry.rates == null) continue
    if (typeof entry.rates !== 'object' || Array.isArray(entry.rates)) {
      return fail(Codes.SHAPE_UNSUPPORTED, `抓取缓存第 ${i} 项的 rates 应为对象`)
    }
    for (const [model, rates] of Object.entries(entry.rates)) {
      if (rates == null || typeof rates !== 'object' || Array.isArray(rates)) {
        return fail(Codes.SHAPE_UNSUPPORTED, `抓取缓存 ${entry.provider}/${model} 的单价应为对象`)
      }
    }
  }
  return { ok: true, providers: raw.length }
}

/**
 * 单位判定（03 §3 的 `unit` 字段）。
 *
 * 判不出就报 `PRICING_UNIT_UNRESOLVED`，**不默认成 `per-token`**：
 * 默认为 per-token 会把「每 1000 次」的搜索费当成 token 价，
 * 差三个数量级。
 */
export function resolveUnit(raw) {
  const unit = raw?.unit
  if (unit === 'per-token' || unit === 'ratio' || unit === 'quota') {
    return { ok: true, unit }
  }
  // 宿主目录是隐含 per-token 的（它只有 token 价，没有外部计量）。
  if (raw != null && typeof raw === 'object' && !('unit' in raw) && hasTokenCost(raw)) {
    return { ok: true, unit: 'per-token', assumed: true }
  }
  return fail(Codes.UNIT_UNRESOLVED, `无法判定计价单位（unit=${JSON.stringify(unit)}）`)
}

/** 是否含 token 计价字段——仅用于 `resolveUnit` 的隐含推断。 */
function hasTokenCost(raw) {
  const seen = new Set()
  const walk = (v, depth) => {
    if (v == null || typeof v !== 'object' || depth > 4 || seen.has(v)) return false
    seen.add(v)
    if (['input', 'output', 'cacheRead', 'cacheWrite'].some((k) => typeof v[k] === 'number')) return true
    return Object.values(v).some((child) => walk(child, depth + 1))
  }
  return walk(raw, 0)
}

function typeName(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  return typeof v
}

/** 每个 `kind` 对应的检查器——形状变化时统一从这里查。 */
export const SHAPE_CHECKS = {
  'host-catalog': checkHostCatalogShape,
  manual: checkManualShape,
  'scraped-cache': checkScrapedCacheShape,
}
