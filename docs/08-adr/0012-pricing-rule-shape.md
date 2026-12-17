# ADR-0012：计价形状是规则集而非标量单价

> 状态：Accepted
> 日期：2026-12-01
> 决策人：项目所有者
> 影响范围：`PriceSnapshot`、`LedgerEntry`、`Money`、`PoolBalance`、R-6a、AC-DATA-03、AC-DATA-11、M1

## 1. 背景

原设计里，`PriceEntry` 是「一个模型一行标量单价」：

```ts
{ model, input, output, cacheRead?, cacheWrite?, availability }
```

`PriceBasis` 再加一个 `discountFactor` 表达折扣。

调研三家官方定价页后（见 [archive/evidence/M1-pricing-shapes.md](../archive/evidence/M1-pricing-shapes.md)）发现，这个形状**无法表达真实计价**：

| 现实 | 例子 | 原设计 |
|---|---|---|
| 单价随请求长度分段 | Gemini Pro >200K、Claude Haiku 5.5 >100K | 无位置 |
| 倍率可叠加 | Anthropic 缓存 × 批量 × 地域 × 加速 | 只能一个系数 |
| 非 token 计量 | 搜索按次、OCR 按页、TTS 按字符、ASR 按小时 | 无位置 |
| 缓存写分档 | 5 分钟 1.25×、1 小时 2× | 单值 |
| 记账单位可换算 | CCU 固定 $0.01/个；站点积分 | 二选一，无换算 |

## 2. 决策

**价格从「标量」改为「条件 → 单价的规则集」。**

```ts
interface RateRule {
  id: string
  when?: {                                  // 全满足才命中
    model?: string[]
    promptTokensAtLeast?: number            // 分段计价的开关
    promptTokensBelow?: number
    window?: string                         // R-1 时段名
    batch?: boolean
    speed?: 'standard' | 'fast'
    residency?: 'global' | 'us'
    cacheDuration?: '5m' | '1h'
  }
  rates: RateTable                          // 该规则覆盖维度的单价
  modifiers?: Modifier[]                    // 具名倍率，可叠加
}
```

配套三个类型：

- **`Usage`** — `tokens` 强类型 + `external` 命名空间（`call.*` / `page.*` / `char.*` / `hour.*` / `image.*`）
- **`Money`** — `unit` 是自由字符串（`'usd'` / `'ccu:anthropic'` / `'points:site'`）+ 可选 `asUsdMicro`
- **`PriceApplication`** — 账本行固化命中的 `ruleId`、`rates`、`modifiers`、`effective`

**所有命中的规则相加**。修正项各自带 `when`，只在该条件成立时生效。

这两点是实测逼出来的，不是设计时想到的：

- 「首个命中」会让 DeepSeek 的 token 费用与搜索次数费互相吞掉（实测漏算 45 微美元）。
- 修正项无条件会恒生效：把 Anthropic 的 batch × residency × fast 写进同一条规则，
  普通请求也被乘了 1.1 倍（实测多算 10%）。

## 3. 为什么记 `ruleId` 而不只记快照引用

Anthropic 官方原话：「earlier requests keep the prices they were billed at」。

分段计价按请求逐次判定。价格表更新后，只靠 `snapshotRef` 无法还原当时命中的是哪条规则——尤其当同一快照内有多条规则时。所以账本行必须固化：

```ts
pricing: {
  snapshotRef, ruleId, rates, modifiers, effective
}
```

`effective` 是 `rates × modifiers` 的结果，缓存下来便于对账时直接核对，不用重新乘。

## 4. 不可换算的金额

`Money.asUsdMicro` 缺省（不是 0）表示无法换算。据此新增能力判定 `crossPoolTotal`：

```ts
crossPoolTotal = costStatistics && e.cost?.asUsdMicro != null && !unreliable('cost.asUsdMicro')
```

这类行**仍计入自身单位的合计**（`costStatistics: true`），只是不进跨池总额。汇总时用 `unconverted` 计数说明覆盖面，不静默丢弃。

## 5. 后果

**正面**

- 新增站点不需要改核心类型：单位是字符串、计量是命名空间。
- 分段计价、倍率叠加有位置，对账能解释差异来源。
- 不可换算的金额被显式排除，不会污染跨池数字。

**负面**

- `RateRule` 的匹配逻辑比查表复杂，需要实现「首个命中」与条件求值。
- 账本行体积增加：`pricing` 对象含单价表与倍率链。实测见 AC-DATA-12 的校验脚本。
- 需要额外的不变量检查：多条命中规则提供同一单价键是配置错误，报 `PRICING_RULE_CONFLICT`；
  有用量却无单价时报 `PRICING_UNPRICED_USAGE`，不静默按 0 计。
- `formatVersion` 从 1 升到 2，旧快照需按 §6 的降级路径读取。

**迁移**

`formatVersion: 1` 的旧快照不迁移。读取时整体标 `provenance.pricing = { from: 'substituted', substitute: 'legacy-snapshot', bias: 'unknown' }`，`crossPoolTotal` 随之关闭。

## 6. 备选方案与否决理由

| 方案 | 否决理由 |
|---|---|
| 把 `credits` 改名 `points` | 只换名，仍无法表达按次与按页 |
| 加一个 `extraCost` 数字 | 丢失单位，无法核对与切片 |
| 多个 `discountFactor` 连乘 | 丢失具名修正，对账无法解释差异 |
| 每厂商一个适配器分支 | 每接一家改一次核心类型，违反 R-6「新增来源不改规则」 |
| 用表达式字符串（如 `"input*0.5+batch"`） | 需要解析与沙箱；规则集已足够，且可校验 |

## 7. 实施后修订（2026-12-01）

按 727 条宿主 usage 与宿主内置 1861 个模型条目的全量统计复核后，
本 ADR 的三处细节被实测修正。完整数据见 [M1-schema-computation](../archive/evidence/M1-schema-computation.md)。

| 项 | 本 ADR 原写法 | 修订后 | 依据 |
|---|---|---|---|
| `Modifier.appliesTo` 缺省 | 「缺省＝全部键」 | 「缺省＝**本规则提供**的全部键」 | 越界到其他规则的键会漏算（DeepSeek 搜索费少算 375 微美元） |
| `exactPriceOf` | 从 `micro` 反推有理数 | 从源用 BigInt 分数结算，最后一次除法 | 反推把 `0.7×1.1` 算成 1 而非 0.77，偏差 30% |
| 有理数还原 | 分母 ≤ 10000 试除 | 按十进制表示精确还原（`rationalOf`） | 3/27 条真实单价（按次/按页/按字符）试除失败 |

**分段计价维度**：宿主的 `tiers` 只按请求长度，且「最高命中阈值作用于整个请求」，
与 `promptTokensAtLeast`/`promptTokensBelow` 的互斥写法等价；
比较基准是 `input + cacheRead + cacheWrite`，与 `contextOf()` 口径一致。
**不存在**按缓存命中比例或请求次数分段的厂商——按次计费走 `external.call.*`。

**新增维度**：`RateTable.tokens.imageOutput`。1861 个模型条目里有 70 个用图片输出独立价。

**已知取数缺口**：宿主不透出 `cacheWrite1h`，因此 `RateCondition.cacheDuration`
在 M1 无法求值（保留字段、不使用）。

## 8. 价的作用域加入 provider（2026-12-01）

### 背景

原设计里快照按 `accountId` 作用域，规则按 `model` 匹配。实测发现这不够：
**同一个模型名在不同 provider 下单价不同。**

统计宿主 `pi-ai` 目录（`dist/providers/data/*.json`，30+ 家 provider）：

| 项 | 数量 |
|---|---|
| 模型 id 总数 | 1358 |
| 跨 provider 重名 | **281** |
| 其中单价**不一致** | **276（98%）** |

真实对照：

```
z-ai/glm-5.3-flash            commandcode: input 0.15   output 0.5    cacheRead 0.03
                              nvidia:      input 0     output 0      cacheRead 0

deepseek/deepseek-v4.1-flash  vercel-ai-gateway: 0.3    output 1.2    cacheRead 0.006
                              openrouter:        0.0507 output 0.2028 cacheRead 0.001014
```

最大差 **5.9 倍**。只按模型名查价在跨 provider 时是歧义的。

### 决策

把 `provider` 放进**快照的作用域**，而不是放进规则条件：

```ts
PriceSnapshot { accountId, provider, ... }
SnapshotPointer { accountId, provider, ... }
PriceApplication.snapshotRef { accountId, provider, id }
```

存储键同步为 `${accountId}:${provider}:v${n}` 与 `${accountId}:${provider}`。

### 否决的备选

| 方案 | 否决理由 |
|---|---|
| `RateCondition` 加 `provider` 字段 | 每条规则都要重复写；漏写就退回歧义，而 276/281 的重名模型单价不一致，漏写概率高 |
| `priceOf` 改签名收 `(accountId, provider, model)` | 影响所有调用方；而快照已经承载作用域，多传一次是冗余 |

### 后果

- **正面**：歧义从源头消失，规则里不必写 provider；与既有的 `accountId`、`Money.unit` 是同一套「作用域」思路。
- **负面**：一个账户跨多 provider 时要多份快照。Command Code 恰好就是这种情况（`commandcode` 与 `commandcode-claude` 两条路由），本来就该分开记价。
- **迁移**：`formatVersion` 仍为 2；读取无 `provider` 的旧快照时视为 `provider = accountId` 并标 `provenance.pricing = { from: 'substituted', substitute: 'legacy-snapshot', bias: 'unknown' }`。

## 9. 两个维度的语义收敛（2026-12-02）

调研 LiteLLM 后修正两处。完整数据见
[M1-schema-computation §2.8–§2.9](../archive/evidence/M1-schema-computation.md)。

### 9.1 `imageOutput` 是 `output` 的子集，不是并列维度

原设计把 `Usage.tokens.imageOutput` 与 `tokens.output` 当作两个独立计量，
`termsOf` 会分别乘以各自单价相加。**这是错的**：
`imageOutput` 描述的 token 本来就包含在 `output` 里，再独立计一次就是重复收费。

宿主 `pi-ai` 的写法（`models.js:707`）明确了子集关系：

```js
const imageTokens = Math.min(usage.output, usage.imageOutput ?? usage.output)
usage.cost.output = (rates.output * (usage.output - imageTokens) + imageRate * imageTokens) / 1e6
```

LiteLLM 同理（`_billed_completion_tokens`：`text = completion_tokens - image - audio - video - reasoning`）。

**决策**：

| 项 | 定法 |
|---|---|
| 数量语义 | `imageOutput <= output`；越界报 `PRICING_INVALID_USAGE` |
| 结算 | `(output − imageOutput) × rates.output + imageOutput × rates.imageOutput` |
| 缺 `rates.imageOutput` | 全部 output 按 `rates.output` 计 |
| 越界处理 | **报错**，不学宿主的 `Math.min` 静默截断、也不学 LiteLLM 的 `max(0, …)` 补零 |

报错的理由：宿主与 LiteLLM 是运行时计费，流式请求不能抛异常，只能兜底；
账本是事后核算，静默截断会把上游字段错误变成查不出原因的金额差。

**注意 A/B 之争是个伪问题**：数量用子集（原方案 A）与单价用独立字段（原方案 B）
不是二选一，LiteLLM 两者同时用。`RateTable.tokens.imageOutput` 字段无需改动。

### 9.2 `cacheDuration` 缺失时不约束

原设计的 `conditionMatches` 写的是：

```js
if (cond.cacheDuration != null && cond.cacheDuration !== ctx.cacheDuration) return false
```

宿主不透出 `cacheWrite1h`，`ctx.cacheDuration` 恒为 `undefined`，
于是**规则里只要写了 `cacheDuration` 就永不命中**，该规则提供的单价随之消失，
无其他规则兜底时报 `PRICING_NO_RULE`，整行 `cost = null`。

**决策**：改为「上下文没有该维度时不约束」，即 `ctx.cacheDuration === undefined` 时条件通过。

| 方案 | 后果 | 取舍 |
|---|---|---|
| 缺失即不命中（原） | 整行 `cost = null` | ✗ 把「不知道」变成「算不出」，制造账本缺口 |
| **缺失即不约束（新）** | 按基础价计，金额可能有偏 | ✓ 账本有数，可事后按 TTL 数据回填 |

与 LiteLLM 一致：`calculate_cache_writing_cost` 对无 TTL 明细的量按
`cache_creation_input_token_cost`（基础价）计，不返回 `None`。

### 后果

- **正面**：`imageOutput` 从「并列维度」改为「拆分项」后，最坏情形（`imageOutput > output`）
  不再静默多算 320%，而是明确报错；`cacheDuration` 不再能把整行打成 `null`。
- **负面**：`cacheDuration` 在 TTL 不明时会给出偏保守的金额，需在
  `provenance.pricing` 上标明这是「基础价替代」。
- **对既有测试的影响**：`capabilities.test.js` 里 `Usage` 接受 `imageOutput` 的用例仍成立
  （`output: 0, imageOutput: 1000` 需改成合法组合）；引擎侧要补越界拒绝与拆分的用例。
