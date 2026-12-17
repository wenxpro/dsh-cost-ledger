#!/usr/bin/env node
/**
 * 从订阅商官方定价页抓取价格，固化到本地文件。
 *
 * 用法：
 *   node scripts/sync-official-prices.mjs                # 抓全部已登记源
 *   node scripts/sync-official-prices.mjs commandcode    # 只抓一个
 *   node scripts/sync-official-prices.mjs --check        # 只比对，不写文件
 *
 * 产物：`packages/cost-ledger/prices/official/<id>.json`，随包发布，形状是 `manual` 可直接吃的
 * `{providers: {<provider>: {models: {<modelId>: {input,output,cacheRead,cacheWrite}}}}}`
 * 外加 `_meta` 记录来源与抓取时间。
 *
 * 为什么固化成文件而不是每次运行时抓：
 *   - 账本必须可复现：同一个 token 用量在任何时候都要算同一个金额；
 *   - 定价页会改版，运行时抓等于让历史账本随页面漂移；
 *   - 固化后可以进 code review，价格变化有人看得见。
 *
 * 退出码：0 成功且无变化 / 1 有变化（便于 CI 提醒）/ 2 抓取失败。
 */

import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  extractPricingFromHtml, modelIdOf, peakInfoOf,
} from '../packages/cost-ledger/src/pricing/official-html.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 已登记的订阅源。
 *
 * 新增订阅只需在这里加一条。**这是拓展新订阅的唯一入口。**
 *
 * 两种 `kind`：
 *   - `html-table`：官方页有「Model × 四价」表，直接解析（如 commandcode）；
 *   - `host-catalog`：官方页只给订阅额度、不给 token 单价，单价以宿主内置目录为准
 *     （如 opencode-go——它的 31 个模型价在 `pi-ai` 的 providers 数据里）。
 */
const SOURCES = {
  commandcode: {
    kind: 'html-table',
    provider: 'commandcode',
    url: 'https://commandcode.ai/docs/plans/goat',
    /**
     * 补充源：GOAT 计划页只列**本档可用**的模型，Pro/Max 档的模型不在表里。
     * 实测 `gemini-4-neon` 有 2 行真实用量却抓不到，覆盖率因此卡在 67.67%。
     * 价格与额度页内嵌全量 JSON（`{id, inputCost, outputCost, cacheReadCost}`）。
     */
    supplementUrl: 'https://commandcode.ai/docs/resources/pricing-limits',
    // 同一账户下的另一条 DSH provider，共用这把密钥与这份价。
    aliases: ['commandcode-claude'],
    // 账本里 commandcode 的模型带命名空间（deepseek/…、z-ai/…）。
    // 官网表不带前缀，所以这里按已知命名空间逐个补。
    namespaceByModel: {
      'deepseek-v4.1-flash': 'deepseek',
      'deepseek-v4.1-flash-fast': 'deepseek',
      'deepseek-v4-flash': 'deepseek',
      'deepseek-v4-flash-fast': 'deepseek',
      'deepseek-v4-flash-vision': 'deepseek',
      'deepseek-v4-pro': 'deepseek',
      'glm-5.3-flash': 'z-ai',
      'glm-5.3': 'z-ai',
      'gemini-4-neon': 'google',
    },
  },
  'opencode-go': {
    kind: 'host-catalog',
    provider: 'opencode-go',
    // 官方订阅页（仅作记录，用于 _meta.source 溯源）
    url: 'https://opencode.ai/console/go',
    // 单价来源：宿主内置目录。文件按 api 分桶，需展平。
    hostCatalogFile: 'opencode-go.json',
  },
  /**
   * DeepSeek 自有账户（BYOK）。
   *
   * 这不是订阅，是用自己的 API key 直连 DeepSeek。单价以宿主目录
   * `deepseek.json` 为准，也就是 DeepSeek 官方标价。
   * 实测它占真实账本 276 行（32%），不配就永远算不出钱。
   */
  'deepseek-account': {
    kind: 'host-catalog',
    provider: 'deepseek-account',
    url: 'https://api-docs.deepseek.com/quick_start/pricing',
    hostCatalogFile: 'deepseek.json',
  },
}

/** 需要同步的源 id（命令行参数），缺省为全部。 */
const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const wanted = args.filter((a) => !a.startsWith('--'))
const targets = wanted.length > 0 ? wanted : Object.keys(SOURCES)

let anyChanged = false
let anyFailed = false

for (const id of targets) {
  const src = SOURCES[id]
  if (!src) {
    console.error(`未登记的源：${id}（可用：${Object.keys(SOURCES).join(', ')}）`)
    anyFailed = true
    continue
  }

  let models = {}
  let peaks = {}
  let dropped = 0
  let peakCount = 0
  let sourceNote = src.url

  if (src.kind === 'host-catalog') {
    // 官方页只给订阅额度，单价以宿主内置目录为准。
    const hostModels = readHostCatalogModels(src.hostCatalogFile)
    if (hostModels == null) {
      console.error(`${src.id ?? id}: 找不到宿主目录文件 ${src.hostCatalogFile}`)
      anyFailed = true
      continue
    }
    for (const [modelId, rates] of Object.entries(hostModels)) {
      models[modelId] = { ...rates }
    }
    sourceNote = `${src.url}（额度）+ 宿主目录 ${src.hostCatalogFile}（单价）`
  } else {
    let html
    try {
      const res = await fetch(src.url, { headers: { 'user-agent': 'Mozilla/5.0 (cost-ledger sync)' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      html = await res.text()
    } catch (err) {
      console.error(`${id}: 抓取失败 ${src.url} — ${err.message}`)
      anyFailed = true
      continue
    }

    const parsed = extractPricingFromHtml(html)
    if (!parsed.ok) {
      console.error(`${id}: 解析失败 ${parsed.code} — ${parsed.detail}`)
      anyFailed = true
      continue
    }
    dropped = parsed.dropped

    for (const { model, rates } of parsed.rows) {
      const bareId = modelIdOf(model)
      const ns = src.namespaceByModel?.[bareId]
      const fullId = ns ? `${ns}/${bareId}` : bareId
      models[fullId] = { ...rates }

      // 版本号写法不一：官网 `claude-sonnet-5.5`，账本是 `claude-sonnet-5-5`
      // （宿主把 provider 的连字符风格带进了模型名）。两种都登记，
      // 否则这类模型永远匹配不上。
      const altId = bareId.replace(/\./g, '-')
      if (altId !== bareId) {
        const altFull = ns ? `${ns}/${altId}` : altId
        if (!models[altFull]) models[altFull] = { ...rates }
      }

      // 分时价：表内是非高峰价，高峰价写在单元格说明里。
      // **不塞进 rates**——`rates` 会被当作 `{input,output,…}` 直接喂给计价引擎，
      // 混进 `_peak` 会污染单价表。单独放 `peaks`，由 `toManual` 转成两条规则。
      const peak = peakInfoOf(model)
      if (peak) {
        const peakOf = { input: peak.peakInput, output: peak.peakOutput, windows: peak.windows }
        peaks[fullId] = peakOf
        if (altId !== bareId) peaks[ns ? `${ns}/${altId}` : altId] = peakOf
      }
      peakCount = Object.keys(peaks).length
    }

    // 补充源：GOAT 计划页只列**本档可用**的模型，Pro/Max 档的模型不在表里
    // （实测 `gemini-4-neon` 有 2 行真实用量却抓不到）。价格与额度页有全量
    // JSON，用它补齐主表没有的模型。
    if (src.supplementUrl) {
      const added = await supplementFromPricingLimits(src, models)
      if (added > 0) console.log(`${id}: 补充源补了 ${added} 个模型（${src.supplementUrl}）`)
    }
  }

  const payload = {
    _meta: {
      source: sourceNote,
      provider: src.provider,
      /**
       * 用同一份价表的其他 provider。
       *
       * 真实形态：`commandcode` 与 `commandcode-claude` 是同一账户下的
       * 两条 DSH provider（共用一把 `COMMANDCODE_API_KEY`，见 01-PRD §19、
       * GLOSSARY「账户」），官方页只有一份价。不映射就会有 18 行
       * `commandcode-claude` 的账永久算不出钱。
       */
      aliases: src.aliases ?? [],
      fetchedAt: new Date().toISOString(),
      modelCount: Object.keys(models).length,
      droppedRows: dropped,
      peakModels: peakCount,
      note: '由 scripts/sync-official-prices.mjs 从官方定价页生成，勿手改；要改请改脚本',
    },
    /**
     * 分时价单独一段：`{<modelId>: {input, output, windows}}`。
     *
     * 表内价是**非高峰价**，高峰价另记于此。不放进 `providers.*.models`，
     * 因为那里每一项都会被直接当成 `RateTable.tokens` 喂给计价引擎。
     */
    peaks,
    providers: { [src.provider]: { models } },
  }

  const outPath = resolve(ROOT, 'packages/cost-ledger/prices/official', `${id}.json`)
  const next = JSON.stringify(payload, null, 2) + '\n'
  const prev = existsSync(outPath) ? readFileSync(outPath, 'utf8') : null

  // 比对时只比 `providers`，`_meta.fetchedAt` 每次都变，不能算「价格变了」。
  const priceOnly = (text) => {
    if (text == null) return null
    try { return JSON.stringify(JSON.parse(text).providers) } catch { return null }
  }
  const changed = priceOnly(prev) !== JSON.stringify(payload.providers)
  anyChanged ||= changed

  if (checkOnly) {
    console.log(`${id}: ${changed ? '价格有变化' : '无变化'}（${Object.keys(models).length} 个模型）`)
    if (changed) {
      console.log(`  现有文件：${prev == null ? '不存在' : outPath}`)
    }
    continue
  }

  if (!changed && prev != null) {
    console.log(`${id}: 无变化，不重写（${Object.keys(models).length} 个模型）`)
    continue
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, next, 'utf8')
  console.log(`${id}: 已写入 ${outPath}（${Object.keys(models).length} 个模型` +
    `${peakCount > 0 ? `，${peakCount} 个含分时价` : ''}，丢弃 ${dropped} 行）`)
}

/**
 * 从宿主内置目录读某个 provider 的模型单价并展平。
 *
 * 宿主文件按 `api`（`openai-completions` / `anthropic-messages` …）分桶，
 * 同一个模型可能出现在多个桶里且价格相同——取第一个即可。
 *
 * @param {string} fileName
 * @returns {Record<string, object> | null}
 */
function readHostCatalogModels(fileName) {
  const candidates = [
    process.env.DSH_HOST_CATALOG_DIR,
    resolve(process.env.HOME ?? '', '.dsh/profiles/node_modules/@earendil-works/pi-ai/dist/providers/data'),
  ].filter(Boolean)

  for (const dir of candidates) {
    const path = resolve(dir, fileName)
    if (!existsSync(path)) continue

    let raw
    try { raw = JSON.parse(readFileSync(path, 'utf8')) } catch { continue }

    const out = {}
    for (const bucket of Object.values(raw ?? {})) {
      for (const [key, entry] of Object.entries(bucket ?? {})) {
        // 键形如 `chat:deepseek-v4-pro`，去掉 `type:` 前缀。
        const modelId = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
        const cost = entry?.cost
        if (!cost || typeof cost !== 'object') continue
        if (out[modelId]) continue

        const rates = {}
        for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) {
          if (typeof cost[k] === 'number') rates[k] = cost[k]
        }
        if (rates.input == null) continue
        out[modelId] = rates
      }
    }
    return out
  }
  return null
}

/**
 * 从「价格与额度」页补齐主表缺失的模型。
 *
 * 该页把全量价目内嵌成转义 JSON（`{\"id\":…,\"inputCost\":…}`），
 * 且**不是**合法 JSON 数组（混在页面脚本里），所以按对象逐个抠。
 *
 * 只补主表没有的模型：主表（计划页）才是该档实际可用的口径，
 * 补充源用于「计划页没列但账本真的用到」的模型。
 *
 * @param {object} src 源定义
 * @param {Record<string, object>} models 就地修改
 * @returns {Promise<number>} 补充的模型数
 */
async function supplementFromPricingLimits(src, models) {
  let html
  try {
    const res = await fetch(src.supplementUrl, { headers: { 'user-agent': 'Mozilla/5.0 (cost-ledger sync)' } })
    if (!res.ok) return 0
    html = await res.text()
  } catch {
    return 0
  }

  // 页面里每条形如：
  //   {\"id\":\"gemini-4-neon\",\"name\":\"Gemini 4 Neon\",...\"inputCost\":2,\"outputCost\":10,\"cacheReadCost\":0.1,...}
  // 反斜杠是页面脚本里的转义，先剥掉一层再匹配。
  const text = html.replace(/\\"/g, '"')
  const re = /\{"id":"([^"]+)"[^{}]*?"inputCost":([\d.]+)[^{}]*?"outputCost":([\d.]+)[^{}]*?"cacheReadCost":([\d.]+)/g

  let added = 0
  for (const m of text.matchAll(re)) {
    const [, rawId, input, output, cacheRead] = m
    const bareId = rawId.toLowerCase()
    const ns = src.namespaceByModel?.[bareId]
    const fullId = ns ? `${ns}/${bareId}` : bareId
    if (models[fullId]) continue

    const rates = {
      input: Number(input), output: Number(output), cacheRead: Number(cacheRead),
    }
    if (!Number.isFinite(rates.input) || !Number.isFinite(rates.output)) continue
    models[fullId] = rates

    const altId = bareId.replace(/\./g, '-')
    if (altId !== bareId) {
      const altFull = ns ? `${ns}/${altId}` : altId
      if (!models[altFull]) models[altFull] = { ...rates }
    }
    added += 1
  }
  return added
}

if (anyFailed) process.exit(2)
process.exit(anyChanged ? 1 : 0)
