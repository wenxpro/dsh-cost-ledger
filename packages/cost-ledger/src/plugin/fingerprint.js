/**
 * T-3 响应侧模型指纹（AC-SEC-06）。
 *
 * 判据：响应侧可得的 `model` 与请求路线不一致时写 `route/model-mismatch`
 * 审计并提示；宿主不暴露该信息时记 `N/A` + 触发条件。
 *
 * 现实依据（源码核实）：`@deepseek-ai/dsh-llm-pi-ai/lib/index.js:225-226`
 * 把响应体的 `model` 填进 `source.model`，把**自称的身份**放在
 * `source.responseModel`。所以正常情况下两者相同；不同就说明上游把请求
 * 转给了另一个模型——我们按 A 的价报价，实际由 B 服务。
 *
 * 这件事**只报告，不改变路由**：指纹不一致可能来自供应商的别名映射
 * （`gpt-4` → `gpt-4-0613`），直接据此切走会造成误伤。用户看到告警后
 * 自己决定要不要改配置。
 */

/**
 * 比对请求路线与响应自称的模型。
 *
 * @param {{provider?: string, model?: string}} requested 请求用的路线
 * @param {{provider?: string, model?: string, responseModel?: string}} observed 响应侧的归属
 * @returns {{
 *   status: 'match' | 'mismatch' | 'unknown',
 *   reason?: string,
 *   requestedModel?: string,
 *   observedModel?: string,
 * }}
 */
export function checkModelFingerprint(requested, observed) {
  const requestedModel = typeof requested?.model === 'string' ? requested.model : null
  if (requestedModel == null) {
    return { status: 'unknown', reason: 'no-requested-model' }
  }

  // 宿主没暴露响应自称的身份 → 无从比对。
  // 这不是缺陷，是能力边界：记 `unknown` 而不是假装匹配。
  const observedModel = typeof observed?.responseModel === 'string' && observed.responseModel !== ''
    ? observed.responseModel
    : null
  if (observedModel == null) {
    return {
      status: 'unknown',
      reason: 'host-does-not-expose-response-model',
      requestedModel,
    }
  }

  if (normalize(observedModel) === normalize(requestedModel)) {
    return { status: 'match', requestedModel, observedModel }
  }

  return {
    status: 'mismatch',
    reason: 'ROUTE_MODEL_MISMATCH',
    requestedModel,
    observedModel,
  }
}

/**
 * 模型名归一化。
 *
 * 只做**大小写与前缀**的处理，不做模糊匹配——把 `gpt-4` 和 `gpt-4o` 当成
 * 同一个会让这个告警失去意义。前缀 `provider/` 要剥掉是因为同一模型
 * 在不同接口下会带或不带供应商前缀（`tencent/hy4-flash` vs `hy4-flash`）。
 */
function normalize(model) {
  const s = String(model).trim().toLowerCase()
  const slash = s.lastIndexOf('/')
  return slash >= 0 ? s.slice(slash + 1) : s
}

/**
 * 构造 `route/model-mismatch` 审计条目。
 *
 * 只在 `mismatch` 时调用；`unknown` 不写审计（那是常态，不是事件）。
 *
 * @param {object} input
 * @param {string} input.id
 * @param {string} input.at ISO 时间
 * @param {string} input.sessionId
 * @param {number} input.seq 事件位置（同一行重复处理时不重复告警）
 * @param {{provider?: string, model?: string}} input.requested
 * @param {{provider?: string, model?: string, responseModel?: string}} input.observed
 */
export function modelMismatchAuditEntry({ id, at, sessionId, seq, requested, observed }) {
  return {
    id,
    at,
    kind: 'route/model-mismatch',
    actor: 'system',
    reason: `响应侧模型与请求不符：请求 ${requested?.model}，实际 ${observed?.responseModel}`,
    sessionId,
    detail: {
      seq,
      requested: { provider: requested?.provider ?? null, model: requested?.model ?? null },
      observed: { provider: observed?.provider ?? null, responseModel: observed?.responseModel ?? null },
    },
  }
}
