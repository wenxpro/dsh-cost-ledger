/**
 * R-11 切换失败回切与冷却（AC-FUNC-11）。
 *
 * 规格见 docs/02-ARCHITECTURE R-11 与宿主文档 `subsystems/compaction.md`。
 *
 * 触发面（Q-6 已核实，无需实测）：
 *   `@deepseek-ai/dsh-compaction-basic/lib/index.js:857-871` 在
 *   `agent/request` waterfall 里做目标路线的压力预检，失败时 **throw**
 *   `LlmError(..., 'MODEL_SWITCH_COMPACTION_FAILED')`。宿主随后在
 *   `agent/request-error` 里把这个 failure 交给监听者
 *   （`core.md:399`：failed model step 关闭后、回合关闭前）。
 *
 * 因此插件能做两件事：
 *   1. 观察到 `MODEL_SWITCH_COMPACTION_FAILED` → 把目标路线放进冷却；
 *   2. 回切到上一路线。**但回切不能靠 select()**——此刻请求已失败、
 *      `agent/request` waterfall 已经在跑，再改选择没有意义。
 *      真正生效的是「下一次请求不再选它」，而这由冷却表保证。
 *
 * 这条区分很重要：文档 R-11 写「回切上一路线并冷却目标」，
 * 实测下来两件事的实现方式不同——冷却改的是**未来**的选择，
 * 「回切」其实是「上一路线本来就是当前的，失败后它保持不变」。
 * 所以这里只做冷却 + 审计，不做 select()。
 */

/** 需要触发回切的失败码。 */
export const SWITCH_FAILURE_CODE = 'MODEL_SWITCH_COMPACTION_FAILED'

/**
 * 判断一个失败码是否属于「切换失败」。
 *
 * @param {string} code
 * @returns {boolean}
 */
export function isSwitchFailure(code) {
  return code === SWITCH_FAILURE_CODE
}

/**
 * 处理切换失败：给出要冷却的路线与审计条目。
 *
 * 纯函数——调用方负责真的写进冷却表与审计。
 *
 * @param {object} input
 * @param {string} input.code 失败码
 * @param {{provider?: string, model?: string}} input.target 失败时想切到的路线
 * @param {{provider?: string, model?: string}} [input.previous] 失败前的路线
 * @param {string} input.sessionId
 * @param {number} [input.turn]
 * @param {string} input.at ISO 时间
 * @returns {{
 *   handled: boolean,
 *   coolRoute: {provider: string, model: string} | null,
 *   audit: object | null,
 * }}
 */
export function handleSwitchFailure({ code, target, previous, sessionId, turn, at }) {
  if (!isSwitchFailure(code)) return { handled: false, coolRoute: null, audit: null }

  // 目标路线信息不全时无法冷却——冷却表按 `provider::model` 索引。
  const usable = target != null
    && typeof target.provider === 'string' && target.provider !== ''
    && typeof target.model === 'string' && target.model !== ''

  const coolRoute = usable ? { provider: target.provider, model: target.model } : null

  return {
    handled: true,
    coolRoute,
    audit: {
      id: `switch-failed:${sessionId}:${turn ?? 0}:${at}`,
      at,
      kind: 'route-switch-failed',
      actor: 'system',
      // 目标路线未知时什么都没冷却——审计不能声称做了没做的事。
      reason: coolRoute != null
        ? `${SWITCH_FAILURE_CODE}：目标路线切换失败，已冷却`
        : `${SWITCH_FAILURE_CODE}：目标路线切换失败，但目标路线未知，未冷却`,
      sessionId,
      ...(coolRoute ? { detail: {
        cooled: coolRoute,
        previous: previous == null ? null : { provider: previous.provider ?? null, model: previous.model ?? null },
      } } : {}),
    },
  }
}

/**
 * 从 `agent/request-error` 的 failure 里取出路线与失败码。
 *
 * 宿主的 failure 形状是 `{ code, message, status?, providerRetryAfterMs? }`
 * （`dsh-llm/lib/types/types.ts:33-41`）。它**不带** provider/model，
 * 所以路线要由调用方从自己的 pending 记录里取——这是为什么这个函数
 * 只处理 code。
 *
 * @param {{code?: string}} failure
 * @returns {{code: string, isSwitchFailure: boolean}}
 */
export function classifyRequestFailure(failure) {
  const code = typeof failure?.code === 'string' ? failure.code : ''
  return { code, isSwitchFailure: isSwitchFailure(code) }
}
