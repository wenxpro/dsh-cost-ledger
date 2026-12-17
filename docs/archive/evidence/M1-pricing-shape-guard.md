# M1 定价形状：真实夹具、黄金输出、结构变化

**采集日期**：2026-12-02
**对应验收**：AC-SEC-05（T-7）
**复现**：`node --test packages/cost-router/test/shape.test.js`
**结论**：三类源的形状检查可验；真机暴露并修掉一处误报

## 1. 为什么这条判据重要

定价源是外部输入。字段改名、嵌套层数变化、单位从「每 1M」变成「每 1K」，
**都不会让代码报错**——只会算出看起来正常但错几十倍的数字。
账本照常记账，覆盖率 100%，而金额是错的。

因此判据要求两件事：

1. 每个 `kind` 有**真实**响应夹具与归一化黄金输出（防解析漂移）；
2. 结构变化时**明确报错**，而不是「尽力解析出一部分」。

第 2 点比第 1 点更要紧：部分解析比全错更危险，因为它看起来像成功了。

## 2. 真实夹具

`test/fixtures/shapes/` 下三份文件**直接取自宿主 pi-ai 目录**，不是手写的：

| 文件 | 来源 | 选它的理由 |
|---|---|---|
| `host-with-cache.json` | `cerebras.json`（1.0 KB） | 含真实非零 `cacheRead` |
| `host-with-tiers.json` | `minimax.json`（1.8 KB） | 含 `tiers` 分段计价 |
| `host-deepseek.json` | `deepseek.json`（1.3 KB） | 含外部计量（搜索按次） |

选小文件是为了夹具可读、体积可控；截取时**没有改动内容**。

## 3. 归一化黄金输出

| 夹具 | 快照数 | 规则数（固定断言） |
|---|---|---|
| cerebras | 1 | 2 |
| minimax | 1 | 5 |
| deepseek | 1 | 2 |

除数量外还断言了具体值：

- `cerebras` 的 `gpt-oss-120b`：`input=0.35`、`output=0.75`、`cacheRead=0.35`（直接取自夹具）；
- `minimax` 的 `tiers` 展开为互斥区间，且阈值换算为 `>=`（`inputTokensAbove: N` → `promptTokensAtLeast: N+1`）；
- 阈值以下必须有基础规则——否则短请求会没规则可命中；
- `deepseek` 的规则里不出现被误当成 token 价的外部计量。

## 4. 结构变化的判定

新增 `src/pricing/shape.js`，三类源各有检查器：

| kind | 检查 |
|---|---|
| `host-catalog` | 顶层是对象、至少一个 bucket、每个条目是对象、`cost` 若是对象至少含一个数值 |
| `manual` | 有 `providers`、每个模型的值是「全数字」的对象 |
| `scraped-cache` | 是数组、每项有 `provider`、`rates` 是对象 |

判定为「结构变化」的四种典型：

| 变化 | 结果 |
|---|---|
| `cost` 改名成 `pricing` | `PRICING_SHAPE_UNSUPPORTED`（「没有任何一个带价」） |
| `cost` 再嵌套一层 | 同上（「cost 没有任何数值字段」） |
| `cost` 变成字符串 | 同上 |
| 顶层换成数组 | 同上 |

**容忍**的情况：个别条目没有 `cost`——宿主目录里确实有纯元数据条目，
跳过它们是对的，不该整份拒绝。

## 5. 真机暴露的误报

用真实目录（43 个文件）跑一次，发现：

```
{"code":"PRICING_SHAPE_UNSUPPORTED","provider":".manifest"}
```

`.manifest.json` 是宿主目录的**元数据**（`schemaVersion` / `files` 摘要），
不是价目表。`readCatalog` 把它当成 provider 读了进来，形状检查正确地
判定它「不像价目」——但这**不该报成故障**。

修法：`readCatalog` 跳过点开头的文件。

修复后同一场景：

```
快照数: 42 （43 个文件中 .manifest 被跳过，broken.json 被拒）
告警: shape unsupported in host-catalog/broken: 1 个条目里没有任何一个带价
审计: refresh  PRICING_SHAPE_UNSUPPORTED：host-catalog/broken
```

只报真正的坏文件。

## 6. 接线

`buildSnapshots` 在归一化前逐个 provider 过形状检查：

```js
const shape = checkHostCatalogShape(raw)
if (!shape.ok) {
  io.onShapeError?.({ kind: 'host-catalog', provider, code: shape.code, detail: shape.detail })
  continue
}
```

`apply` 收集这些错误后写审计（`kind: 'refresh'`）与告警日志。
一条 provider 一条，带错误码——「解析不出来」必须能追到具体文件。

## 7. 覆盖

`shape.test.js` 29 项：

| 组 | 内容 |
|---|---|
| 真实夹具 | 三份文件都通过形状检查，且 `priced > 0` |
| 黄金输出 | 具体单价值、规则数、tiers 展开、外部计量不被误当 token 价 |
| 结构变化 | 顶层类型错、空目录、bucket 类型错、cost 改名/嵌套/非对象、无价条目 |
| 容忍 | 个别条目无 cost 不拒绝 |
| manual / cache | 各自形状与常见错误 |
| 单位 | 显式声明、隐含推断（标 `assumed`）、判不出报 `PRICING_UNIT_UNRESOLVED` |
| 接线 | 坏文件被拒并上报、无回调也不崩、点文件被跳过 |

## 8. 尚未覆盖

| 项 | 说明 |
|---|---|
| `newapi` / `openrouter` 适配器 | 尚未实现，因此没有它们的真实响应夹具；`SHAPE_CHECKS` 只登记三个已实现的 kind |
| 真实抓取页 | 三份夹具是宿主目录（`host-catalog`），不是 `/cost refresh` 抓的 HTML；后者由模型抽取，形状不确定性更大 |
| 单位换算的黄金输出 | `unit: ratio` / `quota` 只在 `resolveUnit` 层验了判定，没有实际快照 |
