# M1 domain 版本兼容

**采集日期**：2026-12-02
**宿主版本**：`@deepseek-ai/dsh-storage-domain`（`dsh 0.2.2-rc.5` 配套）
**对应验收**：AC-COMPAT-01（R-9 接缝探测与降级）
**复现**：`node --test packages/cost-router/test/compat.test.js`

## 1. 责任划分：为什么这里只能测契约

AC-COMPAT-01 判据：「已登记的旧 domain 版本可读且不被重写；更高版本被拒绝」，
证据类型是「集成测试」。

**版本校验完全由宿主执行**，不在本仓库：

| 行为 | 执行方 | 代码位置 |
|---|---|---|
| 拒绝 `version` 为负 / 非整数 | 宿主 `defineDomain` | `dsh-storage-domain/lib/index.js:63` |
| 拒绝 `compatibleVersions` 中的项 ≥ `version` | 宿主 `defineDomain` | `:64` |
| 按 `version` + `compatibleVersions` 决定能否打开 | 宿主 `DomainFacility` | `:388` 起 |
| 拒绝更高版本、不猜测字段 | 宿主 storage backend | 见 `subsystems/storage.md` |

本仓库的责任只有两条：

1. **声明正确**：`version` 与 `compatibleVersions` 符合宿主规则；
2. **新字段一律可选**：旧数据能被当前 schema 解析。

真正的「打开旧版本 domain」需要真实的 storage backend，属插件骨架阶段。
因此本次只做到**契约层**，验收状态标「待」，不标通过。

## 2. 实测：五个 domain 的声明

```
cost_router_pricing      version=1  tables=[snapshots, pointers]        per-record
cost_router_ledger       version=1  tables=[buckets, rollups, reconcile] per-record
cost_router_billing      version=1  tables=[balances]                    single
cost_router_labels       version=1  tables=[profiles, outcomes]          per-record
cost_router_audit        version=1  tables=[entries]                     per-record
```

`descriptorOf()` 输出与此一致，且**不带 `compatibleVersions`**（v1 没有更低版本可兼容）。

## 3. 宿主规则的实测边界

用 `defineDomain` 直接验证宿主行为，避免以后误判责任：

| 输入 | 结果 |
|---|---|
| `version: -1` | 抛错 `version must be a non-negative integer` |
| `version: 2, compatibleVersions: [2]` | 抛错 `must be ... below version` |
| `version: 2, compatibleVersions: [1]` | **接受**，`descriptorOf` 带上 `[1]` |
| 表名 `bad-name` | 抛错 `table name 'bad-name'` |

**易错点**：`compatibleVersions` 里不能写当前版本号——它表示「我能读的**更旧**版本」，
不是「我兼容自己」。

## 4. 「旧版本可读」的实质：字段只增不改

`schema v1` 至今加过的字段，全部是 optional：

| 字段 | 加入时机 | 可省略 |
|---|---|---|
| `usage.tokens.cacheRead` / `.cacheWrite` | M1 前 | ✓ |
| `usage.tokens.imageOutput` | 本次调研后 | ✓ |
| `provenance` | M1 设计 | ✓ |
| `pricing.ruleId` / `.rates` / `.modifiers` / `.effective` | M1 设计 | ✓（`PriceApplication` 内部） |

最小行（只有 `sessionId/seq/ts/localDate/role/lane/route/usage/cost/source`）能被当前
schema 解析——这是「旧数据可读」的具体形态。

## 5. provider 是个例外：破坏性变更走 formatVersion

`PriceSnapshot.provider` 是**必填**（ADR-0012 §8）。加它时**没有**升 domain version，
而是靠快照自己的 `formatVersion` 处理：

- `formatVersion: 1` 的快照不含 `provider`，当前 schema **直接拒绝**；
- 旧快照走**降级转换**：读时补 `provider = accountId`、把 `formatVersion` 置 2，
  再交给 schema；结果标 `provenance.pricing = { from: 'substituted',
  substitute: 'legacy-snapshot', bias: 'unknown' }`，`crossPoolTotal` 关闭。

**容易误读的地方**：04 §6 写「旧快照不迁移，只降级可读」，不等于「旧快照能直接过
schema」。降级转换必须发生在解析**之前**。测试里锁死了「`formatVersion` 仍是字面量 2」，
防止有人为了「让旧数据通过」而放宽它——那样 `bias: 'unknown'` 的标注就丢了一条触发路径。

## 6. 「不被重写」怎么保证

判据里的「旧版本不被重写」指的是：读到 v1 数据后**不要立刻回写成 v2**。

宿主的约定（`dsh-storage-domain` README:148）：

> `compatibleVersions` 允许当前解码器读取旧数据；消费方在**重写选定记录时**
> 转换其值。当前版本戳下仍可能包含历史行。

即：**读不转换，写才转换**。我们这边对应的约束是
[ADR-0012 §8](../../08-adr/0012-pricing-rule-shape.md#8-价的作用域加入-provider2026-12-01)
的「旧快照不迁移」——不写迁移函数，只在读取路径上做值级降级。

## 7. 结论与未完成部分

**契约层已成立**：五个 domain 的声明正确、字段只增可选、宿主的拒绝规则已实测。

**未完成（所以 AC-COMPAT-01 仍为「待」）**：

- 没有真实 storage backend，无法验证「打开 v1 domain 后读到旧行」；
- 没有迁移函数（按设计不需要），但「写时才转换」的路径也未实现；
- 「更高版本被拒绝」只验证了 `defineDomain` 的静态规则，
  没验证 `DomainFacility` 遇到 `version > 当前` 时的运行时行为。
