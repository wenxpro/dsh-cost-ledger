/**
 * R-9 接缝探测与降级。
 *
 * 规格见 02-ARCHITECTURE 的 R-9 与 03 §1 的接缝注册表。「永不半切换」的含义：
 * 缺接缝时**停用依赖它的上下文**，而不是带着残缺状态继续跑。
 *
 * 三处与宿主约定的差别：
 *   - `inject` 是 cordis 的静态声明：缺了插件根本不激活，探测无从谈起。
 *     因此必需的接缝分两类——「靠 inject 拦住的」与「运行期还要复查形状的」。
 *   - 「形状」不等于「存在」：`ctx.commands` 存在但 `register` 不是函数，
 *     等于没有。只查 `!= null` 会把坏接缝当成好接缝。
 *   - 缺接缝不是错误，是**降级**：调用方据此进只读，不抛错。
 *
 * 纯函数，不 import 宿主。
 */

/**
 * 接缝清单。每一项说明「缺了会怎样」——这正是 R-9 要求的上下文停用边界。
 *
 * `context` 取值：
 *   - `ledger`：账本写入
 *   - `route`：路由切换
 *   - `pricing`：价表刷新（联网部分）
 *   - `surface`：`/ledger` 命令
 *
 * `optionalWhen(config)` 返回 true 时，该接缝在这份配置下**不是必需的**：
 * 缺失不算降级，也不写审计。典型情形是 `dryRun: true`——此时根本不写 storage，
 * 把「缺 storage」报成缺失等于虚报故障。
 */
export const SEAMS = [
  {
    name: 'ctx.commands.register',
    required: true,
    context: 'surface',
    /** @param {object} ctx */
    probe: (ctx) => typeof ctx?.commands?.register === 'function',
    missing: '/ledger 命令无法注册（status/refresh/audit 静默消失）',
  },
  {
    // 服务名是 `ctx.storageDomain`（`@deepseek-ai/dsh-storage-domain` 的
    // Context 扩展），不是 `ctx.storage.domain`。后者看起来更自然，
    // 但真机里不存在——这个错误此前被所有测试共用的假 ctx 一起掩盖了。
    name: 'ctx.storageDomain.open',
    required: true,
    context: 'ledger',
    probe: (ctx) => typeof ctx?.storageDomain?.open === 'function',
    missing: '账本退化为内存缓冲：行只统计不落盘',
    // dryRun 明确表示「不写库」，此时 storage 不必存在（可选依赖）。
    optionalWhen: (config) => config?.dryRun === true,
  },
  {
    name: 'ctx.session.events',
    required: true,
    context: 'ledger',
    probe: (ctx) => typeof ctx?.on === 'function',
    missing: '收不到 session/event：整条记账链停用',
  },
]

const byName = new Map(SEAMS.map((s) => [s.name, s]))

/** 按名字取清单项；测试与文档对账用。 */
export function seamByName(name) {
  return byName.get(name) ?? null
}

/**
 * 探测全部接缝。
 *
 * @param {object} ctx 宿主上下文
 * @param {object} [config] 已解析的插件配置（用于判断哪些接缝是必需的）
 * @returns {{ok: boolean, missing: object[], present: string[]}}
 */
export function probeSeams(ctx, config = {}) {
  const missing = []
  const present = []
  for (const seam of SEAMS) {
    let ok
    try {
      ok = seam.probe(ctx) === true
    } catch {
      // 接缝探测本身抛错（getter 抛异常等）＝不可用，不是崩溃。
      ok = false
    }
    if (ok) present.push(seam.name)
    else if (seam.required && seam.optionalWhen?.(config) !== true) missing.push(seam)
  }
  return { ok: missing.length === 0, missing, present }
}

/**
 * 由探测结果推导每个上下文的可用性。
 *
 * 关键：**缺一个接缝只停用它自己那个上下文**，不牵连其他。
 * 例如缺 storage 时账本降级，但 `/ledger` 摘要与 `/ledger --json` 仍应可用。
 *
 * @param {{missing: object[]}} probe
 * @returns {{ledger: boolean, surface: boolean, route: boolean, pricing: boolean}}
 */
export function contextsFrom(probe) {
  const out = { ledger: true, surface: true, route: true, pricing: true }
  for (const seam of probe?.missing ?? []) {
    out[seam.context] = false
  }
  return out
}

/**
 * 构造审计条目（`kind: 'seam-missing'`）。
 *
 * 一个缺接缝一条，不合并：`reason` 里带具体缺失后果，
 * 合并会丢掉「缺了哪个」这一最关键的信息。
 */
export function seamAuditEntries(probe, { at = new Date().toISOString(), actor = 'system' } = {}) {
  return (probe?.missing ?? []).map((seam, i) => ({
    id: `seam-missing:${at}:${i + 1}`,
    at,
    kind: 'seam-missing',
    actor,
    reason: `${seam.name} 缺失：${seam.missing}`,
    detail: {
      seam: seam.name,
      context: seam.context,
      consequence: seam.missing,
    },
  }))
}

/**
 * 一次性完成探测 + 判定 + 审计条目，供 `apply()` 调用。
 *
 * @param {object} ctx
 * @param {object} [config] 已解析的插件配置；缺省按「全部必需」处理
 * @param {object} [opts] `{ at, actor }`
 * @returns {{ok: boolean, missing: object[], contexts: object, audit: object[]}}
 */
export function assessSeams(ctx, config = {}, opts = {}) {
  const probe = probeSeams(ctx, config)
  return {
    ok: probe.ok,
    missing: probe.missing,
    contexts: contextsFrom(probe),
    audit: seamAuditEntries(probe, opts),
  }
}
