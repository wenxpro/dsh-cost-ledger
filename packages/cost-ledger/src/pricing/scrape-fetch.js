/**
 * `/ledger refresh` 的抽取端：抓 HTML → 让模型抽成四价。
 *
 * 用**当前会话的模型**抽取，而不是另配一个便宜模型。理由：
 *   - 拉取是低频人工动作，成本不敏感；
 *   - 复用会话模型意味着不需要额外的凭据与路由配置，
 *     用户在哪条路线上，就用哪条；
 *   - 抽取质量与模型能力相关，用户已经在用的模型是他自己选的。
 *
 * 边界：本模块不落盘、不改快照。它只把 HTML 变成待校验的结构，
 * 校验与入库由 `scrape.js` / 调用方负责——这样「抽取失败」和
 * 「抽取结果不合规」是两件可以分别报告的事。
 */

/**
 * 单次抓取的响应体上限（P-13）。
 *
 * **必须在读取过程中就停**：先 `res.text()` 再比长度等于先把整个响应读进内存，
 * 恶意端点可以用一个 1 GB 的响应把进程拖死——上限就形同虚设。
 */
export const MAX_HTML_BYTES = 1_048_576

/** 单次抓取超时（P-12，秒）。 */
export const FETCH_TIMEOUT_SECONDS = 30

/**
 * 抓取一个 URL 的 HTML 文本。
 *
 * 网络边界（R-7 / AC-SEC-04）：
 *   - 只接受 `https`；
 *   - 主机必须在 `allowedHosts` 内（空列表＝不限制，但仍要求 https）；
 *   - **不跟随跨主机重定向**（`redirect: 'manual'` 后自己判定）；
 *   - 响应体上限 P-13，超限即中止；
 *   - 超时 P-12。
 *
 * @param {string} url
 * @param {{ fetchImpl?: typeof fetch, signal?: AbortSignal, allowedHosts?: string[],
 *           maxBytes?: number, timeoutMs?: number }} [opts]
 */
export async function fetchPricingPage(url, {
  fetchImpl = fetch,
  signal,
  allowedHosts,
  maxBytes = MAX_HTML_BYTES,
  timeoutMs = FETCH_TIMEOUT_SECONDS * 1000,
} = {}) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, code: 'SCRAPE_BAD_URL', detail: `无法解析 URL：${url}` }
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'SCRAPE_HOST_BLOCKED', detail: `只接受 https，收到 ${parsed.protocol}` }
  }
  if (Array.isArray(allowedHosts) && allowedHosts.length > 0 && !allowedHosts.includes(parsed.hostname)) {
    return {
      ok: false,
      code: 'SCRAPE_HOST_BLOCKED',
      detail: `${parsed.hostname} 不在 allowedHosts 里`,
    }
  }

  // 超时：调用方给了 signal 就尊重它，同时叠加自己的超时（任一触发都中止）。
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), timeoutMs)
  const combined = signal == null
    ? timeout.signal
    : AbortSignal.any([signal, timeout.signal])

  let res
  try {
    res = await fetchImpl(url, { signal: combined, redirect: 'manual' })
  } catch (err) {
    clearTimeout(timer)
    if (timeout.signal.aborted) {
      return { ok: false, code: 'SCRAPE_TIMEOUT', detail: `超过 ${timeoutMs}ms` }
    }
    return { ok: false, code: 'SCRAPE_UNREACHABLE', detail: String(err?.message ?? err) }
  }

  // 手写 redirect 检查：跟随重定向可能把请求带到未授权主机。
  if (res.status >= 300 && res.status < 400) {
    clearTimeout(timer)
    const to = res.headers.get('location') ?? ''
    let host
    try { host = new URL(to, url).hostname } catch { host = '' }
    if (host && host !== parsed.hostname && !(allowedHosts ?? []).includes(host)) {
      return {
        ok: false,
        code: 'SCRAPE_HOST_BLOCKED',
        detail: `重定向到未授权主机 ${host}，拒绝跟随`,
      }
    }
    // 同主机重定向也不自己跟：跟随与否是调用方的决定，这里只报告。
    return { ok: false, code: 'SCRAPE_REDIRECT', detail: `重定向到 ${to || '未知位置'}` }
  }

  if (!res.ok) {
    clearTimeout(timer)
    return { ok: false, code: 'SCRAPE_HTTP_ERROR', detail: `HTTP ${res.status}` }
  }

  // 先看声明的大小：有 `content-length` 且已超限就不必读。
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    clearTimeout(timer)
    return { ok: false, code: 'SCRAPE_TOO_LARGE', detail: `声明 ${declared} 字节，超过 ${maxBytes} 上限` }
  }

  try {
    const text = await readLimited(res, maxBytes)
    return { ok: true, html: text, url }
  } catch (err) {
    if (err?.code === 'SCRAPE_TOO_LARGE') {
      return { ok: false, code: 'SCRAPE_TOO_LARGE', detail: `响应超过 ${maxBytes} 字节上限` }
    }
    if (timeout.signal.aborted) {
      return { ok: false, code: 'SCRAPE_TIMEOUT', detail: `超过 ${timeoutMs}ms` }
    }
    return { ok: false, code: 'SCRAPE_UNREACHABLE', detail: String(err?.message ?? err) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 流式读取响应体，超过上限立刻抛 `SCRAPE_TOO_LARGE`。
 *
 * 没有 `body` 时（极简 mock 或非流式响应）退回整体读取，但仍**事后**检查——
 * 这种情形下无法提前中止，至少保证结果不会被当成合法。
 */
async function readLimited(res, maxBytes) {
  if (res.body == null || typeof res.body.getReader !== 'function') {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const e = new Error('too large')
      e.code = 'SCRAPE_TOO_LARGE'
      throw e
    }
    return text
  }

  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      // 主动取消：不再继续下载剩下的部分。
      await reader.cancel().catch(() => {})
      const e = new Error('too large')
      e.code = 'SCRAPE_TOO_LARGE'
      throw e
    }
    chunks.push(value)
  }

  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)))
  return buf.toString('utf8')
}

/**
 * 从模型输出里提取 JSON。
 *
 * 模型常把 JSON 包在 ```json 代码块里，或前后带一句解释。这里只做
 * 「找到第一个完整的 JSON 对象」——不做任何修复或猜测，找不到就报错。
 *
 * @param {string} text
 */
export function extractJson(text) {
  const raw = String(text ?? '')
  // 去掉 markdown 围栏（模型最常见的包装方式）
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = fenced ? fenced[1] : raw

  const start = body.indexOf('{')
  if (start < 0) return { ok: false, code: 'SCRAPE_NO_JSON', detail: '模型输出里没有 JSON 对象' }

  // 从 start 起括号配对，遇到字符串里的引号要跳过转义。
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < body.length; i++) {
    const ch = body[i]
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        const slice = body.slice(start, i + 1)
        try {
          return { ok: true, value: JSON.parse(slice) }
        } catch (err) {
          return { ok: false, code: 'SCRAPE_BAD_JSON', detail: String(err?.message ?? err) }
        }
      }
    }
  }

  return { ok: false, code: 'SCRAPE_UNTERMINATED_JSON', detail: 'JSON 对象没有闭合' }
}

/**
 * 用会话模型把 HTML 抽成结构化单价。
 *
 * @param {object} input
 * @param {{ stream: (opts: object) => AsyncIterable<object> }} input.llm   `ctx.llm`
 * @param {{ provider: string, model: string }} input.route               当前会话路由
 * @param {string} input.providerName                                    被定价的 provider
 * @param {string} input.url
 * @param {string} input.html
 * @param {AbortSignal} [input.signal]
 * @param {(prompt: string) => string} [input.buildPrompt]               测试注入
 */
export async function extractRatesWithModel({
  llm, route, providerName, url, html, signal, buildPrompt,
}) {
  if (!llm?.stream) {
    return { ok: false, code: 'SCRAPE_NO_LLM', detail: '宿主未提供 llm 服务' }
  }
  if (!route?.provider || !route?.model) {
    return { ok: false, code: 'SCRAPE_NO_ROUTE', detail: '无法确定当前会话的 provider / model' }
  }

  const prompt = (buildPrompt ?? defaultPrompt)({ provider: providerName, url, html })

  let text = ''
  try {
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      // 抽取是纯文本任务，不需要推理；限制输出长度避免跑题。
      maxTokens: 4096,
      signal,
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk?.type === 'finish' && chunk.reason && chunk.reason !== 'stop') {
        // 非正常结束（长度截断、取消）时不解析半截 JSON。
        if (chunk.reason !== 'length') {
          return { ok: false, code: 'SCRAPE_MODEL_FAILED', detail: `模型结束原因：${chunk.reason}` }
        }
      }
    }
  } catch (err) {
    return { ok: false, code: 'SCRAPE_MODEL_FAILED', detail: String(err?.message ?? err) }
  }

  const parsed = extractJson(text)
  if (!parsed.ok) return parsed

  const value = parsed.value
  if (typeof value?.provider !== 'string' || !Array.isArray(value?.models)) {
    return {
      ok: false,
      code: 'SCRAPE_SHAPE',
      detail: '模型返回的 JSON 缺少 provider 或 models 数组',
    }
  }

  // provider 名以调用方声明的为准，不采信模型给的名字——
  // 模型可能把页面标题当成 provider 名，那会对不上任何真实调用。
  return { ok: true, scraped: { provider: providerName, models: value.models }, rawText: text }
}

/** 默认提示词；与 `scrape.js` 的 `buildExtractionPrompt` 保持同一要求。 */
function defaultPrompt({ provider, url, html }) {
  return [
    `从下面的定价页中提取 ${provider} 每个模型的四项单价。`,
    '',
    '要求：',
    '1. 单位为「美元 / 百万 token」，页面上若是「每 1000 token」或「每 token」必须先换算。',
    '2. 四项必须全部给出：input（输入）、output（输出）、cacheRead（缓存读取）、cacheWrite（缓存写入）。',
    '3. 页面上没写的项，填 null，不要猜，也不要用其他项的值代替。',
    '4. 只输出 JSON，形如：',
    '   {"provider":"...","models":[{"model":"...","rates":{"input":0,"output":0,"cacheRead":null,"cacheWrite":null},"currency":"USD"}]}',
    '5. 不要解释，不要 markdown 代码块。',
    '',
    `页面地址：${url}`,
    '',
    '页面内容：',
    html,
  ].join('\n')
}
