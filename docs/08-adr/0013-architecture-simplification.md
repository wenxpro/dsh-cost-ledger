# ADR-0013：架构收敛——保前缀缓存、合并存储、默认本地价表、去人工负担

> 状态：Accepted
> 日期：2026-12-02
> 决策人：项目所有者
> 影响范围：`01-PRD`、`02-ARCHITECTURE`、`03-INTERFACE`、`04-DATA`、`06-RUNBOOK`、`07-ACCEPTANCE`、`PARAMS`、`GLOSSARY`、ADR-0001/0003/0005/0006/0009

## 1. 背景

架构评审暴露出原设计（2026-11-30 基线）与真实运行场景之间的五个结构性错配：

1. **体量错配**：目标是单机个人使用（实测多天累积 752 行、$7.24），但设计了 5 个上下文、5 个 storage domain、10 种内部事件、小时 Rollup 与封存维护、6 状态池状态机。
2. **缓存经济漏洞**：真实会话的前缀缓存命中率高达 99%（单次请求 416K 输入中 415.7K 为 `cacheRead`），而 `input` 价通常是 `cacheRead` 价的 10–50 倍。原 R-4 在 200K–400K 长会话中途按时段/池状态切换模型，会打碎前缀缓存，一次重新 prefill 亏掉的钱远超后续单价差。
3. **人工维护过重**：原设计依赖日常手工执行四件事（`/ledger label`、`/ledger outcome`、`/ledger calibrate`、维护 `covers[]`），个人工具一旦中断录入，R-3 的 `draining`/`exhausted` 与 KPI-3 的通过率统计会整体失效。
4. **定价源倒置**：优先建设多站联网抓取适配器框架（R-7），但宿主本地目录（`pi-ai` / `commandcode`）已经自带价目表，且目标站点尚未确认存在稳定可编程定价接口。
5. **内部耦合与易失状态**：单进程插件强拆 5 个上下文导致 `route ↔ billing`、`ledger ↔ billing` 隐性双向依赖；`RouteContext` 仅存内存导致宿主重启或首轮记账时 `role`/`lane` 落为 `unknown` 且不可修正。

## 2. 决策（六项收敛）

### 2.1 长会话保护前缀缓存（修订 ADR-0001 / R-4 / R-11）

- **时段与池到期切换**：默认作用于**新会话**，或当前上下文 `< P-19`（`cachePrefixProtectTokens`）的短会话。
- **长会话（上下文 `≥ P-19`）**：中途**禁止**因时段变化或池到期主动切换（审计 `ROUTE_SWITCH_PREFIX_PROTECTED`），**仅允许在故障降级（R-5：`QUOTA`/下线/连续错误）时切换**。

### 2.2 合并上下文与存储（修订 ADR-0009 / 02 / 04）

- **模块收敛为 2 个核心模块 + 1 个薄壳**：
  - `ledger`（定价解析 + 记账 + 审计）
  - `router`（时段/角色/池状态/降级策略 + 内存冷却）
  - `surface`（`/ledger` 命令 + 配置表单）
- 依赖严格单向无环：`router → ledger`（只读快照与追加审计）、`surface → router / ledger`。去掉 10 种内部事件总线，单进程内直接函数调用。
- **存储从 5 个 domain 合并为 1 个 domain**：`cost_ledger`（`layout: 'per-record'`），包含 4 张表：`buckets`（UTC 小时桶）、`snapshots`（快照与指针）、`sessions`（持久化会话元数据）、`audit`（按月桶）。
- **砍掉 `HourlyRollup` 表、定时封存作业与 `ReconcileBatch` 表**（标 `Deferred`）：个人单机数据量下，查询时直接读小时桶在内存按需聚合；对账用导出文件离线核对。

### 2.3 定价源默认读宿主目录 + 本地覆写（修订 ADR-0005 / R-7）

- 默认定价源改为 **`host-catalog`**（直接读宿主内置模型目录）叠加 **`manual`**（本地覆写文件，用于自定义折扣或宿主未收录模型），**零网络依赖即可跑通 M1**。
- 原联网抓取适配器（`newapi` / `openrouter` / `json`）降级为**可选扩展**，不再阻塞 M1；启用时仍受原有网络边界约束（白名单、https、不跨主机重定向、P-12/P-13/P-14）。

### 2.4 砍掉池余额估算扣减，池状态收敛为 4 个确定性状态（修订 ADR-0003 / R-3）

- 池状态只保留 **`active` / `expiring` / `expired` / `disabled`**，全部由配置与时钟确定性判定（`periodEnd` 与 P-05）。
- **砍掉 `draining` 与 `exhausted`**、`PoolBalance` 余额扣减、`/ledger calibrate` 命令以及参数 `P-04`（标 `Deprecated`）。额度耗尽完全由运行期 `QUOTA` 冷却（R-5、P-06）兜底。

### 2.5 角色默认自动推断，去掉人工打分闭环（修订 ADR-0006 / R-10 / KPI-3）

- 角色默认按**工作区目录（`workspaces[].match`）与宿主预设**自动推断，`/ledger label` 仅作临时覆写。
- 去掉要求日常手工执行 `/ledger outcome` 的 `SessionOutcome` 实体与「≥ 30 个已标注会话通过率」门槛（标 `Deferred`）；KPI-3 改为**影子成本节省 + 质量回退代理信号（人工锁定 `preferred` 切回次数与异常失败率）**。

### 2.6 解耦易失内存 `RouteContext`（修订 02 §4 / §6.3）

- 取消内存 `RouteContext`。会话的 `role`、`lane` 与临时覆写持久化在 `cost_ledger.sessions` 表；未命中持久化记录时，记账侧按事件时刻 `event.time` 与 `session.header.cwd` 现场确定性推导（`R-1` + `R-10`），宿主重启后继续老会话不再产生 `unknown`。

## 3. 后果

- **正面**：消除长会话切换打碎缓存的负收益；消除上下文双向依赖与重启 `unknown` 漏洞；M1 不再被 Q-4（外部定价接口）与人工校准阻塞，可直接跑通最小闭环；存储与维护成本大幅下降。
- **负面**：无法根据订阅池剩余百分比提前 `draining` 省着用（只能靠到期日与 `QUOTA` 冷却）；无法自动抓取外部站点动态改价（需手动更新覆写或按需启用适配器）；放弃了「手工打分 A/B」的质量统计。
- **对既有代码的影响**：`pricing/engine.js`、`pricing/select.js`、`ledger/settle.js`、`ledger/capabilities.js`、`plugin/mapping.js`、`plugin/queue.js` 全部保留；`domain/specs.js` 需合并为单 domain；`ledger/seal.js` 降为可选/Deferred。

## 4. 复审触发

- 单机账本行数超过 10 万或查询聚合耗时 > 200ms → 重启 `HourlyRollup`；
- 目标站点提供稳定的可编程余额与定价接口 → 重启自动余额判定与联网适配器默认启用；
- 出现需要对比两套路线主观质量的长期实验 → 重启 `SessionOutcome`。

## 5. 实施记录

- 实际结果：**文档与代码均已落地**（2026-12-02）。6 项收敛全部写入文档，代码侧完成：domain 合并为单 `cost_ledger`、`PoolState` 收敛为 4 状态、`settle()` 在 USD 下补 `asUsdMicro`、`toLedgerEntry()` 透传 `provenance` 且 `localDate` 按 `windows.tz` 计算、队列加 `maxPending` 上限与幂等 `close()`、dispose 改用 `close()` 清定时器。
- 证据：[M1-architecture-simplification](../archive/evidence/M1-architecture-simplification.md)；200 项测试全绿；`precommit.sh --clean` 通过；端到端 19 行 → 5 桶合计 3 339 073 微不变。
- 与原估算的偏差：—
- 未关闭后续项：`/ledger status` 命令、价表加载（`host-catalog` + `manual`）、接缝探测（M1 剩余工作包）。
