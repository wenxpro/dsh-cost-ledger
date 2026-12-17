# 10 · 证据（归档）

> 2026-12-16 起历史证据归档到 `docs/archive/evidence/`；按仓库约定**截图与生成预览不入库**，只保留文字结论与复现方式。

存放测试报告、基准、对账记录、演练记录。**没有证据的验收项不能算通过**（见 [07-ACCEPTANCE](../../07-ACCEPTANCE.md)）。

命名约定：

| 前缀 | 内容 | 对应 |
|---|---|---|
| `M0-*.md` | spike 观测记录（含原始数据与截图） | Q-1…Q-6 |
| `M1-coverage.md` | 账本覆盖率抽样报告 | AC-FUNC-09 |
| `M1-reconcile-*.md` | 对账批次记录（含站点账单截图） | AC-FUNC-10 |
| `M2-ab.md` | 成本/通过率 A/B 报告（≥ 30 任务） | AC-FUNC-11 |
| `M2-switch-log.md` | 切换次数与失败率观测 | AC-FUNC-04/AC-DATA-05 |

每份证据至少写清：环境（宿主版本、插件版本、配置摘要）、方法、原始数据、结论、复现步骤。

## 已有

| 文件 | 对应 | 结论 |
|---|---|---|
| [M0-log-baseline.md](M0-log-baseline.md) | Q-2、Q-7 | Q-2 初测（小样本 0.37%）；Q-7 通过 |
| [M0-probe-subscription.md](M0-probe-subscription.md) | Q-10 | 通过：全局 `ctx.on` 可订阅 `session/event` |
| [M0-q1-turn-boundary.md](M0-q1-turn-boundary.md) | Q-1 | 部分通过：`turn-stopping` 作用于下一回合首 step |
| [M0-host-version-delta.md](M0-host-version-delta.md) | 版本校准 | 通过：升级到 `0.2.2-rc.5`，子包版本一致；记录 3 处 API 变更 |
| [M0-q3-hour-bucket.md](M0-q3-hour-bucket.md) | Q-3 | 通过（有条件）：SSD 上 p99 5.5ms；机械盘长尾 1.4s |
| [M0-q2-estimate-accuracy.md](M0-q2-estimate-accuracy.md) | Q-2 | 通过（修订判据）：缺失率约 0.3%；估算不可用于统计，已按 R-6a 排除 |
| [M1-pricing-shapes.md](M1-pricing-shapes.md) | Q-4 输入 | 三家官方定价页的形状调研；结论落地为 ADR-0012 |
| [M1-host-usage-fields.md](M1-host-usage-fields.md) | AC-DATA-01/03 | 宿主 usage 与事件形状实测；纠正三处设计错误 |
| [M1-schema-computation.md](M1-schema-computation.md) | AC-DATA-03、AC-DATA-11 | 727 条 usage 全量验证：`cacheWrite` 是本次新建量；分段维度只有长度；发现并修复倍率越界与精确重算两处缺陷。§2.8 调研 LiteLLM 源码交叉验证：`imageOutput` 是「子集数量 + 独立单价」，并据此定死两处 P0 语义 |
| [M1-ledger-freeze.md](M1-ledger-freeze.md) | AC-DATA-02 | 通过（单元层）：`settle`/`replay` 结构上不接受当前快照，改价前后历史行金额不变；倍率固化在 `effective` 里，重放不重复叠加；四种失败路径均不回退到当前价 |
| [M1-pricing-failure-paths.md](M1-pricing-failure-paths.md) | AC-DATA-03 | 8 条判据中 7 条由引擎覆盖并实测通过；「usage 缺失→估算」属插件层（依赖 `ctx.tokenMeter`），故 AC-DATA-03 整体仍为「待」 |
| [M1-compat-versioning.md](M1-compat-versioning.md) | AC-COMPAT-01 | 契约层：五个 domain 声明正确、字段只增可选；宿主拒绝规则已实测（负数 version、compatibleVersions ≥ version、非法表名）；无 storage backend，集成层未验 |
| [M1-event-mapping.md](M1-event-mapping.md) | AC-DATA-01 | 映射层：6581 个真实事件 → 752 行，与独立统计一致；0 幂等键冲突；`assistant/attempt` 实测无 usage 字段；无 usage 的 message 全部 interrupted；storage 层幂等未验 |
| [M1-ledger-write.md](M1-ledger-write.md) | AC-DATA-09 | 写入层：752 行 → 15 个小时桶，重放全部幂等跳过；封存桶不追加；只写涉及的桶。假 domain 验证，真实后端未测 |
| [M1-verification-gates.md](M1-verification-gates.md) | 工程 | CI 从「只查文档」扩到三层（文档/测试/数字）；新增固定 fixture 端到端与 check-facts；记录返工率基线 8/41 |
| [M1-window-classification.md](M1-window-classification.md) | AC-FUNC-01 | R-1 落地：25 条黄金向量 + 6 条非法配置逐条比对；夹具由独立参考实现生成并用脚本守住漂移 |
| [M1-coverage.md](M1-coverage.md) | AC-DATA-05 | 未达标：860 行真实抽样，默认配置 0%；配全 manual 后 100% 但 5/6 单价为近似值 |
| [M1-pricing-shape-guard.md](M1-pricing-shape-guard.md) | AC-SEC-05 | 三份真实宿主目录夹具 + 黄金输出；四种结构变化报 `PRICING_SHAPE_UNSUPPORTED`；修掉 `.manifest` 误报 |
| [M1-refresh-failure.md](M1-refresh-failure.md) | AC-FUNC-08 | 失败不清 `latestId`、指针标 `stale`、`stale` 不阻止计价；冷启动与故障区分开 |
| [M1-refresh-dedup.md](M1-refresh-dedup.md) | AC-FUNC-07 | 单飞与 hash 去重可验；修掉 `snapshotFromScraped` 缺 `hash/source/base`、过不了自身 schema 的缺陷 |
| [M1-compat-integration.md](M1-compat-integration.md) | AC-COMPAT-01 | 真实 JSON backend：旧版本可读且不重写；per-record 高版本静默屏蔽、single 布局显式 `version-mismatch` |
| [M1-lifecycle.md](M1-lifecycle.md) | AC-OPS-03 | 两个定时器卸载后零存活、命令 disposer 生效、不调 `saveSelection()`；真机 3.5s 正常退出 |
| [M1-backfill.md](M1-backfill.md) | AC-DATA-10 | 幂等与报告自洽可验；真机暴露并修掉 `ctx.storage.domain` 服务名错误与「domain 比队列先关」的丢行缺陷 |
| [M1-usage-estimation.md](M1-usage-estimation.md) | AC-DATA-03 | usage 缺失时按 CJK 分档估算（中文 2.07 / 英文 3.14），`provenance` 标 `both`，估算行被 R-6a 排除出统计 |
| [M1-network-boundary.md](M1-network-boundary.md) | AC-SEC-04 | https/白名单/跨主机重定向/流式大小上限/超时逐条可验；修掉 512KiB≠P-13 与「先读完再检查」两处缺陷 |
| [M1-secret-redaction.md](M1-secret-redaction.md) | AC-SEC-01 | 8 种密钥形状在日志/诊断出口统一打码；源码静态扫描无硬编码；真写入路径四通道抽检 |
| [M1-export-redaction.md](M1-export-redaction.md) | AC-COMPLIANCE-01 | 导出默认把 `sessionId` 换成 sha256 前缀，`--reveal` 才明文；审计条目嵌一层避免 `kind` 覆盖 |
| [M1-role-resolution.md](M1-role-resolution.md) | AC-FUNC-02 | 四层回退全组合；`allowedProviders` 两级空列表语义相反；质量门查出 03 示例的真实缺陷 |
| [M1-seam-detection.md](M1-seam-detection.md) | AC-FUNC-10 | 缺接缝只停用依赖上下文、写 `SEAM_MISSING` 带接缝名、会话可继续；`dryRun` 下 storage 不算必需 |
| [M1-ledger-gaps.md](M1-ledger-gaps.md) | AC-DATA-13 | 溢出丢 N 行记 N、关闭时残留行记 `write-failed`；缺口按 `YYYYMM` 月桶写入，`window` 不编造 |
| [M1-provenance-sparse.md](M1-provenance-sparse.md) | AC-DATA-12 | 全可信行不落 `provenance` 键；修掉空对象被写成 `{}` 的缺陷，体积逐字节一致 |
| [M1-architecture-simplification.md](M1-architecture-simplification.md) | ADR-0013 | 架构收敛的实测依据：752 行/$7.24 的体量、99.94% 缓存命中率下单次跨模型切换损失可达 $1.14、人工维护负担、宿主目录已含价表 |
| [M1-catalog-loading.md](M1-catalog-loading.md) | AC-FUNC-07/08 | 宿主目录 44 文件 → 42 快照 / 2016 规则；抽样 680 条 0 失败；阈值严格大于的 +1 换算实测；分段规则逐层继承 |
| [M1-status-command.md](M1-status-command.md) | AC-OPS-03 | 宿主命令契约实测；status 输出含价表/池/账本/队列；修掉 dryRun 跳过计价、Command Code 目录形状不同两处问题 |
| [M1-host-integration.md](M1-host-integration.md) | AC-OPS-03、AC-FUNC-10 | 真机激活成功（42 快照 / 2016 规则 / 1 命令 / status 可自调用）；修掉 Config 需 schemastery、ctx.commands 需 inject、schema 未导出三个真机问题 |
| [M1-client-surface.md](M1-client-surface.md) | AC-OPS-03 | Web 客户端设置页「Cost router」真机跑通：lazy-CJS bundle 手写、走 `commands.execute` 取 `/cost status` 文本；修掉槽位需 `ctx.inject` 作用域、激活期读服务属性中断 apply、设置页无当前会话三处问题 |
| [M0-q9-backfill.md](M0-q9-backfill.md) | Q-9 | 通过：8/8 会话只读成功，revision 未变 |
| [M2-peak-switch-live.md](M2-peak-switch-live.md) | R-4、R-11、Q-1 | 隔离真机：放行 4 次（2 次 `reWarmCost` 非零）、`SWITCH_COOLDOWN` 4 次（含峰谷边界触发）；§6 补真实峰段与手动模式（run5/run6）；§9 真实 desktop 部署拒绝；§10 run7 复核 `reasoningEffort` max→high 降档生效与 `routeSource: "plugin"` |
| [M2-status-surface-redesign.md](M2-status-surface-redesign.md) | AC-OPS-03 | `/cost` 文本按显示宽度对齐、首屏固定「今日金额」；面板两根条共用一个网格、空态不画假条；契约升 `dcr-status/3`；964 单测零改动通过；真机已验（面板 + 命令文本）；首屏形态同日被 `dcr-status/4` 取代 |
| [M2-savings-attribution.md](M2-savings-attribution.md) | ADR-0010、R-10、AC-DATA-07 | 账本行加 `origin`/`parentSession`/`delegationDepth`/`routeSource`；首屏改为基准对比（毛／重灌／净）＋主/子代理各自节省；契约 `dcr-status/4`；990 单测全过；桌面重启已加载、真实 217 行驱动 `/cost status` 通过；修掉 `select()` 同步派发导致的 `routeSource` 错标（run7 真机复核为 `plugin`）；人工视觉复核仍待看 |
| [M2-subagent-routing.md](M2-subagent-routing.md) | ADR-0010、R-10 | 自代理会话已被插件观测、记账并独立切换；当时账本无 `origin`/`parentSession` 归因（当日后续已补，见 M2-savings-attribution）；`tool-subagent.agentOptions` 可钉住子代理路线 |
| [M2-preference-plans.md](M2-preference-plans.md) | ADR-0014、R-2、R-3、R-5 | 路线目录 + 偏好规则 + `auto/locked/off` + 显式 baseline；旧槽位配置零改动兼容；账本 `candidateId` 可选字段（按实际路线匹配）；当时契约 `dcr-status/5`（后由 M2-i18n 升 `/6`）；1016 单测全过；隔离 headless run10 验证 `auto` 切换、`candidateId` 落盘与 `routeSource: plugin` |
| [M2-i18n.md](M2-i18n.md) | ADR-0014、AC-OPS-03 | 状态/摘要/面板文案全部走 zh/en 字典（中文自然中文、英文全英文）；`/cost status --locale` 与配置 `locale`；面板跟随宿主语言并去掉「诊断」组（异常进「要看的」）；契约 `dcr-status/6`；1022 单测 + 客户端 zh/en 渲染全过；zh/en 面板已截图核验（截图不入库） |
| [M2-preferences-unified-panel.md](M2-preferences-unified-panel.md) | ADR-0010 修订、ADR-0014 修订、ADR-0015、AC-OPS-03 | 偏好规则成为唯一模型（旧槽位编译为等价规则）；子代理按 `match.origin` 独立路由（不继承父路线）；移除 `/cost status`，`/cost` 只出摘要，面板改取 `dcr-panel/1` 结构化 JSON 并把诊断折叠；1028 单测 + 客户端三项全过；隔离 web 真机 UI 中文/英文/诊断展开核验（截图不入库） |
| [M3-history-review.md](M3-history-review.md) | ADR-0016、AC-DATA-14、KPI-3 | M3 历史复盘：`baseline` 基准血缘、近 30 天按日/角色/时段/候选/来源/主子/池/基准聚合、基准未知不混算、样本不足提示；面板 `dcr-panel/2` 直接展示历史组；移除 `recommended` 自动建议与曲线/刷新成功率门禁 |
| [M3-preference-configuration.md](M3-preference-configuration.md) | ADR-0018、ADR-0014、ADR-0015 | 宿主 live Config 接缝真机探针通过（`policy.mode/lock` volatile、`configForms` 写入 profile patch 覆盖行并热更新、写 `config-change` 审计）；desktop profile 迁移显式 `preferences`；面板首屏重排为今日收益卡 + 主/子代理分账 + 「路由策略」卡（自定义模式分段控件、候选 × 时段表、`strategy.candidatePrices` 单价）+ 近 30 天卡（趋势图并入）并经本地渲染复核；接入 `agent/created`（仅 `startup`）首请求前选路后，真实主/子代理首请求分别命中 A/B，账本 `candidateId`/`routeSource` 与诊断一致；desktop 新会话也在发送首条消息前触发 `agent-created`，改用 opencode-go 候选后首请求成功落账（`candidateId`/`baseline`/`routeSource` 一致）；隔离 headless 真实 API 模拟日常对话（主多步 + 子代理委派）后面板数字与独立手算 30 项一致 |
