/**
 * 国际化（zh / en）：面板结构化数据、摘要、命令 `--locale`、词典一致性。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  buildPanelData, renderSummary, registerCommands, describeWindow, PANEL_CONTRACT,
} from '../src/plugin/commands.js'
import { normalizeLocale, translate } from '../src/plugin/i18n.js'

const here = dirname(fileURLToPath(import.meta.url))

const RICH = {
  clock: { now: Date.parse('2026-12-15T15:55:00Z'), timeZone: 'Asia/Shanghai' },
  windows: {
    tz: 'Asia/Shanghai',
    offPeak: [
      { days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '22:00', to: '23:59' },
      { days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '00:00', to: '09:00' },
    ],
  },
  policy: { enabled: true, mode: 'auto' },
  candidates: {
    'ds-flash': { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' },
    'hy4-flash': { provider: 'commandcode', model: 'tencent/hy4-flash' },
  },
  preferences: {
    execute: {
      qualityFloor: { attested: true },
      rules: [
        { match: { window: 'offPeak' }, order: ['ds-flash', 'hy4-flash'] },
        { order: ['hy4-flash', 'ds-flash'] },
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
  snapshots: [{ provider: 'x', source: 'host-catalog', rules: [{ when: { model: ['m'] } }] }],
  stability: { attempts: 1, succeeded: 1, failed: 0, failureRate: 0, worstSession: { sessionId: 'abc', attempts: 1 } },
  occupancy: { tokens: 260000, contextWindow: 1000000, ratio: 0.26 },
  accounts: [{ id: 'cc', pools: [{ id: 'sub', periodEnd: '2099-12-30T00:00:00Z' }] }],
}

const group = (data, id) => data.details.find((g) => g.id === id)
const row = (data, id, key) => group(data, id)?.rows?.find((r) => r.key === key) ?? null
const allText = (data) => {
  const out = []
  const walk = (v) => {
    if (typeof v === 'string') out.push(v)
    else if (Array.isArray(v)) for (const x of v) walk(x)
    else if (v != null && typeof v === 'object') for (const x of Object.values(v)) walk(x)
  }
  walk(data)
  return out.join('\n')
}

test('i18n：normalizeLocale 归一化与回退', () => {
  assert.equal(normalizeLocale(undefined), 'zh')
  assert.equal(normalizeLocale('zh-CN'), 'zh')
  assert.equal(normalizeLocale('en-US'), 'en')
  assert.equal(normalizeLocale('ja'), 'en', '未内置语言回退英文')
  assert.equal(translate('en', 'label.today'), 'Today')
  assert.equal(translate('zh', 'label.today'), '今日金额')
  assert.equal(translate('en', 'missing.key'), 'missing.key')
})

test('i18n：中文面板使用自然中文，不混入主要英文术语', () => {
  const data = buildPanelData({ ...RICH, locale: 'zh' })
  assert.equal(data.contract, PANEL_CONTRACT)
  assert.equal(data.locale, 'zh')
  assert.equal(data.strategy.head, '当前 谷段 · 自动 · 执行：ds-flash → hy4-flash')
  assert.equal(row(data, 'strategy', '执行').value, '自动 · 谷段 ds-flash → hy4-flash / 默认 hy4-flash → ds-flash')
  assert.equal(data.baseline.label, '不接管')
  assert.equal(data.baseline.code, 'hostDefault')
  assert.equal(row(data, 'diagnostics', '模式').value, '接管路由（自动）')
  const zhValues = [
    data.strategy.head,
    row(data, 'strategy', '执行').value,
    row(data, 'diagnostics', '模式').value,
    row(data, 'diagnostics', '来源').value,
    row(data, 'diagnostics', '价表').value,
    row(data, 'ledger', '影子成本').value,
    ...data.issues.map((i) => i.text),
  ].join('\n')
  assert.doesNotMatch(zhValues, /按 preferred|offPeak|host-catalog|\bauto\b|个 provider|\(auto\)|\bexecute\b/)
  assert.doesNotMatch(zhValues, /\bactive\b/)
})

test('i18n：英文面板全英文（无中日韩字符）且字段/分组正确', () => {
  const data = buildPanelData({ ...RICH, locale: 'en' })
  const json = JSON.stringify(data)
  assert.equal(/[\u4e00-\u9fff\u3040-\u30ff]/.test(json), false, json.match(/[\u4e00-\u9fff\u3040-\u30ff]+/g)?.join(','))
  assert.equal(data.today.total, '$0.010359')
  assert.equal(data.today.rowsText, '4 rows')
  assert.equal(data.baseline.line, 'Host default $0.010359')
  assert.equal(data.agents[0].label, 'Main agent')
  assert.equal(data.agents[0].actual, '$0.007766')
  assert.equal(data.agents[0].savingText, 'saved $0.000000')
  assert.equal(data.strategy.head, 'now off-peak · auto · execute: ds-flash → hy4-flash')
  assert.match(row(data, 'strategy', 'execute').value, /^auto · off-peak ds-flash → hy4-flash \/ default hy4-flash → ds-flash$/)
  assert.equal(row(data, 'diagnostics', 'Mode').value, 'routing enabled (auto)')
  assert.match(row(data, 'ledger', 'Shadow cost').value, /USD on par with baseline/)
  assert.equal(row(data, 'diagnostics', 'Price table').value, '1 providers / 1 rules / 1 models')
  assert.equal(row(data, 'diagnostics', 'Source').value, 'host catalog')
  assert.equal(row(data, 'diagnostics', 'Switch stats').value, '1 succeeded / 0 failed / 1 total (failure rate 0.00%)')
  assert.equal(row(data, 'diagnostics', 'Context').value, '260K / 1.0M (26%)')
  assert.deepEqual(data.details.map((g) => g.title), ['Strategy', 'Windows', 'Ledger', 'Diagnostics'])
  assert.equal(group(data, 'diagnostics').collapsed, true)
  assert.equal(PANEL_CONTRACT, 'dcl-panel/2')
})

test('i18n：历史复盘分组中英文（样本不足与基准未知明确文案）', () => {
  const history = {
    days: 30, minSamples: 30,
    fromDate: '2026-11-16', toDate: '2026-12-15',
    totals: { rows: 5, priced: 5, actual: { usd: 150 } },
    baselines: [{
      key: 'candidate:ds-flash', provider: 'cc', model: 'm', candidateId: 'ds-flash',
      rows: 5, paired: 5, comparable: true, sampleSufficient: false,
      actual: { usd: 100 }, shadow: { usd: 200 },
      savings: { usd: { actual: 100, shadow: 200, savingRatio: 0.5, rows: 5 } },
    }, {
      key: 'unknown', rows: 1, paired: 0, comparable: false, sampleSufficient: false,
      actual: { usd: 50 }, shadow: {}, savings: {},
    }],
    byDay: [], byCandidate: {},
  }
  const zh = buildPanelData({ clock: { now: RICH.clock.now }, history, locale: 'zh' })
  const zhGroup = zh.details.find((g) => g.id === 'history')
  assert.equal(zhGroup.title, '近 30 天')
  const zhText = zhGroup.rows.map((r) => r.value).join('\n')
  assert.match(zhText, /样本不足/)
  assert.match(zhText, /基准未知，不做节省结论/)
  const en = buildPanelData({ clock: { now: RICH.clock.now }, history, locale: 'en' })
  const enGroup = en.details.find((g) => g.id === 'history')
  assert.equal(enGroup.title, 'Last 30 days')
  const enText = JSON.stringify(en)
  assert.equal(/[\u4e00-\u9fff]/.test(enText), false, enText.match(/[\u4e00-\u9fff]+/g)?.join(','))
  assert.match(enGroup.rows.map((r) => r.value).join('\n'), /insufficient/)
  assert.match(enGroup.rows.map((r) => r.value).join('\n'), /baseline unknown/)
})

test('i18n：英文摘要与 describeWindow', () => {
  const en = renderSummary({
    locale: 'en',
    ledger: {
      rows: 4, totalMicro: 10359, unpriced: 0, gaps: 0,
      costByWindow: { offPeak: { usd: { rows: 4 } }, peak: { usd: { rows: 0 } } },
    },
    seams: { missing: [] },
  })
  assert.match(en, /cost-ledger today \$0\.010359 \(4 rows\) · off-peak 4 rows · peak none/)
  assert.match(en, /no issues/)
  assert.match(en, /Full data in Settings → Cost ledger/)
  assert.equal(describeWindow(null, Date.now(), 'en'), 'peak (no windows configured; no off-peak periods)')
  assert.match(describeWindow({ tz: 'UTC', offPeak: [] }, Date.now(), 'en'), /^peak \(no off-peak periods configured\)$/)
})

test('i18n：/ledger --json --locale en 透传 locale；命令错误文案本地化', async () => {
  const defs = []
  const ctx = { commands: { register: (d) => { defs.push(d); return () => {} } } }
  const seen = []
  registerCommands(ctx, {
    getPanelData: ({ locale }) => { seen.push(locale); return { contract: PANEL_CONTRACT, locale } },
    getSummary: ({ locale }) => { seen.push(locale); return 'SUMMARY' },
  })
  const r1 = await defs[0].handler({ rawInput: '--json --locale en' })
  assert.equal(JSON.parse(r1.text).locale, 'en')
  const r2 = await defs[0].handler({ rawInput: '--json --locale=zh-CN' })
  assert.equal(JSON.parse(r2.text).locale, 'zh-CN')
  const r3 = await defs[0].handler({ rawInput: '--locale en' })
  assert.equal(r3.text, 'SUMMARY')
  assert.equal(seen.at(-1), 'en')
  const r4 = await defs[0].handler({ rawInput: 'nope --locale en' })
  assert.equal(r4.kind, 'error')
  assert.match(r4.text, /^Unknown subcommand "nope"/)
  assert.match(r4.text, /Settings → Cost ledger/)
})

test('i18n：客户端字典与服务端共享键同值（防漂移）；文案不再指向 /ledger status', () => {
  // 客户端是 lazy-CJS，不能在服务端测试里 require；从源码抽出 messages 对象并执行。
  const src = readFileSync(join(here, '..', '..', 'cost-ledger-client', 'lib', 'client.js'), 'utf8')
  const regs = []
  globalThis.window = { __ModuleLoader__: { load: (r) => regs.push(r) } }
  globalThis.document = {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: () => {} },
  }
  const reactStub = { createElement: () => null, useState: () => [{}, () => {}], useEffect: () => {} }
  const fakeRequire = (s) => { if (s === 'react') return reactStub; return {} }
  new Function('window', 'require', src)(globalThis.window, fakeRequire)
  const exp = regs[0].factory(fakeRequire)
  const keys = [
    'label.today', 'label.baseline', 'label.savings', 'label.main', 'label.subagent',
    'label.unattributed', 'label.delegation', 'label.source', 'label.strategy',
    'label.issues', 'label.saved', 'label.extra', 'detail.sep', 'baseline.hostDefault',
    'baseline.byBaseline', 'baseline.byPreferred', 'saving.grossShort',
    'saving.rewarmShort', 'saving.netShort', 'saving.noneShort', 'unit.rows', 'group.diag',
    'join.comma', 'join.list',
  ]
  const chartKeys = [
    'history.chartTitlePaired', 'history.chartTitleActual', 'history.chartSub',
    'history.chartUnit', 'history.legendActual',
    'history.legendBaseline', 'history.legendGap', 'history.chartNotePaired',
    'history.chartNotePairedRest', 'history.chartNoteNoBaseline', 'history.chartNoteNoPairs',
    'history.chartNoteOtherBaselines', 'history.chartMoreUnits', 'history.chartAria',
    'history.tipActual', 'history.tipBaseline', 'history.tipSaved', 'history.tipExtra',
  ]
  for (const locale of ['zh', 'en']) {
    for (const key of keys) {
      assert.ok(exp.messages[locale][key] !== undefined, `客户端 ${locale} 缺 ${key}`)
    }
    for (const key of chartKeys) {
      assert.equal(exp.messages[locale][key], translate(locale, key), `客户端 ${locale} 与服务器不同值：${key}`)
    }
    assert.equal(exp.messages[locale]['label.today'], translate(locale, 'label.today'))
    assert.equal(exp.messages[locale]['label.main'], translate(locale, 'label.main'))
    assert.equal(exp.messages[locale]['baseline.byPreferred'], translate(locale, 'baseline.byPreferred'))
    assert.equal(exp.messages[locale]['detail.sep'], translate(locale, 'detail.sep'))
    assert.equal(exp.messages[locale]['group.diag'], translate(locale, 'group.diagnostics'))
    assert.doesNotMatch(exp.messages[locale].intro, /\/ledger status/)
    assert.doesNotMatch(exp.messages[locale].failed, /\/ledger status/)
  }
  // 服务端文案也不再出现 /ledger status
  assert.doesNotMatch(allText(buildPanelData({ ...RICH, locale: 'zh' })), /\/ledger status/)
  assert.doesNotMatch(allText(buildPanelData({ ...RICH, locale: 'en' })), /\/ledger status/)
})
