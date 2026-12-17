# 08 · 决策记录（ADR）

一条决策一页，只记**单向门**或跨版本约束。普通实现细节不进来。

| ADR | 决策 | 状态 | 影响 |
|---|---|---|---|
| [0001](0001-route-at-turn-boundary.md) | 路由只在轮次边界生效，配预检与回切（被 ADR-0013 修订：长会话保缓存；2026-12-17 增补 `agent/created` 启动初始化首请求前选路，`resume/clear/compact` 除外） | Proposed | 缓存/压缩可控，切换最多延迟一轮；新会话/子代理首请求可按偏好 |
| [0002](0002-immutable-price-snapshots.md) | 快照不可变、易变状态放指针、账本引用 `snapshotRef` | Accepted | 历史可复现，需要保留策略 |
| [0003](0003-billing-mode-state-machine.md) | 每池状态机 + 手工校准 + 迹象信号（被 ADR-0013 修订：砍余额扣减） | Proposed | 收敛为 4 个确定性状态 |
| [0004](0004-selection-over-virtual-provider.md) | 先用 `select()`，虚拟 provider 只做故障转移 | Proposed | 可审计，无法请求内 failover |
| [0005](0005-pricing-source-adapters.md) | 定价源适配器 + 周期/手动刷新（被 ADR-0013 修订：默认宿主目录 + 本地覆写） | Proposed | M1 零网络依赖，联网抓取降为可选 |
| [0006](0006-quality-gate-proxy-metrics.md) | 质量门用用户声明，不维护能力目录（被 ADR-0013 修订：去掉手工打分） | Proposed | 保留 `attested`，去人工结果标注 |
| [0007](0007-price-is-not-the-steering-wheel.md) | 价格不是方向盘：只做记账、可用性、提示 | Proposed | 可解释，吃不到闪促 |
| [0008](0008-account-and-pool.md) | 账户与计费池独立，provider 多对一归属 | Accepted | 与真实账号一致，覆盖需手配 |
| [0009](0009-ledger-hour-buckets.md) | 账本 per-record + UTC 小时桶（被 ADR-0013 修订：单 domain、去 Rollup） | Accepted | 写放大可控，查询按需聚合 |
| [0010](0010-session-as-unit.md) | 会话是 v1 的标注与统计单位；子代理独立路由（2026-12-16 修订，原「继承父路线」删除） | Accepted | 可靠，粒度较粗；子代理按 `origin` 规则独立选路 |
| [0011](0011-integer-micro-units.md) | 金额与额度用整数微单位 | Accepted | 可精确对账，展示需转换 |
| [0012](0012-pricing-rule-shape.md) | 价格是「条件→单价」规则集而非标量；用量与金额单位开放命名空间 | Accepted | 覆盖分段/倍率/非 token 计量，行体积增加 |
| [0013](0013-architecture-simplification.md) | 架构收敛：长会话保缓存、2 模块 1 domain、默认本地价表、去余额估算与手工打分 | Accepted | 消除过度设计与缓存负收益，M1 可直接闭环 |
| [0014](0014-preference-plans.md) | 路线目录 + 偏好规则 + `auto`/`locked`/`off` 三模式；显式基准；旧槽位兼容（2026-12-16 修订：成为唯一规则模型） | Accepted | 用户偏好可扩展到任意模型；价格仍不参与选择 |
| [0015](0015-unified-preferences-panel.md) | 统一偏好规则（旧槽位编译、`match.origin` 子代理独立路由）；`/ledger` 只留摘要、移除 `/ledger status`；面板改取 `dcl-panel/1` 结构化数据 | Accepted | 单一解析路径；主/子可按规则区分；面板不再解析文本 |
| [0016](0016-m3-history-contract.md) | M3 历史复盘与长期统计口径：`LedgerEntry.baseline?` 基准血缘、按基准分组与样本阈值（30）、删除 `recommended` 自动建议/曲线与刷新成功率门禁 | Accepted | 跨天收益不混基准；样本不足明确提示；面板契约 `dcl-panel/2` |
| [0017](0017-history-chart.md) | 近 30 天历史图表：实际线取全部可信行实际花费，基准线取同单位可信配对行记录的 shadowCost（2026-12-17 修订：不按基准组/阈值选线，图表只用真实数据、移除口径括注与默认对比说明）、30 个本地自然日、按单位分图；`history.charts` 可选字段 | Accepted | 图看趋势、表看精确值；不混基准/单位；按基准分组与样本阈值仅用于详细数据明细 |
| [0018](0018-preference-configuration.md) | 路由配置化与主/子代理偏好验证：宿主 live Config 接缝已接入（`policy.mode/lock` volatile）；单一事实源仍是 profile 配置；生效策略矩阵与显式 `preferences` 迁移已落地；写入限定 `mode/lock` 并写审计；主/子代理真机验证完成，并用 `agent/created`（仅 `startup`）修复首请求不按子代理偏好的问题；面板首屏「路由策略」卡（自定义模式分段控件 + 合并的候选 × 时段表 + 只增可选 `strategy.candidatePrices` 单价；`locked` 时表内单选写 `policy.lock`）与今日收益卡/主/子代理分账/近 30 天卡（趋势图并入）已上线；降级豁免重判与 `agent/created` 边界（`isSeeded` 跳过、失败目标冷却/清理）已落地 | Accepted | 配置先解释、再迁移、后写入；主子偏好首请求即生效并有真机证据；策略只在首屏一处展示、保存提示卡内可见；首屏同时呈现今日净节省与主/子分账 |
| [0019](0019-model-catalog.md) | 通用模型目录 `models.yaml`（可读 YAML：模型/价格/自动与固定选路/账户池）编译到现有偏好配置与价格快照；`catalogFile` 加载/严格校验；包内官方价表默认加载；公开发布包名/MIT/发布 workflow/打包烟测 | Accepted | 任意 provider 可自助接入；显式配置覆盖目录默认值；订阅固定月费 v1 不摊销；价格优先级目录 > manual > official > 宿主目录 |

状态语义：`Proposed` 待评审；`Accepted` 已生效并约束实现；`Conditional` 带条件生效；`Superseded` 被新 ADR 替代（保留并链接）。

评审通过后由评审记录（[09-reviews](../archive/reviews/)）确认状态迁移；迁移时把「实施记录」小节补成实际结果，蓝图期保持「未实施」并注明阶段。

**2026-12-02 状态迁移**：ADR-0002 / 0008 / 0009 / 0010 / 0011 由 `Proposed` 转 `Accepted`，
依据是这些决策的对应代码已落地并有测试与证据（见各自「实施记录」与
[实现与文档对账审计](../archive/reviews/2026-12-02-implementation-docs-audit.md) §8）。
其余 11 篇保持 `Proposed`，其中 0001/0003/0004/0005/0006/0007 的实现待 M2。

**2026-12-16 状态迁移**：ADR-0017 经项目所有者批准由 `Proposed` 转 `Accepted`；`historyReport` 图表聚合、`history.charts` 可选字段与客户端渲染均已落地并通过全量单测。
