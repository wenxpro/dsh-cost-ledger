/**
 * 官方价文件 → `manual` 配置。
 *
 * 为什么需要这一层：`prices/official/*.json` 是**抓取产物**（含 `_meta`、
 * `peaks`、别名），而插件只认 `{providers: {p: {models: {m: rates}}}}`。
 * 直接把手抓产物丢给配置会让 `_meta`/`peaks` 混进单价表。
 *
 * 分时价在这里展开成**两条规则**并用 R-1 的 `window` 条件区分——
 * 官网表里给的是非高峰价，高峰价是它的两倍。只取表内价会系统性低估一半。
 *
 * 纯函数，不做 IO，便于测试。
 */

/**
 * @param {object} official 官方价文件内容
 * @param {{ defaultWindowDays?: string[] }} [opts]
 * @returns {{
 *   providers: Record<string, { models: Record<string, object> }>,
 *   windowed: Record<string, object>,
 * }}
 *   `providers` 可直接作为 `manual` 使用；
 *   `windowed` 是需要按时段切换的 provider（键为 provider 名，值是 R-1 窗口配置）。
 */
export function officialToManual(official, { defaultWindowDays = ['MO', 'TU', 'WE', 'TH', 'FR'] } = {}) {
  if (!official || typeof official !== 'object') {
    throw new Error('官方价文件必须是对象')
  }
  if (official.providers != null && (typeof official.providers !== 'object' || Array.isArray(official.providers))) {
    throw new Error('`providers` 必须是对象')
  }

  const providers = {}
  const peaks = official?.peaks ?? {}

  // 同一份价表服务多个 provider（同一账户下的多条 DSH provider）。
  // 不展开的话，`commandcode-claude` 这类 provider 会永远「无快照」。
  const aliases = Array.isArray(official?._meta?.aliases) ? official._meta.aliases : []
  const providerNames = [...Object.keys(official?.providers ?? {}), ...aliases]

  for (const provider of providerNames) {
    // 别名没有自己的 `providers` 条目，用主 provider 的模型表。
    const sourceName = official?.providers?.[provider] ? provider : Object.keys(official?.providers ?? {})[0]
    const spec = official?.providers?.[sourceName]

    const models = {}
    for (const [model, rates] of Object.entries(spec?.models ?? {})) {
      if (!rates || typeof rates !== 'object') continue
      // 只保留单价键：将来若抓取产物多出别的元数据，也不会漏进 rates。
      const clean = {}
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'imageOutput']) {
        if (typeof rates[k] === 'number') clean[k] = rates[k]
      }
      if (Object.keys(clean).length === 0) continue
      models[model] = clean
    }
    providers[provider] = { models }
  }

  /**
   * 分时 provider 的窗口配置。
   *
   * 每条 `peaks[m].windows` 已经是 R-1 形状；同一 provider 下多个模型
   * 通常共用一组窗口（官网对所有 DeepSeek 模型写同一句），取并集去重。
   */
  const windowed = {}
  for (const [model, peak] of Object.entries(peaks)) {
    const windows = normalizeWindows(peak?.windows, defaultWindowDays)
    if (windows.length === 0) continue
    // 分时价挂在哪个 provider 下由调用方按模型归属决定；这里不猜，
    // 只把窗口本身交出去（见 `peakRulesOf`）。
    windowed[model] = { windows, input: peak.input, output: peak.output }
  }

  return { providers, windowed }
}

/**
 * 把分时价展开成规则：每个模型两条（peak / offPeak），靠 `when.window` 区分。
 *
 * 为什么不写成「一条基础规则 + 修饰符」：修饰符改的是同一规则的价，
 * 而这里两个时段的价是**独立事实**（官网分别给出），用两条规则更直白，
 * 也更容易与快照里的其他规则共存。
 *
 * @param {Record<string, {windows: object[], input: number, output: number}>} windowed
 * @param {{ provider: string, baseModels: Record<string, object> }} ctx
 * @returns {object[]} 规则数组（`RateRule` 形状）
 */
export function peakRulesOf(windowed, { provider, baseModels }) {
  const rules = []
  for (const [model, peak] of Object.entries(windowed ?? {})) {
    const base = baseModels?.[model]
    if (!base) continue

    // 两条规则**都带 window**，靠它互斥。
    // 基础规则若省略 window 会恒命中，高峰时与 peak 规则同时提供
    // `input`/`output`，引擎直接报 PRICING_RULE_CONFLICT。
    rules.push({
      id: `official:${provider}:${model}:offPeak`,
      when: { model: [model], window: 'offPeak' },
      rates: { tokens: { ...base } },
    })
    rules.push({
      id: `official:${provider}:${model}:peak`,
      when: { model: [model], window: 'peak' },
      rates: {
        tokens: {
          ...base,
          input: peak.input,
          output: peak.output,
        },
      },
    })
  }
  return rules
}

/** 窗口去重：官网对多个模型重复同一句时段说明，展开后会得到完全相同的窗口。 */
function normalizeWindows(windows, defaultDays) {
  const seen = new Set()
  const out = []
  for (const w of windows ?? []) {
    const norm = {
      days: Array.isArray(w?.days) && w.days.length > 0 ? w.days : defaultDays,
      from: w?.from,
      to: w?.to,
    }
    if (typeof norm.from !== 'string' || typeof norm.to !== 'string') continue
    const key = JSON.stringify(norm)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(norm)
  }
  return out
}
