/**
 * AC-DATA-03 判据 1：usage 缺失 → 估算且写 `provenance` 与误差方向。
 *
 * 判据原文（07）：
 *   「usage 缺失 → 估算且 `provenance['usage.tokens.*'] = { from: 'estimated', bound }`」
 *
 * 重点不是「能算出个数」，而是：
 *   - 估算**不覆盖**已有 usage（写入时定稿）；
 *   - `provenance` 的形状过 schema；
 *   - 估算行被 R-6a 排除出统计（与 AC-DATA-11 的接口处）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CHARS_PER_TOKEN, HOST_CHARS_PER_TOKEN, charsPerTokenFor, estimateFromMessage,
  estimateProvenance, withEstimatedUsage,
} from '../src/plugin/estimate.js'
import { toLedgerInput } from '../src/plugin/mapping.js'
import { capabilities } from '../src/ledger/capabilities.js'
import { ValueProvenance, LedgerField } from '../src/domain/specs.js'

/* ── 字符密度分档 ─────────────────────────────────────── */

test('中文按 CJK 档估算，英文按 ASCII 档', () => {
  assert.equal(charsPerTokenFor('中'.repeat(100)), CHARS_PER_TOKEN.cjk)
  assert.equal(charsPerTokenFor('a'.repeat(100)), CHARS_PER_TOKEN.ascii)
})

test('CJK 占比超过 25% 才算中文档（阈值边界）', () => {
  // 20%：10 个汉字 + 40 个字母
  assert.equal(charsPerTokenFor('中'.repeat(10) + 'a'.repeat(40)), CHARS_PER_TOKEN.ascii)
  // 30%：15 个汉字 + 35 个字母
  assert.equal(charsPerTokenFor('中'.repeat(15) + 'a'.repeat(35)), CHARS_PER_TOKEN.cjk)
})

test('宿主常量与实测值都保留，避免有人以为用了宿主那套', () => {
  assert.equal(HOST_CHARS_PER_TOKEN, 4)
  assert.ok(CHARS_PER_TOKEN.cjk < HOST_CHARS_PER_TOKEN, '中文字符密度更低')
})

/* ── 估算 ─────────────────────────────────────────────── */

test('估算只数文本块，忽略工具调用', () => {
  const r = estimateFromMessage({
    content: [
      { type: 'text', text: 'a'.repeat(314) },
      { type: 'tool_use', input: { huge: 'x'.repeat(10_000) } },
      { type: 'text', text: 'a'.repeat(314) },
    ],
  })
  // 628 / 3.14 = 200
  assert.equal(r.output, 200, '工具调用的结构体不该被当成自然语言计数')
})

test('无文本内容时返回 null，不编造 0', () => {
  assert.equal(estimateFromMessage({ content: [] }), null)
  assert.equal(estimateFromMessage({ content: [{ type: 'tool_use', input: {} }] }), null)
  assert.equal(estimateFromMessage(null), null)
})

test('中文与英文分别按各自密度估算，不被固定常量拉平', () => {
  const cjk = estimateFromMessage({ content: [{ type: 'text', text: '中'.repeat(207) }] })
  const ascii = estimateFromMessage({ content: [{ type: 'text', text: 'a'.repeat(314) }] })
  assert.equal(cjk.output, 100, '207 / 2.07')
  assert.equal(ascii.output, 100, '314 / 3.14')
})

test('极短内容至少算 1 个 token', () => {
  assert.equal(estimateFromMessage({ content: [{ type: 'text', text: 'a' }] }).output, 1)
})

test('content 是字符串时也支持（宿主有这种形状）', () => {
  assert.equal(estimateFromMessage({ content: 'a'.repeat(314) }).output, 100)
})

/* ── provenance 形状 ──────────────────────────────────── */

test('provenance 通过 schema，字段名带 usage. 前缀', () => {
  const p = estimateProvenance(['usage.tokens.output'])
  assert.doesNotThrow(() => ValueProvenance.parse(p['usage.tokens.output']))
  assert.doesNotThrow(() => LedgerField.parse('usage.tokens.output'))
  assert.equal(p['usage.tokens.output'].from, 'estimated')
  assert.ok(p['usage.tokens.output'].bound.relative > 0)
})

test('误差方向是 both：分档估算不再单边低估', () => {
  const p = estimateProvenance()
  assert.equal(p['usage.tokens.output'].bound.direction, 'both')
})

/* ── 补行 ─────────────────────────────────────────────── */

test('从 estimateInput 补出可写入的行', () => {
  const input = {
    sessionId: 's1', seq: 7, ts: '2026-12-02T10:00:00Z',
    provider: 'p', model: 'm',
    message: { content: [{ type: 'text', text: 'a'.repeat(314) }] },
    interrupted: true,
  }
  const row = withEstimatedUsage(input)
  assert.equal(row.ok, true)
  assert.equal(row.usage.tokens.output, 100)
  assert.equal(row.usage.tokens.input, undefined, '不编造 input')
  assert.equal(row.estimated, true)
  assert.deepEqual(Object.keys(row.provenance), ['usage.tokens.output'])
})

test('estimator 可注入（宿主有 tokenMeter 时由接线方适配）', () => {
  const input = { sessionId: 's', seq: 1, ts: '2026-12-02T10:00:00Z', provider: 'p', model: 'm', message: {} }
  const row = withEstimatedUsage(input, { estimate: () => ({ input: 10, output: 20 }) })
  assert.deepEqual(row.usage.tokens, { input: 10, output: 20 })
  assert.deepEqual(Object.keys(row.provenance).sort(), ['usage.tokens.input', 'usage.tokens.output'])
})

test('无法估算时返回 null，不当成 0 行', () => {
  assert.equal(withEstimatedUsage(null), null)
  assert.equal(withEstimatedUsage({ message: { content: [] } }), null)
  assert.equal(withEstimatedUsage({ message: {} }, { estimate: () => ({ input: 0, output: 0 }) }), null)
})

/* ── 与映射层的契约 ───────────────────────────────────── */

const evt = (usage, content = [{ type: 'text', text: 'a'.repeat(314) }]) => ({
  seq: 3,
  time: Date.parse('2026-12-02T10:00:00Z'),
  type: 'assistant/message',
  data: {
    turn: 1, step: 1,
    message: { content, source: { provider: 'p', model: 'm' } },
    stream: [],
    ...(usage === undefined ? {} : { usage }),
  },
})

test('有 usage 时不走估算路径（写入时定稿）', () => {
  const mapped = toLedgerInput(evt({ inputTokens: 100, outputTokens: 20 }), { header: { id: 's' } })
  assert.equal(mapped.ok, true)
  assert.equal(mapped.usage.tokens.output, 20)
  assert.equal(mapped.estimateInput, undefined, '有 usage 就不该提供估算入口')
})

test('缺 usage 时映射层给 estimateInput，但自己仍报 no-usage', () => {
  const mapped = toLedgerInput(evt(undefined), { header: { id: 's' } })
  assert.equal(mapped.ok, false)
  assert.equal(mapped.reason, 'no-usage')
  assert.equal(mapped.estimateInput.seq, 3)
  assert.ok(mapped.estimateInput.message.content.length > 0)
})

/* ── 与 R-6a 的接口：估算行不进统计 ───────────────────── */

test('估算行被 R-6a 排除出成本统计与对账', () => {
  const row = withEstimatedUsage({
    sessionId: 's', seq: 1, ts: '2026-12-02T10:00:00Z', provider: 'p', model: 'm',
    message: { content: [{ type: 'text', text: 'a'.repeat(314) }] },
  })
  const entry = {
    sessionId: row.sessionId,
    seq: row.seq,
    ts: row.ts,
    localDate: '2026-12-02',
    role: 'execute',
    lane: 'recommended',
    route: { provider: 'p', model: 'm' },
    accountId: null,
    poolId: null,
    poolState: null,
    usage: row.usage,
    pricing: null,
    cost: { unit: 'usd', micro: 100, asUsdMicro: 100 },
    shadowCost: null,
    source: 'live',
    provenance: row.provenance,
  }
  const cap = capabilities(entry)
  assert.equal(cap.costStatistics, false, '估算行不该进 KPI 分母')
  assert.equal(cap.reconciliation, false)
  assert.equal(cap.display, true, '但仍可展示')
})
