/**
 * 通用模型目录规范（models.yaml）。
 *
 * 一份可读文件同时声明：
 *   - models: candidateId -> { provider, model, label?, pricing? }
 *   - routing: baseline / roles（自动选择规则）/ policy（默认 auto|locked|off）
 *   - accounts: 账户与订阅/API 池（归属与有效期）
 *
 * 编译成现有运行时配置：
 *   candidates / preferences / baseline / policy / accounts + 价格快照规则。
 * 不碰宿主、不读文件；YAML 解析与文件读取由调用方注入/包装。
 */
import { parse as parseYaml } from 'yaml'

export const CATALOG_VERSION = 1
const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'imageOutput']
const WINDOW_KEYS = ['peak', 'offPeak']
const EXTERNAL_RE = /^(call|page|char|hour|image)\.[a-z0-9][a-z0-9._-]*$/
const MATCH_KEYS = new Set(['window', 'origin'])
const WHEN_KEYS = new Set([
  'window', 'origin', 'batch', 'speed', 'residency', 'cacheDuration',
  'promptTokensAtLeast', 'promptTokensBelow',
])
const MODEL_KEYS = new Set(['provider', 'model', 'label', 'pricing'])
const PRICING_KEYS = new Set(['currency', 'unit', 'rates', 'windows', 'tiers', 'modifiers', 'external'])
const ROUTING_KEYS = new Set(['baseline', 'roles', 'policy'])

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v)
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

function err(errors, path, message) {
  errors.push(`${path}: ${message}`)
}

function validateTokenRates(raw, path, errors, { required = true } = {}) {
  if (!isPlainObject(raw)) {
    if (required) err(errors, path, '应为对象（token 单价）')
    return null
  }
  const keys = Object.keys(raw)
  if (required && keys.length === 0) {
    err(errors, path, '至少需要一个 token 单价（input/output/cacheRead/cacheWrite/imageOutput）')
  }
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!TOKEN_KEYS.includes(k)) {
      err(errors, `${path}.${k}`, `不支持的 token 单价键（允许：${TOKEN_KEYS.join(' / ')}）`)
      continue
    }
    if (!isFiniteNumber(v) || v < 0) {
      err(errors, `${path}.${k}`, '必须是非负有限数字（USD / 1M tokens）')
      continue
    }
    out[k] = v
  }
  return Object.keys(out).length > 0 ? out : null
}

function mergeRates(base, overrides) {
  return { ...(base ?? {}), ...(overrides ?? {}) }
}

function compilePricingRules({ candidateId, provider, model, pricing, errors, path }) {
  if (pricing == null) return []
  if (!isPlainObject(pricing)) {
    err(errors, path, '应为对象')
    return []
  }
  for (const key of Object.keys(pricing)) {
    if (!PRICING_KEYS.has(key)) {
      err(errors, `${path}.${key}`, `未知字段（允许：${[...PRICING_KEYS].join(' / ')}）`)
    }
  }
  const currency = pricing.currency ?? 'USD'
  if (currency !== 'USD') {
    err(errors, `${path}.currency`, 'v1 仅支持 USD（记账引擎的默认金额单位）')
  }
  const unit = pricing.unit ?? 'per-1m-tokens'
  if (unit !== 'per-1m-tokens') {
    err(errors, `${path}.unit`, 'v1 仅支持 per-1m-tokens（USD / 1M tokens）')
  }
  const baseRates = validateTokenRates(pricing.rates, `${path}.rates`, errors)
  if (baseRates == null) return []

  const windowRates = {}
  if (pricing.windows != null) {
    if (!isPlainObject(pricing.windows)) {
      err(errors, `${path}.windows`, '应为对象（键：peak / offPeak）')
    } else {
      for (const [w, raw] of Object.entries(pricing.windows)) {
        if (!WINDOW_KEYS.includes(w)) {
          err(errors, `${path}.windows.${w}`, `不支持的时段（允许：${WINDOW_KEYS.join(' / ')}）`)
          continue
        }
        const rates = validateTokenRates(raw, `${path}.windows.${w}`, errors, { required: false })
        if (rates != null) windowRates[w] = rates
      }
    }
  }

  const tiers = []
  if (pricing.tiers != null) {
    if (!Array.isArray(pricing.tiers) || pricing.tiers.length === 0) {
      err(errors, `${path}.tiers`, '应为非空数组')
    } else {
      let lastThreshold = -1
      for (const [i, tier] of pricing.tiers.entries()) {
        const tp = `${path}.tiers[${i}]`
        if (!isPlainObject(tier)) { err(errors, tp, '应为对象'); continue }
        for (const k of Object.keys(tier)) {
          if (k !== 'promptTokensAtLeast' && k !== 'rates') {
            err(errors, `${tp}.${k}`, '未知字段（允许：promptTokensAtLeast / rates）')
          }
        }
        const at = tier.promptTokensAtLeast
        if (!Number.isSafeInteger(at) || at < 0) {
          err(errors, `${tp}.promptTokensAtLeast`, '必须是非负整数（prompt tokens 阈值）')
        } else if (at <= lastThreshold) {
          err(errors, `${tp}.promptTokensAtLeast`, '必须按严格递增顺序排列')
        } else {
          lastThreshold = at
        }
        const rates = validateTokenRates(tier.rates, `${tp}.rates`, errors, { required: false })
        if (rates == null) { err(errors, `${tp}.rates`, '至少需要一个覆盖单价'); continue }
        if (Number.isSafeInteger(at) && at >= 0) tiers.push({ at, rates })
      }
    }
  }

  const external = {}
  if (pricing.external != null) {
    if (!isPlainObject(pricing.external)) {
      err(errors, `${path}.external`, '应为对象（键：call.* / page.* / char.* / hour.* / image.*）')
    } else {
      for (const [k, v] of Object.entries(pricing.external)) {
        if (!EXTERNAL_RE.test(k)) {
          err(errors, `${path}.external.${k}`, '键不合法（示例：call.search / page.render）')
          continue
        }
        if (!isFiniteNumber(v) || v < 0) {
          err(errors, `${path}.external.${k}`, '必须是非负有限数字')
          continue
        }
        // 目录里 external 用 USD / 单位书写；引擎按微美元累加，这里乘 1e6 并取整。
        external[k] = Math.round(v * 1_000_000)
      }
    }
  }

  const modifiers = []
  if (pricing.modifiers != null) {
    if (!Array.isArray(pricing.modifiers)) {
      err(errors, `${path}.modifiers`, '应为数组')
    } else {
      for (const [i, m] of pricing.modifiers.entries()) {
        const mp = `${path}.modifiers[${i}]`
        if (!isPlainObject(m)) { err(errors, mp, '应为对象'); continue }
        for (const k of Object.keys(m)) {
          if (!['name', 'factor', 'when', 'appliesTo'].includes(k)) {
            err(errors, `${mp}.${k}`, '未知字段（允许：name / factor / when / appliesTo）')
          }
        }
        if (typeof m.name !== 'string' || m.name === '') err(errors, `${mp}.name`, '必须是非空字符串')
        if (!isFiniteNumber(m.factor) || m.factor <= 0) err(errors, `${mp}.factor`, '必须是正有限数字')
        if (m.when != null) {
          if (!isPlainObject(m.when)) {
            err(errors, `${mp}.when`, '应为对象')
          } else {
            for (const k of Object.keys(m.when)) {
              if (!WHEN_KEYS.has(k) || k === 'model' || k === 'origin') {
                err(errors, `${mp}.when.${k}`, '不支持的修饰条件')
              }
            }
          }
        }
        if (m.appliesTo != null && (!Array.isArray(m.appliesTo) || !m.appliesTo.every((x) => typeof x === 'string' && x !== ''))) {
          err(errors, `${mp}.appliesTo`, '应为非空字符串数组（如 ["tokens.input"]）')
        }
        modifiers.push({
          name: m.name,
          factor: m.factor,
          ...(m.when != null ? { when: { ...m.when } } : {}),
          ...(m.appliesTo != null ? { appliesTo: [...m.appliesTo] } : {}),
        })
      }
    }
  }

  // 生成互斥的规则：base <- 阶梯 <- 时段覆盖（时段覆盖最后生效）。
  const windows = Object.keys(windowRates).length > 0 ? WINDOW_KEYS : [null]
  const tierRanges = []
  if (tiers.length === 0) {
    tierRanges.push({ at: null, below: null, rates: {} })
  } else {
    tierRanges.push({ at: null, below: tiers[0].at, rates: {} })
    let cumulative = {}
    for (let i = 0; i < tiers.length; i += 1) {
      cumulative = mergeRates(cumulative, tiers[i].rates)
      tierRanges.push({
        at: tiers[i].at,
        below: tiers[i + 1]?.at ?? null,
        rates: cumulative,
      })
    }
  }

  const rules = []
  for (const window of windows) {
    for (const range of tierRanges) {
      const tokens = mergeRates(mergeRates(mergeRates(baseRates, range.rates), window ? windowRates[window] ?? {} : {}), {})
      const when = { model: [model] }
      if (window) when.window = window
      if (range.at != null) when.promptTokensAtLeast = range.at
      if (range.below != null) when.promptTokensBelow = range.below
      const rates = {}
      if (Object.keys(tokens).length > 0) rates.tokens = tokens
      if (Object.keys(external).length > 0) rates.external = { ...external }
      rules.push({
        id: `catalog:${provider}:${model}:${window ?? 'any'}:${range.at ?? 0}-${range.below ?? 'inf'}`,
        when,
        rates,
        ...(modifiers.length > 0 ? { modifiers: modifiers.map((m) => ({ ...m })) } : {}),
      })
    }
  }
  void candidateId
  return rules
}

function validateMatch(raw, path, errors, { allowOrigin = true } = {}) {
  if (!isPlainObject(raw)) {
    err(errors, path, '应为对象')
    return null
  }
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!MATCH_KEYS.has(k) || (!allowOrigin && k === 'origin')) {
      err(errors, `${path}.${k}`, '不支持的匹配条件（允许：window / origin）')
      continue
    }
    if (k === 'window' && v !== 'peak' && v !== 'offPeak') {
      err(errors, `${path}.window`, '只能是 peak 或 offPeak')
      continue
    }
    if (k === 'origin' && v !== 'main' && v !== 'subagent') {
      err(errors, `${path}.origin`, '只能是 main 或 subagent')
      continue
    }
    out[k] = v
  }
  return out
}

function compileAccounts(raw, errors) {
  if (raw == null) return []
  if (!Array.isArray(raw)) {
    err(errors, 'accounts', '应为数组')
    return []
  }
  const out = []
  for (const [i, acct] of raw.entries()) {
    const ap = `accounts[${i}]`
    if (!isPlainObject(acct)) { err(errors, ap, '应为对象'); continue }
    if (typeof acct.id !== 'string' || acct.id === '') err(errors, `${ap}.id`, '必须是非空字符串')
    if (acct.providers != null && (!Array.isArray(acct.providers) || !acct.providers.every((p) => typeof p === 'string' && p !== ''))) {
      err(errors, `${ap}.providers`, '应为非空 provider 字符串数组')
    }
    if (acct.pools != null) {
      if (!Array.isArray(acct.pools)) {
        err(errors, `${ap}.pools`, '应为数组')
      } else {
        for (const [j, pool] of acct.pools.entries()) {
          const pp = `${ap}.pools[${j}]`
          if (!isPlainObject(pool)) { err(errors, pp, '应为对象'); continue }
          if (typeof pool.id !== 'string' || pool.id === '') err(errors, `${pp}.id`, '必须是非空字符串')
          if (pool.kind != null && pool.kind !== 'subscription' && pool.kind !== 'api') {
            err(errors, `${pp}.kind`, '只能是 subscription 或 api')
          }
          if (pool.covers != null && (!Array.isArray(pool.covers) || !pool.covers.every((c) => typeof c === 'string' && c !== ''))) {
            err(errors, `${pp}.covers`, '应为模型名或 "*" 的字符串数组')
          }
          if (pool.periodEnd != null && (typeof pool.periodEnd !== 'string' || Number.isNaN(Date.parse(pool.periodEnd)))) {
            err(errors, `${pp}.periodEnd`, '应为合法 ISO 时间字符串')
          }
        }
      }
    }
    out.push(acct)
  }
  return out
}

/**
 * 编译/校验一份模型目录（对象）。
 *
 * @param {unknown} raw
 * @returns {{ ok: true, value: object, errors: [] } | { ok: false, errors: string[] }}
 */
export function compileModelCatalog(raw) {
  const errors = []
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['catalog: 顶层应为对象'] }
  }
  for (const key of Object.keys(raw)) {
    if (!['version', 'models', 'routing', 'accounts'].includes(key)) {
      err(errors, key, '未知顶层字段（允许：version / models / routing / accounts）')
    }
  }
  if (raw.version !== CATALOG_VERSION) {
    err(errors, 'version', `必须为 ${CATALOG_VERSION}（当前：${JSON.stringify(raw.version)}）`)
  }
  if (!isPlainObject(raw.models) || Object.keys(raw.models).length === 0) {
    err(errors, 'models', '应为非空对象（candidateId -> 模型定义）')
  }
  const models = isPlainObject(raw.models) ? raw.models : {}
  const candidates = {}
  const labels = {}
  const snapshotsByProvider = new Map()
  const routes = new Map()

  for (const [candidateId, def] of Object.entries(models)) {
    const path = `models[${candidateId}]`
    if (typeof candidateId !== 'string' || candidateId === '' || candidateId.trim() !== candidateId) {
      err(errors, path, 'candidateId 不能为空或含首尾空白')
      continue
    }
    if (!isPlainObject(def)) { err(errors, path, '应为对象'); continue }
    for (const key of Object.keys(def)) {
      if (!MODEL_KEYS.has(key)) err(errors, `${path}.${key}`, `未知字段（允许：${[...MODEL_KEYS].join(' / ')}）`)
    }
    const provider = def.provider
    const model = def.model
    if (typeof provider !== 'string' || provider === '') err(errors, `${path}.provider`, '必须是非空字符串')
    if (typeof model !== 'string' || model === '') err(errors, `${path}.model`, '必须是非空字符串')
    if (def.label != null && (typeof def.label !== 'string' || def.label === '')) {
      err(errors, `${path}.label`, '应为非空字符串')
    }
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') continue

    const routeKey = `${provider}::${model}`
    if (routes.has(routeKey)) {
      err(errors, path, `与 models[${routes.get(routeKey)}] 重复使用同一路线 ${provider}/${model}`)
    } else {
      routes.set(routeKey, candidateId)
    }
    candidates[candidateId] = { provider, model }
    if (typeof def.label === 'string' && def.label !== '') labels[candidateId] = def.label

    const rules = compilePricingRules({
      candidateId, provider, model, pricing: def.pricing, errors, path: `${path}.pricing`,
    })
    if (rules.length > 0) {
      if (!snapshotsByProvider.has(provider)) snapshotsByProvider.set(provider, { rules: [], models: new Set() })
      const slot = snapshotsByProvider.get(provider)
      slot.rules.push(...rules)
      slot.models.add(model)
    }
  }

  const preferences = {}
  let baseline = null
  let policy = {}
  if (raw.routing != null) {
    if (!isPlainObject(raw.routing)) {
      err(errors, 'routing', '应为对象')
    } else {
      for (const key of Object.keys(raw.routing)) {
        if (!ROUTING_KEYS.has(key)) err(errors, `routing.${key}`, `未知字段（允许：${[...ROUTING_KEYS].join(' / ')}）`)
      }
      const checkCandidate = (id, path) => {
        if (typeof id !== 'string' || id === '' || candidates[id] == null) {
          err(errors, path, `引用了不存在的模型：${JSON.stringify(id)}`)
          return false
        }
        return true
      }
      if (raw.routing.baseline != null) {
        if (typeof raw.routing.baseline === 'string') {
          if (checkCandidate(raw.routing.baseline, 'routing.baseline')) baseline = raw.routing.baseline
        } else if (isPlainObject(raw.routing.baseline)) {
          const out = {}
          for (const [role, id] of Object.entries(raw.routing.baseline)) {
            if (checkCandidate(id, `routing.baseline.${role}`)) out[role] = id
          }
          baseline = out
        } else {
          err(errors, 'routing.baseline', '应为 candidateId 字符串或 { role: candidateId } 对象')
        }
      }
      if (raw.routing.roles != null) {
        if (!isPlainObject(raw.routing.roles)) {
          err(errors, 'routing.roles', '应为对象（role -> 规则）')
        } else {
          for (const [role, spec] of Object.entries(raw.routing.roles)) {
            const rp = `routing.roles.${role}`
            if (!isPlainObject(spec)) { err(errors, rp, '应为对象'); continue }
            for (const k of Object.keys(spec)) {
              if (k !== 'rules' && k !== 'qualityFloor') err(errors, `${rp}.${k}`, '未知字段（允许：rules / qualityFloor）')
            }
            if (!Array.isArray(spec.rules) || spec.rules.length === 0) {
              err(errors, `${rp}.rules`, '应为非空数组')
              continue
            }
            const compiledRules = []
            const routeKeys = new Set()
            for (const [i, rule] of spec.rules.entries()) {
              const rulePath = `${rp}.rules[${i}]`
              if (!isPlainObject(rule)) { err(errors, rulePath, '应为对象'); continue }
              for (const k of Object.keys(rule)) {
                if (k !== 'when' && k !== 'order') err(errors, `${rulePath}.${k}`, '未知字段（允许：when / order）')
              }
              const match = rule.when == null ? null : validateMatch(rule.when, `${rulePath}.when`, errors)
              if (!Array.isArray(rule.order) || rule.order.length === 0) {
                err(errors, `${rulePath}.order`, '应为非空 candidateId 数组')
                continue
              }
              const order = []
              for (const [j, id] of rule.order.entries()) {
                if (!checkCandidate(id, `${rulePath}.order[${j}]`)) continue
                order.push(id)
                const c = candidates[id]
                routeKeys.add(`${c.provider}::${c.model}`)
              }
              if (order.length > 0) {
                compiledRules.push({ ...(match != null ? { match } : {}), order })
              }
            }
            if (spec.qualityFloor != null && !isPlainObject(spec.qualityFloor)) {
              err(errors, `${rp}.qualityFloor`, '应为对象')
            }
            if (routeKeys.size > 1 && spec.qualityFloor?.attested !== true) {
              err(errors, `${rp}.qualityFloor`, '规则引用多条不同 provider/model 路线时必须声明 qualityFloor.attested: true')
            }
            preferences[role] = {
              ...(spec.qualityFloor != null ? { qualityFloor: { ...spec.qualityFloor } } : {}),
              rules: compiledRules,
            }
          }
        }
      }
      if (raw.routing.policy != null) {
        if (!isPlainObject(raw.routing.policy)) {
          err(errors, 'routing.policy', '应为对象')
        } else {
          for (const k of Object.keys(raw.routing.policy)) {
            if (k !== 'mode' && k !== 'lock') err(errors, `routing.policy.${k}`, '未知字段（允许：mode / lock）')
          }
          const mode = raw.routing.policy.mode
          if (mode != null && !['auto', 'locked', 'off'].includes(mode)) {
            err(errors, 'routing.policy.mode', '只能是 auto / locked / off')
          }
          const lock = raw.routing.policy.lock
          if (lock != null) {
            if (typeof lock === 'string') {
              if (checkCandidate(lock, 'routing.policy.lock')) policy.lock = lock
            } else if (isPlainObject(lock)) {
              const out = {}
              for (const [role, id] of Object.entries(lock)) {
                if (checkCandidate(id, `routing.policy.lock.${role}`)) out[role] = id
              }
              policy.lock = out
            } else {
              err(errors, 'routing.policy.lock', '应为 candidateId 字符串或 { role: candidateId } 对象')
            }
          }
          if (mode === 'locked' && lock == null) {
            err(errors, 'routing.policy.lock', 'mode 为 locked 时必须提供 lock')
          }
          if (mode != null) policy.mode = mode
        }
      }
    }
  }

  const accounts = compileAccounts(raw.accounts, errors)

  if (errors.length > 0) return { ok: false, errors }

  const snapshots = [...snapshotsByProvider.entries()].map(([provider, slot]) => ({
    id: 'v1',
    accountId: provider,
    provider,
    fetchedAt: new Date(0).toISOString(),
    formatVersion: 2,
    unit: 'per-token',
    rules: slot.rules,
    entries: [...slot.models].map((model) => ({ model, availability: 'ok' })),
  }))

  return {
    ok: true,
    errors: [],
    value: {
      candidates,
      preferences,
      baseline,
      policy,
      accounts,
      snapshots,
      labels,
    },
  }
}

/**
 * 解析 YAML 文本并编译。解析失败返回可读错误。
 */
export function parseModelCatalog(text) {
  let raw
  try {
    raw = parseYaml(String(text ?? ''))
  } catch (error) {
    return { ok: false, errors: [`catalog: YAML 解析失败：${String(error?.message ?? error)}`] }
  }
  return compileModelCatalog(raw)
}

/**
 * 把模型目录编译产物合并进运行时配置。
 * 显式配置优先于目录默认值（目录提供基线，profile 可覆盖）。
 */
export function mergeCatalogIntoConfig(merged, catalogValue) {
  if (catalogValue == null) return merged
  const cat = catalogValue
  return {
    ...merged,
    candidates: { ...(cat.candidates ?? {}), ...(merged.candidates ?? {}) },
    preferences: { ...(cat.preferences ?? {}), ...(merged.preferences ?? {}) },
    baseline: merged.baseline ?? cat.baseline ?? null,
    accounts: Array.isArray(merged.accounts) && merged.accounts.length > 0
      ? merged.accounts
      : (cat.accounts ?? []),
    policy: {
      ...(cat.policy ?? {}),
      ...(merged.policy ?? {}),
      ...((cat.policy?.mode != null && merged.policy?.mode == null) ? { mode: cat.policy.mode } : {}),
      ...((cat.policy?.lock != null && merged.policy?.lock == null) ? { lock: cat.policy.lock } : {}),
    },
    _catalogSnapshots: cat.snapshots ?? [],
    _catalogLabels: cat.labels ?? {},
  }
}
