/**
 * 抓取校验与缓存。
 *
 * 重点覆盖「静默错」：模型抽取最常见的两处失误——
 *   - 漏掉 cacheRead（定价页常写在脚注）
 *   - 把 0.15 读成 15（漏了单位换算）
 * 这两类都不会让流程报错，只会让账本算出一个看起来正常的错数。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  validateScrapedRates, checkDrift, snapshotFromScraped, buildExtractionPrompt,
} from '../src/pricing/scrape.js'
import { cacheEntryOf, shouldRefresh, cacheAsManual, mergeManual } from '../src/pricing/scrape-cache.js'

const OK = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }

/* ── 校验：四关 ───────────────────────────────────────── */

test('四价齐全时通过，且原样返回', () => {
  const r = validateScrapedRates({ model: 'm', rates: OK })
  assert.equal(r.ok, true)
  assert.deepEqual(r.rates, OK)
})

test('缺 cacheRead 被拒绝（定价页脚注最易漏）', () => {
  const { cacheRead, ...rest } = OK
  const r = validateScrapedRates({ model: 'm', rates: rest })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_INCOMPLETE')
  assert.match(r.detail, /cacheRead/)
})

test('cacheRead 为 null 与缺失等价，都拒绝', () => {
  const r = validateScrapedRates({ model: 'm', rates: { ...OK, cacheRead: null } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_INCOMPLETE')
})

test('量级超限被拒绝（0.15 读成 15 的十倍数量级错误）', () => {
  const r = validateScrapedRates({ model: 'm', rates: { ...OK, input: 30_000 } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_MAGNITUDE')
})

test('负数被拒绝', () => {
  const r = validateScrapedRates({ model: 'm', rates: { ...OK, output: -1 } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_NEGATIVE')
})

test('cacheRead > input 被拒绝——这是物理约束', () => {
  // 用 input 填 cacheRead 是最常见的错误，比「留空」更危险：留空会报缺价，
  // 用它顶替则会安静地算出 10–50 倍高估。
  const r = validateScrapedRates({ model: 'm', rates: { ...OK, cacheRead: 5 } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_CACHE_NOT_CHEAPER')
  assert.match(r.detail, /缓存不该比未缓存贵/)
})

test('cacheRead 等于 input 也是允许的（有的厂商不打折）', () => {
  const r = validateScrapedRates({ model: 'm', rates: { ...OK, cacheRead: OK.input } })
  assert.equal(r.ok, true)
})

test('非 USD 币种不做猜测，直接拒绝', () => {
  const r = validateScrapedRates({ model: 'm', rates: OK, currency: 'CNY' })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_CURRENCY_UNSUPPORTED')
})

test('完全没有 rates 被拒绝', () => {
  assert.equal(validateScrapedRates({ model: 'm' }).code, 'SCRAPE_NO_RATES')
})

/* ── 变动检查 ─────────────────────────────────────────── */

test('新模型没有基线，直接通过', () => {
  assert.deepEqual(checkDrift(OK, undefined), { ok: true })
})

test('小幅调价（2 倍内）自动采纳', () => {
  assert.equal(checkDrift({ ...OK, input: 6 }, OK).ok, true)
})

test('超过 5 倍变动要求人工确认', () => {
  const r = checkDrift({ ...OK, input: 60 }, OK)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_DRIFT_TOO_LARGE')
})

test('跨越零点变动一律转人工（比值无法衡量）', () => {
  const r = checkDrift({ ...OK, cacheWrite: 0 }, OK)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_DRIFT_ZERO')
})

/* ── 整份转换 ─────────────────────────────────────────── */

test('全部通过时生成快照，规则 id 带 provider 前缀', () => {
  const r = snapshotFromScraped(
    { provider: 'p', models: [{ model: 'a', rates: OK }, { model: 'b', rates: OK }] },
    { fetchedAt: '2026-12-02T00:00:00Z' },
  )
  assert.equal(r.ok, true)
  assert.equal(r.snapshot.provider, 'p')
  assert.equal(r.snapshot.rules.length, 2)
  assert.equal(r.snapshot.rules[0].id, 'scraped:p:a')
  assert.deepEqual(r.snapshot.rules[0].rates.tokens, OK)
})

test('有一个模型不过关就整份拒绝，不做部分采纳', () => {
  // 半份价表比没有更危险：「有价」和「缺价」在账本里看起来不同，
  // 但都算不出正确金额，而前者会让人以为已经覆盖。
  const r = snapshotFromScraped({
    provider: 'p',
    models: [{ model: 'a', rates: OK }, { model: 'b', rates: { ...OK, cacheRead: undefined } }],
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_REJECTED')
  assert.equal(r.rejected.length, 1)
  assert.equal(r.rejected[0].model, 'b')
})

test('拒绝信息里带上具体原因，便于定位页面变化', () => {
  const r = snapshotFromScraped({
    provider: 'p',
    models: [{ model: 'a', rates: { ...OK, cacheRead: 9 } }],
  })
  assert.match(r.detail, /a（SCRAPE_CACHE_NOT_CHEAPER）/)
})

test('与上一版对比时应用变动检查', () => {
  const prev = {
    rules: [{ id: 'old', when: { model: ['a'] }, rates: { tokens: OK } }],
  }
  const r = snapshotFromScraped(
    { provider: 'p', models: [{ model: 'a', rates: { ...OK, input: 300 } }] },
    { previous: prev },
  )
  assert.equal(r.ok, false)
  assert.equal(r.rejected[0].code, 'SCRAPE_DRIFT_TOO_LARGE')
})

test('缺 provider 或空模型列表被拒绝', () => {
  assert.equal(snapshotFromScraped({ models: [] }).code, 'SCRAPE_NO_PROVIDER')
  assert.equal(snapshotFromScraped({ provider: 'p', models: [] }).code, 'SCRAPE_NO_MODELS')
})

/* ── 提示词 ───────────────────────────────────────────── */

test('提示词明确要求未提及项填 null，不得猜或替代', () => {
  const p = buildExtractionPrompt({ provider: 'p', url: 'https://x', html: '<h1>价</h1>' })
  assert.match(p, /填 null，不要猜/)
  assert.match(p, /cacheRead/)
  assert.match(p, /百万 token/)
})

/* ── 缓存 ─────────────────────────────────────────────── */

test('没有缓存时要刷新', () => {
  assert.deepEqual(shouldRefresh(null).reason, 'no-cache')
})

test('未过期时不刷新', () => {
  const at = new Date('2026-12-01T00:00:00Z').toISOString()
  const now = Date.parse('2026-12-02T00:00:00Z')
  const r = shouldRefresh({ fetchedAt: at }, { now, maxAgeDays: 30 })
  assert.equal(r.refresh, false)
  assert.equal(r.ageDays, 1)
})

test('过期后刷新', () => {
  const at = new Date('2026-01-01T00:00:00Z').toISOString()
  const now = Date.parse('2026-03-01T00:00:00Z')
  assert.equal(shouldRefresh({ fetchedAt: at }, { now, maxAgeDays: 30 }).reason, 'expired')
})

test('强制刷新无视新鲜度', () => {
  const at = new Date().toISOString()
  assert.equal(shouldRefresh({ fetchedAt: at }, { force: true }).reason, 'forced')
})

test('时间戳在未来视为时钟回拨，重新拉取', () => {
  const future = new Date(Date.now() + 86_400_000).toISOString()
  assert.equal(shouldRefresh({ fetchedAt: future }).reason, 'clock-skew')
})

test('时间戳不可解析时重新拉取', () => {
  assert.equal(shouldRefresh({ fetchedAt: 'not-a-date' }).reason, 'bad-timestamp')
})

/* ── 抓取结果并入 manual ──────────────────────────────── */

test('缓存转为 manual 形状，走与手写相同的匹配路径', () => {
  const entries = [{ provider: 'p', rates: { a: OK } }]
  assert.deepEqual(cacheAsManual(entries), { providers: { p: { models: { a: OK } } } })
})

test('mergeManual：后者覆盖前者同 provider 同 model', () => {
  const merged = mergeManual(
    { providers: { p: { models: { a: { input: 1 }, b: { input: 2 } } } } },
    { providers: { p: { models: { a: { input: 9 } } } } },
  )
  assert.deepEqual(merged.providers.p.models, { a: { input: 9 }, b: { input: 2 } })
})

test('mergeManual：用户手写在后时压过抓取结果', () => {
  const scraped = { providers: { p: { models: { a: { input: 3 } } } } }
  const handwritten = { providers: { p: { models: { a: { input: 2.5 } } } } }
  assert.equal(mergeManual(scraped, handwritten).providers.p.models.a.input, 2.5)
})

test('mergeManual：跳过空源', () => {
  assert.deepEqual(mergeManual(null, undefined, {}), { providers: {} })
})

test('cacheEntryOf 保留原始摘要以便回溯', () => {
  const e = cacheEntryOf({
    provider: 'p', url: 'https://x', fetchedAt: '2026-12-02T00:00:00Z',
    modelCount: 3, rawDigest: 'sha256:abc', rates: {},
  })
  assert.equal(e.rawDigest, 'sha256:abc')
  assert.equal(e.modelCount, 3)
})

/* ── AC-FUNC-07：hash 与版本递增 ──────────────────────── */

import { hashRules } from '../src/pricing/scrape.js'
import { PriceSnapshot } from '../src/domain/specs.js'

const scraped = (input = 1) => ({
  provider: 'p',
  models: [{ model: 'm', rates: { input, output: 2, cacheRead: 0.1, cacheWrite: 1.5 }, currency: 'USD' }],
})

test('生成的快照通过 PriceSnapshot schema（此前缺 hash/source/base）', () => {
  const r = snapshotFromScraped(scraped(), { sourceUrl: 'https://example.com/pricing' })
  assert.equal(r.ok, true)
  assert.doesNotThrow(() => PriceSnapshot.parse(r.snapshot))
  assert.equal(r.snapshot.source.url, 'https://example.com/pricing')
})

test('hash 相同：不产生新版本，沿用 id 与 fetchedAt', () => {
  const a = snapshotFromScraped(scraped(), { fetchedAt: '2026-12-01T00:00:00Z' })
  const b = snapshotFromScraped(scraped(), { fetchedAt: '2026-12-02T00:00:00Z', previous: a.snapshot })

  assert.equal(b.unchanged, true)
  assert.equal(b.snapshot.id, a.snapshot.id, '版本号不变')
  assert.equal(b.snapshot.fetchedAt, a.snapshot.fetchedAt, '沿用上次抓取时间')
  assert.equal(b.hash, a.hash)
})

test('hash 不同：版本号递增', () => {
  const a = snapshotFromScraped(scraped(1), { fetchedAt: '2026-12-01T00:00:00Z' })
  const b = snapshotFromScraped(scraped(1.2), { fetchedAt: '2026-12-02T00:00:00Z', previous: a.snapshot })
  assert.equal(b.unchanged, false)
  assert.equal(b.snapshot.id, 'v2')
  assert.notEqual(b.hash, a.hash)
})

test('hash 不随抓取时间或来源 URL 变化', () => {
  const x = hashRules(snapshotFromScraped(scraped(), { fetchedAt: '2026-12-01T00:00:00Z' }).snapshot.rules)
  const y = hashRules(snapshotFromScraped(scraped(), { fetchedAt: '2027-01-01T00:00:00Z', sourceUrl: 'https://other/x' }).snapshot.rules)
  assert.equal(x, y, '只有计价内容变了才算变')
})

test('hash 不受模型顺序影响', () => {
  const rulesA = [
    { when: { model: ['a'] }, rates: { tokens: { input: 1 } } },
    { when: { model: ['b'] }, rates: { tokens: { input: 2 } } },
  ]
  const rulesB = [rulesA[1], rulesA[0]]
  assert.equal(hashRules(rulesA), hashRules(rulesB))
})

test('hash 对单价变化敏感', () => {
  assert.notEqual(
    hashRules([{ when: { model: ['a'] }, rates: { tokens: { input: 1 } } }]),
    hashRules([{ when: { model: ['a'] }, rates: { tokens: { input: 1.01 } } }]),
  )
})

/* ── AC-FUNC-07：并发刷新单飞 ─────────────────────────── */

test('单飞包装下的刷新：并发触发只执行一次', async () => {
  const { singleFlight } = await import('../src/ledger/backfill.js')
  let calls = 0
  const refresh = singleFlight(async () => {
    calls += 1
    await new Promise((r) => setTimeout(r, 20))
    return { ok: true, calls }
  })

  const [a, b, c] = await Promise.all([refresh(), refresh(), refresh()])
  assert.equal(calls, 1, '并发三次只真正刷新一次')
  assert.deepEqual([a.calls, b.calls, c.calls], [1, 1, 1], '三个调用拿到同一结果')
})

test('单飞结束后可再次刷新（不是永久锁）', async () => {
  const { singleFlight } = await import('../src/ledger/backfill.js')
  let calls = 0
  const refresh = singleFlight(async () => { calls += 1; return calls })
  assert.equal(await refresh(), 1)
  assert.equal(await refresh(), 2)
})
