---
status: Draft
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-17
review-by: 2026-12-31
---

# 06 · 运行手册

## 1. 指标与 SLA

成功指标的目标值只定义在 [01 §6 KPI](01-PRD.md#6-kpi)，本文件不再重复数字。这里只写**观测点**与**处置**。

| KPI | 观测点 | 数据来源 |
|---|---|---|
| KPI-1 账本覆盖率 | 会话 step 数 vs 账本行数（每日抽样） | 面板账本组 / `/ledger --json` 的自检计数 + 审计 |
| KPI-2 记账准确度 | 按账户与站点账单页人工离线抽检（非门禁） | `/ledger export` 导出后离线核对 |
| KPI-3 节省与质量 | 影子成本节省（按基准分组、样本阈值 30）、已标注会话通过率 | 面板「近 30 天」历史组 / `/ledger export` 离线统计 |
| KPI-4 切换稳定性 | 切换/失败/回切条数 | 审计 `switch*` |
| KPI-5 决策开销 | `decide()` 耗时与首 token | route 内部计时（仅 debug 日志） |
| KPI-6 刷新成功率 | 手动刷新成功/失败（观测项，非门禁） | `/ledger refresh` 输出与诊断 |

## 2. 告警阈值

| 条件 | 级别 | 动作 |
|---|---|---|
| 最新快照年龄 > P-02 | 提示 | 状态条 `stale`；自动重试一次刷新 |
| 连续 3 次刷新失败 | 警告 | 面板红点 + 错误码；不影响会话 |
| 日成本 ≥ 月预算 ÷ 当月天数 × 1.2 | 警告 | 面板提示（不自动改路由） |
| 人工抽检发现对账偏差 > KPI-2 | 人工处理 | 核对折扣系数与换算基准（不自动标账户状态、不改路由） |
| `pool/exhaustion-suspected` | 警告 | 提示校准该池余额 |

## 3. 故障处置

| 症状 | 先查 | 处置 |
|---|---|---|
| 面板数字不动 | 快照 `fetchedAt`；刷新错误码 | `/ledger refresh <账户>`；`describe()` 看凭据是否解析；确认主机在 `allowedHosts` |
| 状态条 `stale` | 最近一次刷新结果 | 接受旧价继续跑（`price` 标 `substituted`），或修好源后刷新 |
| 账本缺行 | `LEDGER_UNWRITABLE` 计数；单写者队列积压 | 检查磁盘；`/ledger backfill` 补齐（标 `backfill`） |
| 额度耗尽但池状态没变 | 审计中的 `quota-failure` 与路线冷却 | 池状态按到期日确定性判定（ADR-0013），`QUOTA` 直接触发该路线冷却 P-06 并走降级链，不再依赖手工校准余额 |
| 切换后质量下降 | 审计里的目标路线与时段 | `policy.lane: preferred` 临时锁定；回看该时段 `recommended` 配置 |
| 切换总被拒 | 诊断 `route-switch-denied` 的原因码 | `SWITCH_COOLDOWN`→距上次主动切换不足 P-21（迟滞），看诊断里的 `sinceLastSwitchMs`；确认不是 lane 在摆动后可调小 `policy.switchCooldownMinutes`；`REWARM_NOT_WORTH_IT`→重灌代价超过「单请求节省 × P-20 回收窗口」，看诊断里的 `reWarmCost` / `breakEvenRequests`，调大 `policy.switchHorizon` 或等缓存变小；`economicsUnavailable`→算不出经济性（多半缺价表），此时落到下一条；`ROUTE_SWITCH_SESSION_STARTED`→经济性算不出时的时间窗口退路（`policy.switchOnSteering` 可放开）；`ROUTE_SWITCH_PRECHECK`→目标窗口太小；`ROUTE_SWITCH_COMPACTION_FAILED`→该目标已冷却，换同供应商路线 |
| 每条请求都有 `provenance` | 快照缺缓存价/单位不明 | 看降级分类：`substituted`（旧快照降级）可接受；`unavailable` 且 `reason = PRICING_UNPRICED_USAGE` 说明该站缺缓存价，需补 `manual` 文件——**不要**用 `input` 价凑数，实测会高估 476% |
| `trustedCalls` 占比低于 95% | 账本大面积降级 | 按 `degraded` 的字段×来源计数定位；估算行不得当作账单 |
| 启动即只读 | 审计 `SEAM_MISSING` | 按 [03 §1](03-INTERFACE.md#1-宿主接缝注册表) 对照接缝名；必要时临时关插件 |
| 排障字段找不到 | 「诊断」组在面板底部折叠区（默认收起） | 展开「设置 → 成本账本」底部的「诊断 / Diagnostics」折叠区，或看 `~/.dsh/cost-ledger.diag.jsonl`（启动 `ready` 含 `summaryLines` / `panelContract` / `panelRows`）；字段包括模式、本地时间/时段、接缝/队列、价表/来源/过期、切换统计/最忙会话、上下文、账户与池；见 [03 §4](03-INTERFACE.md#4-命令与-ui-契约) |

## 4. 发布与回滚

- **发布**：M1 以 `policy.enabled: false` 安装（只读）；观察 KPI-1 与 KPI-5 一段时间后，M2 灰度只开 `execute` 角色的自动切换，再开 `design`。
- **改名迁移（cost-router → cost-ledger）**：升级前停 desktop，先 `node scripts/migrate-to-cost-ledger.mjs --dry-run` 预演，再去掉 `--dry-run` 执行。脚本把 `~/.dsh/storages/cost_router` 迁到 `cost_ledger`、迁移诊断日志、改写 profile 的 `cordis.patch.yml` / `package.json` / `pnpm-lock.yaml` 里的旧包名、id 与本地链接（不覆盖已存在目标，可重复运行）；重启后设置页应显示「成本账本」且旧账本行数不变。
- **偏好配置迁移（ADR-0018）**：`node scripts/migrate-to-preferences.mjs --dry-run` 先预演（打印显式 `candidates`/`preferences`/`baseline`/`policy`，校验编译前后 `normalizeRoutingConfig` 输出一致）；确认后停 desktop、去掉 `--dry-run` 执行；脚本先备份到 `cordis.patch.yml.preferences.bak-<时间戳>`，原地改写 profile patch（移除 `routes`，写入显式配置，无 YAML 锚点）。迁移后运行 `node scripts/check-profile-config.mjs desktop` 复核；脚本按宿主 `applyEntryPatches` 语义解析 effective entry（settings 写入会在 profile patch 末尾追加 `- id: cost-ledger` 覆盖行，整块替换 `config`，不要只看 `insert` 行）。
- **路由模式/锁定写入与回退**：面板首屏「路由策略」卡的「路由模式」自定义分段控件（替代原生 select，只用宿主主题令牌）经宿主 `configForms`/`settings.mutate` 写入 `policy.mode`；`locked` 时在同一张「候选 × 时段」表中点选行首单选写入 `policy.lock`（按角色）。保存即校验并热更新（`loader/volatile-update`，不重启插件），诊断写 `config-change`、审计写 `config-change` 条目，保存成功/失败提示在策略卡内即可看到（无需展开详细数据）；配置不可写或无 `configForms` 时只显示状态徽标与只读提示，无 `strategy` 时整张卡不渲染。恢复「自动」后锁定的 `policy.lock` 仍保留在配置中但不生效（可用「打开配置文件」清理）。若配置被宿主拒绝，保留上一份有效策略并检查诊断/宿主日志中的 `config-rejected`。新会话/新 spawn 子代理在 `agent/created`（仅 `source: startup`；`isSeeded` 的 fork 子代理跳过）首请求前按偏好初始化选路（诊断 `route-switch` 带 `trigger: "agent-created"`、`turn: 0`），并记录待切换目标以便首请求以 `MODEL_SWITCH_COMPACTION_FAILED` 失败时冷却该路线（宿主/用户自行改模型时清除该记录）；后续轮次由 `turn-stopping` 调整，`resume/clear/compact` 不在初始化时切换。降级（failover）豁免只在当前路线真的不可用时成立，当前路线可用时按主动切换过迟滞与经济性闸。主/子代理真机与模拟日常对话验证见 [证据](archive/evidence/M3-preference-configuration.md)。
- **通用模型目录与发布**：先 `node scripts/validate-model-catalog.mjs <models.yaml>` 校验目录；profile 的 `cost-ledger.catalogFile` 指向它后，`node scripts/check-profile-config.mjs <profile>` 会先按插件同样规则加载目录再校验路由。发布用 `node scripts/smoke-clean-install.mjs`（`npm pack` 两个包 → 临时 DSH_HOME 解包 → 解包入口零配置加载内置官方价与示例目录 → 检查无作者绝对路径）；`.github/workflows/release.yml` 在推送 `v*` tag 时生成 GitHub Release 与 tarball，配置 `NPM_TOKEN` 时发布 npm 两个包。
- **回滚**：关插件行 → 路由立即回到部署默认；账本、快照、审计保留，不丢数据。
- **半回滚**：保留 pricing/ledger，仅关 route：`policy.mode: off`（旧写法 `policy.enabled: false` 兼容）。
- **彻底回滚**：关插件 + 删除 `cost_ledger` domain（`/ledger export` 先导出）。

## 5. 备份与恢复

- **账本**：`/ledger export` 是唯一受支持的备份方式（含被引用快照）；存储损坏后可用 `/ledger backfill` 重建（来源为会话日志，见 [04 §7](04-DATA.md#7-回填backfill)），`role`/`lane` 按历史事件时刻与 `cwd` 现场推导，无法确定时标 `unknown`。
- **快照**：默认可从宿主目录与本地 `manual` 覆写重建，但账本引用的历史版本必须随账本一起导出。
- **会话元数据**：`SessionProfile` 丢失后自动回退到工作区/预设推断，不影响记账。

## 6. 演练清单（上线前各做一次）

1. 断网刷新 → 会话不中断、账本 `estimated`、指针 `stale`。
2. 把 `discountFactor` 改成 0 → 保存被拒绝。
3. 把某池 `periodEnd` 设为过去 → 该池 `expired`，覆盖路线走降级链。
4. 用 `QUOTA` 构造一次失败 → 该路线冷却 P-06、下一轮走降级链；池状态只由到期日决定，不因 `QUOTA` 改变。
5. 长会话跨供应商切换 → 观察是否触发 `MODEL_SWITCH_COMPACTION_FAILED` 并成功回切。
6. 卸载插件 → 下一轮回到部署默认，无残留定时器。

## 7. 宿主升级手册

宿主是 rc 线、变化快（安装版升级指南 15 个版本目录、145 条）。升级前按下列顺序走：

1. 读目标版本的 `docs/upgrade-guide/<version>/` 与 `README.md` 索引，先对照 [03 §7](03-INTERFACE.md#7-兼容与升级) 的「关注清单」。
2. 更新 `engines.dsh` 范围（只覆盖实际验证过的版本线）。
3. 跑接缝探测（R-9）：面板诊断折叠区（或 `/ledger --json` 的 `diagnostics` 分组）应显示全部 `required` 接缝正常；出现 `SEAM_MISSING` 就按 [03 §1](03-INTERFACE.md#1-宿主接缝注册表) 逐行对照锚点差异。
4. 复核 [03 §1](03-INTERFACE.md#1-宿主接缝注册表) 的「核对」日期：这次碰过的接缝更新日期，形状变了的改契约要点与锚点。
5. 复核 P-17 与宿主压缩默认余量是否仍对齐（`model-switch-compaction` 指南）。
6. 跑 [07](07-ACCEPTANCE.md) 的 M0 项与回滚演练，再决定灰度。

**升级后必须重测的 AC**：AC-FUNC-01（时段）、AC-FUNC-04（边界）、AC-FUNC-06（降级）、AC-DATA-01（记账）、AC-FUNC-10（接缝探测）、AC-FUNC-11（切换准入）。

## 验证清单

| 内容 | 验收 |
|---|---|
| KPI 观测与统计（切换、刷新） | AC-OPS-01、AC-OPS-02 |
| 决策开销观测 | AC-PERF-01 |
| 计费准确度与对账（人工抽检，非门禁） | AC-DATA-06（已移出 M2 门禁） |
| 历史复盘与样本阈值 | AC-DATA-14 |
| 回滚与卸载清理 | AC-OPS-03 |
| 通用模型目录校验与打包烟测 | `scripts/validate-model-catalog.mjs`、`scripts/smoke-clean-install.mjs` |
| 宿主升级与接缝探测 | AC-FUNC-10、AC-COMPAT-01 |
