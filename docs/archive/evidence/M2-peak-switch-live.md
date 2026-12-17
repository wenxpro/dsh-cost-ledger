# 峰段放行与迟滞的真机验证（隔离 headless）

**采集日期**：2026-12-15（UTC 2026-12-14T16:58–17:12Z；真实峰段与手动模式 UTC 2026-12-15T07:32–07:36Z）
**宿主**：`dsh@0.2.2-rc.5`，profile `headlessm2`（`dsh-base` + `dsh-headless`），`DSH_HOME` 隔离到 `.spike/verify-home`，不碰日常 profile、真实账本与真实诊断
**结论**：**放行（`route-switch`）与迟滞（`SWITCH_COOLDOWN`）都已在真机出现**；放行 / 经济性拒绝 / 冷却拒绝三态都有真实事件，数值可从诊断逐位反推；**真实峰段与手动模式（`policy.lane` 锁定）同日补验通过**

## 1. 为什么要隔离、为什么要偏移时区

- 真实时钟落在谷段（Asia/Shanghai 00:5x）。谷段 `lane0 = preferred`＝宿主默认，`current == target`，**闸门根本不会被问**。
- 验证 profile 把 `windows.tz` 设为 `Asia/Dubai`（当时 21:0x 周一＝峰段）。计价上下文随之变成峰段价，**所以这些账本行不能并入真实数据集**（已隔离在 `.spike/verify-home`）。
- 迟滞是**进程内**状态（`lastSwitchAt` 不持久化），而 headless 主任务一结束就 `io.exit()`，两个进程验证不了。验证用一个只存在于 `.spike` 的驱动插件在同一进程里 `ctx.agents.create()` + 两次 `followup()` 连跑两回合，主任务用 `sleep` 撑住进程。驱动**不碰模型选择**——切换必须由 cost-router 自己发生。

## 2. 四次运行

| 运行 | 第二回合的触发源 | 放行（回合 1） | 回合 2 |
|---|---|---|---|
| run1 | R-3 池到期（`preferred` 池转 `expiring`） | `reWarmCost 0`／`savingPerRequest 3841.227` | `SWITCH_COOLDOWN`，`sinceLastSwitchMs 52592` |
| run2 | 同上 | `reWarmCost 0`／`3872.507` | `SWITCH_COOLDOWN` `33739`；主会话另有 `REWARM_NOT_WORTH_IT` |
| run3 | 同上 | `reWarmCost 548.864`／`468.737`／回本 `1.17` | `SWITCH_COOLDOWN` `38808` |
| run4 | **峰谷边界**（谷段窗口起点设在 T0+75s） | `reWarmCost 548.864`／`501.627`／回本 `1.09` | `SWITCH_COOLDOWN` `70549` |

## 3. 算式逐位可反推

run3 的判定输入是回合末那次请求（宿主会话日志 `seq 31`：`input 2169, output 3, cacheRead 8192`），峰段生效价 `deepseek-v4.1-flash {input 0.3, output 1.2, cacheRead 0.003}`、`tencent/hy4-flash {input 0.07, output 0.281, cacheRead 0.003}`：

```json
{"kind":"route-switch","session":"verify-1797267919692","turn":1,"switchKind":"proactive",
 "from":{"provider":"commandcode","model":"deepseek/deepseek-v4.1-flash"},
 "to":{"provider":"commandcode","model":"tencent/hy4-flash"},
 "reason":"selected","lane":"recommended","role":"execute",
 "reWarmCost":548.864,"savingPerRequest":468.73699999999997,
 "breakEvenRequests":1.1709423408009183,"horizon":4}
```

- `reWarmCost = 8192 × (0.07 − 0.003) = 548.864`
- `savingPerRequest = 2169 × (0.3 − 0.07) + 3 × (1.2 − 0.281) = 468.737`（`cacheRead` 两边同为 `0.003`，相抵）
- `expectedSaving = 4 × 468.737 > 548.864` → 放行；回本 `548.864 / 468.737 = 1.17`

run2 主会话的拒绝同样可反推（`cacheRead 7936`）：`reWarmCost 531.712 = 7936 × 0.067`，回本 `6.33` 超过回收窗口 → `REWARM_NOT_WORTH_IT`。

## 4. 时序与「真的生效」

- 宿主会话日志：`model/selection`（`seq 33`）→ `turn/end`（`seq 34`）；下一回合首请求 `request/header` 真的走 `tencent/hy4-flash`。
- run4 回合 2 的账本行：`window=offPeak, lane=preferred, route=tencent/hy4-flash`——即部署配置注释里写的「回谷段时闸门会拒绝切回」。

## 5. 附带观测：切换会清空 `reasoningEffort`（原因已核）

插件 `select()` 只传 `{provider, model}`；切换后下一回合 `request/header` 的 `reasoningEffort` 变成 `undefined`（切换前是 `high`/`max`）。

原因（读安装版源码，2026-12-15 核对）：宿主 `select(selection)` 是**整体替换**——`toSelection(provider, model, reasoningEffort)` 只在传了 effort 时才带上该字段，`current()` 则返回含 effort 的副本（`dsh-agent/lib/index.js:99-106`、`:190-198`）。插件不传 effort，effort 就被清空，下一请求按 adapter 默认。

影响：部署里 `agent-default-model.reasoningEffort: max` 在峰段切换后会丢失；`hy4-flash` 只声明 `high`，本次未报错正是因为 effort 变成了未设置。是否让插件保留 effort 属设计决策（需先校验目标模型是否支持该 effort），本次未做。

**2026-12-15 后续修复（单测 + 隔离真机 run7 复核）**：执行侧经 `ctx.llm.resolveModelInfo(provider, model)` 查目标模型 `reasoning.efforts`（宿主源码锚点 `dsh-llm-pi-ai/lib/index.js:305-314`、`:1917-1948`、`:2053-2069`）：当前档位受支持则原样保留；否则按 `defaultEffort` → 不超过当前档位的最高档 → 最低档夹取（`max` → `hy4-flash` 只支持 `high`，故降档 `high`）；目标非 reasoning／查询失败／缺 `llm` 服务时不带该字段，回退到修复前行为。诊断 `route-switch` 新增 `reasoningEffort: { from, to, kind }`（`kept`／`clamped`／`dropped`／`unresolved`／`unavailable`）。新增 `reasoning-effort.test.js` 10 项全过，全量 990 项；隔离真机结果见 §10。

## 6. 真实峰段与手动模式（2026-12-15，Asia/Shanghai 15:32–15:36）

真实时钟落在部署时区的峰段（周二 15:3x，用插件自己的 `classifyWindow` 实测 `peak`），**不偏移时区、不加池**，路线与 `policy` 与部署一致；存储仍隔离。

| 运行 | `policy.lane` | 驱动会话回合 1 | 主任务会话 |
|---|---|---|---|
| run5 真实峰段 | `auto` | 放行：`reWarmCost 548.864`／`savingPerRequest 467.357`／回本 `1.17` | `REWARM_NOT_WORTH_IT`（`reWarmCost 531.712`，回本 `6.57`） |
| run6 手动模式 | `recommended`（锁定） | **放行**：`switchKind "manual"`、`reason "locked"`；经济性照算但**不否决**：回本 `6.05` | **放行**：`switchKind "manual"`，回本 `6.49` |

- run5 账本行 `window=peak`、峰段生效价（`input 0.3`／`output 1.2`）；切换后下一回合首请求走 `tencent/hy4-flash`。
- run5 与 run6 是同一类回合形状（末次请求热缓存 + 小新输入）：`auto` 下被经济性拒绝，锁定后照切——**手动模式不被经济性否决**在真机成立，诊断里 `switchKind`／`reason` 可区分。
- 算式：run5 判定输入 `input 2020, output 3, cacheRead 8192` → `548.864`／`467.357`；run6 `input 370, output 3, cacheRead 7936` → `531.712`／`87.857`。

## 7. 未验证

- **真实 22:00 峰谷边界**触发的迟滞仍未跑：需要 21:30 之后起跑，使首次切换落在边界前的冷却窗口内。
- §2–§5 四次运行的峰段是时区偏移出来的，账本按峰段价计价而真实计费是谷段价，那些行不能进真实数据集（§6 两次是真实峰段）。
- §2–§6 六次都跑在隔离的 `.spike/verify-home`；**§9 是真实 desktop 部署，写进了真实账本**。

## 8. 复现

```sh
node .spike/verify-peak/run.mjs            # MODE=pool（默认）| boundary | real | manual
```

证据文件：`.spike/verify-peak/run{1,2,3,4}.{diag,driver,host}.log`、`run{1,2,3,4}-ledger/`，以及 `run5-realpeak.*`、`run6-manual.*`。

## 9. 真实 desktop 部署验证（2026-12-15 17:03 CST）

用 Computer Use 在部署里的 desktop profile 新建会话（真实峰段、真实价格）；同一场的自代理部分见 [M2-subagent-routing](M2-subagent-routing.md) §6。父会话在回合边界被经济性闸拒绝：

```json
{"kind":"route-switch-denied","session":"session-<redacted>-…","turn":1,"reason":"REWARM_NOT_WORTH_IT",
 "target":{"provider":"commandcode","model":"tencent/hy4-flash"},"wanted":"selected",
 "reWarmCost":1543.68,"savingPerRequest":118.65199999999999,"horizon":4,"breakEvenRequests":13.010147321579074}
```

- 判定输入是父会话末次请求 `input 404, output 28, cacheRead 23040`：`1543.68 = 23040 × 0.067`、`118.652 = 404×0.23 + 28×0.919`，回本 `13.01` 超过回收窗口。
- 真实账本 4 行全部 `window=peak`、峰段生效价（`input 0.3`／`output 1.2`／`cacheRead 0.003`）。
- 这场写进的是**真实账本**（不是隔离家目录）：真实账本共 290 行、17 个会话、6 天，峰段 185 行。

## 10. 隔离真机复验：`reasoningEffort` 保留/降档 + `routeSource` 同步修复（2026-12-15 16:27–16:29Z）

`MODE=pool DRIVER_EFFORT=max node .spike/verify-peak/run.mjs`（`DSH_HOME=.spike/verify-home`，`Asia/Dubai` 偏移时区使回合 1 落在峰段；不碰真实账本）。驱动会话起始 `reasoningEffort: max`，目标 `tencent/hy4-flash` 只声明 `high`。

- **诊断（`route-switch`）**：`reasoningEffort: {"from":"max","to":"high","kind":"clamped"}`；选择事件 `model/selection` 的 data 为 `{provider:"commandcode", model:"tencent/hy4-flash", reasoningEffort:"high"}`。
- **下一回合请求头（`request/header`, seq 33）**：`provider: commandcode, model: tencent/hy4-flash, effort: high`——修复前同字段为 `undefined`（§5）；`turn2-done` 的 `model` 也带 `reasoningEffort:"high"`。
- **`routeSource` 同步修复**：同一回合后续 `accepted`（seq 35，`model: tencent/hy4-flash`）带 `routeSource: "plugin"`——修复前同场景记为 `host`（见 [M2-savings-attribution](M2-savings-attribution.md) §7）。
- 证据文件：`.spike/verify-peak/run7-reasoning-effort.{diag,driver,host}.jsonl/log`（隔离账本在 `.spike/verify-home/storages`，不并入真实统计）。
- 范围说明：只验证了 `clamped`（`max` → `high`）这一条路径；`kept`／`dropped`／`unresolved`／`unavailable` 由 `reasoning-effort.test.js` 覆盖。
