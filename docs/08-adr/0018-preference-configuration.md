# ADR-0018：路由配置化与主/子代理偏好验证

> 状态：Accepted
> 日期：2026-12-17
> 决策人：项目所有者
> 影响范围：`03-INTERFACE` 配置表单与面板、`06-RUNBOOK` 配置迁移与验证、`07-ACCEPTANCE`（拟议验收）、`02-ARCHITECTURE` 单一路径说明

## 1. 背景

- **规则模型已统一**：运行时只有 `candidates + preferences[role].rules + policy.mode/lock + baseline` 一条解析路径（[ADR-0014](0014-preference-plans.md)、[ADR-0015](0015-unified-preferences-panel.md)）；旧槽位 `routes.preferred/recommended` 与 `policy.enabled/lane` 只在加载时编译为等价偏好规则。
- **面板目前只读**：设置页「成本账本」是 `settings.section` 自定义只读快照，用户无法在面板里切换 `auto / locked / off` 或修改偏好；真实 desktop profile 仍写旧槽位配置，经编译等价生效。
- **配置写入路径尚未核实**：[03 §1](../03-INTERFACE.md#1-宿主接缝注册表) 登记了宿主「插件 Config live 字段」接缝（可声明 live、宿主渲染编辑器、保存即生效），但本插件使用自定义面板，尚未在本插件上验证该表单的渲染位置、保存落点、热更新行为以及与 `settings.section` 的共存方式。**不能假设插件有独立写配置 API，也不能把插件自存配置当作第二事实源。**
- **主/子代理路由有单测基础**：`preferences.test.js` 已用假 `agent.model.select()` 验证过「主代理/子代理各自按 `origin` 命中不同规则、子代理不继承父路线」的接线，并验证账本归因字段；缺的是真实 desktop 端到端验证与账本核对。
- **旧槽位与显式偏好不能混改**：配置了 `preferences[role]` 的角色忽略同名 `routes[role]`，但 `preferences` 与旧 `policy.lane` 同时存在会被校验拒绝（`policy.mode:required`）。配置化前必须先做显式 `preferences` 迁移。

## 2. 决策（拟议）

### 2.1 单一事实源仍是宿主 profile 配置

- 路由配置的唯一事实源是宿主 profile 配置（`cordis.patch.yml` / 宿主公开的配置表单）；**不新增插件自存 preferences 覆盖层**。
- 插件的 `cost_ledger` domain 只保存账本、审计、会话元数据等运行数据，不保存路由策略配置。

### 2.2 先验证宿主配置写入接缝，再决定写入 UI

- 下一轮先做一个最小探针，确认宿主 live Config 表单能否为 `@local/dsh-cost-ledger` 渲染、保存后落到哪里、是否保存即热更新、是否与 `settings.section` 自定义面板冲突或可共存。
- 在结论出来前，面板保持只读，不把写操作伪装成可用。
- 若接缝可用：优先复用宿主表单/保存通道；若不可用：保持只读面板，通过宿主的「打开配置文件」入口 + 只读生效策略说明让用户手动修改，不以脚本或插件存储绕过宿主。

### 2.3 先做只读「生效策略」解释

- 面板先展示只读策略矩阵：`角色 × 峰/谷/默认 × 主代理/子代理`，每个格子显示命中的规则、候选顺序、基准与配置来源（显式 `preferences` 还是旧槽位编译）。
- 数据来自与真实选路相同的 `normalizeRoutingConfig` / `resolveRule` 解析结果（复用 `strategy.roles/head`），不另写一套展示逻辑，确保「看到的规则」=「执行时的规则」。

### 2.4 显式 preferences 迁移

- 用一次性迁移脚本生成与旧槽位等价的显式 `preferences`（含 `policy.mode`、`candidates`、`baseline`），先做 dry-run 与等价 diff：编译前后策略矩阵/生效规则/配置校验一致，再应用到 desktop profile。
- 不手抄配置；旧槽位兼容读取路径保留给旧配置，不新增旧字段写法。

### 2.5 最小写入范围（须先通过 2.2）

- 若宿主写入接缝确认可用，第一阶段只开放：`policy.mode`（`auto / locked / off`）与 `policy.lock`（单个 candidate id 或按角色映射）。
- 保存前复用 `validateQualityGate` + `validatePreferenceConfig`；拒绝非法配置且保留上一份有效配置。
- 保存成功写 `config-change` 审计，提示「下一轮/下一次会话生效」；不做完整规则 DSL 编辑器、不自动生成 `recommended` 建议。
- 完整偏好编辑（候选排序、`match.window/origin` 规则矩阵）留到阶段 2；优先用矩阵点击而非自由文本。

### 2.6 主/子代理偏好真实 desktop 验证

单测/接线测试保留为门禁；另做一次真实 desktop 端到端验证（隔离测试 profile 或临时低成本配置，不纳入每次 precommit）：

1. 配置 `execute` 下主代理首选候选 A、子代理首选候选 B（不同路线，使用便宜模型与极短提示词）；
2. 由主会话真实触发一个子代理会话；
3. 核对诊断日志：主会话与子会话的 `route-switch` 分别指向 A / B，session id 不同；
4. 核对账本行：子代理行带 `origin: 'subagent'`、`delegationDepth > 0`、`parentSession`、`candidateId`；`costByAgent` 主/子分账可区分；
5. 反例：子代理未命中专属规则时回退默认规则，不继承主代理路线；
6. 面板首屏「路由策略」卡显示的规则/候选顺序与 diag/ledger 一致；
7. 结果归档到 `docs/archive/evidence/`；若与单测不符，修接线/文档后再宣称支持。

## 3. 备选方案

| 方案 | 为什么不做 |
|---|---|
| 直接做完整偏好规则编辑器 | 宿主写入路径未核实；自由规则编辑误配风险高；先让用户安全控制 `mode/lock` 更划算 |
| 插件自存 preferences 覆盖 profile 配置 | 形成两套事实源，校验、迁移、回滚与排障复杂；违背单一解析/单一事实源 |
| 保持完全只读、不配置化 | 用户无法在面板安全关闭/锁定路由；但只读阶段先做生效矩阵与迁移 |
| 直接脚本手改 profile YAML | 无等价 diff 与校验闭环，改错会静默改变路由；必须先 dry-run 对比 |

## 4. 后果

- **正面**：配置仍只有一份事实源；先解释再写入；主/子代理能力有真实环境证据；迁移可 dry-run、可回滚。
- **风险/边界**：若宿主 live Config 写入接缝不可用或不稳定，则本轮只能交付只读矩阵、迁移脚本与真机验证，配置写入延后；旧槽位兼容代码保留。
- **复审触发**：宿主配置表单/保存接缝升级；真实 desktop profile 出现 `preferences` 与旧槽位冲突；真实子代理 header 的 `origin/delegationDepth` 变化；用户开始要求完整规则编辑。

## 5. 实施记录（2026-12-17）

- **宿主 live Config 接缝已核实并接入**：`policy.mode`/`policy.lock` 声明为 schemastery `.volatile()` 字段；`Config['~standard'].validate` 追加 `routingConfigErrors`（`validatePreferenceConfig` + 旧槽位质量门），宿主写盘前即可拒绝 `policy.lock:missing` / `unknown-candidate` / 非法 mode / `policy.mode:required`。`apply` 支持宿主预校验的 Volatile 配置与原始配置两条入口；`loader/volatile-update` 只替换归一化策略（不重启），非法热更新保留旧策略并写 `config-rejected` 诊断，成功变化写 `config-change` 审计。真实 desktop 验证时宿主把 settings 写入以顶层覆盖行追加到 profile patch（`applyEntryPatches` 整块替换 `config` 语义），`check-profile-config.mjs` / `migrate-to-preferences.mjs` 已按 effective entry 解析。
- **客户端接入**：`cost-ledger-client` 通过 `scope.get('configForms').get('cost-ledger')` 读取/订阅/写入配置（带 revision 的 `mutate`），无配置表单时降级只读；`settings.section` 自定义面板与宿主配置表单可共存。
- **只读生效策略矩阵**：`buildPanelData` 的 `strategy` 新增 `configSource`（`preferences|legacy|mixed|none`）、`candidates`、`candidatePrices`（只增可选：候选目录里每条路线的基础档单价，按候选 id 索引；只认无 `promptTokensAtLeast` 的基础档，只有高档规则时不写价，缺价写 null 不写 0）与每角色 `matrix`（谷段/峰段/默认 × 主代理/子代理，直接调用运行时 `resolveRule`）；面板首屏「路由策略」卡用来源、基准与矩阵渲染状态行和候选 × 时段表。
- **显式 `preferences` 迁移**：新增 `scripts/migrate-to-preferences.mjs`（dry-run、编译前后 `normalizeRoutingConfig` deepStrictEqual、校验、备份、无 YAML 锚点）；已应用到 desktop profile 并复核 `check-profile-config.mjs desktop` 通过、账本 509 行不变。
- **主/子代理真机验证与首请求修复**（见证据 [M3-preference-configuration](../archive/evidence/M3-preference-configuration.md)）：隔离 headless profile 真实 API 跑通正例（主→A、子→B）与反例（子无专属规则→默认 B、不沿用主规则 A）。首轮实测发现只在 `turn-stopping` 切换会让单轮子代理的唯一请求继承父当前路线；随后接入宿主 `agent/created` 串行事件（仅 `source === 'startup'`），在排队输入释放前用同一 `selectRoute` 做初始化选路，复用 `reasoningEffort` 映射，异常只记日志/诊断不阻断会话创建；`resume/clear/compact` 与后续轮次仍走 `turn-stopping`（ADR-0001 修订）。修复后正/反例的首个 `request/header` 即为主 A / 子 B，账本行 `candidateId` 为 `ds-flash` / `hy4-flash`、`routeSource: plugin`，子代理行带 `origin: subagent` / `parentSession` / `delegationDepth: 1`，`costByAgent` 主/子分账可区分；`agent-created.test.js` 9 项覆盖初始化选路、origin 命中、反例、非 startup 跳过、isSeeded 跳过、首请求失败冷却、关闭/未知角色、异常不抛与 effort 映射。
- **最小写入 UI（最终形态）**：首屏独立「路由策略」卡包含状态行（`strategy.head`）、配置来源、模式分段控件（自定义 `role="radiogroup"`，支持方向键/Home/End；只在首屏这一处）、保存/只读提示与一张**候选 × 时段**表——行是候选（规则在用的在前、目录其余在后，当前锁定值不在其中会补入；基准标在对应行），列是谷段/峰段/默认，格子直接写「优先 / 备选 / —」而不用箭头，单价进 `title`、只有选中项单独显示一行，主/子规则不同时按主代理展示并给提示；`locked` 且表单可写时行首为单选（点选按角色写 `policy.lock`），auto/off 下只读。写入路径不变：只经宿主 `configForms.mutate(ops, revision)` 写 `policy.mode` / `policy.lock`，写前宿主按完整 Config 校验、成功即热更新并写 `config-change` 诊断/审计；保存成功提示「已保存，下一轮/新会话生效」、失败提示「保存失败，配置未生效」在策略卡内可见（无需展开详细数据）；配置不可写或无 `configForms` 时只显示状态徽标与只读提示，无 `strategy` 时整张卡不渲染。样式只用宿主主题令牌、`color-mix` 与既有阴影/圆角变量，不使用原生 `select` 与任何渐变，含 `prefers-reduced-motion` 降级。真实 desktop 验证了 auto→off→locked→改锁→auto、profile 覆盖行落盘、诊断 `config-change`、审计与重启持久化。
- **首屏层级与近 30 天卡（2026-12-17）**：把主/子代理分账与毛节省/重灌代价/净节省提到首屏（此前有 `history` 时算了但不渲染）；首屏依次为今日收益卡（主数字=今日金额）→ 主/子代理分账 →「路由策略」卡 → 近 30 天卡（总额 + delta + 并入的趋势图，不再单独成卡）。近 30 天已知基准 delta 是实际减基准的**毛额**，卡内标注「未扣重灌」以免与首屏净节省打架；「详细数据」只保留近 30 天明细、概览、时段、账本，不再有策略区；早期迭代里的「摘要卡/今日收益卡底部当前策略快捷栏 + 查看规则入口 + 详细数据策略区」已移除。`dcl-panel/2` 数据契约未变（`today`/`savings`/`agents` 本就在载荷里；`strategy.candidatePrices` 只增可选），改的是 `client.js` 的 `StatusBody` 层级与 `render-shape.test.mjs` 断言；`timeline.trendTitle` 与 `.dcl-tl-sum-foot`/`.dcl-trend-visible`/`.dcl-strategy-now` 随之移除。`intro` 中英文案改为用途说明（zh「按时段与主/子代理偏好选模型，并记录可回溯的成本账本。」/ en `Picks models by time window and main/subagent preference, and keeps a traceable cost ledger.`），不再描述布局或指路。
- **降级豁免重判与切换失败目标（2026-12-17）**：`route.js` 新增 `routeUsable`（与选路 `usable()` 同判据：白名单/冷却/池）；执行侧对 `failover` 用 `agent.model.current()` 重判，当前路线仍可用时改判 `proactive` 并重新过迟滞与经济性闸（`route-switch` 的 `switchKind` 与 `route-switch-denied` 的 reason 均按重判后的 kind），只有当前路线真的不可用才享受降级豁免。`agent/created` 对 `session.header.isSeeded === true` 的 fork 子代理跳过（已有继承前缀缓存，留给 `turn-stopping` 按经济性决定），并在初始化 `select()` 前把目标记入 `lastAttemptedRoute`，使首请求的 `MODEL_SWITCH_COMPACTION_FAILED` 能冷却目标路线；宿主/用户自己选择模型（非插件挂号的 `model/selection`）时清除该会话的 `lastAttemptedRoute`，避免误冷却无关旧路线。`handleSwitchFailure` 在目标路线未知时审计写「目标路线未知，未冷却」而非声称已冷却。
- 完整证据及复现：`docs/archive/evidence/M3-preference-configuration.md`。
