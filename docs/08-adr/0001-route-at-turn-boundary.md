# ADR-0001：路由在轮次边界生效，而非按步或实时比价

> 状态：Proposed
> 日期：2026-11-30
> 决策人：项目所有者
> 影响范围：route 上下文、`R-4`、`R-11`、AC-FUNC-04/AC-FUNC-05/AC-FUNC-11、M2
> 修订：本 ADR 的「轮次边界切换」仍有效，但**主动策略切换**受 [ADR-0013](0013-architecture-simplification.md) 的前缀缓存保护约束（长会话禁止主动切换）。
> 修订（2026-12-17）：新增**会话初始化边界**——`agent/created`（仅 `source === 'startup'`）在新会话/新 spawn 子代理排队输入释放前、首个请求前做一次初始选路；`agent/turn-stopping` 仍负责后续轮次调整；`resume/clear/compact` 不在初始化时切换。实现与验证见 [ADR-0018](0018-preference-configuration.md) 与 [证据](../archive/evidence/M3-preference-configuration.md)。

## 1. 背景

需求最初的形式是「按波峰波谷动态选最便宜的厂商」，最激进即每个 step 都按当前折扣挑路线。宿主有两项硬约束：

- 模型选择在 **step 准备开始时被捕获**，同一 step 的重试沿用同一路线；
- 切换会改变请求前缀，跨模型基本意味着**前缀缓存失效**；开启自动压缩时会校验目标窗口压力，可能失败（`MODEL_SWITCH_COMPACTION_FAILED`，在记录新请求头之前才检查）。

按步切换省下的单价，很可能被重新 prefill 与压缩成本吃掉，且失败面显著扩大。

## 2. 备选

| 方案 | 优点 | 代价 | 否决理由 |
|---|---|---|---|
| A 每 step 动态选择 | 理论最省钱，能立刻响应价格 | 缓存全废、压缩频繁、日志噪声、失败面大 | 成本可能反向上升且不可解释 |
| B 轮次边界切换 | 缓存影响可控、可解释、频率可控 | 最多延迟一轮；需预检与回切 | — |
| C 只在新会话切换 | 几乎零风险 | 长会话无法享受时段优惠 | 满足不了 U-1 |

## 3. 决策

采用 **B**：只在轮次边界求值并 `select()`（`R-4`），并配两条安全网（`R-11`）：保守预检 + `MODEL_SWITCH_COMPACTION_FAILED` 后回切上一路线。挂载点在 `agent/turn-stopping` 与 `session/event` 的 `turn/end` 之间由 Q-1 实测决定。

2026-12-17 补充：新会话/新 spawn 子代理在**会话初始化边界**（`agent/created`，`source === 'startup'`）允许在排队输入释放前做一次首请求前选路；此时尚无前缀缓存，不需要重灌经济性闸。已跑过的会话仍只在 `agent/turn-stopping` 调整，`resume/clear/compact` 不在初始化时切换。

明确不做：按 step 比价、请求内改模型、单次请求内 failover。

## 4. 后果

- 正面：缓存与压缩行为可预测；切换次数天然受限；每次切换有审计与原因。
- 负面：时段切换最多延迟一轮；无法利用短时闪促；预检只是估算，仍需事后回切兜底。
- 迁移/兼容：无历史数据。
- 需要补的验收：AC-FUNC-04（边界正确）、AC-FUNC-05（上限与持久计数）、AC-FUNC-11（预检与回切）。

## 5. 复审触发

- 宿主提供「请求级路由且不影响前缀缓存」的接缝；
- 实测跨时段切换的成本损失 < 0.5%（用 KPI-3 的数据判断）；
- 出现无法用轮次边界满足的需求（单轮内跨多个模型的编排）。

## 6. 实施记录

- 实际结果：决策有效，已按 M2/M3 实现；轮次边界由 `agent/turn-stopping` 执行，长会话保护/经济性闸按 ADR-0013 落地。2026-12-17 增补会话初始化边界 `agent/created`（仅 `startup`）用于新会话/新 spawn 子代理首请求前选路，解决单轮子代理首请求继承父当前路线的问题。
- 证据：`.spike` 隔离 profile 真机记录见 [M3-preference-configuration](../archive/evidence/M3-preference-configuration.md)；单测 `agent-created.test.js` / `route-apply.test.js`。
- 与原估算的偏差：首请求现在可在初始化边界选路；`resume/compact` 等已有上下文会话仍不在初始化时切换。
- 未关闭后续项：无。
