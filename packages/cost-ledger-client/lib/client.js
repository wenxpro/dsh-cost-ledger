/**
 * Cost ledger 设置页，浏览器半侧（lazy-CJS bundle）。
 *
 * 文件形态由宿主 `dsh-client-modules` 规定：一段脚本，向页面的模块加载器
 * 登记包名与 `factory(require)`；不是 ESM，不能有顶层 import/export
 * （见 client-modules 文档「bundle 路由与 index 注入」与 `__ModuleLoader__.load` 契约）。
 *
 * 挂载点：`settings.section`（ui-settings 声明的 root list slot）。
 *
 * 取数路径（ADR-0015）：`ctx.remote.commands.execute(sessionId, '/ledger --json --locale <id>', [])`。
 * `/ledger` 面向用户只输出简短摘要（不再有 `/ledger status` 全文）；面板取的是
 * 服务端 `buildPanelData()` 生成的结构化 JSON（契约 `dcl-panel/1`），
 * 不再解析人类可读文本。为什么仍走宿主命令而不自建 Remote：`ctx.remote` 的
 * namespace 是宿主构建期生成的产物（见 api-remotes README「构建边界」），
 * 第三方包无法新增。
 *
 * 按官方 Slots 文档的三条约束组织代码：
 *
 * 1. **组件不接收 ctx。** 服务留在 `apply` 作用域里，只向组件投影 callback
 *    （注册项的 `inject` face）。早期版本用模块级 `ctxRef` 让组件直接读
 *    `ctx.remote`，能跑但违反文档约定，也让组件无法独立测试。
 * 2. **槽位注册必须在 `ctx.inject([...], scope => ...)` 里做。** 根作用域读
 *    `ctx.remote` 会抛 `cannot get property "remote" without inject`——
 *    顶层 `inject` 只覆盖 `apply` 本身，不覆盖之后渲染的回调。
 * 3. **激活期不要读服务属性。** 早期版本在 `apply` 里读 `ctx.remote`，
 *    整个 apply 静默中断，槽位永远注册不上，界面上没有报错。
 *
 * 样式：只用宿主 `body` 上真实存在的设计令牌（已逐个核对运行时取值）。
 */
window.__ModuleLoader__.load({
  id: '@wenxpro/dsh-cost-ledger-client',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const React = require('react')
    const h = React.createElement

    const NS = 'costLedger'
    const PANEL_CONTRACT = 'dcl-panel/2'

    const en = {
      locale: 'en',
      nav: 'Cost ledger',
      title: 'Cost ledger',
      intro: 'Picks models by time window and main/subagent preference, and keeps a traceable cost ledger.',
      refresh: 'Refresh',
      contractMismatch: 'Panel version mismatch — please update the plugin',
      session: 'Session',
      noSession: 'No active session. Open a conversation first; this page reads the status through that session.',
      loading: 'Reading…',
      failed: 'Failed to read /ledger',
      empty: 'The command returned no output.',
      unavailable: 'Cost ledger is not loaded in this deployment.',

      // 与 server/src/plugin/i18n.js 的 en 字典保持同键同值（面板 UI 片段）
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
      'detail.sep': '── Details ──',
      'baseline.hostDefault': 'Host default',
      'baseline.byBaseline': 'By baseline',
      'baseline.byPreferred': 'By preferred',
      'saving.gross': 'Gross saving',
      'saving.rewarm': 'Re-warm cost',
      'saving.net': 'Net saving',
      'saving.grossShort': 'gross',
      'saving.rewarmShort': 're-warm',
      'saving.netShort': 'net',
      'saving.noneShort': 'saved —',
      'group.actual': 'actual',
      'ui.today': 'Today',
      'ui.grossSaving': 'Gross saving',
      'ui.rewarmCost': 'Re-warm cost',
      'ui.netSaving': 'Net saving',
      'unit.rows': 'rows',
      'section.breakdown': 'Breakdown',
      'section.overview': 'Overview',
      'group.strategy': 'Strategy',
      'strategy.quickLabel': 'Routing strategy',
      'strategy.baseline': 'baseline {id}',
      'configSource.label': 'Config source',
      'configSource.preferences': 'explicit preferences',
      'configSource.legacy': 'legacy slots (compiled on load)',
      'configSource.mixed': 'mixed (preferences + legacy slots)',
      'configSource.none': 'not configured',
      'origin.main': 'Main agent',
      'origin.subagent': 'Subagent',
      'config.title': 'Routing mode',
      'config.mode.auto': 'Auto',
      'config.mode.locked': 'Locked',
      'config.mode.off': 'Read-only',
      'config.mode.auto.hint': 'Follow the time window and preference rules',
      'config.mode.locked.hint': 'Always use the locked candidate',
      'config.mode.off.hint': 'Do not switch models automatically',
      'config.lock': 'Locked candidate',
      'config.saved': 'Saved; applies from the next turn/session',
      'config.saveFailed': 'Save failed; configuration not applied',
      'config.readonly': 'Read-only (configuration not writable)',
      'section.details': 'Details',
      'section.historyDetail': 'Last 30 days details',
      'section.historyBaselines': 'By baseline',
      'section.historyDays': 'By day',
      'section.historyCandidates': 'By candidate',
      'timeline.totalKicker': 'Last 30 days spend',
      'timeline.metaEmptyToday': '{rows} rows · {days} days with data · no calls today',
      'timeline.metaToday': '{rows} rows · {days} days with data · today {amount} ({todayRows} rows)',
      'timeline.deltaKnownMore': 'Baseline · {amount} more',
      'timeline.deltaKnownLess': 'Baseline · {amount} saved',
      'timeline.deltaKnownEven': 'Baseline · on par',
      'timeline.deltaKnownSub': '{rows} rows',
      'config.lockSelected': 'Selected {id} · {price}',
      'strategy.rulesTitle': 'Effective rules',
      'strategy.pos.first': 'First',
      'strategy.pos.second': 'Fallback',
      'strategy.pos.nth': 'Fallback {n}',
      'strategy.baselineTag': 'Baseline',
      'strategy.subagentDiffers': 'Subagent rules differ from the main agent; this table shows the main agent.',
      'config.priceLine': 'in {input} · out {output} / 1M',
      'group.diag': 'Diagnostics',
      'join.semicolon': '; ',
      'join.comma': ', ',
      'join.list': ', ',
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
      'err.bridgeRejected': 'command bridge rejected the call',
      'err.unknownCommand': 'unknown command: /ledger --json',
      'err.triedSessions': ' (tried {n} sessions)',
    }

    const zh = {
      locale: 'zh',
      nav: '成本账本',
      title: '成本账本',
      intro: '按时段与主/子代理偏好选模型，并记录可回溯的成本账本。',
      contractMismatch: '面板版本不匹配，请升级插件',
      noSession: '没有活动会话。请先打开一个对话；本页通过该会话读取状态。',
      loading: '读取中…',
      failed: '读取 /ledger 失败',
      empty: '命令没有返回内容。',
      unavailable: '本部署未加载成本账本插件。',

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
      'detail.sep': '── 详情 ──',
      'baseline.hostDefault': '不接管',
      'baseline.byBaseline': '按基准算',
      'baseline.byPreferred': '按首选路线算',
      'saving.gross': '毛节省',
      'saving.rewarm': '重灌代价',
      'saving.net': '净节省',
      'saving.grossShort': '毛',
      'saving.rewarmShort': '重灌',
      'saving.netShort': '净',
      'saving.noneShort': '省 —',
      'group.actual': '实际',
      'ui.today': '今日',
      'ui.grossSaving': '毛节省',
      'ui.rewarmCost': '重灌代价',
      'ui.netSaving': '净节省',
      'unit.rows': '行',
      'section.breakdown': '今日分账',
      'section.overview': '概览',
      'group.strategy': '策略',
      'strategy.quickLabel': '路由策略',
      'strategy.baseline': '基准 {id}',
      'configSource.label': '配置来源',
      'configSource.preferences': '显式偏好规则',
      'configSource.legacy': '旧槽位配置（加载时编译）',
      'configSource.mixed': '混合（偏好 + 旧槽位）',
      'configSource.none': '未配置',
      'origin.main': '主代理',
      'origin.subagent': '子代理',
      'config.title': '路由模式',
      'config.mode.auto': '自动',
      'config.mode.locked': '锁定',
      'config.mode.off': '只读',
      'config.mode.auto.hint': '按时段与偏好规则选路',
      'config.mode.locked.hint': '固定使用锁定候选',
      'config.mode.off.hint': '不自动切换模型',
      'config.lock': '锁定候选',
      'config.saved': '已保存，下一轮/新会话生效',
      'config.saveFailed': '保存失败，配置未生效',
      'config.readonly': '只读（配置不可写）',
      'section.details': '详细数据',
      'section.historyDetail': '近 30 天明细',
      'section.historyBaselines': '按基准',
      'section.historyDays': '按日',
      'section.historyCandidates': '按候选',
      'timeline.totalKicker': '近 30 天花费',
      'timeline.metaEmptyToday': '{rows} 行 · {days} 天有数据 · 今天暂无调用',
      'timeline.metaToday': '{rows} 行 · {days} 天有数据 · 今日 {amount}（{todayRows} 行）',
      'timeline.deltaKnownMore': '基准 · 多花 {amount}',
      'timeline.deltaKnownLess': '基准 · 省 {amount}',
      'timeline.deltaKnownEven': '基准 · 持平',
      'timeline.deltaKnownSub': '{rows} 行',
      'config.lockSelected': '已选 {id} · {price}',
      'strategy.rulesTitle': '生效规则',
      'strategy.pos.first': '优先',
      'strategy.pos.second': '备选',
      'strategy.pos.nth': '备选{n}',
      'strategy.baselineTag': '基准',
      'strategy.subagentDiffers': '子代理的规则与主代理不同，本表按主代理展示。',
      'config.priceLine': '输入 {input} · 输出 {output} / 1M',
      'group.diag': '诊断',
      'join.semicolon': '；',
      'join.comma': '，',
      'join.list': '、',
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
      'err.bridgeRejected': '命令桥接拒绝了调用',
      'err.unknownCommand': '未知命令：/ledger --json',
      'err.triedSessions': '（试过 {n} 个会话）',
    }

    /** 无 t 函数上下文（如 readStatus）时按 locale 取字典。 */
    function formatMessage(locale, key, vars) {
      const dict = String(locale || '').toLowerCase().startsWith('en') ? en : zh
      const template = dict[key] ?? en[key] ?? key
      if (vars == null) return template
      return template.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m))
    }

    /**
     * 样式只用宿主主题令牌（在 `dsh@0.2.2-rc.5` / desktop 应用包里逐个核对过）：
     *   --dsw-alias-label-primary / -secondary / -tertiary   文本层级
     *   --dsw-alias-border-l1 / -l2 / -l4                    描边与分隔线
     *   --dsw-alias-settings-card-fill / -stroke             设置卡片底与描边（同宿主设置页）
     *   --dsw-alias-state-business-primary / -tertiary       品牌蓝强调（图表、进度、图标）
     *   --dsw-alias-state-success-primary / -tertiary        成功/节省色调
     *   --dsw-alias-state-warn-primary / -tertiary / -label  告警色调
     *   --dsw-alias-state-error-primary                      错误色
     *   --dsw-alias-tooltip-bg / -label                      图表提示浮层
     *   --dsw-radius-md / -lg、--dsw-shadow-lv1 / -lv2       圆角与阴影
     *   --dsw-focus-ring-width / -color                      焦点环
     *   --ds-font-family-code                                等宽字体
     *
     * 视觉语言：浅灰蓝画布 + 白色悬浮卡片（iOS 分组列表 / Apple Health）——
     * 纯色 Hero 大数字卡、圆角方形图标徽章、品牌蓝进度条、蓝色折线加纯色
     * 半透明面积、彩色状态徽标、概览标签、策略摘要卡 + 逐行路线 chip、
     * 合并在一张卡片里的明细分组与披露式诊断。**不使用任何渐变**（线性/径向/
     * 重复渐变都禁用，虚线图例用 border-top）。层级靠字号/字重/留白/色调区分；
     * 不写死颜色值，浅色/深色共用同一套令牌。
     */
    const CSS = `
.dcl-section {
  max-width: 760px; color: var(--dsw-alias-label-primary);
  display: flex; flex-direction: column;
  padding: 14px 16px 12px; border-radius: 24px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
}
.dcl-heading { margin: 0; font-size: 24px; font-weight: 700; line-height: 1.25; letter-spacing: -0.025em; }
.dcl-intro { margin: 3px 0 10px; font-size: 12.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.dcl-body { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dcl-notice { margin: 12px 0 0; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.dcl-error { color: var(--dsw-alias-state-error-primary); }
.dcl-issue {
  border: .5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, transparent);
  border-radius: var(--dsw-radius-md); padding: 10px 12px;
  font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-state-warn-tertiary);
}

/* 分组卡片：白底、细描边、轻阴影，置于浅灰蓝画布上 */
.dcl-card {
  background: var(--dsw-alias-settings-card-fill);
  border: .5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-lg);
  box-shadow: var(--dsw-shadow-lv1);
}
.dcl-card-pad { padding: 14px 16px; }

/* 圆角方形图标徽章（iOS 设置风格） */
.dcl-icon { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 24px; height: 24px; border-radius: 7px; }
.dcl-icon-lg { width: 32px; height: 32px; border-radius: 10px; }
.dcl-icon-svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
.dcl-icon-lg .dcl-icon-svg { width: 18px; height: 18px; }
.dcl-icon-fill { fill: currentColor; stroke: none; }
.dcl-icon-blue { background: var(--dsw-alias-state-business-tertiary); color: var(--dsw-alias-state-business-primary); }
.dcl-icon-green { background: var(--dsw-alias-state-success-tertiary); color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 65%, var(--dsw-alias-label-primary)); }
.dcl-icon-amber { background: var(--dsw-alias-state-warn-tertiary); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 72%, var(--dsw-alias-label-primary)); }
.dcl-icon-neutral { background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); color: var(--dsw-alias-label-secondary); }

/* 首屏 Hero：今日金额、节省分量小卡（纯色，无渐变/柔光） */
.dcl-gain { padding: 16px; }
.dcl-gain-head { display: flex; align-items: center; gap: 10px; }
.dcl-gain-k { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.dcl-gain-rows {
  margin-left: auto; padding: 3px 9px; border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
  font-size: 11.5px; line-height: 1.4; color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
.dcl-gain-rows:empty { display: none; }
.dcl-gain-v { margin-top: 12px; font-size: 38px; font-weight: 700; line-height: 1.08; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.dcl-gain-base { margin-top: 6px; font-size: 13px; line-height: 1.45; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dcl-chips { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 14px; }
.dcl-chip {
  min-width: 0; padding: 9px 10px 10px; border-radius: 12px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 4.5%, transparent);
  border: .5px solid color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
}
.dcl-chip:last-child {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 9%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);
}
.dcl-chip-k { font-size: 10.5px; line-height: 1.35; color: var(--dsw-alias-label-tertiary); }
.dcl-chip-v { margin-top: 3px; font-size: 14px; font-weight: 700; line-height: 1.3; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dcl-chip:last-child .dcl-chip-v { color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 82%, var(--dsw-alias-label-primary)); }
.dcl-chip-v.is-empty, .dcl-chip:last-child .dcl-chip-v.is-empty { color: var(--dsw-alias-label-tertiary); font-weight: 500; }

/* 分账卡 */
.dcl-section-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.dcl-section-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.dcl-agents { display: grid; grid-template-columns: 84px minmax(64px, 1fr) 92px 108px; gap: 11px 12px; align-items: center; margin: 0; }
.dcl-agent-label { font-size: 13px; color: var(--dsw-alias-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dcl-agent-track { height: 7px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent); border-radius: 999px; overflow: hidden; }
.dcl-agent-fill { display: block; height: 100%; background: var(--dsw-alias-state-business-primary); border-radius: 999px; }
.dcl-agent-actual { font-size: 13px; font-weight: 600; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--dsw-alias-label-primary); }
.dcl-agent-saving { font-size: 13px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
.dcl-agent-saving.is-empty { color: var(--dsw-alias-label-tertiary); }

/* 近 30 天卡片与图表 */
.dcl-history-group { padding: 10px 16px 8px; }
.dcl-group-h { display: flex; align-items: center; gap: 8px; margin: 0 0 8px; font-size: 14px; font-weight: 600; line-height: 1.4; color: var(--dsw-alias-label-primary); }
.dcl-charts { display: flex; flex-direction: column; gap: 10px; }
.dcl-chart-card { padding: 2px 0 0; }
.dcl-chart-card + .dcl-chart-card { margin-top: 2px; padding-top: 12px; border-top: .5px solid var(--dsw-alias-border-l2); }
.dcl-chart-head { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
.dcl-chart-head > div:first-child { min-width: 0; }
.dcl-chart-title { font-size: 16px; font-weight: 700; line-height: 1.35; letter-spacing: -0.01em; color: var(--dsw-alias-label-primary); }
.dcl-chart-sub { margin-top: 2px; font-size: 11px; line-height: 1.45; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dcl-chart-badges { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-start; }
.dcl-chart-badge { font-size: 11px; font-weight: 500; line-height: 1.4; padding: 3px 9px; border-radius: 999px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.dcl-chart-badge.is-paired { background: var(--dsw-alias-state-business-tertiary); color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 80%, var(--dsw-alias-label-primary)); }
.dcl-chart-badge.is-warn { background: var(--dsw-alias-state-warn-tertiary); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 68%, var(--dsw-alias-label-primary)); }
.dcl-chart-badge.is-success { background: var(--dsw-alias-state-success-tertiary); color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 60%, var(--dsw-alias-label-primary)); }
.dcl-chart-badge.is-neutral { background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); color: var(--dsw-alias-label-secondary); }
.dcl-chart { display: grid; grid-template-columns: 58px 1fr; grid-template-rows: 150px auto; margin-top: 6px; }
.dcl-chart-y { position: relative; height: 150px; }
.dcl-chart-ylabel { position: absolute; right: 8px; transform: translateY(-50%); font-size: 10px; line-height: 1; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dcl-chart-plot { position: relative; height: 150px; min-width: 0; }
.dcl-chart-grid, .dcl-chart-lines { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; pointer-events: none; }
.dcl-chart-grid line { stroke: var(--dsw-alias-border-l2); stroke-width: 1; vector-effect: non-scaling-stroke; }
.dcl-chart-grid line:first-child { stroke: var(--dsw-alias-label-tertiary); opacity: .35; }
.dcl-chart-area { fill: var(--dsw-alias-state-business-primary); fill-opacity: .09; }
.dcl-chart-line { fill: none; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.dcl-chart-line.actual { stroke: var(--dsw-alias-state-business-primary); stroke-width: 3; }
.dcl-chart-line.baseline { stroke: var(--dsw-alias-label-tertiary); stroke-width: 2; stroke-dasharray: 5 4; opacity: .9; }
.dcl-chart-dot { position: absolute; width: 8px; height: 8px; border-radius: 50%; transform: translate(-50%, -50%); pointer-events: none; box-sizing: border-box; }
.dcl-chart-dot.actual { background: var(--dsw-alias-state-business-primary); box-shadow: 0 0 0 2px var(--dsw-alias-settings-card-fill); }
.dcl-chart-dot.baseline { width: 7px; height: 7px; background: var(--dsw-alias-settings-card-fill); border: 1.5px solid var(--dsw-alias-label-tertiary); }
.dcl-chart-hit { position: absolute; top: 0; height: 100%; transform: translateX(-50%); outline: none; }
.dcl-chart-hit.is-first { transform: translateX(0); }
.dcl-chart-hit.is-last { transform: translateX(-100%); }
.dcl-chart-guide { position: absolute; top: 0; bottom: 0; left: 50%; width: 1px; background: var(--dsw-alias-label-tertiary); opacity: 0; pointer-events: none; }
.dcl-chart-hit:focus .dcl-chart-guide, .dcl-chart-hit:hover .dcl-chart-guide { opacity: .55; }
.dcl-chart-hit:focus-visible .dcl-chart-guide { background: var(--dsw-focus-ring-color); opacity: 1; }
.dcl-chart-hit.is-first .dcl-chart-guide { left: 0; }
.dcl-chart-hit.is-last .dcl-chart-guide { left: auto; right: 0; }
.dcl-chart-tip {
  display: none; position: absolute; top: var(--tip-y); left: 50%;
  transform: translate(-50%, calc(-100% - 10px));
  min-width: 168px; padding: 8px 10px; border-radius: 10px;
  background: var(--dsw-alias-tooltip-bg); color: var(--dsw-alias-tooltip-label);
  border: 0; box-shadow: var(--dsw-shadow-lv2);
  font-size: 11px; line-height: 1.55; z-index: 3; pointer-events: none;
}
.dcl-chart-tip-date { display: block; font-weight: 600; margin-bottom: 1px; }
.dcl-chart-tip span { display: block; white-space: nowrap; }
.dcl-chart-tip .is-muted { opacity: .65; }
.dcl-chart-hit:hover .dcl-chart-tip, .dcl-chart-hit:focus .dcl-chart-tip { display: block; }
.dcl-chart-hit.is-top .dcl-chart-tip { transform: translate(-50%, 10px); }
.dcl-chart-hit.is-first .dcl-chart-tip { left: 0; transform: translate(0, calc(-100% - 10px)); }
.dcl-chart-hit.is-first.is-top .dcl-chart-tip { transform: translate(0, 10px); }
.dcl-chart-hit.is-last .dcl-chart-tip { left: auto; right: 0; transform: translate(0, calc(-100% - 10px)); }
.dcl-chart-hit.is-last.is-top .dcl-chart-tip { transform: translate(0, 10px); }
.dcl-chart-x { grid-column: 2; position: relative; height: 18px; margin-top: 4px; }
.dcl-chart-xlabel { position: absolute; transform: translateX(-50%); font-size: 10px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dcl-chart-xlabel.is-first { transform: none; }
.dcl-chart-xlabel.is-last { transform: translateX(-100%); }
.dcl-chart-legend { display: flex; gap: 14px; flex-wrap: wrap; margin-top: 6px; font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.dcl-legend-item { display: inline-flex; align-items: center; gap: 5px; }
.dcl-legend-line { width: 16px; height: 3px; border-radius: 2px; background: var(--dsw-alias-state-business-primary); }
.dcl-legend-line.baseline { height: 0; border-top: 2px dashed var(--dsw-alias-label-tertiary); border-radius: 0; background: transparent; }
.dcl-legend-gap { width: 14px; height: 0; border-top: 2px dotted var(--dsw-alias-label-tertiary); }
.dcl-chart-note { margin: 6px 0 0; font-size: 11px; line-height: 1.55; color: var(--dsw-alias-label-tertiary); }
.dcl-notes { margin: 0; }
.dcl-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }

/* 历史明细行（都收在「详细数据」折叠区里） */
.dcl-kv { margin: 0; display: grid; gap: 0; }
.dcl-kv-row { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 12px; align-items: baseline; padding: 7px 0; font-size: 13px; line-height: 1.45; border-top: .5px solid var(--dsw-alias-border-l2); }
.dcl-kv > .dcl-kv-row:first-child { border-top: 0; }
.dcl-kv dt { color: var(--dsw-alias-label-tertiary); }
.dcl-kv dd { margin: 0; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dcl-history-rows { display: flex; flex-direction: column; }
.dcl-history-block { margin-top: 9px; }
.dcl-history-block + .dcl-history-block { margin-top: 10px; padding-top: 2px; border-top: .5px solid var(--dsw-alias-border-l2); }
.dcl-history-subhead { margin: 0 0 2px; font-size: 11px; font-weight: 600; letter-spacing: .02em; color: var(--dsw-alias-label-tertiary); }
.dcl-kv-stack .dcl-kv-row { display: flex; flex-direction: column; align-items: stretch; gap: 2px; padding: 8px 0; }
.dcl-kv-stack dt { font-size: 11.5px; line-height: 1.4; }
.dcl-kv-stack dd { font-size: 13px; line-height: 1.5; }
.dcl-kv-days { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 14px; }
.dcl-kv-days .dcl-kv-row { grid-template-columns: 78px minmax(0, 1fr); column-gap: 8px; padding: 6px 0; font-size: 12.5px; }
.dcl-kv-days .dcl-kv-row dd { line-height: 1.45; }
.dcl-kv-days > .dcl-kv-row:nth-child(-n+2) { border-top: 0; }
/* 英文数字/单位更长：按日两列收窄日期列并略降字号，避免每条折成两行 */
.dcl-locale-en .dcl-kv-days { gap: 0 12px; }
.dcl-locale-en .dcl-kv-days .dcl-kv-row { grid-template-columns: 66px minmax(0, 1fr); column-gap: 6px; font-size: 11px; }

/* 近 30 天摘要卡（方案 E 精简版）：每日记录不在此重复展示，完整流水在「详细数据」 */
.dcl-tl-summary { padding: 10px 14px; }
.dcl-tl-sum-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.dcl-tl-kicker { display: flex; align-items: center; gap: 8px; }
.dcl-tl-kicker-text { font-size: 13px; font-weight: 600; line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.dcl-tl-total { margin-top: 4px; font-size: 26px; font-weight: 700; line-height: 1.1; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.dcl-tl-meta { margin-top: 3px; font-size: 11.5px; line-height: 1.4; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dcl-tl-delta {
  flex: none; display: flex; flex-direction: column; gap: 1px; align-items: flex-start;
  padding: 4px 8px; border-radius: 9px; background: var(--dsw-alias-state-warn-tertiary);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 68%, var(--dsw-alias-label-primary));
  font-size: 11px; line-height: 1.35; font-variant-numeric: tabular-nums; white-space: nowrap;
}
.dcl-tl-delta span { display: block; }
.dcl-tl-delta.is-muted { background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); color: var(--dsw-alias-label-secondary); }

/* 近 30 天卡内的趋势图分隔 */
.dcl-tl-charts { margin-top: 12px; padding-top: 12px; border-top: .5px solid var(--dsw-alias-border-l2); }

/* 自定义模式控件：分段胶囊（替代原生 select）与只读状态徽标 */
.dcl-mode-seg {
  display: inline-flex; align-items: center; gap: 2px; padding: 2px; max-width: 100%;
  border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
}
.dcl-mode-seg-item {
  display: inline-flex; align-items: center; gap: 5px; margin: 0; padding: 4px 9px 4px 8px;
  border: 0; border-radius: 999px; background: transparent;
  font: inherit; font-size: 11.5px; font-weight: 600; line-height: 1.3;
  color: var(--dsw-alias-label-secondary); white-space: nowrap; cursor: pointer;
  transition: background .15s ease, color .15s ease, box-shadow .15s ease;
}
.dcl-mode-seg-item:hover:not(:disabled):not(.is-active) {
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
}
.dcl-mode-seg-item.is-active { background: var(--dsw-alias-settings-card-fill); color: var(--dsw-alias-label-primary); box-shadow: var(--dsw-shadow-lv1); }
.dcl-mode-seg-item.is-active.is-locked {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, var(--dsw-alias-settings-card-fill));
}
.dcl-mode-seg-item:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color); outline-offset: 1px; }
.dcl-mode-seg-item:disabled { opacity: .6; cursor: default; }
.dcl-mode-seg-dot { width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--dsw-alias-label-tertiary); opacity: .55; }
.dcl-mode-seg-item.is-active .dcl-mode-seg-dot { opacity: 1; }
.dcl-mode-seg-item.is-active.is-auto .dcl-mode-seg-dot { background: var(--dsw-alias-state-business-primary); }
.dcl-mode-seg-item.is-active.is-locked .dcl-mode-seg-dot { background: var(--dsw-alias-state-warn-primary); }
.dcl-mode-seg-item.is-active.is-off .dcl-mode-seg-dot { background: var(--dsw-alias-label-tertiary); }
.dcl-mode-badge {
  display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px 4px 8px;
  border: .5px solid var(--dsw-alias-settings-card-stroke); border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);
  font-size: 11.5px; font-weight: 600; line-height: 1.3; color: var(--dsw-alias-label-secondary); white-space: nowrap;
}
.dcl-mode-badge .dcl-mode-seg-dot { opacity: 1; }
.dcl-mode-badge.is-auto .dcl-mode-seg-dot { background: var(--dsw-alias-state-business-primary); }
.dcl-mode-badge.is-locked .dcl-mode-seg-dot { background: var(--dsw-alias-state-warn-primary); }
.dcl-mode-badge.is-off .dcl-mode-seg-dot { background: var(--dsw-alias-label-tertiary); }

/* 详细数据与诊断：共用 iOS 披露行外壳 */
.dcl-disclosure { padding: 0 16px; }
.dcl-disclosure > summary { display: flex; align-items: center; gap: 8px; cursor: pointer; list-style: none; padding: 8px 0; font-size: 13.5px; font-weight: 600; line-height: 1.4; color: var(--dsw-alias-label-primary); }
.dcl-disclosure > summary::-webkit-details-marker { display: none; }
.dcl-disclosure > summary::after {
  content: ''; flex: none; width: 6px; height: 6px; margin-left: auto; margin-right: 2px;
  border-right: 1.5px solid var(--dsw-alias-label-tertiary);
  border-bottom: 1.5px solid var(--dsw-alias-label-tertiary);
  transform: rotate(-45deg); transition: transform .15s ease;
}
.dcl-disclosure[open] > summary::after { transform: rotate(45deg); }
.dcl-disclosure[open] > summary { border-bottom: .5px solid var(--dsw-alias-border-l2); }
.dcl-disclosure > summary:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color); outline-offset: 2px; border-radius: 6px; }
.dcl-diag .dcl-kv { padding-bottom: 4px; }
@media (prefers-reduced-motion: reduce) {
  .dcl-disclosure > summary::after { transition: none; }
}

/* 详细数据内部：近 30 天明细 + 概览 + 策略/时段/账本 */
.dcl-details .dcl-subgroup { padding: 11px 0 9px; border-top: .5px solid var(--dsw-alias-border-l2); }
.dcl-details .dcl-subgroup:first-child { border-top: 0; }
.dcl-subgroup .dcl-group-h { margin-bottom: 2px; gap: 7px; font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.dcl-subgroup .dcl-icon { width: 20px; height: 20px; border-radius: 6px; }
.dcl-subgroup .dcl-icon-svg { width: 12px; height: 12px; }
.dcl-meta { margin: 0; display: grid; gap: 0; }
.dcl-meta-row { display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 12px; align-items: baseline; padding: 7px 0; font-size: 13px; line-height: 1.45; border-top: .5px solid var(--dsw-alias-border-l2); }
.dcl-meta-row:first-child { border-top: 0; }
.dcl-meta dt { color: var(--dsw-alias-label-tertiary); }
.dcl-meta dd { margin: 0; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dcl-overview-chips { display: inline-flex; flex-wrap: wrap; gap: 6px; }
.dcl-overview-chip {
  display: inline-flex; align-items: center; padding: 3px 8px; border-radius: 7px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
  color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 1.4;
  font-variant-numeric: tabular-nums;
}

/* 旧载荷兼容（无 matrix）：按规则拆行的路线 chip；现行载荷用候选 × 时段表 */
.dcl-strategy-role-name { margin: 6px 0 2px; font-size: 11.5px; font-weight: 600; color: var(--dsw-alias-label-tertiary); }
.dcl-strategy-rule {
  display: grid; grid-template-columns: 44px minmax(0, 1fr); gap: 4px 10px; align-items: baseline;
  padding: 7px 0; border-top: .5px solid var(--dsw-alias-border-l2);
}
.dcl-strategy-rule-label { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.dcl-strategy-source { margin: 2px 0 4px; font-size: 11px; line-height: 1.45; color: var(--dsw-alias-label-tertiary); }
.dcl-strategy-status { margin: 2px 0 6px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dcl-strategy-rules-title { margin: 8px 0 2px; font-size: 11px; font-weight: 600; line-height: 1.45; color: var(--dsw-alias-label-secondary); }
.dcl-rule-table { margin-top: 4px; }
.dcl-rule-head, .dcl-rule-row {
  display: grid; grid-template-columns: minmax(0, 1fr) repeat(3, 52px);
  gap: 8px; align-items: center;
  /* 行是 <button>、表头是 <div>：盒模型不一致会让按钮比表头宽一圈，列就错开。 */
  box-sizing: border-box; border: .5px solid transparent;
}
.dcl-rule-head { padding: 0 8px 3px; font-size: 10.5px; font-weight: 600; color: var(--dsw-alias-label-tertiary); }
.dcl-rule-col { text-align: center; }
.dcl-rule-rows { display: flex; flex-direction: column; gap: 2px; }
.dcl-rule-row {
  width: 100%; margin: 0; padding: 6px 8px; border-radius: 9px;
  background: transparent; font: inherit; font-size: 12px; line-height: 1.4; text-align: left;
  color: var(--dsw-alias-label-primary);
}
button.dcl-rule-row { cursor: pointer; transition: background .15s ease, border-color .15s ease; }
button.dcl-rule-row:hover:not(.is-active) { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); }
.dcl-rule-row.is-active {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 9%, transparent);
}
.dcl-rule-row:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color); outline-offset: 1px; }
.dcl-rule-name { display: inline-flex; align-items: center; gap: 5px; min-width: 0; overflow-wrap: anywhere; }
.dcl-rule-radio { width: 9px; height: 9px; border-radius: 50%; flex: none; border: 1.5px solid var(--dsw-alias-label-tertiary); }
.dcl-rule-id { min-width: 0; }
.dcl-rule-baseline {
  flex: none; padding: 1px 6px; border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
  font-size: 10px; font-weight: 600; color: var(--dsw-alias-label-tertiary);
}
.dcl-rule-cell { text-align: center; font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dcl-rule-cell.is-first { color: var(--dsw-alias-state-business-primary); font-weight: 600; }
.dcl-rule-cell.is-none { color: var(--dsw-alias-label-tertiary); opacity: .6; }
.dcl-strategy-editor {
  display: flex; flex-direction: column; gap: 6px; margin: 8px 0 4px; padding: 9px 10px;
  border-radius: 12px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 3.5%, transparent);
}
.dcl-config-row { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 8px; font-size: 11.5px; line-height: 1.45; color: var(--dsw-alias-label-secondary); }
.dcl-config-row-stack { flex-direction: column; align-items: flex-start; gap: 5px; }
.dcl-config-label { font-size: 11.5px; font-weight: 600; line-height: 1.45; color: var(--dsw-alias-label-secondary); }
.dcl-config-hint { font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-tertiary); }
.dcl-choice-group { display: flex; flex-wrap: wrap; gap: 5px; min-width: 0; }
.dcl-choice-pill {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%; margin: 0; padding: 4px 9px;
  border: .5px solid var(--dsw-alias-border-l2); border-radius: 999px; background: transparent;
  font: inherit; font-size: 11px; font-weight: 500; line-height: 1.35;
  color: var(--dsw-alias-label-secondary); text-align: left; overflow-wrap: anywhere; cursor: pointer;
  transition: background .15s ease, border-color .15s ease, color .15s ease;
}
.dcl-choice-pill:hover:not(:disabled):not(.is-active) {
  color: var(--dsw-alias-label-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent);
}
.dcl-choice-pill.is-active {
  color: var(--dsw-alias-label-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent);
}
.dcl-choice-pill:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color); outline-offset: 1px; }
.dcl-choice-pill:disabled { opacity: .55; cursor: default; }
.dcl-choice-check { width: 11px; height: 11px; flex: none; fill: none; stroke: var(--dsw-alias-state-business-primary); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.dcl-choice-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; border: 1.5px solid var(--dsw-alias-label-tertiary); }
.dcl-choice-dot.is-in { background: var(--dsw-alias-label-tertiary); }
.dcl-config-notice { font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-tertiary); }
.dcl-config-notice.is-ok { color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, var(--dsw-alias-label-primary)); }
.dcl-config-notice.is-error { color: var(--dsw-alias-state-error-primary); }
.dcl-strategy-chain { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 2px; min-width: 0; }
.dcl-strategy-step { display: inline-flex; align-items: center; gap: 2px; }
.dcl-strategy-chip {
  padding: 2px 7px; border-radius: 7px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 12px; font-weight: 500; line-height: 1.4; white-space: nowrap;
}
.dcl-strategy-arrow { margin: 0 3px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }

/* 备用指标卡（保留旧选择器） */
.dcl-metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin: 0; }
.dcl-metric { background: var(--dsw-alias-settings-card-fill); border: .5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-lg); padding: 12px 14px; }
.dcl-metric-k { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.dcl-metric-v { font-size: 15px; font-weight: 600; margin-top: 2px; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }

.dcl-output { margin: 12px 0 0; padding: 12px 14px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); font-family: var(--ds-font-family-code); font-size: 12px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; overflow-x: auto; }
@media (prefers-reduced-motion: reduce) {
  .dcl-mode-seg-item, .dcl-choice-pill { transition: none; }
}
@media (max-width: 520px) {
  .dcl-kv-days { grid-template-columns: 1fr; }
  .dcl-kv-days > .dcl-kv-row:nth-child(2) { border-top: .5px solid var(--dsw-alias-border-l2); }
  .dcl-agents { grid-template-columns: 72px minmax(40px, 1fr) 84px 92px; gap: 10px; }
}
`

    /** 样式注入一次；宿主按 `data-plugin` 归集，插件卸载时随 fiber 回收。 */
    function injectStyleOnce() {
      if (typeof document === 'undefined') return
      const tagId = '@wenxpro/dsh-cost-ledger-client/section.css'
      const query = 'style[data-plugin-css=' + JSON.stringify(tagId) + ']'
      if (document.querySelector(query) !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = '@wenxpro/dsh-cost-ledger-client'
      tag.dataset.pluginCss = tagId
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /** 图表文案插值：t 返回模板，这里只替换 `{name}`。 */
    function chartText(t, key, vars) {
      const template = String(t(key))
      if (vars == null) return template
      return template.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m))
    }

    /** 图表里的精确金额；非 usd 单位带单位，避免把所有数都写成美元。 */
    function formatChartAmount(micro, unit) {
      if (!Number.isFinite(micro)) return '—'
      if (unit === 'usd') return '$' + (micro / 1_000_000).toFixed(6)
      return `${(micro / 1_000_000).toFixed(6)} ${unit}`
    }

    /** 同一张图的刻度共用一组小数位，按刻度步长决定，避免 0.00025/0.0010 混排。 */
    function axisDecimals(value, unit) {
      if (unit === 'usd') {
        return value >= 0.1 ? 2 : value >= 0.01 ? 3 : value >= 0.001 ? 4 : value >= 0.0001 ? 5 : 6
      }
      return value >= 1 ? 1 : value >= 0.1 ? 2 : value >= 0.01 ? 3 : 4
    }

    /** y 轴刻度；按数量级补小数位，避免小额时刻度全变成 $0.000。 */
    function formatChartAxis(micro, unit, stepMicro) {
      if (!Number.isFinite(micro)) return '—'
      const value = micro / 1_000_000
      if (value === 0) return unit === 'usd' ? '$0' : '0'
      const reference = Number.isFinite(stepMicro) && stepMicro > 0 ? stepMicro / 1_000_000 : value
      const digits = axisDecimals(reference, unit)
      return (unit === 'usd' ? '$' : '') + value.toFixed(digits)
    }

    /**
     * 取一批可用于执行命令的会话 id，**按 `updatedAt` 从新到旧**。
     *
     * 设置页挂在 root slot，不属于任何会话；宿主也没有公开「当前会话」入口。
     * 优先用 `sessions.search()`（公开面，但实测在该版本返回 `{ok:false}`），
     * 退回到会话列表缓存。两者都拿不到就返回空数组——不编造 id：
     * 拿假 id 调命令只会得到一个语焉不详的 RPC 失败。
     *
     * ## 为什么返回多个而不是一个
     *
     * 宿主会**拒绝在某些会话上执行命令**——实测报错
     * `session "…" is owned by subagent routing`。原实现只取最新的一条，
     * 撞上这种会话整个设置页就显示「读取失败」。
     *
     * 快照行里没有公开字段能事先分辨哪些会话可用，而判据在桌面端的封闭
     * bundle 里，反推它等于依赖一个随时会变的内部结构。**逐个试直到成功**
     * 既解决问题，也不依赖任何内部字段。
     *
     * 上限 `MAX_SESSION_CANDIDATES`：全是不可用会话时 RPC 次数有界。
     *
     * **已知限制**：`manager.listSnapshotCache` 是宿主内部结构，不是公开契约
     * （见 docs/archive/evidence/M1-client-surface.md §8）。宿主升级可能改形，
     * 失效时表现为「没有活动会话」，不会崩。
     */
    const MAX_SESSION_CANDIDATES = 5

    function resolveSessionIds(sessions) {
      if (sessions == null) return []

      try {
        const items = sessions.manager != null && sessions.manager.listSnapshotCache != null
          ? sessions.manager.listSnapshotCache.items
          : undefined
        if (Array.isArray(items) && items.length > 0) {
          const usable = items.filter((row) => row != null && typeof row.sessionId === 'string')
          if (usable.length > 0) {
            return usable
              .slice()
              .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
              .slice(0, MAX_SESSION_CANDIDATES)
              .map((row) => row.sessionId)
          }
        }
      } catch {
        // 宿主内部结构变化 → 当作拿不到，交给调用方显示「没有会话」。
      }

      return []
    }

    /**
     * 设置分区主体。
     *
     * 只接收注入的 `readStatus` 与 `t`，不接触 ctx，也不自己找服务。
     *
     * 挂载即取数，没有刷新按钮：命令执行会往会话日志追加 `command/run`
     * 与 `command/done` 并渲染到聊天里——每多一次取数就多一条噪音。
     * 所以只在打开这个页面时取一次；要最新数据就重开页面。
     */
    /**
     * 保存后 `changePolicy` 自己会重读一次；宿主表单写入又会通知订阅者再读一次。
     * 每次 `readStatus` 都通过 `bridge.commands.execute` 跑 `/ledger --json`，
     * 会往会话日志追加 `command/run` + `command/done` 并渲染到聊天里——所以用
     * 时间窗把紧跟保存的那次订阅刷新跳过，只留一次。
     */
    let lastPolicySaveAt = 0
    const POLICY_SAVE_DEDUPE_MS = 1500

    function CostSection({ readStatus, subscribePolicyForm, savePolicy, t }) {
      const [state, setState] = React.useState({ status: 'loading' })
      const locale = t('locale') || 'zh'

      React.useEffect(() => {
        let alive = true
        Promise.resolve(readStatus(locale)).then((result) => {
          if (!alive) return
          if (result.kind === 'no-session') { setState({ status: 'no-session' }); return }
          if (result.kind === 'unavailable') { setState({ status: 'unavailable' }); return }
          if (result.kind === 'failed') { setState({ status: 'failed', detail: result.detail }); return }
          if (result.kind === 'empty') { setState({ status: 'empty' }); return }
          setState({ status: 'ok', text: result.text, form: result.form ?? null })
        }).catch((error) => {
          if (alive) setState({ status: 'failed', detail: String(error != null && error.message != null ? error.message : error) })
        })
        return () => { alive = false }
      }, [readStatus, locale])

      // 订阅宿主配置表单变化（热更新/外部改配置）后重读快照，保证面板展示的是
      // 当前生效策略；没有配置表单的宿主（旧客户端/测试）则跳过。
      React.useEffect(() => {
        if (typeof subscribePolicyForm !== 'function') return undefined
        let alive = true
        const reload = () => {
          if (Date.now() - lastPolicySaveAt < POLICY_SAVE_DEDUPE_MS) return
          Promise.resolve(readStatus(locale)).then((result) => {
            if (!alive) return
            if (result.kind === 'ok') {
              setState((prev) => ({
                status: 'ok', text: result.text, form: result.form ?? null,
                notice: prev != null && prev.notice != null ? prev.notice : null,
              }))
            }
          }).catch(() => {})
        }
        const unsubscribe = subscribePolicyForm(reload)
        return () => {
          alive = false
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, [subscribePolicyForm, readStatus, locale])

      const changePolicy = (ops) => {
        if (typeof savePolicy !== 'function' || state.form == null) return Promise.resolve(false)
        const revision = state.form.revision
        return Promise.resolve(savePolicy(ops, revision)).then((ok) => {
          const accepted = ok === true
          lastPolicySaveAt = Date.now()
          return Promise.resolve(readStatus(locale)).then((result) => {
            if (result.kind === 'ok') {
              setState({
                status: 'ok', text: result.text, form: result.form ?? null,
                notice: accepted ? 'config.saved' : 'config.saveFailed',
              })
            } else {
              setState((prev) => ({
                ...(prev || {}), notice: accepted ? 'config.saved' : 'config.saveFailed',
              }))
            }
            return accepted
          })
        }).catch(() => {
          setState((prev) => ({ ...(prev || {}), notice: 'config.saveFailed' }))
          return false
        })
      }

      const isEn = String(locale).toLowerCase().startsWith('en')
      return h('div', { className: 'dcl-section' + (isEn ? ' dcl-locale-en' : '') },
        h('h2', { className: 'dcl-heading' }, t('title')),
        h('p', { className: 'dcl-intro' }, t('intro')),
        state.status === 'loading' ? h('p', { className: 'dcl-notice' }, t('loading')) : null,
        state.status === 'no-session' ? h('p', { className: 'dcl-notice' }, t('noSession')) : null,
        state.status === 'unavailable' ? h('p', { className: 'dcl-notice' }, t('unavailable')) : null,
        state.status === 'empty' ? h('p', { className: 'dcl-notice' }, t('empty')) : null,
        state.status === 'failed'
          ? h('p', { className: 'dcl-notice dcl-error' }, t('failed') + ': ' + String(state.detail))
          : null,
        state.status === 'ok'
          ? h(StatusBody, {
            text: state.text, t,
            form: state.form ?? null,
            notice: state.notice ?? null,
            onSave: typeof savePolicy === 'function' ? changePolicy : null,
          })
          : null,
      )
    }

    function GroupRows({ rows, className }) {
      return h('dl', { className: 'dcl-kv' + (className ? ' ' + className : '') },
        (rows || []).map((r, i) => h('div', { className: 'dcl-kv-row', key: (r.key || 'row') + ':' + i },
          h('dt', null, r.key),
          h('dd', null, r.value),
        )),
      )
    }

    /**
     * 历史明细：前 3 行为统计范围/总花费/样本，其后是各基准组，再往后是按日与按候选。
     * 统一收进「详细数据」折叠区；按日保持两列，基准与候选行上下排避免长标签挤压。
     */
    function HistoryRows({ rows, t }) {
      const list = (rows || []).filter((r) => r != null)
      const firstDay = list.findIndex((r) => r.kind === 'day')
      const before = firstDay === -1 ? list : list.slice(0, firstDay)
      const days = list.filter((r) => r.kind === 'day')
      const after = firstDay === -1 ? [] : list.slice(firstDay).filter((r) => r.kind !== 'day')
      const summary = before.slice(0, 3)
      const baselines = before.slice(3)
      const blocks = []
      if (summary.length > 0) {
        blocks.push(h(GroupRows, { rows: summary, className: 'dcl-kv-summary', key: 'summary' }))
      }
      if (baselines.length > 0) {
        blocks.push(h('div', { className: 'dcl-history-block', key: 'baselines' },
          h('div', { className: 'dcl-history-subhead' }, t('section.historyBaselines')),
          h(GroupRows, { rows: baselines, className: 'dcl-kv-stack' }),
        ))
      }
      if (days.length > 0) {
        blocks.push(h('div', { className: 'dcl-history-block', key: 'days' },
          h('div', { className: 'dcl-history-subhead' }, t('section.historyDays')),
          h(GroupRows, { rows: days, className: 'dcl-kv-days' }),
        ))
      }
      if (after.length > 0) {
        blocks.push(h('div', { className: 'dcl-history-block', key: 'candidates' },
          h('div', { className: 'dcl-history-subhead' }, t('section.historyCandidates')),
          h(GroupRows, { rows: after, className: 'dcl-kv-stack' }),
        ))
      }
      return h('div', { className: 'dcl-history-rows' }, blocks)
    }

    /** 小型内联 SVG 图标（24 viewBox，描边样式走 CSS，不引入图标库）。 */
    function Icon({ name, tone = 'blue', large = false }) {
      let glyph
      switch (name) {
        case 'wallet':
          glyph = [
            h('rect', { x: 3, y: 6, width: 18, height: 13, rx: 3, key: 'a' }),
            h('path', { d: 'M3 10h18', key: 'b' }),
            h('circle', { cx: 16.5, cy: 14.5, r: 1.2, className: 'dcl-icon-fill', key: 'c' }),
          ]
          break
        case 'chart':
          glyph = [
            h('path', { d: 'M4 19h16', key: 'a' }),
            h('path', { d: 'M7 15l3.5-4 3 2.5L17 8', key: 'b' }),
            h('circle', { cx: 17, cy: 8, r: 1.4, className: 'dcl-icon-fill', key: 'c' }),
          ]
          break
        case 'users':
          glyph = [
            h('circle', { cx: 9, cy: 8.5, r: 3, key: 'a' }),
            h('path', { d: 'M3.5 19a5.5 5.5 0 0 1 11 0', key: 'b' }),
            h('path', { d: 'M15.5 6.2a2.8 2.8 0 0 1 0 5.4', key: 'c' }),
            h('path', { d: 'M17 13.5a4.8 4.8 0 0 1 3.5 5.5', key: 'd' }),
          ]
          break
        case 'route':
          glyph = [
            h('circle', { cx: 6, cy: 6, r: 2, key: 'a' }),
            h('circle', { cx: 6, cy: 18, r: 2, key: 'b' }),
            h('circle', { cx: 18, cy: 12, r: 2, key: 'c' }),
            h('path', { d: 'M8 6h4a4 4 0 0 1 4 4M8 18h4a4 4 0 0 0 4-4', key: 'd' }),
          ]
          break
        case 'clock':
          glyph = [
            h('circle', { cx: 12, cy: 12, r: 8.5, key: 'a' }),
            h('path', { d: 'M12 7.5V12l3 2', key: 'b' }),
          ]
          break
        case 'ledger':
          glyph = [
            h('path', { d: 'M6 4h12v16l-3-2-3 2-3-2-3 2z', key: 'a' }),
            h('path', { d: 'M9 8.5h6M9 12.5h6', key: 'b' }),
          ]
          break
        case 'pulse':
          glyph = [
            h('path', { d: 'M3 12h4l2-5 4 10 2-5h6', key: 'a' }),
          ]
          break
        case 'coins':
          glyph = [
            h('ellipse', { cx: 12, cy: 7, rx: 7, ry: 3, key: 'a' }),
            h('path', { d: 'M5 7v5c0 1.7 3.1 3 7 3s7-1.3 7-3V7', key: 'b' }),
            h('path', { d: 'M5 12v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5', key: 'c' }),
          ]
          break
        case 'layers':
          glyph = [
            h('path', { d: 'M12 4l8 4.5-8 4.5-8-4.5z', key: 'a' }),
            h('path', { d: 'M4 13l8 4.5 8-4.5', key: 'b' }),
          ]
          break
        default:
          glyph = [
            h('path', { d: 'M8 7h11M8 12h11M8 17h8', key: 'a' }),
            h('circle', { cx: 4.5, cy: 7, r: 1, className: 'dcl-icon-fill', key: 'b' }),
            h('circle', { cx: 4.5, cy: 12, r: 1, className: 'dcl-icon-fill', key: 'c' }),
            h('circle', { cx: 4.5, cy: 17, r: 1, className: 'dcl-icon-fill', key: 'd' }),
          ]
      }
      return h('span', {
        className: 'dcl-icon dcl-icon-' + tone + (large ? ' dcl-icon-lg' : ''),
        'aria-hidden': 'true',
      }, h('svg', { className: 'dcl-icon-svg', viewBox: '0 0 24 24' }, glyph))
    }

    /**
     * 设置面板导航图标：与宿主 `settings.section.icon` 的其他图标同一套风格
     * （16px 线性描边、currentColor、1.3 线宽）；图案是带锯齿底边的小票/账本，
     * 与插件管理页的彩色图标区分，也不与系统分区的默认图标重复。
     */
    function SectionNavIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M3.6 2.1h8.8v11.8l-2.2-1.35-2.2 1.35-2.2-1.35-2.2 1.35V2.1Z' }),
        h('path', { d: 'M5.8 5.2h4.4M5.8 7.9h2.9' }),
      )
    }

    const GROUP_ICONS = {
      strategy: ['route', 'blue'],
      windows: ['clock', 'amber'],
      ledger: ['ledger', 'green'],
    }
    function groupIcon(id) {
      return GROUP_ICONS[id] || ['list', 'neutral']
    }

    /**
     * 近 30 天折线图。
     *
     * 实际线取全部可信行；基准线取同单位配对行的 shadowCost（逐日汇总），
     * 没有配对行时只画实际单线。
     * 图只负责趋势，精确值、样本量与基准分组在下方文字表里。
     */
    function HistoryChart({ chart, t }) {
      const dates = Array.isArray(chart?.dates) ? chart.dates : []
      const series = Array.isArray(chart?.series) ? chart.series : []
      const actualSeries = series.find((s) => s.kind === 'actual') ?? null
      const baselineSeries = series.find((s) => s.kind === 'baseline') ?? null
      const baseline = chart?.baseline ?? null
      const coverage = chart?.coverage ?? {}
      const unit = chart?.unit ?? 'usd'
      const yMax = Number(chart?.yMaxMicro)
      const yStep = Number(chart?.yStepMicro)
      const max = Number.isFinite(yMax) && yMax > 0 ? yMax : 0
      const step = Number.isFinite(yStep) && yStep > 0 ? yStep : 0
      const hasBaseline = baseline != null && baselineSeries != null
      const index = new Map(dates.map((date, i) => [date, i]))
      const ratioX = (i) => (dates.length <= 1 ? 0 : (i / (dates.length - 1)) * 100)
      const ratioY = (micro) => (max > 0 ? 100 - (Number(micro) / max) * 100 : 100)
      const amount = (micro) => formatChartAmount(micro, unit)
      const rowsLabel = (n) => String(n)

      const tickCount = max > 0 && step > 0 ? Math.min(12, Math.floor(max / step) + 1) : 1
      const ticks = Array.from({ length: tickCount }, (_, i) => (max > 0 && step > 0 ? i * step : 0))

      const xIndexes = []
      const xStep = Math.max(1, Math.ceil(dates.length / 6))
      for (let i = 0; i < dates.length; i += xStep) xIndexes.push(i)
      if (dates.length > 0 && xIndexes[xIndexes.length - 1] !== dates.length - 1) {
        xIndexes.push(dates.length - 1)
      }

      const runsOf = (points) => {
        const sorted = (points ?? [])
          .map((point) => ({ ...point, i: index.get(point.date) }))
          .filter((point) => point.i != null)
          .sort((a, b) => a.i - b.i)
        const runs = []
        let run = []
        for (const point of sorted) {
          if (run.length > 0 && point.i !== run[run.length - 1].i + 1) {
            runs.push(run)
            run = []
          }
          run.push(point)
        }
        if (run.length > 0) runs.push(run)
        return runs.filter((item) => item.length >= 2)
      }

      const lines = []
      const areas = []
      for (const s of [baselineSeries, actualSeries]) {
        if (s == null) continue
        runsOf(s.points).forEach((run, i) => {
          const coords = run.map((point) => [ratioX(point.i), ratioY(point.micro)])
          const points = coords.map(([x, y]) => `${x.toFixed(3)},${y.toFixed(3)}`).join(' ')
          lines.push(h('polyline', {
            className: 'dcl-chart-line ' + s.kind,
            points,
            key: s.kind + ':' + i,
          }))
          if (s.kind === 'actual') {
            const firstX = coords[0][0].toFixed(3)
            const lastX = coords[coords.length - 1][0].toFixed(3)
            const d = ['M ' + firstX + ' 100', 'L ' + firstX + ' ' + coords[0][1].toFixed(3)]
            for (let k = 1; k < coords.length; k++) d.push('L ' + coords[k][0].toFixed(3) + ' ' + coords[k][1].toFixed(3))
            d.push('L ' + lastX + ' 100 Z')
            areas.push(h('path', {
              className: 'dcl-chart-area',
              d: d.join(' '),
              key: 'area:' + i,
            }))
          }
        })
      }

      const dots = []
      for (const s of series) {
        for (const point of s.points ?? []) {
          const i = index.get(point.date)
          if (i == null) continue
          dots.push(h('span', {
            className: 'dcl-chart-dot ' + s.kind,
            style: { left: ratioX(i).toFixed(3) + '%', top: ratioY(point.micro).toFixed(3) + '%' },
            key: s.kind + ':' + point.date,
            'aria-hidden': 'true',
          }))
        }
      }

      const hitDates = [...new Set(series.flatMap((s) => (s.points ?? []).map((point) => point.date)))]
        .filter((date) => index.has(date))
        .sort((a, b) => index.get(a) - index.get(b))
      const hitWidth = dates.length > 0 ? Math.min(8, Math.max(2, 100 / dates.length)) : 4
      const separator = t('join.comma')

      const hits = hitDates.map((date) => {
        const actual = actualSeries?.points?.find((point) => point.date === date) ?? null
        const base = baselineSeries?.points?.find((point) => point.date === date) ?? null
        const y = actual != null ? ratioY(actual.micro) : (base != null ? ratioY(base.micro) : 50)
        const i = index.get(date)
        const x = ratioX(i)
        const cls = [
          x < 12 ? 'is-first' : '',
          x > 88 ? 'is-last' : '',
          y < 50 ? 'is-top' : '',
        ].filter(Boolean).join(' ')
        const delta = actual != null && base != null ? base.micro - actual.micro : null
        const label = [date]
        if (actual != null) {
          label.push(chartText(t, 'history.tipActual', { amount: amount(actual.micro), rows: rowsLabel(actual.rows ?? 0) }))
        }
        if (base != null) {
          label.push(chartText(t, 'history.tipBaseline', { amount: amount(base.micro), rows: rowsLabel(base.rows ?? 0) }))
        }
        if (delta != null) {
          label.push(chartText(t, delta >= 0 ? 'history.tipSaved' : 'history.tipExtra', { amount: amount(Math.abs(delta)) }))
        }

        return h('span', {
          className: 'dcl-chart-hit' + (cls ? ' ' + cls : ''),
          style: {
            left: ratioX(i).toFixed(3) + '%',
            width: hitWidth.toFixed(3) + '%',
            '--tip-y': y.toFixed(3) + '%',
          },
          tabIndex: 0,
          'aria-label': label.join(separator),
          key: date,
        },
          h('span', { className: 'dcl-chart-guide', 'aria-hidden': 'true' }),
          h('span', { className: 'dcl-chart-tip' },
            h('strong', { className: 'dcl-chart-tip-date' }, date),
            actual != null
              ? h('span', null, chartText(t, 'history.tipActual', { amount: amount(actual.micro), rows: rowsLabel(actual.rows ?? 0) }))
              : null,
            base != null
              ? h('span', null, chartText(t, 'history.tipBaseline', { amount: amount(base.micro), rows: rowsLabel(base.rows ?? 0) }))
              : null,
            delta != null
              ? h('span', { className: delta >= 0 ? 'is-saved' : 'is-extra' },
                chartText(t, delta >= 0 ? 'history.tipSaved' : 'history.tipExtra', { amount: amount(Math.abs(delta)) }))
              : null,
          ),
        )
      })

      const title = chartText(t, hasBaseline ? 'history.chartTitlePaired' : 'history.chartTitleActual')
      const sub = chartText(t, 'history.chartSub', {
        from: dates[0] ?? '',
        to: dates[dates.length - 1] ?? '',
        days: dates.length,
      }) + (unit !== 'usd' ? ' · ' + chartText(t, 'history.chartUnit', { unit }) : '')

      const legend = [
        h('span', { className: 'dcl-legend-item', key: 'actual' },
          h('span', { className: 'dcl-legend-line actual' }),
          chartText(t, 'history.legendActual')),
      ]
      if (hasBaseline) {
        legend.push(h('span', { className: 'dcl-legend-item', key: 'baseline' },
          h('span', { className: 'dcl-legend-line baseline' }),
          chartText(t, 'history.legendBaseline')))
      }
      if ((coverage.daysWithData ?? 0) < dates.length) {
        legend.push(h('span', { className: 'dcl-legend-item', key: 'gap' },
          h('span', { className: 'dcl-legend-gap' }),
          chartText(t, 'history.legendGap')))
      }

      return h('div', {
        className: 'dcl-chart-card',
        role: 'group',
        'aria-label': chartText(t, 'history.chartAria', { days: dates.length }),
      },
        h('div', { className: 'dcl-chart-head' },
          h('div', null,
            h('div', { className: 'dcl-chart-title' }, title),
            h('div', { className: 'dcl-chart-sub' }, sub),
          ),
        ),
        h('div', { className: 'dcl-chart' },
          h('div', { className: 'dcl-chart-y' },
            ticks.map((value) => h('span', {
              className: 'dcl-chart-ylabel',
              style: { top: ratioY(value).toFixed(3) + '%' },
              key: 'y:' + value,
            }, formatChartAxis(value, unit, step))),
          ),
          h('div', { className: 'dcl-chart-plot' },
            h('svg', {
              className: 'dcl-chart-grid',
              viewBox: '0 0 100 100',
              preserveAspectRatio: 'none',
              'aria-hidden': 'true',
            },
              ticks.map((value) => h('line', {
                x1: 0, x2: 100,
                y1: ratioY(value), y2: ratioY(value),
                key: 'gy:' + value,
              })),
            ),
            h('svg', {
              className: 'dcl-chart-lines',
              viewBox: '0 0 100 100',
              preserveAspectRatio: 'none',
              'aria-hidden': 'true',
            }, areas, lines),
            dots,
            hits,
          ),
          h('div', { className: 'dcl-chart-x' },
            xIndexes.map((i) => h('span', {
              className: 'dcl-chart-xlabel'
                + (i === 0 ? ' is-first' : '')
                + (i === dates.length - 1 ? ' is-last' : ''),
              style: { left: ratioX(i).toFixed(3) + '%' },
              key: 'x:' + i,
            }, dates[i].slice(5))),
          ),
        ),
        h('div', { className: 'dcl-chart-legend' }, legend),
      )
    }

    /** 最多画 2 张（按单位分图）；其余单位只提示见「详细数据」，不跨单位合计。 */
    function HistoryCharts({ charts, t }) {
      const list = Array.isArray(charts) ? charts.filter((chart) => chart != null) : []
      if (list.length === 0) return null
      const shown = list.slice(0, 2)
      const rest = list.slice(2)
      return h('div', { className: 'dcl-charts' },
        shown.map((chart, i) => h(HistoryChart, { chart, t, key: chart.unit || i })),
        rest.length > 0
          ? h('p', { className: 'dcl-chart-note' },
            chartText(t, 'history.chartMoreUnits', {
              n: rest.length,
              units: rest.map((chart) => chart.unit).join(t('join.list')),
            }))
          : null,
      )
    }

    /**
     * 概览元信息：归属的多个来源拆成小标签，其余保持一行。
     * 策略摘要不在这里重复展示，统一放进首屏的路由策略卡。
     */
    function OverviewRows({ rows }) {
      return h('dl', { className: 'dcl-meta' },
        rows.map((m, i) => {
          const split = m.id === 'source' && typeof m.value === 'string'
            ? m.value.split(' · ').filter(Boolean)
            : null
          return h('div', { className: 'dcl-meta-row', key: (m.id || m.label || 'meta') + ':' + i },
            h('dt', null, m.label),
            h('dd', null,
              split != null && split.length > 1
                ? h('span', { className: 'dcl-overview-chips' },
                  split.map((part, k) => h('span', { className: 'dcl-overview-chip', key: k }, part)))
                : m.value,
            ),
          )
        }),
      )
    }

    const MODE_ORDER = ['auto', 'locked', 'off']

    /**
     * 首屏「路由策略」卡：状态行 + 模式分段控件 + 候选 × 时段表 + 配置来源 +
     * 保存/只读提示都在同一张卡里；「详细数据」不再有策略区。
     */
    function lockIdForRole(lock, role) {
      if (typeof lock === 'string' && lock !== '') return lock
      if (lock != null && typeof lock === 'object' && !Array.isArray(lock)) {
        const id = lock[role]
        return typeof id === 'string' && id !== '' ? id : null
      }
      return null
    }

    function normalizedMode(mode) {
      return mode === 'locked' || mode === 'off' ? mode : 'auto'
    }

    function buildModeOps(strategy, roles, candidateIds, next) {
      if (next !== 'locked') return [{ op: 'set', path: ['policy', 'mode'], value: next }]
      const lock = {}
      for (const role of roles) {
        const roleName = role?.role
        if (typeof roleName !== 'string' || roleName === '') continue
        const id = lockIdForRole(strategy?.lock, roleName)
          || role?.lockId
          || (Array.isArray(role?.rules?.[0]?.order) ? role.rules[0].order[0] : null)
          || candidateIds[0]
        if (typeof id === 'string' && id !== '') lock[roleName] = id
      }
      const ops = [{ op: 'set', path: ['policy', 'mode'], value: 'locked' }]
      if (Object.keys(lock).length > 0) ops.push({ op: 'set', path: ['policy', 'lock'], value: lock })
      return ops
    }

    function buildLockOps(strategy, roles, roleName, id) {
      const lock = {}
      const current = strategy?.lock
      if (typeof current === 'string' && current !== '') {
        for (const role of roles) {
          if (typeof role?.role === 'string' && role.role !== '') lock[role.role] = current
        }
      } else if (current != null && typeof current === 'object' && !Array.isArray(current)) {
        for (const [k, v] of Object.entries(current)) {
          if (typeof v === 'string' && v !== '') lock[k] = v
        }
      }
      lock[roleName] = id
      // 同时写入显式 mode=locked：旧槽位 `policy.lane: preferred` 编译时
      // 会用自己的锁定覆盖 policy.lock，显式 mode 才能让新 lock 生效。
      return [
        { op: 'set', path: ['policy', 'mode'], value: 'locked' },
        { op: 'set', path: ['policy', 'lock'], value: lock },
      ]
    }

    /** 方向键 / Home / End 在 radio 组内循环切换。 */
    function radioKeyStep(event, order, current) {
      if (!Array.isArray(order) || order.length === 0 || event == null) return null
      const idx = Math.max(0, order.indexOf(current))
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') return order[(idx + 1) % order.length]
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') return order[(idx - 1 + order.length) % order.length]
      if (event.key === 'Home') return order[0]
      if (event.key === 'End') return order[order.length - 1]
      return null
    }

    function focusRadioSibling(event, attr, value, root) {
      try {
        const parent = root != null ? root : event?.currentTarget?.parentNode
        if (parent == null || typeof parent.querySelectorAll !== 'function') return
        const buttons = Array.from(parent.querySelectorAll('button'))
        for (const button of buttons) {
          const attrValue = button?.dataset != null && button.dataset[attr] != null
            ? button.dataset[attr]
            : (typeof button?.getAttribute === 'function' ? button.getAttribute('data-' + attr) : null)
          if (attrValue === value && typeof button.focus === 'function') {
            button.focus()
            return
          }
        }
      } catch {
        // 焦点移动是键盘增强；失败不阻塞切换。
      }
    }

    /** 自定义模式分段控件（role=radiogroup），替代原生 select。 */
    function ModeSegmentedControl({ mode, disabled = false, onChange, t }) {
      const current = normalizedMode(mode)
      const pick = (next) => {
        if (disabled || next === current) return undefined
        return typeof onChange === 'function' ? onChange(next) : undefined
      }
      const onKeyDown = (event) => {
        if (disabled) return
        const next = radioKeyStep(event, MODE_ORDER, current)
        if (next == null) return
        event.preventDefault()
        if (next !== current) pick(next)
        focusRadioSibling(event, 'mode', next)
      }
      return h('div', {
        className: 'dcl-mode-seg',
        role: 'radiogroup',
        'aria-label': t('config.title'),
      }, MODE_ORDER.map((m) => h('button', {
        type: 'button',
        role: 'radio',
        'aria-checked': current === m,
        'aria-label': t('config.mode.' + m),
        title: t('config.mode.' + m + '.hint'),
        'data-mode': m,
        disabled: disabled === true,
        className: 'dcl-mode-seg-item' + (current === m ? ' is-active is-' + m : ''),
        onClick: () => pick(m),
        onKeyDown,
        key: m,
      },
        h('span', { className: 'dcl-mode-seg-dot', 'aria-hidden': 'true' }),
        t('config.mode.' + m))))
    }

    function ModeBadge({ mode, title, t }) {
      const current = normalizedMode(mode)
      return h('span', { className: 'dcl-mode-badge is-' + current, title }, 
        h('span', { className: 'dcl-mode-seg-dot', 'aria-hidden': 'true' }),
        t('config.mode.' + current))
    }

    /** 单价数字：最多 4 位小数，去掉尾随 0（0.0825 / 2.75 / 0.33）。 */
    const fmtRate = (v) => (typeof v === 'number' && Number.isFinite(v) ? '$' + String(Number(v.toFixed(4))) : null)

    /** 基础档单价一行（USD / 1M tokens）；两个维度都缺就不显示，免得占一行「无」。 */
    function priceLineOf(hit, t) {
      if (hit == null) return null
      const input = fmtRate(hit.input)
      const output = fmtRate(hit.output)
      if (input == null && output == null) return null
      return chartText(t, 'config.priceLine', { input: input ?? '—', output: output ?? '—' })
    }

    /**
     * 锁定候选：胶囊式单选组（role=radiogroup），替代原生 select。
     *
     * 单行平铺，不分组也不带副行——密度太高。实心点 = 规则 `order` 里在用，
     * 空心点 = 只在候选目录里（切回自动不会被选中）。单价走 `title` 悬停提示，
     * 选中项的单价由调用方在下方单独显示一行。
     */
    function CandidatePicker({ options, current, disabled = false, ariaLabel, onPick }) {
      const pick = (id) => {
        if (disabled || id === current) return undefined
        return typeof onPick === 'function' ? onPick(id) : undefined
      }
      const list = (options ?? []).map((o) => (typeof o === 'string' ? { id: o, inRules: true, title: null } : o))
      const order = list.map((o) => o.id)
      const onKeyDown = (event) => {
        if (disabled) return
        const next = radioKeyStep(event, order, current)
        if (next == null) return
        event.preventDefault()
        if (next !== current) pick(next)
        focusRadioSibling(event, 'choice', next)
      }
      return h('div', { className: 'dcl-choice-group', role: 'radiogroup', 'aria-label': ariaLabel },
        list.map((o) => {
          const selected = o.id === current
          return h('button', {
            type: 'button',
            role: 'radio',
            'aria-checked': selected,
            'data-choice': o.id,
            disabled: disabled === true,
            className: 'dcl-choice-pill' + (selected ? ' is-active' : ''),
            ...(o.title != null ? { title: o.title } : {}),
            onClick: () => pick(o.id),
            onKeyDown,
            key: o.id,
          },
            selected
              ? h('svg', { className: 'dcl-choice-check', viewBox: '0 0 12 12', 'aria-hidden': 'true' },
                h('path', { d: 'M2.5 6.2l2.3 2.3 4.7-5' }))
              : null,
            h('span', { className: 'dcl-choice-dot' + (o.inRules ? ' is-in' : ' is-out'), 'aria-hidden': 'true' }),
            h('span', { className: 'dcl-choice-text' }, o.id),
          )
        }))
    }

    /**
     * 候选 × 时段：一张表同时回答「锁定到哪条」和「它在各时段是优先还是备选」。
     *
     * 配置与信息合成一块——锁定单选就是行首那颗点，规则位置就是同一行的三格。
     * **不用箭头**：格子直接写「优先 / 备选 / —」。auto/off 下只读（没有单选），
     * locked 且表单可写时才是 radiogroup。
     */
    function RuleLockTable({ role, candidates, prices, current, selectable, ariaLabel, onPick, t }) {
      const matrix = Array.isArray(role?.matrix) ? role.matrix : []
      const windows = matrix.map((row) => ({ key: row?.key, label: row?.label || '' }))
      const orderOf = (origin) => {
        const out = new Map()
        for (const row of matrix) {
          const cells = Array.isArray(row?.cells) ? row.cells : []
          const cell = cells.find((c) => c?.origin === origin) ?? (origin === 'main' ? cells[0] : null)
          out.set(row?.key, cell != null && Array.isArray(cell.order) ? cell.order : null)
        }
        return out
      }
      const mainOrder = orderOf('main')
      const subOrder = orderOf('subagent')
      const subagentDiffers = windows.some((w) => {
        const sub = subOrder.get(w.key)
        return sub != null && sub.join(' ') !== (mainOrder.get(w.key) ?? []).join(' ')
      })
      // 行：规则在用的排前面，目录里其他的排后面；当前锁定值不在其中也要能选回来。
      const inRules = []
      for (const w of windows) {
        for (const id of mainOrder.get(w.key) ?? []) {
          if (typeof id === 'string' && id !== '' && !inRules.includes(id)) inRules.push(id)
        }
      }
      const ids = inRules.slice()
      for (const c of candidates) {
        if (typeof c?.id === 'string' && c.id !== '' && !ids.includes(c.id)) ids.push(c.id)
      }
      if (current !== '' && !ids.includes(current)) ids.unshift(current)
      const posLabel = (rank) => {
        if (rank < 0) return '—'
        if (rank === 0) return t('strategy.pos.first')
        if (rank === 1) return t('strategy.pos.second')
        return t('strategy.pos.nth', { n: rank })
      }
      const posTone = (rank) => (rank < 0 ? ' is-none' : (rank === 0 ? ' is-first' : ' is-fallback'))
      const onKeyDown = (event) => {
        if (!selectable) return
        const next = radioKeyStep(event, ids, current)
        if (next == null) return
        event.preventDefault()
        if (next !== current && typeof onPick === 'function') onPick(next)
        focusRadioSibling(event, 'choice', next)
      }
      return h('div', { className: 'dcl-rule-table' },
        h('div', { className: 'dcl-rule-head' },
          h('span', null, ''),
          windows.map((w) => h('span', { className: 'dcl-rule-col', key: 'h:' + w.key }, w.label)),
        ),
        h('div', {
          className: 'dcl-rule-rows',
          ...(selectable ? { role: 'radiogroup', 'aria-label': ariaLabel } : {}),
        },
          ids.map((id) => {
            const selected = id === current
            const price = priceLineOf(prices[id] ?? null, t)
            const isBaseline = role?.baseline != null && String(role.baseline) === id
            const common = {
              className: 'dcl-rule-row' + (selected ? ' is-active' : ''),
              'data-choice': id,
              key: id,
              ...(price != null ? { title: price } : {}),
            }
            const inner = [
              h('span', { className: 'dcl-rule-name' },
                selectable
                  ? (selected
                    ? h('svg', { className: 'dcl-choice-check', viewBox: '0 0 12 12', 'aria-hidden': 'true' },
                      h('path', { d: 'M2.5 6.2l2.3 2.3 4.7-5' }))
                    : h('span', { className: 'dcl-rule-radio', 'aria-hidden': 'true' }))
                  : null,
                h('span', { className: 'dcl-rule-id' }, id),
                isBaseline ? h('span', { className: 'dcl-rule-baseline' }, t('strategy.baselineTag')) : null,
              ),
              windows.map((w) => {
                const rank = (mainOrder.get(w.key) ?? []).indexOf(id)
                return h('span', { className: 'dcl-rule-cell' + posTone(rank), key: 'c:' + w.key }, posLabel(rank))
              }),
            ]
            return selectable
              ? h('button', {
                ...common,
                type: 'button',
                role: 'radio',
                'aria-checked': selected,
                onClick: () => { if (id !== current && typeof onPick === 'function') onPick(id) },
                onKeyDown,
              }, inner)
              : h('div', common, inner)
          }),
        ),
        subagentDiffers ? h('div', { className: 'dcl-config-hint' }, t('strategy.subagentDiffers')) : null,
      )
    }

    /** 旧载荷（没有 matrix）时的锁定选项：规则在用的排前面，单价进 title。 */
    function lockOptionsOf(role, candidates, prices, t) {
      const inRules = []
      for (const rule of Array.isArray(role?.rules) ? role.rules : []) {
        for (const id of Array.isArray(rule?.order) ? rule.order : []) {
          if (typeof id === 'string' && id !== '' && !inRules.includes(id)) inRules.push(id)
        }
      }
      const ids = inRules.slice()
      for (const c of candidates) {
        if (typeof c?.id === 'string' && c.id !== '' && !ids.includes(c.id)) ids.push(c.id)
      }
      return ids.map((id) => ({ id, inRules: inRules.includes(id), title: priceLineOf(prices[id] ?? null, t) }))
    }

    /**
     * 策略区的可写反馈（ADR-0018）：只开放 policy.mode / policy.lock，写入走宿主
     * settings 配置表单（configForms），写前由宿主按完整 Config 校验。
     * 锁定候选的选择器在上面的候选 × 时段表里，这里只放只读与保存提示。
     */
    function PolicyEditor({ form, notice, t }) {
      if (form == null || form.status === 'unavailable') return null
      const rows = []
      if (form.status === 'ready' && form.writable !== true) {
        rows.push(h('div', { className: 'dcl-config-notice', key: 'readonly' }, t('config.readonly')))
      }
      if (notice != null && typeof notice === 'string' && notice !== '') {
        rows.push(h('div', {
          className: 'dcl-config-notice ' + (notice === 'config.saveFailed' ? 'is-error' : 'is-ok'),
          key: 'notice',
          role: 'status',
        }, t(notice)))
      }
      return rows.length > 0 ? h('div', { className: 'dcl-strategy-editor' }, rows) : null
    }

    function StrategyPanel({ strategy, form, notice, onSave, t }) {
      const roles = Array.isArray(strategy.roles) ? strategy.roles : []
      const source = typeof strategy.configSource === 'string' ? strategy.configSource : null
      const sourceKey = source != null ? 'configSource.' + source : ''
      const sourceText = sourceKey !== '' && t(sourceKey) !== sourceKey ? t(sourceKey) : null
      const head = typeof strategy?.head === 'string' && strategy.head !== '' ? strategy.head : null
      const mode = normalizedMode(strategy?.mode)
      const ready = form != null && form.status === 'ready' && form.writable === true && typeof onSave === 'function'
      const candidates = Array.isArray(strategy?.candidates) ? strategy.candidates : []
      const prices = strategy?.candidatePrices != null && typeof strategy.candidatePrices === 'object'
        ? strategy.candidatePrices
        : {}
      const candidateIds = candidates.map((c) => c.id).filter((id) => typeof id === 'string' && id !== '')
      const readonly = form != null && form.status === 'ready' && form.writable !== true
      const changeMode = (next) => {
        if (!ready) return undefined
        return onSave(buildModeOps(strategy, roles, candidateIds, next))
      }
      const changeLock = (roleName, id) => {
        if (!ready) return undefined
        return onSave(buildLockOps(strategy, roles, roleName, id))
      }
      return h('div', { className: 'dcl-strategy' },
        h('div', { className: 'dcl-section-head' },
          h(Icon, { name: 'route', tone: 'blue' }),
          h('h3', { className: 'dcl-section-title' }, t('strategy.quickLabel')),
        ),
        head != null ? h('div', { className: 'dcl-strategy-status' }, head) : null,
        sourceText != null
          ? h('div', { className: 'dcl-strategy-source' }, t('configSource.label') + ': ' + sourceText)
          : null,
        h('div', { className: 'dcl-config-row' },
          h('span', { className: 'dcl-config-label' }, t('config.title')),
          ready
            ? h(ModeSegmentedControl, { mode, onChange: changeMode, t })
            : h(ModeBadge, { mode, title: readonly ? t('config.readonly') : undefined, t }),
        ),
        h('div', { className: 'dcl-config-hint' }, t('config.mode.' + mode + '.hint')),
        h(PolicyEditor, { form, notice, t }),
        roles.map((role, ri) => {
          const roleName = typeof role?.role === 'string' ? role.role : ''
          const matrix = Array.isArray(role?.matrix) ? role.matrix : null
          const current = lockIdForRole(strategy?.lock, roleName) || role?.lockId || ''
          const currentLine = current === '' ? null : priceLineOf(prices[current] ?? null, t)
          if (matrix != null) {
            return h('div', { className: 'dcl-strategy-role', key: roleName || ri },
              role?.label && roles.length > 1
                ? h('div', { className: 'dcl-strategy-role-name' }, role.label)
                : null,
              h('div', { className: 'dcl-strategy-rules-title' },
                mode === 'locked'
                  ? t('config.lock') + (role?.label ? ' · ' + role.label : '')
                  : t('strategy.rulesTitle')),
              h(RuleLockTable, {
                role,
                candidates,
                prices,
                current: mode === 'locked' ? current : '',
                selectable: mode === 'locked' && ready,
                ariaLabel: t('config.lock') + ' ' + (role?.label || roleName),
                onPick: (id) => changeLock(roleName, id),
                t,
              }),
              mode === 'locked' && currentLine != null
                ? h('div', { className: 'dcl-config-hint' }, t('config.lockSelected', { id: current, price: currentLine }))
                : null,
            )
          }
          // 兼容旧服务端载荷：没有 matrix 时退回「胶囊选择器 + 逐条规则列表」。
          const rules = Array.isArray(role?.rules) ? role.rules : []
          const options = mode === 'locked' ? lockOptionsOf(role, candidates, prices, t) : []
          if (current !== '' && !options.some((o) => o.id === current)) {
            options.unshift({ id: current, inRules: false, title: priceLineOf(prices[current] ?? null, t) })
          }
          if (rules.length === 0 && options.length === 0) return null
          return h('div', { className: 'dcl-strategy-role', key: roleName || ri },
            role?.label && roles.length > 1
              ? h('div', { className: 'dcl-strategy-role-name' }, role.label)
              : null,
            options.length > 0
              ? h(CandidatePicker, {
                options,
                current,
                disabled: !ready,
                ariaLabel: t('config.lock') + ' ' + (role?.label || roleName),
                onPick: (id) => changeLock(roleName, id),
              })
              : null,
            rules.map((rule, i) => {
              const order = Array.isArray(rule?.order) ? rule.order : []
              return h('div', { className: 'dcl-strategy-rule', key: (rule?.label || 'rule') + ':' + i },
                h('span', { className: 'dcl-strategy-rule-label' }, rule?.label || ''),
                h('span', { className: 'dcl-strategy-chain' },
                  order.length > 0
                    ? order.map((id, k) => h('span', { className: 'dcl-strategy-step', key: String(id) + ':' + k },
                      k > 0 ? h('span', { className: 'dcl-strategy-arrow', 'aria-hidden': 'true' }, '→') : null,
                      h('span', { className: 'dcl-strategy-chip' }, String(id)),
                    ))
                    : h('span', { className: 'dcl-strategy-arrow' }, '—'),
                ),
              )
            }),
          )
        }),
      )
    }

    /**
     * 近 30 天卡：总额、行数/有数据天数/今天状态与基准对比 delta，
     * 趋势图并进同一张卡。每日记录不在此重复展示（服务商/订阅商可查，
     * 且「详细数据 → 按日」仍保留完整流水）。
     */
    function HistorySummary({ history, today, t, trendCharts }) {
      const charts = Array.isArray(history?.charts) ? history.charts : []
      const primary = charts[0] ?? null
      const unit = primary?.unit
        ?? (history?.totals?.actual && typeof history.totals.actual === 'object' ? Object.keys(history.totals.actual)[0] : null)
        ?? 'usd'
      const baseline = primary?.baseline ?? null
      const byDay = Array.isArray(history?.byDay) ? history.byDay : []
      const totals = primary?.totals ?? {}
      const allRows = Number(totals.allRows ?? history?.totals?.rows ?? 0)
      const totalMicro = Number.isFinite(Number(totals.allActualMicro))
        ? Number(totals.allActualMicro)
        : byDay.reduce((n, d) => n + (typeof d?.actual?.[unit] === 'number' ? d.actual[unit] : 0), 0)
      const summaryTotal = formatChartAmount(totalMicro, unit)
      const todayRows = Number(today.rows) || 0
      const summaryMeta = chartText(t, todayRows > 0 ? 'timeline.metaToday' : 'timeline.metaEmptyToday', {
        rows: allRows,
        days: byDay.length,
        amount: today.total || '—',
        todayRows,
      })

      let deltaNode = null
      if (primary != null && baseline != null) {
        const actualTotal = Number(totals.pairedActualMicro ?? totals.actualMicro)
        const baseTotal = Number(totals.baselineMicro)
        const delta = actualTotal - baseTotal
        const mainKey = delta === 0 ? 'timeline.deltaKnownEven' : delta > 0 ? 'timeline.deltaKnownMore' : 'timeline.deltaKnownLess'
        deltaNode = h('span', { className: 'dcl-tl-delta' },
          h('span', null, chartText(t, mainKey, { amount: formatChartAmount(Math.abs(delta), unit) })),
          h('span', null,
            chartText(t, 'timeline.deltaKnownSub', {
              rows: primary?.coverage?.pairedRows ?? totals.rows ?? 0,
            }),
          ),
        )
      }

      return h('section', { className: 'dcl-card dcl-tl-summary' },
        h('div', { className: 'dcl-tl-sum-head' },
          h('div', null,
            h('div', { className: 'dcl-tl-kicker' },
              h(Icon, { name: 'coins', tone: 'blue' }),
              h('span', { className: 'dcl-tl-kicker-text' }, t('timeline.totalKicker')),
            ),
            h('div', { className: 'dcl-tl-total' }, summaryTotal),
            h('div', { className: 'dcl-tl-meta' }, summaryMeta),
          ),
          deltaNode,
        ),
        Array.isArray(trendCharts) && trendCharts.length > 0
          ? h('div', { className: 'dcl-tl-charts' }, h(HistoryCharts, { charts: trendCharts, t }))
          : null,
      )
    }

    /**
     * 状态正文：结构化契约 `dcl-panel/1`。
     *
     * 首屏依次是：今日收益卡（今日金额 + 基准行 + 毛节省/重灌代价/净节省）
     * → 主/子代理分账 →「路由策略」卡（状态行 + 模式控件 + 候选 × 时段表 +
     * 配置来源 + 保存提示）→ 近 30 天卡（总额 + 口径标注 + 并入的趋势图）。
     * 每日记录不在首屏重复展示（服务商/订阅商可查，完整流水仍在「详细数据 → 按日」）；
     * 「详细数据」不再有策略区。缺 `history`（旧服务端/降级样本）时趋势图退化为
     * 按分组平铺的图表卡。
     */
    function StatusBody({ text, t, form = null, notice = null, onSave = null }) {
      let data
      try {
        data = JSON.parse(String(text))
      } catch {
        data = null
      }
      const contract = data != null && typeof data === 'object' ? data.contract : null
      if (contract !== PANEL_CONTRACT) {
        return h('p', { className: 'dcl-notice dcl-error' },
          t('contractMismatch') + (contract == null ? '' : ': ' + contract))
      }

      const issues = Array.isArray(data.issues) ? data.issues : []
      const today = data.today || {}
      const baseline = data.baseline || {}
      const savings = data.savings || {}
      const agents = Array.isArray(data.agents) ? data.agents : []
      const meta = Array.isArray(data.meta) ? data.meta : []
      const details = Array.isArray(data.details) ? data.details : []
      const strategy = data.strategy != null && typeof data.strategy === 'object' ? data.strategy : null
      const hasStrategyPanel = strategy != null
        && (typeof strategy.head === 'string' || Array.isArray(strategy.roles))
      const history = data.history != null && typeof data.history === 'object' ? data.history : null
      const total = Number(today.totalMicro) || 0

      const cells = []
      for (const a of agents) {
        const actual = a.multiUnit ? (a.raw || '—') : (a.actual || '—')
        const pct = !a.multiUnit && a.actualMicro != null && total > 0
          ? Math.min(100, (a.actualMicro / total) * 100)
          : 0
        const savingText = a.multiUnit ? '—' : (a.savingText || t('saving.noneShort'))
        cells.push(
          h('span', { className: 'dcl-agent-label', key: a.kind + ':l' }, a.label),
          h('span', { className: 'dcl-agent-track', key: a.kind + ':t' },
            a.multiUnit || a.actualMicro == null
              ? null
              : h('span', { className: 'dcl-agent-fill', style: { width: pct + '%' } }),
          ),
          h('span', { className: 'dcl-agent-actual', key: a.kind + ':a' }, actual),
          h('span', {
            className: 'dcl-agent-saving' + (a.savingTone === 'none' || a.savingText == null ? ' is-empty' : ''),
            key: a.kind + ':s',
          }, savingText),
        )
      }

      const chip = (key, label, value) => h('div', { className: 'dcl-chip', key },
        h('div', { className: 'dcl-chip-k' }, label),
        h('div', { className: 'dcl-chip-v' + (value == null ? ' is-empty' : '') }, value == null ? '—' : value),
      )

      const regularGroups = details.filter((g) => g != null && g.collapsed !== true)
      const collapsedGroups = details.filter((g) => g != null && g.collapsed === true)
      const historyGroups = regularGroups.filter((g) => g.id === 'history')
      const infoGroups = regularGroups.filter((g) => (
        g.id !== 'history' && !(hasStrategyPanel && g.id === 'strategy')
      ))

      // 概览只放归属/委派等摘要；策略摘要统一放首屏「路由策略」卡。
      const overviewMeta = hasStrategyPanel ? meta.filter((m) => m?.id !== 'strategy') : meta
      const metaRows = overviewMeta.length > 0
        ? h(OverviewRows, { rows: overviewMeta })
        : null
      // 路由策略独立成首屏一张卡：模式控件、候选 × 时段表、配置来源都在这里。
      const strategyCard = hasStrategyPanel
        ? h('section', { className: 'dcl-card dcl-card-pad', key: 'strategy' },
          h(StrategyPanel, { strategy, form, notice, onSave, t }))
        : null

      const chartGroups = historyGroups.filter((g) => Array.isArray(g.charts) && g.charts.length > 0)
      const historyDetailGroups = historyGroups.filter((g) => Array.isArray(g.rows) && g.rows.length > 0)
      const hasDetails = historyDetailGroups.length > 0 || metaRows != null || infoGroups.length > 0
      const detailsDisclosure = hasDetails
        ? h('details', { className: 'dcl-card dcl-disclosure dcl-details', key: 'details' },
          h('summary', null,
            h(Icon, { name: 'layers', tone: 'neutral' }),
            t('section.details'),
          ),
          historyDetailGroups.map((g, i) => h('div', {
            className: 'dcl-group dcl-subgroup dcl-history-detail',
            key: 'history-detail:' + i,
          },
            h('div', { className: 'dcl-group-h' },
              h(Icon, { name: 'chart', tone: 'blue' }),
              t('section.historyDetail'),
            ),
            h(HistoryRows, { rows: g.rows, t }),
          )),
          metaRows != null
            ? h('div', { className: 'dcl-group dcl-subgroup' },
              h('div', { className: 'dcl-group-h' },
                h(Icon, { name: 'layers', tone: 'neutral' }),
                t('section.overview'),
              ),
              metaRows,
            )
            : null,
          infoGroups.map((g, i) => {
            const [iconName, iconTone] = groupIcon(g.id)
            return h('div', { className: 'dcl-group dcl-subgroup', key: g.id || i },
              g.title
                ? h('div', { className: 'dcl-group-h' },
                  h(Icon, { name: iconName, tone: iconTone }),
                  g.title,
                )
                : null,
              h(GroupRows, { rows: g.rows }),
            )
          }),
        )
        : null

      const trendCharts = history != null && Array.isArray(history.charts)
        ? history.charts
        : chartGroups.flatMap((g) => (Array.isArray(g.charts) ? g.charts : []))
      // 今日收益卡：主数字是**今天**花了多少，下面是基准行与毛节省/重灌代价/净节省。
      // 有 history 时也用它——首屏主数字不该是近 30 天。
      const gainCard = h('div', { className: 'dcl-card dcl-gain', key: 'gain' },
        h('div', { className: 'dcl-gain-head' },
          h(Icon, { name: 'wallet', tone: 'blue', large: true }),
          h('span', { className: 'dcl-gain-k' }, t('ui.today')),
          h('span', { className: 'dcl-gain-rows' }, today.rowsText || ''),
        ),
        h('div', { className: 'dcl-gain-v' }, today.total || '—'),
        baseline.line != null ? h('div', { className: 'dcl-gain-base' }, baseline.line) : null,
        h('div', { className: 'dcl-chips' },
          chip('gross', t('ui.grossSaving'), savings.gross),
          chip('rewarm', t('ui.rewarmCost'), savings.reWarm),
          chip('net', t('ui.netSaving'), savings.net),
        ),
      )

      // 主/子代理分账：插件的核心价值，不能只留在没有 history 的兼容分支里。
      const breakdownCard = agents.length > 0
        ? h('section', { className: 'dcl-card dcl-card-pad dcl-breakdown', key: 'breakdown' },
          h('div', { className: 'dcl-section-head' },
            h(Icon, { name: 'users', tone: 'blue' }),
            h('h3', { className: 'dcl-section-title' }, t('section.breakdown')),
          ),
          h('div', { className: 'dcl-agents' }, cells),
        )
        : null

      const nodes = []
      if (issues.length > 0) {
        nodes.push(h('div', { className: 'dcl-issue', key: 'issues' },
          issues.map((i) => (typeof i === 'string' ? i : i.text)).join(t('join.semicolon'))))
      }

      nodes.push(gainCard)
      if (breakdownCard != null) nodes.push(breakdownCard)
      if (strategyCard != null) nodes.push(strategyCard)

      if (history != null) {
        // 近 30 天：总额 + 口径标注 + 趋势图合在一张卡里，不再单独占一屏。
        nodes.push(h(HistorySummary, { history, today, t, trendCharts, key: 'month' }))
      } else {
        // 没有 history 的旧版兼容布局（旧服务端 / 降级样本）：图表仍按分组平铺。
        chartGroups.forEach((g, i) => {
          nodes.push(h('section', {
            className: 'dcl-card dcl-group dcl-history-group',
            key: g.id || ('chart:' + i),
          },
            g.title
              ? h('div', { className: 'dcl-group-h' },
                h(Icon, { name: 'chart', tone: 'blue' }),
                g.title,
              )
              : null,
            h(HistoryCharts, { charts: g.charts, t }),
          ))
        })
      }

      if (detailsDisclosure != null) nodes.push(detailsDisclosure)
      collapsedGroups.forEach((g, i) => {
        nodes.push(h('details', { className: 'dcl-card dcl-disclosure dcl-diag', key: g.id || ('diag' + i) },
          h('summary', null,
            h(Icon, { name: 'pulse', tone: 'neutral' }),
            g.title || t('group.diag'),
          ),
          h(GroupRows, { rows: g.rows }),
        ))
      })

      return h('div', { className: 'dcl-body' }, nodes)
    }

    /** 只登记自己需要的槽位与字典。 */
    const inject = ['slots', 'locale', 'remote.commands']

    function apply(ctx) {
      injectStyleOnce()

      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'cost-ledger-client: dictionaries')

      // 槽位注册放进 inject 作用域：组件通过 inject face 拿数据，
      // 服务只在 apply 世界里被捕获，渲染回调不直接读 ctx。
      const localeService = ctx.locale
      const activeLocale = () => {
        try {
          const snap = localeService?.getSnapshot?.()
          return snap?.active || 'zh'
        } catch {
          return 'zh'
        }
      }
      ctx.inject(['slots', 'remote'], (scope) => {
        /** 宿主配置表单（ADR-0018）：懒读取；测试/无 settings 服务时返回 null。 */
        const policyForm = () => {
          let forms
          try {
            forms = typeof scope.get === 'function' ? scope.get('configForms') : undefined
          } catch {
            forms = undefined
          }
          if (forms == null || typeof forms.get !== 'function') return null
          try {
            return forms.get('cost-ledger')
          } catch {
            return null
          }
        }
        const readPolicyForm = () => {
          const form = policyForm()
          if (form == null || typeof form.getSnapshot !== 'function') return null
          try {
            const snap = form.getSnapshot()
            if (snap == null) return null
            return {
              status: snap.status,
              writable: snap.writable === true,
              revision: snap.revision ?? null,
              value: snap.value ?? null,
            }
          } catch {
            return null
          }
        }
        const subscribePolicyForm = (listener) => {
          const form = policyForm()
          if (form == null || typeof form.subscribe !== 'function') return () => {}
          try {
            return form.subscribe(listener)
          } catch {
            return () => {}
          }
        }
        const savePolicy = async (ops, expectedRevision) => {
          const form = policyForm()
          if (form == null || typeof form.mutate !== 'function') return false
          try {
            return await form.mutate(ops, expectedRevision == null ? undefined : expectedRevision)
          } catch {
            return false
          }
        }

        scope.slots.inject('settings.section.icon', () => scope.slots.register({
          name: 'settings.section.icon',
          id: 'cost-ledger',
          order: 60,
        }, SectionNavIcon))

        scope.slots.inject('settings.section', () => scope.slots.register({
          name: 'settings.section',
          id: 'cost-ledger',
          order: 60,
          label: () => t('nav'),
          locale: NS,
          /**
           * 组件的数据入口。所有服务读取都发生在**调用时**：
           * 注册阶段碰 `scope.remote` 会中断 apply（实测过）。
           * 语言跟着宿主当前 locale 走（`/ledger --json --locale <id>`）。
           */
          inject: () => ({
            readStatus: async (localeArg) => {
              const sessions = typeof scope.get === 'function' ? scope.get('sessions') : undefined
              const candidates = resolveSessionIds(sessions)
              if (candidates.length === 0) return { kind: 'no-session' }

              const bridge = scope.remote
              if (bridge == null || bridge.commands == null || typeof bridge.commands.execute !== 'function') {
                return { kind: 'unavailable' }
              }

              // 逐个试：宿主会拒绝在某些会话上执行命令（子代理路由归属等），
              // 而快照行没有公开字段能事先分辨。全部失败时报最后一个原因并
              // 说明试过几个——否则用户看到的只是一条语焉不详的 RPC 失败。
              const loc = typeof localeArg === 'string' && localeArg !== '' ? localeArg : activeLocale()
              const statusLine = `/ledger --json --locale ${loc}`
              let lastDetail = null
              for (const sessionId of candidates) {
                const result = await bridge.commands.execute(sessionId, statusLine, [])
                if (result == null || result.ok !== true) {
                  lastDetail = result != null && result.error != null
                    ? String(result.error.message)
                    : formatMessage(loc, 'err.bridgeRejected')
                  continue
                }
                if (result.value === undefined) {
                  lastDetail = formatMessage(loc, 'err.unknownCommand')
                  continue
                }
                const outcome = result.value.result
                if (outcome != null && outcome.kind === 'error') {
                  lastDetail = String(outcome.text)
                  continue
                }
                const text = outcome != null ? outcome.text : undefined
                if (typeof text !== 'string' || text.length === 0) {
                  return { kind: 'empty', sessionId }
                }
                return { kind: 'ok', text, sessionId, form: readPolicyForm() }
              }

              return {
                kind: 'failed',
                detail: candidates.length > 1
                  ? `${lastDetail}${formatMessage(loc, 'err.triedSessions', { n: candidates.length })}`
                  : lastDetail,
              }
            },
            subscribePolicyForm,
            savePolicy,
          }),
        }, CostSection))
      })
    }

    exports.apply = apply
    exports.inject = inject
    exports.CostSection = CostSection
    /** 字典导出供测试与宿主排查核对（与 server/src/plugin/i18n.js 同键同值）。 */
    exports.messages = { zh, en }
    return module.exports
  },
})
