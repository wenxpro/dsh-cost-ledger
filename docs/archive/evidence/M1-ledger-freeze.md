# M1 账本固化：价格更新不影响历史行

**采集日期**：2026-12-02
**宿主版本**：dsh 0.2.2-rc.5
**对应验收**：AC-DATA-02（R-6 记账）
**复现**：`node --test packages/cost-router/test/settle.test.js`

## 1. 判据与实现边界

AC-DATA-02 的判据是「价格更新后历史行的 `price`/`cost` 不变」，
证据类型写的是「集成测试（改价后重放）」。

**当前只做到单元层**：没有宿主运行时，无法做真正的「写入 → 改价 → 再读」集成测试。
本报告证明的是**结构性质**——结算函数不接受「当前快照」参数，因此**不可能**
被外部改价影响。集成层的部分要等插件骨架落地。

## 2. 实现：`src/ledger/settle.js`

两个函数，一写一读：

```js
settle({ snapshot, model, usage, snapshotRef })  // 算价 + 固化留痕
replay(entry)                                    // 从行本身重算
```

**关键设计**：`replay(entry)` 只接收一个参数，不接收快照。
这是结构上的保证，不是靠约定——函数签名里就没有可以传入「当前价」的位置。

`pricing` 固化的字段：

| 字段 | 作用 |
|---|---|
| `snapshotRef` | `{accountId, provider, id}`，三元组定位用的是哪版快照 |
| `ruleId` | 首条命中规则，便于人读 |
| `effective` | 单价 × 倍率链的**结果**，重放时直接当单价用 |
| `modifiers` | 生效的倍率明细，解释 `effective` 怎么来的 |
| `rates` | 留 `null`——`effective` + `modifiers` 已够还原 |

**`rates` 为什么可以是 null**：`effective` 已经是最终单价，重放只需它。
原始单价可由 `effective ÷ ∏modifiers` 反推，但账本不需要展示原始价，
所以不重复存。

## 3. 实测：改价前后

用同一份真实 usage（会话 `04cf4006` seq 97：`input=4, output=870, cacheWrite=39417`），
两组快照结算：

| 项 | 改价前 | 改价后 |
|---|---|---|
| input 单价 | 0.1 | 0.2 |
| output 单价 | 0.5 | 1.0 |
| cacheWrite 单价 | 0.125 | 0.25 |
| **精确值（微）** | `5362.525` | `10725.05` |
| **舍入后** | `5363` | `10725` |
| 快照 id | `v1` | `v2` |

**历史行不受影响**：`replay(before)` 仍返回 `5363`，即使 `SNAP_AFTER` 已存在于同一进程内。
原因是 `replay` 根本不看快照。

## 4. 倍率也在固化范围内

```js
snapshot: DeepSeek 谷时规则，input 0.3，off-peak 修正 0.5
usage:    1e6 input

cost.micro              = 150000      // 1e6 × 0.3 × 0.5
pricing.effective.input = 0.15        // 已含倍率，不是 0.3
pricing.modifiers[0]    = { name: 'off-peak', factor: 0.5, ... }
```

**这是容易出错的点**：`effective` 存的是**乘积结果**，所以 `replay` 直接用它，
**不再叠加 `modifiers`**——否则会乘两遍，得到 75000 而不是 150000。
实现里有注释标明，测试有一条专门断言 `effective.input === 0.15`。

## 5. 失败路径：不回退到当前价

| 情形 | 结果 |
|---|---|
| `pricing.effective` 缺失 | `PRICING_NOT_EXACT`，**不**回退到当前价 |
| `pricing` 为 null | `PRICING_NOT_EXACT` |
| 有用量无单价 | `PRICING_UNPRICED_USAGE`，`cost = null` |
| 无规则命中 | `PRICING_NO_RULE`，`cost = null` |

前两条是关键：如果允许「重放失败就查当前价」，那 AC-DATA-02 就不成立了——
历史行会被静默重算成新价。宁可报错，让调用方知道这一行不可对账。

后两条对应 R-6「不静默按 0 计」：覆盖率虚高比缺行更难发现。

## 6. 已知限制

- **只到单元层**：没有宿主运行时，AC-DATA-02 的「集成测试」部分未完成。
  状态标的是「通过（单元层）」，不是完整通过。
- **`ruleId` 只存首条**：多条规则同时命中时（如 token 规则 + 搜索规则），
  `pricing.ruleId` 只放得下第一条。完整列表需要扩展 schema，当前未做，
  但 `effective` 里已包含所有参与结算的键，重放不受影响。
- **`effective` 的浮点精度**：`effective` 是 double，重放时再转有理数。
  若单价本身是无理近似（如 `0.1` 的二进制表示），`rationalOf` 按十进制
  `toString()` 还原，与该 double 的真实值一致，不会引入新误差。

## 7. 结论

结构性质成立：**结算函数没有接受「当前快照」的入口**，历史行不可能被改价影响。
重放只依赖行内固化的 `pricing.effective`，失败时明确报错而非静默回退。

测试 11 项，覆盖正反两面（改价前后、倍率固化、四种失败路径、幂等）。
