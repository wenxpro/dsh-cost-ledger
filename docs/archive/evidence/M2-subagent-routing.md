# 自代理（subagent）会话的观测、记账与路由（真机）

**采集日期**：2026-12-15（UTC 2026-12-14T17:32–17:36Z；多步子代理 UTC 2026-12-15T07:37–07:38Z；真实 desktop 部署 UTC 2026-12-15T09:03Z）
**宿主**：`dsh@0.2.2-rc.5`，profile `headlessm2`，`DSH_HOME` 隔离到 `.spike/verify-home`
**结论**：插件**今天就已经**观测、记账并**独立切换**自代理会话；账本行没有任何主/子归因字段；宿主会话头部已提供 `origin`/`parentSession`/`delegationDepth`；宿主 `tool-subagent.agentOptions` 能把自代理钉在指定路线，且插件的经济性闸不会把它切回更贵的路线

## 1. 四次真实委派

主代理真的调用了宿主的 `subagent` / `subagent_fork` 工具；判定链路全部来自真实事件。

| 运行 | 委派方式 | 窗口 | 子会话首请求 | 插件对子会话 | 插件对父会话 |
|---|---|---|---|---|---|
| spawn | `subagent`（provider `spawn`） | 峰段 | 继承父路线 `deepseek-v4.1-flash` | **放行**切到 `tencent/hy4-flash`（`reWarmCost 0`，`savingPerRequest 2048.47`） | `REWARM_NOT_WORTH_IT`（`reWarmCost 548.864`，回本 `8.68`） |
| fork | `subagent_fork`（provider `fork`） | 峰段 | 同上 | **放行**切到 `tencent/hy4-flash`（`reWarmCost 0`，`savingPerRequest 1923.027`） | `REWARM_NOT_WORTH_IT`（回本 `8.35`） |
| pin | `subagent` + `tool-subagent.agentOptions` 钉 `tencent/hy4-flash` | **谷段**（真实 Asia/Shanghai） | `tencent/hy4-flash`（effort `high`） | **拒绝**切回 `deepseek-v4.1-flash`：`savingPerRequest −881.673`（切回更贵） | 无（目标＝当前） |
| multistep | `subagent`，子任务含两次 bash 调用 | 峰段（真实 Asia/Shanghai） | 继承父路线 `deepseek-v4.1-flash` | **放行**：`reWarmCost 548.864`／`savingPerRequest 556.597`／回本 `0.99`（子会话 3 个请求，末次 `cacheRead 8192`） | `REWARM_NOT_WORTH_IT`（`reWarmCost 548.864`，回本 `7.46`） |

## 2. 子会话头部（宿主自己记的账）

会话日志首行与 `session/event` 的 `session.header` 一致：

```json
{"type":"session","version":4,"id":"89e28a32-…","cwd":"…",
 "parentSession":"session-<redacted>-…","isSeeded":false,"origin":"subagent","delegationDepth":1}
```

- 父会话：`isSeeded:false, delegationDepth:0`，无 `origin` / `parentSession`。
- 两次 fork 子会话实测 `isSeeded:false`，**未观测到**「fork 子代理带继承事件前缀」这一情形。
- `subagent/start` / `subagent/end` **可 `ctx.on` 订阅**：`start` 载荷 `{runId, provider, parentSessionId, id, local}`，`end` 另带 `stopReason`、`lastAssistantMessage`。
- `agent/turn-stopping` 对子代理同样触发，`agent.model.current()` 返回子代理当前路线。

## 3. 账本：主/子无法区分

子会话的行与父会话的行字段完全相同（`sessionId, seq, ts, localDate, role, lane, window, route, accountId, poolId, poolState, usage, pricing, cost`），**没有** `origin` / `parentSession` / `delegationDepth`，只能靠 `sessionId` 在外部关联。

## 4. 与 ADR-0010 的事实差异

- ADR-0010 决策写「子代理继承创建时父会话的路线与标注，不单独解析」。真机上：**创建时确实继承**（未钉住时子代理首请求走父路线），但**插件随后按会话独立决策**——峰段把自代理切到 `recommended`，父会话反而被经济性闸拒绝。
- 复审触发第 1 条（创建时可拦截的 `agentOptions` 接缝）**仍未满足**：子代理路线在 `dsh-tool-subagent` 的 `execute()` 内解析，没有 waterfall。

## 5. 可用的杠杆（已验证）

- 宿主 `tool-subagent` 的配置级 `agentOptions` 能把所有子代理钉到一条路线（pin 运行验证）；插件不会在谷段把它切回贵路线（经济性闸拒绝，`savingPerRequest` 为负）。
- 插件侧目前**没有**任何按主/子区分的配置项。

## 6. 真实 desktop 部署验证（2026-12-15 17:03 CST）

用 Computer Use 在**部署里的 desktop profile** 新建会话，主代理调用 `subagent` 派一个子代理；真实峰段（周二 17:03）、真实价格、真实账本与真实诊断。

- 子会话头部（真实会话日志首行）：`origin: "subagent"`、`parentSession: session-<redacted>-…`、`delegationDepth: 1`、`isSeeded: false`、`agentPreset: "ptc"`、`cwd: /workspace`。
- 子会话事件：`model/selection`（seq 1，继承父路线 `deepseek-v4.1-flash` + `max`）→ `request/header`（seq 14）→ `assistant/message`（seq 16）→ **`model/selection`（seq 18 → `tencent/hy4-flash`）** → `turn/end`（seq 19）。
- 插件对子会话：**放行**（`reWarmCost 1029.12`／`savingPerRequest 1952.791`／回本 `0.53`）；对父会话：**拒绝** `REWARM_NOT_WORTH_IT`（`reWarmCost 1543.68`／`savingPerRequest 118.652`／回本 `13.01`）。
- 算式复核：子会话末次请求 `input 7935, output 139, cacheRead 15360` → `15360 × 0.067 = 1029.12`、`7935×0.23 + 139×0.919 = 1952.791`；父会话末次 `input 404, output 28, cacheRead 23040` → `23040 × 0.067 = 1543.68`、`404×0.23 + 28×0.919 = 118.652`。
- 真实账本新增 4 行（桶 `2026121509`），全部 `role=execute`、`lane=recommended`、`window=peak`、峰段生效价；**主/子仍无法区分**（仅 `sessionId` 不同）。真实账本峰段行数 181 → 185。
- 真实审计新增 1 条 `switch`（`system`／`selected`，子会话）。

## 7. 未验证 / 未做

- `modelSelection: true`（由主模型在调用时选子代理路线）未跑。
- 多步子代理（带热缓存）已跑（multistep 行）：子会话首次出现**非零** `reWarmCost` 的决策，结果为放行；spawn / fork 两次子代理是单请求、`cacheRead` 缺失，故 `reWarmCost` 为 0。
- 是否对自代理禁用主动切换／按 `origin` 分槽位等**设计决策未做**（见 [ADR-0010](../../08-adr/0010-session-as-unit.md) 复审记录）；账本归因字段（`origin`/`parentSession`/`delegationDepth`/`routeSource`）已于同日后续补上（见 [M2-savings-attribution](M2-savings-attribution.md)）。

## 8. 复现

```sh
node .spike/verify-subagent/run-subagent.mjs   # VERIFY_TZ / CHILD_PIN=1 / TASK
```

证据文件：`.spike/verify-subagent/{spawn,fork,pin,multistep}.{diag,observer,host}.log`；只读观察插件在 `.spike/verify-subagent/observer/`。
