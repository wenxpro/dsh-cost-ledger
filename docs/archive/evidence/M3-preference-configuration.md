# 路由配置化、live Config 接缝与主/子代理偏好验证（ADR-0018）

**采集日期**：2026-12-17（UTC 2026-12-16T20:31–20:37Z；desktop 新会话复验 2026-12-17T05:35–05:40Z；面板首屏重排本地渲染复核与隔离 headless 模拟日常对话 2026-12-17T08:39Z）
**宿主**：`dsh@0.2.2-rc.5`，desktop profile + 隔离 headless profile `prefsub`（`DSH_HOME=.spike/verify-prefs-home`）
**结论**：宿主 Config 的 `.volatile()` 字段 + `settings.mutate`/`ctx.configForms` 接缝可用且不与自定义 `settings.section` 面板冲突；desktop profile 已从旧槽位迁移为等价显式 `preferences`；面板可展示「配置来源 + 生效策略矩阵」并安全写入 `policy.mode`/`policy.lock`（热更新、写 `config-change` 审计）；真实主/子代理运行中 `match.origin` 规则在**首个请求前**通过 `agent/created`（仅 `startup`）生效：主代理首请求用 A、子代理首请求用 B，账本 `candidateId`/`routeSource` 与诊断一致；真实 desktop 新会话也在发送首条消息前触发 `agent/created` 选路，首请求在 opencode-go 候选上成功落账（`candidateId`/`baseline`/`routeSource` 与诊断一致）。面板首屏重排与「路由策略」卡经本地渲染与 `render-shape.test.mjs` 复核；隔离 headless profile 真实 API 模拟日常对话（多步主对话 + 子代理委派）后，面板数字与独立手算 30 项逐项一致。

## 1. 宿主 live Config 接缝（源码核对 + 真实 desktop）

**源码核对**（app.asar 内 `dsh-settings` / `dsh-config-editor` / `cordis-plugin-loader`）：

- `Config` schema 里 `policy.mode` 与 `policy.lock` 声明 `.volatile()`；`settings.describe()` 为 `cost-ledger` 条目暴露 volatile 表单，`ctx.configForms.get('cost-ledger')` 在客户端可读写同一快照。
- 写入路径：`configForms.mutate(ops, revision)` → 宿主 `settings.mutate` → `configEditor.edit()` → 写当前 profile patch → Loader 解析并只提交 volatile 引用变化（`loader/volatile-update`），不重启插件；结构/跨字段非法值由 `Config['~standard'].validate`（已追加 `routingConfigErrors`）在写盘前拒绝。
- 写入落点：settings 写入**不会改 `insert` 行**，会在 profile patch 末尾追加一条顶层覆盖行 `- id: cost-ledger` + 完整 `config`（`applyEntryPatches` 语义为整块替换 `config`）。`check-profile-config.mjs` / `migrate-to-preferences.mjs` 已按此语义解析 effective entry。

**真实 desktop 验证**（临时 `--remote-debugging-port=9333`，验证后关闭并用干净重启）：

| 步骤 | 观察 |
|---|---|
| 旧槽位配置启动（迁移前） | 插件加载成功；面板策略区（当时位于「详细数据 → 策略」，2026-12-17 最终版已提到首屏「路由策略」卡，见 §3 末）显示 `配置来源: 旧槽位配置（加载时编译）` 与 3×2 矩阵（谷段/峰段/默认 × 主代理/子代理）；`configForms` select 可用（`value=auto`，`disabled=false`；当时为原生 select，最终版已改为自定义分段控件与候选 × 时段表） |
| 迁移后重启 | 面板显示 `配置来源: 显式偏好规则`；`check-profile-config desktop` 通过：mode auto / candidates 2 / preferences execute / baseline execute=ds；账本 509 行不变 |
| 选择「只读」 | 面板标题变为 `当前 谷段 · 只读`，提示 `已保存，下一轮生效`；诊断追加 `{"kind":"config-change","mode":"off","lock":null}` 与审计 `config-change policy`；profile patch 末尾出现覆盖行 `mode: off` |
| 选择「锁定」 | 出现锁定候选 select；默认锁 `deepseek/deepseek-v4.1-flash`，标题 `锁定 deepseek/...`；诊断 `mode: locked lock {execute: deepseek/...}` |
| 改锁定候选为 `tencent/hy4-flash` | 面板标题 `锁定 tencent/hy4-flash`；诊断与审计各新增一条 `config-change` |
| 恢复「自动」 | 标题恢复 `当前 谷段 · 自动 · 执行：deepseek/deepseek-v4.1-flash → tencent/hy4-flash`；诊断 `mode: auto lock {execute: tencent/hy4-flash}` |
| 重启后复核 | 宿主成功加载带覆盖行的 profile patch；面板仍显示自动模式（写入持久化生效） |
| 收尾 | 已移除临时覆盖行，profile 保留单一 `insert` 行显式 preferences / `policy.mode: auto`；备份保留在 `cordis.patch.yml.preferences.bak-*` 与 `cordis.patch.yml.cleanup.bak-*` |

单元测试 `test/config-live.test.js` 覆盖：volatile 字段声明与旧字段保留、`policy.lock:missing` / `unknown-candidate` / 非法 mode / `policy.mode:required` 在 schema 校验被拒、`loader/volatile-update` 热切换与 `config-change` 审计、非法热更新保留旧策略并写 `config-rejected(stage:live)`；`packages/cost-ledger-client/test/config-form.test.mjs` 覆盖客户端 `readStatus` 附带回执、订阅、带 revision 写入与无 `configForms` 降级。

## 2. 显式 `preferences` 迁移

- 脚本：`scripts/migrate-to-preferences.mjs`（`--dry-run` / `--profile` / `--home`）。
- dry-run 结果：`legacy roles: execute`；编译前后 `normalizeRoutingConfig` 输出 `deepStrictEqual`；新配置 `validatePreferenceConfig` 无错误。
- 已应用：desktop profile 的 `insert` 行中 `routes` 移除，写入 `candidates`（2 条）、`preferences.execute`（谷段 ds→hy4 / 峰段 hy4→ds / 默认 ds→hy4 + `qualityFloor.attested: true`）、`baseline: {execute: deepseek/deepseek-v4.1-flash}`、`policy: {mode: auto}`；无 YAML 锚点别名（先克隆避免 `&a1`/`*a1`）。
- 迁移前配置校验通过，迁移后 `check-profile-config.mjs desktop` 通过且生效规则与迁移前一致。

## 3. 主/子代理偏好真实运行（隔离 headless profile，真实 API）

脚本：`.spike/run-prefs-subagent.mjs`（不入库；`.spike/verify-prefs-home` 隔离 `DSH_HOME`）。模型统一用 `opencode-go`：
候选 A=`ds-flash`→`deepseek-v4.1-flash`，B=`hy4-flash`→`mimo-v2.6-flash`，默认模型 C=`luna`→`qwen3.8-flash`；窗口恒 `offPeak`，`policy: {mode: auto, switchHorizon: 20}`（horizon 20 用于让后续轮次的经济性闸放行；首请求初始化选路没有前缀缓存，不经过重灌经济性闸）。

### 初测发现（改为 `agent/created` 的起因）

第一版只在 `agent/turn-stopping` 切换（ADR-0001 原挂载点）。正例诊断确实出现主→A、子→B 两条 `route-switch`，子代理归属字段也齐全；但观察器与账本显示：**单轮子代理的首个请求仍是继承的父当前路线 C**，切换发生在它唯一一轮结束之后，账本行 `candidateId` 实际是 `luna`（C），不是 B。也就是说 `match.origin: subagent` 规则对最常见的单轮子代理不产生成本效果。

修复：按 [ADR-0018](../../08-adr/0018-preference-configuration.md) 与 [ADR-0001](../../08-adr/0001-route-at-turn-boundary.md) 修订，接入宿主 `agent/created` 串行事件（在释放排队输入前、payload 含活的 `agent`），**仅对 `source === 'startup'`** 的新会话/新 spawn 子代理在首请求前执行一次初始化选路；`resume`/`clear`/`compact` 不切（保护已有上下文/缓存），`turn-stopping` 继续负责后续轮次。`agent.model.select()` 在首步捕获前生效，且实测 `model/selection` 早于首个 `request/header`。

### 修复后正例：`main → ds-flash(A)`、`subagent → hy4-flash(B)`

诊断（`positive.diag.jsonl`，2026-12-17T21:21Z）：

- 主会话 `session-<redacted>`：`route-switch`（`trigger: "agent-created"`）`qwen3.8-flash → deepseek-v4.1-flash`，`candidateId: ds-flash`，并写 `audit`；首请求 `accepted seq 16` 即 `deepseek-v4.1-flash`，`routeSource: "plugin"`（seq 22/30 同）。
- 子会话 `<redacted-uuid>`：`route-switch`（`trigger: "agent-created"`）`deepseek-v4.1-flash → mimo-v2.6-flash`，`candidateId: hy4-flash`；首请求 `accepted seq 15` 即 `mimo-v2.6-flash`，`routeSource: "plugin"`。
- `turn-stopping` 复算目标与当前相同，未再切换（无重复 `select()`）。

账本（隔离 `storages/cost_ledger/buckets/2026121620.json`，4 行）：

| session | origin | parentSession | delegationDepth | route | candidateId | routeSource | costMicro |
|---|---|---|---|---|---|---|---|
| main | null | null | 0 | deepseek-v4.1-flash | ds-flash | plugin | 869 |
| main | null | null | 0 | deepseek-v4.1-flash | ds-flash | plugin | 101 |
| sub | `subagent` | main | 1 | mimo-v2.6-flash | hy4-flash | plugin | 848 |
| main | null | null | 0 | deepseek-v4.1-flash | ds-flash | plugin | 42 |

`costByAgentKind`：main `actual 1012 / shadow 1012 / rows 3`，subagent `actual 848 / shadow 922 / rows 1`；`delegationStats`：`childSessions 1 / parentSessions 1 / rows 1`。观察器确认子会话首条 `request/header` 为 `mimo-v2.6-flash`，主会话首条为 `deepseek-v4.1-flash`。

### 反例：`main` 命中专属规则（ds-flash）、`subagent` 无专属规则 → 默认规则（hy4-flash）

诊断（`fallback.diag.jsonl`）：

- 主会话 `session-<redacted>-…`：`route-switch`（`agent-created`）→ `deepseek-v4.1-flash`（`candidateId: ds-flash`，`origin: main` 规则），首请求即 `deepseek-v4.1-flash`。
- 子会话 `7df32c30-…`：`route-switch`（`agent-created`）→ `mimo-v2.6-flash`（`candidateId: hy4-flash`，默认规则），首请求即 `mimo-v2.6-flash`。
- 账本 4 行同样分别记 `candidateId` `ds-flash`（主，3 行）与 `hy4-flash`（子，1 行）、`routeSource: plugin`，子代理行带 `origin: subagent` / `parentSession` / `delegationDepth: 1`。

证明子代理既不沿用主代理规则，也不再用父当前路线发起首请求；`agent/created` 初始化选路 + 轮次边界切换共同覆盖首请求和后续轮次。

### 面板一致性

- 面板首屏「路由策略」卡的候选 × 时段表与状态行数据来自与运行时相同的 `resolveRule`，单测 `preferences.test.js` 断言主/子格子不同路线；desktop 面板已实测渲染显式来源与矩阵（最终版界面经本地渲染与模拟对话复核，见下文）。
- 初始化选路在诊断里标记 `trigger: "agent-created"`、`turn: 0`，与轮末切换（无 `trigger`）可区分。

### 真实 desktop 新会话（2026-12-17T05:36Z / 05:39Z）

**首次（旧 commandcode 候选）**：临时 `--remote-debugging-port=9333` 重启 desktop，CDP 点击「新建会话」建立 `session-<redacted>`（CST 13:36，峰段）：

- **未发送任何消息时**，`~/.dsh/cost-ledger.diag.jsonl` 已出现 `route-switch`：`trigger: "agent-created"`、`turn: 0`、`from: opencode-go/deepseek-v4.1-flash`（宿主默认）→ `to: commandcode/tencent/hy4-flash`、`candidateId: tencent/hy4-flash`、`reason: selected`、`lane: recommended`、`role: execute`；随后写 `audit switch`。
- UI 模型选择器同步显示 `Tencent Hy4 Flash · High`；session projcache 的 `modelSelection.lastUsed = {provider: commandcode, model: tencent/hy4-flash, reasoningEffort: high}`，宿主默认 `max` 已按目标模型能力降档为 `high`。
- 发送「只回复：OK」后，首个请求由 commandcode 返回 `QUOTA`（「当前请求的额度已用尽」），本轮失败，因此没有 `accepted` 行/账本行（tokenUsage 为 0）；这是账号额度条件，不是选路未生效。

**改用 opencode-go 候选后**（desktop profile 备份 `cordis.patch.yml.opencode.bak-2026-12-17T05-38-50-000Z`）：候选改为 `opencode/deepseek-v4.1-flash → opencode-go/deepseek-v4.1-flash`、`opencode/mimo-v2.6-flash → opencode-go/mimo-v2.6-flash`；窗口规则与 baseline 语义不变（谷段 ds→mimo，峰段 mimo→ds，默认 ds→mimo；baseline `opencode/deepseek-v4.1-flash`）。`scripts/check-profile-config.mjs desktop` 通过。再次临时开 9333 重启，CDP 新建 `session-<redacted>`（CST 13:39，峰段）：

- **未发送任何消息时**，诊断 `route-switch`（`trigger: "agent-created"`、`turn: 0`）：`from: opencode-go/deepseek-v4.1-flash` → `to: opencode-go/mimo-v2.6-flash`，`candidateId: opencode/mimo-v2.6-flash`，`reason: selected`、`lane: recommended`、`role: execute`；`reasoningEffort: max → off（clamped，目标模型只支持 off）`；随后写 `audit switch`。UI 模型选择器同步显示 `MiMo V2.6 Flash · $0.14/0.28 · 推理等级 Off`。
- 发送「只回复：OK」后首个请求成功：诊断 `accepted`（`provider: opencode-go`、`model: mimo-v2.6-flash`、`routeSource: plugin`）与 `priced: 2811`；页面回复 `OK`（已完成，用时 4 秒）。
- 账本 `~/.dsh/storages/cost_ledger/buckets/2026121705.json` 新行：`candidateId: opencode/mimo-v2.6-flash`、`baseline: {provider: opencode-go, model: deepseek-v4.1-flash, candidateId: opencode/deepseek-v4.1-flash}`、`routeSource: plugin`、`role: execute`、`lane: recommended`、`window: peak`、`cost.micro: 2811`。
- 收尾：退出带调试端口的实例并用 `open -na "DeepSeek Harness"` 干净重启；`9333` 已不可访问，诊断最后一条 `ready` 正常。

### 首屏重排、路由策略卡与自定义控件（2026-12-17 本地渲染复核）

- **首屏层级**：首屏依次为今日收益卡（今日金额 + 基准行 + 毛节省/重灌代价/净节省）→ 主/子代理分账 → 首屏独立「路由策略」卡 → 近 30 天卡（总额 + 已知基准 delta 标注「未扣重灌」+ 并入的趋势图，不再单独成卡）；详细数据保留近 30 天明细、概览、时段、账本，不再有策略区；缺 `history` 的旧版载荷仍走「今日收益卡 + 分账 + 策略卡 + 按分组平铺图表卡」。`intro` 改为用途说明（zh「按时段与主/子代理偏好选模型，并记录可回溯的成本账本。」/ en `Picks models by time window and main/subagent preference, and keeps a traceable cost ledger.`），不再描述布局或指路；早期迭代的「摘要卡/今日收益卡底部快捷栏 + 查看规则」已移除，相关 `timeline.trendTitle`、`.dcl-tl-sum-foot`、`.dcl-trend-visible`、`.dcl-strategy-now` 样式与字典键一并删除。
- **路由策略卡与候选 × 时段表**：状态行展示 `strategy.head`，配置来源加基准标注；模式控件只在首屏这一处，为自定义分段胶囊（自动/锁定/只读，`role="radiogroup"`，支持方向键/Home/End 循环切换与焦点移动），不再使用原生 `<select>`。锁定候选与生效规则合成一张「候选 × 时段」表：行是候选（规则在用的在前、目录其余在后，当前锁定值不在其中会补入），列是谷段/峰段/默认，格子直接写「优先 / 备选 / —」而不用箭头，基准标在对应候选行；`locked` 且表单可写时行首为单选（点选按角色写 `policy.lock`），auto/off 下只读；主/子规则不同时按主代理展示并给出提示。单价进 `title`、只有选中项单显一行（USD / 1M tokens），来自只增可选字段 `strategy.candidatePrices`（只取候选目录路线的基础档；只有高档规则时不写价，缺价写 null 不写 0；目录外模型不进面板；客户端测试与服务端 `commands.test.js` 均覆盖）。
- **写入路径与状态**：`PolicyEditor` 写入仍走同一 `configForms.mutate(ops, revision)` 路径，只写 `policy.mode`/`policy.lock`（切 locked 沿用现有默认锁逻辑，切 auto/off 只写 mode）。保存成功/失败提示在策略卡内以 `role="status"` 显示；无 `configForms`/表单不可写时策略卡只显示状态徽标与只读提示；无 `strategy` 时整张卡不渲染。样式仅使用宿主主题令牌、`color-mix` 与现有阴影/圆角变量，不使用任何渐变，含 `prefers-reduced-motion` 降级。
- **客户端测试**：`packages/cost-ledger-client/test/render-shape.test.mjs` 覆盖：首屏今日收益卡 + 分账 + 路由策略卡、详细数据无策略区、无原生 `select`、可写时分段控件 `radiogroup/radio` 与方向键切换、点选锁定写入 `policy.mode` + 默认 `policy.lock`（带 revision）、点选只读只写 `policy.mode`、候选 × 时段表的锁定时行首单选写 `policy.mode/policy.lock`、格子文案「优先/备选/—」与基准标注、`strategy.candidatePrices` 只含候选目录路线与单价 title/选中行、保存成功/失败提示、只读徽标、无 `strategy` 整卡不渲染、中英文案与「Routing strategy」；`config-form.test.mjs` 的读取快照/订阅/带 revision 写入/无 `configForms` 降级 4 项保持通过。本次改动后 4 个客户端测试脚本全部通过，`node --test packages/cost-ledger/test/` 1072 项全过。
- **本地视觉复核**：用 `.spike/panel-preview/build.mjs` 以真实 client bundle 组件树 + 真实 `buildPanelData()` 数据离线渲染首屏并截图复核（预览页与截图在 `.spike/`，不入库）：今日收益卡 → 今日分账 → 路由策略卡（状态行、配置来源、模式控件、候选 × 时段表）→ 近 30 天卡（金额 + 趋势图）→ 详细数据/诊断 层级清晰；自动模式下候选 × 时段表只读无单选、基准标签在候选行；锁定态行首单选、只读态徽标、保存提示与中英文状态由 `render-shape.test.mjs` 断言覆盖。本次界面改动未重启 desktop 复测（上轮真机写入/热更新/审计证据仍适用）。

### 隔离 headless 模拟日常对话与面板数字比对（2026-12-17，真实 API）

- **方法**：`.spike/verify-daily/run-daily.mjs plain,delegate` 在隔离 `DSH_HOME=.spike/verify-daily-home` 的 `daily` profile 上跑真实 `opencode-go` API 对话（密钥只进子进程 env），每轮清空隔离账本、诊断与会话；随后 `node .spike/verify-daily/compare.mjs` 读取落盘账本/审计/诊断，按独立手算与插件 `buildPanelData()` 输出逐项比对。`compare.mjs` 30 项全 OK（PASS）。
- **`plain` 多步主对话（12s，exit 0）**：主会话 `session-<redacted>…` 未发消息即由 `agent/created`（`turn: 0`、`switchKind: proactive`）从 `qwen3.8-flash` 切到 `deepseek-v4.1-flash`（`candidateId: ds-flash`，`reasoningEffort low→low kept`）；工具多轮共 3 个请求全部 `accepted` + `priced`，`routeSource: plugin`，落 3 行（`baseline: ds-flash`，cost 943/90/45 micro，均 `window: peak`）。
- **`delegate` 子代理委派（9s，exit 0）**：主会话 `session-<redacted>…` 首请求前切到 `ds-flash`（3 行，921/65/29 micro，`baseline: ds-flash`、`routeSource: plugin`）；子代理独立会话 `1fa37e1d…` 由 `agent/created`（`turn: 0`）从 `deepseek-v4.1-flash` 切到 `hy4-flash`（`mimo-v2.6-flash`），首请求即 `accepted`，落 1 行 `origin: subagent` / `delegationDepth: 1` / `candidateId: hy4-flash` / `baseline: ds-flash` / `routeSource: plugin`，cost 285 micro、shadow 319 micro。
- **比对数字**：账本 7 行（今日 7 行、可计价 7 行、金额 2378 micro；毛节省 34 / 重灌代价 0 / 净节省 34）；主代理 6 行 2093 micro（影子 2093、省 0），子代理 1 行 285 micro（影子 319、省 34）；routeSource `plugin` 7 行；子会话 1 / 父会话 1 / 委派行 1；切换落在相邻两行之间 0；诊断 `accepted` 与账本行 7/7 配对、token/provider/routeSource 不一致 0；落盘审计 `switch` 3 条 = 诊断 `route-switch` 3 条且 session 全匹配；`route-switch.candidateId` ↔ 会话首行不一致 0。
- **降级重判探针（无 API）**：`node .spike/verify-daily/probe-degrade.mjs` 在首选候选池到期但当前路线（host）可用时，回合 1 以 `switchKind: proactive`、`reason: fallback:cur` 放行（`select` 仅调用 1 次，`economicsUnavailable: NO_EFFECTIVE_RATES`），回合 2 被 `SWITCH_COOLDOWN` 拦住，验证 `routeUsable` 重判生效；对应接线单测见 `status-readback.test.js`「降级豁免只成立于当前路线真的不可用」。
- **服务端补充单测**：`agent-created.test.js` 新增 2 项（`isSeeded` 跳过、首请求 `MODEL_SWITCH_COMPACTION_FAILED` 冷却目标并让下个新会话降级），`switch-failure.test.js` 新增 1 项（宿主自行改模型清掉过期目标不误冷却）并补未知目标审计断言，`commands.test.js` 新增 1 项（`candidatePrices` 只取基础档）。全量单测 1072 项通过。

## 4. 复现

```sh
node scripts/migrate-to-preferences.mjs --dry-run
node .spike/run-prefs-subagent.mjs positive   # 隔离 profile；真实 API 调用
node .spike/run-prefs-subagent.mjs fallback
node .spike/verify-daily/run-daily.mjs plain,delegate   # 隔离 profile；真实 API 模拟日常对话（主多步 + 子代理委派）
node .spike/verify-daily/compare.mjs                    # 面板数字 vs 独立手算 30 项
node .spike/verify-daily/probe-degrade.mjs              # 降级豁免重判探针（无 API）
# 观察：
#   .spike/verify-prefs/{positive,fallback}.{diag,observer}.jsonl
#   .spike/verify-prefs-home/storages/cost_ledger/buckets/*.json
#   .spike/verify-daily/{daily.diag.jsonl,daily.host.log} 与 .spike/verify-daily-home/storages/cost_ledger/*
```

证据文件（均为本地未入库）：`.spike/verify-prefs/{positive,fallback}.{diag,observer}.jsonl` 与 `*.host.log`、`~/.dsh/profiles/desktop/cordis.patch.yml.preferences.bak-*`（迁移备份）、`.spike/verify-daily/` 与 `.spike/verify-daily-home/`、`.spike/panel-preview/`。
