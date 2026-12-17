/**
 * 上下文占用的**展示**（不参与任何判定）。
 *
 * 这个模块存在的意义就是「只报告、不判定」——所以测试的重点也是
 * 这条边界：无论占用多高，都不该产生任何「该不该切换/压缩」的结论。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { occupancyOf, renderOccupancy } from '../src/domain/context-occupancy.js'
import { buildPanelData, PANEL_CONTRACT } from '../src/plugin/commands.js'
import { apply } from '../src/index.js'

test('occupancyOf：正常算出百分比', () => {
  const o = occupancyOf({ tokens: 250_000, contextWindow: 1_000_000 })
  assert.equal(o.known, true)
  assert.equal(o.ratio, 0.25)
})

test('occupancyOf：容量未声明时 known 为 false，但仍给出 tokens', () => {
  const o = occupancyOf({ tokens: 50_000, contextWindow: null })
  assert.equal(o.known, false)
  assert.equal(o.ratio, null)
  assert.equal(o.tokens, 50_000, 'token 数本身仍然是事实，要能显示')
})

test('occupancyOf：没有用量数据时 tokens 为 null', () => {
  const o = occupancyOf({ tokens: null, contextWindow: 1_000_000 })
  assert.equal(o.known, false)
  assert.equal(o.tokens, null)
})

test('occupancyOf：即使 100% 也不产生任何判定结论', () => {
  const o = occupancyOf({ tokens: 1_000_000, contextWindow: 1_000_000 })
  assert.equal(o.ratio, 1)
  // 关键：返回对象里**没有** allowed / suggestNewSession 这类字段。
  // 加进来就意味着插件又在设阈值，而那是宿主的职责。
  assert.equal('allowed' in o, false)
  assert.equal('suggestNewSession' in o, false)
})

test('renderOccupancy：带百分比的一行', () => {
  const line = renderOccupancy(occupancyOf({ tokens: 250_000, contextWindow: 1_000_000 }))
  assert.match(line, /250K/)
  assert.match(line, /1\.0M/)
  assert.match(line, /25%/)
})

test('renderOccupancy：容量未声明时明说', () => {
  const line = renderOccupancy(occupancyOf({ tokens: 50_000, contextWindow: null }))
  assert.match(line, /容量未声明/)
  assert.equal(/%/.test(line), false, '不能假装知道百分比')
})

test('renderOccupancy：无数据时的措辞', () => {
  const line = renderOccupancy(occupancyOf({ tokens: null, contextWindow: null }))
  assert.match(line, /无数据/)
})

test('renderOccupancy：不出现「建议」「应该」这类干预性措辞', () => {
  // 这条是给未来的自己看的：一旦想让这里「顺手提醒用户新开窗口」，
  // 就先想清楚为什么宿主的 compaction 不够用。
  for (const tokens of [1000, 500_000, 999_000]) {
    const line = renderOccupancy(occupancyOf({ tokens, contextWindow: 1_000_000 }))
    assert.equal(/建议|应该|推荐/.test(line), false, `不应出现干预性措辞：${line}`)
  }
})

test('面板：occupancy 为 null 时诊断里不出现上下文行', () => {
  const data = buildPanelData({})
  const diag = data.details.find((g) => g.id === 'diagnostics')
  assert.equal(diag.rows.some((r) => r.key === '上下文'), false)
})

test('面板：上下文占用在折叠的诊断组，不占首屏', () => {
  const data = buildPanelData({
    occupancy: occupancyOf({ tokens: 250_000, contextWindow: 1_000_000 }),
    seams: { missing: [] },
  })
  const diag = data.details.find((g) => g.id === 'diagnostics')
  assert.equal(diag.collapsed, true, '诊断组折叠')
  const ctxRow = diag.rows.find((r) => r.key === '上下文')
  assert.ok(ctxRow, '上下文应在诊断组里')
  assert.match(ctxRow.value, /25%/)
  assert.equal('occupancy' in data, false, '首屏数据不暴露上下文占用')
})

test('面板：首屏数据是结构化摘要，详情分组包含策略/时段/账本/诊断', () => {
  const data = buildPanelData({
    ledger: { rows: 3, priced: 3, totalMicro: 1_500_000 },
    todaySwitches: 2,
    seams: { missing: [] },
  })
  assert.equal(data.contract, PANEL_CONTRACT)
  assert.equal(data.today.total, '$1.500000')
  assert.equal(data.today.rows, 3)
  const ids = data.details.map((g) => g.id)
  assert.deepEqual(ids, ['ledger', 'diagnostics'])
  const ledger = data.details.find((g) => g.id === 'ledger')
  assert.ok(ledger.rows.some((r) => r.key === '今日金额'))
  const diag = data.details.find((g) => g.id === 'diagnostics')
  assert.ok(diag.rows.some((r) => r.key === '模式'))
})

// ── tokenMeter 接线：不能直接读 ctx.tokenMeter ──
//
// Cordis 在属性访问阶段抛 `cannot get property "tokenMeter" without inject`，
// 可选链 `?.` 吞不掉 getter 异常。之前这里套了 try/catch，异常被静默吞掉、
// 恒返回 null，界面永远显示「宿主尚未报告用量」——实测确认过。

test('apply 不直接读 ctx.tokenMeter（未声明 inject 时属性访问会抛）', () => {
  // 模拟真实宿主：访问 tokenMeter 抛异常，而不是返回 undefined。
  const throwingCtx = {
    on: () => () => {},
    effect: () => {},
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register: () => () => {}, list: () => [] },
    storageDomain: { open: async () => ({ table: () => ({ get: () => undefined, put: async () => {} }), close: async () => {} }) },
  }
  Object.defineProperty(throwingCtx, 'tokenMeter', {
    get() { throw new Error('cannot get property "tokenMeter" without inject') },
  })

  // apply 本身不得因属性访问而抛。
  assert.doesNotThrow(() => apply(throwingCtx, { dryRun: true, flushIntervalMs: 0 }))
})

test('宿主没有 token-meter 时上下文整行不显示，而不是显示「无数据」', () => {
  // 「无数据」会被读成「用量还没上报」，而实际可能是插件压根没接上。
  // 两种情况必须区分：接不上 → 不显示；接上了但没数 → 显示无数据。
  const data = buildPanelData({ seams: { missing: [] } })
  const diag = data.details.find((g) => g.id === 'diagnostics')
  assert.ok(!diag.rows.some((r) => r.key === '上下文'), '没接上 token-meter 时不该出现上下文行')
})

test('面板契约版本在返回对象顶层（客户端据此拒绝不认识的版本）', () => {
  const data = buildPanelData({ seams: { missing: [] } })
  assert.equal(data.contract, PANEL_CONTRACT)
  assert.equal(PANEL_CONTRACT, 'dcl-panel/2')
})
