/**
 * `/ledger` 命令、摘要与面板结构化数据（`dcl-panel/2`）。
 *
 * 命令契约来自 `@deepseek-ai/dsh-commands`：小写单层名字、handler 返回
 * `{kind:'success'|'error', text}`、结果由 UI 渲染不发给模型。
 * 产品契约（ADR-0015）：`/ledger` 只出摘要；详情在面板，面板取 `/ledger --json`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPanelData, renderSummary, poolStateOf, formatMicro, formatSignedMicro,
  registerCommands, PANEL_CONTRACT,
} from '../src/plugin/commands.js'

const NOW = Date.parse('2026-12-02T10:00:00Z')

/** 取面板详情分组（按 id）。 */
function group(data, id) {
  return (data.details ?? []).find((g) => g.id === id) ?? null
}
/** 取分组里某一行（按 key 前缀/等值）。 */
function row(data, groupId, key) {
  return group(data, groupId)?.rows?.find((r) => r.key === key) ?? null
}
/** 把某分组渲染成 `key=value` 文本，便于逐项断言。 */
function groupText(data, groupId) {
  return (group(data, groupId)?.rows ?? []).map((r) => `${r.key}=${r.value}`).join('\n')
}

/* ── 格式化 ───────────────────────────────────────────── */

test('formatMicro 输出 6 位小数美元；formatSignedMicro 负号在 $ 前', () => {
  assert.equal(formatMicro(18_300), '$0.018300')
  assert.equal(formatMicro(0), '$0.000000')
  assert.equal(formatMicro(1), '$0.000001')
  assert.equal(formatMicro(NaN), '—')
  assert.equal(formatSignedMicro(-1_029), '-$0.001029')
  assert.equal(formatSignedMicro(100), '$0.000100')
})

/* ── 池状态：4 个确定性状态 ───────────────────────────── */

test('无 periodEnd 时 active', () => {
  assert.equal(poolStateOf({ id: 'p' }, NOW), 'active')
})

test('disabled 优先于一切', () => {
  assert.equal(poolStateOf({ id: 'p', disabled: true, periodEnd: '2020-01-01T00:00:00Z' }, NOW), 'disabled')
})

test('已过 periodEnd 为 expired', () => {
  assert.equal(poolStateOf({ id: 'p', periodEnd: '2026-12-01T00:00:00Z' }, NOW), 'expired')
})

test('到期窗口内为 expiring', () => {
  // 3 天窗口，剩余 2 天
  assert.equal(poolStateOf({ id: 'p', periodEnd: '2026-12-04T10:00:00Z', expiryWindowDays: 3 }, NOW), 'expiring')
})

test('窗口外为 active', () => {
  assert.equal(poolStateOf({ id: 'p', periodEnd: '2026-12-20T00:00:00Z', expiryWindowDays: 3 }, NOW), 'active')
})

test('periodEnd 不可解析时退化为 active，不抛错', () => {
  assert.equal(poolStateOf({ id: 'p', periodEnd: 'not-a-date' }, NOW), 'active')
})

/* ── 面板结构化数据 ────────────────────────────────────── */

test('面板契约是 dcl-panel/2；诊断组折叠且包含价表未加载说明', () => {
  const data = buildPanelData({ clock: { now: NOW } })
  assert.equal(data.contract, PANEL_CONTRACT)
  assert.equal(PANEL_CONTRACT, 'dcl-panel/2')
  const diag = group(data, 'diagnostics')
  assert.equal(diag.collapsed, true)
  assert.match(row(data, 'diagnostics', '价表').value, /未加载/)
  assert.match(row(data, 'diagnostics', '价表').value, /不按 0 计/)
})

test('面板：无重灌活动时重灌代价为 null（面板显示 — 而非 $0.000000）', () => {
  const data = buildPanelData({
    ledger: {
      rows: 2, priced: 2, totalMicro: 200,
      savings: { byUnit: { usd: { actual: 200, shadow: 100, savingRatio: -1, rows: 2 } }, paired: 2, unpaired: 0 },
    },
  })
  assert.equal(data.savings.reWarm, null)
  assert.equal(data.savings.net, '-$0.000100')
})

test('面板：历史复盘组直接展示、按基准分组给结论，基准未知不混算', () => {
  const history = {
    days: 30, minSamples: 30,
    fromDate: '2026-11-15', toDate: '2026-12-15',
    totals: { rows: 44, priced: 44, actual: { usd: 1_500_000 } },
    baselines: [
      {
        key: 'candidate:ds-flash', provider: 'cc', model: 'm', candidateId: 'ds-flash',
        rows: 40, paired: 40, comparable: true, sampleSufficient: true,
        actual: { usd: 1_000_000 }, shadow: { usd: 2_000_000 },
        savings: { usd: { actual: 1_000_000, shadow: 2_000_000, savingRatio: 0.5, rows: 40 } },
      },
      {
        key: 'unknown', provider: null, model: null, candidateId: null,
        rows: 4, paired: 0, comparable: false, sampleSufficient: false,
        actual: { usd: 500_000 }, shadow: {}, savings: {},
      },
    ],
    byDay: [{ date: '2026-12-15', rows: 4, actual: { usd: 500_000 } }],
    byCandidate: { 'ds-flash': { usd: { actual: 1_000_000, shadow: 2_000_000, rows: 40, shadowRows: 40 } } },
  }
  const data = buildPanelData({ clock: { now: NOW }, history })
  const hist = group(data, 'history')
  assert.ok(hist)
  assert.notEqual(hist.collapsed, true, '历史复盘直接展示，不折叠')
  assert.equal(hist.title, '近 30 天')
  const text = groupText(data, 'history')
  assert.match(text, /区间=2026-11-15 ~ 2026-12-15（30 天）/)
  assert.match(text, /花费=\$1\.500000/)
  assert.match(text, /样本=44 行 · 可配对 40 行（阈值 30，按基准组判断）/)
  assert.match(text, /基准 ds-flash=实际 \$1\.000000 · 基准 \$2\.000000 · 省 \$1\.000000（40 行，样本充足）/)
  assert.match(text, /基准 未记录=实际 \$0\.500000（4 行，基准未知，不做节省结论）/)
  assert.match(text, /2026-12-15=实际 \$0\.500000（4 行）/)
  assert.match(text, /候选 ds-flash=实际 \$1\.000000（40 行）/)
  assert.deepEqual(data.history.baselines[0].savings.usd.savingRatio, 0.5)
})

test('面板：历史样本不足时明确提示不给节省结论', () => {
  const history = {
    days: 30, minSamples: 30,
    fromDate: '2026-11-15', toDate: '2026-12-15',
    totals: { rows: 5, priced: 5, actual: { usd: 100 } },
    baselines: [{
      key: 'candidate:ds-flash', provider: 'cc', model: 'm', candidateId: 'ds-flash',
      rows: 5, paired: 5, comparable: true, sampleSufficient: false,
      actual: { usd: 100 }, shadow: { usd: 200 },
      savings: { usd: { actual: 100, shadow: 200, savingRatio: 0.5, rows: 5 } },
    }],
    byDay: [], byCandidate: {},
  }
  const data = buildPanelData({ clock: { now: NOW }, history })
  const text = groupText(data, 'history')
  assert.match(text, /样本=5 行 · 可配对 5 行（阈值 30，按基准组判断）/)
  assert.match(text, /样本不足/)
  assert.match(text, /省 —/)
})

test('面板：历史分组携带可选 charts，部分配对时实际只取配对行', () => {
  const charts = [{
    unit: 'usd', dates: ['2026-11-16'], series: [], baseline: null,
    coverage: {}, totals: {}, otherBaselines: 0,
  }]
  const history = {
    days: 30, minSamples: 30,
    fromDate: '2026-11-16', toDate: '2026-12-15',
    totals: { rows: 5, priced: 5, actual: { usd: 500_000 } },
    baselines: [{
      key: 'candidate:ds-flash', provider: 'cc', model: 'm', candidateId: 'ds-flash',
      rows: 5, paired: 2, comparable: true, sampleSufficient: false,
      actual: { usd: 500_000 }, pairedActual: { usd: 200_000 }, shadow: { usd: 300_000 },
      savings: { usd: { actual: 200_000, shadow: 300_000, savingRatio: 1 / 3, rows: 2 } },
    }],
    byDay: [], byCandidate: {},
    charts,
  }
  const data = buildPanelData({ clock: { now: NOW }, history })
  const hist = group(data, 'history')
  assert.deepEqual(hist.charts, charts)
  const text = groupText(data, 'history')
  assert.match(text, /样本=5 行 · 可配对 2 行（阈值 30，按基准组判断）/)
  assert.match(text, /基准 ds-flash=实际 \$0\.200000（可配对 2 行，共 5 行）· 基准 \$0\.300000 · 省 —（样本不足）/)
})

test('有价表时报告 provider / 规则 / 模型数', () => {
  const data = buildPanelData({
    clock: { now: NOW },
    snapshots: [
      { provider: 'a', rules: [{ when: { model: ['m1'] } }, { when: { model: ['m2'] } }] },
      { provider: 'b', rules: [{ when: { model: ['m2'] } }] },
    ],
  })
  assert.match(row(data, 'diagnostics', '价表').value, /2 个服务商 \/ 3 条规则 \/ 2 个模型/)
})

test('只读模式与接管模式文案不同', () => {
  const off = buildPanelData({ clock: { now: NOW }, policy: { enabled: false } })
  assert.match(row(off, 'diagnostics', '模式').value, /只读/)
  assert.equal(off.strategy.mode, 'off')
  const on = buildPanelData({ clock: { now: NOW }, policy: { enabled: true } })
  assert.match(row(on, 'diagnostics', '模式').value, /接管路由/)
  assert.equal(on.strategy.mode, 'auto')
})

test('strategy.candidatePrices：只取候选目录路线的基础档单价（缺价不写 0，高档不当基础价）', () => {
  const data = buildPanelData({
    clock: { now: NOW },
    candidates: {
      'ds-flash': { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      'tier-only': { provider: 'opencode-go', model: 'tiered-model' },
      'no-price': { provider: 'opencode-go', model: 'unpriced-model' },
    },
    snapshots: [{
      provider: 'opencode-go',
      unit: 'per-token',
      rules: [
        // 高档规则排在基础档前：既不采用为候选单价，也不能挡住后面的基础档。
        { when: { model: ['deepseek-v4.1-flash'], promptTokensAtLeast: 200_000 }, rates: { tokens: { input: 1.5, output: 4.5 } } },
        { when: { model: ['deepseek-v4.1-flash'] }, rates: { tokens: { input: 0.27, output: 1.1 } } },
        // 只有分段档、没有基础档：不把高档价冒充基础价。
        { when: { model: ['tiered-model'], promptTokensAtLeast: 100_000 }, rates: { tokens: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 } } },
        // 基础档但缺 input/output：保留 null（缺价 ≠ 免费）。
        { when: { model: ['unpriced-model'] }, rates: { tokens: {} } },
        // 候选目录之外的模型不进面板。
        { when: { model: ['other/model'] }, rates: { tokens: { input: 0.05, output: 0.2 } } },
      ],
    }],
  })
  assert.deepEqual(data.strategy.candidatePrices, {
    'ds-flash': { unit: 'per-token', input: 0.27, output: 1.1, cacheRead: null, cacheWrite: null },
    'no-price': { unit: 'per-token', input: null, output: null, cacheRead: null, cacheWrite: null },
  })
})

/* ── 时段（R-1）────────────────────────────────────────── */

// 2026-12-02 10:00Z = 上海周三 18:00，落在 22:00–08:00 之外 → peak。
// 2026-12-02 15:00Z = 上海周三 23:00，落在窗口内 → offPeak。
const SHANGHAI = {
  tz: 'Asia/Shanghai',
  offPeak: [
    { days: ['SU', 'MO', 'TU', 'WE', 'TH', 'FR'], from: '22:00', to: '08:00' },
    { days: ['SA', 'SU'], allDay: true },
  ],
}

test('面板报出当前时段：窗口外峰段、窗口内谷段', () => {
  const at = (iso) => buildPanelData({ clock: { now: Date.parse(iso) }, windows: SHANGHAI })
  assert.equal(at('2026-12-02T10:00:00Z').strategy.window.key, 'peak')
  assert.equal(at('2026-12-02T10:00:00Z').strategy.window.label, '峰段')
  assert.equal(at('2026-12-02T15:00:00Z').strategy.window.label, '谷段')
})

test('未配 windows 时显式说明「无低谷时段」，不让人误以为配好了', () => {
  const data = buildPanelData({ clock: { now: NOW } })
  assert.equal(data.strategy.window.label, '峰段')
  assert.match(data.strategy.window.describe, /未配置窗口，无低谷时段/)
})

test('窗口配置非法时同时报出错误码（判定已降级为峰段）', () => {
  const data = buildPanelData({
    clock: { now: NOW },
    windows: { tz: 'Asia/Shanghai', offPeak: [{ days: [], from: '22:00', to: '08:00' }] },
  })
  assert.match(data.strategy.window.describe, /峰段（窗口配置非法：window\[0\]:empty-days/)
})

test('offPeak 为空数组时单独说明，与「未配置」区分开', () => {
  const data = buildPanelData({ clock: { now: NOW }, windows: { tz: 'UTC', offPeak: [] } })
  assert.match(data.strategy.window.describe, /峰段（未配置低谷时段）/)
})

test('账本行带覆盖率', () => {
  const data = buildPanelData({
    clock: { now: NOW },
    ledger: { rows: 10, priced: 8, unpriced: 2, totalMicro: 18_300 },
  })
  assert.match(row(data, 'ledger', '今日行数').value, /^10（可计价 8，覆盖 80\.0%）$/)
  assert.equal(row(data, 'ledger', '今日金额').value, '$0.018300')
  assert.match(row(data, 'ledger', '未计价').value, /^2 行/)
  assert.equal(data.today.unpriced, 2)
})

test('零行时不说覆盖率，避免 0/0', () => {
  const data = buildPanelData({ clock: { now: NOW }, ledger: { rows: 0 } })
  assert.doesNotMatch(groupText(data, 'ledger'), /覆盖/)
  assert.equal(data.today.rows, 0)
})

/* ── 行级缺口（AC-DATA-13）────────────────────────────── */

test('有缺口时报出次数、丢的行数与最近一次的类型', () => {
  const data = buildPanelData({
    clock: { now: NOW },
    ledger: {
      rows: 10,
      gaps: 2,
      lostCount: 3,
      lastGap: { kind: 'queue-overflow', window: { from: '2026-12-02T10:00:00.000Z', to: '2026-12-02T10:00:00.000Z' } },
    },
  })
  assert.equal(
    row(data, 'ledger', '缺口').value,
    '2 次 / 丢 3 行（最近一次 queue-overflow，2026-12-02T10:00 起）',
  )
})

test('没有缺口时不出现缺口行（不虚报 0）', () => {
  const data = buildPanelData({ clock: { now: NOW }, ledger: { rows: 5, gaps: 0, lostCount: 0 } })
  assert.equal(row(data, 'ledger', '缺口'), null)
  assert.doesNotMatch(groupText(data, 'ledger'), /缺口/)
})

test('池状态与到期日进诊断', () => {
  const data = buildPanelData({
    clock: { now: NOW },
    accounts: [{ id: 'commandcode', pools: [
      { id: 'cc-sub', periodEnd: '2026-12-15T00:00:00Z' },
      { id: 'cc-api' },
    ] }],
  })
  const text = groupText(data, 'diagnostics')
  assert.match(text, /commandcode=2 个池/)
  assert.match(text, /cc-sub=可用 到期 2026-12-15/)
  assert.match(text, /cc-api=可用 无到期日/)
})

test('队列积压进诊断', () => {
  const data = buildPanelData({ clock: { now: NOW }, queue: { pending: 3, written: 100, dropped: 1 } })
  assert.equal(row(data, 'diagnostics', '队列').value, '3 待写 / 已写 100 / 丢弃 1')
})

test('时间按给定时区渲染', () => {
  const utc = buildPanelData({ clock: { now: NOW, timeZone: 'UTC' } })
  const sh = buildPanelData({ clock: { now: NOW, timeZone: 'Asia/Shanghai' } })
  assert.match(row(utc, 'diagnostics', '本地时间').value, /2026-12-02 10:00/)
  assert.match(row(sh, 'diagnostics', '本地时间').value, /2026-12-02 18:00/)
})

/* ── 命令注册与分发 ───────────────────────────────────── */

function fakeCtx() {
  const defs = []
  return {
    commands: { register: (d) => { defs.push(d); return () => {} } },
    defs,
  }
}

test('注册单个 cost 命令', () => {
  const ctx = fakeCtx()
  registerCommands(ctx, {})
  assert.deepEqual(ctx.defs.map((d) => d.name), ['ledger'])
  assert.equal(typeof ctx.defs[0].handler, 'function')
})

test('无 commands 服务时返回空数组，不抛错', () => {
  assert.deepEqual(registerCommands({}, {}), [])
  assert.deepEqual(registerCommands(null, {}), [])
})

test('无参走摘要；--json 走面板结构化数据；status 子命令已移除', async () => {
  const ctx = fakeCtx()
  const seen = []
  registerCommands(ctx, {
    getPanelData: ({ locale: loc }) => { seen.push(loc); return { contract: 'dcl-panel/2', locale: loc } },
    getSummary: () => 'SUMMARY',
  })
  assert.deepEqual(await ctx.defs[0].handler({ rawInput: '' }), { kind: 'success', text: 'SUMMARY' })
  const json = await ctx.defs[0].handler({ rawInput: '--json' })
  assert.equal(json.kind, 'success')
  assert.deepEqual(JSON.parse(json.text), { contract: 'dcl-panel/2', locale: 'zh' })
  const localized = await ctx.defs[0].handler({ rawInput: '--json --locale=en' })
  assert.equal(JSON.parse(localized.text).locale, 'en', 'locale 透传给 getPanelData')
  assert.equal(seen.at(-1), 'en')
  const status = await ctx.defs[0].handler({ rawInput: 'status' })
  assert.equal(status.kind, 'error')
  assert.match(status.text, /未知子命令「status」/)
})

test('摘要给出花费、两个时段与异常，并指向面板', () => {
  const text = renderSummary({
    ledger: {
      rows: 6, totalMicro: 450000, unpriced: 2, gaps: 0,
      costByWindow: { offPeak: { usd: { actual: 150000, shadow: 150000, rows: 4 } }, peak: { usd: { actual: 300000, shadow: 100000, rows: 2 } } },
    },
    seams: { missing: [] },
  })
  assert.match(text, /今日 \$0\.450000（6 行）/)
  assert.match(text, /谷段 4 行 · 峰段 2 行/)
  assert.match(text, /2 行未计价/)
  assert.match(text, /设置 → 成本账本/)
  assert.doesNotMatch(text, /\/ledger status/)
})

test('摘要里时段没数据时写「暂无」，不省略', () => {
  const text = renderSummary({ ledger: { rows: 0, totalMicro: 0, costByWindow: {} }, seams: { missing: [] } })
  assert.match(text, /谷段 暂无 · 峰段 暂无/)
  assert.match(text, /无异常/)
})

test('refresh 子命令转发到回调', async () => {
  const ctx = fakeCtx()
  registerCommands(ctx, { refresh: () => ({ ok: true, text: '已加载 42 个 provider' }) })
  const r = await ctx.defs[0].handler({ rawInput: 'refresh commandcode' })
  assert.equal(r.kind, 'success')
  assert.match(r.text, /42 个 provider/)
})

test('refresh 失败返回 error 而非 success', async () => {
  const ctx = fakeCtx()
  registerCommands(ctx, { refresh: () => ({ ok: false, detail: '目录不可读' }) })
  const r = await ctx.defs[0].handler({ rawInput: 'refresh' })
  assert.equal(r.kind, 'error')
  assert.match(r.text, /目录不可读/)
})

test('unknown 子命令提示可用列表与摘要提示', async () => {
  const ctx = fakeCtx()
  registerCommands(ctx, {})
  const r = await ctx.defs[0].handler({ rawInput: 'nope' })
  assert.equal(r.kind, 'error')
  assert.match(r.text, /未知子命令「nope」/)
  assert.match(r.text, /refresh、audit、export、backfill/)
  assert.match(r.text, /直接 \/ledger 看摘要/)
})

test('export 子命令把 args 与 --reveal 开关一起传下去', async () => {
  const defs = []
  const ctx = { commands: { register: (d) => { defs.push(d); return () => {} } } }
  let seen
  registerCommands(ctx, {
    export: async (arg) => { seen = arg; return { ok: true, text: '已导出' } },
  })

  await defs[0].handler({ rawInput: 'export' })
  assert.deepEqual(seen.args, [])
  assert.equal(seen.revealSessionId, false, '默认不 reveal（T-6）')

  await defs[0].handler({ rawInput: 'export 2026-12-01 2026-12-02' })
  assert.deepEqual(seen.args, ['2026-12-01', '2026-12-02'])
  assert.equal(seen.revealSessionId, false)

  await defs[0].handler({ rawInput: 'export 2026-12-01 2026-12-02 --reveal' })
  assert.equal(seen.revealSessionId, true, '只有显式开关才输出完整 id')
})

test('export 失败时返回 error 而不是 success', async () => {
  const defs = []
  const ctx = { commands: { register: (d) => { defs.push(d); return () => {} } } }
  registerCommands(ctx, { export: async () => ({ ok: false, detail: '账本未打开' }) })
  const r = await defs[0].handler({ rawInput: 'export' })
  assert.equal(r.kind, 'error')
  assert.match(r.text, /账本未打开/)
})

test('audit 无记录时给明确文案', async () => {
  const ctx = fakeCtx()
  registerCommands(ctx, { audit: () => [] })
  const r = await ctx.defs[0].handler({ rawInput: 'audit' })
  assert.equal(r.kind, 'success')
  assert.match(r.text, /暂无审计记录/)
})

/* ── 指针状态（AC-FUNC-08）────────────────────────────── */

test('有 stale 指针时诊断报出 provider 与错误码', () => {
  const data = buildPanelData({
    clock: { now: NOW },
    snapshots: [{ provider: 'p', rules: [{ when: { model: ['m'] } }] }],
    pointers: [
      { provider: 'p', latestId: 'v3', fetchedAt: '2026-11-01T00:00:00Z', stale: { at: '2026-12-02T00:00:00Z', reason: '401', code: 'SCRAPE_HTTP_ERROR' } },
    ],
  })
  assert.match(row(data, 'diagnostics', '过期').value, /p（SCRAPE_HTTP_ERROR）/)
})

test('无 stale 时不出现「过期」行（不虚报）', () => {
  const data = buildPanelData({
    clock: { now: NOW },
    snapshots: [{ provider: 'p', rules: [{ when: { model: ['m'] } }] }],
    pointers: [{ provider: 'p', latestId: 'v3', fetchedAt: '2026-11-01T00:00:00Z' }],
  })
  assert.equal(row(data, 'diagnostics', '过期'), null)
  assert.doesNotMatch(groupText(data, 'diagnostics'), /过期/)
})
