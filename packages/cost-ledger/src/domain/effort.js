/**
 * 切换模型时如何对待 `reasoningEffort`。
 *
 * 背景（2026-12-15 真机观测）：宿主 `agent.model.select(selection)` 是
 * **整体替换**——`toSelection(provider, model, reasoningEffort)` 只在传了
 * effort 时才带上该字段。插件此前只传 `{provider, model}`，峰段切到
 * `tencent/hy4-flash` 后部署里的 `reasoningEffort: max` 被清空，下一请求
 * 按 adapter 默认跑。
 *
 * 但**不能无脑把当前 effort 原样传过去**：目标模型未必支持该档位。
 * 宿主 `llm.resolveModelInfo(provider, model)` 返回目标模型的
 * `reasoning.efforts`（按 `off → minimal → low → medium → high → xhigh → max`
 * 升级顺序，`dsh-llm-pi-ai/lib/index.js:305-314, 1939-1948`）与可选
 * `defaultEffort`；`resolveReasoningLevel()` 对不在列表里的 effort 会抛
 * `UNSUPPORTED_REASONING_EFFORT`（`:1917-1922`）。
 *
 * 策略（保守、可解释，不编造档位）：
 *   1. 当前没有 effort，或目标没有暴露 reasoning 能力 → 不传（保持缺省）。
 *   2. 目标支持当前 effort → 原样保留。
 *   3. 否则优先目标的 `defaultEffort`（若声明且合法）。
 *   4. 否则在已知档位里取**不超过当前档位的最高档**；都比当前高时取最低档；
 *      未知档位按宿主返回顺序兜底取最后一档（视为高档）。
 *   5. 查不到能力（缺 llm 服务 / 查询抛错）→ 回退到不传（修复前的行为），
 *      绝不把可能不受支持的档位传给宿主导致下一请求失败。
 */

/** 宿主 pi-ai 的档位顺序（低 → 高）。 */
const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function rankOf(effort) {
  const i = EFFORT_ORDER.indexOf(effort)
  return i >= 0 ? i : null
}

/**
 * @param {string|undefined|null} current 当前会话的 `reasoningEffort`
 * @param {{ efforts?: Array<{id?: string}|string>, defaultEffort?: string }|undefined} reasoning
 *   宿主 `resolveModelInfo()` 返回的 `reasoning` 元数据
 * @returns {string|undefined} 新选择应带的 effort；`undefined` 表示不带该字段
 */
export function pickReasoningEffort(current, reasoning) {
  if (typeof current !== 'string' || current === '') return undefined
  if (reasoning == null || !Array.isArray(reasoning.efforts)) return undefined

  const ids = []
  for (const e of reasoning.efforts) {
    const id = typeof e === 'string' ? e : e?.id
    if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id)
  }
  if (ids.length === 0) return undefined
  if (ids.includes(current)) return current

  const def = reasoning.defaultEffort
  if (typeof def === 'string' && ids.includes(def)) return def

  const currentRank = rankOf(current)
  if (currentRank != null) {
    // 当前在思考档（rank > 0）时，不把 `off` 当作「降档」候选——
    // 用户开了推理，只是目标不支持同一档，不应因此直接关掉推理。
    const eligible = ids
      .map((id) => ({ id, rank: rankOf(id) }))
      .filter((x) => x.rank != null && !(currentRank > 0 && x.id === 'off'))
    if (eligible.length > 0) {
      const notAbove = eligible.filter((x) => x.rank <= currentRank)
      if (notAbove.length > 0) return notAbove.sort((a, b) => b.rank - a.rank)[0].id
      return eligible.sort((a, b) => a.rank - b.rank)[0].id
    }
  }

  // 未知档位名：宿主返回的顺序是升级顺序，取最后一档作为最高支持档。
  return ids[ids.length - 1]
}
