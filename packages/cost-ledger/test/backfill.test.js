/**
 * AC-DATA-10：回填幂等、可重复跑，报告数字与实际一致（04-DATA §7）。
 *
 * 三条判据各对应一组测试：
 *   1. **幂等**：跑两遍不产生重复行；
 *   2. **可重复跑**：第二遍把全部行报成「已存在跳过」；
 *   3. **报告数字与实际一致**：分类不重不漏、`added` 等于实际写入数。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toBackfillRow, runBackfill, singleFlight } from '../src/ledger/backfill.js'
import { LedgerEntry } from '../src/domain/specs.js'

const SID = 'sess-hist-1'

// `usage: null` 表示「这条消息确实没有 usage」；不传则用默认值。
const msg = (seq, opts = {}) => {
  const usage = 'usage' in opts ? opts.usage : { inputTokens: 100, outputTokens: 20 }
  return ({
  seq,
  time: Date.parse('2026-11-30T10:00:00Z') + seq * 1000,
  type: 'assistant/message',
  data: {
    turn: 1,
    step: 1,
    message: {
      content: opts.content ?? [{ type: 'text', text: 'ok' }],
      source: { provider: 'anthropic', model: 'claude-haiku-4-5' },
    },
    stream: [],
    ...(usage == null ? {} : { usage }),
    ...(opts.interrupted === undefined ? {} : { interrupted: opts.interrupted }),
  },
  })
}

/* ── 单行转换 ─────────────────────────────────────────── */

test('回填行标 source=backfill，role/lane 为 unknown 并标 inferred', () => {
  const r = toBackfillRow(msg(1), { header: { id: SID } })
  assert.equal(r.ok, true)
  assert.equal(r.row.source, 'backfill')
  assert.equal(r.row.role, 'unknown')
  assert.equal(r.row.lane, 'unknown')
  assert.equal(r.row.poolState, null)
  assert.equal(r.row.provenance.role.from, 'inferred')
  assert.equal(r.row.provenance.lane.from, 'inferred')
})

test('回填行通过 LedgerEntry schema（含 inferred 的 provenance）', () => {
  const { row } = toBackfillRow(msg(1), { header: { id: SID } })
  const entry = {
    ...row,
    ts: row.ts,
    localDate: '2026-11-30',
    route: { provider: row.provider, model: row.model },
    accountId: null,
    poolId: null,
    poolState: null,
    pricing: null,
    cost: null,
    shadowCost: null,
  }
  assert.doesNotThrow(() => LedgerEntry.parse(entry))
})

test('缺 usage 的历史消息返回 no-usage，不编造估算', () => {
  const r = toBackfillRow(msg(1, { usage: null }), { header: { id: SID } })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no-usage')
})

/* ── 幂等与可重复跑 ───────────────────────────────────── */

/** 一个最小的假账本：按 (sessionId, seq) 去重。 */
function fakeLedger() {
  const rows = new Map()
  return {
    write: async (batch) => {
      let written = 0
      let skipped = 0
      for (const r of batch) {
        const key = `${r.sessionId}:${r.seq}`
        if (rows.has(key)) { skipped += 1; continue }
        rows.set(key, r)
        written += 1
      }
      return { written, skipped }
    },
    keys: () => [...rows.keys()],
    get size() { return rows.size },
    all: () => [...rows.values()],
  }
}

const history = { [SID]: [msg(1), msg(2), msg(3)] }

const runOnce = (ledger, opts = {}) => runBackfill({
  sessions: [SID],
  readSession: async (id) => history[id] ?? [],
  write: ledger.write,
  existingKeys: ledger.keys,
  ...opts,
})

test('第一次跑写入全部行', async () => {
  const ledger = fakeLedger()
  const r = await runOnce(ledger)
  assert.equal(r.added, 3)
  assert.equal(r.written, 3)
  assert.equal(ledger.size, 3)
  assert.equal(r.skippedExisting, 0)
})

test('第二次跑不产生重复：全部报成已存在跳过', async () => {
  const ledger = fakeLedger()
  await runOnce(ledger)
  const r2 = await runOnce(ledger)
  assert.equal(r2.added, 0)
  assert.equal(r2.written, 0)
  assert.equal(r2.skippedExisting, 3)
  assert.equal(ledger.size, 3, '行数不变')
})

test('第三遍仍幂等（不是只对第二遍特殊）', async () => {
  const ledger = fakeLedger()
  await runOnce(ledger)
  await runOnce(ledger)
  const r3 = await runOnce(ledger)
  assert.equal(ledger.size, 3)
  assert.equal(r3.added, 0)
})

test('部分已存在时只补缺失的那些', async () => {
  const ledger = fakeLedger()
  await ledger.write([{ sessionId: SID, seq: 2 }])
  const r = await runOnce(ledger)
  assert.equal(r.added, 2, 'seq 2 已存在')
  assert.equal(r.skippedExisting, 1)
  assert.equal(ledger.size, 3)
})

/* ── 报告数字与实际一致 ───────────────────────────────── */

test('报告自洽：每条消息恰好落到一个分类', async () => {
  const ledger = fakeLedger()
  const r = await runOnce(ledger)
  assert.equal(r.consistent, true)
  assert.equal(
    r.added + r.skippedExisting + r.skippedOther + r.unattributable,
    r.messages,
    '不重不漏',
  )
  assert.equal(r.written, r.added)
})

test('无法归因的消息计入 unattributable，不静默丢', async () => {
  const ledger = fakeLedger()
  const mixed = {
    [SID]: [
      msg(1),
      msg(2, { usage: null }),                                   // 缺 usage
      { ...msg(3), data: { ...msg(3).data, message: { content: [] } } }, // 缺 provider/model
    ],
  }
  const r = await runBackfill({
    sessions: [SID],
    readSession: async () => mixed[SID],
    write: ledger.write,
    existingKeys: ledger.keys,
  })
  assert.equal(r.unattributable, 1)
  assert.equal(r.skipReasons['no-usage'], 1)
  assert.equal(r.consistent, true)
  assert.equal(r.added + r.skippedExisting + r.skippedOther + r.unattributable, r.messages)
})

test('非 assistant/message 事件不计入 messages', async () => {
  const ledger = fakeLedger()
  const events = [msg(1), { seq: 2, type: 'turn/end', data: {} }, { seq: 3, type: 'assistant/attempt', data: {} }]
  const r = await runBackfill({
    sessions: [SID],
    readSession: async () => events,
    write: ledger.write,
    existingKeys: ledger.keys,
  })
  assert.equal(r.messages, 1)
  assert.equal(r.events, 3)
  assert.equal(r.added, 1)
})

/* ── 错误与边界 ───────────────────────────────────────── */

test('单个会话读失败不中断整次回填', async () => {
  const ledger = fakeLedger()
  const r = await runBackfill({
    sessions: ['bad', SID],
    readSession: async (id) => {
      if (id === 'bad') throw new Error('disk error')
      return history[SID]
    },
    write: ledger.write,
    existingKeys: ledger.keys,
  })
  assert.equal(r.errors.length, 1)
  assert.match(r.errors[0].error, /disk error/)
  assert.equal(r.added, 3, '另一个会话照常回填')
})

test('空会话列表时报告全零且自洽', async () => {
  const ledger = fakeLedger()
  const r = await runBackfill({ sessions: [], readSession: async () => [], write: ledger.write })
  assert.equal(r.sessions, 0)
  assert.equal(r.added, 0)
  assert.equal(r.consistent, true)
})

test('批量写入按 batchSize 分批', async () => {
  const ledger = fakeLedger()
  const events = Array.from({ length: 7 }, (_, i) => msg(i + 1))
  let calls = 0
  const r = await runBackfill({
    sessions: [SID],
    readSession: async () => events,
    write: async (batch) => { calls += 1; return ledger.write(batch) },
    existingKeys: ledger.keys,
    batchSize: 3,
  })
  assert.equal(r.added, 7)
  assert.equal(calls, 3, '3+3+1')
})

test('enrich 会把行补上 pricing/ledger', async () => {
  const ledger = fakeLedger()
  await runBackfill({
    sessions: [SID],
    readSession: async () => [msg(1)],
    write: ledger.write,
    existingKeys: ledger.keys,
    enrich: (row) => ({ ...row, pricing: { snapshotRef: null, ruleId: 'r', rates: null, modifiers: [], effective: null }, cost: { unit: 'usd', micro: 5 } }),
  })
  const [row] = ledger.all()
  assert.equal(row.cost.micro, 5)
  assert.equal(row.pricing.ruleId, 'r')
})

test('listSessions 可代替显式列表', async () => {
  const ledger = fakeLedger()
  const r = await runBackfill({
    listSessions: async () => [SID],
    readSession: async () => history[SID],
    write: ledger.write,
    existingKeys: ledger.keys,
  })
  assert.equal(r.sessions, 1)
  assert.equal(r.added, 3)
})

/* ── 单飞 ─────────────────────────────────────────────── */

test('并发触发复用同一个 run', async () => {
  let runs = 0
  const fn = singleFlight(async () => {
    runs += 1
    await new Promise((r) => setTimeout(r, 10))
    return runs
  })
  const [a, b, c] = await Promise.all([fn(), fn(), fn()])
  assert.equal(runs, 1, '只真正跑了一次')
  assert.equal(a, 1)
  assert.equal(b, 1)
  assert.equal(c, 1)
})

test('单飞结束后可以再跑一次', async () => {
  let runs = 0
  const fn = singleFlight(async () => { runs += 1; return runs })
  assert.equal(await fn(), 1)
  assert.equal(await fn(), 2, '前一次完成后不阻塞下一次')
})

test('单飞里抛错不卡住后续调用', async () => {
  let runs = 0
  const fn = singleFlight(async () => {
    runs += 1
    if (runs === 1) throw new Error('boom')
    return runs
  })
  await assert.rejects(fn(), /boom/)
  assert.equal(await fn(), 2)
})
