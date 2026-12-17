/**
 * 厂商定价页抓取：把 HTML 交给模型抽取四价，再**机械校验**结果。
 *
 * 为什么需要机械校验：模型抽取不可复现，且最常见的错误是「漏掉 cacheRead」
 * 或「把 0.15 读成 15」。这两类错误都不会导致报错——账本会照常算出一个
 * 看起来正常、实际错 10–50 倍的数字。所以抽取结果必须过下面四关才能入库。
 *
 * 校验只看数值关系，不依赖模型判断，因此同一份结果永远得到同一结论。
 *
 * 边界：本模块不发起网络请求、不持有凭据。抓取由调用方（ledger 的网络边界）
 * 负责，这里只做「抽取结果 → 快照」的转换与校验。
 */

import { createHash } from 'node:crypto'

/** 抽取结果必须给出的四个维度。缺任一即不通过。 */
const REQUIRED_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite']

/**
 * 单价的量级上限（美元 / 百万 token）。
 *
 * 现实中最贵的模型约 $100/M，留两个数量级余量。超过这个值几乎必然是
 * 「把 0.15 读成 15」或「漏了 /1e6」——不是真实定价。
 */
const MAX_USD_PER_MTOK = 10_000

/**
 * 与上一版相比，单价的允许变动倍数。
 *
 * 定价会变，但很少在一次调价里变化超过 5 倍。超过就转人工确认，
 * 而不是自动采纳——静默接受一个错 10 倍的价格，比拒绝更新更糟。
 */
const MAX_RATIO_CHANGE = 5

/**
 * 校验一份模型抽取结果。
 *
 * @param {{ model: string, rates?: Record<string, number>, currency?: string }} entry
 * @returns {{ ok: true, rates: Record<string, number> } | { ok: false, code: string, detail: string }}
 */
export function validateScrapedRates(entry) {
  const rates = entry?.rates
  if (!rates || typeof rates !== 'object') {
    return { ok: false, code: 'SCRAPE_NO_RATES', detail: `${entry?.model ?? '?'} 未给出任何单价` }
  }

  if (entry.currency && entry.currency !== 'USD') {
    // 换算率不在本模块职责内；不做猜测，直接拒绝。
    return {
      ok: false,
      code: 'SCRAPE_CURRENCY_UNSUPPORTED',
      detail: `${entry.model} 的币种是 ${entry.currency}，需先换算成 USD`,
    }
  }

  // 第一关：四个维度齐全。
  // 缓存价在定价页上常以脚注或「缓存命中享 X 折」出现，最容易被漏。
  const missing = REQUIRED_KEYS.filter((k) => typeof rates[k] !== 'number' || !Number.isFinite(rates[k]))
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'SCRAPE_INCOMPLETE',
      detail: `${entry.model} 缺少 ${missing.join(' / ')}；缓存价不能留空，缺了会让整段账本高估`,
    }
  }

  // 第二关：非负且量级合理。
  for (const k of REQUIRED_KEYS) {
    if (rates[k] < 0) {
      return { ok: false, code: 'SCRAPE_NEGATIVE', detail: `${entry.model} 的 ${k} 为负数` }
    }
    if (rates[k] > MAX_USD_PER_MTOK) {
      return {
        ok: false,
        code: 'SCRAPE_MAGNITUDE',
        detail: `${entry.model} 的 ${k} = ${rates[k]}，超过 ${MAX_USD_PER_MTOK}/M 的上限，疑似单位或小数点错误`,
      }
    }
  }

  // 第三关：缓存必须比未缓存便宜。
  //
  // 这是物理约束，不是经验值——所有厂商的缓存价都低于 input 价
  // （实测 input/cacheRead 比值在 10–50 之间）。反了说明抽取出错，
  // 最常见的就是「漏了 cacheRead，用 input 填」。
  if (rates.cacheRead > rates.input) {
    return {
      ok: false,
      code: 'SCRAPE_CACHE_NOT_CHEAPER',
      detail: `${entry.model} 的 cacheRead (${rates.cacheRead}) > input (${rates.input})，缓存不该比未缓存贵`,
    }
  }

  return { ok: true, rates: { ...rates } }
}

/**
 * 与上一版快照对比，判断变动是否可自动采纳。
 *
 * @param {Record<string, number>} next      本次抽取的单价
 * @param {Record<string, number> | undefined} prev  上一版单价（同一 provider + model）
 * @returns {{ ok: true } | { ok: false, code: string, detail: string }}
 */
export function checkDrift(next, prev) {
  if (!prev) return { ok: true } // 新模型，没有可比基线

  for (const k of REQUIRED_KEYS) {
    const before = prev[k]
    const after = next[k]
    if (typeof before !== 'number' || typeof after !== 'number') continue
    if (before === 0 && after === 0) continue

    // 从 0 变成非 0（或反之）无法用比值衡量，一律转人工。
    if (before === 0 || after === 0) {
      return {
        ok: false,
        code: 'SCRAPE_DRIFT_ZERO',
        detail: `${k} 由 ${before} 变为 ${after}，跨越零点需人工确认`,
      }
    }

    const ratio = Math.max(after / before, before / after)
    if (ratio > MAX_RATIO_CHANGE) {
      return {
        ok: false,
        code: 'SCRAPE_DRIFT_TOO_LARGE',
        detail: `${k} 由 ${before} 变为 ${after}（${ratio.toFixed(1)} 倍），超过 ${MAX_RATIO_CHANGE} 倍需人工确认`,
      }
    }
  }

  return { ok: true }
}

/**
 * 抓取结果 → 快照。
 *
 * 逐条校验；任何一条不通过都**整份拒绝**，不做「部分采纳」——
 * 半份价表比没有更危险，因为「有价」和「缺价」在账本里看起来不一样，
 * 但都算不出正确金额。
 *
 * @param {{ provider: string, models: Array<{model: string, rates?: object, currency?: string}> }} scraped
 * @param {{ accountId?: string, fetchedAt?: string, previous?: object }} [opts]
 * @returns {{ ok: true, snapshot: object, rejected: [] } | { ok: false, code: string, detail: string, rejected: object[] }}
 */
export function snapshotFromScraped(
  scraped,
  { accountId, fetchedAt = new Date().toISOString(), previous, sourceUrl = '' } = {},
) {
  const provider = scraped?.provider
  if (typeof provider !== 'string' || provider.length === 0) {
    return { ok: false, code: 'SCRAPE_NO_PROVIDER', detail: '抓取结果未声明 provider', rejected: [] }
  }
  if (!Array.isArray(scraped?.models) || scraped.models.length === 0) {
    return { ok: false, code: 'SCRAPE_NO_MODELS', detail: `${provider} 没有任何模型`, rejected: [] }
  }

  const prevRules = new Map()
  for (const rule of previous?.rules ?? []) {
    for (const model of rule.when?.model ?? []) prevRules.set(model, rule.rates?.tokens ?? {})
  }

  const rejected = []
  const rules = []

  for (const entry of scraped.models) {
    const valid = validateScrapedRates(entry)
    if (!valid.ok) {
      rejected.push({ model: entry?.model, code: valid.code, detail: valid.detail })
      continue
    }

    const drift = checkDrift(valid.rates, prevRules.get(entry.model))
    if (!drift.ok) {
      rejected.push({ model: entry?.model, code: drift.code, detail: drift.detail })
      continue
    }

    rules.push({
      id: `scraped:${provider}:${entry.model}`,
      when: { model: [entry.model] },
      rates: { tokens: valid.rates },
    })
  }

  if (rejected.length > 0) {
    return {
      ok: false,
      code: 'SCRAPE_REJECTED',
      detail: `${rejected.length} / ${scraped.models.length} 个模型未通过校验：` +
        rejected.slice(0, 3).map((r) => `${r.model}（${r.code}）`).join('；') +
        (rejected.length > 3 ? ' 等' : ''),
      rejected,
    }
  }

  const usable = rules
  const hash = hashRules(usable)
  // `hash` 相同＝内容没变：不产生新版本（R-7 / AC-FUNC-07）。
  // 复用上一版的 id 并把 fetchedAt 沿用，调用方据此知道「没有新东西」。
  const unchanged = previous?.hash != null && previous.hash === hash

  return {
    ok: true,
    rejected: [],
    unchanged,
    hash,
    snapshot: {
      // `v1` 是写死的旧值，直接交给 `PriceSnapshot` 会缺 `hash` 字段。
      // 版本号由调用方按已有快照递增；这里只保证形状合法。
      id: unchanged ? previous.id : (previous?.id ? nextVersionOf(previous.id) : 'v1'),
      accountId: accountId ?? previous?.accountId ?? provider,
      provider,
      fetchedAt: unchanged ? previous.fetchedAt : fetchedAt,
      formatVersion: 2,
      unit: 'per-token',
      // 价必须可审计：记住它从哪个页面来（04 §6、T-5）。
      source: previous?.source ?? { kind: 'scraped', url: sourceUrl },
      base: previous?.base ?? {},
      rules: usable,
      entries: usable.map((r) => ({ model: r.when.model[0], availability: 'ok' })),
      hash,
    },
  }
}

/**
 * 规则集的稳定哈希（R-7 的「`hash` 相同不产生新版本」）。
 *
 * 只对**计价相关**的内容取哈希：模型名、四项单价、条件、倍率。
 * 不含 `fetchedAt`、`id`、`url`——那些变了不代表价格变了，
 * 把它们算进去会让「同一个价每次抓取都像新的」。
 */
export function hashRules(rules) {
  const canonical = (rules ?? []).map((r) => ({
    model: [...(r.when?.model ?? [])].sort(),
    rates: canonicalize(r.rates ?? {}),
    when: canonicalize(r.when ?? {}),
    modifiers: (r.modifiers ?? []).map(canonicalize),
  }))
  // 按模型名排序，避免「抓取顺序变了」被误判成内容变化。
  canonical.sort((a, b) => String(a.model[0]).localeCompare(String(b.model[0])))
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 32)
}

/** 递归按 key 排序，保证同一份内容得到同一个字符串。 */
function canonicalize(value) {
  if (value == null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalize)
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key])
  return out
}

/** `v3` → `v4`；无法解析时退回 `v1`。 */
function nextVersionOf(id) {
  const m = /^v(\d+)$/.exec(String(id))
  return m ? `v${Number(m[1]) + 1}` : 'v1'
}

/**
 * 把抽取要求写成给模型的提示词。
 *
 * 刻意要求**逐项给出、不许省略**：模型倾向于只答页面上显眼的两个价，
 * 而 cacheRead 往往在脚注里。要求显式给出「未提及」也比留空好——
 * 留空会被当成「不用管」，写「未提及」才知道是真的没有。
 *
 * @param {{ provider: string, url: string, html: string }} input
 * @returns {string}
 */
export function buildExtractionPrompt({ provider, url, html }) {
  return [
    `从下面的定价页中提取 ${provider} 每个模型的四项单价。`,
    '',
    '要求：',
    '1. 单位为「美元 / 百万 token」，页面上若是「每 1000 token」或「每 token」必须先换算。',
    '2. 四项必须全部给出：input（输入）、output（输出）、cacheRead（缓存读取）、cacheWrite（缓存写入）。',
    '3. 页面上没写的项，填 null，不要猜，也不要用其他项的值代替。',
    '4. 只输出 JSON，形如：',
    '   {"provider":"...","models":[{"model":"...","rates":{"input":0,"output":0,"cacheRead":null,"cacheWrite":null},"currency":"USD"}]}',
    '5. 不要解释，不要 markdown 代码块。',
    '',
    `页面地址：${url}`,
    '',
    '页面内容：',
    html,
  ].join('\n')
}
