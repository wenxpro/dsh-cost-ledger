# M1 计价引擎的失败路径与边界

**采集日期**：2026-12-02
**对应验收**：AC-DATA-03（R-6 记账）、AC-DATA-11（部分）
**复现**：`node --test packages/cost-router/test/pricing.test.js`

## 1. 判据逐条核对

AC-DATA-03 列了八条，逐条对着引擎实测：

| # | 判据 | 引擎实测 | 结论 |
|---|---|---|---|
| 1 | usage 缺失 → 估算 + `estimated` + `bound` | **引擎不实现**（依赖宿主 `ctx.tokenMeter`） | 见 §3 |
| 2 | 缓存价缺失 → 不替代，`PRICING_UNPRICED_USAGE` | `PRICING_UNPRICED_USAGE` | ✓ |
| 3 | 规则未命中 → `PRICING_NO_RULE` | `PRICING_NO_RULE` | ✓ |
| 4 | 有用量无单价 → `PRICING_UNPRICED_USAGE` | `PRICING_UNPRICED_USAGE` | ✓ |
| 5 | 用量负 / 非整数 → `PRICING_INVALID_USAGE` | 两者均报 `PRICING_INVALID_USAGE` | ✓ |
| 6 | `imageOutput > output` → `PRICING_INVALID_USAGE` | 报 `PRICING_INVALID_USAGE` | ✓ |
| 7 | 倍率跨规则越界 → 不得发生 | 150750（正确值），越界会得到 150375 | ✓ |
| 8 | `exactPriceOf` 与 `priceOf` 同源同结论 | 两者 `micro` 一致 | ✓ |

**8 条里 7 条由引擎覆盖，第 1 条是插件层职责。**

复现脚本（临时）：

```js
// ② 缓存价缺失
priceOf({rules:[{id:'r',when:{model:['m']},rates:{tokens:{input:1,output:1}}}]},
        ctx, {tokens:{input:10,output:5,cacheRead:100}})
// → { ok:false, code:'PRICING_UNPRICED_USAGE' }

// ⑦ 倍率跨规则
const cross = { rules: [
  { id:'tok', when:{model:['m']}, rates:{tokens:{input:0.3, output:1.2}},
    modifiers:[{name:'off-peak', factor:0.5, when:{window:'off-peak'}}] },
  { id:'src', when:{model:['m']}, rates:{external:{'call.search':750}} },
]}
priceOf(cross, ctx({window:'off-peak'}), {
  tokens:{input:1000000, output:0}, external:{'call.search':1}
})
// → micro: 150750 = 1e6×0.3×0.5 + 750
//   若越界（search 也被打 5 折）→ 150375
```

**注意期望值的算法**：`1e6 × 0.3 × 0.5 = 150000`，加 `750` 得 `150750`。
不要与 [M1-schema-computation §3.3](M1-schema-computation.md#33-appliesto-缺省会越界实测发现的真缺陷)
的 `210750` 混淆——那是另一组输入（`input 0.3` 不折、`output 1.2` 折半）。

## 2. 七条失败路径的共同性质

全部**不产生金额**：`cost = null`、`pricing = null`，不构造替代值。

这是 R-6 的取向：「静默按 0 计会让 KPI-1 的覆盖率看起来正常而数字偏低」。
实测支撑见 [§2.10](M1-schema-computation.md#210-缓存价缺失不能按-input-替代)——
缓存价替代会高估 476%，而 `substituted` 不阻断 `costStatistics`，
意味着偏差会直接进 KPI。

## 3. usage 缺失的估算为什么不在引擎里

`02-ARCHITECTURE.md` R-6 规定：`assistant/message` 没有 `usage` 时用
`ctx.tokenMeter` 估算，每个被估算字段写 `provenance` 与误差方向。

**这属于插件层，不属于计价引擎**，理由：

1. `ctx.tokenMeter` 是宿主提供的接缝（`03-INTERFACE.md` §1 已登记，
   状态「已核」），引擎是纯函数，不读宿主服务。
2. 估算需要**消息内容**（`tokenMeter` 是重放式字符启发式），
   而 `priceOf` 的入参只有 `usage` + `ctx` + `snapshot`。让引擎读消息会破坏纯函数性质。
3. `provenance` 的写入是账本层职责，引擎只负责「给定 usage 算出金额」。

**结论**：这条判据要等插件骨架（AC-DATA-01 的取数路径）落地才能验证。
当前状态标「待」是准确的，不应因为其余 7 条通过就整体标「通过」。

## 4. 与 AC-DATA-11 的重叠

AC-DATA-11 判据里的「五类来源与三类阻断维度」由
`src/ledger/capabilities.js` 覆盖，测试在 `capabilities.test.js`（30 项）。
两份验收共享 `ValueProvenance` 的定义（`04-DATA.md` §3），
但**验证点不同**：

- AC-DATA-03 验的是「引擎在什么情况下产出哪种 provenance」——
  目前只验到「失败时不产出金额」。
- AC-DATA-11 验的是「给定 provenance，能力判定对不对」——
  这部分已完整覆盖。

## 5. 已知限制

- 判据 1 未实现（§3），因此 AC-DATA-03 **不能**整体标通过。
- `PRICING_NOT_EXACT`（倍率无法表示为有理数）不在 AC-DATA-03 判据里，
  但 `pricing.test.js` 有覆盖（`Math.PI`、次微单价）。
- 判据 7 的「不得发生」是**行为断言**，不是类型保证：引擎靠
  `modsFor` 里的 `m.rule === ruleId` 实现，若有人改掉这次比较就会退化。
  `pricing.test.js` 有两条用例锁死（含「appliesTo 显式列出跨规则的键也不生效」）。
