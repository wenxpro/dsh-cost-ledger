# ADR-0015：统一偏好规则（含 `origin` 匹配）、`/ledger` 瘦身与结构化面板契约

> 状态：Accepted
> 日期：2026-12-16
> 决策人：项目所有者
> 影响范围：`R-2`、`R-3`、`R-5`、`R-10`、[03 §4](../03-INTERFACE.md#4-命令与-ui-契约)、[ADR-0010](0010-session-as-unit.md)、[ADR-0014](0014-preference-plans.md)

## 1. 背景

2026-12-15 的设计复盘指出三处需要收敛的点，项目所有者当日给出裁决：

- **两套路由模型并存**：旧的 `routes[role].preferred/recommended` + `policy.lane/fallback/enabled` 与新的 `candidates/preferences/policy.mode/lock/baseline` 各自演化，语义重叠（`lane` vs `mode`、`fallback` vs `order`、`enabled` vs `off`）。所有者：**「规则用新的」**。
- **子代理边界**：ADR-0010 写「子代理继承父路线，不单独解析」，但真机上插件一直按会话独立决策；且业务目标需要主代理与子代理使用不同模型。所有者：**「ADR-0010 子代理继承父路线 这个是错的 要改」**。
- **状态文本承担机器协议**：面板靠解析 `/ledger status` 的中英文文本取数，每改一次文案/符号都要两端同步正则与字典。所有者：**「不要 `/ledger status` 了，简化的 cost 就行，剩下到面板中查」**。
- **长期收益统计**（跨天汇总的基准血缘、行上是否记录当时基准等）：所有者明确**「长期收益统计要讨论」**，本 ADR 不改变账本统计口径，仅记录为后续讨论项。

## 2. 决策

### 2.1 单一规则模型：偏好规则是唯一解析路径

- 运行时只保留 `candidates + preferences[role].rules + policy.mode/lock + baseline` 一套模型与一个解析器（`domain/preferences.js` / `selectPreferenceRoute`）。
- 旧配置 `routes[role].preferred/recommended`、`policy.enabled`、`policy.lane`、`policy.fallback` **不再有第二套解析代码**：加载时由 `normalizeRoutingConfig()` 编译成等价偏好规则：
  - 谷段顺序：`preferred` → 其余降级槽（默认 `recommended`）；
  - 峰段顺序：`recommended` → 其余降级槽（默认 `preferred`）；
  - 默认规则以 `preferred` 开头（用于影子基准与未知时段兜底）；
  - `policy.lane: preferred|recommended` → `mode: locked` + 按角色映射的 `lock`；
  - `policy.enabled: false` → `mode: off`；
  - 旧 `preferred` 映射为按角色 `baseline`（显式 `baseline` 优先）；
  - 旧候选 id 优先取模型名（冲突时加 provider 前缀/序号），保证可读。
- 保存前校验保留旧槽位错误码（`validateQualityGate`），再校验编译产物自洽；配置被拒时仍落盘 `config-rejected`。
- `match` 在 `window` 之外新增受控条件 `origin ∈ {main, subagent}`，仍然拒绝通用 DSL。
- 账本继续冻结 `lane` 枚举：统一后 `lane` 一律按窗口记兼容槽位（`offPeak → preferred`、`peak → recommended`），实际候选由可选 `candidateId` 表示；旧行不改、不重算。

### 2.2 子代理独立路由（修订 ADR-0010）

- 每个会话（主代理或子代理）按自己的 `role + window + origin` 命中规则；**不继承父会话路线**，也不一律停切。
- `origin` 由 `session.header` 判定：`origin === 'subagent'` 或 `delegationDepth > 0` 为 `subagent`，否则 `main`；路由决策与账本归因共用同一判据。
- 配置示例：

```yaml
preferences:
  execute:
    qualityFloor: { attested: true }
    rules:
      - match: { origin: subagent }
        order: [glm-flash, hy4-flash]
      - match: { window: peak }
        order: [hy4-flash, ds-flash]
      - order: [ds-flash, hy4-flash]
```

- 角色仍按会话级 `cwd → workspaces → defaults` 解析，不按子代理自动判定角色（NG-8 不变）。

### 2.3 `/ledger` 只出摘要；面板取结构化 JSON

- 命令面：`/ledger [--locale zh|en]` 只输出简短摘要（今日金额/行数、谷峰行数、异常清单、指向「设置 → 成本账本」）；**移除 `/ledger status` 子命令**。`/ledger refresh`、`audit`、`export`、`backfill` 保留。
- `/ledger --json [--locale <id>]` 是**面板内部数据入口**（不面向日常使用）：返回 `buildPanelData()` 的结构化 JSON，契约 `dcl-panel/1`。面板只解析 JSON，不再解析人类可读文本；文案/版式调整不再牵动客户端正则。
- 面板跟随宿主当前语言（`--locale` 透传）；结构化数据返回数值 + 已本地化文本，客户端只负责渲染。
- 原 `/ledger status` 的详情（策略/时段/账本）随面板展示；**诊断组**（模式/本地时间/窗口/接缝/队列/价表/来源/过期/切换统计/上下文/账户池）迁到面板底部**折叠**区，异常仍置顶「要看的」。
- 启动诊断 `ready` 的 `statusLines` 改为 `summaryLines` + `panelContract` + `panelRows`（验证摘要命令与面板数据均可生成）。
- 校验脚本 `scripts/check-profile-config.mjs` 打印旧配置编译后的生效规则并做二次校验。

### 2.4 本 ADR 明确不做

- **不改长期收益统计口径**：不新增账本字段（如行级基准标识）、不改跨天汇总的 `baseline` 血缘；该话题另行讨论。
- 面板配置编辑 UI 当时不做（只读快照）；2026-12-17 起由 [ADR-0018](0018-preference-configuration.md) 提供 `policy.mode/lock` 写入（经宿主 `configForms` 热更新）。

## 3. 备选与否决

| 方案 | 否决理由 |
|---|---|
| 同时保留新旧两套选路分支（现状） | 语义重叠、测试/文档要维护两套行为；旧配置可编译就不需要第二套解析器 |
| 直接删除旧 `routes` 支持、强制用户改配置 | 真实 desktop 部署仍用旧槽位配置，升级即失效；编译兼容零迁移且运行时仍只有一套 |
| 子代理一律停切（回到继承） | 放弃「主/子选不同模型」的目标；真机已有子代理独立切换事实 |
| 保留 `/ledger status` 文本并继续加解析器 | 文案国际化/负号/标签变化反复牵动客户端解析；结构化 JSON 是直接解法 |

## 4. 后果

- 正面：选路/状态/面板只有一套规则模型；主/子代理可通过配置区分；命令极简、面板成为唯一详情入口；客户端不再依赖文本格式。
- 负面：旧配置编译后的候选 id 由模型名生成（可能显示为模型名）；诊断信息进入面板折叠区；`/ledger status` 的脚本化消费者需改用 `/ledger --json`；`lane` 不再反映旧锁定槽位（仅按窗口兼容记录，实际候选看 `candidateId`）。
- 迁移：旧槽位配置零改动可用；新配置推荐直接写 `candidates/preferences/policy.mode/baseline`；旧 `routes` 输入保留但建议迁移，待所有配置迁移后再评估移除（需另记 ADR）。

## 5. 复审触发

- 长期收益统计口径定稿（行级基准/跨天血缘）→ 另开 ADR；
- 出现 `window`/`origin` 之外的受控上下文需求；
- 所有部署配置迁到显式 `preferences` 后评估移除旧 `routes` 编译路径。

## 6. 实施记录

- 实际结果：已实现（2026-12-16）。
  - `domain/preferences.js`：`normalizeRoutingConfig`、`originOfSession`、`resolveRule` 的 `match.origin`、校验更新；
  - `domain/route.js`：删除旧槽位分支，统一走 `selectPreferenceRoute`；
  - `index.js`：加载后编译一次并全局使用；路由决策传入 `originOfSession(session)`；账本 `candidateId` 按实际路线匹配；
  - `plugin/commands.js`：移除 `renderStatus`/`STATUS_CONTRACT`；新增 `PANEL_CONTRACT='dcl-panel/1'` 与 `buildPanelData`；`/ledger` 摘要、`/ledger --json`、移除 `status` 子命令；
  - `cost-ledger-client`：只解析 JSON 渲染，诊断折叠，文案更新为 `/ledger`；
  - 文档：ADR-0010 修订、ADR-0014 修订、README/RUNBOOK/03/04/GLOSSARY 同步。
- 证据：[M2-preferences-unified-panel](../archive/evidence/M2-preferences-unified-panel.md)。
- 与原估算的偏差：面板诊断组从「只在 status 原文」改为「面板折叠区」，因为 status 原文已取消。
- 未关闭后续项：长期收益统计讨论；真实 desktop profile 是否迁移为显式 `preferences` 配置（当前由编译路径兼容并已校验）。
