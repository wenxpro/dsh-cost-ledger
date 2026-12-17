/**
 * 宿主事件 → 账本行入参的映射。
 *
 * 纯函数，不 import 任何宿主模块，因此可以脱离宿主单测。
 * 依据全部来自真实会话日志的实测（见 docs/archive/evidence/M1-host-usage-fields.md
 * 与 M1-event-mapping.md）：
 *
 *   - `assistant/message` 的 `data` 只有 `turn/step/message/stream/usage`，
 *     外加可选的 `interrupted`；provider/model 在 `data.message.source`；
 *   - `assistant/attempt` 的 `data` 只有 `turn/step/stream`，**没有 usage 字段**；
 *   - `assistant/message` 无 usage 时**必定**带 `interrupted: true`
 *     （752 条里有 2 条，全部如此）。
 */

/** 不该进账本的事件。返回原因供审计统计。 */
const SKIP = (reason) => ({ ok: false, reason })

/**
 * 会话头部里的自代理归因（宿主 `SessionHeader`：`origin` / `parentSession` /
 * `delegationDepth`，锚点 `dsh-session/lib/types/types.d.ts:59-99`）。
 *
 * **只搬存在且类型正确的值**：旧宿主没有这些字段，缺省就不写——统计侧把缺省
 * 归到「未知」，而不是编一个「主代理」。顶层会话的 `delegationDepth` 是 0，
 * 它是「主代理」这个判断的**唯一**依据（仅凭 `parentSession` 存在不算自代理）。
 *
 * `live` 是插件在线订阅 `session/event` 的路径：宿主实时新建的顶层会话
 * 在首次落盘前，内存里的 header 可能还没带默认的 `delegationDepth: 0`
 * （落盘首行与重新加载后才有），导致前几行被记为「未归因」。宿主规则里
 * `origin !== 'subagent'` 的会话就是主代理（`originOfSession` 同口径），
 * 所以只有在线路径对缺失深度补 0；回填/旧会话仍保持缺省不写。
 */
function agentAttribution(session, live = false) {
  const h = session?.header ?? {}
  const out = {}
  if (h.origin === 'subagent') out.origin = 'subagent'
  if (typeof h.parentSession === 'string' && h.parentSession !== '') out.parentSession = h.parentSession
  if (Number.isSafeInteger(h.delegationDepth) && h.delegationDepth >= 0) out.delegationDepth = h.delegationDepth
  else if (live && h.origin !== 'subagent') out.delegationDepth = 0
  return out
}

/**
 * 从一个 `assistant/message` 事件构造账本入参。
 *
 * @param {object} event   宿主事件信封：`{ seq, type, data }`
 * @param {object} session 会话句柄：至少含 `header.id`
 * @param {{live?: boolean}} [opts] `live: true` 仅用于在线会话（见 agentAttribution）
 * @returns {{ok:true, ...}|{ok:false, reason:string}}
 *
 * 跳过理由取值：
 *   not-assistant-message  不是 `assistant/message`
 *   missing-session-id     取不到会话 id
 *   missing-seq            没有单调位置，做不了幂等键
 *   no-usage               `usage` 缺省（实测全部是 interrupted）
 *   missing-source         `message.source` 缺失或无 provider/model
 *   zero-usage             四个计数全 0，记进去会产生 0 成本行
 */
export function toLedgerInput(event, session, opts = {}) {
  if (event?.type !== 'assistant/message') return SKIP('not-assistant-message')
  const live = opts?.live === true

  const data = event.data ?? {}
  const sessionId = session?.header?.id
  if (typeof sessionId !== 'string' || sessionId.length === 0) return SKIP('missing-session-id')
  if (!Number.isSafeInteger(event.seq)) return SKIP('missing-seq')

  // usage 缺失：实测 2/752，全部 interrupted。
  //
  // R-6 要求此时用估算补上，让账本不出现空洞（估算行的 `costStatistics`
  // 由 R-6a 置 false，不会污染 KPI）。
  //
  // 这里**仍然返回 `no-usage`**，而不是直接给出估算行：映射层只回答
  // 「这条事件可不可以记」，能不能估算、怎么估算由调用方决定（`estimate.js`）。
  // 这样 `no-usage` 的语义保持稳定，已有证据与统计不用重算。
  const usage = data.usage
  if (usage == null) {
    return {
      ok: false,
      reason: 'no-usage',
      // 需要估计数时从这里取；缺省路径不产出估算行。
      estimateInput: {
        sessionId,
        seq: event.seq,
        ts: Number.isFinite(event.time) ? new Date(event.time).toISOString() : null,
        provider: data.message?.source?.provider,
        model: data.message?.source?.model,
        message: data.message,
        interrupted: data.interrupted === true,
        ...agentAttribution(session, live),
      },
    }
  }

  const source = data.message?.source
  const provider = source?.provider
  const model = source?.model
  if (typeof provider !== 'string' || typeof model !== 'string') return SKIP('missing-source')

  const tokens = {
    input: count(usage.inputTokens),
    output: count(usage.outputTokens),
  }
  // 只有非零才带上：schema 里这些字段可选，缺省与 0 语义相同但行更小。
  const cacheRead = count(usage.cacheReadTokens)
  const cacheWrite = count(usage.cacheWriteTokens)
  if (cacheRead > 0) tokens.cacheRead = cacheRead
  if (cacheWrite > 0) tokens.cacheWrite = cacheWrite

  // 四个维度全 0 时不记——否则会产生 0 成本行污染 KPI-1 分母（R-6）。
  if (tokens.input === 0 && tokens.output === 0 && cacheRead === 0 && cacheWrite === 0) {
    return SKIP('zero-usage')
  }

  return {
    ok: true,
    sessionId,
    seq: event.seq,
    turn: Number.isSafeInteger(data.turn) ? data.turn : null,
    step: Number.isSafeInteger(data.step) ? data.step : null,
    // 事件信封字段是 `time`（毫秒时间戳），实测值如 1796034383983。
    ts: Number.isFinite(event.time) ? new Date(event.time).toISOString() : null,
    provider,
    model,
    // T-3 响应侧模型指纹：适配器把响应体的 `model` 填进 `source.model`，
    // 而它自称的身份放在 `source.responseModel`（`dsh-llm-pi-ai/lib/index.js:225-226`）。
    // 两者不同即说明上游换了实际服务的模型——路由按 A 报价、响应来自 B。
    ...(typeof source?.responseModel === 'string' && source.responseModel !== ''
      ? { responseModel: source.responseModel }
      : {}),
    usage: { tokens },
    // 实测：无 usage 必定 interrupted；有 usage 时该字段一般不存在。
    interrupted: data.interrupted === true,
    ...agentAttribution(session, live),
  }
}

/** 非负安全整数；其余（含负、小数、NaN、undefined）一律按 0。 */
function count(v) {
  return Number.isSafeInteger(v) && v > 0 ? v : 0
}

/**
 * 幂等键。`(sessionId, seq)` 是事件的单调位置（R-6）。
 * 重放同一段日志时用它去重，不产生重复行。
 */
export function idempotencyKey(input) {
  return `${input.sessionId}:${input.seq}`
}

/**
 * 批量映射：把一个会话的事件流切分成「要记的」与「跳过的」。
 * 供订阅层与回填共用，避免两处各写一套过滤逻辑。
 */
export function partitionEvents(events, session) {
  const accepted = []
  const skipped = []
  for (const event of events ?? []) {
    const r = toLedgerInput(event, session)
    if (r.ok) accepted.push(r)
    else skipped.push({ seq: event?.seq ?? null, type: event?.type ?? null, reason: r.reason })
  }
  return { accepted, skipped }
}
