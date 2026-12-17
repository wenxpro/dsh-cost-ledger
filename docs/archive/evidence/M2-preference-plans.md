# 偏好模式：路线目录 + 偏好规则 + `auto/locked/off`（ADR-0014）

**采集日期**：2026-12-15
**宿主**：`dsh@0.2.2-rc.5`（离线单测 + 隔离 headless 真机 run10，详见 §3/§5）
**结论**：新增 `candidates` / `preferences` / `baseline` 与 `policy.mode` / `policy.lock`；任意模型可组成按角色、时段的用户偏好顺序；旧 `routes.preferred/recommended` 配置保持逐字节兼容；`/cost status` 契约升到 `dcr-status/5`；隔离真机验证自动切换、`candidateId` 落盘与 `routeSource: plugin`。

## 1. 决策摘要（[ADR-0014](../../08-adr/0014-preference-plans.md)）

- **路线目录 `candidates`**：`candidateId → { provider, model }`，不再局限于 DS Flash / HY Flash。
- **偏好规则 `preferences[role].rules`**：`{ match?: { window }, order: [candidateId…] }`，首条命中生效；`order` 是用户优先级，**插件不按价格重排**（R-8）。
- **执行模式 `policy.mode`**：`auto`（默认）按规则选第一条可用候选；`locked` 先试 `policy.lock` 锁定候选（manual，跳过冷却/经济性/准入），不可用走 failover；`off` 只读不切换。
- **池到期提升（仅 `auto`）**：命中规则内 `expiring` 池覆盖的候选排在非 expiring 之前，组内保持用户顺序；`expired/disabled` 候选按不可用跳过。
- **降级**：不可用候选跳过并记入 `skipped`；选到后续候选用 `fallback:<candidateId>`；全部不可用后固定尝试 `deploy-default`，仍不可用则 `ROUTE_NO_AVAILABLE_ROUTE`。经济性/冷却拒绝停留在当前路线，不向更低偏好降级。
- **显式基准 `baseline`**：candidate id 或按角色映射；优先级 `baseline` > 旧 `routes[role].preferred` > 默认规则首候选 > 首规则首候选；影子成本按它算。
- **旧配置兼容**：未配置 `preferences[role]` 的角色继续走旧槽位路径（`preferred/recommended`、`policy.lane`、`policy.fallback`），行为与既有测试一致；`preferences` 与旧锁定 `policy.lane` 混用拒绝（`policy.mode:required`）。
- **账本**：`lane` 冻结枚举不变（偏好模式按窗口记 preferred/recommended 兼容槽位）；新增可选 `candidateId`；`route-switch` 诊断与 `switch` 审计带 `candidateId`（有值时）。

## 2. 代码落点

| 文件 | 改动 |
|---|---|
| `packages/cost-router/src/domain/preferences.js` | 新增：`cleanCandidates` / `resolveRule` / `resolveLockId` / `effectiveMode` / `baselineRouteOf` / `candidateIdForRoute` / `validatePreferenceConfig` |
| `packages/cost-router/src/domain/route.js` | `selectRoute` 对配置了 `preferences[role]` 的角色走 `selectPreferenceRoute`；旧槽位路径不动 |
| `packages/cost-router/src/domain/specs.js`、`ledger/write.js` | `LedgerEntry.candidateId` 只增可选；缺省不写 |
| `packages/cost-router/src/index.js` | 配置字段 `candidates/preferences/baseline`；偏好校验 + 旧质量门按角色叠加；`policy.mode` 即接管（旧 `enabled:true` 语义保留）；`candidateId` 进账本/诊断/审计；影子基准改走 `baselineRouteOf` |
| `packages/cost-router/src/plugin/commands.js`、`cost-router-client/lib/client.js` | 契约 `dcr-status/5`；策略行/详情展示 `自动/锁定/只读` 与偏好顺序；基准标签偏好模式写「按基准算」；客户端解析兼容 |
| `packages/cost-router/test/preferences.test.js` | 新增 26 项：配置校验、规则解析、基准优先级、`auto/locked/off`、池到期提升、白名单/冷却/全不可用、账本字段（含 `candidateIdForRoute` 跟随实际路线）、影子基准、`apply` 接线与 `/cost status` 渲染 |

## 3. 验证

- `node --test test/`：**1016 项，失败 0**（含新增 26 项 `preferences.test.js`，其余旧测试零改动；`reasoning-effort.test.js` 10 项保留）。
- 客户端三项（契约 / 取数 / 渲染形状）在 `dcr-status/5` 下通过；`render-shape.test.mjs` 契约样本改为 `/5`。
- `sh scripts/precommit.sh` 全绿：文档结构、1016 项单测、客户端三项、固定 fixture 端到端、功能验证、20 轮路由不变量、数字一致性、部署配置自检。
- 兼容性实测（单测）：旧槽位配置（含 `policy.lane` 锁定、默认 fallback、质量门拒绝）全部旧断言不改仍通过；偏好角色与旧槽位角色可按角色混用。

### 3.1 隔离 headless 真机 run10（2026-12-15 17:46–17:48Z）

配置：`PREF_MODE=1 MODE=pool VERIFY_TZ=Europe/Moscow`（20:4x 本地 = 峰段），隔离 `DSH_HOME=.spike/verify-home`，`policy.mode: auto` 且**没有写 `enabled: true`**；候选 `ds-flash = deepseek/deepseek-v4.1-flash`、`hy4-flash = tencent/hy4-flash`、`glm-flash`，峰段规则 `[hy4-flash, glm-flash, ds-flash]`，`baseline: ds-flash`，`switchHorizon: 20`；池到期设在 T0+900s 以避开 expiring 提升干扰。

- **自动接管生效**：诊断 `ready`（`statusLines: 29`）后，驱动会话 `verify-1797356785998` 在 turn 1 请求（`deepseek/deepseek-v4.1-flash`，effort `high`）结束后产生 `route-switch`：`switchKind: "proactive"`、`reason: "selected"`、`to: tencent/hy4-flash`、**`candidateId: "hy4-flash"`**、`reasoningEffort: {from:"high", to:"high", kind:"kept"}`、`reWarmCost: 0`、`savingPerRequest: 3291.527`、`horizon: 20`。
- **切换真的生效**：`model/selection`（seq 25）data 带 `reasoningEffort: "high"`；turn 2 首请求 `request/header`（seq 33）为 `tencent/hy4-flash` / `high`。
- **账本行**：turn 2 的 `accepted`（seq 35）带 `routeSource: "plugin"`，落盘行 `route: tencent/hy4-flash`、`lane: recommended`、`window: peak`、**`candidateId: hy4-flash`**；切换前两行实际仍是 `deepseek/deepseek-v4.1-flash` 且 `candidateId: ds-flash`。审计 `switch` detail 带 `candidateId: hy4-flash`。
- **复核中修掉一个语义问题**：首轮 live（run9）里，主动切换被经济性拒绝时，账本行一度照抄决策目标 `candidateId: hy4-flash` 而实际 `route` 仍是 `deepseek`。已改为按**实际路线**（provider/model）在候选目录中匹配（`candidateIdForRoute`），并补单测；run10 中切换前/后行的 `candidateId` 与实际 `route` 一致。
- 证据：`.spike/verify-peak/run10-preference.{diag,driver,host}.jsonl/log`（隔离账本在 `.spike/verify-home/storages`，不并入真实统计）。

## 4. 部署影响

- 现有 desktop profile（旧 `routes.execute.preferred/recommended`）行为不变，不需要改配置。
- 如需使用偏好模式：配置 `candidates` + `preferences[role]`（可保留旧 `routes` 给未覆盖角色），`policy.mode: auto` 即可接管（不需要再写 `enabled: true`；写 `enabled: false` 或 `mode: off` 关闭）。

## 5. 未验证 / 后续

- **真实 desktop profile 未启用偏好模式**：当前部署仍是旧 `routes.preferred/recommended` 槽位配置（行为不变）；偏好模式的 live 验证在隔离 headless run10 完成，未改真实 profile、未跑 desktop UI 面板显示。
- 偏好模式目前 `match` 只支持 `window`（`offPeak/peak`），默认规则用 `match` 缺省表达；按工作区/池类型等受控谓词留待复审。
- 面板/设置页仍是只读快照，没有配置编辑 UI（不改变 ADR-0013 的范围）。
