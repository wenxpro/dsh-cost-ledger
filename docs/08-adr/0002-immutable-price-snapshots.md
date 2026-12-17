# ADR-0002：价格快照不可变，易变状态放独立指针，账本引用 snapshotRef

> 状态：Accepted
> 日期：2026-11-30
> 决策人：项目所有者
> 影响范围：pricing 数据格式、`R-6`、`R-7`、AC-DATA-02/AC-FUNC-08、M1

## 1. 背景

价格会变（倍率调整、活动折扣、缓存价口径），而「这个月为什么贵了」必须能回答。若账本只存 token、查询时按当前价计算，历史曲线会随价格变动而跳变。上一版设计还把 `stale` 字段塞进快照对象——给「不可变」对象加易变字段，等于自相矛盾。

## 2. 备选

| 方案 | 优点 | 代价 | 否决理由 |
|---|---|---|---|
| A 查询时用当前价计算 | 存储最省 | 历史不可复现，改价即改写过去 | 与 KPI-3 冲突 |
| B 不可变快照 + 独立指针 + 账本引用 | 历史可复现、可对账、易变状态有明确归属 | 需要保留策略与版本索引 | — |
| C 账本里只存价、不存引用 | 简单 | 无法定位「当时用的哪版价格」，对账困难 | 无法定位价格表错误 |

## 3. 决策

采用 **B**：

- `PriceSnapshot` 只追加、不可变，带 `fetchedAt`/`source`/`hash`/`formatVersion`；
- `stale`/`etag`/`latestId` 只存在于 `SnapshotPointer`（每账户一条）；
- 账本行存 `snapshotRef` + 价格副本，历史不重算；
- 内容 `hash` 未变时不产生新版本，只更新指针的 `fetchedAt`。

## 4. 后果

- 正面：历史曲线稳定；对账可定位到具体快照；价格表错误可发新版本修正，不改旧行。
- 负面：存储增长，需要保留策略；被账本引用的版本不得淘汰（否则无法复算）；快照格式变更需升 `formatVersion`。
- 迁移/兼容：`compatibleVersions` 宽容读取；旧快照不迁移，降级为 `estimated`。
- 需要补的验收：AC-DATA-02（历史不重算）、AC-FUNC-07（hash 不产新版本）、AC-FUNC-08（失败保留旧快照）。

## 5. 复审触发

- 单站快照版本增长导致存储不可接受（价格日更且每版全量存）；
- 出现「用同一版快照跨月复算」失败（说明保留策略不足）。

## 6. 实施记录

- 实际结果：**部分实现**（M1）。`PriceSnapshot` / `SnapshotPointer` 已是两个独立 schema，快照不可变、`stale` 只存在于指针；账本行通过 `pricing.snapshotRef = {accountId, provider, id}` 引用版本。代码：`src/domain/specs.js`、`src/ledger/settle.js::applicationOf`。
- 证据：`test/capabilities.test.js`（`snapshotRef` 缺 provider 被拒）、`test/settle.test.js`（改价后历史行金额不变）、`test/write.test.js`。
- 与原估算的偏差：加入 `provider` 到作用域（ADR-0012 §8），比原设计多一个维度。
- 未关闭后续项：快照的实际加载与保留清理（R-7 实现时）。
