/**
 * 抓取端：HTTP、JSON 提取、模型调用。
 *
 * 三条边界必须通过网络与模型才能验证，所以全部用注入的假实现测试：
 *   - 只接受 https、拒绝跨主机重定向（R-7 的主机白名单）
 *   - 模型输出常被 markdown 围栏包裹，需从文本里取出完整 JSON
 *   - 模型可能把页面标题当 provider 名，必须忽略它
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchPricingPage, extractJson, extractRatesWithModel } from '../src/pricing/scrape-fetch.js'

/* ── 抓取 ─────────────────────────────────────────────── */

test('非 https 直接拒绝', async () => {
  const r = await fetchPricingPage('http://example.com/p')
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_HOST_BLOCKED')
})

test('无法解析的 URL 报错而不是抛出', async () => {
  const r = await fetchPricingPage('not a url')
  assert.equal(r.code, 'SCRAPE_BAD_URL')
})

test('主机不在白名单时拒绝', async () => {
  const r = await fetchPricingPage('https://evil.com/p', { allowedHosts: ['api.example.com'] })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_HOST_BLOCKED')
})

test('正常抓取返回 html', async () => {
  const r = await fetchPricingPage('https://api.example.com/p', {
    allowedHosts: ['api.example.com'],
    fetchImpl: async () => new Response('<html>价</html>', { status: 200 }),
  })
  assert.equal(r.ok, true)
  assert.match(r.html, /价/)
})

test('跨主机重定向被拒绝——跟随会把请求带到未授权主机', async () => {
  const r = await fetchPricingPage('https://api.example.com/p', {
    allowedHosts: ['api.example.com'],
    fetchImpl: async () => new Response(null, {
      status: 302,
      headers: { location: 'https://evil.com/steal' },
    }),
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_HOST_BLOCKED')
  assert.match(r.detail, /evil\.com/)
})

test('同主机重定向允许', async () => {
  const r = await fetchPricingPage('https://api.example.com/p', {
    allowedHosts: ['api.example.com'],
    fetchImpl: async () => new Response(null, {
      status: 302,
      headers: { location: '/other' },
    }),
  })
  // 这里只验证「不因重定向而拒绝」；没有跟随到底，因此不是错误码 HOST_BLOCKED。
  assert.notEqual(r.code, 'SCRAPE_HOST_BLOCKED')
})

test('HTTP 错误码原样报出', async () => {
  const r = await fetchPricingPage('https://api.example.com/p', {
    fetchImpl: async () => new Response('', { status: 404 }),
  })
  assert.equal(r.code, 'SCRAPE_HTTP_ERROR')
  assert.match(r.detail, /404/)
})

test('网络异常不抛出', async () => {
  const r = await fetchPricingPage('https://api.example.com/p', {
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED') },
  })
  assert.equal(r.code, 'SCRAPE_UNREACHABLE')
  assert.match(r.detail, /ECONNREFUSED/)
})

/* ── JSON 提取 ────────────────────────────────────────── */

test('提取裸 JSON', () => {
  const r = extractJson('{"provider":"p","models":[]}')
  assert.equal(r.ok, true)
  assert.equal(r.value.provider, 'p')
})

test('提取 markdown 围栏里的 JSON', () => {
  const r = extractJson('这是结果：\n```json\n{"provider":"p","models":[]}\n```\n完毕')
  assert.equal(r.ok, true)
  assert.equal(r.value.provider, 'p')
})

test('JSON 前后有多余文字也能提取', () => {
  const r = extractJson('好的，我提取到了：{"provider":"p","models":[]} 希望有帮助')
  assert.equal(r.ok, true)
})

test('嵌套对象按括号配对，取到最外层完整对象', () => {
  const r = extractJson('{"a":{"b":{"c":1}},"d":2}')
  assert.equal(r.ok, true)
  assert.deepEqual(r.value, { a: { b: { c: 1 } }, d: 2 })
})

test('字符串里的花括号不干扰配对', () => {
  const r = extractJson('{"note":"含 { 和 } 的字符串","n":1}')
  assert.equal(r.ok, true)
  assert.equal(r.value.n, 1)
})

test('转义引号不干扰配对', () => {
  const r = extractJson('{"note":"他说 \\"好\\"","n":1}')
  assert.equal(r.ok, true)
  assert.equal(r.value.n, 1)
})

test('没有 JSON 时报错', () => {
  assert.equal(extractJson('抱歉，我无法从页面中提取价格。').code, 'SCRAPE_NO_JSON')
})

test('JSON 被截断时报未闭合', () => {
  assert.equal(extractJson('{"provider":"p","models":[').code, 'SCRAPE_UNTERMINATED_JSON')
})

test('格式错误的 JSON 报解析失败', () => {
  const r = extractJson('{"provider":}')
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_BAD_JSON')
})

/* ── 模型抽取 ─────────────────────────────────────────── */

/** 造一个只吐文本的假 llm。 */
function fakeLlm(text, { finish = 'stop' } = {}) {
  return {
    stream() {
      return (async function* () {
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: finish }
      })()
    },
  }
}

const ROUTE = { provider: 'commandcode', model: 'z-ai/glm-5.3-flash' }

test('抽取成功时返回结构化结果', async () => {
  const r = await extractRatesWithModel({
    llm: fakeLlm('{"provider":"whatever","models":[{"model":"m","rates":{"input":1,"output":2,"cacheRead":0.1,"cacheWrite":1}}]}'),
    route: ROUTE,
    providerName: 'my-gateway',
    url: 'https://x',
    html: '<html/>',
  })
  assert.equal(r.ok, true)
  assert.equal(r.scraped.models.length, 1)
})

test('provider 名以调用方声明的为准，不采信模型给的', async () => {
  // 模型常把页面标题当 provider 名，那对不上任何真实调用。
  const r = await extractRatesWithModel({
    llm: fakeLlm('{"provider":"Acme AI Pricing Page","models":[{"model":"m","rates":{}}]}'),
    route: ROUTE,
    providerName: 'acme',
    url: 'https://x',
    html: '',
  })
  assert.equal(r.ok, true)
  assert.equal(r.scraped.provider, 'acme')
})

test('无 llm 服务时报错而不是崩溃', async () => {
  const r = await extractRatesWithModel({ llm: null, route: ROUTE, providerName: 'p', url: '', html: '' })
  assert.equal(r.code, 'SCRAPE_NO_LLM')
})

test('无当前路由时报错', async () => {
  const r = await extractRatesWithModel({ llm: fakeLlm('{}'), route: null, providerName: 'p', url: '', html: '' })
  assert.equal(r.code, 'SCRAPE_NO_ROUTE')
})

test('模型返回里缺 models 数组时报结构错误', async () => {
  const r = await extractRatesWithModel({
    llm: fakeLlm('{"provider":"p"}'), route: ROUTE, providerName: 'p', url: '', html: '',
  })
  assert.equal(r.code, 'SCRAPE_SHAPE')
})

test('模型被取消或报错时不当成空结果', async () => {
  const r = await extractRatesWithModel({
    llm: {
      stream() {
        return (async function* () {
          yield { type: 'finish', reason: 'aborted' }
        })()
      },
    },
    route: ROUTE, providerName: 'p', url: '', html: '',
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SCRAPE_MODEL_FAILED')
})

test('stream 抛异常时不冒泡', async () => {
  const r = await extractRatesWithModel({
    llm: {
      stream() {
        // 模拟流在首次 next 时抛错（生成器没有实际产出）
        // eslint-disable-next-line require-yield
        return (async function* () { throw new Error('rate limited') })()
      },
    },
    route: ROUTE, providerName: 'p', url: '', html: '',
  })
  assert.equal(r.code, 'SCRAPE_MODEL_FAILED')
  assert.match(r.detail, /rate limited/)
})

test('把当前路由的 provider/model 传给 llm', async () => {
  let seen = null
  await extractRatesWithModel({
    llm: {
      stream(opts) {
        seen = opts
        return (async function* () { yield { type: 'text-delta', text: '{"provider":"p","models":[]}' } })()
      },
    },
    route: ROUTE, providerName: 'p', url: '', html: '',
  })
  assert.equal(seen.provider, 'commandcode')
  assert.equal(seen.model, 'z-ai/glm-5.3-flash')
  assert.equal(seen.maxTokens, 4096)
})

/* ── 抽取 → 校验 → 缓存 的完整链路 ─────────────────────── */

test('抽取结果不合规时整份拒绝，缓存不更新', async () => {
  // 这是最关键的一条：错误的价如果能进缓存，账本就会一直用它。
  const extracted = await extractRatesWithModel({
    llm: fakeLlm('{"provider":"p","models":[{"model":"m","rates":{"input":1,"output":2,"cacheRead":9,"cacheWrite":1}}]}'),
    route: ROUTE, providerName: 'p', url: '', html: '',
  })
  assert.equal(extracted.ok, true)

  const { snapshotFromScraped } = await import('../src/pricing/scrape.js')
  const built = snapshotFromScraped(extracted.scraped)
  assert.equal(built.ok, false, 'cacheRead > input 应被拒绝')
  assert.equal(built.rejected[0].code, 'SCRAPE_CACHE_NOT_CHEAPER')
})

test('抽取成功且合规时能生成快照', async () => {
  const extracted = await extractRatesWithModel({
    llm: fakeLlm('{"provider":"p","models":[{"model":"m","rates":{"input":3,"output":15,"cacheRead":0.3,"cacheWrite":3.75}}]}'),
    route: ROUTE, providerName: 'p', url: '', html: '',
  })
  const { snapshotFromScraped } = await import('../src/pricing/scrape.js')
  const built = snapshotFromScraped(extracted.scraped)
  assert.equal(built.ok, true)
  assert.deepEqual(built.snapshot.rules[0].rates.tokens, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 })
})

/* ── AC-SEC-04：网络边界四条判据 ──────────────────────── */

test('P-13：声明超过上限时直接拒绝，不读取响应体', async () => {
  let bodyRead = false
  const res = new Response('x', { status: 200, headers: { 'content-length': '2000000' } })
  Object.defineProperty(res, 'body', {
    get() { bodyRead = true; return null },
  })
  const r = await fetchPricingPage('https://a.example.com/p', {
    fetchImpl: async () => res,
    maxBytes: 1_000,
  })
  assert.equal(r.code, 'SCRAPE_TOO_LARGE')
  assert.equal(bodyRead, false, '声明已超限就不该碰 body')
})

test('P-13：流式读取中途超限即中止，不会读完整个响应', async () => {
  let pulled = 0
  const chunk = new Uint8Array(600).fill(65)
  const body = new ReadableStream({
    pull(controller) {
      pulled += 1
      if (pulled > 10) { controller.close(); return }
      controller.enqueue(chunk)
    },
  })
  const r = await fetchPricingPage('https://a.example.com/p', {
    fetchImpl: async () => new Response(body, { status: 200 }),
    maxBytes: 1_000,   // 两 chunk 就超
  })
  assert.equal(r.code, 'SCRAPE_TOO_LARGE')
  assert.ok(pulled <= 3, `应在超限后立即停止，实际拉了 ${pulled} 次`)
})

test('P-13：刚好等于上限时通过（边界不含超出）', async () => {
  const body = 'a'.repeat(1_000)
  const r = await fetchPricingPage('https://a.example.com/p', {
    fetchImpl: async () => new Response(body, { status: 200 }),
    maxBytes: 1_000,
  })
  assert.equal(r.ok, true)
})

test('跨主机重定向被拒绝，且报告目标主机', async () => {
  const r = await fetchPricingPage('https://a.example.com/p', {
    allowedHosts: ['a.example.com'],
    fetchImpl: async () => new Response(null, {
      status: 302,
      headers: { location: 'https://evil.example.net/steal' },
    }),
  })
  assert.equal(r.code, 'SCRAPE_HOST_BLOCKED')
  assert.match(r.detail, /evil\.example\.net/)
})

test('同主机重定向不自动跟随：报告出来交给调用方决定', async () => {
  let calls = 0
  const r = await fetchPricingPage('https://a.example.com/p', {
    fetchImpl: async () => {
      calls += 1
      return new Response(null, { status: 301, headers: { location: 'https://a.example.com/q' } })
    },
  })
  assert.equal(r.code, 'SCRAPE_REDIRECT')
  assert.equal(calls, 1, '只发一次请求，不自动跟随')
})

test('重定向到白名单内的别的主机是允许的（不算越界）', async () => {
  const r = await fetchPricingPage('https://a.example.com/p', {
    allowedHosts: ['a.example.com', 'cdn.example.com'],
    fetchImpl: async () => new Response(null, {
      status: 302, headers: { location: 'https://cdn.example.com/p' },
    }),
  })
  assert.equal(r.code, 'SCRAPE_REDIRECT', '仍不自动跟随，但不算安全违规')
})

test('P-12：超时返回 SCRAPE_TIMEOUT，不是 UNREACHABLE', async () => {
  const r = await fetchPricingPage('https://a.example.com/p', {
    timeoutMs: 20,
    fetchImpl: async (_url, { signal }) => new Promise((_res, rej) => {
      signal.addEventListener('abort', () => rej(new Error('aborted')))
    }),
  })
  assert.equal(r.code, 'SCRAPE_TIMEOUT')
})

test('调用方自带 signal 取消时，不误报成超时', async () => {
  const ctl = new AbortController()
  ctl.abort()
  const r = await fetchPricingPage('https://a.example.com/p', {
    signal: ctl.signal,
    timeoutMs: 10_000,
    fetchImpl: async (_url, { signal }) => new Promise((_res, rej) => {
      if (signal.aborted) rej(new Error('caller aborted'))
      signal.addEventListener('abort', () => rej(new Error('caller aborted')))
    }),
  })
  assert.equal(r.code, 'SCRAPE_UNREACHABLE', '这是调用方取消，不是超时')
})

test('上游 4xx/5xx 原样报 HTTP 状态，不尝试解析', async () => {
  const r = await fetchPricingPage('https://a.example.com/p', {
    fetchImpl: async () => new Response('denied', { status: 403 }),
  })
  assert.equal(r.code, 'SCRAPE_HTTP_ERROR')
  assert.match(r.detail, /403/)
})
