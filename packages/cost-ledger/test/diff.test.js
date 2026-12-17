import test from 'node:test'
import assert from 'node:assert/strict'

import { diffRates, diffAgainstPrevious, formatDiff, formatDiffDetail } from '../src/pricing/diff.js'

/** 造一个快照形状的最小对象。 */
const snapshotOf = (rules) => ({ provider: 'acme', rules })

const ruleOf = (model, tokens) => ({
  id: `scraped:acme:${model}`,
  when: { model: [model] },
  rates: { tokens },
})

test('diffRates: 无变化返回空数组', () => {
  const r = diffRates({ input: 1, output: 2 }, { input: 1, output: 2 })
  assert.deepEqual(r, [])
})

test('diffRates: 浮点噪声不算变化', () => {
  // 0.1 + 0.2 的经典陷阱：这两个值数学上应相等。
  const r = diffRates({ input: 0.3 }, { input: 0.1 + 0.2 })
  assert.deepEqual(r, [], '1e-9 以下的差异应视为未变')
})

test('diffRates: 真实变化给出 before/after/ratio', () => {
  const r = diffRates({ input: 1 }, { input: 1.5 })
  assert.equal(r.length, 1)
  assert.deepEqual(r[0], { field: 'input', before: 1, after: 1.5, ratio: 1.5 })
})

test('diffRates: 0 → 非0 时 ratio 为 null（跨零点无法用比值表达）', () => {
  const r = diffRates({ cacheWrite: 0 }, { cacheWrite: 0.25 })
  assert.equal(r[0].ratio, null)
  assert.equal(r[0].before, 0)
  assert.equal(r[0].after, 0.25)
})

test('diffRates: 新增维度也算变化', () => {
  const r = diffRates({ input: 1 }, { input: 1, cacheRead: 0.1 })
  assert.equal(r.length, 1)
  assert.equal(r[0].field, 'cacheRead')
  assert.equal(r[0].before, null, '缺失的维度 before 应为 null 而不是 undefined')
})

test('diffAgainstPrevious: 无上一版时全部算新增', () => {
  const report = diffAgainstPrevious({
    provider: 'acme',
    previous: undefined,
    rules: [ruleOf('m1', { input: 1 }), ruleOf('m2', { input: 2 })],
  })
  assert.deepEqual(report.counts, { added: 2, changed: 0, same: 0, rejected: 0 })
  assert.equal(report.hasChanges, true)
})

test('diffAgainstPrevious: 四类互斥且完备', () => {
  const previous = snapshotOf([
    ruleOf('keep', { input: 1, output: 2 }),
    ruleOf('up', { input: 1, output: 2 }),
  ])
  const report = diffAgainstPrevious({
    provider: 'acme',
    previous,
    rules: [
      ruleOf('keep', { input: 1, output: 2 }),
      ruleOf('up', { input: 1, output: 3 }),
      ruleOf('newbie', { input: 5, output: 10 }),
    ],
    rejected: [{ model: 'bad', code: 'SCRAPE_INCOMPLETE', detail: '缺 cacheRead' }],
  })

  assert.deepEqual(report.same, ['keep'])
  assert.deepEqual(report.changed.map((c) => c.model), ['up'])
  assert.deepEqual(report.added.map((a) => a.model), ['newbie'])
  assert.deepEqual(report.rejected.map((r) => r.model), ['bad'])
  assert.deepEqual(report.counts, { added: 1, changed: 1, same: 1, rejected: 1 })

  // 互斥性：每个模型恰好出现在一个分类里。
  const all = [
    ...report.added.map((x) => x.model),
    ...report.changed.map((x) => x.model),
    ...report.same,
    ...report.rejected.map((x) => x.model),
  ]
  assert.equal(new Set(all).size, all.length, '同一模型不应出现在两个分类')
})

test('diffAgainstPrevious: 模型消失不算 added/changed/same', () => {
  const previous = snapshotOf([ruleOf('gone', { input: 1 }), ruleOf('stay', { input: 1 })])
  const report = diffAgainstPrevious({
    provider: 'acme',
    previous,
    rules: [ruleOf('stay', { input: 1 })],
  })
  // 上一版有、本次没有的模型不参与统计：本次结果才是「现在有什么」。
  assert.deepEqual(report.counts, { added: 0, changed: 0, same: 1, rejected: 0 })
  assert.equal(report.hasChanges, false)
})

test('diffAgainstPrevious: 只有被拒不构成 hasChanges', () => {
  const previous = snapshotOf([ruleOf('m', { input: 1 })])
  const report = diffAgainstPrevious({
    provider: 'acme',
    previous,
    rules: [ruleOf('m', { input: 1 })],
    rejected: [{ model: 'x', code: 'SCRAPE_DRIFT_TOO_LARGE', detail: '10 倍' }],
  })
  assert.equal(report.hasChanges, false, '被拒的没有采纳，不算变了')
  assert.equal(report.counts.rejected, 1)
})

test('diffAgainstPrevious: 上一版含分段规则时先到先得', () => {
  const previous = snapshotOf([
    ruleOf('m', { input: 1 }),                  // 基础档
    ruleOf('m', { input: 2 }),                  // 分段档，应被忽略
  ])
  const report = diffAgainstPrevious({
    provider: 'acme',
    previous,
    rules: [ruleOf('m', { input: 1 })],
  })
  assert.deepEqual(report.same, ['m'], '基础档相同即视为未变')
})

test('formatDiff: 无变化时明确说未变', () => {
  const report = diffAgainstPrevious({
    provider: 'acme',
    previous: snapshotOf([ruleOf('m', { input: 1 })]),
    rules: [ruleOf('m', { input: 1 })],
  })
  assert.equal(formatDiff(report), 'acme：未变 1')
})

test('formatDiffDetail: 只列有变化的模型，same 不逐条列', () => {
  const previous = snapshotOf([ruleOf('a', { input: 1 }), ruleOf('b', { input: 1 })])
  const text = formatDiffDetail(diffAgainstPrevious({
    provider: 'acme',
    previous,
    rules: [ruleOf('a', { input: 1 }), ruleOf('b', { input: 2 }), ruleOf('c', { input: 3, output: 4 })],
  }))

  assert.match(text, /新增 1 \/ 变动 1 \/ 未变 1/)
  assert.match(text, /\+ c {2}input=3 output=4/)
  assert.match(text, /~ b {2}input 1 → 2（2\.0×）/)
  assert.doesNotMatch(text, /a\b.*input/, '未变的 a 不该被列出')
})

test('formatDiffDetail: 超长时截断并说明还剩多少', () => {
  const rules = Array.from({ length: 15 }, (_, i) => ruleOf(`m${i}`, { input: i + 1 }))
  const text = formatDiffDetail(diffAgainstPrevious({ provider: 'acme', rules }), { limit: 3 })

  assert.match(text, /还有 12 个新增/)
})
