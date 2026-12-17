/**
 * `/ledger` 命令与面板结构化数据（`dcl-panel/1`）。
 *
 * 宿主契约（`@deepseek-ai/dsh-commands`）：
 *   - 命令名是**小写、无前导斜杠**的单层名字，子命令由 handler 自己解析 `rawInput`；
 *   - handler 返回 `{ kind: 'success', text }` 或 `{ kind: 'error', text }`，
 *     结果由派发的 UI 直接渲染，**不发给模型**；
 *   - `register()` 返回注销 disposer。
 *
 * 产品契约（ADR-0015）：
 *   - `/ledger` 只输出简短摘要（今日花费 + 异常 + 指向面板）；不再有 `/ledger status` 全文；
 *   - 详情与诊断统一到「设置 → 成本账本」面板；面板通过内部参数 `/ledger --json`
 *     取结构化 JSON（`PANEL_CONTRACT`），不再解析人类可读文本；
 *   - 文本输出跟随 `locale`（配置默认 `zh`，面板按宿主当前语言传 `--locale`）。
 *
 * 纯逻辑：不 import 宿主，`ctx` 由调用方传入，因此可单测。
 */

import { classifyWindow, windowPlan } from '../domain/window.js'
import { poolStateOf } from '../domain/pool.js'
import { stabilityRows } from '../domain/stability.js'
import { occupancyRow } from '../domain/context-occupancy.js'
import {
  baselineRouteOf, rulesOf, resolveRule, resolveLockId, normalizeRoutingConfig,
  hasPreferenceRules, candidateIdForRoute,
} from '../domain/preferences.js'
import {
  makeT, normalizeLocale, roleLabel, windowLabel, poolStateLabel, sourceLabel, unitLabel,
} from './i18n.js'
import { hashSessionId } from '../ledger/export.js'

// 兼容既有调用方（测试与外部）仍然从本模块取 `poolStateOf`。
export { poolStateOf }

/** 面板结构化数据契约版本；改字段时递增。 */
export const PANEL_CONTRACT = 'dcl-panel/2'

/** 把微单位格式化成 `$0.001234`。 */
export function formatMicro(micro) {
  if (!Number.isFinite(micro)) return '—'
  return `$${(micro / 1_000_000).toFixed(6)}`
}

/** 带符号金额：负数用 `-$0.001234`，不用 `$-0.001234`。 */
export function formatSignedMicro(micro) {
  if (!Number.isFinite(micro)) return '—'
  return micro < 0 ? `-${formatMicro(-micro)}` : formatMicro(micro)
}

/**
 * 等宽渲染下的显示宽度：CJK 与全角标点按 2 列计。
 * （摘要与诊断文本对齐仍会用到；保留导出。）
 */
export function displayWidth(text) {
  let width = 0
  for (const ch of String(text)) {
    width += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1
  }
  return width
}

/** 行数单位（zh 中文顿号式，en 单复数）——简要文本与存活摘要用。 */
function rowsText(locale, n) {
  if (normalizeLocale(locale) === 'zh') return `${n} 行`
  return `${n} row${n === 1 ? '' : 's'}`
}

/** 括号按语言：中文全角、英文半角且前置空格。 */
function paren(locale, text) {
  return normalizeLocale(locale) === 'zh' ? `（${text}）` : ` (${text})`
}

/**
 * 基准线怎么称呼（已本地化）。
 *
 * 只有每个角色的基准路线就是**宿主默认模型**时，「按基准算」才等于
 * 「不接管会花多少」——那时才敢说「不接管」。`baselineRoutes` 由
 * `baselineRouteOf()` 给出（统一偏好模型；旧 preferred 已编译为基准）。
 */
export function baselineLabel(baselineRoutes = null, deployDefault = null, locale = 'zh') {
  const tr = makeT(locale)
  const dd = deployDefault
  if (dd == null || typeof dd.provider !== 'string') return tr('baseline.byBaseline')
  const entries = Object.values(baselineRoutes ?? {})
  if (entries.length === 0 || entries.some((r) => r == null || typeof r.provider !== 'string')) {
    return tr('baseline.byBaseline')
  }
  return entries.every((r) => r.provider === dd.provider && r.model === dd.model)
    ? tr('baseline.hostDefault')
    : tr('baseline.byBaseline')
}

/**
 * 「省了多少」的分量：毛节省、重灌代价、净节省。
 *
 * 三条硬规则：
 *   1. **覆盖不全不做差**：`shadowSavings` 只统计两种成本都有的行（paired），
 *      只要还有 unpaired，相减就是「省了两行的钱」的假结论。
 *   2. **必须扣重灌**：切换打碎前缀缓存多付的钱不在影子对比里。
 *   3. **多记账单位不合计**：换算率不是这里能决定的。
 */
export function summarizeSavings(ledger = {}) {
  const savings = ledger.savings
  const reWarm = ledger.reWarm
  const units = Object.keys(savings?.byUnit ?? {})
  if (units.length === 0) return { kind: 'none' }
  if (units.length > 1) return { kind: 'multi-unit', units }

  const unit = units[0]
  const v = savings.byUnit[unit]
  const comparable = savings.paired > 0 && savings.unpaired === 0
  const gross = v.shadow - v.actual
  const reWarmMicro = Number.isFinite(reWarm?.reWarmMicro) ? reWarm.reWarmMicro : 0
  const reWarmSwitches = reWarm?.switches ?? 0
  return {
    kind: 'single',
    unit,
    actual: v.actual,
    shadow: v.shadow,
    paired: savings.paired,
    unpaired: savings.unpaired,
    comparable,
    gross,
    ratio: v.savingRatio,
    reWarmMicro,
    reWarmSwitches,
    net: comparable ? gross - reWarmMicro : null,
  }
}

/** 节省/多花的展示文本与色调（负节省改写「多花 / extra」，不再是 `省 $-…`）。 */
function formatSavingText(savingMicro, tr) {
  if (savingMicro == null) return { text: tr('saving.noneShort'), tone: 'none' }
  if (savingMicro >= 0) return { text: `${tr('label.saved')} ${formatMicro(savingMicro)}`, tone: 'saved' }
  return { text: `${tr('label.extra')} ${formatMicro(-savingMicro)}`, tone: 'extra' }
}

/** 金额 map（unit -> micro）转展示文本；多单位不合计。 */
function formatMoneyMap(units, loc, tr) {
  const entries = Object.entries(units ?? {}).filter(([, v]) => Number.isFinite(v))
  if (entries.length === 0) return '—'
  if (entries.length === 1) return formatMicro(entries[0][1])
  return entries.map(([unit, micro]) => `${unitLabel(loc, unit)} ${formatMicro(micro)}`).join(tr('join.comma'))
}

function sumGroupUnits(units) {
  const actual = {}
  let rows = 0
  for (const [unit, v] of Object.entries(units ?? {})) {
    actual[unit] = (actual[unit] ?? 0) + (v.actual ?? 0)
    rows += v.rows ?? 0
  }
  return { actual, rows }
}

const finiteOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/**
 * 候选目录里每条路线的**基础档**单价（USD / 1M tokens），按候选 id 索引。
 *
 * 只取没有 `promptTokensAtLeast` 的那一档（最低档）：高档是「超过 N token 之后
 * 的价」，拿来当「这个模型多少钱」会误导。缺价不写 0（缺价 ≠ 免费）。
 * 只保留候选目录用得到的路线——价目表里其余模型去官网查即可，不进面板。
 */
function candidatePricesOf(snapshots, candidates) {
  const wanted = new Map()
  for (const [id, route] of Object.entries(candidates ?? {})) {
    if (typeof id !== 'string' || id === '' || route == null) continue
    wanted.set(String(route.provider) + '::' + String(route.model), id)
  }
  const out = {}
  for (const snap of snapshots ?? []) {
    const provider = typeof snap?.provider === 'string' ? snap.provider : ''
    if (provider === '') continue
    const unit = typeof snap?.unit === 'string' ? snap.unit : null
    for (const rule of snap?.rules ?? []) {
      const models = rule?.when?.model
      if (!Array.isArray(models)) continue
      // 只认基础档（无 promptTokensAtLeast）：高档是「超过 N token 之后的价」，
      // 拿来当「这个模型多少钱」会误导；只有高档规则时不写单价。
      if (rule?.when?.promptTokensAtLeast != null) continue
      const rates = rule?.rates?.tokens ?? {}
      for (const model of models) {
        if (typeof model !== 'string' || model === '') continue
        const id = wanted.get(provider + '::' + model)
        if (id == null || out[id] != null) continue
        out[id] = {
          unit,
          input: finiteOrNull(rates.input),
          output: finiteOrNull(rates.output),
          cacheRead: finiteOrNull(rates.cacheRead),
          cacheWrite: finiteOrNull(rates.cacheWrite),
        }
      }
    }
  }
  return out
}

/** 历史复盘详情分组（折叠）：按基准分组给节省结论，基准未知不混算。 */
function historyRows(history, loc, tr) {
  const rows = []
  rows.push({
    key: tr('history.range'),
    value: tr('history.rangeValue', { from: history.fromDate, to: history.toDate, days: history.days }),
  })
  const totalRows = history.totals?.rows ?? 0
  // 样本是否充足按每个基准组的**配对行数**判断；这里只报总行数与可配对行数，
  // 不再用「总行数 ≥ 30」冒充「达到最小样本」。
  const knownPaired = (history.baselines ?? [])
    .filter((b) => b?.comparable)
    .reduce((n, b) => n + (b.paired ?? 0), 0)
  rows.push({
    key: tr('history.total'),
    value: formatMoneyMap(history.totals?.actual ?? {}, loc, tr),
  })
  rows.push({
    key: tr('history.samples'),
    value: tr('history.sampleLine', {
      rows: rowsText(loc, totalRows),
      paired: rowsText(loc, knownPaired),
      min: history.minSamples,
    }),
  })
  if ((history.baselines ?? []).length === 0) {
    rows.push({ key: tr('history.baselines'), value: tr('history.noData', { days: history.days }) })
  } else {
    for (const b of history.baselines) {
      const name = b.key === 'unknown'
        ? tr('history.baselineUnknown')
        : (b.candidateId || `${b.provider}/${b.model}`)
      const key = tr('history.baselinePart', { name })
      if (!b.comparable) {
        rows.push({
          key,
          value: tr('history.unknownValue', {
            actual: formatMoneyMap(b.actual, loc, tr),
            rows: rowsText(loc, b.rows),
          }),
        })
        continue
      }
      const units = Object.keys(b.savings ?? {})
      if (units.length > 1) {
        rows.push({ key, value: tr('saving.multiUnit', { units: units.join(tr('join.list')) }) })
        continue
      }
      if (units.length === 0) {
        rows.push({
          key,
          value: tr('history.noShadowValue', {
            actual: formatMoneyMap(b.actual, loc, tr),
            rows: rowsText(loc, b.rows),
          }),
        })
        continue
      }
      const v = b.savings[units[0]]
      const sample = b.sampleSufficient ? tr('history.sampleShortEnough') : tr('history.sampleShortInsufficient')
      // 样本不足只给原始实际/基准，不给「省/多花」结论；图表也不画该组对比线。
      const savingText = b.sampleSufficient
        ? formatSavingText(v.shadow - v.actual, tr).text
        : tr('saving.noneShort')
      // 部分配对时「实际」只展示与基准同一批的配对行，避免拿全部实际去减配对影子。
      const fullyPaired = b.paired >= b.rows
      rows.push({
        key,
        value: tr(fullyPaired ? 'history.baselineLine' : 'history.baselineLinePartial', {
          actual: formatMoneyMap(fullyPaired ? b.actual : (b.pairedActual ?? b.actual), loc, tr),
          shadow: formatMoneyMap(b.shadow, loc, tr),
          saved: savingText,
          rows: rowsText(loc, b.rows),
          paired: rowsText(loc, b.paired),
          sample,
        }),
      })
    }
  }
  for (const day of history.byDay ?? []) {
    rows.push({
      key: day.date,
      value: tr('history.dayLine', {
        actual: formatMoneyMap(day.actual, loc, tr),
        rows: rowsText(loc, day.rows),
      }),
      kind: 'day',
    })
  }
  for (const [id, units] of Object.entries(history.byCandidate ?? {})) {
    const summed = sumGroupUnits(units)
    rows.push({
      key: tr('history.candidatePart', { name: id === 'unknown' ? tr('role.unknown') : id }),
      value: tr('history.dayLine', {
        actual: formatMoneyMap(summed.actual, loc, tr),
        rows: rowsText(loc, summed.rows),
      }),
    })
  }
  return rows
}

/** 一组（时段 / 代理 / 来源）的「实际 · 基准 · 省」。缺数据返回 null。 */
function groupLine(units, baseline, tr) {
  if (units == null) return null
  const names = Object.keys(units)
  if (names.length === 0) return null
  if (names.length > 1) return tr('saving.multiUnit', { units: names.join(tr('join.list')) })
  const v = units[names[0]]
  if (v.rows === 0) return null
  const comparable = v.shadowRows === v.rows && v.rows > 0
  const savingMicro = comparable ? v.shadow - v.actual : null
  const saved = formatSavingText(savingMicro, tr).text
  return tr('saving.groupLine', {
    actual: formatMicro(v.actual),
    baseline,
    shadow: formatMicro(v.shadow),
    saved,
    rowsText: rowsText(tr.locale ?? 'zh', v.rows),
  })
}

/** 结构化的异常条目：`code` 供程序判定，`text` 已本地化。 */
export function collectIssueItems({ ledger = {}, seams, pointers, stability, queue } = {}, localeOrT = 'zh') {
  const tr = typeof localeOrT === 'function' ? localeOrT : makeT(localeOrT)
  const items = []
  const push = (code, params, text) => items.push({ code, ...params, text })
  if ((ledger.unpriced ?? 0) > 0) {
    push('unpriced', { n: ledger.unpriced }, tr('issue.unpriced', { n: ledger.unpriced }))
  }
  if ((ledger.gaps ?? 0) > 0) {
    push('gaps', { n: ledger.gaps }, tr('issue.gaps', { n: ledger.gaps }))
  }
  if ((queue?.dropped ?? 0) > 0) {
    push('queueDropped', { n: queue.dropped }, tr('issue.queueDropped', { n: queue.dropped }))
  }
  if ((seams?.missing?.length ?? 0) > 0) {
    push('seams', { n: seams.missing.length }, tr('issue.seams', { n: seams.missing.length }))
  }
  if ((pointers ?? []).some((p) => p?.stale)) {
    push('stale', {}, tr('issue.stale'))
  }
  if (typeof stability?.failureRate === 'number' && stability.failureRate >= 0.01) {
    push('failureRate', { pct: Number((stability.failureRate * 100).toFixed(1)) }, tr('issue.failureRate', {
      pct: (stability.failureRate * 100).toFixed(1),
    }))
  }
  return items
}

/** 兼容旧调用方：只要已本地化的字符串列表。 */
export function collectIssues(input = {}, localeOrT = 'zh') {
  return collectIssueItems(input, localeOrT).map((item) => item.text)
}

function lockSummaryOf(lock) {
  if (typeof lock === 'string') return lock
  if (lock != null && typeof lock === 'object' && !Array.isArray(lock)) {
    return Object.entries(lock).map(([r, id]) => `${r}:${id}`).join(', ')
  }
  return '—'
}

function modeOfRole(policy, role) {
  if (policy?.mode === 'off') return 'off'
  if (policy?.mode === 'locked' && resolveLockId(policy.lock, role) != null) return 'locked'
  return 'auto'
}

function sourceOfSnapshots(snapshots, locale = 'zh') {
  const kinds = new Set()
  for (const s of snapshots) kinds.add(s.source ?? 'host-catalog')
  return [...kinds].map((k) => sourceLabel(locale, k)).join(' + ')
}

const KIND_DEFAULT = 'peak'

/** 时段原始判定 + 原因分类（纯函数，供显示与策略逻辑共用）。 */
function windowInfo(windows, now = Date.now()) {
  if (windows == null) return { key: KIND_DEFAULT, kind: 'none' }
  const plan = windowPlan(windows)
  if (!plan.ok) return { key: KIND_DEFAULT, kind: 'invalid', errors: plan.errors }
  if (plan.intervals.length === 0) return { key: KIND_DEFAULT, kind: 'empty' }
  return { key: classifyWindow(windows, new Date(now)), kind: 'ok' }
}

/**
 * 当前时段（R-1），已本地化。未配置窗口时显式说明，不让人误以为「显示峰段就是配好了」。
 * 配置非法时同时报出错误码：它意味着判定已降级为峰段。
 */
export function describeWindow(windows, now = Date.now(), locale = 'zh') {
  const tr = makeT(locale)
  const info = windowInfo(windows, now)
  if (info.kind === 'none') return tr('window.describe.none')
  if (info.kind === 'invalid') return tr('window.describe.invalid', { errors: info.errors.join(',') })
  if (info.kind === 'empty') return tr('window.describe.empty')
  return windowLabel(locale, info.key)
}

/** 接缝状态（R-9），已本地化。 */
export function describeSeams(seams, locale = 'zh') {
  const tr = makeT(locale)
  const missing = seams?.missing ?? []
  if (missing.length === 0) return tr('seam.complete')
  return tr('seam.missing', {
    n: missing.length,
    names: missing.map((s) => s.name).join(tr('join.list')),
  })
}

function formatLocal(now, timeZone) {
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone, dateStyle: 'short', timeStyle: 'short',
    }).format(new Date(now))
  } catch {
    return new Date(now).toISOString().slice(0, 16).replace('T', ' ')
  }
}

function pct(a, b) {
  if (!b) return '—'
  return `${((a / b) * 100).toFixed(1)}%`
}

/**
 * 面板结构化数据（契约 `PANEL_CONTRACT`）。
 *
 * 返回可直接 `JSON.stringify` 的对象：数值 + 已本地化文本。面板只负责渲染，
 * 不再解析人类可读文本；`details` 分组包含策略/时段/账本，以及折叠的
 * 「诊断」组（此前保留在 `/ledger status` 原文的字段现在随面板走）。
 *
 * @param {object} [input] 与旧 `renderStatus` 同构（所有渲染输入）
 * @returns {object}
 */
export function buildPanelData({
  clock = {}, snapshots = [], policy = {}, ledger = {}, accounts = [], queue, windows, seams, pointers,
  routes = {}, preferences = {}, candidates = {}, baseline: baselineConfig = null,
  configSource = null,
  roles = [], todaySwitches, stability, occupancy, deployDefault = null, history = null, locale = 'zh',
} = {}) {
  const loc = normalizeLocale(locale)
  const tr = makeT(loc)
  const now = clock.now ?? Date.now()
  const tz = clock.timeZone ?? 'UTC'

  // 单一规则模型：旧槽位配置在这里编译成偏好规则。
  const routing = normalizeRoutingConfig({
    routes, candidates, preferences, baseline: baselineConfig, policy,
  })
  const prefs = routing.preferences
  const cands = routing.candidates
  const policyN = routing.policy
  const baselineCfg = routing.baseline

  // 配置来源：旧槽位配置在加载时被编译成偏好规则，展示时要如实区分
  // 「显式 preferences」与「旧槽位编译」（ADR-0018）。
  const prefRoles = Object.keys(preferences ?? {}).filter((role) => hasPreferenceRules(preferences, role))
  const legacyRoles = Object.keys(routes ?? {}).filter((role) => !hasPreferenceRules(preferences, role))
  const computedSource = prefRoles.length > 0 && legacyRoles.length > 0
    ? 'mixed'
    : prefRoles.length > 0
      ? 'preferences'
      : legacyRoles.length > 0
        ? 'legacy'
        : 'none'
  const configSourceValue = ['preferences', 'legacy', 'mixed', 'none'].includes(configSource)
    ? configSource
    : computedSource
  const candidateList = Object.entries(cands).map(([id, route]) => ({
    id, provider: route.provider, model: route.model,
  }))

  const rows = ledger.rows ?? 0
  const priced = ledger.priced ?? 0
  const unpriced = ledger.unpriced ?? Math.max(0, rows - priced)
  const total = ledger.totalMicro ?? 0

  const roleNames = roles.length > 0 ? roles : Object.keys(prefs ?? {})
  const baselineRoutes = Object.fromEntries(roleNames.map((role) => [
    role, baselineRouteOf(role, { candidates: cands, preferences: prefs, baseline: baselineCfg }),
  ]))
  const baselineWord = tr('baselineWord.baseline')

  const baselineLabelText = baselineLabel(baselineRoutes, deployDefault, loc)
  const baselineCode = baselineLabelText === tr('baseline.hostDefault') ? 'hostDefault' : 'byBaseline'

  const sav = summarizeSavings(ledger)
  let baselineLine
  if (sav.kind === 'single') {
    baselineLine = tr('saving.baselineCoverage', {
      label: baselineLabelText,
      amount: formatMicro(sav.shadow),
      paired: sav.paired,
      rows,
    })
  } else if (sav.kind === 'multi-unit') {
    baselineLine = tr('saving.multiUnit', { units: sav.units.join(tr('join.list')) })
  } else {
    baselineLine = tr('saving.noShadow')
  }

  const baseline = {
    code: baselineCode,
    label: baselineLabelText,
    line: baselineLine,
    shadowMicro: sav.kind === 'single' ? sav.shadow : null,
    shadow: sav.kind === 'single' ? formatMicro(sav.shadow) : null,
    paired: sav.kind === 'single' ? sav.paired : null,
    rows,
  }

  let savings
  if (sav.kind === 'single') {
    const parts = [`${tr('saving.grossShort')} ${formatSignedMicro(sav.gross)}`]
    if (sav.reWarmMicro > 0 || sav.reWarmSwitches > 0) {
      parts.push(tr('saving.rewarmPart', { amount: formatMicro(sav.reWarmMicro), n: sav.reWarmSwitches }))
    }
    parts.push(sav.comparable
      ? `${tr('saving.netShort')} ${formatSignedMicro(sav.net)}`
      : tr('saving.netIncomplete'))
    savings = {
      kind: 'single',
      unit: sav.unit,
      comparable: sav.comparable,
      grossMicro: sav.gross,
      gross: formatSignedMicro(sav.gross),
      reWarmMicro: sav.reWarmMicro,
      reWarmSwitches: sav.reWarmSwitches,
      reWarm: (sav.reWarmMicro > 0 || sav.reWarmSwitches > 0) ? formatMicro(sav.reWarmMicro) : null,
      netMicro: sav.comparable ? sav.net : null,
      net: sav.comparable ? formatSignedMicro(sav.net) : null,
      text: parts.join(tr('join.dot')),
    }
  } else if (sav.kind === 'multi-unit') {
    savings = {
      kind: 'multi-unit', units: sav.units, comparable: false,
      grossMicro: null, gross: null, reWarmMicro: null, reWarmSwitches: null, reWarm: null,
      netMicro: null, net: null, text: '—',
    }
  } else {
    savings = {
      kind: 'none', comparable: false,
      grossMicro: null, gross: null, reWarmMicro: null, reWarmSwitches: null, reWarm: null,
      netMicro: null, net: null, text: '—',
    }
  }

  // 主/子代理：各自实际 vs 基准。缺归因字段的旧行归「未归因」，不编成主代理。
  const byAgent = ledger.costByAgent ?? {}
  const agents = []
  for (const [kind, key] of [['main', 'label.main'], ['subagent', 'label.subagent'], ['unknown', 'label.unattributed']]) {
    const units = byAgent[kind]
    if (units == null) continue
    const names = Object.keys(units)
    if (names.length === 0) continue
    if (names.length > 1) {
      agents.push({
        kind,
        label: tr(key),
        multiUnit: true,
        units: names,
        raw: tr('saving.multiUnit', { units: names.join(tr('join.list')) }),
        unit: null,
        actualMicro: null,
        actual: null,
        savingMicro: null,
        savingText: null,
        savingTone: 'none',
        rows: names.reduce((n, u) => n + (units[u].rows ?? 0), 0),
      })
      continue
    }
    const unit = names[0]
    const v = units[unit]
    if (v.rows === 0) continue
    const comparable = v.shadowRows === v.rows && v.rows > 0
    const savingMicro = comparable ? v.shadow - v.actual : null
    const saving = formatSavingText(savingMicro, tr)
    agents.push({
      kind,
      label: tr(key),
      multiUnit: false,
      unit,
      actualMicro: v.actual,
      actual: formatMicro(v.actual),
      shadowMicro: v.shadow,
      shadow: formatMicro(v.shadow),
      rows: v.rows,
      shadowRows: v.shadowRows,
      comparable,
      savingMicro,
      savingText: saving.text,
      savingTone: saving.tone,
      line: groupLine(units, baselineLabelText, tr),
    })
  }

  const dg = ledger.delegations
  let delegation = null
  if (dg != null && (dg.childSessions > 0 || dg.rows > 0)) {
    const child = (n) => (loc === 'zh' ? `${n} 个子会话` : `${n} child session${n === 1 ? '' : 's'}`)
    const parent = (n) => (loc === 'zh' ? `${n} 个父会话` : `${n} parent session${n === 1 ? '' : 's'}`)
    const text = tr('delegation.value', {
      childrenText: child(dg.childSessions),
      parentsText: parent(dg.parentSessions),
      rowsText: rowsText(loc, dg.rows),
    })
    delegation = {
      childSessions: dg.childSessions, parentSessions: dg.parentSessions, rows: dg.rows, text,
    }
  }

  // 归属：只有「插件切换」那部分能算作自动接管的功劳。
  const bySrc = ledger.costByRouteSource ?? {}
  const sourceParts = []
  for (const [k, key] of [['plugin', 'routeSource.plugin'], ['host', 'routeSource.host'], ['unknown', 'routeSource.unknown']]) {
    const units = bySrc[k]
    if (units == null) continue
    const n = Object.values(units).reduce((a, v) => a + v.rows, 0)
    if (n > 0) sourceParts.push({ kind: k, label: tr(key), rows: n })
  }
  const sources = sourceParts.length > 0
    ? {
      parts: sourceParts,
      text: sourceParts.map((p) => tr('routeSource.part', { label: p.label, n: p.rows })).join(tr('join.dot')),
    }
    : null

  const winInfo = windowInfo(windows, now)
  const winName = windowLabel(loc, winInfo.key)
  const winDescribe = describeWindow(windows, now, loc)
  const matchLabel = (match) => {
    const parts = []
    if (match?.window != null) parts.push(windowLabel(loc, match.window))
    if (match?.origin != null) parts.push(tr(`origin.${match.origin}`))
    return parts.length > 0 ? parts.join(tr('strategy.rule.sep')) : tr('strategy.rule.default')
  }
  const matrixWindows = [
    { key: 'offPeak', label: tr('strategy.rule.offPeak'), resolveWindow: 'offPeak' },
    { key: 'peak', label: tr('strategy.rule.peak'), resolveWindow: 'peak' },
    { key: 'default', label: tr('strategy.rule.default'), resolveWindow: undefined },
  ]
  const roleEntries = roleNames.map((role) => {
    const roleMode = modeOfRole(policyN, role)
    const lockId = roleMode === 'locked' ? resolveLockId(policyN.lock, role) : null
    const rules = rulesOf(prefs?.[role])
    const ruleEntries = rules.map((rule) => {
      const match = rule?.match ?? null
      const label = matchLabel(match)
      const order = Array.isArray(rule?.order) ? rule.order : []
      return { match, label, order, orderText: order.join(tr('strategy.arrow')) || '—' }
    })
    // 生效策略矩阵（ADR-0018）：角色 × 谷段/峰段/默认规则 × 主代理/子代理。
    // 直接调用运行时同一个 resolveRule，保证「看到的」=「选路用的」。
    const matrix = matrixWindows.map((win) => ({
      key: win.key,
      label: win.label,
      cells: ['main', 'subagent'].map((origin) => {
        const res = resolveRule({
          role, window: win.resolveWindow, origin, preferences: prefs, candidates: cands,
        })
        const order = res.ok ? res.entries.map((e) => e.id) : []
        const hit = res.ok ? rules[res.ruleIndex] ?? null : null
        return {
          origin,
          originLabel: tr(`origin.${origin}`),
          ok: res.ok,
          ruleIndex: res.ok ? res.ruleIndex : null,
          ruleLabel: hit != null ? matchLabel(hit.match ?? null) : null,
          order,
          orderText: order.join(tr('strategy.arrow')) || '—',
        }
      }),
    }))
    const baselineRoute = baselineRoutes[role] ?? null
    const baselineId = baselineRoute != null ? candidateIdForRoute(baselineRoute, cands) : null
    return {
      role,
      label: roleLabel(loc, role),
      mode: roleMode,
      lockId,
      rules: ruleEntries,
      matrix,
      baseline: baselineId ?? null,
    }
  })

  let strategyHead
  if (roleEntries.length === 1) {
    const entry = roleEntries[0]
    if (entry.mode === 'off') {
      strategyHead = tr('strategy.newReadonly', { window: winName })
    } else if (entry.mode === 'locked') {
      strategyHead = tr('strategy.newLocked', { window: winName, id: entry.lockId ?? '—' })
    } else {
      const mainRes = resolveRule({
        role: entry.role, window: winInfo.key, origin: 'main', preferences: prefs, candidates: cands,
      })
      const subRes = resolveRule({
        role: entry.role, window: winInfo.key, origin: 'subagent', preferences: prefs, candidates: cands,
      })
      const mainOrder = mainRes.ok ? mainRes.entries.map((e) => e.id).join(tr('strategy.arrow')) : '—'
      const subOrder = subRes.ok ? subRes.entries.map((e) => e.id).join(tr('strategy.arrow')) : '—'
      if (mainRes.ok && subRes.ok && mainOrder === subOrder) {
        strategyHead = tr('strategy.newAuto', {
          window: winName, role: entry.label, order: mainOrder || '—',
        })
      } else if (!mainRes.ok && !subRes.ok) {
        strategyHead = tr('strategy.newAuto', {
          window: winName, role: entry.label, order: '—',
        })
      } else {
        strategyHead = tr('strategy.newAutoByOrigin', {
          window: winName, role: entry.label, main: mainOrder, subagent: subOrder,
        })
      }
    }
  } else if (roleEntries.length === 0) {
    strategyHead = tr('strategy.unconfiguredHead', { window: winName })
  } else {
    strategyHead = tr('strategy.multi', { window: winName, n: roleEntries.length })
  }

  const candidatePrices = candidatePricesOf(snapshots, cands)

  const issueItems = collectIssueItems({ ledger, seams, pointers, stability, queue }, tr)

  // ── 详情分组（本地化 kv） ──
  const details = []

  if (roleEntries.length > 0) {
    const strategyRows = roleEntries.map((entry) => {
      if (entry.rules.length === 0) return { key: entry.label, value: tr('strategy.unconfigured') }
      const prefix = entry.mode === 'off'
        ? tr('strategy.readonlyPrefix')
        : (entry.mode === 'locked' && entry.lockId != null
          ? tr('strategy.lockedPrefix', { id: entry.lockId })
          : tr('strategy.autoPrefix'))
      const parts = entry.rules.map((rule) => `${rule.label} ${rule.orderText}`)
      return { key: entry.label, value: `${prefix}${parts.join(tr('strategy.orderSeparator'))}` }
    })
    details.push({ id: 'strategy', title: tr('group.strategy'), rows: strategyRows })
  }

  const byWindow = ledger.costByWindow
  if (byWindow != null) {
    const windowRows = []
    for (const w of ['offPeak', 'peak']) {
      windowRows.push({
        key: windowLabel(loc, w),
        value: groupLine(byWindow[w], baselineLabelText, tr) ?? tr('window.none'),
      })
    }
    if (byWindow.unknown != null) {
      const u = Object.values(byWindow.unknown).reduce((n, v) => n + v.rows, 0)
      windowRows.push({ key: windowLabel(loc, 'unknown'), value: tr('window.unknownValue', { n: u }) })
    }
    details.push({ id: 'windows', title: tr('group.windows'), rows: windowRows })
  }

  const ledgerRows = []
  ledgerRows.push({
    key: tr('ledger.rows'),
    value: rows > 0
      ? tr('ledger.rowsValue', { rows, priced, pct: pct(priced, rows) })
      : String(rows),
  })
  ledgerRows.push({ key: tr('ledger.todayAmount'), value: formatMicro(total) })
  if (ledger.unpriced > 0) {
    ledgerRows.push({ key: tr('ledger.unpriced'), value: tr('ledger.unpricedValue', { n: ledger.unpriced }) })
  }
  if (ledger.gaps > 0) {
    const last = ledger.lastGap
    const d = last
      ? tr('ledger.gapDetail', {
        kind: last.kind,
        from: last.window?.from?.slice(0, 16) ?? '?',
      })
      : ''
    ledgerRows.push({
      key: tr('ledger.gaps'),
      value: tr('ledger.gapsValue', {
        gaps: ledger.gaps,
        lost: ledger.lostCount ?? 0,
        detail: d,
      }),
    })
  }
  if (ledger.savings != null) {
    const { byUnit, paired } = ledger.savings
    if (paired === 0) {
      ledgerRows.push({ key: tr('ledger.shadowCost'), value: tr('ledger.noComparison') })
    } else {
      const parts = Object.entries(byUnit).map(([unit, v]) => {
        const r = v.savingRatio
        const unitText = unitLabel(loc, unit)
        if (r == null) return `${unitText} —`
        if (r > 0) return tr('shadow.saved', { unit: unitText, pct: (r * 100).toFixed(1) })
        if (r === 0) return tr('shadow.onPar', { unit: unitText, baseline: baselineWord })
        return tr('shadow.moreExpensive', { unit: unitText, baseline: baselineWord, pct: (-r * 100).toFixed(0) })
      })
      ledgerRows.push({
        key: tr('ledger.shadowCost'),
        value: tr('ledger.shadowComparable', { parts: parts.join(tr('join.comma')), paired }),
      })
    }
  }
  if (typeof todaySwitches === 'number') {
    ledgerRows.push({ key: tr('ledger.todaySwitches'), value: tr('ledger.switchCount', { n: todaySwitches }) })
  }
  if (ledger.reWarm != null) {
    const { reWarmMicro = 0, switches = 0, unattributed = 0, unpriced: reWarmUnpriced = 0 } = ledger.reWarm
    if (switches > 0 || unattributed > 0 || reWarmUnpriced > 0) {
      const parts = [tr('ledger.rewarmPartMain', { switches, amount: formatMicro(reWarmMicro) })]
      if (unattributed > 0) parts.push(tr('ledger.rewarmPartUnattributed', { n: unattributed }))
      if (reWarmUnpriced > 0) parts.push(tr('ledger.rewarmPartUnpriced', { n: reWarmUnpriced }))
      ledgerRows.push({ key: tr('ledger.rewarmCost'), value: parts.join(tr('join.semicolon')) })
    }
  }
  details.push({ id: 'ledger', title: tr('group.ledger'), rows: ledgerRows })

  if (history != null) {
    details.push({
      id: 'history',
      title: tr('history.title', { days: history.days }),
      rows: historyRows(history, loc, tr),
      charts: Array.isArray(history.charts) ? history.charts : [],
    })
  }

  // 诊断：此前保留在 `/ledger status` 原文；现在放到面板的折叠区，仍不占首屏。
  const diagRows = []
  const lockSummary = lockSummaryOf(policyN.lock)
  const modeText = policyN.mode === 'off'
    ? tr('mode.readonlyOff')
    : policyN.mode === 'locked'
      ? tr('mode.opLocked', { lock: lockSummary })
      : tr('mode.opAuto')
  diagRows.push({ key: tr('diag.mode'), value: modeText })
  diagRows.push({ key: tr('diag.configSource'), value: tr(`configSource.${configSourceValue}`) })
  diagRows.push({ key: tr('diag.localTime'), value: `${formatLocal(now, tz)}${paren(loc, tz)}` })
  diagRows.push({ key: tr('diag.window'), value: winDescribe })
  if (seams != null) diagRows.push({ key: tr('diag.seams'), value: describeSeams(seams, loc) })
  if (queue) {
    diagRows.push({
      key: tr('diag.queue'),
      value: tr('queue.line', {
        pending: queue.pending ?? 0,
        written: queue.written ?? 0,
        dropped: queue.dropped ?? 0,
      }),
    })
  }
  if (snapshots.length === 0) {
    diagRows.push({ key: tr('diag.priceTable'), value: tr('price.unloaded') })
  } else {
    const rules = snapshots.reduce((n, s) => n + (s.rules?.length ?? 0), 0)
    const models = new Set()
    for (const s of snapshots) for (const r of s.rules ?? []) for (const m of r.when?.model ?? []) models.add(m)
    diagRows.push({
      key: tr('diag.priceTable'),
      value: tr('price.loaded', { providers: snapshots.length, rules, models: models.size }),
    })
    diagRows.push({ key: tr('diag.source'), value: sourceOfSnapshots(snapshots, loc) })
    const staleList = (pointers ?? []).filter((p) => p?.stale)
    if (staleList.length > 0) {
      diagRows.push({
        key: tr('diag.stale'),
        value: staleList.map((p) => tr('stale.item', { provider: p.provider, code: p.stale.code })).join(tr('join.list')),
      })
    }
  }
  if (stability != null) {
    diagRows.push(...stabilityRows(stability, { hashSession: hashSessionId, t: tr }))
  }
  if (occupancy != null) diagRows.push(occupancyRow(occupancy, tr))
  if (accounts.length > 0) {
    for (const acct of accounts) {
      const pools = acct.pools ?? []
      diagRows.push({ key: acct.id, value: tr('diag.poolCount', { n: pools.length }) })
      for (const pool of pools) {
        const state = poolStateLabel(loc, poolStateOf(pool, now))
        const d = pool.periodEnd
          ? tr('diag.poolExpiry', { date: pool.periodEnd.slice(0, 10) })
          : tr('diag.poolNoExpiry')
        diagRows.push({ key: pool.id, value: `${state} ${d}` })
      }
    }
  }
  details.push({ id: 'diagnostics', title: tr('group.diagnostics'), rows: diagRows, collapsed: true })

  const meta = []
  if (delegation != null) meta.push({ id: 'delegation', label: tr('label.delegation'), value: delegation.text })
  if (sources != null) meta.push({ id: 'source', label: tr('label.source'), value: sources.text })
  meta.push({ id: 'strategy', label: tr('label.strategy'), value: strategyHead })

  return {
    contract: PANEL_CONTRACT,
    locale: loc,
    generatedAt: new Date(now).toISOString(),
    today: {
      totalMicro: total,
      total: formatMicro(total),
      rows,
      rowsText: rows > 0 ? rowsText(loc, rows) : '',
      priced,
      unpriced,
      source: ledger.source ?? null,
    },
    baseline,
    savings,
    agents,
    delegation,
    sources,
    strategy: {
      mode: policyN.mode,
      lock: policyN.lock ?? null,
      configSource: configSourceValue,
      candidates: candidateList,
      window: { key: winInfo.key, kind: winInfo.kind, label: winName, describe: winDescribe },
      roles: roleEntries,
      head: strategyHead,
      // 只增可选：候选目录里每条路线的基础档单价（USD / 1M tokens），按候选 id 索引。旧客户端忽略。
      candidatePrices,
    },
    issues: issueItems,
    meta,
    details,
    history,
    // 保留一份纯文本摘要口径的 baseline 标签，便于调用方/测试核对。
    baselineWord,
  }
}

/**
 * `/ledger` 的薄摘要（已本地化）。
 * @param {object} [input] 与 `buildPanelData` 同构
 * @returns {string}
 */
export function renderSummary(input = {}) {
  const { ledger = {}, seams, pointers, locale = 'zh', queue } = input
  const loc = normalizeLocale(locale)
  const tr = makeT(loc)
  const rows = ledger.rows ?? 0
  const total = ledger.totalMicro ?? 0
  const byWindow = ledger.costByWindow ?? {}

  const seg = (w) => {
    const units = byWindow[w]
    if (units == null) return tr('summary.none')
    const n = Object.values(units).reduce((a, v) => a + v.rows, 0)
    return n === 0 ? tr('summary.none') : tr('summary.rows', { n })
  }

  const issues = []
  if ((seams?.missing?.length ?? 0) > 0) issues.push(tr('issue.seams', { n: seams.missing.length }))
  if ((pointers ?? []).some((p) => p?.stale)) issues.push(tr('issue.stale'))
  if ((ledger.unpriced ?? 0) > 0) issues.push(tr('issue.unpriced', { n: ledger.unpriced }))
  if ((ledger.gaps ?? 0) > 0) issues.push(tr('issue.gaps', { n: ledger.gaps }))
  if ((queue?.dropped ?? 0) > 0) issues.push(tr('issue.queueDropped', { n: queue.dropped }))

  return [
    tr('summary.line', {
      amount: formatMicro(total),
      rows,
      off: seg('offPeak'),
      peak: seg('peak'),
    }),
    issues.length > 0
      ? tr('summary.issues', { list: issues.join(tr('join.semicolon')) })
      : tr('summary.noIssues'),
    tr('summary.hint'),
  ].join('\n')
}

/** 解析命令参数：子命令、参数、`--locale/--lang`、内部 `--json` 开关。 */
function parseArgs(raw) {
  const tokens = String(raw ?? '').split(/\s+/).filter(Boolean)
  let locale
  let json = false
  const rest = []
  for (let i = 0; i < tokens.length; i += 1) {
    const a = tokens[i]
    if (a === '--json') { json = true; continue }
    if (a.startsWith('--locale=')) { locale = a.slice('--locale='.length); continue }
    if (a.startsWith('--lang=')) { locale = a.slice('--lang='.length); continue }
    if (a === '--locale' || a === '--lang') {
      locale = tokens[i + 1]
      i += 1
      continue
    }
    rest.push(a)
  }
  const [sub = '', ...args] = rest
  return { sub, args, locale, json }
}

export function registerCommands(ctx, deps = {}) {
  if (!ctx?.commands?.register) return []

  const disposers = []
  const reg = (def) => {
    deps.collect?.push(def)
    const off = ctx.commands.register(def)
    if (typeof off === 'function') disposers.push(off)
  }

  reg({
    name: 'ledger',
    description: deps.description ?? makeT('zh')('cmd.description'),
    handler: async (invocation) => {
      const raw = String(invocation?.rawInput ?? '').trim()
      const { sub, args, locale: argLocale, json } = parseArgs(raw)
      const locale = argLocale ?? 'zh'
      const tr = makeT(locale)

      if (json) {
        const payload = deps.getPanelData?.({ invocation, locale }) ?? buildPanelData({ locale })
        return {
          kind: 'success',
          text: typeof payload === 'string' ? payload : JSON.stringify(payload),
        }
      }

      switch (sub) {
        case '':
          return {
            kind: 'success',
            text: deps.getSummary?.({ invocation, locale }) ?? renderSummary({ locale }),
          }
        case 'refresh': {
          const r = await deps.refresh?.(args.join(' '), invocation)
          return r?.ok === false
            ? { kind: 'error', text: r.detail ?? tr('cmd.refresh.failed') }
            : { kind: 'success', text: r?.text ?? tr('cmd.refresh.done') }
        }
        case 'audit': {
          const n = Number(args[0] ?? 20)
          const rows = deps.audit?.(Number.isSafeInteger(n) && n > 0 ? n : 20) ?? []
          if (rows.length === 0) return { kind: 'success', text: tr('cmd.audit.empty') }
          return { kind: 'success', text: rows.map((a) => `${a.at}  ${a.kind}  ${a.reason ?? ''}`).join('\n') }
        }
        case 'export': {
          const r = await deps.export?.({
            args,
            revealSessionId: args.includes('--reveal'),
          })
          if (r?.ok === false) return { kind: 'error', text: r.detail ?? tr('cmd.export.failed') }
          return { kind: 'success', text: r?.text ?? tr('cmd.export.done') }
        }
        case 'backfill': {
          const r = await deps.backfill?.({ args })
          if (r?.ok === false) return { kind: 'error', text: r.detail ?? tr('cmd.backfill.failed') }
          return { kind: 'success', text: r?.text ?? tr('cmd.backfill.done') }
        }
        default:
          return {
            kind: 'error',
            text: tr('unknown.command', { sub }),
          }
      }
    },
  })

  return disposers
}
