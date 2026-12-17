# 规则统一、子代理 `origin` 路由与结构化面板（`dcr-panel/1`）

**采集日期**：2026-12-16
**宿主**：`dsh@0.2.2-rc.5`（隔离 web profile 真机 UI + 单测/脚本；真实 desktop 未重启复核）
**结论**：偏好规则成为唯一规则模型（旧槽位配置加载时编译为等价规则）；子代理按 `match.origin` 独立路由（修订 ADR-0010，不再写「继承父路线」）；移除 `/cost status`，`/cost` 只出摘要，面板改取 `/cost --json` 的 `dcr-panel/1` 结构化数据、不再解析文本；诊断组迁到面板底部折叠区；长期收益统计口径按所有者要求留待讨论、未改账本统计。

## 1. 依据与范围（2026-12-16 所有者裁决）

| 裁决 | 落地 |
|---|---|
| 规则用新的 | `normalizeRoutingConfig()` 把旧 `routes.preferred/recommended` + `policy.enabled/lane/fallback` 编译成偏好候选/规则/模式/基准；`selectRoute` 删除旧槽位分支，运行时、状态/面板与校验只走一套偏好模型；旧配置保留原校验错误码并二次校验编译产物 |
| ADR-0010「子代理继承父路线」是错的，要改 | ADR-0010 修订为「子代理独立路由，不继承父路线」；`preferences[role].rules[].match.origin ∈ {main, subagent}`；`originOfSession()` 从 `header.origin` / `delegationDepth` 判定；路由决策与账本归因共用判据 |
| 不要 `/cost status`，简化的 cost 就行，剩下到面板查 | `/cost [--locale]` 只输出摘要（今日/行数/谷峰/异常/指向面板）；删除 `/cost status`；内部 `/cost --json --locale <id>` 返回 `buildPanelData()` 的 JSON；客户端只解析 JSON 并渲染；诊断迁到面板底部折叠区 |
| 长期收益统计要讨论 | 未改账本字段与跨天汇总口径；未新增行级基准标识；在 `00-README` 的 Deferred 项登记等待讨论 |

## 2. 代码变更

| 位置 | 改动 |
|---|---|
| `packages/cost-router/src/domain/preferences.js` | 新增 `normalizeRoutingConfig`、`originOfSession`、`ORIGINS`；`resolveRule` 支持 `match.origin`（带 origin 条件的规则只匹配对应来源）；`baselineRouteOf` 只认 `baseline` + 偏好规则（旧 `preferred` 编译为按角色基准）；校验接受 `match.origin` 并拒绝非法值；旧槽位候选 id 优先取模型名（冲突时加 provider 前缀/序号） |
| `packages/cost-router/src/domain/route.js` | `selectRoute` 入口统一归一化，只保留 `selectPreferenceRoute`；新增 `origin` 参数；`match.origin` + `window` 命中规则；`skipped` 记 `<candidateId>:<原因>`，`fallback:<candidateId>` |
| `packages/cost-router/src/index.js` | 校验后全局使用 `routing` 归一化配置（选路/影子基准/状态输入）；`session/event` 传入 `originOfSession(session)`；`enrichWithPricing` 统一归一化；`getPanelData` 替代 `getStatus`；启动诊断 `ready` 改为 `summaryLines` / `panelContract` / `panelRows` |
| `packages/cost-router/src/plugin/commands.js` | 移除 `renderStatus`/`STATUS_CONTRACT`/`DETAIL_SEPARATOR`；新增 `PANEL_CONTRACT='dcr-panel/1'` 与 `buildPanelData`；`renderSummary` 提示改为「设置 → 成本路由」；命令解析 `--json`/`--locale`；移除 `status` 子命令，错误提示列出 `refresh/audit/export/backfill` |
| `packages/cost-router/src/plugin/i18n.js` | 新增 `origin.main/subagent`、`strategy.newAutoByOrigin`、`strategy.rule.sep`、`strategy.unconfiguredHead`；更新命令描述/未知子命令/摘要提示，去掉 `/cost status` |
| `packages/cost-router/src/domain/stability.js`、`context-occupancy.js` | 新增结构化 `stabilityRows` / `occupancyRow`，`renderStability` / `renderOccupancy` 保留为文本兼容包装 |
| `packages/cost-router-client/lib/client.js` | 取数改 `/cost --json --locale <id>`；契约校验 JSON `contract === 'dcr-panel/1'`；删除全部文本解析/正则；按结构化字段渲染收益卡、主/子代理网格、元信息、详情分组；诊断组渲染为底部 `<details class="dcr-diag">` 折叠区；更新 intro/错误文案不再指向 `/cost status` |
| `scripts/check-profile-config.mjs` | 校验旧槽位与偏好配置后打印编译后的生效规则（mode/lock/candidates/baseline/rules）并二次校验编译产物；`DSH_HOME` 支持静态副本 |
| `packages/cost-router-client/test/verify-in-browser.mjs` | 断言改为 `.dcr-gain` + `.dcr-diag`（`dcr-panel/1` 面板），去掉已不存在的刷新按钮/文本输出断言 |

## 3. 验证

- **单元测试**：`node --test test/` → **1028 项，失败 0**（1022 通过，6 项依赖真实数据跳过）。新增/更新覆盖：
  - 旧槽位编译（规则顺序、mode/lock/baseline、质量门、旧配置选路 `candidateId`/`fallback:<id>`）；
  - `match.origin` 解析与校验、主/子代理规则不同时首屏分别展示、接线层主/子会话各自 `select()` 到不同候选（子代理不继承父路线）；
  - 面板结构化数据（契约、字段、折叠诊断、异常、中英文、负节省「多花/extra」与 `-$` 符号）；
  - 命令面：`/cost` 摘要、`/cost --json --locale`、`/cost status` 返回未知子命令。
- **客户端 bundle**：`contract.test.mjs` / `session-retry.test.mjs`（命令串 `/cost --json --locale en|zh`）/ `render-shape.test.mjs`（真实 `buildPanelData()` 样本 + 真实 client bundle：zh/en 收益卡、8 单元格主/子网格、折叠诊断、旧契约拒绝、坏 JSON 不崩）全过。
- **端到端与脚本**：`e2e-fixed.mjs` 通过；`verify-functional.mjs` 通过（摘要 3 行、面板 `dcr-panel/1`、诊断含价表/池、面板异常含未计价、`/cost status` 已移除）；`verify-20-rounds.mjs` 全过；桌面配置校验 `node scripts/check-profile-config.mjs desktop` 通过：
  - 旧槽位配置编译结果：`mode: auto`、`candidates: deepseek/deepseek-v4.1-flash, tencent/hy4-flash`、`baseline: {execute: deepseek/deepseek-v4.1-flash}`，规则为谷段 `ds→hy4` / 峰段 `hy4→ds` / 默认 `ds→hy4`；窗口四项判定通过。
- **真实 DSH Web UI 实测（隔离 profile `.spike/webverify-home`，2026-12-15 20:52–20:55 UTC）**：`dsh --profile webverify --no-open --port 0` 加载仓库实时 symlink 的前后端与真实桌面账本副本（UTC 当日 221 行），启动诊断 `ready` 记录 `summaryLines: 3, panelContract: "dcr-panel/1", panelRows: 20`。浏览器打开真实页面 → Settings → Cost router：
  - 英文面板（截图仅本地核验，不入库）：收益卡 `$0.721260` / `221 rows` / `Host default $0.476979 (shadow covers 221/221)`、毛/重灌/净、Main agent/Unattributed、Source/Strategy、Strategy/Windows/Ledger 分组，底部折叠 `Diagnostics`；控制台 `error` 为空。
  - 切到中文后（截图仅本地核验，不入库）：今日/不接管/毛节省/重灌代价/净节省、主代理/未归因、多花、归属/策略、策略/时段/账本，全中文自然文案；控制台 `error` 为空。
  - 展开「诊断」折叠区（截图仅本地核验，不入库）：模式「接管路由（自动）」、本地时间（UTC）、时段、接缝「齐全」、队列、价表 45 个服务商/2402 条规则/1335 个模型、来源「宿主目录」、切换统计、最忙会话（脱敏）、上下文「无数据」。
- **真实 desktop profile**：配置校验通过（编译为统一偏好规则）；**未重启桌面应用做窗口抓屏复核**（隔离 web profile 已覆盖同一前后端与真实账本数据）。

## 4. 未验证 / 后续

- 真实 desktop 进程需重启后才会加载本轮前后端代码；其配置仍写旧槽位，行为经编译路径等价生效，是否迁移为显式 `preferences` 留待所有者决定。
- **长期收益统计**（跨天基准血缘、行级基准标识、`routeSource` 落盘等）未在本轮实现，按所有者要求留待专门讨论（见 `docs/00-README.md` Deferred）。
- 面板仍为只读，没有配置编辑 UI。
- `/cost` 摘要的聊天面板实际输入未在 web 会话里做人工键入验证（由 `verify-functional.mjs` 直接调用真实 handler 覆盖）。
