---
status: Draft
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-17
review-by: 2026-12-31
---

# PARAMS · 参数表（单一事实源）

可调参数的默认值**只在本表定义**。同一个数字出现在多篇文档里，改一处漏两处是迟早的事（评审记录里实测：对账偏差 5% 出现 7 处、12h 出现 6 处）。

## 使用规则

1. 其他文档引用参数写 `P-xx`（可带名称），**不写数字**。
2. KPI 目标值的唯一定义处是 [01-PRD §6](01-PRD.md#6-kpi)，其他文档写 `KPI-n`，不重复目标值。
3. 代码里用同名常量，注释写 `P-xx`。改默认值＝改本表 + 改代码常量，不碰其他文档。
4. 文档里代码块中的数字只是示例，不具规范性。
5. `scripts/check-docs.py` 会扫描其他文档里出现的「扫描字面量」并告警；`—` 表示该数字太泛，不扫描。

## 参数

| ID | 参数 | 默认 | 单位 | 含义 | 配置键 | 扫描字面量 |
|---|---|---|---|---|---|---|
| P-01 | refreshIntervalHours | 12 | 小时 | 定价快照的周期刷新间隔**未实现**：周期刷新未实现：无刷新定时器（`setInterval` 只有队列 flush），也未接外部价格源 | `priceSources[].refresh.intervalHours` | `12h`、`12 小时` |
| P-02 | staleAfterHours | 24 | 小时 | 最新快照的年龄超过此值，界面标 stale**未实现**：stale 判定未实现：目前只在刷新失败时标 stale，不按年龄判定 | — | `24h`、`24 小时` |
| P-03 | maxSwitchesPerDay（Deprecated，2026-12-10） | — | — | 已废弃：切换次数上限已移除。它不是原始需求，是 2026-11-30 文档整改草稿写进架构的，没有任何地方说明为什么要限制切换次数，且与路由本身的目标相悖（路由存在的意义就是按时段选更便宜的路线）。计数仍从审计推导，但只用于观测，不用于拦截 | — | — |
| P-04 | drainThreshold（Deprecated，ADR-0013） | 10 | % | 已废弃：不再用余额扣减判定 `draining` | — | — |
| P-05 | expiryWindowDays | 3 | 天 | `periodEnd` 前此窗口内 → `expiring` | `pools[].expiryWindowDays` | — |
| P-06 | routeCooldownMinutes | 30 | 分钟 | 路线因额度类失败/连续错误被标不可用后的冷却时间 | — | `30 分钟` |
| P-07 | poolSuspectRoutes | 3 | 条 | 冷却窗口内同一池出现额度类失败的**不同路线数**达到此值 → 提示疑似耗尽 | — | — |
| P-08 | errorStreakLimit | 3 | 次 | 同一路线连续 `RATE_LIMIT`/`SERVER` 类失败达到此值 → 冷却 | — | — |
| P-09 | ledgerRetentionDays | 180 | 天 | 原始小时桶的保留天数；之后只保留小时汇总**未实现**：账本保留未实现：src 里 retention/prune/cleanup 零命中，小时桶只增不减 | `retention.ledgerDays` | `180 天` |
| P-10 | snapshotKeepVersions | 24 | 版/账户 | 快照至少保留的最近版本数**未实现**：快照保留版本数未实现：同上 | `retention.snapshotVersions` | — |
| P-11 | snapshotKeepDays | 180 | 天 | 快照至少保留的天数；与 P-10 取并集；账本引用的版本强制保留**未实现**：快照保留天数未实现：同上 | `retention.snapshotDays` | — |
| P-12 | fetchTimeoutSeconds | 30 | 秒 | 单次定价请求超时 | — | — |
| P-13 | fetchMaxBytes | 1048576 | 字节 | 定价响应大小上限 | — | `1 MiB` |
| P-14 | fetchBackoff | 1 分钟起，×2，封顶 1 小时 | — | 定价刷新失败后的重试退避**未实现**：刷新退避未实现：src 里 backoff 零命中 | — | — |
| P-15 | maintenanceIntervalHours | 24 | 小时 | 保留、汇总、清理作业的周期**未实现**：保留/汇总/清理作业未实现：无维护定时器 | — | — |
| P-16 | auditRetentionDays | 180 | 天 | 审计记录保留天数**未实现**：审计保留未实现：同上 | `retention.auditDays` | — |
| P-17 | switchHeadroomTokens | 65536 | tokens | 跨模型切换预检的余量，与宿主压缩的默认余量对齐**未实现**：切换预检余量未实现：上下文长度已不参与路由准入（见 P-19） | — | `65,536`、`65536` |
| P-18 | bucketGranularity | 1 | 小时（UTC） | 账本分桶粒度；M0 的 Q-3 实测后可调 | — | — |
| P-19 | ~~cachePrefixProtectTokens~~ | — | — | **已移除**：上下文长度不参与路由准入。固定值对 1M 上下文模型等于 3.2% 就锁死，按比例仍是与宿主 `compaction-basic`（`thresholdRatio` 默认 0.8）冲突的第二套阈值。上下文管理归宿主管，插件只把 `contextPressure` 数字展示在面板诊断折叠区 | — | — |
| P-21 | switchCooldownMinutes | 30 | 分钟 | 同一会话两次**主动**切换的最小间隔（迟滞）。经济性闸每次独立评估，且重灌代价与单请求节省都和 `cacheRead` 成正比——**比值是路线对的常数，与会话状态无关**，所以它对同一对路线几乎总给同一结论，挡不住 lane 因时段翻转、池到期、冷却条目过期而摆动。冷却才是防反复重灌的那道。实测 `session-<redacted>` 两次插件切换相隔 14.75 分钟；峰谷边界相隔 11–13 小时，所以该值只挡反复切、不挡正常峰谷切换。仅当前路线确实不可用的故障降级不受限（当前路线可用时执行侧重判为主动切换） | `policy.switchCooldownMinutes` | — |
| P-20 | switchHorizonRequests | 4 | 次 | 主动切换的回收窗口：预期这个会话还会发多少个请求。单请求节省 × 该值必须**超过**重灌代价才切（`ledger/rewarm.js`）；算不出经济性（缺价表 / 缺目标快照）时退回 R-4 的时间窗口闸（`policy.switchOnSteering: true` 可放开，默认否）。**回本周期与缓存规模成正比**：deepseek-flash → hy4-flash 实测 5,000 token → 0.2 次、25,000 → 1.2 次、50,000 → 2.5 次，100,000 → 约 15 次。默认 4 对长缓存会话偏保守——要覆盖长会话需调大 | `policy.switchHorizon` | — |

## 与宿主默认值的对齐点

P-17 镜像宿主 `compaction-basic` 的默认 `headroomTokens`（见 [03 §1](03-INTERFACE.md#1-宿主接缝注册表) 的 `model-switch-compaction` 锚点）。宿主改默认值时，这里是升级手册（[06 §7](06-RUNBOOK.md#7-宿主升级手册)）要复核的项之一。
