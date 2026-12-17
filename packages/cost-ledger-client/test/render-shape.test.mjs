/**
 * 面板渲染形状（契约 `dcl-panel/2`）：收益卡 + 主/子代理网格 + 详情分组 +
 * 折叠诊断 + 本地化。
 *
 * 直接用服务端 `buildPanelData()` 生成结构化样本（zh / en），再用真实
 * client bundle 的 CostSection + 字典渲染，确保服务端输出与客户端渲染不漂移。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { buildPanelData } from '../../cost-ledger/src/plugin/commands.js'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

const failures = []
const check = (name, ok, detail) => {
  if (ok) return
  failures.push(detail ? `${name}: ${detail}` : name)
}

/* ── 样式令牌（iOS 风格分组卡片） ─────────────────────── */
const cssStart = source.indexOf('const CSS = `') + 'const CSS = `'.length
const cssEnd = source.indexOf('`\n\n    /** 样式注入', cssStart)
const css = source.slice(cssStart, cssEnd)
check('样式只走宿主令牌（无写死 hex/rgb 颜色）',
  css.length > 0 && !/#[0-9a-fA-F]{3,8}\b/.test(css) && !/\brgba?\(/.test(css))
check('面板与图表不使用任何渐变', !/gradient/i.test(css) && !/linearGradient|radial-gradient|linear-gradient/.test(source))
check('卡片复用宿主设置令牌与品牌强调色',
  css.includes('--dsw-alias-settings-card-fill')
  && css.includes('--dsw-alias-settings-card-stroke')
  && css.includes('--dsw-radius-lg')
  && css.includes('--dsw-alias-state-business-primary'))
check('图表提示使用宿主 tooltip 令牌',
  css.includes('--dsw-alias-tooltip-bg') && css.includes('--dsw-alias-tooltip-label'))

function samplePanel(locale, over = {}) {
  return buildPanelData({
    locale,
    clock: { now: Date.parse('2026-12-15T15:55:00Z'), timeZone: 'Asia/Shanghai' },
    windows: {
      tz: 'Asia/Shanghai',
      offPeak: [
        { days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '22:00', to: '23:59' },
        { days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '00:00', to: '09:00' },
      ],
    },
    policy: { mode: 'auto' },
    candidates: {
      'ds-flash': { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' },
      'hy4-flash': { provider: 'commandcode', model: 'tencent/hy4-flash' },
    },
    preferences: {
      execute: {
        qualityFloor: { attested: true },
        rules: [
          { match: { window: 'offPeak' }, order: ['ds-flash', 'hy4-flash'] },
          { match: { window: 'peak' }, order: ['hy4-flash', 'ds-flash'] },
          { order: ['ds-flash', 'hy4-flash'] },
        ],
      },
    },
    baseline: 'ds-flash',
    deployDefault: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' },
    ledger: {
      rows: 4, priced: 4, unpriced: 0, totalMicro: 10359,
      savings: { byUnit: { usd: { actual: 10359, shadow: 10359, savingRatio: 0, rows: 4 } }, paired: 4, unpaired: 0 },
      reWarm: { reWarmMicro: 1029, switches: 1 },
      costByAgent: {
        main: { usd: { actual: 7766, shadow: 7766, rows: 3, shadowRows: 3 } },
        subagent: { usd: { actual: 2593, shadow: 2593, rows: 1, shadowRows: 1 } },
      },
      delegations: { childSessions: 1, parentSessions: 1, rows: 1 },
      costByRouteSource: { plugin: { usd: { rows: 0 } }, host: { usd: { rows: 4 } } },
      costByWindow: {
        offPeak: { usd: { actual: 0, shadow: 0, rows: 0, shadowRows: 0 } },
        peak: { usd: { actual: 10359, shadow: 10359, rows: 4, shadowRows: 4 } },
      },
    },
    queue: { pending: 0, written: 4, dropped: 0 },
    seams: { missing: [] },
    pointers: [],
    snapshots: [{
      provider: 'commandcode',
      source: 'host-catalog',
      unit: 'per-token',
      rules: [
        { id: 'r1', when: { model: ['deepseek/deepseek-v4.1-flash'] }, rates: { tokens: { input: 0.27, output: 1.1 } } },
        { id: 'r2', when: { model: ['tencent/hy4-flash'] }, rates: { tokens: { input: 0.15, output: 0.6 } } },
        { id: 'r3', when: { model: ['other/cheap-flash'] }, rates: { tokens: { input: 0.05, output: 0.2 } } },
      ],
    }],
    ...over,
  })
}

function render(node) {
  if (node == null || typeof node !== 'object') return node
  if (typeof node.type === 'function') return render(node.type(node.props ?? {}))
  return { ...node, children: (node.children ?? []).map(render) }
}

let exportsCache = null
function loadBundle() {
  if (exportsCache != null) return exportsCache
  const registrations = []
  globalThis.window = { __ModuleLoader__: { load: (r) => registrations.push(r) } }
  globalThis.document = {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: () => {} },
  }
  const reactStub = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((c) => c != null && c !== false),
    }),
    useState: () => [{ status: 'ok', text: '' }, () => {}],
    useEffect: (fn) => { const c = fn(); if (typeof c === 'function') c() },
  }
  const fakeRequire = (spec) => {
    if (spec === 'react') return reactStub
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return { Button: (p) => ({ type: 'Button', props: p }) }
    throw new Error('require 越界: ' + spec)
  }
  new Function('window', 'require', source)(globalThis.window, fakeRequire)
  exportsCache = registrations[0].factory(fakeRequire)
  return exportsCache
}

function mount(payload, locale = 'zh', options = {}) {
  const exportsObj = loadBundle()
  const dict = exportsObj.messages[locale]
  const t = (k, vars) => {
    const template = k in dict ? dict[k] : k
    if (vars == null) return template
    return template.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m))
  }
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const formSnapshot = options.form ?? null
  const notice = options.notice ?? null
  const stateSnapshot = {
    status: 'ok',
    text,
    form: formSnapshot,
    ...(notice != null ? { notice } : {}),
  }
  const reactStub = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((c) => c != null && c !== false),
    }),
    useState: () => [stateSnapshot, () => {}],
    useEffect: (fn) => { const c = fn(); if (typeof c === 'function') c() },
  }
  globalThis.window = { __ModuleLoader__: { load: () => {} } }
  const registrations = []
  globalThis.window = { __ModuleLoader__: { load: (r) => registrations.push(r) } }
  globalThis.document = {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: () => {} },
  }
  const fakeRequire = (spec) => {
    if (spec === 'react') return reactStub
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return { Button: (p) => ({ type: 'Button', props: p }) }
    throw new Error('require 越界: ' + spec)
  }
  new Function('window', 'require', source)(globalThis.window, fakeRequire)
  const exp = registrations[0].factory(fakeRequire)
  return render(exp.CostSection({
    readStatus: async () => ({ kind: 'ok', text, form: formSnapshot }),
    savePolicy: options.savePolicy,
    t,
  }))
}

const all = (node, className, out = []) => {
  if (node == null || typeof node !== 'object') return out
  if ((node.props?.className ?? '').split(/\s+/).includes(className)) out.push(node)
  for (const c of node.children ?? []) all(c, className, out)
  return out
}
const byType = (node, type, out = []) => {
  if (node == null || typeof node !== 'object') return out
  if (node.type === type) out.push(node)
  for (const c of node.children ?? []) byType(c, type, out)
  return out
}
const textOf = (node) => (node?.children ?? []).filter((c) => typeof c === 'string').join('')
const cls = (node) => node?.props?.className ?? ''
const firstClass = (node) => (cls(node).split(/\s+/)[0] ?? '')
const flatText = (node) => {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (typeof node !== 'object') return ''
  return [node.children ?? []].flat(Infinity).map(flatText).join(' ')
}

/* ── 中文样本 ─────────────────────────────────────────── */
const tree = mount(samplePanel('zh'), 'zh')
const gain = all(tree, 'dcl-gain')[0]
check('有收益卡', gain != null)
check('今日金额', textOf(all(gain, 'dcl-gain-v')[0]) === '$0.010359', textOf(all(gain, 'dcl-gain-v')[0]))
check('今日行数', textOf(all(gain, 'dcl-gain-rows')[0]) === '4 行', textOf(all(gain, 'dcl-gain-rows')[0]))
check('基准写明「不接管」', (textOf(all(gain, 'dcl-gain-base')[0]) ?? '').includes('不接管 $0.010359'))

const chips = all(gain, 'dcl-chip')
check('三个节省分量', chips.length === 3, String(chips.length))
check('分量依次是 毛节省／重灌代价／净节省',
  chips.map((c) => textOf(all(c, 'dcl-chip-k')[0])).join(',') === '毛节省,重灌代价,净节省',
  chips.map((c) => textOf(all(c, 'dcl-chip-k')[0])).join(','))
check('毛节省有值', textOf(all(chips[0], 'dcl-chip-v')[0]) === '$0.000000', textOf(all(chips[0], 'dcl-chip-v')[0]))
check('重灌代价有值', textOf(all(chips[1], 'dcl-chip-v')[0]) === '$0.001029', textOf(all(chips[1], 'dcl-chip-v')[0]))
check('净节省有值', textOf(all(chips[2], 'dcl-chip-v')[0]) === '-$0.001029', textOf(all(chips[2], 'dcl-chip-v')[0]))

const grids = all(tree, 'dcl-agents')
check('只有一个代理网格', grids.length === 1, String(grids.length))
const cells = (grids[0]?.children ?? []).filter((c) => typeof c === 'object')
check('两行共 8 个单元格（标签/条/实际/省 × 2）', cells.length === 8, String(cells.length))
check('单元格顺序',
  cells.map(firstClass).join(',') === 'dcl-agent-label,dcl-agent-track,dcl-agent-actual,dcl-agent-saving,dcl-agent-label,dcl-agent-track,dcl-agent-actual,dcl-agent-saving',
  cells.map(firstClass).join(','))
check('第一行是主代理', textOf(cells[0]) === '主代理', textOf(cells[0]))
check('第二行是子代理', textOf(cells[4]) === '子代理', textOf(cells[4]))
check('实际金额右列', textOf(cells[2]) === '$0.007766' && textOf(cells[6]) === '$0.002593')
check('节省列', textOf(cells[3]) === '省 $0.000000' && textOf(cells[7]) === '省 $0.000000')

const fills = all(grids[0], 'dcl-agent-fill')
check('两行都画条', fills.length === 2, String(fills.length))
const w0 = Number(String(fills[0]?.props?.style?.width ?? '0').replace('%', ''))
const w1 = Number(String(fills[1]?.props?.style?.width ?? '0').replace('%', ''))
check('条长按占今日总额的比例（主代理 > 子代理）', w0 > w1 && w0 + w1 <= 100.0001, `${w0} / ${w1}`)

const meta = all(tree, 'dcl-meta-row').map((r) => textOf(r.children?.[0]))
check('元信息只保留委派/归属（策略独立成首屏卡）', meta.join(',') === '委派,归属', meta.join(','))

const groupTitles = all(tree, 'dcl-group-h').map(textOf)
check('详情分组含 时段/账本（策略已提到首屏）', ['时段', '账本'].every((t) => groupTitles.includes(t)), groupTitles.join(','))
const diags = all(tree, 'dcl-diag')
check('诊断组在折叠区（details），不占平铺详情', groupTitles.every((t) => t !== '诊断') && diags.length === 1 && diags[0].type === 'details',
  groupTitles.join(',') + ' / ' + diags.length)
check('折叠诊断含 summary「诊断」', textOf(diags[0]?.children?.[0]) === '诊断', textOf(diags[0]?.children?.[0]))
check('折叠诊断里有模式行', flatText(diags[0]).includes('模式') && flatText(diags[0]).includes('接管路由'), flatText(diags[0]).slice(0, 120))

const chartDates = Array.from({ length: 30 }, (_, i) => {
  return new Date(Date.UTC(2026, 10, 16 + i, 12)).toISOString().slice(0, 10)
})
const pairedChart = {
  unit: 'usd',
  dates: chartDates,
  yMaxMicro: 2_000_000,
  yStepMicro: 500_000,
  series: [
    {
      kind: 'actual',
      points: [
        { date: '2026-12-14', micro: 800_000, rows: 2 },
        { date: '2026-12-15', micro: 1_200_000, rows: 3 },
      ],
    },
    {
      kind: 'baseline',
      points: [
        { date: '2026-12-14', micro: 1_000_000, rows: 2 },
        { date: '2026-12-15', micro: 1_600_000, rows: 3 },
      ],
    },
  ],
  baseline: { key: 'shadow', pairedRows: 12 },
  coverage: {
    rows: 12, pairedRows: 12, unknownBaselineRows: 0, knownBaselineRows: 12,
    shadowRows: 12, daysWithData: 2,
  },
  totals: {
    actualMicro: 2_000_000, baselineMicro: 2_600_000, pairedActualMicro: 2_000_000, rows: 12,
    allActualMicro: 2_000_000, allRows: 12,
  },
  otherBaselines: 0,
  minSamples: 30,
}
const actualOnlyChart = {
  unit: 'usd',
  dates: chartDates,
  yMaxMicro: 1_000_000,
  yStepMicro: 250_000,
  series: [{
    kind: 'actual',
    points: [
      { date: '2026-12-14', micro: 300_000, rows: 2 },
      { date: '2026-12-15', micro: 500_000, rows: 2 },
    ],
  }],
  baseline: null,
  coverage: {
    rows: 4, pairedRows: 0, unknownBaselineRows: 4, knownBaselineRows: 0,
    shadowRows: 3, daysWithData: 2,
  },
  totals: {
    actualMicro: 800_000, baselineMicro: null, pairedActualMicro: null, rows: 4,
    allActualMicro: 800_000, allRows: 4,
  },
  otherBaselines: 0,
  minSamples: 30,
}
const historySample = {
  days: 30, minSamples: 30,
  fromDate: '2026-11-16', toDate: '2026-12-15',
  totals: { rows: 12, priced: 12 },
  baselines: [
    {
      key: 'candidate:ds-flash', provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash', candidateId: 'ds-flash',
      rows: 12, paired: 12, comparable: true, sampleSufficient: false,
      actual: { usd: 1_000_000 }, pairedActual: { usd: 1_000_000 }, shadow: { usd: 2_000_000 },
      savings: { usd: { actual: 1_000_000, shadow: 2_000_000, savingRatio: 0.5, rows: 12 } },
    },
  ],
  byDay: [{ date: '2026-12-15', rows: 4, actual: { usd: 1_000_000 } }],
  byCandidate: { 'ds-flash': { usd: { actual: 1_000_000, shadow: 2_000_000, rows: 12, shadowRows: 12 } } },
  charts: [pairedChart],
}
const historyData = samplePanel('zh', { history: historySample })
const historyTree = mount(historyData, 'zh')
const summaryCards = all(historyTree, 'dcl-tl-summary')
check('有近 30 天摘要卡（方案 E 精简版）', summaryCards.length === 1, String(summaryCards.length))
const summaryText = flatText(all(summaryCards[0], 'dcl-tl-sum-head')[0])
check('首屏总额摘要显示近 30 天花费与行数',
  summaryText.includes('近 30 天花费') && summaryText.includes('$2.000000') && summaryText.includes('12 行 · 1 天有数据'),
  summaryText.slice(0, 200))
check('近 30 天摘要显示基准对比 delta，不显示额外口径说明',
  summaryText.includes('基准 · 省 $0.600000') && summaryText.includes('12 行')
  && !summaryText.includes('未扣重灌') && !summaryText.includes('仅趋势') && !summaryText.includes('样本不足'),
  summaryText.slice(0, 200))
check('首屏不重复展示每日记录（只保留摘要卡）',
  all(historyTree, 'dcl-tl-card').length === 0 && all(historyTree, 'dcl-tl-item').length === 0
  && all(historyTree, 'dcl-tl-list').length === 0,
  `card=${all(historyTree, 'dcl-tl-card').length} item=${all(historyTree, 'dcl-tl-item').length}`)
check('主面板首屏含今日收益卡与主/子分账（不再是纯 30 天摘要）',
  all(historyTree, 'dcl-gain').length === 1 && all(historyTree, 'dcl-agents').length === 1
  && all(historyTree, 'dcl-trend-visible').length === 0 && all(historyTree, 'dcl-history-rows').length === 1,
  `gain=${all(historyTree, 'dcl-gain').length} agents=${all(historyTree, 'dcl-agents').length} trend=${all(historyTree, 'dcl-trend-visible').length}`)
check('首屏主数字是今日金额', textOf(all(historyTree, 'dcl-gain-v')[0]) === '$0.010359',
  textOf(all(historyTree, 'dcl-gain-v')[0]))

/* ── 首屏「路由策略」卡：模式控件 + 候选 × 时段表 + 配置来源 ── */
const strategyCards = all(historyTree, 'dcl-strategy')
check('路由策略独立成首屏一张卡（不在今日卡底部、也不在详细数据里）',
  strategyCards.length === 1
  && all(historyTree, 'dcl-quick-strategy').length === 0
  && all(historyTree, 'dcl-gain-foot').length === 0
  && all(all(historyTree, 'dcl-details')[0], 'dcl-strategy').length === 0,
  `card=${strategyCards.length}`)
const quickText = flatText(strategyCards[0])
check('策略卡展示 strategy.head 当前生效摘要与「路由策略」标题',
  quickText.includes(historyData.strategy.head) && quickText.includes('路由策略'),
  quickText.slice(0, 200))
check('无 configForms 时策略卡只显示状态徽标（不可点分段控件）',
  all(strategyCards[0], 'dcl-mode-seg').length === 0
  && all(strategyCards[0], 'dcl-mode-badge').length === 1
  && textOf(all(strategyCards[0], 'dcl-mode-badge')[0]) === '自动',
  quickText.slice(0, 200))
check('旧版无 history 兼容布局同样有这张策略卡',
  all(tree, 'dcl-strategy').length === 1,
  String(all(tree, 'dcl-strategy').length))

const noStrategyData = { ...historyData, strategy: null }
const noStrategyTree = mount(noStrategyData, 'zh')
check('无 strategy 时整张策略卡不渲染',
  all(noStrategyTree, 'dcl-strategy').length === 0,
  String(all(noStrategyTree, 'dcl-strategy').length))

const readyForm = { status: 'ready', writable: true, revision: 7 }
const savedCalls = []
const formTree = mount(historyData, 'zh', {
  form: readyForm,
  savePolicy: async (ops, revision) => { savedCalls.push({ ops, revision }); return true },
})
const formQuick = all(formTree, 'dcl-strategy')[0]
const modeGroups = all(formQuick, 'dcl-mode-seg')
const modeButtons = all(modeGroups[0] ?? {}, 'dcl-mode-seg-item')
check('可写时路由策略卡用自定义分段控件展示自动/锁定/只读',
  modeGroups.length === 1 && modeButtons.length === 3
  && modeButtons.map((b) => textOf(b)).join(',') === '自动,锁定,只读'
  && modeButtons.map((b) => b.props['aria-checked']).join(',') === 'true,false,false',
  `${modeGroups.length}:${modeButtons.map((b) => textOf(b)).join(',')}`)
check('分段控件为 radiogroup/radio 且当前项有选中样式与状态点',
  modeGroups[0]?.props?.role === 'radiogroup'
  && modeButtons.every((b) => b.props.role === 'radio' && b.type === 'button')
  && modeButtons.every((b) => all(b, 'dcl-mode-seg-dot').length === 1)
  && cls(modeButtons[0]).includes('is-active') && cls(modeButtons[0]).includes('is-auto')
  && modeButtons[0]?.props?.title === '按时段与偏好规则选路',
  `${modeGroups[0]?.props?.role}:${cls(modeButtons[0])}`)
check('面板不使用原生 select（策略卡均为自定义控件）',
  byType(formTree, 'select').length === 0, String(byType(formTree, 'select').length))

await modeButtons[1].props.onClick()
check('策略卡点选「锁定」走同一保存入口：写 policy.mode + 默认 policy.lock，带 revision',
  savedCalls.length === 1 && savedCalls[0].revision === 7
  && savedCalls[0].ops.length === 2
  && savedCalls[0].ops[0].op === 'set' && savedCalls[0].ops[0].path.join('.') === 'policy.mode'
  && savedCalls[0].ops[0].value === 'locked'
  && savedCalls[0].ops[1].path.join('.') === 'policy.lock'
  && savedCalls[0].ops[1].value?.execute === 'ds-flash',
  JSON.stringify(savedCalls))
await modeButtons[2].props.onClick()
check('策略卡点选「只读」只写 policy.mode，不碰 policy.lock',
  savedCalls.length === 2 && savedCalls[1].ops.length === 1
  && savedCalls[1].ops[0].path.join('.') === 'policy.mode' && savedCalls[1].ops[0].value === 'off'
  && savedCalls[1].revision === 7,
  JSON.stringify(savedCalls[1] ?? null))

const keySaved = []
const keyTree = mount(historyData, 'zh', {
  form: readyForm,
  savePolicy: async (ops, revision) => { keySaved.push({ ops, revision }); return true },
})
const keyButtons = all(all(all(keyTree, 'dcl-strategy')[0], 'dcl-mode-seg')[0], 'dcl-mode-seg-item')
let keyPrevented = false
let focusedMode = null
await keyButtons[0].props.onKeyDown({
  key: 'ArrowRight',
  preventDefault: () => { keyPrevented = true },
  currentTarget: {
    parentNode: {
      querySelectorAll: () => keyButtons.map((b) => ({
        dataset: { mode: b.props['data-mode'] },
        focus: () => { focusedMode = b.props['data-mode'] },
      })),
    },
  },
})
check('自定义分段控件支持方向键切换、阻止默认滚动并把焦点移到新选项',
  keyPrevented && focusedMode === 'locked'
  && keySaved.length === 1 && keySaved[0].ops[0].value === 'locked',
  JSON.stringify({ keyPrevented, focusedMode, saved: keySaved }))

const failedNoticeTree = mount(historyData, 'zh', { form: readyForm, notice: 'config.saveFailed' })
const failedNotice = all(all(failedNoticeTree, 'dcl-strategy')[0], 'dcl-config-notice')[0]
check('保存失败提示在策略卡的模式控件旁可见并带错误态',
  failedNotice != null && failedNotice.props.role === 'status'
  && cls(failedNotice).includes('is-error')
  && textOf(failedNotice) === '保存失败，配置未生效',
  flatText(all(failedNoticeTree, 'dcl-strategy')[0]).slice(0, 200))
const savedNoticeTree = mount(historyData, 'zh', { form: readyForm, notice: 'config.saved' })
const savedNotice = all(all(savedNoticeTree, 'dcl-strategy')[0], 'dcl-config-notice')[0]
check('保存成功提示在策略卡里可见',
  savedNotice != null && savedNotice.props.role === 'status'
  && cls(savedNotice).includes('is-ok')
  && textOf(savedNotice) === '已保存，下一轮/新会话生效',
  flatText(all(savedNoticeTree, 'dcl-strategy')[0]).slice(0, 200))

const readonlyForm = mount(historyData, 'zh', {
  form: { status: 'ready', writable: false, revision: 3 },
  savePolicy: async () => true,
})
const readonlyQuick = all(readonlyForm, 'dcl-strategy')[0]
const readonlyBadge = all(readonlyQuick, 'dcl-mode-badge')[0]
check('表单不可写时策略卡只显示状态徽标（只读说明），不提供可点模式切换',
  all(readonlyQuick, 'dcl-mode-seg').length === 0
  && readonlyBadge != null && textOf(readonlyBadge) === '自动'
  && readonlyBadge.props.title === '只读（配置不可写）'
  && all(readonlyQuick, 'dcl-config-notice').some((n) => textOf(n) === '只读（配置不可写）'),
  flatText(readonlyQuick).slice(0, 200))

/* 锁定态：候选 × 时段表内单选写 policy.lock，同一写入路径 */
const lockedData = samplePanel('zh', {
  history: historySample,
  policy: { mode: 'locked', lock: { execute: 'hy4-flash' } },
})
const lockedSaved = []
const lockedTree = mount(lockedData, 'zh', {
  form: readyForm,
  savePolicy: async (ops, revision) => { lockedSaved.push({ ops, revision }); return true },
})
const lockedQuick = all(lockedTree, 'dcl-strategy')[0]
const lockedQuickButtons = all(lockedQuick, 'dcl-mode-seg-item')
check('锁定态：策略卡展示「当前 谷段 · 锁定 hy4-flash」且选中锁定段',
  flatText(lockedQuick).includes('当前 谷段 · 锁定 hy4-flash')
  && lockedQuickButtons.map((b) => b.props['aria-checked']).join(',') === 'false,true,false'
  && cls(lockedQuickButtons[1]).includes('is-locked'),
  flatText(lockedQuick).slice(0, 160))
const lockedStrategy = all(lockedTree, 'dcl-strategy')[0]
const ruleTable = all(lockedStrategy, 'dcl-rule-table')[0]
const ruleRows = all(ruleTable ?? {}, 'dcl-rule-row')
const ruleCols = all(ruleTable ?? {}, 'dcl-rule-col').map(textOf)
check('锁定候选与生效规则合成一张「候选 × 时段」表：行是候选，列是谷段/峰段/默认',
  ruleTable != null
  && ruleCols.join(',') === '谷段,峰段,默认'
  && ruleRows.map((r) => textOf(all(r, 'dcl-rule-id')[0])).join(',') === 'ds-flash,hy4-flash'
  && ruleRows.every((r) => r.type === 'button' && r.props.role === 'radio')
  && ruleRows.map((r) => r.props['aria-checked']).join(',') === 'false,true'
  && all(lockedStrategy, 'dcl-choice-pill').length === 0,
  `${ruleCols.join(',')} / ${ruleRows.map((r) => textOf(all(r, 'dcl-rule-id')[0])).join(',')}`)
const ruleCells = all(ruleTable ?? {}, 'dcl-rule-cell').map(textOf)
check('格子直接写优先/备选，不再用箭头',
  ruleCells.join(',') === '优先,备选,优先,备选,优先,备选'
  && !flatText(ruleTable ?? {}).includes('→'),
  ruleCells.join(','))
check('基准标在对应候选行上；单价进 title，选中项单显一行',
  all(ruleTable ?? {}, 'dcl-rule-baseline').map(textOf).join(',') === '基准'
  && ruleRows.map((r) => r.props.title ?? '').join('|') === '输入 $0.27 · 输出 $1.1 / 1M|输入 $0.15 · 输出 $0.6 / 1M'
  && flatText(lockedStrategy).includes('已选 hy4-flash · 输入 $0.15 · 输出 $0.6 / 1M'),
  `${all(ruleTable ?? {}, 'dcl-rule-baseline').map(textOf).join(',')} / ${ruleRows.map((r) => r.props.title ?? '').join('|')}`)

check('策略卡不再列候选目录之外的模型（去官网查即可）',
  all(lockedStrategy, 'dcl-catalog').length === 0,
  String(all(lockedStrategy, 'dcl-catalog').length))
check('candidatePrices 只含候选目录里的路线（价目表其余模型不进面板）',
  Object.keys(lockedData.strategy.candidatePrices).sort().join(',') === 'ds-flash,hy4-flash',
  Object.keys(lockedData.strategy.candidatePrices).join(','))

await ruleRows[0].props.onClick()
check('点选锁定候选只写 policy.mode/policy.lock（保留 revision）',
  lockedSaved.length === 1 && lockedSaved[0].revision === 7
  && lockedSaved[0].ops.length === 2
  && lockedSaved[0].ops.every((o) => ['policy.mode', 'policy.lock'].includes(o.path.join('.')))
  && lockedSaved[0].ops[0].value === 'locked'
  && lockedSaved[0].ops[1].value?.execute === 'ds-flash',
  JSON.stringify(lockedSaved))

const monthCard = all(historyTree, 'dcl-tl-summary')[0]
check('趋势图并入近 30 天卡（不折叠、不单独占一屏）',
  all(historyTree, 'dcl-trend-visible').length === 0
  && all(monthCard, 'dcl-tl-charts').length === 1,
  `trend=${all(historyTree, 'dcl-trend-visible').length} charts=${all(monthCard, 'dcl-tl-charts').length}`)
const historyCharts = all(monthCard, 'dcl-chart-card')
check('趋势图披露区有 1 张图', historyCharts.length === 1, String(historyCharts.length))
const historyChartText = flatText(historyCharts[0])
check('图表标题简洁，无口径括注',
  historyChartText.includes('每日花费与基准') && !historyChartText.includes('可配对样本')
  && !historyChartText.includes('全部可信行') && historyChartText.includes('2026-11-16 ~ 2026-12-15 · 30 天'),
  historyChartText.slice(0, 160))
check('图表不渲染徽标与口径说明',
  all(historyCharts[0], 'dcl-chart-badge').length === 0
  && !historyChartText.includes('图内配对') && !historyChartText.includes('样本不足')
  && !historyChartText.includes('图内 2 天有数据') && !historyChartText.includes('仅作趋势'),
  historyChartText.slice(0, 240))
check('图表有实际与基准两条线', all(historyCharts[0], 'dcl-chart-line').length === 2,
  String(all(historyCharts[0], 'dcl-chart-line').length))
check('图表有 2 个可聚焦数据点', all(historyCharts[0], 'dcl-chart-hit').length === 2,
  String(all(historyCharts[0], 'dcl-chart-hit').length))
const yGrid = all(historyCharts[0], 'dcl-chart-grid')[0]
const yGridLines = (yGrid?.children ?? []).filter((c) => typeof c === 'object')
check('图表只保留横向网格线', yGridLines.length === 5, String(yGridLines.length))
check('实际折线带纯色半透明面积路径', all(historyCharts[0], 'dcl-chart-area').length === 1,
  String(all(historyCharts[0], 'dcl-chart-area').length))
const firstHitLabel = String(all(historyCharts[0], 'dcl-chart-hit')[0]?.props?.['aria-label'] ?? '')
check('数据点提示不重复行数单位', firstHitLabel.includes('2 行') && !firstHitLabel.includes('行 行'), firstHitLabel)
const historyLegend = all(historyCharts[0], 'dcl-legend-item').map(textOf)
check('图表图例只有实际/基准/无数据',
  JSON.stringify(historyLegend) === JSON.stringify(['实际', '基准', '无数据']),
  JSON.stringify(historyLegend))
check('图表卡内不再渲染长说明段落', all(historyCharts[0], 'dcl-chart-note').length === 0,
  String(all(historyCharts[0], 'dcl-chart-note').length))
const detailDisclosures = all(historyTree, 'dcl-details')
check('详细数据是默认折叠的披露区',
  detailDisclosures.length === 1 && detailDisclosures[0].type === 'details' && detailDisclosures[0].props.open !== true,
  String(detailDisclosures.length))
const detailText = flatText(detailDisclosures[0])
check('详细数据里显示样本不足与基准分组',
  detailText.includes('样本不足') && detailText.includes('基准 ds-flash'), detailText.slice(0, 200))
check('历史文字明细在详细数据里且分组清晰',
  all(detailDisclosures[0], 'dcl-history-rows').length === 1
  && detailText.includes('近 30 天明细')
  && detailText.includes('按基准') && detailText.includes('按日') && detailText.includes('按候选'),
  detailText.slice(0, 240))
check('详细数据仍保留概览/策略/时段/账本',
  ['概览', '时段', '账本'].every((t) => detailText.includes(t)),
  detailText.slice(0, 240))
const strategyNow = all(detailDisclosures[0], 'dcl-strategy-now')
const strategyMatrices = all(detailDisclosures[0], 'dcl-strategy-matrix')
const strategyCells = all(detailDisclosures[0], 'dcl-strategy-cell')
const strategyChips = all(detailDisclosures[0], 'dcl-strategy-chip').map((c) => textOf(c))
const strategySource = all(historyTree, 'dcl-strategy-source').map(textOf)
const strategyStatus = all(historyTree, 'dcl-strategy-status').map(textOf)
check('策略卡只留一行状态说明当前模式（模式控件就在同一张卡）',
  strategyNow.length === 0
  && strategyStatus.length === 1 && strategyStatus[0] === samplePanel('zh').strategy.head
  && all(detailDisclosures[0], 'dcl-mode-seg').length === 0,
  `${strategyStatus.join('|')}`)
const autoTable = all(historyTree, 'dcl-rule-table')[0]
const autoRows = all(autoTable ?? {}, 'dcl-rule-row')
check('策略卡展示配置来源；自动模式下同一张表只读（无单选），基准标在候选行上',
  strategySource.length === 1 && strategySource[0] === '配置来源: 显式偏好规则'
  && autoTable != null && autoRows.length === 2
  && autoRows.every((r) => r.type === 'div' && r.props.role == null)
  && all(historyTree, 'dcl-rule-baseline').map(textOf).join(',') === '基准',
  `${strategySource.join('|')} / ${autoRows.map((r) => r.type).join(',')}`)
check('旧的策略矩阵块已并入候选 × 时段表（不再单独成块）',
  strategyMatrices.length === 0 && strategyCells.length === 0 && strategyChips.length === 0
  && all(historyTree, 'dcl-rule-cell').map(textOf).join(',') === '优先,备选,优先,备选,优先,备选',
  `${strategyMatrices.length}:${strategyCells.length}:${strategyChips.length}`)
check('按日明细在详细数据里使用两列容器', all(detailDisclosures[0], 'dcl-kv-days').length === 1,
  String(all(detailDisclosures[0], 'dcl-kv-days').length))

const noBaselineData = samplePanel('zh', {
  history: { ...historySample, charts: [actualOnlyChart] },
})
const noBaselineTree = mount(noBaselineData, 'zh')
const noBaselineTrend = all(noBaselineTree, 'dcl-tl-summary')[0]
const noBaselineChart = all(noBaselineTrend, 'dcl-chart-card')[0]
const noBaselineText = flatText(noBaselineChart)
check('无基准时标题只有「每日花费」，不带括号口径',
  noBaselineText.includes('每日花费') && !noBaselineText.includes('全部可信行')
  && !noBaselineText.includes('可配对样本') && noBaselineText.includes('2026-11-16 ~ 2026-12-15 · 30 天'),
  noBaselineText.slice(0, 160))
check('无基准时只有一条实际线', all(noBaselineChart, 'dcl-chart-line').length === 1,
  String(all(noBaselineChart, 'dcl-chart-line').length))
check('无基准时图表不渲染基准/默认对比徽标与说明',
  all(noBaselineChart, 'dcl-chart-badge').length === 0
  && !noBaselineText.includes('基准未记录')
  && !noBaselineText.includes('默认对比')
  && !noBaselineText.includes('仅作趋势参考')
  && !noBaselineText.includes('仅趋势')
  && !noBaselineText.includes('全部可信行')
  && !noBaselineText.includes('图内'),
  noBaselineText.slice(0, 300))
check('无基准时也不渲染长说明段落', all(noBaselineChart, 'dcl-chart-note').length === 0,
  String(all(noBaselineChart, 'dcl-chart-note').length))
check('无对比组时摘要不显示多花/省结论',
  all(noBaselineTree, 'dcl-tl-delta').length === 0, String(all(noBaselineTree, 'dcl-tl-delta').length))
check('无对比组时首屏同样不重复展示每日记录',
  all(noBaselineTree, 'dcl-tl-item').length === 0 && all(noBaselineTree, 'dcl-tl-list').length === 0,
  String(all(noBaselineTree, 'dcl-tl-item').length))

const thirdChart = { ...actualOnlyChart, unit: 'credits:cc' }
const multiUnitData = samplePanel('zh', {
  history: { ...historySample, charts: [pairedChart, actualOnlyChart, thirdChart] },
})
const multiUnitTree = mount(multiUnitData, 'zh')
const multiUnitTrend = all(multiUnitTree, 'dcl-tl-summary')[0]
check('趋势图披露区最多画 2 张图', all(multiUnitTrend, 'dcl-chart-card').length === 2,
  String(all(multiUnitTrend, 'dcl-chart-card').length))
check('其余单位提示见详细数据', flatText(multiUnitTrend).includes('另有 1 个记账单位，见「详细数据」：credits:cc'),
  flatText(multiUnitTrend).slice(-200))

const tinyChart = { ...actualOnlyChart, yMaxMicro: 1_000, yStepMicro: 250 }
const tinyData = samplePanel('zh', { history: { ...historySample, charts: [tinyChart] } })
const tinyTree = mount(tinyData, 'zh')
const tinyTrend = all(tinyTree, 'dcl-tl-summary')[0]
const tinyAxis = all(all(tinyTrend, 'dcl-chart-card')[0], 'dcl-chart-ylabel').map((n) => textOf(n))
check('小金额刻度按步长补小数位', tinyAxis.includes('$0.00025') && tinyAxis.includes('$0.00100'), tinyAxis.join(','))

const issueData = samplePanel('zh', { ledger: { rows: 4, priced: 1, unpriced: 3, totalMicro: 10359 } })
const withIssue = mount(issueData, 'zh')
const issue = all(withIssue, 'dcl-issue')
check('有异常时置顶显示', issue.length === 1 && textOf(issue[0]).includes('3 行未计价'), textOf(issue[0] ?? {}))

/* ── 英文样本 ─────────────────────────────────────────── */
const enData = samplePanel('en')
const enText = JSON.stringify(enData)
check('英文面板数据不含中文', !/[\u4e00-\u9fff]/.test(enText), enText.match(/[\u4e00-\u9fff]+/g)?.join(','))
const enTree = mount(enData, 'en')
const enGain = all(enTree, 'dcl-gain')[0]
check('英文：收益卡存在', enGain != null)
check('英文：今日金额', textOf(all(enGain, 'dcl-gain-v')[0]) === '$0.010359', textOf(all(enGain, 'dcl-gain-v')[0]))
check('英文：行数', textOf(all(enGain, 'dcl-gain-rows')[0]) === '4 rows', textOf(all(enGain, 'dcl-gain-rows')[0]))
check('英文：基准 Host default', (textOf(all(enGain, 'dcl-gain-base')[0]) ?? '').includes('Host default $0.010359'))
const enChips = all(enGain, 'dcl-chip')
check('英文：三个节省分量', enChips.map((c) => textOf(all(c, 'dcl-chip-k')[0])).join(',') === 'Gross saving,Re-warm cost,Net saving',
  enChips.map((c) => textOf(all(c, 'dcl-chip-k')[0])).join(','))
check('英文：净节省', textOf(all(enChips[2], 'dcl-chip-v')[0]) === '-$0.001029', textOf(all(enChips[2], 'dcl-chip-v')[0]))
const enAgents = all(enTree, 'dcl-agents')[0]
const enCells = (enAgents?.children ?? []).filter((c) => typeof c === 'object')
check('英文：主/子代理行', enCells.length === 8 && textOf(enCells[0]) === 'Main agent' && textOf(enCells[4]) === 'Subagent',
  `${enCells.length}:${textOf(enCells[0])}:${textOf(enCells[4])}`)
check('英文：节省列', textOf(enCells[3]) === 'saved $0.000000' && textOf(enCells[7]) === 'saved $0.000000',
  `${textOf(enCells[3])} / ${textOf(enCells[7])}`)
const enGroups = all(enTree, 'dcl-group-h').map(textOf)
check('英文：详情分组 Windows/Ledger', ['Windows', 'Ledger'].every((t) => enGroups.includes(t)), enGroups.join(','))
const enDiags = all(enTree, 'dcl-diag')
check('英文：Diagnostics 折叠组', enDiags.length === 1 && textOf(enDiags[0]?.children?.[0]) === 'Diagnostics', String(enDiags.length))
const enMeta = all(enTree, 'dcl-meta-row').map((r) => textOf(r.children?.[0]))
check('英文：元信息只保留委派/归属', enMeta.join(',') === 'Delegation,Source', enMeta.join(','))
check('英文：渲染树不含中文', !/[\u4e00-\u9fff]/.test(flatText(enTree)), flatText(enTree).match(/[\u4e00-\u9fff]+/g)?.join(','))
const enChartTree = mount(samplePanel('en', {
  history: { ...historySample, charts: [pairedChart] },
}), 'en')
const enChartSummary = all(enChartTree, 'dcl-tl-summary')[0]
const enChartSummaryText = flatText(all(enChartSummary, 'dcl-tl-sum-head')[0])
check('英文：摘要卡显示近 30 天花费与今日行数',
  enChartSummaryText.includes('Last 30 days spend') && enChartSummaryText.includes('$2.000000')
  && enChartSummaryText.includes('12 rows · 1 days with data') && enChartSummaryText.includes('today $0.010359 (4 rows)'),
  enChartSummaryText.slice(0, 260))
check('英文：摘要卡不重复展示每日记录', all(enChartTree, 'dcl-tl-item').length === 0, String(all(enChartTree, 'dcl-tl-item').length))
const introZh = textOf(all(historyTree, 'dcl-intro')[0])
const introEn = textOf(all(enChartTree, 'dcl-intro')[0])
check('intro 说明用途，不再描述布局或指路到某张卡',
  introZh.includes('主/子代理') && introZh.includes('账本')
  && !introZh.includes('摘要卡') && !introZh.includes('详细数据')
  && introEn.includes('subagent') && introEn.includes('ledger')
  && !/summary card|details/i.test(introEn),
  `${introZh} / ${introEn}`)
const enQuick = all(enChartTree, 'dcl-strategy')[0]
check('英文：首屏策略卡展示 Routing strategy / strategy.head / 只读徽标',
  enQuick != null && flatText(enQuick).includes('Routing strategy')
  && flatText(enQuick).includes(samplePanel('en').strategy.head)
  && all(enQuick, 'dcl-mode-badge').length === 1
  && textOf(all(enQuick, 'dcl-mode-badge')[0]) === 'Auto',
  flatText(enQuick).slice(0, 200))
check('英文：面板无中文', !/[\u4e00-\u9fff]/.test(flatText(enChartTree)), flatText(enChartTree).match(/[\u4e00-\u9fff]+/g)?.join(','))
const enTrend = all(enChartTree, 'dcl-tl-summary')[0]
const enChartText = flatText(enTrend)
check('英文：图表标题简洁', enChartText.includes('Daily spend vs baseline') && !enChartText.includes('paired sample'), enChartText.slice(0, 160))
check('英文：图表无中文', !/[\u4e00-\u9fff]/.test(enChartText), enChartText.match(/[\u4e00-\u9fff]+/g)?.join(','))
const enDetails = all(enChartTree, 'dcl-details')[0]
const enDetailsText = flatText(enDetails)
check('英文：详细数据折叠区与分组标题',
  enDetails != null && enDetails.type === 'details' && enDetails.props.open !== true
  && enDetailsText.includes('Details') && enDetailsText.includes('Last 30 days details')
  && enDetailsText.includes('By baseline') && enDetailsText.includes('By day') && enDetailsText.includes('By candidate')
  && all(enDetails, 'dcl-strategy').length === 0
  && all(enChartTree, 'dcl-rule-table').length === 1 && all(enChartTree, 'dcl-rule-cell').length === 6,
  enDetailsText.slice(0, 200))

/* ── 契约守卫 ─────────────────────────────────────────── */
const stale = mount(JSON.stringify(samplePanel('zh')).replace('dcl-panel/2', 'dcl-panel/0'), 'zh')
check('旧契约不解析', all(stale, 'dcl-gain').length === 0 && all(stale, 'dcl-agents').length === 0)
check('旧契约给明确提示', all(stale, 'dcl-error').length === 1)
const broken = mount('not json', 'zh')
check('坏数据不崩、给明确提示', all(broken, 'dcl-error').length === 1)

if (failures.length > 0) {
  console.error('FAIL')
  for (const f of failures) console.error('  - ' + f)
  process.exit(1)
}

console.log('PASS  面板渲染形状：今日卡、分账、近 30 天卡、详细披露、本地化 zh/en、契约守卫')
