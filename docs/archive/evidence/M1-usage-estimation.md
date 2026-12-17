# M1 usage 估算：缺失时补行并标注来源

**采集日期**：2026-12-02
**对应验收**：AC-DATA-03（判据 1）
**复现**：`node --test packages/cost-router/test/estimate.test.js`
**结论**：usage 缺失的行被估算补上，`provenance` 过 schema，且被 R-6a 排除出统计

## 1. 这条判据此前为什么是「待」

`M1-pricing-failure-paths §3` 已经说清：估算需要**消息内容**，而
`priceOf` 的入参只有 `usage` + `ctx` + `snapshot`。让引擎读消息会破坏纯函数性质。
所以这条判据等的是插件骨架，不是引擎。

现在骨架落地了，补上 `src/plugin/estimate.js`，判据可以验。

## 2. 与宿主 `tokenMeter` 的关系

宿主 `dsh-token-meter` 用固定启发式：**每 token 4 字符**。
实测（M0-q2 §2）：

| 内容 | 样本 | 每 token 字符数（中位） |
|---|---|---|
| 中文为主 | 34 | **2.07** |
| ASCII 为主 | 551 | 3.14 |
| 全部 | 643 | 3.02 |

用宿主那套估中文会**低估一半**。而 R-6a 只把估算行排除出统计，
不会因为「低估得厉害」而报警——低估会安静地留在账本里。

因此这里按 CJK 占比分档（阈值 25%）：

| 内容 | 采用 |
|---|---|
| CJK > 25% | 2.07 字符/token |
| 其他 | 3.14 字符/token |

**没有**调用宿主的 `ctx.tokenMeter`：它是重放式估算，需要完整消息历史；
但 `assistant/message` 事件里只有当前这条消息。分档估算在信息量上等价，
且能脱离宿主单测。若将来接线方有可用的 `tokenMeter` 适配，
通过配置项 `estimate` 注入即可（测试里验证了这条路径）。

## 3. 误差方向从 `under` 改成 `both`

照搬宿主常量时误差是**单边低估**，`direction: 'under'` 是准确的。
但分档之后，两类内容各自围绕中位数上下波动，单条内容偏离中位数就是双向误差。
继续标 `direction: 'under'` 会是**假声明**——已改为 `'both'`。

`bound.relative = 0.7` 是上界估计，不是精度承诺。

## 4. 一处刻意不做的事：不编造 `input`

`assistant/message` 是模型的**输出**，它携带的上下文（输入）不在事件里。
凭字符数反推 input 会让金额凭空变大，因此只把可见文本算作 `output`，
`input` 留缺省，且 `provenance` 只标注实际估算的字段。

## 5. 契约：映射层与估算层分开

`mapping.js` 缺 usage 时**仍然返回 `no-usage`**，但附一个 `estimateInput`。
这样：

- `no-usage` 的语义保持稳定，已有统计与证据不用重算；
- 能估算与否、怎么估算由 `apply` 决定（走 `estimate.js`）；
- 有 usage 的行**不可能**走估算路径（`estimateInput` 不存在），
  写入时定稿不会被破坏。

`apply` 里的分支：

```js
const estimated = mapped.reason === 'no-usage'
  ? withEstimatedUsage(mapped.estimateInput, { estimate: merged.estimate })
  : null
```

估算成功则入队并计入 `stats.estimated`，失败才计 `skipped`。

## 6. 实测

真写入路径写一条缺 usage 的中文消息：

```json
{
  "usage": { "tokens": { "input": 0, "output": 193 } },
  "provenance": {
    "usage.tokens.output": {
      "from": "estimated",
      "estimator": "cost-router/chars-per-token-cjk",
      "bound": { "relative": 0.7, "direction": "both" }
    }
  },
  "cost": null
}
```

400 个汉字 → 193 token（`400 / 2.07`）。如果照搬宿主的固定 4 字符/token，
同一条消息只会得到 100 token，约为实际的一半。

`cost` 为 null 是因为该 provider 无快照，与估算无关。

## 7. 覆盖

`estimate.test.js` 16 项：

| 组 | 内容 |
|---|---|
| 字符密度 | CJK 与 ASCII 各走各档；25% 阈值边界两侧 |
| 估算 | 只数文本块、忽略工具调用；无文本返回 null；中文/英文同字符数得到不同 token；极短至少 1 |
| provenance | 过 `ValueProvenance` schema；字段名带 `usage.` 前缀；方向为 `both` |
| 补行 | 从 `estimateInput` 补出可写行；estimator 可注入；无法估算返回 null |
| 映射契约 | 有 usage 时无 `estimateInput`；缺 usage 时仍报 `no-usage` 但带 `estimateInput` |
| 与 R-6a 接口 | 估算行 `costStatistics`/`reconciliation` 为 false、`display` 仍 true |

## 8. 尚未覆盖

| 项 | 说明 |
|---|---|
| 估算精度回归 | 没有用真实缺 usage 样本跑偏差分布（样本只有 2/752，统计意义不足） |
| `input` 估算 | 刻意不做（见 §4）；若将来事件里带上上下文，可再评估 |
| 工具调用 token | 结构性部分未计入，可能低估；已由 `direction: 'both'` 覆盖方向不确定性 |
