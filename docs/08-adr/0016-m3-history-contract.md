# ADR-0016：M3 历史复盘与长期统计口径（基准血缘、样本阈值、只读洞察）

> 状态：Accepted
> 日期：2026-12-16
> 决策人：项目所有者
> 影响范围：`R-6`、`KPI-3`、`04-DATA`、`07-ACCEPTANCE`、面板契约 `dcl-panel/2`

## 1. 背景

M2 收尾后对旧 M3 设计做了评估，旧设计的三项主要承诺已不完全合理：

- **旧成本曲线面板（Q-5）**：M2 已落地只读设置面板（今日/基准/节省/主-子/策略/时段/账本/折叠诊断）。真正缺的是跨天复盘（按日期、角色、时段、候选/来源/池切片与样本量），不是 SVG 曲线本身；「哪个 design×execute 组合在哪个时段最划算」也超出当前账本数据模型（一行只有单条路线，没有组合级归因与质量信号，真实样本仍少）。
- **`recommended` 自动建议**：`recommended` 是旧双槽位概念，统一偏好规则后已退化为兼容输入；ADR-0007 禁止按价格自动选路，质量数据仍缺失，ADR-0013 已取消日常手工打分，重启条件自相矛盾。
- **AC-OPS-02 / KPI-6 刷新成功率**：当前刷新是手动可选的 `/ledger refresh`，没有周期刷新调度，审计也没有完整记录每次刷新的成功/失败，按账户按周成功率算不出来，不能作为 M3 门禁。
- **长期收益统计**：`shadowCost` 行未记录基准身份，改 `baseline` 后跨天汇总会混基准；`routeSource` 只在进程内观察，重启后未知；此前已明确要讨论。

## 2. 决策

### 2.1 基准血缘（`LedgerEntry.baseline?`）

- 账本行新增可选字段 `baseline: { provider, model, candidateId? }`，在写入时与 `shadowCost` 一并定稿。
- 旧行缺失 `baseline` 归「基准未知」；**不回填、不重算**。
- 跨天/分组统计的节省结论**按基准分组**：不同基准组的实际/影子成本不合并成一个节省率；基准未知的行只报实际成本，不做节省结论。图表侧展示全部可信行实际线 + 同单位可信配对行 shadowCost 基准线，不按基准组/阈值拆线（ADR-0017，2026-12-17 修订），不改变分组结论与 `unknown` 组口径。

### 2.2 历史复盘（近 30 天）

- `historyReport(entries, { now, timeZone, days=30, minSamples=30 })` 纯函数聚合：
  - 滚动窗口默认 30 个本地自然日（窗口口径由 [ADR-0017](0017-history-chart.md) 明确为含今天的 30 个日期）；按本地日、角色、时段、候选、来源、主/子来源、池、基准分组；
  - 金额只统计 `costStatistics` 为真的行（R-6a）；
  - 基准组节省结论需要配对影子行数 ≥ 30；不足明确标 `sampleSufficient: false` 并展示「样本不足」，不输出「最优」结论；
  - `routeSource` 仍不持久化：重启后的未知行单列 `unknown`，不编造归属。
- 面板契约升到 `dcl-panel/2`：`/ledger --json` 增加 `history` 顶层数据，并在详情区直接展示（不折叠）「近 30 天」分组（区间、花费、样本、按基准、按日、按候选）；只读，不改配置。

### 2.3 移除不合理的 M3 内容

- **删除 `recommended` 自动建议**：不再自动生成/修改路线配置；保留只读洞察（历史/收益/切换统计）。
- **Q-5 曲线不再是门禁**：M3 历史复盘以表格 + 分组 + 样本提示为必需；SVG 图表保留为可选未来项。
- **AC-OPS-02 移出 M3 门禁**（保留 ID 追溯）：手动刷新无周期调度、无完整刷新审计；KPI-6 保留为人工/诊断观测，若未来实现周期刷新另记 ADR。

## 3. 后果

- 正面：跨天/跨基准收益结论可解释；样本不足不会假装有结论；M3 范围收敛到真正缺失的历史复盘；不引入自动改配置的风险。
- 负面：新增 `baseline` 字段只对之后的写入行生效，历史数据会存在「基准未知」组；面板 payload 增加历史数据。
- 迁移：`baseline` 只增可选，旧行/旧 domain 可读；`dcl-panel/2` 仅影响本插件客户端，已同步升级。

## 4. 实施记录

- 实际结果：已实现（2026-12-16）。`domain/specs.js` + `ledger/write.js` 增加可选 `baseline`；`ledger/history.js` 实现 `historyReport`；`index.js` 写入 `baseline` 并装配近 30 天历史；`plugin/commands.js` 输出 `dcl-panel/2` 与直接展示的历史分组；`plugin/i18n.js` 增加中英文历史文案；`cost-ledger-client` 契约升 `/2`。
- 测试：新增 `test/history.test.js`（窗口/基准分组/unknown/多单位/尺寸样本）、`shadow-integration`/`preferences` 断言 `baseline` 落盘、`commands`/`status-readback`/`render-shape` 覆盖面板历史分组；全量单测通过。
- 证据：[M3-history-review](../archive/evidence/M3-history-review.md)。
- 未关闭：真实生产 KPI-2/KPI-3 仍靠上线后人工/观测；SVG 图表已由 [ADR-0017](0017-history-chart.md) 实现，周期刷新仍为可选。

## 5. 复审触发

- 真实长期数据出现多基准切换、或需要更强的组合级归因/质量信号；
- 决定实现周期刷新与刷新审计时重新启用 KPI-6 门禁；
- 图表需求明确且 Q-5 验证通过时可另立可选任务。
