/**
 * 计价引擎：把 Usage 按价格快照的规则集换算成金额。
 *
 * 语义（见 docs/04-DATA.md §3 与 ADR-0012）：
 *   - 规则**全部命中相加**，不是首个命中
 *   - 修正项各自带 `when` 与 `appliesTo`，只作用于**本规则提供**的单价键
 *   - 同一单价键被多条命中规则提供 → PRICING_RULE_CONFLICT
 *   - 有用量却无单价 → PRICING_UNPRICED_USAGE（不静默按 0 计）
 *   - 用量非负整数；否则 PRICING_INVALID_USAGE
 *   - `tokens.imageOutput` 是 `tokens.output` 的**子集**，拆开计价而非并列相加
 *   - 条件维度缺失时**不约束**（如 ctx 无 cacheDuration），不是判不命中
 *
 * 纯函数，不读时钟、不读配置、不发网络请求。
 */

/* ── 有理数 ─────────────────────────────────────────────── */

function gcd(a, b) {
  let x = a < 0n ? -a : a
  let y = b < 0n ? -b : b
  while (y) {
    const t = x % y
    x = y
    y = t
  }
  return x || 1n
}

/**
 * 把有限双精度**精确**还原为有理数（不是近似）。
 *
 * 用 `Number.prototype.toString()` 的最短往返十进制表示拆成「整数 + 小数 + 指数」，
 * 因此得到的是这个 double 的真实十进制值。指数形式（如 `1e-7`）也覆盖。
 *
 * 为什么不用「试分母」：`0.00075` 试到分母 10000 仍不整除，而十进制表示
 * `"0.00075"` 直接给出 `75/100000`。实测 27 条官方单价里有 3 条在试分母法下
 * 还原失败（`0.00075` 按次、`0.000225` 按页、`0.000045` 按字符），十进制法全部成功。
 */
export function rationalOf(x) {
  if (!Number.isFinite(x)) return null
  if (Number.isInteger(x)) return { num: BigInt(x), den: 1n }
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(x.toString())
  if (!m) return null
  const sign = m[1] === '-' ? -1n : 1n
  const frac = m[3] ?? ''
  const exp = Number(m[4] ?? 0)
  let num = BigInt(m[2] + frac) * sign
  let den = 10n ** BigInt(frac.length)
  if (exp > 0) num *= 10n ** BigInt(exp)
  else if (exp < 0) den *= 10n ** BigInt(-exp)
  const g = gcd(num, den)
  return { num: num / g, den: den / g }
}

/**
 * 用分母 ≤ 10000 的有理数**近似**一个浮点；失败返回 null。
 * 仅用于人为可读的倍率标注，精确重算走 `rationalOf`。
 */
export function findRational(x) {
  for (const den of [1, 2, 3, 4, 5, 8, 10, 16, 100, 1000, 10000]) {
    const num = x * den
    if (Number.isInteger(num)) return [num, den]
  }
  return null
}

/** 有理数四舍五入到整数（半值远离零）。 */
function roundDiv(num, den) {
  const negative = (num < 0n) !== (den < 0n)
  const a = num < 0n ? -num : num
  const b = den < 0n ? -den : den
  let q = a / b
  if ((a % b) * 2n >= b) q += 1n
  return Number(negative ? -q : q)
}

/* ── 条件求值 ───────────────────────────────────────────── */

/** 判断一个条件对象在当前上下文下是否成立。 */
export function conditionMatches(cond, ctx) {
  if (!cond) return true
  if (cond.model && !cond.model.includes(ctx.model)) return false
  if (cond.promptTokensAtLeast != null && ctx.promptTokens < cond.promptTokensAtLeast) return false
  if (cond.promptTokensBelow != null && ctx.promptTokens >= cond.promptTokensBelow) return false
  if (cond.window != null && cond.window !== ctx.window) return false
  if (cond.batch != null && cond.batch !== ctx.batch) return false
  if (cond.speed != null && cond.speed !== ctx.speed) return false
  if (cond.residency != null && cond.residency !== ctx.residency) return false
  // 缺失 ≠ 不命中：`ctx` 没有这个维度时该条件不参与约束。
  // 若判不命中，整条规则连同它提供的单价一起消失，该行 cost = null——
  // 把「不知道」变成「算不出」。见 04-DATA §3 与 ADR-0012 §9.2。
  if (cond.cacheDuration != null && ctx.cacheDuration != null && cond.cacheDuration !== ctx.cacheDuration) {
    return false
  }
  return true
}

/** 规则上下文：由账本行写入时的现场决定，事后可重放。 */
export function contextOf({ model, usage, window, batch, speed, residency, cacheDuration }) {
  const t = usage?.tokens ?? {}
  return {
    model,
    // 官方定义：prompt length 计入 cache read 与 cache write。
    // 与宿主 dsh-llm-pi-ai 的分段判定口径一致（它用 input+cacheRead+cacheWrite 比阈值）。
    promptTokens: (t.input ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0),
    // 未给时段时按非高峰计（`offPeak` 占 17/24 小时，且价源表内价即非高峰价）。
    // 用 `any` 会让带 `window` 条件的规则全部不命中——
    // 而分时价必须靠 `window` 区分高峰/非高峰，所以这里要归一化，不是留空。
    window: window ?? 'offPeak',
    batch: batch ?? false,
    speed: speed ?? 'standard',
    residency: residency ?? 'global',
    cacheDuration,
  }
}

/** 该修正是否作用于某个单价键路径（如 'tokens.input'）。 */
function appliesToKey(modifier, keyPath) {
  if (!modifier.appliesTo) return true
  return modifier.appliesTo.includes(keyPath)
}

/** 用量必须是非负整数：token 计数没有小数，静默取整会污染账本。 */
function invalidUsage(usage) {
  for (const group of ['tokens', 'external']) {
    for (const [k, v] of Object.entries(usage?.[group] ?? {})) {
      if (!Number.isSafeInteger(v) || v < 0) return `usage.${group}.${k} = ${v}`
    }
  }
  // `imageOutput` 是 `output` 的子集，超了说明上游字段有误。
  // 宿主用 `Math.min` 静默截断、LiteLLM 用 `max(0, …)` 补零，都是运行时不能抛异常的妥协；
  // 账本是事后核算，静默截断会把上游错误变成查不出原因的金额差，因此这里拒绝。
  // 见 04-DATA §3、ADR-0012 §9.1、archive/evidence/M1-schema-computation.md §2.9.1。
  const image = usage?.tokens?.imageOutput
  if (image != null) {
    const output = usage?.tokens?.output ?? 0
    if (image > output) return `usage.tokens.imageOutput = ${image} > output = ${output}`
  }
  return null
}

/* ── 规则匹配：两个入口共用同一份逻辑 ───────────────────── */

/**
 * 匹配规则并展开生效倍率。
 *
 * `priceOf` 与 `exactPriceOf` 都走这里，避免浮点路径与精确路径各自实现
 * 导致同一份数据给出两个结论。
 */
function buildPlan(snapshot, ctx, usage) {
  const bad = invalidUsage(usage)
  if (bad) return { ok: false, code: 'PRICING_INVALID_USAGE', detail: bad }

  const hits = (snapshot?.rules ?? []).filter((r) => conditionMatches(r.when, ctx))
  if (hits.length === 0) {
    return { ok: false, code: 'PRICING_NO_RULE', detail: `no rule matched for ${ctx.model}` }
  }

  // 累加各命中规则的单价；同一键重复出现是配置错误，不做任意取舍。
  const rates = { tokens: {}, external: {} }
  for (const rule of hits) {
    for (const [k, v] of Object.entries(rule.rates.tokens ?? {})) {
      if (rates.tokens[k] != null) {
        return {
          ok: false,
          code: 'PRICING_RULE_CONFLICT',
          detail: `rates.tokens.${k} provided by both ${rates.tokens[k].rule} and ${rule.id}`,
        }
      }
      rates.tokens[k] = { value: v, rule: rule.id }
    }
    for (const [k, v] of Object.entries(rule.rates.external ?? {})) {
      if (rates.external[k] != null) {
        return {
          ok: false,
          code: 'PRICING_RULE_CONFLICT',
          detail: `rates.external.${k} provided by both ${rates.external[k].rule} and ${rule.id}`,
        }
      }
      rates.external[k] = { value: v, rule: rule.id }
    }
  }

  // 每条规则下的修正项：按各自 when 判定是否生效。
  const active = []
  for (const rule of hits) {
    for (const m of rule.modifiers ?? []) {
      if (!conditionMatches(m.when, ctx)) continue
      active.push({
        name: m.name,
        factor: m.factor,
        appliesTo: m.appliesTo,
        rule: rule.id,
        ...(m.numerator != null ? { numerator: m.numerator, denominator: m.denominator } : {}),
      })
    }
  }

  // 有用量却无单价 = 定价配置不完整，必须报错而不是静默按 0 计。
  // 静默漏算会让 KPI-1 的覆盖率看起来正常而数字偏低。
  //
  // 例外：`imageOutput` 是 `output` 的子集，**不需要**自己的单价——
  // 缺 `imageOutput` 价时全部 output 按 `output` 计（04-DATA §3）。
  const imageCount = usage?.tokens?.imageOutput ?? 0
  const outputCount = usage?.tokens?.output ?? 0
  const imageHasRate = rates.tokens.imageOutput != null
  const textOutputCount = outputCount - (imageHasRate ? imageCount : 0)

  const unpriced = []
  for (const [k, v] of Object.entries(usage?.tokens ?? {})) {
    if (v === 0) continue
    if (k === 'imageOutput') continue
    if (k === 'output' && textOutputCount === 0) continue
    if (!rates.tokens[k]) unpriced.push(`usage.tokens.${k}`)
  }
  for (const [k, v] of Object.entries(usage?.external ?? {})) {
    if (v === 0) continue
    if (!rates.external[k]) unpriced.push(`usage.external.${k}`)
  }
  if (unpriced.length > 0) {
    return {
      ok: false,
      code: 'PRICING_UNPRICED_USAGE',
      detail: `usage without rate: ${unpriced.join(', ')} (hit rules: ${hits.map((r) => r.id).join(', ')})`,
    }
  }

  return { ok: true, hits, rates, active }
}

/**
 * 某个键的生效倍率链。
 *
 * 修正项只作用于**提供该键的规则**：跨规则越界是错的。
 * 实测反例（见 archive/evidence/M1-schema-computation.md §3）：DeepSeek 的 `off-peak`
 * 修正写在 token 规则里，`appliesTo` 缺省时把另一条规则提供的 `call.search`
 * 也打了 0.5 折，得到 210375 而正确值是 210750——漏算 375 微美元。
 *
 * 语义：`appliesTo` 缺省＝「本规则提供的全部键」，不是「快照里的全部键」。
 */
function modsFor(plan, keyPath, ruleId) {
  return plan.active.filter((m) => m.rule === ruleId && appliesToKey(m, keyPath))
}

/**
 * 列出本次真正参与结算的项：键路径、用量、单价、所属规则、生效倍率链。
 *
 * `tokens.imageOutput` 是 `tokens.output` 的**子集**，必须拆开而不是并列相加：
 *   `(output − imageOutput) × output 价 + imageOutput × imageOutput 价`
 * 并列相加会把同一批 token 算两遍（实测最多多算 320%，
 * 见 archive/evidence/M1-schema-computation.md §2.9.1）。
 */
function termsOf(plan, usage) {
  const terms = []
  const tokens = usage?.tokens ?? {}
  const imageCount = tokens.imageOutput ?? 0
  const imageHasRate = plan.rates.tokens.imageOutput != null
  // 缺 imageOutput 单价时全部 output 走 output 价（04-DATA §3）。
  const imagePart = imageHasRate ? imageCount : 0
  const textPart = (tokens.output ?? 0) - imagePart

  const push = (group, k, count) => {
    if (count === 0) return
    const r = plan.rates[group][k]
    if (!r) return
    const keyPath = `${group}.${k}`
    terms.push({ keyPath, count, rate: r.value, mods: modsFor(plan, keyPath, r.rule) })
  }

  for (const [k, count] of Object.entries(tokens)) {
    if (k === 'output' || k === 'imageOutput') continue
    push('tokens', k, count)
  }
  // 先 output 后 imageOutput：顺序不影响和，但让 effective 的写入顺序稳定。
  push('tokens', 'output', textPart)
  push('tokens', 'imageOutput', imagePart)

  for (const [k, count] of Object.entries(usage?.external ?? {})) {
    push('external', k, count)
  }
  return terms
}

/**
 * 按有理数精确结算，返回 { num, den }（微单位）。
 *
 * 全程不除法，最后一次才四舍五入，因此误差不随项数或倍率链长度累积。
 */
function settleExact(terms) {
  let num = 0n
  let den = 1n

  for (const t of terms) {
    const rr = rationalOf(t.rate)
    if (!rr) {
      return { ok: false, code: 'PRICING_NOT_EXACT', detail: `rate ${t.rate} for ${t.keyPath} is not finite` }
    }
    let tn = BigInt(t.count) * rr.num
    let td = rr.den

    for (const m of t.mods) {
      const mr = m.numerator != null && m.denominator != null
        ? { num: BigInt(m.numerator), den: BigInt(m.denominator) }
        : rationalOf(m.factor)
      if (!mr) {
        return {
          ok: false,
          code: 'PRICING_NOT_EXACT',
          detail: `modifier ${m.name} factor ${m.factor} has no rational form`,
        }
      }
      tn *= mr.num
      td *= mr.den
    }

    num = num * td + tn * den
    den *= td
  }

  const g = gcd(num, den)
  return { ok: true, num: num / g, den: den / g }
}

/* ── 对外入口 ───────────────────────────────────────────── */

/**
 * 计算生效单价与成本。
 *
 * 内部按有理数结算、最后一次舍入，因此与 `exactPriceOf` 的结论一致。
 *
 * @returns {{ ok: true, micro: number, rules: string[], modifiers: object[], effective: object }
 *          | { ok: false, code: string, detail: string }}
 */
export function priceOf(snapshot, ctx, usage) {
  const plan = buildPlan(snapshot, ctx, usage)
  if (!plan.ok) return plan

  const terms = termsOf(plan, usage)
  const exact = settleExact(terms)
  if (!exact.ok) return exact

  const effective = { tokens: {}, external: {} }
  for (const t of terms) {
    // 用有理数乘出倍率再转回 double：与结算走同一条路径，
    // 避免 `effective`（对账时用来核对）与 `micro`（实际记账）互相矛盾。
    const factor = t.mods.reduce(
      (acc, m) => {
        const mr = m.numerator != null && m.denominator != null
          ? { num: BigInt(m.numerator), den: BigInt(m.denominator) }
          : rationalOf(m.factor)
        return mr ? { num: acc.num * mr.num, den: acc.den * mr.den } : acc
      },
      { num: 1n, den: 1n },
    )
    // 键路径形如 `tokens.input` 或 `external.call.search`：只切第一个点，
    // 否则 `call.search` 会被截成 `call`。
    const dot = t.keyPath.indexOf('.')
    const group = t.keyPath.slice(0, dot)
    const key = t.keyPath.slice(dot + 1)
    effective[group][key] = (Number(factor.num) / Number(factor.den)) * t.rate
  }

  return {
    ok: true,
    micro: roundDiv(exact.num, exact.den),
    rules: plan.hits.map((r) => r.id),
    modifiers: plan.active,
    effective,
  }
}

/**
 * 从源精确重算：保持有理数到最后一步，不做任何舍入。
 *
 * 账本行存的是舍入后的金额，用于展示与趋势；对账需要重新算一次，
 * 避免舍入误差在长期累积后被误认为账单差异。
 *
 * 返回 { numerator, denominator, micro }，精确值 = numerator / denominator（微单位）。
 *
 * **不**从 `micro` 反推——那是拿已舍入的值再舍入一次，会假装精确。
 * 实测（archive/evidence/M1-schema-computation.md §4）：`0.7 微 × 1.1`，
 * 反推法给出 `numerator/denominator = 10n/10n = 1`，真值是 `77/100 = 0.77`。
 *
 * 单价或倍率不可表示（非有限数）时返回 PRICING_NOT_EXACT。
 */
export function exactPriceOf(snapshot, ctx, usage) {
  const plan = buildPlan(snapshot, ctx, usage)
  if (!plan.ok) return plan

  const exact = settleExact(termsOf(plan, usage))
  if (!exact.ok) return exact

  return {
    ok: true,
    numerator: exact.num,
    denominator: exact.den,
    micro: roundDiv(exact.num, exact.den),
    rules: plan.hits.map((r) => r.id),
  }
}
