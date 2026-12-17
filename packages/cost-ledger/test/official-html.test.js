import test from 'node:test'
import assert from 'node:assert/strict'

import {
  parsePriceCell, parseTables, extractPricedRows, extractPricingFromHtml,
  modelIdOf, peakInfoOf,
} from '../src/pricing/official-html.js'

/* 固件按官网真实结构手写：表头带排序图标、单元格带脚注与删除线。
   这些不是凭空构造的边角，每一种都在真实页面上出现过。 */

const table = (headers, rows) => `<table><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr>${
  rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`

test('parsePriceCell: 基本美元价', () => {
  assert.equal(parsePriceCell('$0.15'), 0.15)
  assert.equal(parsePriceCell('$1,234.50'), 1234.5)
})

test('parsePriceCell: 脚注后缀被剥离', () => {
  // 官网对需要脚注的价格写 `$0.15+1`。
  assert.equal(parsePriceCell('$0.15+1'), 0.15)
  assert.equal(parsePriceCell('$2.00+2'), 2)
})

test('parsePriceCell: 删除线取现价而非原价', () => {
  // 官网：`~~$0.60~~$0.30` 表示打折后 $0.30。
  assert.equal(parsePriceCell('~~$0.60~~$0.30'), 0.3)
})

test('parsePriceCell: Free 是 0，破折号是 null', () => {
  assert.equal(parsePriceCell('Free'), 0)
  assert.equal(parsePriceCell('—'), null, '破折号表示「该维度不存在」，不是 0')
  assert.equal(parsePriceCell('-'), null)
  assert.equal(parsePriceCell(''), null)
})

test('parseTables: 表头带排序图标仍能切出单元格', () => {
  const { tables } = parseTables(table(['Model↕', 'Input↕'], [['A', '$1']]))
  assert.deepEqual(tables[0].headers, ['Model↕', 'Input↕'])
  assert.deepEqual(tables[0].rows, [['A', '$1']])
})

test('parseTables: 列数不齐的行被丢弃并计数', () => {
  const html = '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td></tr><tr><td>2</td><td>3</td></tr></table>'
  const { tables, dropped } = parseTables(html)
  assert.equal(dropped, 1, '缺列的行必须丢弃而不是错位填充')
  assert.deepEqual(tables[0].rows, [['2', '3']])
})

test('extractPricedRows: 排序图标不影响列识别', () => {
  // 实测反例：不清洗 `↕` 会让 78 行的主价目表整张被跳过，只抓到 45 行的 credits 表。
  const rows = extractPricedRows({
    headers: ['Model↕', 'Context↕', 'Input↕', 'Output↕', 'Cache read↕', 'Cache write↕', 'Caps'],
    rows: [['Ergo 1.0', '1M', '$1.00', '$3.00', '$0.03', '$1.25', '']],
  })
  assert.deepEqual(rows, [
    { model: 'Ergo 1.0', rates: { input: 1, output: 3, cacheRead: 0.03, cacheWrite: 1.25 } },
  ])
})

test('extractPricedRows: `cache read` 不会被 `read` 之类宽泛词误配', () => {
  const rows = extractPricedRows({
    headers: ['Model', 'Input', 'Output', 'Cache read'],
    rows: [['M', '$1', '$2', '$0.1']],
  })
  assert.equal(rows[0].rates.cacheRead, 0.1)
})

test('extractPricedRows: 无 Model/Input/Output 的表返回空', () => {
  assert.deepEqual(extractPricedRows({ headers: ['Name', 'Qty'], rows: [['a', '1']] }), [])
})

test('extractPricingFromHtml: 多张价目表时取行数最多的', () => {
  // 真实页面就是这个形状：完整目录 78 行，credits 子集 45 行，单模型示例 2 行。
  // 注意 credits 表**也带** cache 列，所以「有缓存列」不能用来选表。
  const html = table(
    ['Model', 'Input', 'Output', 'Cache read', 'Cache write'],
    [['A', '$1', '$2', '$0.1', '$0.2']],
  ) + table(
    ['Model', 'Input', 'Output', 'Cache Read', 'Cache Write', 'Monthly credits'],
    [['A', '$1', '$2', '$0.1', '$0.2', '$20'], ['B', '$1', '$2', '$0.1', '$0.2', '$20'],
      ['C', '$1', '$2', '$0.1', '$0.2', '$20']],
  )

  const r = extractPricingFromHtml(html)
  assert.equal(r.ok, true)
  assert.equal(r.hasCacheColumns, true)
  assert.deepEqual(r.rows.map((x) => x.model), ['A', 'B', 'C'], '应选完整目录而非 credits 子集')
})

test('extractPricingFromHtml: 用量估算表不参与选表', () => {
  // `Model / Requests / 5 hours / …` 没有 Input/Output 列，不该被当成价目表。
  const html = table(
    ['Model', 'Requests / 5 hours', 'Requests / week'],
    [['A', '1', '2'], ['B', '3', '4'], ['C', '5', '6']],
  ) + table(['Model', 'Input', 'Output'], [['A', '$1', '$2']])

  const r = extractPricingFromHtml(html)
  assert.equal(r.ok, true)
  assert.deepEqual(r.rows.map((x) => x.model), ['A'], '应选价目表而非更长的估算表')
})

test('extractPricingFromHtml: 没有表格时明确报错', () => {
  const r = extractPricingFromHtml('<div>no tables</div>')
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_NO_TABLE')
})

test('modelIdOf: 展示名转账本 ID', () => {
  assert.equal(modelIdOf('DeepSeek V4.1 Flash (latest)'), 'deepseek-v4.1-flash')
  assert.equal(modelIdOf('DeepSeek V4.1 Flash (latest)', 'deepseek'), 'deepseek/deepseek-v4.1-flash')
})

test('modelIdOf: 截掉单元格里的计价说明', () => {
  // 真实单元格：模型名后面直接跟着 `Off-peak shown ... peak $0.30 / $1.20 ...`
  const cell = 'DeepSeek V4.1 Flash (latest)Off-peak shown (17h/day) · peak $0.30 / $1.20 01–04 & 06–10 UTC, Mon–Fri'
  assert.equal(modelIdOf(cell, 'deepseek'), 'deepseek/deepseek-v4.1-flash')
})

test('peakInfoOf: 抽出高峰价与时段', () => {
  const info = peakInfoOf('x · peak $0.30 / $1.20 01–04 & 06–10 UTC, Mon–Fri')
  assert.equal(info.peakInput, 0.3)
  assert.equal(info.peakOutput, 1.2)
  assert.deepEqual(info.windows, [
    { days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '01:00', to: '04:00' },
    { days: ['MO', 'TU', 'WE', 'TH', 'FR'], from: '06:00', to: '10:00' },
  ])
})

test('peakInfoOf: 没有高峰说明时返回 null', () => {
  assert.equal(peakInfoOf('GLM-5.3'), null)
})
