---
status: Draft
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-17
review-by: 2026-12-31
---

# 00 · 文档索引

DSH Cost Ledger —— 按「时段 × 会话角色 × 计费池状态」为 DeepSeek Harness 选择模型路线，并把每次调用记成可回溯的成本账本。

## 当前状态

- **已实现**：计价与快照、单 domain 账本（小时桶/封存/回填/导出/对账能力判定）、影子成本、重灌代价与经济性闸、切换准入与冷却、偏好规则选路与 `agent.model.select()` 接线（`agent/created` 首请求前初始化选路 + `agent/turn-stopping` 轮次边界调整）、生效策略矩阵与 `policy.mode/lock` 最小配置写入、通用模型目录 `models.yaml`（1085 项测试）。
- **唯一规则模型**（[ADR-0014](08-adr/0014-preference-plans.md)、[ADR-0015](08-adr/0015-unified-preferences-panel.md)）：`candidates` + `preferences[role].rules` + `policy.mode/lock` + `baseline`。旧槽位 `routes.preferred/recommended` 加载时由 `normalizeRoutingConfig()` 编译为等价规则，运行时只有一套解析器。`match` 支持 `window` 与 `origin: main|subagent`；子代理独立路由、不继承父路线（[ADR-0010](08-adr/0010-session-as-unit.md) 修订）。
- **命令与面板**：`/ledger [--locale]` 只输出简短摘要；`/ledger refresh/audit/export/backfill` 保留；**`/ledger status` 已移除**。设置页「成本账本」通过 `/ledger --json --locale <id>` 取 `dcl-panel/2` 结构化数据，不再解析文本；诊断组在面板底部折叠区；文案走 `zh`/`en` 字典。
- **当前边界**：M2 代码/验收项已闭合（AC-DATA-06/07、AC-SEC-03 移出 M2 门禁，保留 ID 追溯）；M3 历史复盘口径（[ADR-0016](08-adr/0016-m3-history-contract.md)）与近 30 天图表（[ADR-0017](08-adr/0017-history-chart.md)）已落地：行级 `baseline` 血缘、30 个本地自然日、按基准分组与样本阈值 30；面板 `dcl-panel/2` 首屏依次为今日收益卡、主/子代理分账、「路由策略」卡与近 30 天卡（趋势图并入；实际线取全部可信行实际花费，基准线取同单位可信配对行记录的 shadowCost，有配对行即画双线，无配对行只画实际单线；图表不显示口径括注、徽标或「仅作趋势参考」说明）。已删除 `recommended` 自动建议与刷新成功率门禁（AC-OPS-02 移出；Q-5 可选图表已实现）。
- **配置与写入（[ADR-0018](08-adr/0018-preference-configuration.md)，Accepted）**：`policy.mode/lock` 为宿主 live Config volatile 字段，单一事实源仍是 profile 配置；首屏「路由策略」卡展示 `strategy.head` 状态、配置来源、自定义模式分段控件与合并的「候选 × 时段」表（行候选、列谷/峰段/默认，格写优先/备选/—，基准标候选行，单价来自只增可选 `strategy.candidatePrices` 且只含候选目录基础档；`locked` 且可写时行首单选写 `policy.lock`，auto/off 只读，主/子规则不同时给提示；保存/只读提示卡内可见，不使用原生 `select`），「详细数据」保留近 30 天明细、概览、时段、账本，不再有策略区。真实 desktop profile 已迁移显式 `preferences`（`scripts/migrate-to-preferences.mjs` 可 dry-run + 等价校验）；主/子代理真机验证与隔离 headless 模拟日常对话比对见 [证据](archive/evidence/M3-preference-configuration.md)；新会话/新 spawn 子代理由 `agent/created`（仅 `source === 'startup'`；`isSeeded` 的 fork 子代理跳过）在首请求前按 `origin` 规则初始化选路并记录失败冷却目标（宿主/用户自行改模型时清除），正/反例首请求分别命中 A/B，账本 `candidateId`/`routeSource` 与诊断一致（`resume/clear/compact` 不切，后续轮次由 `turn-stopping` 调整；见 ADR-0001 修订）；降级（failover）豁免仅在当前路线真的不可用时成立（当前路线可用时重判为主动切换过迟滞与经济性闸）。旧槽位配置继续兼容但不再新增写法。
- **通用模型目录与发布（[ADR-0019](08-adr/0019-model-catalog.md)、[09-MODEL-CATALOG](09-MODEL-CATALOG.md)）**：`catalogFile` 支持一份可读 `models.yaml`（模型/价格/自动规则/固定策略/账户池），编译为现有 `candidates`/`preferences`/`baseline`/`policy`/`accounts` 与价格快照；包内自带 `prices/official` 默认加载；包名 `@wenxpro/dsh-cost-ledger` / `-client`（MIT，`engines.dsh`），含 `models.example.yaml`、校验脚本、发布 workflow 与 `smoke-clean-install.mjs` 打包烟测。
- 详细测试与部署自检：`sh scripts/precommit.sh`（文档结构、ESLint 代码规范、单测、客户端 bundle、端到端、功能验证、20 轮不变量、数字一致性、发布包烟测、部署配置）。

ADR 19 篇中 6 篇为 `Proposed`；`0002`、`0008`、`0009`、`0010`、`0011`、`0012`、`0013`、`0014`、`0015`、`0016`、`0017`、`0018`、`0019` 已 `Accepted`。

## 文档索引

| 文档 | 内容 | 状态 |
|---|---|---|
| [PARAMS](PARAMS.md) | 参数默认值唯一事实源 | draft |
| [GLOSSARY](GLOSSARY.md) | 术语与废弃名对照 | draft |
| [01-PRD](01-PRD.md) | 问题/目标/KPI/约束/非目标 | Draft |
| [02-ARCHITECTURE](02-ARCHITECTURE.md) | 模块边界、行为规则 `R-1`…`R-11`、时序与故障域 | Draft |
| [03-INTERFACE](03-INTERFACE.md) | 宿主接缝、配置、适配器、命令与错误码 | Draft |
| [04-DATA](04-DATA.md) | schema、存储布局、保留、迁移、回填、导出 | Draft |
| [05-SECURITY](05-SECURITY.md) | 资产、边界、`T-1`…`T-8` | Draft |
| [06-RUNBOOK](06-RUNBOOK.md) | 观测、处置、回滚、宿主升级 | Draft |
| [07-ACCEPTANCE](07-ACCEPTANCE.md) | M0、`AC-*` 验收矩阵、DoD、黄金向量 | Draft |
| [08-adr](08-adr/) | 决策记录 | 19 篇：6 篇 `Proposed`、13 篇 `Accepted` |
| [09-reviews](archive/reviews/) | 历史评审（归档，只读） | 3 份 |
| [10-evidence](archive/evidence/) | 历史证据（归档，只读；截图不入库） | 46 份 |
| [09-MODEL-CATALOG](09-MODEL-CATALOG.md) | 通用模型目录规范（models.yaml）：模型/价格/自动与固定选路/账户池 | Draft |
| [11-VERIFICATION](11-VERIFICATION.md) | 校验门槛与工程约定 | Draft |
| [archive](archive/README.md) | 归档说明（reviews/evidence/handoff） | — |

## 阅读顺序

1. [01-PRD](01-PRD.md) —— 为什么做、不做什么、怎么算成功。
2. [02-ARCHITECTURE](02-ARCHITECTURE.md) —— 模块边界与行为规则。
3. [03-INTERFACE](03-INTERFACE.md)、[04-DATA](04-DATA.md) —— 宿主接缝/配置/命令，以及落盘结构与不变量。
4. [05-SECURITY](05-SECURITY.md)、[06-RUNBOOK](06-RUNBOOK.md) —— 凭据边界与运维处置。
5. [07-ACCEPTANCE](07-ACCEPTANCE.md) —— 验收矩阵与 DoD。
6. [08-adr](08-adr/)、[GLOSSARY](GLOSSARY.md)、[PARAMS](PARAMS.md) —— 决策、术语与默认值。

## 约定

- **规则按层切分**（`02`/`03`/`04`/`05`/`06`）；验收只在 [07](07-ACCEPTANCE.md)，参数只在 [PARAMS](PARAMS.md)，术语只在 [GLOSSARY](GLOSSARY.md)。
- **ID 只增不改、不复用**；验收编号 `AC-<类别>-<序号>`，历史编号只在归档评审中出现，映射见 [07 附录 C](07-ACCEPTANCE.md#附录-c-编号迁移)。
- **事实锚点**：宿主行为写明版本、路径与核对日期（见 [03 §1](03-INTERFACE.md#1-宿主接缝注册表)）。
- **历史归档**：评审、证据、会话交接统一在 `docs/archive/`；截图与生成预览页不入库（`.gitignore` 拦截）。
- **提交前检查**：`sh scripts/precommit.sh`；改了时段判定后跑 `python3 scripts/check-docs.py --update` 重新生成 [07 附录 A/B](07-ACCEPTANCE.md#附录-a-r-1-黄金向量)。

## 未决问题

M0 问题定义与状态只在 [07 §M0](07-ACCEPTANCE.md#m0-可行性-spike先做) 维护；当前无阻塞性未决项。

## Deferred 项

| 项 | 为什么现在不做 | 重启条件 |
|---|---|---|
| 图表交互与累计/预算视角 | 当前图只读、固定 30 天、按单位最多 2 张；多基准同时对比、缩放/选基准与累计视角均未做（[ADR-0017](08-adr/0017-history-chart.md) 复审触发） | 出现多基准同时对比或累计/预算硬需求 |
| 周期刷新与刷新成功率统计（可选） | 当前刷新为手动可选操作，无调度与完整刷新审计 | 决定做周期刷新并补审计时另记 ADR |
| 真实生产 KPI-2/KPI-3 观测 | 依赖人工站点账单与上线后长期样本，不作为代码门禁 | 真实账单可自动获取或完成长期观测周期 |
| 虚拟 provider 故障转移（ADR-0004 方案 B） | 选择式路由满足当前需求 | 出现请求内 failover 硬需求 |
| `HourlyRollup` 汇总表（ADR-0013） | 单机内存聚合足够 | 账本行数 > 10 万或聚合耗时 > 200ms |
| 池余额扣减与校准（ADR-0013） | 站点不提供可编程余额 | 站点提供可编程余额接口 |
| 会话结果手工打分 / `SessionOutcome`（ADR-0013） | 日常录入负担高 | 需要长期对比实验且样本可自动收集 |

## 已知问题

- **历史账本缺口**：12-11/12-12 的旧账有 42 行带 usage 的 `assistant/message` 未入账且未记 `LedgerGap`；重启后未复现，原因待查。旧记录见归档评审与证据。
- **已知基准样本仍少**：截至 2026-12-17 真实账本带 `baseline` 的已知基准配对样本仅 3 行（2 个基准组），距 30 行阈值仍远；图表目前用全部 510 行实际线 + 509 行配对影子基准线展示，按基准明细里仍标样本不足。长期统计口径已由 ADR-0016 落地（按基准分组、样本阈值 30），真实数据仍需继续积累。
