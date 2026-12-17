# ADR-0010：会话是 v1 的标注与统计单位，子代理独立路由

> 状态：Accepted
> 日期：2026-11-30
> 决策人：项目所有者
> 影响范围：`R-2`、`R-10`、KPI-3、AC-FUNC-02/AC-DATA-07、M2

## 1. 背景

`R-2` 需要知道一次调用属于 `design` 还是 `execute`，但角色从哪来、任务如何界定，上一版都没定义。宿主也不给插件拦截子代理路线的接缝：

- `subagent/start`、`subagent/end` 都是 emit（只能观测）；
- `agentOptions`（可指定 provider/model/effort）是请求字段，由**发起方**传入；
- session 的 `plugin:` records 仅限 experimental 包，不属于已发布 schema。

因此「按轮/按子代理自动判定角色」在 v1 没有可靠落点。

## 2. 备选

| 方案 | 优点 | 代价 | 否决理由 |
|---|---|---|---|
| A 会话级标注 | 可靠、可解释、实现小 | 一个会话混做多类工作时粒度粗 | — |
| B 按轮解析（提示词分类） | 粒度更细 | 需模型判断，贵且不稳定；且仍无子代理拦截接缝 | 引入不可解释的第二个模型调用 |
| C 按子代理绑定 | 最贴合「强模型设计 + 弱模型执行」 | 无拦截接缝，只能靠系统提示引导 | 无法保证 |

## 3. 决策

采用 **A**：

- 会话用 `/ledger label role=… highValue=…` 标注并持久化（`SessionProfile`）；
- 解析顺序：会话标注 > `workspaces[]` 命中规则 > `defaults`（`R-10`）；
- **任务单位 = 会话**（v1），`SessionOutcome` 记录通过/失败/返工，供 KPI-3 的质量近似；
- **子代理不继承父会话的路线作为路由结果**（2026-12-16 修订，见 §7）：每个会话（主代理或子代理）都是独立的路线决策单位，按自己的 `role + window + origin` 命中偏好规则；需要主/子不同模型时，用 `preferences[role].rules[].match.origin`（`main` / `subagent`）声明不同顺序，而不是依赖父路线继承。角色仍按会话级 `cwd → workspaces → defaults` 解析，不按子代理自动判定角色（NG-8 仍成立）。`execute` 角色也可继续通过宿主 `tool-subagent` 的 `agentOptions` 在调用侧钉住路线（调用方决定，不是本插件职责）。

## 4. 后果

- 正面：角色来源唯一且可解释；不需要模型判断；与 R-4 的「不回溯」自然一致。
- 负面：一个会话里既设计又实现时粒度粗，用户需按用途拆会话；KPI-3 的通过率是会话级近似（已在 ADR-0006 记录）。
- 迁移/兼容：`SessionProfile`/`SessionOutcome` 是冻结术语；改名＝迁移。
- 需要补的验收：AC-FUNC-02（解析顺序）、AC-SEC-02（工作区约束）、AC-DATA-07（质量近似）。

## 5. 复审触发

- 宿主提供子代理路线的拦截接缝（`agentOptions` 的可拦截版本）；
- 用户普遍反映需要按轮/按子代理区分（例如同一会话内长跑多任务）；
- 出现可靠的提示词分类手段且成本可接受。

## 6. 实施记录

- 实际结果：**部分实现**（M1）。会话元数据（`SessionProfile`）落盘到 `cost_ledger.sessions`，`event.time` + `cwd` 现场推导角色是后续实现点。代码：`src/domain/specs.js`。
- 证据：`test/mapping.test.js`（会话 id 参与幂等键、缺 sessionId 被跳过）。
- 与原估算的偏差：ADR-0013 改为默认自动推断，不再要求手工 `/ledger label`。
- 未关闭后续项：R-10 的自动推断实现；标注节奏（ADR-0006 同项，已 Deferred）。

## 7. 复审记录（2026-12-15）

**事实变化**（真机核对，证据见 [M2-subagent-routing](../archive/evidence/M2-subagent-routing.md)）：

- 会话头部已提供 `origin?: 'subagent'`、`parentSession`、`delegationDepth`、`isSeeded`（锚点 `dsh-session` `lib/types/types.d.ts:59-99`），插件今天就能读到——「主/子无法归因」的前提已不成立，缺的是插件没有读、没有落盘。
- `subagent/start`、`subagent/end` 可 `ctx.on` 订阅，载荷带 `parentSessionId` 与子会话 `id`。
- `tool-subagent` 的配置级 `agentOptions` 能把自代理钉在指定路线（已验证），且插件的经济性闸不会在谷段把它切回更贵的路线。

**与决策的偏差**：决策写「子代理继承创建时父会话的路线与标注，不单独解析」。真机上创建时确实继承，但插件随后**按会话独立决策**——峰段两次把自代理切到 `recommended`（`reWarmCost 0`），父会话两次被 `REWARM_NOT_WORTH_IT` 拒绝。

**复审触发现状**：第 1 条（创建时可拦截的 `agentOptions` 接缝）**仍未满足**——子代理路线在 `dsh-tool-subagent` 的 `execute()` 内解析，没有 waterfall；第 2 条（需要按子代理区分）**已出现**：项目所有者 2026-12-15 明确目标是在主代理与自代理之间选合适的模型以节省金额。

**已实施（2026-12-15）**：(c) 账本加归因——行上新增 `origin`/`parentSession`/`delegationDepth` 与 `routeSource`（插件切换／宿主选择），`/ledger status` 据此给出主代理／子代理各自的花费与节省，并把「插件切换带来的节省」与「钉住／继承／手动」分开。旧行缺字段归「未知」，不编造。同日复盘修掉 `routeSource` 错标：宿主 `select()` 内同步派发 `session/event`，挂号必须在 `select()` 之前（见[证据 §7](../archive/evidence/M2-savings-attribution.md)）。

**仍待决（当时）**：(a) 插件是否对 `origin === 'subagent'` 停止主动切换（回到「继承」）；(b) 是否按 `origin` 分槽位，让主/子走不同路线。两者都会改变成本行为，需所有者裁决后实施。

**2026-12-16 裁决（项目所有者）**：「子代理继承父路线」的表述是错的，要改。两条待决项由 [ADR-0015](0015-unified-preferences-panel.md) 落地：

- 子代理**不继承父路线**，也不采用「一律停切」；每个会话（含子代理）按偏好规则独立路由。
- 偏好规则支持 `match.origin ∈ {main, subagent}`，用户可以直接给主代理/子代理声明不同候选顺序；`role` 仍按会话级推断（NG-8）。
- 路由侧只保留统一后的偏好规则引擎（旧槽位配置加载时编译），`origin` 由 `session.header` 的 `origin` / `delegationDepth` 判定。证据：[M2-preferences-unified-panel](../archive/evidence/M2-preferences-unified-panel.md)。
