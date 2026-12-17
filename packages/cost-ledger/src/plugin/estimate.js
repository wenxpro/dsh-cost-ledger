/**
 * usage 缺失时的估算（R-6 判据 1、AC-DATA-03）。
 *
 * 为什么在插件层而不在计价引擎：估算需要**消息内容**，而 `priceOf` 的入参
 * 只有 `usage` + `ctx` + `snapshot`。让引擎读消息会破坏它的纯函数性质
 * （见 archive/evidence/M1-pricing-failure-paths §3）。
 *
 * 估算值的作用是「让账本不出现空洞」，**不是**让它当账单：
 * R-6a 把 `estimated` 行的 `costStatistics` 与 `reconciliation` 置为 false。
 *
 * 误差方向是**单边低估**，有实测依据：`dsh-token-meter` 固定假设每 token 4 字符，
 * 而真实数据的中位数是 3.02（中文 2.07）——同样的字符数会产生更多 token，
 * 因此估算恒低于实际，不存在高估样本（archive/evidence/M0-q2-estimate-accuracy §2）。
 * 这就是 `direction: 'under'` 的来源，不是猜的。
 */

/**
 * 宿主 `tokenMeter` 的启发式常量。
 *
 * **没有用它来估算**，只在注释里对照：宿主固定假设每 token 4 字符，
 * 实测中文 2.07、ASCII 3.14（M0-q2 §2）。照搬那个常量会系统性低估，
 * 而 R-6a 只把估算行排除出统计，并不会因为「低估得厉害」而报警。
 */
export const HOST_CHARS_PER_TOKEN = 4

/** 实测的每 token 字符数（M0-q2 §2 的中位数）。 */
export const CHARS_PER_TOKEN = { cjk: 2.07, ascii: 3.14 }

/** CJK 判定：中文、日文假名、韩文。全角标点也算，它与汉字密度接近。 */
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g

/**
 * 按 CJK 占比分档估算。
 *
 * 为什么不像宿主那样用一个固定常量：实测中文 2.07 字符/token、ASCII 3.14，
 * 差 52%。用 3.14 估中文会低估 52%，用 2.07 估英文会高估 52%——
 * 两种都不如按内容分档。这一档的误差仍由 `provenance.bound` 标注。
 */
export function charsPerTokenFor(text) {
  const cjk = (text.match(CJK_RE) ?? []).length
  return cjk / Math.max(1, text.length) > 0.25 ? CHARS_PER_TOKEN.cjk : CHARS_PER_TOKEN.ascii
}

/**
 * 从一条 `assistant/message` 的消息内容里估算 token。
 *
 * 只数**文本块**：工具调用的结构化部分不含自然语言，按字符数估算会严重失真，
 * 而那部分在 usage 缺失时也无法可靠还原。
 *
 * @param {object} message 宿主消息 `data.message`
 * @returns {{input: number, output: number} | null} 无可用内容时返回 null
 */
export function estimateFromMessage(message) {
  if (message == null) return null

  const texts = []
  const content = message.content
  if (typeof content === 'string') {
    texts.push(content)
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    }
  }

  const text = texts.join('\n')
  if (text.length === 0) return null

  // 输入与输出无法从单条消息里区分：`assistant/message` 是模型的**输出**，
  // 但它携带的上下文（输入）不在事件里。因此只把可见文本算作 output，
  // input 留 0 并单独标 provenance —— 编一个 input 数字会让金额凭空变大。
  return { input: 0, output: Math.max(1, Math.round(text.length / charsPerTokenFor(text))) }
}

/**
 * 生成估算结果的 `provenance`。
 *
 * 误差方向**不再是单边**：宿主那套固定 4 字符/token 会恒低估（实测中位 3.02），
 * 而按 CJK 占比分档后，中文与英文两类都可能偏高或偏低——分档用的是中位数，
 * 单条内容偏离中位数就是双向误差。因此 `direction: 'both'`。
 *
 * `relative` 取 0.7：实测中位数附近的两类内部离散度（中文 2.07、英文 3.14）
 * 与分档阈值 0.25 的边界情形叠加，相对误差保守估计不超过七成。
 * 这个数字是**上界**，不是精度承诺——R-6a 已把估算行排除出统计。
 */
export function estimateProvenance(fields = ['usage.tokens.output']) {
  const out = {}
  for (const field of fields) {
    out[field] = {
      from: 'estimated',
      estimator: 'cost-ledger/chars-per-token-cjk',
      bound: { relative: 0.7, direction: 'both' },
    }
  }
  return out
}

/**
 * 对一条 `no-usage` 的映射结果补估算。
 *
 * 入参是 `mapping.js` 的 `estimateInput`——只在 usage 缺失时才会产生，
 * 因此**不存在「用估算覆盖权威值」的可能**（那会违反 R-6 的写入时定稿）。
 *
 * @param {object} input `mapping.js` 的 `estimateInput`
 * @param {object} [opts]
 * @param {(message: object) => {input:number, output:number}|null} [opts.estimate]
 *   估算器；缺省用内置字符启发式（宿主 `ctx.tokenMeter` 形状不同，由调用方适配）
 * @returns {object|null} 可写入的行；无法估算时返回 null
 */
export function withEstimatedUsage(input, { estimate = estimateFromMessage } = {}) {
  if (input == null) return null

  const est = estimate(input.message)
  if (est == null || (est.input === 0 && est.output === 0)) return null

  const tokens = {}
  const fields = []
  if (est.input > 0) { tokens.input = est.input; fields.push('usage.tokens.input') }
  if (est.output > 0) { tokens.output = est.output; fields.push('usage.tokens.output') }

  return {
    ok: true,
    sessionId: input.sessionId,
    seq: input.seq,
    ts: input.ts,
    provider: input.provider,
    model: input.model,
    usage: { tokens },
    interrupted: input.interrupted,
    estimated: true,
    provenance: estimateProvenance(fields.length > 0 ? fields : ['usage.tokens.output']),
  }
}
