---
status: Draft
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-17
review-by: 2026-12-31
---

# 07 · 验收

证据阶梯（由弱到强）：静态检查 → 单元测试 → 集成/接口测试 → 端到端/真机 → 线上观察。
`SKIP` 不等于通过；`N/A` 必须写原因与批准人；非功能项没有证据只能「有条件通过」。

## M0 可行性 spike先做

M0 决定设计是否成立。**任一 `必须` 项不通过，先改设计，不要进入下一个里程碑。**

| Q | 假设 | 方法 | 通过判据 | 不通过时的设计变更 | 上游是否声明该保证 | 必须 |
|---|---|---|---|---|---|---|
| Q-1 | `select()` 在回合边界调用，稳定作用于下一回合首个 step，且不打断当前回合 | 分别用 `agent/turn-stopping` 与 `session/event` 的 `turn/end` 作挂载点，各连续 20 回合 select 到不同模型，记录实际请求头 | 20/20 作用于下一回合首 step；当前回合不被打断；两种挂载点各自的歧义（steering 续接、竞态）已记录 | 采用表现更好的挂载点并改 R-4；都不行则退回「只在新会话切换」并改 ADR-0001 | 否（自建） | M2 |
| Q-2 | `assistant/message.usage` 的缺失率可接受；缺失时 `tokenMeter` 估算可用 | 抽样 100 次调用（覆盖每个 provider），统计 usage 缺失率与估算偏差 | 缺失率 < 1%；估算偏差**不设精度要求**——估算行按 R-6a 被排除在统计口径外 | 已按 R-6a 处理：`estimated` 行不计入 KPI-1/KPI-2 | 否（README 明示 approximate） | M1 |
| Q-3 | `per-record` 布局 + 小时桶能承受写入量 | 在 1 万行/日的合成负载下测追加：单次写入耗时、桶体积、封存后不再改写、崩溃后不丢已提交桶 | 单次追加 < 20ms；单桶 < 1MB；封存后无写入；崩溃模拟后已提交桶完整 | 降级为「JSONL 追加文件 + 启动加载」并记 ADR，或改 SQLite backend | 否（自建） | M1 |
| Q-4 | （已降级，ADR-0013）外部站点的定价接口可编程获取 | M1 改为默认读宿主目录 + 本地 `manual` 覆写，不再阻塞 M1；接入可选联网源时再对目标站点实测 `fetch` | 字段稳定可解析，误差 < 1% | 该站继续用宿主目录 + `manual` 覆写 | 否（自建） | 可选 |
| Q-6 | `MODEL_SWITCH_COMPACTION_FAILED` 出现在可捕获的位置，回切可行 | 长会话分别切换同窗口与跨窗口路线各 10 次，记录失败出现的时机与后续可观察性 | 失败可在下一回合边界前观察到，且回切成功 ≥ 9/10 | R-11 改为「只允许同窗口切换」，跨供应商仅在新会话生效 | 否（自建） | M2 |
| Q-7 | 额度类失败在 commandcode 路径上映射为 `QUOTA`/`ACCOUNT_QUOTA` | 构造余额不足请求，记录 `turn/end.reason.error.code` | 观测到 `QUOTA` 或 `ACCOUNT_QUOTA`，且 `turn/end` 可被插件订阅到 | R-5 的额度触发改为「HTTP 402/限流特征」或退化为纯人工 | 否（自建） | M2 |
| Q-8 | （已简化，ADR-0013）订阅池的 `covers` 与 `periodEnd` 配置够用 | 验证仅配置 `covers` 与 `periodEnd`（不再校准余额）能否在面板/`/ledger --json` 清晰复核 | 配置 ≤ 2 字段、状态准确 | 退化为纯 API 池记账 | 否（自建） | M1 |
| Q-9 | 历史会话可按需读取（回填） | 用持久化读句柄或 `session-query` 读取历史会话的 `assistant/message` | 能按会话列举带 usage 的消息，且不改变日志 | backfill 降级为「仅从安装后开始记账」，KPI-3 基线改用锁定期 | 否（自建） | M1 |
| Q-10 | 第三方插件可订阅 `session/event`（或等价读路径） | 写最小插件订阅并观察 `assistant/message`、`turn/end` | 能稳定收到已提交事件，含 `seq` 与 `usage` | 改用 `ctx.sessionProjections` 注册单元（需重写 R-6 的取数方式） | 否（自建） | M1 |
| Q-5 | 浏览器端可画曲线（M3 可选，非门禁） | 已按 [ADR-0017](08-adr/0017-history-chart.md) 用 HTML + 内联 SVG 实现近 30 天历史图，不引入图表库 | 轻量图表在 100KB 内可接受；`history.charts` 只增可选字段 | 维持表格 + 导出 | 否（自建） | 可选（已实现） |

**已取证**：Q-2（通过，修订判据）、Q-3（通过，介质敏感）、Q-9（通过）、Q-7（通过）、Q-10（通过）、Q-1（部分：`turn-stopping` 已验证，steering 续接与跨模型待测）；另有宿主版本校准记录。见 [10-evidence](archive/evidence/) 下七份报告。

产出：`docs/archive/evidence/M0-*.md`（含原始观测记录），并回填 [00-README](00-README.md#未决问题) 的 Q 状态。

## AC 矩阵

来源列写规则/KPI/威胁 ID；`—` 表示工程约束。

| AC | 类别 | 来源 | 判据 | 证据类型 | 里程碑 | 状态 |
|---|---|---|---|---|---|---|
| AC-FUNC-01 | 功能 | R-1 | 附录 A 的 25 条向量全过；附录 B 的 6 条非法配置全被拒；[03 §2](03-INTERFACE.md#2-插件配置) 的示例配置本身合法 | 单元测试（向量由脚本生成） | M1 | 通过（`window.test.js` 43 项：25 条向量逐条比对、6 条非法配置的错误码逐条比对、示例配置展开为 8 段；夹具由 `scripts/check-r1-fixture.py` 守住漂移。见 [M1-window-classification](archive/evidence/M1-window-classification.md)） |
| AC-FUNC-02 | 功能 | R-2、R-10 | 角色解析顺序（会话标注 > 工作区 > 默认）全组合正确；`recommended ≠ preferred` 且未声明 `qualityFloor.attested` → 保存被拒 | 单元测试 | M1 | 通过（`role.test.js` 37 项：四层回退逐层移除、`highValue` 用 `??` 语义、`allowedProviders` 两级空列表对照、质量门；`apply` 联动验到落盘行的 `role`/`lane`。**顺带修掉 03 §2 示例缺 `qualityFloor.attested` 的真实缺陷**。见 [M1-role-resolution](archive/evidence/M1-role-resolution.md)） |
| AC-FUNC-03 | 功能 | R-3 | 四状态优先级正确（`disabled > expired > expiring > active`）；`expiring` 覆盖时段判定；`QUOTA` 证据只触发路线冷却 P-06、不改池状态（ADR-0013 砍掉余额扣减与 `draining`/`exhausted`） | 单元测试 | M2 | 通过（`domain/pool.js` 17 项、`domain/cooling.js` 16 项、`domain/route.js` 19 项。`adjustLane` 在 preferred 池 expiring 时覆盖 R-1 判定；冷却表结构上**没有**修改池状态的入口，这条约束由类型而非约定保证） |
| AC-FUNC-04 | 功能 | R-4、Q-1 | 20 轮观测：切换只发生在轮次边界、每轮至多一次、不打断当前回合；经济性算不出时，已跑完一回合的会话默认不再主动切换（`ROUTE_SWITCH_SESSION_STARTED`） | 集成 + 真机日志 | M2 | 通过（**20 轮观测已跑**，`scripts/verify-20-rounds.mjs` 并接入 precommit 第 4b 层：场景 1 默认策略 20 轮总切换 1 次、单轮最多 1 次（只有新会话第一轮切）；场景 2 `switchOnSteering` 20 轮**每轮恰好 1 次**、单轮最多 1 次（证明「每轮至多一次」不是平凡成立）。**上下文长度已移除出准入判定**——固定 P-19 对 1M 模型等于 3.2% 就锁死，按比例仍是与宿主 `compaction-basic` 冲突的第二套阈值；现只把占用数字展示在面板诊断折叠区。另 `route-apply.test.js` 覆盖「上下文不影响准入」。**不打断当前回合**由机制保证：`turn-stopping` 只在回合收尾时触发，切换通过 `agent.model.select()` 声明为「下一步生效」。**闸门优先级已钉死**：经济性可算时是主判据（划算就切、不划算就拒，`switchOnSteering` 不覆盖）；只有算不出时才落到 `ROUTE_SWITCH_SESSION_STARTED` 退路闸（`switch-gate.test.js` 4 项；`route-apply.test.js` 的 M2/D、M2/A 已把冷却置 0 真正走到准入闸；12-17 进一步收紧降级豁免：当前路线仍可用时 failover 重判为 proactive 并过迟滞/经济性闸（`status-readback.test.js` 新用例）） |
| AC-FUNC-05 | 功能 | R-4 | 切换统计从审计推导，重启后不丢 | 集成测试 | M2 | 通过（`test/switch.test.js` 10 项 + `test/audit-integration.test.js` 7 项。计数**不存内存**，完全由审计推导，所以「重启不丢」是靠「没有可丢的东西」实现；`readAudit` 从月桶读回，跨月条目参与同一次统计）。**原判据是「超 P-03 后保持原路线」，P-03 已移除**（见 `domain/switch.js` 文件头），故改写为统计口径的持久性 |
| AC-FUNC-06 | 功能 | R-5 | 注入 QUOTA/429/路线下线/池不可用 → 按链降级，每跳记录原因；下一回合首步即新路线 | 集成测试（fake 适配器） | M2 | 通过（**选择层**：`degradation.test.js` 13 项覆盖冷却、池 `expired`/`disabled`、外部判定下线、白名单越界四种不可用来源，逐一验证按 `policy.fallback` 降级且 `skipped` 记下每一跳的原因（只报「全不可用」而不说哪个原因，等于让人无从修正）。**降级不受 P-19 限制**：上下文超阈值时降级仍然切换——让省钱阻止「至少能跑」是反的。**下一回合首步生效**已由 M2 接线的真机验证覆盖（`request/header` 显示新路线）。**触发时机**（QUOTA 走 `agent/request-error` 同回合 retry 还是等下一轮）仍是产品决策，尚未接入） |
| AC-REL-01 | 可靠性 | R-5 | 全链不可用 → 保持当前路线，会话继续 | 集成测试 | M2 | 通过（`degradation.test.js` 4 项：全链不可用时 `route` 为 `null` **不编造路线**、`reason` 为 `ROUTE_NO_AVAILABLE_ROUTE`、`skipped` 保留每一跳原因、接线层不调 `select()` 且不抛错。**顺带修掉一处留痕缺失**：原本全链不可用只返回内部字符串 `no-usable-route` 且**不写审计**，「为什么这一轮没切」只有一个内存对象，用户看不到；现改为写 `route-no-available` 审计 + 诊断，并把 reason 统一成错误码形式） |
| AC-DATA-01 | 数据 | R-6 | 每个带 usage 的 `assistant/message` 恰好一行；重放不重复；`assistant/attempt` 不计数 | 数据校验脚本 | M1 | 通过（逻辑层：映射 6581 事件→752 行、0 冲突；写入 752 行→15 桶、重放全跳过；待真实 storage 后端验。见 [M1-event-mapping](archive/evidence/M1-event-mapping.md)、[M1-ledger-write](archive/evidence/M1-ledger-write.md)） |
| AC-DATA-02 | 数据 | R-6 | 价格更新后历史行的 `price`/`cost` 不变 | 集成测试（改价后重放） | M1 | 通过（单元层，见 [M1-ledger-freeze](archive/evidence/M1-ledger-freeze.md)） |
| AC-DATA-03 | 数据 | R-6 | usage 缺失 → 估算且 `provenance['usage.tokens.*'] = { from: 'estimated', bound }`；缓存价缺失 → **不替代**，报 `PRICING_UNPRICED_USAGE` 且 `cost = null`（实测按 `input` 替代会高估 476%，见 §2.10）；规则未命中 → `PRICING_NO_RULE`；有用量无单价 → `PRICING_UNPRICED_USAGE`；用量为负或非整数 → `PRICING_INVALID_USAGE`；`imageOutput > output` → `PRICING_INVALID_USAGE`；倍率跨规则越界 → 不得发生；`exactPriceOf` 从源结算且与 `priceOf` 同源同结论 | 单元测试 | M1 | 通过（引擎部分见 [M1-pricing-failure-paths](archive/evidence/M1-pricing-failure-paths.md) 的 8 条判据；估算路径由 `estimate.test.js` 16 项补齐：按 CJK 分档（实测中文 2.07、英文 3.14 字符/token）、不编造 `input`、`provenance` 过 schema、估算行被 R-6a 排除出统计。见 [M1-usage-estimation](archive/evidence/M1-usage-estimation.md)） |
| AC-DATA-11 | 数据 | R-6a | 五类来源与三类阻断维度各自判定正确：`estimated`/`unavailable` 阻断值可信度；`inferred` 只阻断归属；`substituted`/`derived` 不阻断；无换算率的金额阻断跨池合计 | 单元测试 | M1 | 通过（`capabilities.test.js` 30 项，判据逐条实测，见 [M1-pricing-failure-paths §4](archive/evidence/M1-pricing-failure-paths.md#4-与-ac-data-11-的重叠)） |
| AC-DATA-12 | 数据 | R-6 | 全部字段可信时不写 `provenance`，行体积与无该字段时一致 | 数据校验脚本 | M1 | 通过（`write.test.js` 4 项：无标注与空对象都不落键、两者 JSON 体积逐字节相等、有标注时原样保留；修掉空对象被写成 `provenance: {}` 的缺陷。见 [M1-provenance-sparse](archive/evidence/M1-provenance-sparse.md)） |
| AC-DATA-13 | 数据 | R-6 | 写失败/队列溢出 → audit 记 `LedgerGap`，`lostCount` 与实际缺口一致 | 集成测试 | M1 | 通过（`gaps.test.js` 18 项 + 插件联动 4 项：溢出丢 N 记 N、关闭时残留行按 `write-failed` 记、按 `YYYYMM` 归月桶；顺带把 `audit` 表改成月桶并统一 `AuditEntry` 漂移。见 [M1-ledger-gaps](archive/evidence/M1-ledger-gaps.md)） |
| AC-DATA-14 | 数据 | KPI-3、R-6 | 历史复盘（近 30 天）：按日/角色/时段/候选/来源/主子/池聚合；节省结论按基准分组、缺失基准归 unknown 不混算；配对样本 <30 明确提示样本不足 | 单元测试 + 客户端渲染 | M3 | 通过（`history.test.js` 13 项 + `commands.test.js`/`status-readback.test.js`/`render-shape.test.mjs` 覆盖；面板 `dcl-panel/2` 增加平铺历史组与可选 `history.charts`：实际线取全部可信行实际花费，基准线取同单位可信配对行记录的 shadowCost，无配对行时只画实际单线；图表不显示口径括注/徽标；按单位分图，契约与中英文文案同步） |
| AC-DATA-04 | 数据 | R-6 | 池归属按 R-6 顺序解析；无匹配池 → `poolId: null` 且 `provenance.poolId` 标 `inferred` | 单元测试 | M2 | 通过（新增 `ledger/pool-attribution.js` + `pool-attribution.test.js` 13 项：账户按配置顺序取首个声明该 provider 的、订阅池取首个 `covers` 命中且状态可用、无命中退 API 池、`covers: ['*']` 兜底、过期池不参与、无匹配池标 `inferred` 但保留 `accountId`、配置顺序即优先级。**顺带定了一条边界**：「没有配置任何 accounts」不标 `inferred`——池功能未启用时 `poolId: null` 是确定事实，标了会让不用池的用户每行都带 provenance、`poolAttribution` 能力恒为假。`toLedgerEntry()` 落盘侧 3 项覆盖） |
| AC-FUNC-07 | 功能 | R-7 | 并发刷新只产生一次网络请求；`hash` 相同不产生新版本 | 集成测试 | M1 | 通过（逻辑层：`singleFlight` 保证并发只执行一次、`hash` 去重使内容不变时不升版本；**顺带修掉「生成的快照缺 hash/source/base，过不了自己 schema」**。未在真实网络层计数，见 [M1-refresh-dedup](archive/evidence/M1-refresh-dedup.md)） |
| AC-FUNC-08 | 功能 | R-7 | 刷新失败保留旧快照、指针标 `stale`，路由不变 | 集成测试（断网/401） | M1 | 通过（`pointer.test.js` 14 项 + status 2 项：失败**不清 `latestId`**（历史行的 snapshotRef 还指着它）、`stale` 不阻止计价、成功即清除、冷启动与故障分开。此前指针从未被写过。见 [M1-refresh-failure](archive/evidence/M1-refresh-failure.md)） |
| AC-FUNC-09 | 功能 | R-8、T-8 | 构造「另一条更便宜」的快照 → 路线、槽位、池状态都不变 | 单元 + 集成 | M2 | 通过（`r8-price-not-steering.test.js` 5 项：把 recommended 的单价改到比 preferred 便宜 100 倍，路线/槽位/理由三项逐项比对不变；**带反证**——同一次测试里断言成本金额确实随价格变化（2000 → 200000 微美元），否则测的就不是「价格不参与选择」；另覆盖 `peak` 场景、`creditValue` 不参与 `adjustLane()`、无价时选择不变） |
| AC-FUNC-10 | 功能 | R-9 | 移除一个 required 接缝 → 依赖上下文只读、写 `SEAM_MISSING`、会话可继续 | 集成测试 | M1 | 通过（`seams.test.js` 19 项 + 插件联动：缺 storage 只关 ledger、`/ledger audit` 读得到 `seam-missing`、事件照常接受不抛错；`dryRun: true` 时 storage 不列为必需，避免虚报。见 [M1-seam-detection](archive/evidence/M1-seam-detection.md)） |
| AC-FUNC-11 | 功能 | R-11 | 经济性算不出时，已跑完一回合的会话默认拒绝主动切换（`ROUTE_SWITCH_SESSION_STARTED`），但当前路线确实不可用的故障降级仍可切；窗口预检拒绝时不切换；模拟 `MODEL_SWITCH_COMPACTION_FAILED` → 回切上一路线并冷却目标 | 集成测试 | M2 | 通过（**长会话拒绝主动切换**：接线层此前没传 `sessionId`/`auditEntries`，准入关形同虚设，本轮修好；准入改为无条件计算，经济性算不出时执行侧按 `admission` 拦截，`switch-gate.test.js` 4 项覆盖闸门优先级（经济性可算时以经济性为准，`switchOnSteering` 仅是退路闸））。**回切与冷却**：Q-6 已核实——`dsh-compaction-basic/lib/index.js:857-871` 在 `agent/request` waterfall 里 throw `MODEL_SWITCH_COMPACTION_FAILED`，宿主交给 `agent/request-error`（`core.md:399`）。**与 DSH 重试的关系**：`@deepseek-ai/dsh-llm-retry` 也是这条 waterfall 的 listener（`lib/index.js:159-183`）——它在预算未耗尽时返回 `{kind:'retry'}` 自己接管，耗尽后才 `next()`。因此「重试几次才算故障」由 DSH 决定，我们只在它放弃之后做冷却 + 留痕，并**始终 `return next()`** 把决定权交回。新增 `domain/switch-failure.js` + `switch-failure.test.js` 15 项，其中 4 项专门验证 waterfall 契约：处理完必须 `next()`、不返回 `retry`、关掉接管也不拦事件、`next` 缺失时不崩。**顺带修掉一个真实缺陷**：原本 handler 直接 `return` 而不调 `next()`，会导致 waterfall 中断，DSH 自己的重试逻辑收不到事件。12-17 补充：`agent/created` 跳过 `isSeeded` 会话并记录 `lastAttemptedRoute`（宿主自行改模型时清除），首请求切换失败可冷却目标；目标路线未知时审计如实写「未冷却」（`agent-created.test.js` / `switch-failure.test.js` 新用例）） |
| AC-DATA-05 | 数据 | KPI-1 | 账本覆盖率 ≥ KPI-1 | 抽样报告（`archive/evidence/M1-coverage`） | M1 | 通过（真实 860 行抽样 **860/860 = 100%**，单价 6/6 全部来自官方源或宿主内置目录，无近似值。价源由 `scripts/sync-official-prices.mjs` 从官方定价页抓取并固化到 `packages/cost-ledger/prices/official/`（随包发布）。见 [M1-coverage](archive/evidence/M1-coverage.md)） |
| AC-DATA-06 | 数据 | KPI-2、T-4 | 对账偏差 ≤ KPI-2（人工离线抽检） | 导出离线对账记录 | — | **已移除（2026-12-16 评估）**：依赖站点人工账单与订阅池逐请求账单缺失（订阅池无逐请求金额），无法作为代码/M2 门禁；KPI-2 保留为上线后人工抽检指标 |
| AC-DATA-07 | 数据 | KPI-3 | 影子成本节省 ≥ KPI-3 阈值，且人工强制切回 `preferred` 占比与异常失败率不超阈值 | 上线后观测报告（非门禁） | — | **已移除（2026-12-16 评估）**：阈值类 KPI 需要真实灰度数据与样本量，不是代码验收项；计算能力已由 AC-DATA-08 与 `shadow-savings.test.js` 覆盖，KPI-3 保留为上线后观测指标 |
| AC-DATA-08 | 数据 | KPI-3 | 影子成本 = 同 token 按 preferred 路线**当时**价格；该价缺失 → `null` | 单元测试 | M2 | 通过（`ledger/shadow.js` 14 项 + `test/shadow-integration.test.js` 9 项。用行内 `ts` 选快照而非最新价——价格变了节省额就变，回放必须可复现；算不出时不写字段，不写 0） |
| AC-OPS-01 | 运维 | KPI-4 | 失败率满足 KPI-4（`< 1%`） | 审计统计 | M2 | 通过（`domain/stability.js` + `stability.test.js` 11 项：失败率分母是**切换尝试数**而非回合数、无切换时返回 `null` 而不是 0（0% 会被读成「很稳定」）、按配置时区过滤本地日、`actor: 'user'` 不参与。已接入面板诊断折叠区的「切换统计」行）。**原判据含「每会话每日切换 ≤ P-03」，P-03 已移除** |
| AC-PERF-01 | 性能 | KPI-5 | `decide()` 满足 KPI-5（本地 p99 < 5ms） | 基准（合成负载） | M2 | 通过（`perf-decide.test.js` 2 项，真实规模配置：3 角色 × 2 路线 + 2 账户 + 80 条审计历史，2000 次采样。**实测 p50=0.033ms / p99=0.046ms**，远低于 5ms。**顺带修掉一个真实性能缺陷**：`localDateOf()` 对每条审计重建 `Intl.DateTimeFormat`（实测构造 vs 复用 = 2.54ms vs 0.067ms / 80 条），使 p99 从 1.58ms 降到 0.046ms；`minuteOfWeek()` 同样在每事件路径上，一并加了缓存。**首 token 无回归已移出验收门禁**：受网络/模型/缓存影响、无可复现对照；本项只验可测的 `decide()` 开销） |
| AC-OPS-02 | 运维 | KPI-6 | 刷新成功率满足 KPI-6（按账户按周） | 审计统计 | — | **已移除（2026-12-16 评估）**：刷新是手动可选操作，无周期刷新调度，审计未完整记录刷新成功/失败；KPI-6 保留为人工/诊断观测，不作门禁 |
| AC-OPS-03 | 运维 | — | 卸载后无残留定时器、下一轮回到部署默认模型 | 真机观测（句柄/日志） | M1 | 通过（`lifecycle.test.js` 9 项：两个定时器卸载后存活为 0、重复 dispose 幂等、domain 关闭一次、命令 disposer 调用；`saveSelection` 与 `model/selection` 静态扫描为零。真机 exit=0 / 3.5s，无定时器拖住 event loop。**顺带修掉「domain 比队列先关」导致丢行的缺陷**。见 [M1-lifecycle](archive/evidence/M1-lifecycle.md)） |
| AC-SEC-01 | 安全 | T-1 | 日志、账本、快照、审计、配置里不出现 key 明文 | 静态扫描 + 日志抽检 | M1 | 通过（`redact.test.js` 11 项：8 种密钥形状打码、4 处假阳性不误伤、源码无硬编码密钥、真写入路径下账本/审计/导出/诊断四通道均无样本；日志与诊断出口统一在 `log`/`diagWrite` 脱敏。见 [M1-secret-redaction](archive/evidence/M1-secret-redaction.md)） |
| AC-SEC-02 | 安全 | T-2 | 工作区 `allowedProviders` 为空 → 一律部署默认；非空 → 选择不越界 | 集成测试 | M2 | 通过（`selectRoute` 接 `resolveRole` 的 `allowedProviders`/`noSwitch`；路由测试 35 项 + apply 级集成 2 项。关键取舍：`noSwitch` 与「无 routes」时**仍然记 lane**——它是记账元数据，与是否切换无关，返回 null 会让账本丢掉「本该落在哪个槽」） |
| AC-SEC-03 | 安全 | T-4 | 对账偏差超 KPI-2 → 账户标 `unreconciled`、曲线标注、路由不变 | 集成测试 | — | **已移除（2026-12-16 评估）**：依赖自动对账管线与 M3 曲线标注，当前不实现 `unreconciled` 自动标记；对账改为人工离线抽检，不改变路由由 AC-FUNC-09 守护 |
| AC-SEC-04 | 安全 | T-5、R-7 | 非白名单主机、非 https、跨主机重定向、超限响应 → 拒绝且不携带密钥 | 集成测试 | M1 | 通过（`scrape-fetch.test.js` 36 项：四条判据逐条、同主机重定向也不自动跟随、超时码独立；**修掉两处缺陷**——上限原为 512 KiB 与 P-13 不符，且检查发生在 `res.text()` 之后。密钥携带见说明：抓取公开页不带凭据。见 [M1-network-boundary](archive/evidence/M1-network-boundary.md)） |
| AC-SEC-05 | 安全 | T-7 | 每个 `kind` 有真实响应夹具与归一化黄金输出；结构变化 → `PRICING_SHAPE_UNSUPPORTED` | 夹具测试 | M1 | 通过（`shape.test.js` 29 项：三份**取自宿主真实目录**的夹具（cerebras/minimax/deepseek）+ 具体单价与规则数黄金输出；四种结构变化均报 `PRICING_SHAPE_UNSUPPORTED`；`newapi`/`openrouter` 未实现故只登记三个 kind。真机暴露并修掉 `.manifest` 误报。见 [M1-pricing-shape-guard](archive/evidence/M1-pricing-shape-guard.md)） |
| AC-COMPLIANCE-01 | 合规 | T-6 | 导出默认脱敏会话 id | 单元测试 | M1 | 通过（`export.test.js` 20 项 + 命令层 3 项：默认导出整份文件不含原值、`--reveal` 才明文、同会话哈希前缀稳定；`/ledger export [from] [to]` 已接。见 [M1-export-redaction](archive/evidence/M1-export-redaction.md)） |
| AC-DATA-09 | 数据 | — | 小时桶追加不重写其他桶；单写者队列在并发下不丢不重（抽样 1e3 条） | 数据校验脚本 | M1 | 通过（逻辑层：只 put 涉及桶、并发 flush 复用同一 Promise、失败整批退回。见 [M1-ledger-write](archive/evidence/M1-ledger-write.md)。真实后端未测） |
| AC-COMPAT-01 | 兼容 | R-9 | 已登记的旧 domain 版本可读且不被重写；更高版本被拒绝 | 集成测试 | M1 | 通过（契约层见 [M1-compat-versioning](archive/evidence/M1-compat-versioning.md)；集成层 `compat-integration.test.js` 10 项用真实 JSON backend 验证：旧版本可读且磁盘未重写、per-record 高版本被**静默屏蔽**（契约如此，非缺陷）、single 布局显式报 `version-mismatch`、`backup-and-skip` 行为。见 [M1-compat-integration](archive/evidence/M1-compat-integration.md)） |
| AC-DATA-10 | 数据 | — | 回填幂等、可重复跑，报告数字与实际一致 | 数据校验脚本 | M1 | 通过（逻辑层：`backfill.test.js` 18 项，幂等三遍验证、报告两条自洽等式、单飞；**真机验证修掉两处宿主集成 bug**——服务名 `ctx.storageDomain` 与卸载顺序。完整真机回填受 headless 生命周期限制未跑完，历史快照匹配未实现。见 [M1-backfill](archive/evidence/M1-backfill.md)） |
| AC-SEC-06 | 安全 | T-3 | 响应侧可得的 `model` 与请求路线不一致时写 `route/model-mismatch` 审计并提示；宿主不暴露该信息时记 `N/A` + 触发条件 | 集成测试 | M2 | 通过（`plugin/fingerprint.js` + `fingerprint.test.js` 14 项。**先核了宿主能力**：`dsh-llm-pi-ai/lib/index.js:225-226` 把响应体 `model` 填进 `source.model`、自称身份放 `source.responseModel`，所以该数据确实可得。判据：一致/供应商前缀差异/大小写差异 → `match`；确实换模型或别名映射（`gpt-4` → `gpt-4-0613`）→ `mismatch` 并写审计；宿主不暴露 → `unknown`（`host-does-not-expose-response-model`）不写审计，避免每行刷噪声。**只报告不改路由**：别名映射会造成误伤，由用户决定） |

## DoD（按里程碑）

**M1 只读**
- AC-FUNC-01、AC-FUNC-02、AC-DATA-01、AC-DATA-02、AC-DATA-03、AC-FUNC-07、AC-FUNC-08、AC-FUNC-10、AC-DATA-05、AC-OPS-03、AC-SEC-01、AC-SEC-04、AC-SEC-05、AC-COMPLIANCE-01、AC-DATA-09、AC-COMPAT-01、AC-DATA-10 通过
- 路由行为与安装前**逐字节等价**（不产生任何 `model/selection`）
- `/ledger` 摘要与面板能回答：今天花了多少、哪个角色/池最多、快照来源与新旧、各池到期状态

**M2 路由**
- AC-FUNC-03、AC-FUNC-04、AC-FUNC-05、AC-FUNC-06、AC-REL-01、AC-DATA-04、AC-FUNC-09、AC-FUNC-11、AC-DATA-08、AC-OPS-01、AC-PERF-01、AC-SEC-02、AC-SEC-06 通过
- **2026-12-16 评估移出 M2 门禁**：AC-DATA-06（人工账单对账）、AC-DATA-07（上线后 KPI-3 观测）、AC-SEC-03（依赖自动对账与 M3 曲线）——理由见矩阵对应行；保留 ID 仅作追溯
- R-8 有回归守护（AC-FUNC-09）
- 灰度：先只开 `execute` 角色的自动切换，观察 KPI-1/3/4 一段时间后再开 `design`

**M3 优化**
- AC-DATA-14 通过：历史复盘（近 30 天）按日/角色/时段/候选/来源/主子/池/基准聚合，面板 `dcl-panel/2` 直接平铺展示；图表按单位画实际/基准双线（实际线全部可信行、基准线同单位配对影子，无配对行时实际单线）；样本不足与基准未知明细在详细数据中明确提示，基准未知不混算
- 不做自动 `recommended` 生成；Q-5 可选图表已按 ADR-0017 实现；AC-OPS-02（刷新成功率）仍移出门禁

## 附录 A R-1 黄金向量

本节内容由 `scripts/r1_reference.py` 生成，`scripts/check-docs.py` 会重新生成并比对；**不要手改**。

<!-- BEGIN:CONFIGS -->
| 配置 | 时区 | 窗口 |
|---|---|---|
| E | `Asia/Shanghai` | 上海：周日至周五夜 22:00–次日 08:00 + 周六周日全天 |
| F | `Europe/Berlin` | 柏林：仅周六夜 22:00–周日 08:00（用来触碰 DST 切换） |
<!-- END:CONFIGS -->

<!-- BEGIN:GOLDEN -->
| # | 配置 | 瞬时（UTC） | 本地墙钟 | 判定 | 说明 |
|---|---|---|---|---|---|
| 1 | E | `2026-12-04T13:59Z` | `2026-12-04 Fri 21:59 CST` | `peak` | 周五 22:00 之前 |
| 2 | E | `2026-12-04T14:00Z` | `2026-12-04 Fri 22:00 CST` | `offPeak` | 窗口起点，含 |
| 3 | E | `2026-12-04T16:00Z` | `2026-12-05 Sat 00:00 CST` | `offPeak` | 周五夜溢出与周六全天重叠：并集仍为 offPeak |
| 4 | E | `2026-12-04T23:59Z` | `2026-12-05 Sat 07:59 CST` | `offPeak` | 重叠区内 |
| 5 | E | `2026-12-05T04:00Z` | `2026-12-05 Sat 12:00 CST` | `offPeak` | 仅被周六全天覆盖 |
| 6 | E | `2026-12-06T15:59Z` | `2026-12-06 Sun 23:59 CST` | `offPeak` | 周日最后一分钟 |
| 7 | E | `2026-12-06T16:00Z` | `2026-12-07 Mon 00:00 CST` | `offPeak` | 周日夜窗口延续（SU 在 days 内），无周一凌晨空洞 |
| 8 | E | `2026-12-06T23:59Z` | `2026-12-07 Mon 07:59 CST` | `offPeak` | 窗口终点前一分钟 |
| 9 | E | `2026-12-07T00:00Z` | `2026-12-07 Mon 08:00 CST` | `peak` | 窗口终点，右开 |
| 10 | E | `2026-12-07T13:59Z` | `2026-12-07 Mon 21:59 CST` | `peak` | 白天 |
| 11 | E | `2026-12-07T14:00Z` | `2026-12-07 Mon 22:00 CST` | `offPeak` | 周一夜窗口起点 |
| 12 | E | `2026-12-07T23:59Z` | `2026-12-08 Tue 07:59 CST` | `offPeak` | 周一夜溢出到周二 |
| 13 | E | `2026-12-08T00:00Z` | `2026-12-08 Tue 08:00 CST` | `peak` | 周二 08:00，右开 |
| 14 | F | `2027-03-27T20:59Z` | `2027-03-27 Sat 21:59 CET` | `peak` | 春季：周六 21:59 CET，窗口前 |
| 15 | F | `2027-03-27T21:00Z` | `2027-03-27 Sat 22:00 CET` | `offPeak` | 春季：周六 22:00 CET，窗口起点 |
| 16 | F | `2027-03-28T00:59Z` | `2027-03-28 Sun 01:59 CET` | `offPeak` | 春季：01:59 CET，切换前一分钟 |
| 17 | F | `2027-03-28T01:00Z` | `2027-03-28 Sun 03:00 CEST` | `offPeak` | 春季：本地时刻 02:00–02:59 不存在，此刻为 03:00 CEST，仍在窗口内 |
| 18 | F | `2027-03-28T05:59Z` | `2027-03-28 Sun 07:59 CEST` | `offPeak` | 春季：07:59 CEST |
| 19 | F | `2027-03-28T06:00Z` | `2027-03-28 Sun 08:00 CEST` | `peak` | 春季：08:00 CEST，右开 |
| 20 | F | `2027-10-30T19:59Z` | `2027-10-30 Sat 21:59 CEST` | `peak` | 秋季：周六 21:59 CEST，窗口前 |
| 21 | F | `2027-10-30T20:00Z` | `2027-10-30 Sat 22:00 CEST` | `offPeak` | 秋季：周六 22:00 CEST，窗口起点 |
| 22 | F | `2027-10-31T00:30Z` | `2027-10-31 Sun 02:30 CEST` | `offPeak` | 秋季：02:30 CEST（本地时刻第一次出现） |
| 23 | F | `2027-10-31T01:30Z` | `2027-10-31 Sun 02:30 CET` | `offPeak` | 秋季：02:30 CET（本地时刻第二次出现，按瞬时各自判定） |
| 24 | F | `2027-10-31T06:59Z` | `2027-10-31 Sun 07:59 CET` | `offPeak` | 秋季：07:59 CET |
| 25 | F | `2027-10-31T07:00Z` | `2027-10-31 Sun 08:00 CET` | `peak` | 秋季：08:00 CET，右开 |
<!-- END:GOLDEN -->

## 附录 B 非法配置

同样由脚本生成。

<!-- BEGIN:INVALID -->
| # | 非法原因 | 校验错误码 |
|---|---|---|
| 1 | days 为空 | `window[0]:empty-days` |
| 2 | 未知日名 | `window[0]:unknown-day` |
| 3 | from 等于 to（全天请用 allDay） | `window[0]:from-equals-to` |
| 4 | 时间格式错误（24:00 非法） | `window[0]:bad-time` |
| 5 | allDay 与 from/to 并用 | `window[0]:allDay-with-times` |
| 6 | 未知时区 | `unknown-timezone` |
<!-- END:INVALID -->

## 附录 C 编号迁移

首版文档集（基线 `08f5a58`、整改版 `58a4551`）用的是平面编号 `AC-01`…`AC-34`；现按 `AC-<类别>-<序号>` 重新编号，类别取自 `docs-core/references/acceptance-taxonomy.md`。旧编号只在历史记录里出现（见 [09-reviews](archive/reviews/2026-11-30-docs-audit-long-term-maintenance.md)），不与新编号并行使用。

| 旧（历史） | 现 | 类别 |
|---|---|---|
| `AC-01` | `AC-FUNC-01` | FUNC |
| `AC-02` | `AC-FUNC-02` | FUNC |
| `AC-03` | `AC-FUNC-03` | FUNC |
| `AC-04` | `AC-FUNC-04` | FUNC |
| `AC-05` | `AC-FUNC-05` | FUNC |
| `AC-06` | `AC-FUNC-06` | FUNC |
| `AC-07` | `AC-REL-01` | REL |
| `AC-08` | `AC-DATA-01` | DATA |
| `AC-09` | `AC-DATA-02` | DATA |
| `AC-10` | `AC-DATA-03` | DATA |
| `AC-11` | `AC-DATA-04` | DATA |
| `AC-12` | `AC-FUNC-07` | FUNC |
| `AC-13` | `AC-FUNC-08` | FUNC |
| `AC-14` | `AC-FUNC-09` | FUNC |
| `AC-15` | `AC-FUNC-10` | FUNC |
| `AC-16` | `AC-FUNC-11` | FUNC |
| `AC-17` | `AC-DATA-05` | DATA |
| `AC-18` | `AC-DATA-06` | DATA |
| `AC-19` | `AC-DATA-07` | DATA |
| `AC-20` | `AC-DATA-08` | DATA |
| `AC-21` | `AC-OPS-01` | OPS |
| `AC-22` | `AC-PERF-01` | PERF |
| `AC-23` | `AC-OPS-02` | OPS |
| `AC-24` | `AC-OPS-03` | OPS |
| `AC-25` | `AC-SEC-01` | SEC |
| `AC-26` | `AC-SEC-02` | SEC |
| `AC-27` | `AC-SEC-03` | SEC |
| `AC-28` | `AC-SEC-04` | SEC |
| `AC-29` | `AC-SEC-05` | SEC |
| `AC-30` | `AC-COMPLIANCE-01` | COMPLIANCE |
| `AC-31` | `AC-DATA-09` | DATA |
| `AC-32` | `AC-COMPAT-01` | COMPAT |
| `AC-33` | `AC-DATA-10` | DATA |
| `AC-34` | `AC-SEC-06` | SEC |
