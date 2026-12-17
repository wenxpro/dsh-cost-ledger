/**
 * 展示文案国际化（zh / en）。
 *
 * 以前状态文本和面板把中文与英文术语混在一起（`按 preferred 算`、
 * `模式 接管路由（auto）`、`45 个 provider`、`execute`…）。现在所有面向用户
 * 的标签、枚举与句式都集中在这里；中文使用自然中文，英文使用完整英文。
 *
 * 约定：
 *   - 模型名、候选 id、服务商 id、错误码、契约版本等技术标识不翻译；
 *   - 可本地化的枚举（时段 / 角色 / 槽位 / 模式 / 来源 / 池状态）通过
 *     `*Label(locale, value)` 统一映射；
 *   - 面板客户端（packages/cost-ledger-client）的字典必须与这里对 head 标签
 *     和解析词保持同键同值（见 client.js 的 zh / en）。
 */

export const SUPPORTED_LOCALES = ['zh', 'en']

/** 归一化 locale：zh* → zh，其余已支持或未知语言回退 en；空值默认 zh。 */
export function normalizeLocale(value) {
  if (value == null) return 'zh'
  const s = String(value).trim().toLowerCase()
  if (s === '') return 'zh'
  if (s.startsWith('zh')) return 'zh'
  if (s.startsWith('en')) return 'en'
  return 'en'
}

const MESSAGES = {
  zh: {
    // ── 通用 / 命令 ──
    'status.title': '成本账本状态',
    'detail.sep': '── 详情 ──',
    'contract.label': '契约',
    'unknown.command': '未知子命令「{sub}」。可用：refresh、audit、export、backfill（直接 /ledger 看摘要；详情在 设置 → 成本账本）',
    'cmd.description': '成本摘要（详情在 设置 → 成本账本）；子命令：refresh、audit、export、backfill',
    'cmd.audit.empty': '暂无审计记录',
    'cmd.refresh.failed': '刷新失败',
    'cmd.refresh.done': '已重新加载价表',
    'cmd.export.failed': '导出失败',
    'cmd.export.done': '已导出',
    'cmd.backfill.failed': '回填失败',
    'cmd.backfill.done': '回填完成',

    // ── 首屏标签（与客户端字典同值） ──
    'label.today': '今日金额',
    'label.baseline': '基准',
    'label.savings': '节省',
    'label.main': '主代理',
    'label.subagent': '子代理',
    'label.unattributed': '未归因',
    'label.delegation': '委派',
    'label.source': '归属',
    'label.strategy': '策略',
    'label.issues': '要看的',
    'label.saved': '省',
    'label.extra': '多花',
    'history.title': '近 {days} 天',
    'history.range': '区间',
    'history.rangeValue': '{from} ~ {to}（{days} 天）',
    'history.total': '花费',
    'history.samples': '样本',
    'history.sampleLine': '{rows} · 可配对 {paired}（阈值 {min}，按基准组判断）',
    'history.baselines': '按基准',
    'history.baselinePart': '基准 {name}',
    'history.baselineUnknown': '未记录',
    'history.unknownValue': '实际 {actual}（{rows}，基准未知，不做节省结论）',
    'history.noShadowValue': '实际 {actual}（{rows}，无影子对比）',
    'history.baselineLine': '实际 {actual} · 基准 {shadow} · {saved}（{rows}，{sample}）',
    'history.baselineLinePartial': '实际 {actual}（可配对 {paired}，共 {rows}）· 基准 {shadow} · {saved}（{sample}）',
    'history.sampleShortEnough': '样本充足',
    'history.sampleShortInsufficient': '样本不足',
    'history.noData': '近 {days} 天暂无账本行',
    'history.dayLine': '实际 {actual}（{rows}）',
    'history.candidatePart': '候选 {name}',
    'history.chartTitlePaired': '每日花费与基准',
    'history.chartTitleActual': '每日花费',
    'history.chartSub': '{from} ~ {to} · {days} 天',
    'history.chartUnit': '单位 {unit}',
    'history.legendActual': '实际',
    'history.legendBaseline': '基准',
    'history.legendGap': '无数据',
    'history.chartNotePaired': '基准线只含可配对行 {paired}/{rows}；实际线与基准线是同一批行。图内合计：实际 {actual} · 基准 {baseline}（{chartRows} 行）。',
    'history.chartNotePairedRest': '全部花费 {actual}（{rows} 行）。',
    'history.chartNoteNoBaseline': '{unknown} 行未记录基准（其中 {shadow} 行有影子成本，但无法确认是否同一基准），暂不能画对比线；新写入的行会自动记录基准。图内合计：实际 {actual}（{rows} 行）。',
    'history.chartNoteNoPairs': '有 {known} 行记录了基准，但没有可配对的实际/基准样本，暂不能画对比线。图内合计：实际 {actual}（{rows} 行）。',
    'history.chartNoteOtherBaselines': '另有 {n} 个基准组，见「详细数据」。',
    'history.chartMoreUnits': '另有 {n} 个记账单位，见「详细数据」：{units}',
    'history.chartAria': '近 {days} 天每日花费图',
    'history.tipActual': '实际 {amount} · {rows} 行',
    'history.tipBaseline': '基准 {amount} · {rows} 行',
    'history.tipSaved': '省 {amount}',
    'history.tipExtra': '多花 {amount}',

    // ── 基准标签 ──
    'baseline.hostDefault': '不接管',
    'baseline.byBaseline': '按基准算',
    'baseline.byPreferred': '按首选路线算',

    // ── 节省 ──
    'saving.gross': '毛节省',
    'saving.rewarm': '重灌代价',
    'saving.net': '净节省',
    'saving.grossShort': '毛',
    'saving.rewarmShort': '重灌',
    'saving.netShort': '净',
    'saving.rewarmPart': '重灌 {amount}（{n} 次）',
    'saving.netIncomplete': '净 —（影子覆盖不全，不做差）',
    'saving.noShadow': '算不出（缺影子成本）',
    'saving.multiUnit': '多记账单位（{units}），不做合计',
    'saving.baselineCoverage': '{label} {amount}',
    'saving.groupLine': '实际 {actual} · {baseline} {shadow} · {saved}（{rowsText}）',
    'saving.noneShort': '省 —',
    'unit.rows': '行',
    'unit.times': '次',
    'join.dot': ' · ',
    'join.semicolon': '；',
    'join.comma': '，',
    'join.list': '、',

    // ── 代理/委派/归属 ──
    'delegation.value': '{childrenText} / {parentsText}（{rowsText}）',
    'routeSource.plugin': '插件切换',
    'routeSource.host': '宿主选择',
    'routeSource.unknown': '未归因',
    'routeSource.part': '{label} {n} 行',

    // ── 策略行/详情 ──
    'strategy.now': '当前 {window}',
    'strategy.auto': '自动',
    'strategy.locked': '锁定 {id}',
    'strategy.readonly': '只读',
    'strategy.legacyOne': '当前 {window} · 谷段 {pref} · 峰段 {rec}',
    'strategy.legacyUnconfigured': '当前 {window} · 未配置',
    'strategy.newAuto': '当前 {window} · 自动 · {role}：{order}',
    'strategy.newAutoByOrigin': '当前 {window} · 自动 · {role}：主代理 {main} / 子代理 {subagent}',
    'strategy.newLocked': '当前 {window} · 锁定 {id}',
    'strategy.newReadonly': '当前 {window} · 只读',
    'strategy.multi': '当前 {window} · {n} 个角色（见详情）',
    'strategy.legacyDetail': '谷段 {pref} / 峰段 {rec}',
    'strategy.unconfigured': '未配置',
    'strategy.unconfiguredHead': '当前 {window} · 未配置',
    'strategy.rule.offPeak': '谷段',
    'strategy.rule.peak': '峰段',
    'strategy.rule.default': '默认',
    'strategy.rule.sep': ' · ',
    'origin.main': '主代理',
    'origin.subagent': '子代理',
    'strategy.lockedPrefix': '锁定 {id} · ',
    'strategy.autoPrefix': '自动 · ',
    'strategy.readonlyPrefix': '只读 · ',
    'strategy.orderSeparator': ' / ',
    'strategy.arrow': ' → ',
    'strategy.baseline': '基准 {id}',
    'configSource.label': '配置来源',
    'configSource.preferences': '显式偏好规则',
    'configSource.legacy': '旧槽位配置（加载时编译）',
    'configSource.mixed': '混合（偏好 + 旧槽位）',
    'configSource.none': '未配置',

    // ── 时段/角色/模式等枚举 ──
    'window.offPeak': '谷段',
    'window.peak': '峰段',
    'window.unknown': '时段未知',
    'window.describe.offPeak': '谷段',
    'window.describe.peak': '峰段',
    'window.describe.none': '峰段（未配置窗口，无低谷时段）',
    'window.describe.invalid': '峰段（窗口配置非法：{errors}）',
    'window.describe.empty': '峰段（未配置低谷时段）',
    'role.execute': '执行',
    'role.design': '设计',
    'role.unknown': '未知',
    'lane.auto': '自动',
    'lane.preferred': '首选',
    'lane.recommended': '次选',
    'mode.op': '接管路由',
    'mode.opAuto': '接管路由（自动）',
    'mode.opLocked': '接管路由（锁定：{lock}）',
    'mode.readonlyManual': '只读（已手动关闭）',
    'mode.readonlyOff': '只读（模式关闭）',
    'slot.locked': '锁定 {lock}',
    'slot.auto': '自动',
    'slot.readOnly': '只读',
    'slot.preferred': '首选',
    'slot.recommended': '次选',

    // ── 详情分组/字段 ──
    'group.strategy': '策略',
    'group.windows': '时段',
    'group.ledger': '账本',
    'group.diagnostics': '诊断',
    'window.none': '暂无',
    'window.unknownValue': '{n} 行（加 window 字段之前写入）',
    'ledger.rows': '今日行数',
    'ledger.todayAmount': '今日金额',
    'ledger.unpriced': '未计价',
    'ledger.gaps': '缺口',
    'ledger.shadowCost': '影子成本',
    'ledger.todaySwitches': '今日切换',
    'ledger.rewarmCost': '重灌代价',
    'ledger.rowsValue': '{rows}（可计价 {priced}，覆盖 {pct}）',
    'ledger.unpricedValue': '{n} 行（缺价或缺规则，不按 0 计）',
    'ledger.gapsValue': '{gaps} 次 / 丢 {lost} 行{detail}',
    'ledger.gapDetail': '（最近一次 {kind}，{from} 起）',
    'ledger.noComparison': '无对比数据',
    'ledger.shadowComparable': '{parts}（{paired} 行可比）',
    'shadow.saved': '{unit} 省 {pct}%',
    'shadow.onPar': '{unit} 与{baseline}持平',
    'shadow.moreExpensive': '{unit} 比{baseline}贵 {pct}%',
    'baselineWord.preferred': '首选路线',
    'baselineWord.baseline': '基准',
    'ledger.switchCount': '{n} 次',
    'ledger.noSwitchData': '无数据（尚未发生切换）',
    'ledger.rewarmPartMain': '{switches} 次切换共 {amount}',
    'ledger.rewarmPartUnattributed': '另有 {n} 次宿主侧切换未计入',
    'ledger.rewarmPartUnpriced': '{n} 次算不出',

    // ── 诊断 ──
    'diag.mode': '模式',
    'diag.configSource': '配置来源',
    'diag.slot': '槽位',
    'diag.localTime': '本地时间',
    'diag.window': '时段',
    'diag.seams': '接缝',
    'diag.queue': '队列',
    'diag.priceTable': '价表',
    'diag.source': '来源',
    'diag.stale': '过期',
    'diag.switchStats': '切换统计',
    'diag.worstSession': '最忙会话',
    'diag.context': '上下文',
    'diag.poolCount': '{n} 个池',
    'diag.poolExpiry': '到期 {date}',
    'diag.poolNoExpiry': '无到期日',
    'seam.complete': '齐全',
    'seam.missing': '缺 {n} 个：{names}',
    'queue.line': '{pending} 待写 / 已写 {written} / 丢弃 {dropped}',
    'price.unloaded': '未加载（无法计价的行成本为空，不按 0 计）',
    'price.loaded': '{providers} 个服务商 / {rules} 条规则 / {models} 个模型',
    'source.host-catalog': '宿主目录',
    'source.manual': '手动价表',
    'source.scraped': '抓取缓存',
    'stale.item': '{provider}（{code}）',
    'stability.none': '无数据（尚未发生切换）',
    'stability.rateNone': '无数据',
    'stability.line': '{ok} 成功 / {fail} 失败 / 共 {attempts} 次（失败率 {rate}）',
    'stability.worst': '{hash} 切换 {n} 次',
    'occ.unknown': '未知',
    'occ.noData': '无数据（宿主尚未报告用量）',
    'occ.noWindow': '{tokens}（容量未声明）',
    'occ.line': '{tokens} / {window}（{pct}%）',
    'pool.active': '可用',
    'pool.expiring': '即将到期',
    'pool.expired': '已过期',
    'pool.disabled': '已停用',

    // ── 异常清单 ──
    'issue.unpriced': '{n} 行未计价',
    'issue.gaps': '缺口 {n} 次',
    'issue.seams': '接缝缺 {n} 项',
    'issue.stale': '有价表过期',
    'issue.failureRate': '切换失败率 {pct}%',
    'issue.queueDropped': '队列丢弃 {n} 行',

    // ── 摘要 ──
    'summary.line': '成本账本 今日 {amount}（{rows} 行）· 谷段 {off} · 峰段 {peak}',
    'summary.none': '暂无',
    'summary.rows': '{n} 行',
    'summary.noIssues': '无异常',
    'summary.issues': '要看的：{list}',
    'summary.hint': '完整数据在 设置 → 成本账本',
  },
  en: {
    'status.title': 'cost-ledger status',
    'detail.sep': '── Details ──',
    'contract.label': 'Contract',
    'unknown.command': 'Unknown subcommand "{sub}". Available: refresh, audit, export, backfill (run /ledger for the summary; details in Settings → Cost ledger)',
    'cmd.description': 'Cost summary (details in Settings → Cost ledger); subcommands: refresh, audit, export, backfill',
    'cmd.audit.empty': 'No audit entries yet',
    'cmd.refresh.failed': 'Refresh failed',
    'cmd.refresh.done': 'Price table reloaded',
    'cmd.export.failed': 'Export failed',
    'cmd.export.done': 'Exported',
    'cmd.backfill.failed': 'Backfill failed',
    'cmd.backfill.done': 'Backfill complete',

    'label.today': 'Today',
    'label.baseline': 'Baseline',
    'label.savings': 'Savings',
    'label.main': 'Main agent',
    'label.subagent': 'Subagent',
    'label.unattributed': 'Unattributed',
    'label.delegation': 'Delegation',
    'label.source': 'Source',
    'label.strategy': 'Strategy',
    'label.issues': 'Attention',
    'label.saved': 'saved',
    'label.extra': 'extra',
    'history.title': 'Last {days} days',
    'history.range': 'Range',
    'history.rangeValue': '{from} ~ {to} ({days} days)',
    'history.total': 'Spend',
    'history.samples': 'Sample',
    'history.sampleLine': '{rows} · {paired} paired (threshold {min}, judged per baseline)',
    'history.baselines': 'By baseline',
    'history.baselinePart': 'baseline {name}',
    'history.baselineUnknown': 'not recorded',
    'history.unknownValue': 'actual {actual} ({rows}; baseline unknown, no savings conclusion)',
    'history.noShadowValue': 'actual {actual} ({rows}; no shadow comparison)',
    'history.baselineLine': 'actual {actual} · baseline {shadow} · {saved} ({rows}, {sample})',
    'history.baselineLinePartial': 'actual {actual} (paired {paired} of {rows}) · baseline {shadow} · {saved} ({sample})',
    'history.sampleShortEnough': 'enough samples',
    'history.sampleShortInsufficient': 'insufficient samples',
    'history.noData': 'No ledger rows in the last {days} days',
    'history.dayLine': 'actual {actual} ({rows})',
    'history.candidatePart': 'candidate {name}',
    'history.chartTitlePaired': 'Daily spend vs baseline',
    'history.chartTitleActual': 'Daily spend',
    'history.chartSub': '{from} ~ {to} · {days} days',
    'history.chartUnit': 'unit {unit}',
    'history.legendActual': 'actual',
    'history.legendBaseline': 'baseline',
    'history.legendGap': 'no data',
    'history.chartNotePaired': 'Baseline line only includes paired rows {paired}/{rows}; both lines use the same rows. In-chart totals: actual {actual} · baseline {baseline} ({chartRows} rows).',
    'history.chartNotePairedRest': 'All spend {actual} ({rows} rows).',
    'history.chartNoteNoBaseline': '{unknown} rows have no baseline ({shadow} have shadow cost, but it cannot be confirmed as the same baseline), so no comparison line is drawn; new rows will record baseline automatically. In-chart total: actual {actual} ({rows} rows).',
    'history.chartNoteNoPairs': '{known} rows recorded a baseline, but there are no paired actual/baseline samples, so no comparison line is drawn. In-chart total: actual {actual} ({rows} rows).',
    'history.chartNoteOtherBaselines': 'See {n} more baseline group(s) in Details.',
    'history.chartMoreUnits': 'See {n} more unit(s) in Details: {units}',
    'history.chartAria': 'Daily spend chart for the last {days} days',
    'history.tipActual': 'actual {amount} · {rows} rows',
    'history.tipBaseline': 'baseline {amount} · {rows} rows',
    'history.tipSaved': 'saved {amount}',
    'history.tipExtra': 'extra {amount}',

    'baseline.hostDefault': 'Host default',
    'baseline.byBaseline': 'By baseline',
    'baseline.byPreferred': 'By preferred',

    'saving.gross': 'Gross saving',
    'saving.rewarm': 'Re-warm cost',
    'saving.net': 'Net saving',
    'saving.grossShort': 'gross',
    'saving.rewarmShort': 're-warm',
    'saving.netShort': 'net',
    'saving.rewarmPart': 're-warm {amount} ({n}×)',
    'saving.netIncomplete': 'net — (shadow coverage incomplete)',
    'saving.noShadow': 'unavailable (missing shadow cost)',
    'saving.multiUnit': 'multiple billing units ({units}); not summed',
    'saving.baselineCoverage': '{label} {amount}',
    'saving.groupLine': 'actual {actual} · {baseline} {shadow} · {saved} ({rowsText})',
    'saving.noneShort': 'saved —',
    'unit.rows': 'rows',
    'unit.times': 'times',
    'join.dot': ' · ',
    'join.semicolon': '; ',
    'join.comma': ', ',
    'join.list': ', ',

    'delegation.value': '{childrenText} / {parentsText} ({rowsText})',
    'routeSource.plugin': 'Plugin switch',
    'routeSource.host': 'Host selection',
    'routeSource.unknown': 'Unattributed',
    'routeSource.part': '{label} {n} rows',

    'strategy.now': 'now {window}',
    'strategy.auto': 'auto',
    'strategy.locked': 'locked {id}',
    'strategy.readonly': 'read-only',
    'strategy.legacyOne': 'now {window} · off-peak {pref} · peak {rec}',
    'strategy.legacyUnconfigured': 'now {window} · not configured',
    'strategy.newAuto': 'now {window} · auto · {role}: {order}',
    'strategy.newAutoByOrigin': 'now {window} · auto · {role}: main {main} / subagent {subagent}',
    'strategy.newLocked': 'now {window} · locked {id}',
    'strategy.newReadonly': 'now {window} · read-only',
    'strategy.multi': 'now {window} · {n} roles (see details)',
    'strategy.legacyDetail': 'off-peak {pref} / peak {rec}',
    'strategy.unconfigured': 'not configured',
    'strategy.unconfiguredHead': 'now {window} · not configured',
    'strategy.rule.offPeak': 'off-peak',
    'strategy.rule.peak': 'peak',
    'strategy.rule.default': 'default',
    'strategy.rule.sep': ' · ',
    'origin.main': 'main',
    'origin.subagent': 'subagent',
    'strategy.lockedPrefix': 'locked {id} · ',
    'strategy.autoPrefix': 'auto · ',
    'strategy.readonlyPrefix': 'read-only · ',
    'strategy.orderSeparator': ' / ',
    'strategy.arrow': ' → ',
    'strategy.baseline': 'baseline {id}',
    'configSource.label': 'Config source',
    'configSource.preferences': 'explicit preferences',
    'configSource.legacy': 'legacy slots (compiled on load)',
    'configSource.mixed': 'mixed (preferences + legacy slots)',
    'configSource.none': 'not configured',

    'window.offPeak': 'off-peak',
    'window.peak': 'peak',
    'window.unknown': 'Unknown window',
    'window.describe.offPeak': 'off-peak',
    'window.describe.peak': 'peak',
    'window.describe.none': 'peak (no windows configured; no off-peak periods)',
    'window.describe.invalid': 'peak (invalid window configuration: {errors})',
    'window.describe.empty': 'peak (no off-peak periods configured)',
    'role.execute': 'execute',
    'role.design': 'design',
    'role.unknown': 'unknown',
    'lane.auto': 'auto',
    'lane.preferred': 'preferred',
    'lane.recommended': 'recommended',
    'mode.op': 'routing enabled',
    'mode.opAuto': 'routing enabled (auto)',
    'mode.opLocked': 'routing enabled (locked: {lock})',
    'mode.readonlyManual': 'read-only (manually disabled)',
    'mode.readonlyOff': 'read-only (mode off)',
    'slot.locked': 'locked {lock}',
    'slot.auto': 'auto',
    'slot.readOnly': 'read-only',
    'slot.preferred': 'preferred',
    'slot.recommended': 'recommended',

    'group.strategy': 'Strategy',
    'group.windows': 'Windows',
    'group.ledger': 'Ledger',
    'group.diagnostics': 'Diagnostics',
    'window.none': 'none',
    'window.unknownValue': '{n} rows (written before the window field existed)',
    'ledger.rows': 'Today rows',
    'ledger.todayAmount': 'Today amount',
    'ledger.unpriced': 'Unpriced',
    'ledger.gaps': 'Gaps',
    'ledger.shadowCost': 'Shadow cost',
    'ledger.todaySwitches': 'Switches today',
    'ledger.rewarmCost': 'Re-warm cost',
    'ledger.rowsValue': '{rows} ({priced} priced, {pct} covered)',
    'ledger.unpricedValue': '{n} rows (missing price/rule; not counted as zero)',
    'ledger.gapsValue': '{gaps} times / {lost} rows lost{detail}',
    'ledger.gapDetail': ' (last {kind}, from {from})',
    'ledger.noComparison': 'no comparison data',
    'ledger.shadowComparable': '{parts} ({paired} comparable rows)',
    'shadow.saved': '{unit} saved {pct}%',
    'shadow.onPar': '{unit} on par with {baseline}',
    'shadow.moreExpensive': '{unit} {pct}% more expensive than {baseline}',
    'baselineWord.preferred': 'preferred',
    'baselineWord.baseline': 'baseline',
    'ledger.switchCount': '{n} times',
    'ledger.noSwitchData': 'no data (no switches yet)',
    'ledger.rewarmPartMain': 're-warm total {amount} ({switches}×)',
    'ledger.rewarmPartUnattributed': '{n} host-side switches excluded',
    'ledger.rewarmPartUnpriced': '{n} unpriced',

    'diag.mode': 'Mode',
    'diag.configSource': 'Config source',
    'diag.slot': 'Slot',
    'diag.localTime': 'Local time',
    'diag.window': 'Window',
    'diag.seams': 'Seams',
    'diag.queue': 'Queue',
    'diag.priceTable': 'Price table',
    'diag.source': 'Source',
    'diag.stale': 'Stale',
    'diag.switchStats': 'Switch stats',
    'diag.worstSession': 'Busiest session',
    'diag.context': 'Context',
    'diag.poolCount': '{n} pools',
    'diag.poolExpiry': 'expires {date}',
    'diag.poolNoExpiry': 'no expiry',
    'seam.complete': 'complete',
    'seam.missing': 'missing {n}: {names}',
    'queue.line': '{pending} pending / {written} written / {dropped} dropped',
    'price.unloaded': 'not loaded (unpriced rows have no cost; not counted as zero)',
    'price.loaded': '{providers} providers / {rules} rules / {models} models',
    'source.host-catalog': 'host catalog',
    'source.manual': 'manual',
    'source.scraped': 'scraped cache',
    'stale.item': '{provider} ({code})',
    'stability.none': 'no data (no switches yet)',
    'stability.rateNone': 'no data',
    'stability.line': '{ok} succeeded / {fail} failed / {attempts} total (failure rate {rate})',
    'stability.worst': '{hash} switched {n} times',
    'occ.unknown': 'unknown',
    'occ.noData': 'no data (host has not reported usage)',
    'occ.noWindow': '{tokens} (context window not declared)',
    'occ.line': '{tokens} / {window} ({pct}%)',
    'pool.active': 'active',
    'pool.expiring': 'expiring',
    'pool.expired': 'expired',
    'pool.disabled': 'disabled',

    'issue.unpriced': '{n} unpriced rows',
    'issue.gaps': '{n} gaps',
    'issue.seams': '{n} seams missing',
    'issue.stale': 'stale price table',
    'issue.failureRate': 'switch failure rate {pct}%',
    'issue.queueDropped': '{n} rows dropped from queue',

    'summary.line': 'cost-ledger today {amount} ({rows} rows) · off-peak {off} · peak {peak}',
    'summary.none': 'none',
    'summary.rows': '{n} rows',
    'summary.noIssues': 'no issues',
    'summary.issues': 'Attention: {list}',
    'summary.hint': 'Full data in Settings → Cost ledger',
  },
}

/** 基础翻译函数：{name} 插值；缺失键回退 en 再回退键名。 */
export function translate(locale, key, vars) {
  const loc = normalizeLocale(locale)
  const template = MESSAGES[loc]?.[key] ?? MESSAGES.en[key] ?? key
  if (vars == null) return template
  return template.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m))
}

/** 绑定 locale 的 t(key, vars)；`t.locale` 供需要单位/标点的调用方读取。 */
export function makeT(locale) {
  const loc = normalizeLocale(locale)
  const t = (key, vars) => translate(loc, key, vars)
  t.locale = loc
  return t
}

export function roleLabel(locale, role) {
  const key = `role.${role}`
  const out = translate(locale, key)
  return out === key ? String(role ?? '') : out
}

export function windowLabel(locale, window) {
  const key = `window.${window}`
  const out = translate(locale, key)
  return out === key ? String(window ?? '') : out
}

export function poolStateLabel(locale, state) {
  const key = `pool.${state}`
  const out = translate(locale, key)
  return out === key ? String(state ?? '') : out
}

export function sourceLabel(locale, source) {
  return String(source ?? '').split(' + ').map((part) => {
    const key = `source.${part}`
    const out = translate(locale, key)
    return out === key ? part : out
  }).join(' + ')
}

/** 记账单位显示名：中文把 usd 写成「美元」，英文写 ISO 代码 USD；其余单位保持原样。 */
export function unitLabel(locale, unit) {
  if (unit === 'usd') return normalizeLocale(locale) === 'zh' ? '美元' : 'USD'
  return String(unit ?? '')
}

/** 服务端 locale 列表（测试与文档用）。 */
export const localeMessages = MESSAGES
