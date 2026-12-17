# 架构收敛的实测依据

**采集日期**：2026-12-02
**对应决策**：[ADR-0013](../../08-adr/0013-architecture-simplification.md)
**触发**：项目整体架构设计评审（架构/安全/运维/开发/QA 多角色）

## 1. 体量与规模错配

| 项 | 实测值 |
|---|---|
| 真实账本行数（多天累积） | 752 行 |
| 真实累计成本 | $7.238488 |
| 原始设计上下文数 | 5 个 + 共享内核 |
| 原始设计 storage domain | 5 个 |
| 原始设计内部事件 | 10 种 |

单机个人场景下，一年不到 30 万行、几十 MB。原设计的小时 Rollup、定时封存、
`ReconcileBatch`、5 个 domain 是为「写放大」准备的，而该规模并不存在。

## 2. 前缀缓存经济性（最关键的漏洞）

实测当前会话的真实 usage：

```
inputTokens   = 416,022
cacheReadTokens = 415,744   （99.94% 是缓存命中）
```

而单价关系（同一模型内）：

| 模型 | input 单价 | cacheRead 单价 | 倍数 |
|---|---|---|---|
| `claude-haiku-5-5` | 0.1 | 0.01 | **10×** |
| `claude-sonnet-5-5` | 2 | 0.1 | **20×** |
| `deepseek-v4.1-flash` | 0.15 | 0.003 | **50×** |
| `deepseek-flash` | 0.3 | 0.006 | **50×** |

**推算**：一个 400K 上下文的会话若中途切到另一模型，该 400K 前缀全部失去缓存，
下一轮要按 `input` 价（贵 10–50 倍）重新 prefill。以 Gemini 的 3/0.15 为例，
单次重灌的差额可达 `400000 × (3 − 0.15) / 1e6 ≈ $1.14`——远超按时段切换
一整个会话可能省下的金额。

因此 ADR-0013 引入 P-19（`cachePrefixProtectTokens`，默认值见 [PARAMS](../../PARAMS.md)）：
上下文超过该阈值时**禁止主动切换**，只允许 `QUOTA`/下线等故障降级。

## 3. 人工维护负担

原设计要求用户日常执行四件事，其中三件是记账正确性的前提：

| 手工操作 | 中断后果 |
|---|---|
| `/cost calibrate` 校准池余额 | R-3 的 `exhausted`/`draining` 永不触发 |
| `/cost label` 标会话角色 | 路由输入缺失，只能回退默认角色 |
| `/cost outcome` 标会话结果 | KPI-3 永远凑不够 30 个样本 |

个人工具一旦依赖高频人工录入，通常一周内停止。ADR-0013 因此：
角色默认自动推断、砍掉余额扣减与手工打分。

## 4. 定价源倒置

宿主已自带完整模型价目表：

- `@earendil-works/pi-ai` 目录：1358 个模型 id、30+ 家 provider；
- Command Code 内置目录：84 个模型 id。

原设计却优先建设多站联网适配器（白名单/ETag/退避/单飞），且 Q-4（真实站点定价
接口）尚未验证。ADR-0013 改为默认 `host-catalog` + `manual` 覆写，联网降为可选。

## 5. 易失内存的记账缺口

原设计 `RouteContext` 仅存内存、随 fiber 卸载，而 `ledger` 靠读它给账本行
盖 `role`/`lane`/`poolState` 章。宿主重启后继续老会话、或新会话首轮尚未触发
轮次边界时，这些字段只能落 `unknown`，且按「写入时定稿」不可修正。

ADR-0013 改为：`SessionProfile` 持久化到 `cost_router.sessions`，
缺失时由 `event.time` + `session.header.cwd` 现场确定性推导。

## 6. 收敛后的形态

```
ledger   定价快照 · 计价引擎 · 账本小时桶 · 会话元数据 · 审计
router   时段/池状态/角色 → 槽位 → 准入（含 P-19）→ select / 降级
surface  /cost 命令 · 设置卡
kernel   R-1 / R-6a / R-10 纯函数
```

- 依赖严格单向无环，去内部事件总线；
- 存储单 domain `cost_router`（4 表：`buckets` / `snapshots` / `sessions` / `audit`）；
- 代码上，`engine.js` / `select.js` / `settle.js` / `capabilities.js` / `mapping.js` /
  `queue.js` 全部保留，仅 `specs.js` 需合并 domain、`seal.js` 降为可选。

## 7. 代码对齐（2026-12-02 完成）

| 改动 | 位置 |
|---|---|
| 5 domain → 单 `cost_router`（`buckets`/`snapshots`/`sessions`/`audit`），`ledgerDomain` 保留为别名 | `src/domain/specs.js`、`domain/index.js` |
| `PoolState` 收敛为 4 状态 | `src/domain/specs.js` |
| `settle()` 在 `unit === 'usd'` 时写 `asUsdMicro`（修复 `crossPoolTotal` 恒 false） | `src/ledger/settle.js` |
| `toLedgerEntry()` 透传 `provenance`；`localDate` 按 `timeZone` 计算（新增 `localDateOf`） | `src/ledger/write.js` |
| 队列加 `maxPending` 上限与 `onOverflow`；`close()` 幂等并清定时器 | `src/plugin/queue.js` |
| dispose 改用 `queue.close()`（卸载后无残留定时器，AC-OPS-03） | `src/index.js` |

测试从 186 增至 200 项（新增 14 项锁死上述修复）。

## 8. 未验证部分

- Q-4（可选联网源）与 Q-6（跨窗口切换失败位置）仍未实测；
- 真实账单对账（KPI-2）依然没有样本。
