# M1 schema 计算方式验证

**采集日期**：2026-12-01
**宿主版本**：dsh 0.2.2-rc.5（`dsh-llm-pi-ai` + `@earendil-works/pi-ai` 1.7.0）
**样本**：`~/.dsh/sessions/**/session.v4.jsonl.zstd`，**31 个会话文件，727 条带 usage 的事件**
**复现**：`python3 scripts/probe-schema-computation.py`（可加 `--json` 取原始统计）
**方法**：`zstd -dc` 全量解压后逐行解析并对字段做全量断言，不抽样；结论均有反例检验。

本文回答四个「schema 计算方式」上的未知：`cacheWrite` 语义、分段计价维度、
倍率组合边界、数值精度边界。每条先给数据，再给结论与对设计的净影响。

## 1. `cacheWrite` 是本次新建量，不是累计缓存大小

### 1.1 不变量：四者互斥并列

```
total = input + output + cacheRead + cacheWrite
```

**727/727 条全等，零例外**。与 [M1-host-usage-fields](M1-host-usage-fields.md) 的
82/82 结论一致，样本扩大 8.9 倍后仍成立。

### 1.2 判定实验：`cacheRead(n+1) = cacheRead(n) + cacheWrite(n)`

若 `cacheWrite` 是「本次新建的量」，那么下一次请求能读到的缓存前缀
应当正好增加这么多。实测 Anthropic 链（会话 `cae8dbea`）：

| seq | input | cacheRead | cacheWrite | 前缀 cr+cw |
|---|---|---|---|---|
| 833 | 4 | 13 305 | 265 447 | 278 752 |
| 855 | 4 | 278 752 | 41 992 | 320 744 |
| 870 | 2 | 320 744 | 10 344 | 331 088 |
| 879 | 2 | 331 088 | 40 654 | 371 742 |
| 886 | 2 | 371 742 | 13 646 | 385 388 |
| 893 | 2 | 385 388 | 2 602 | 387 990 |
| 910 | 4 | 387 990 | 6 158 | 394 148 |
| **922** | **4** | **0** | **441 757** | 441 757 |
| 933 | 2 | 441 757 | 5 080 | 446 837 |
| … | | | | |

**15/16 相邻对满足 `cr(n+1) = cr(n) + cw(n)`**，逐字节相等，不是「近似」。

**唯一例外是 seq 922**：`cacheRead = 0` 而 `cacheWrite = 441 757`。
这不是反例，而是**缓存整段失效后的重写**——前缀从 394 148 跳到 441 757，
差额 47 609 全部计入 `cacheWrite`（因为没有任何部分能命中旧缓存）。
`cw(922) − cr+cw(910) = 441 757 − 394 148 = 47 609`，正是新内容量。
这与官方「缓存失效则整段重写」的语义吻合。

### 1.3 反证：累计假设被数据推翻

若 `cacheWrite` 是「累计缓存大小」，它在时间序上**必须单调不减**（缓存只增不减）。

实测：**在 Anthropic 链上下降 10 次**（如 265 447 → 41 992 → 10 344）。
累计量不可能下降，**累计假设被直接推翻**。

### 1.4 宿主源码：字段来源是官方的 `cache_creation_input_tokens`

三层映射链完全对应：

| 层 | 位置 | 代码 |
|---|---|---|
| pi-ai 适配器 | `@earendil-works/pi-ai/dist/api/anthropic-messages.js:604-605` | `output.usage.cacheWrite = event.message.usage.cache_creation_input_tokens \|\| 0` |
| 宿主转换 | `@deepseek-ai/dsh-llm-pi-ai/lib/index.js:1469` | `...usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {}` |
| 宿主类型 | `@deepseek-ai/dsh-llm/src/types.ts:174-196` | 「cached input is reported separately as `cacheReadTokens`/`cacheWriteTokens`（billed input = sum of the three）」 |

注意宿主那一行只在 `> 0` 时输出字段——**这解释了为什么 433 条事件里该键整个缺省**。
缺省不等于 0，但语义上等价于「没有新建缓存」。DeepSeek 路径是显式 `0`（276 条），
commandcode 路径是整键缺省（421 条）。

### 1.5 官方定义

`https://platform.claude.com/docs/en/build-with-claude/prompt-caching`：

> `cache_creation_input_tokens`: Number of tokens written to the cache when creating a new entry
>
> `total_input_tokens = cache_read_input_tokens + cache_creation_input_tokens + input_tokens`

> `input_tokens`: Number of input tokens that were not read from or used to create a cache
> (that is, tokens after the last cache breakpoint)

### 1.6 结论

| 问题 | 答案 | 依据 |
|---|---|---|
| 本次写入量 vs 累计大小 | **本次新建的量** | §1.2 前缀递增 + §1.3 下降 10 次推翻累计 |
| 与 `input` 并列还是包含 | **并列，互不包含** | §1.1 `total` 727/727；官方公式 |
| 与 Anthropic 官方一致？ | **一致** | §1.4 直接映射 + §1.5 官方定义 |

**对设计的净影响**：`04-DATA.md` 与 `specs.js` 的「四者互斥并列」表述**正确，无需改语义**；
本次只补了字段注释与实测出处。计价时四者**各乘各的单价再相加**，
不得相减、去重或把 `cacheWrite` 当作 `input` 的子集。

## 2. 分段计价的可选维度：只有「请求长度」

### 2.1 宿主 models 目录的全量统计

宿主内置 `@earendil-works/pi-ai/dist/providers/data/*.json`，覆盖 30+ 家 provider。
对全部 **1861 个模型条目**的 `cost` 对象做键统计：

| `cost` 键 | 出现次数 |
|---|---|
| `input` | 1861 |
| `output` | 1861 |
| `cacheRead` | 1861 |
| `cacheWrite` | 1861 |
| **`tiers`**（长度分段） | **314** |
| **`imageOutput`**（图片输出独立价） | **70** |

**不存在**任何 `cacheHitRatio` / `hitRatio` / `discountFactor` 类字段。
即：**没有厂商按「缓存命中比例」分段**——缓存价是独立单价（`cacheRead`），
不是「输入价 × 命中率折扣」。

### 2.2 `tiers` 的形状：整个请求按最高命中阈值计价

宿主 schema（`providers/model-schema.js:46-49`）原文：

> Request-wide pricing tiers. **The highest matching input threshold applies to the full request.**

宿主实现（`models.js:692-699`）：

```js
const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
for (const tier of model.cost.tiers ?? []) {
  if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
    rates = tier; matchedThreshold = tier.inputTokensAbove;
  }
}
```

两点与我们的设计对照：

1. **比较基准 = input + cacheRead + cacheWrite**，与 `contextOf()` 的 `promptTokens` **完全一致**。
2. **满足阈值则整条请求按该档价**，不是分段累加。这正是 `promptTokensAtLeast` / `promptTokensBelow`
   两个互斥条件的语义。

### 2.3 阈值分布

| 阈值 | 模型数 |
|---|---|
| 32 000 | 2 |
| 100 000 | 18 |
| 128 000 | 3 |
| 200 000 | 59 |
| 256 000 | 9 |
| 272 000 | **202** |
| 512 000 | 3 |
| 31 999 / 271 999 / 511 999 | 各 1–16（边界写法） |

**每模型 tier 层数：1 层 311 个，2 层 3 个**。没有超过 2 层的。

**注意 `31999` / `271999` / `511999` 的写法**：宿主用「严格大于」比较，
所以阈值 `31999` 等价于「≥ 32000」。我们用自己的字段时是 `>=` 语义，
配置侧需要把这类边界值 `+1` 才能等价——**这是配置归一化的责任，不改 schema**。

### 2.4 是否有厂商按「请求次数」分段？

**没有**。检索全部 provider 目录：`cost` 里没有任何 per-request / per-call 计数维度。
按次计费（DeepSeek 搜索、Anthropic web search）在官方定价页存在，但**不在宿主目录里**，
因此仍由我们的 `external` 命名空间（`call.*`）承载，与 `RateRule.rates.external` 对应。

### 2.5 结论

| 维度 | 是否需要新条件 |
|---|---|
| 请求长度分段 | ❌ 已有 `promptTokensAtLeast` / `promptTokensBelow`，且口径与宿主一致 |
| 缓存命中比例分段 | ❌ **不存在**；缓存价是独立单价 `cacheRead` |
| 请求次数分段 | ❌ **不存在**；按次计费走 `external.call.*` |
| 图片输出独立价 | ✅ **需要**：`RateTable.tokens.imageOutput`（70 个模型在用） |
| 缓存 TTL 分档（5m/1h） | ⚠️ 官方有，但**宿主取不到**（见 §2.6） |

### 2.6 宿主的两个取数缺口

1. **`cacheWrite1h` 不跨宿主边界**。pi-ai 内部算出了 `usage.cacheWrite1h`
   （`anthropic-messages.js:606` 读 `cache_creation.ephemeral_1h_input_tokens`），
   但宿主的 `mapUsage` 只透出 `cacheWriteTokens`，**不区分 5m/1h**。
   因此 `RateCondition.cacheDuration` 在 M1 **无法求值**：规则一旦使用该条件，
   宿主不提供时永不命中。保留字段、标注限制、M1 不使用。
2. **`imageOutput` 用量不提供**。宿主 `TokenUsage` 只有
   `inputTokens` / `outputTokens` / `totalTokens` / `cacheReadTokens` / `cacheWriteTokens` / `reasoningTokens`。
   因此 `Usage.tokens.imageOutput` 与 `RateTable.tokens.imageOutput` 只为未来站点准备，M1 不采集。
3. **`cacheWrite1h` 其实算出来了，只是被丢掉**。pi-ai 的 `models.js:704-705` 明确有
   `const longWrite = usage.cacheWrite1h ?? 0`，并按「1h 写入 = 2× 输入价」计价
   （`models.js:717`：`rates.cacheWrite * shortWrite + rates.input * 2 * longWrite`）。
   但宿主 `mapUsage`（`dsh-llm-pi-ai/lib/index.js:1464-1472`）只输出
   `inputTokens` / `outputTokens` / `totalTokens` / `cacheReadTokens` / `cacheWriteTokens`
   **五个键**，`cacheWrite1h` 在边界上被丢弃。
   因此 `RateCondition.cacheDuration` 在 M1 **无法求值**：规则一旦使用该条件，
   宿主不提供时永不命中。**求值语义见 §2.9**（缺失时不约束，而非不命中）。

### 2.7 只按模型名查价是歧义的：provider 才是价的完整作用域

**这是一条独立的结论，不是上面 §2.1 的延伸。**

对宿主 `pi-ai` 的 30+ 家 provider 目录逐文件统计（`dist/providers/data/*.json`）：

| 项 | 数量 |
|---|---|
| 模型 id 总数 | **1358** |
| 出现在多个 provider 的 id | **281** |
| 其中单价**不一致**的 | **276（98%）** |

真实对照（目录原值，USD / 1M tokens）：

| 模型 id | provider | input | output | cacheRead |
|---|---|---|---|---|
| `z-ai/glm-5.3-flash` | openrouter | 0.15 | 0.5 | 0.03 |
| | nvidia | **0** | **0** | **0** |
| `deepseek/deepseek-v4.1-flash` | vercel-ai-gateway | 0.3 | 1.2 | 0.006 |
| | openrouter | 0.0507 | 0.2028 | 0.001014 |
| `claude-haiku-5-5` | anthropic / radius / cloudflare / opencode | 0.1 | 0.5 | 0.01 |

**最大差 5.9 倍**（`deepseek/deepseek-v4.1-flash` 的 input：0.3 vs 0.0507）。

**结论**：价的作用域是三元组 `(accountId, provider, model)`，**不是** `(accountId, model)`。
快照必须声明 `provider`，否则同一个模型名会随机命中其中一家 provider 的价。

**这条结论是靠一个真实错误暴露出来的**：本证据初版用 `pi-ai` 目录查价时，
按模型名取值，`z-ai/glm-5.3-flash` 恰好命中了 `nvidia` 的**全零**分支，
于是得出「GLM 缺 cacheRead 价」的错误结论。实际 Command Code 目录里它是
`input 0.15 / output 0.5 / cacheRead 0.03`，四个价都齐。

**Command Code 自己的目录没有这个问题**：其内置目录 84 个模型 id 零重复
（`@commandcode/harness/dist/index.js`）。所以这条在单 provider 路径上不触发，
是接第二个定价源时的必然问题。

**边界换算的第二个证据源**：Command Code 用 `contextTiers: [{ maxContext: 1e5 }]`
（含上界），pi-ai 用 `tiers: [{ inputTokensAbove: 100000 }]`（严格大于）。
归一化到我们的 `>=` 语义时，前者对应 `promptTokensBelow: N + 1`，后者对应
`promptTokensAtLeast: N + 1`。不换算会在阈值那一个 token 上判错档。

### 2.8 主流实现：不是只标售价，`imageOutput` 走「子集数量 + 独立单价」

**采集**：LiteLLM 主干源码，`litellm/cost_calculator.py` 与
`litellm/litellm_core_utils/llm_cost_calc/utils.py`、`pricing_bridge.py`（2026-12-02 读取）。
选择它的理由：它是目前最完整的开源多 provider 计价层，且刻意保持
「价目表 + 算法」两层分离，正好是我们 `specs.js` / `engine.js` 的同类问题。

#### 2.8.1 `imageOutput` 的语义：数量是子集，单价是独立维度

`utils.py::_billed_completion_tokens` 原文逻辑：

```python
if usage.completion_tokens_details is None:
    return CompletionTokensDetailsResult(text_tokens=usage.completion_tokens, image_tokens=0, ...)
details = parse_completion_tokens_details(usage)
other_tokens = reasoning + audio + image + video
if details["text_tokens"] != 0:
    return details                                # 厂商已给分解 → 直接采信
if other_tokens > 0:
    return {**details, "text_tokens": max(0, usage.completion_tokens - other_tokens)}
```

**`completion_tokens` 是总量，`image/audio/video/reasoning` 都是它的子集**：
缺分解时用**减法求余**，绝不重复计。输入侧同一模式
（`_billed_prompt_tokens`：`text = prompt - cache_hit - cache_creation - audio - image - video`）。

但单价是**独立维度**，不是二选一：

```python
_IMAGE_TOKEN_RATE_KEYS = (
    "input_cost_per_token", "output_cost_per_token",
    "input_cost_per_image_token", "output_cost_per_image_token",
)
```

另有 `output_cost_per_reasoning_token`、`cache_read_input_image_token_cost`。

**这直接解决了我们 A/B 的对立**：两者不是备选方案，而是同一套设计的两半——
**数量从 `output` 里切出来（A），单价用独立字段（B）**。我们的
`RateTable.tokens.imageOutput` 恰好已经是这个形状，只需要把 `Usage` 侧约束成子集。

#### 2.8.2 宿主实现的对照：同为子集，差在失败行为

`~/.dsh/profiles/node_modules/@earendil-works/pi-ai/dist/models.js:704-717` 原文：

```js
const longWrite = usage.cacheWrite1h ?? 0;
const shortWrite = usage.cacheWrite - longWrite;
// Image models price image tokens at `imageOutput` and the rest of output at `output`. Without the
// provider's split, all output counts as image tokens: the image price never undercharges.
const imageRate = model.cost.imageOutput;
const imageTokens = imageRate === undefined ? 0 : Math.min(usage.output, usage.imageOutput ?? usage.output);
usage.cost.input  = (rates.input / 1000000) * usage.input;
usage.cost.output = (rates.output * (usage.output - imageTokens) + (imageRate ?? 0) * imageTokens) / 1000000;
```

| 方面 | 宿主 pi-ai | LiteLLM | 我们 |
|---|---|---|---|
| 数量语义 | `output` 的子集 | `completion_tokens` 的子集 | 同（`imageOutput <= output`） |
| 单价来源 | `cost.imageOutput` | `output_cost_per_image_token` | `rates.tokens.imageOutput` |
| `imageOutput > output` | `Math.min` **静默截断** | `max(0, …)` **静默补零** | **`PRICING_INVALID_USAGE` 报错** |
| 无 `rates.imageOutput` | 全部 output 按文本价 | 全部按文本价 | 全部按 `output` 计 |
| 有图价、但用量无拆分 | **全部按图片价**（宁可多收） | 全部按文本价 | 按 `output` 计（不能假设全是图） |

**宿主那两个 `??` 的方向要分清**：`imageRate === undefined` 时 `imageTokens = 0`，
全部按文本价；只有**有图价而用量没给拆分**时，`usage.imageOutput ?? usage.output`
才退化成「全部算图」。后者是保守选择（图价通常更高），与 LiteLLM 正好相反
（同样情形全按文本）。**两边都不能抄**——我们报错或按 `output` 计。

**我们选择报错而非截断**：宿主与 LiteLLM 都是「流式场景下不能抛异常」的运行时，
只能静默兜底；账本是事后核算，静默截断会把上游的字段错误变成一笔查不出原因的金额差。

#### 2.8.3 `cacheDuration`：缺失时按基础价，不返回空

`utils.py::calculate_cache_writing_cost`：

```python
tokens_by_ttl = {"5m": …, "30m": …, "1hr": …, "12hr": …}
unattributed_tokens = max(cache_creation_tokens - sum(tokens_by_ttl.values()), 0)
return unattributed_tokens * cache_creation_cost + sum(
    (tokens or 0) * cache_creation_cost_by_ttl.get(ttl, cache_creation_cost)
    for ttl, tokens in tokens_by_ttl.items()
)
```

**没有 TTL 明细的量按基础写入价计**（`get(ttl, base_rate)` 的默认值），
绝不会因为缺失而变成 `None`。`_CACHE_WRITE_RATE_KEYS` 把四种 TTL 映射到单价键：
短存活两档共用基础价键，长存活两档各指向一个独立键
（`cache_creation_input_token_cost_above_1hr` 等）。

> 注意 Anthropic 的 1h 写法与宿主不同：宿主写死 `rates.input * 2`（`models.js:717`），
> LiteLLM 用独立键 `cache_creation_input_token_cost_above_1hr`。
> 我们的 `cacheDuration` + `Modifier.appliesTo` 能表达后者，前者是它的特例。

#### 2.8.4 三个独立印证

我们的结论有三条在 LiteLLM 里找到了同构实现，构成第三方交叉验证：

| 我们的结论（本证据出处） | LiteLLM 对应实现 |
|---|---|
| 倍率组合顺序无关（§3.1） | `BilledTokenRates.scaled(multiplier)`，`uplift × geo × speed` 标量连乘 |
| 分段阈值「严格大于」（§2.3） | `_INCLUSIVE_THRESHOLD_PROVIDERS = {"xai"}`：只有 xAI 用含等号，其余 `prompt_tokens > threshold` |
| 多档取**最高**跨越，非首个命中（§2.2） | `max(..., key=_parse_above_token_threshold)` |

#### 2.8.5 LiteLLM 有而我们没有的

| 维度 | LiteLLM 做法 | 我们的状态 |
|---|---|---|
| 厂商自报成本优先 | `billed_usage_cost(...) is not None` 时直接用，再用本地价目表**按比例拆分** input/output | 不做（M1 读的是宿主 usage，没有自报金额） |
| 按秒 / 按页 / 按字符 / 按次 | `_NON_TOKEN_RATE_FIELDS` + `ocr_cost_per_page` 等 | 已有等价物：`external.*` 命名空间 |
| 区域 / FedRAMP / 端点倍率 | 三个独立 `*_uplift_multiplier`，均为标量乘 | 已有：`Modifier`（`residency` 条件） |
| TTL 分档（短 / 长存活多档） | `_CACHE_WRITE_RATE_KEYS` | 字段已有，M1 无数据源 |
| 模态级缓存价 | `cache_read_input_image_token_cost` 等 | 未做（M1 无数据） |

#### 2.8.6 它没有的：精度

LiteLLM **全程 `float` USD**，且核心已迁到 Rust（`RustPrices(...).calculate(...)`，
Python 只剩 `pricing_bridge.py` 的文档桥接）。它没有任何等价于
`exactPriceOf` 的「精确重算」能力，也不拒绝非整数用量。

**所以 §4 的微单位 + BigInt 分数结论没有可抄的参考，是我们自证的。**
这不是缺陷——LiteLLM 的目标是「在线计价」，我们的目标含「事后对账」，需求不同。

### 2.9 两个 P0 的语义决策

按 §2.8 的调研，`04-DATA.md` 的两处定义收敛如下。

#### 2.9.1 `imageOutput` 走「子集 + 独立单价」

```
usage.tokens: {output: 1000, imageOutput: 300}
rates.tokens: {output: 10, imageOutput: 25}

正确： (1000 - 300) × 10 + 300 × 25 = 7000 + 7500 = 14500
错误： 1000 × 10 + 300 × 25      = 10000 + 7500 = 17500   ← 多算 3000（20%）
```

约束 `imageOutput <= output`，越界报 `PRICING_INVALID_USAGE`。

**缺陷对照表**（当前 `termsOf` 把两者当并列维度，正是上面「错误」那一行）：

| output | imageOutput | 并列计价（现状） | 子集计价（正确） | 多算 |
|---|---|---|---|---|
| 1000 | 1000 | 60 000 | 50 000 | +10 000（20%） |
| 1000 | 300 | 25 000 | 22 000 | +3 000（13.6%） |
| 1000 | 0 | 10 000 | 10 000 | 0 |
| 500 | **2000** | 105 000 | 25 000 | **+80 000（320%）** |

单价按宿主 `imageRate = 50`、`rate.output = 10` 复算。最后一行在现行实现下
不报错而是静默放大——这是必须加约束的直接理由。

**修法**：`usage` 校验阶段拒绝 `imageOutput > output`；`termsOf` 把
`tokens.imageOutput` 从独立项改为 `output` 的拆分项（`output - imageOutput` 走 `output` 价）。

#### 2.9.2 `cacheDuration` 缺失时不约束

```
conditionMatches: cond.cacheDuration != null && cond.cacheDuration !== ctx.cacheDuration → false
```

宿主不提供 `cacheWrite1h`，`ctx.cacheDuration` 恒为 `undefined`。现行写法下：
**规则里只要写了 `cacheDuration`，该规则永不命中**，它提供的单价随之消失，
若该行无其他规则兜底则报 `PRICING_NO_RULE`，`cost = null`。

改成「缺失时不约束」（§2.8.3 的取向）后，最坏情况是「按基础价计」——
金额可能偏高或偏低，但**账本有数**，且可以事后按 TTL 数据回填。

**两条的净影响**：前者是**已发生的多算**（影响金额正确性），
后者是**潜在的全行丢失**（影响覆盖率）。前者更紧急。

### 2.10 缓存价缺失不能按 `input` 替代

原设计（02 R-6、03 归一化契约、04 示例 ⑤）规定：快照缺 `cacheRead`/`cacheWrite`
单价时，按 `input` 价替代，标 `provenance.pricing = { from: 'substituted',
substitute: 'input-price', bias: 'over' }`。

**这条规定有两个错误，都来自方向判断反了。**

#### 2.10.1 文档里的倍数关系写反了

原文写「实测 `cacheRead` 常为 `input` 的 5–10 倍」，据此认为替代偏差很大。
实际相反：**`input` 是 `cacheRead` 的 5–50 倍**。

| 模型 | input | cacheRead | input ÷ cacheRead | 替代后高估 |
|---|---|---|---|---|
| `claude-haiku-5-5` | 0.1 | 0.01 | **10×** | +900% |
| `claude-sonnet-5-5` | 2 | 0.1 | **20×** | +1900% |
| `gemini-4-neon` | 3 | 0.15 | **20×** | +1900% |
| `glm-5.3-flash` | 0.15 | 0.03 | **5×** | +400% |
| `deepseek-v4.1-flash` | 0.15 | 0.003 | **50×** | +4900% |
| `deepseek-flash` | 0.3 | 0.006 | **50×** | +4900% |

方向写反不影响「偏差大」这个结论，但影响**为什么大**：
不是「缓存比输入贵」，而是「缓存便宜得多，用它换 input 价等于凭空涨价」。

#### 2.10.2 偏差方向不总是 `over`

`bias: 'over'` 这个声明在 `cacheWrite` 上不成立：Haiku 的 `cacheWrite` 价（0.125）
**高于** `input` 价（0.1），替代后反而低估。

| 路线 | 真实 | 全替代后 | 偏差 |
|---|---|---|---|
| `deepseek-account/deepseek-flash` | $0.979251 | $17.899576 | **+1728%** |
| `commandcode/deepseek/deepseek-v4.1-flash` | $0.554818 | $5.996067 | **+981%** |
| `commandcode-claude/claude-sonnet-5-5` | $5.124103 | $16.742024 | +227% |
| `commandcode/google/gemini-4-neon` | $0.560199 | $1.001952 | +79% |
| `commandcode/z-ai/glm-5.3-flash` | $0.011624 | $0.020763 | +79% |
| `commandcode-claude/claude-haiku-5-5` | $0.005363 | $0.004377 | **−18%** |
| **合计** | **$7.235358** | **$41.664759** | **+476%** |

复现方法与 §4.6 相同（同一批 749 条真实 usage），只把缓存维度的单价换成 `input` 价。

**96% 的行受影响**（749 里 723 条）——这不是边缘情况。

#### 2.10.3 为什么必须改成「不产生金额」而不是「标记后放行」

原来的理由是「`substituted` 偏差方向已知，且不阻断任何能力，可由对账修正」。
但 `capabilities()` 实测结果是：

```js
substituted 行 → costStatistics: true, reconciliation: true
```

也就是说 **+476% 会直接进 KPI-1 和 KPI-2**。对账修正的前提是「偏差有界且可识别」，
但 1728% 的偏差已经让「修正」退化成「重算」，那么当初算这个数就没有意义。

**改为**：缓存价缺失 → `PRICING_UNPRICED_USAGE`，`pricing = null`，`cost = null`，
`provenance.pricing = { from: 'unavailable', reason: 'PRICING_UNPRICED_USAGE', recoverable: true }`。
补上单价后可回填（`recoverable: true` 保留）。

**「没有数」优于「错得离谱的数」**：空行在覆盖率里立刻可见（KPI-1 分母），
而一个高了 17 倍的数会安静地待在统计里。

#### 2.10.4 影响范围

| 文件 | 原表述 | 改为 |
|---|---|---|
| 02 R-6 | 缓存价缺失按 input 替代，`bias: 'over'` | 不替代，报 `PRICING_UNPRICED_USAGE` |
| 03 归一化契约 | 记账按 `input` 价替代并标 `substituted` | 不得用 `input` 价替代 |
| 04 示例 ⑤ | `cost.micro: 412` + `substituted` | `cost: null` + `unavailable` |
| 04 §3 `substituted` 说明 | 「如缓存价缺失按 input 价」 | 「如读取旧版快照，`bias: 'unknown'`」 |
| 06 RUNBOOK | `substituted` 可接受 | 区分旧快照降级与缺缓存价 |

引擎侧**无需改动**——它本来就是报错（`PRICING_UNPRICED_USAGE`）。
这次是文档向实现对齐，而不是反过来。

## 3. 倍率组合的边界：跨规则越界是真缺陷

### 3.1 顺序无关性：成立

乘法可交换，但要验证浮点实现没破坏它。8 个倍率 `[1.1, 0.5, 2, 1.25, 0.9, 1.15, 0.85, 1.05]`：

| 组合 | 结果（微） |
|---|---|
| 正序 | 889 096 |
| 逆序 | 889 096 |

**完全相同**。40 层 `1.1` 连乘下，有理数结算的精确值也与 `11^40/10^40` 交叉相乘相等。

### 3.2 `PRICING_RULE_CONFLICT` 的检测边界：已足够

冲突检测只看「同一单价键被两条命中规则提供」，与倍率无关，因此
倍率叠加不会触发冲突。实测：Haiku 的 `batch × residency × fast`（三倍率 +
两条互斥分段规则）通过；DeepSeek 的 token 规则 + 搜索规则并列通过。

### 3.3 `appliesTo` 缺省会越界——**实测发现的真缺陷**

**反例**：DeepSeek 谷时 0.5× 若写成 `modifier`（而非独立规则），
`appliesTo` 缺省时会把**另一条规则**提供的 `call.search` 也打折：

```
token 规则: rates.tokens {input: 0.3, output: 1.2}, modifiers [{off-peak, 0.5}]
搜索规则:   rates.external {call.search: 750}            ← 没有 modifier

输入: 1e6 input + 1e5 output + 1 次搜索，谷时

正确值: (1e6×0.3 + 1e5×1.2)×0.5 + 750 = 210000 + 750 = 210750
实际值: 210375                                          ← 搜索被打了 5 折
effective.external['call.search'] = 375                 ← 应为 750
```

**漏算 375 微美元**（`375/210750 = 0.18%`）。若搜索费占比更高，误差会成比例放大。

### 3.4 修复：作用域收窄到「本规则提供的键」

`appliesTo` 缺省的语义由「快照里的全部键」改为「**本规则**提供的全部键」。
实现上给每个单价键记住提供它的 `ruleId`，修正项只在 `m.rule === providerRuleId` 时生效：

```js
function modsFor(plan, keyPath, ruleId) {
  return plan.active.filter((m) => m.rule === ruleId && appliesToKey(m, keyPath))
}
```

即使 `appliesTo` 显式列出跨规则的键，第二道闸也不放行（见测试
「appliesTo 显式列出跨规则的键也不生效」）。

### 3.5 倍率作用于 `external`：可用

`external.call.search: 1000` 加 `bulk 0.8×` → 5 次 = 4000 微，`effective` 为 800。
作用域与 token 键走同一套路径，无特殊分支。

## 4. 数值精度的边界：反推法不精确，通道本身够用

### 4.1 `exactPriceOf` 从 `micro` 反推是错的——**实测发现的真缺陷**

旧实现先 `priceOf` 得到已舍入的 `micro`，再乘以分母反推分子：

| 输入 | `priceOf` | 旧 `exactPriceOf` | 真值 |
|---|---|---|---|
| 0.7 微 × 1.1 × 1 token | 1 | **10/10 = 1** | **77/100 = 0.77** |
| 0.15 微 × 1 token | 0 | 0 | 0.15 |
| 0.15 微 × 7 token | 1 | 1 | 1.05 |

`0.7 × 1.1` 那一行**偏差 30%**。这不是舍入误差，而是「拿舍入后的值再舍入一次，
然后声称精确」。对账若用它，会把记账误差误判成账单差异。

**修复**：`exactPriceOf` 与 `priceOf` 共用 `buildPlan` + `settleExact`，
全程 BigInt 分数、最后一次除法，**不再从 `micro` 反推**。

### 4.2 `findRational` 的盲区：3/27 条真实单价还原失败

用「试分母 ≤ 10000」还原浮点，对 27 条真实官方单价：

| 单价 | 用途 | `findRational` | `rationalOf` |
|---|---|---|---|
| `0.00075` | DeepSeek 搜索/抓取（每次 $0.75/1000） | ✗ null | ✓ 3/4000 |
| `0.000225` | OCR（每页 $0.225/1000） | ✗ null | ✓ 9/40000 |
| `0.000045` | TTS（每字符 $0.45/10000） | ✗ null | ✓ 9/200000 |
| 其余 24 条 | 常规 per-token | ✓ | ✓ |

**失败的都是「按次/按页/按字符」这类量级很小的单价**——恰好是 `external` 计量最需要的。
它们天然以十进制书写，所以改用「按 `toString()` 的十进制表示拆分数位」可精确还原：

```js
rationalOf(0.00075)  // → { num: 3n, den: 4000n }
rationalOf(1e-7)     // → { num: 1n, den: 10_000_000n }
```

`findRational` 保留为「人为可读近似」，精确重算统一走 `rationalOf`。

### 4.3 长链分母膨胀：真实存在，但不构成实际风险

40 层 `1.1` 连乘的精确结果是 `11^40 / 10^40`，分母 `1e40`。BigInt 无可表示上限，
但**转回 double 会溢出**：`Number(10n**40n)` 得到 `1e40`（本身是有限数，
但 `numerator` 已达 `3.2e41`，比值仍精确）。

实测：40 层后 `numerator/denominator` 与真值 `0.7 × 1.1^40` 的相对误差 **0**（交叉相乘相等）。

实际配置里倍率不会叠 40 层（Anthropic 最多 4 个：缓存 × 批量 × 地域 × 加速），
**分母膨胀不是实际风险**。仍保留 BigInt 是因为它让「精确」这件事无条件是成立的。

### 4.4 `Number.MAX_SAFE_INTEGER` 边界：余量 1.5 亿倍

| tokens | 单价 | `micro` | 期望值 | 安全 |
|---|---|---|---|---|
| 4 000 000 | 15 | 60 000 000 | 60 000 000 | ✓ |
| 4 000 000 | 100 | 400 000 000 | 400 000 000 | ✓ |
| 1e9 | 100 | 1e11 | 1e11 | ✓ |
| 1e12 | 100 | 1e14 | 1e14 | ✓ |
| 1e14 | 100 | 1e16 | 1e16 | ✗ 超 2^53 |
| 9.1e15 | 1 | 9.1e15 | 9.1e15 | ✗ 超 2^53 |

- `Number.MAX_SAFE_INTEGER = 9 007 199 254 740 991`（≈ 9.0e15 微 = **90 亿美元**）
- 最贵的单行现实场景：4M input × $15/1M = **6e7 微 = $60**，距上限 **1.5 亿倍**
- 溢出只在 `tokens × 单价 > 9e15` 时发生，即单行 **90 亿美元**——远超任何真实请求

**结论**：不需要改单位（与 ADR-0011 §3a 的结论一致），但需要在 schema 侧拒绝
`micro` 超出安全整数的行，避免静默丢精度。

### 4.5 用量校验：负数与非整数被拒绝

旧实现对 `input: -100` 返回 `-100`，对 `input: 1.5` 返回 `2`（静默取整）。
新增 `PRICING_INVALID_USAGE`：用量必须是**非负安全整数**，否则拒算。
理由：token 计数没有小数，静默取整会让账本与站点账单产生无法解释的偏差。

### 4.6 真实对话验证：微单位舍入的实际误差

上面的边界都是构造用例。这一节用**真实对话数据**回答「微单位够不够」，
并纠正 ADR-0011 §3a 里三个没有出处的数字。

**方法**（`python3 scripts/probe-micro-rounding.py`）：取 `~/.dsh/sessions` 全部会话的
**749 条带 usage 事件**（23 个会话），按 §2.7 的结论用 `(provider, model)` **二元组**查真实官方单价
（`commandcode` / `commandcode-claude` 取 Command Code 内置目录，`deepseek-account` 取 pi-ai 目录），
用 `Fraction` 精确算每行成本，再与「逐行舍入到微单位」比较。**749 条全部可计价，0 条跳过。**

| 指标 | 实测值 |
|---|---|
| 真实精确合计 | `7 235 357.981` 微 = **$7.235358** |
| 逐行舍入后合计 | `7 235 352` 微 = **$7.235352** |
| **净偏差**（Σ精确 − Σ舍入） | **+5.981 微 = +$5.981e-6** |
| **绝对误差和** | **184.643 微 = $1.847e-4** |
| 净偏差 / 总额 | **8.27e-7** |
| 单行归零 | **0 行** |
| 最大单行误差 | **恰好 0.5 微** |

按 `(provider, model)` 分解：

| 路线 | 行数 | 精确 | 舍入 |
|---|---|---|---|
| `commandcode-claude/claude-sonnet-5-5` | 17 | $5.124103 | $5.124104 |
| `deepseek-account/deepseek-flash` | 276 | $0.979251 | $0.979248 |
| `commandcode/google/gemini-4-neon` | 2 | $0.560199 | $0.560199 |
| `commandcode/deepseek/deepseek-v4.1-flash` | 436 | $0.554818 | $0.554817 |
| `commandcode/z-ai/glm-5.3-flash` | 17 | $0.011624 | $0.011621 |
| `commandcode-claude/claude-haiku-5-5` | 1 | $0.005363 | $0.005363 |

**样本会随宿主会话增长**：本节初版是 715 条，现为 749 条（新增 34 条来自
`commandcode/deepseek-v4.1-flash`，从 402 涨到 436）。两个样本的结论方向完全一致，
只有绝对金额随行数增长。

**三处纠正**（原 ADR-0011 §3a 的说法 → 实测）：

| 原说法 | 实测 | 性质 |
|---|---|---|
| 「30 天约 `$9.75e-6`」 | 净偏差 `$5.981e-6`，绝对误差和 `$1.847e-4` | 原数字**无出处**，是估算 |
| 「少数单价单行会归零」 | **749 条里 0 条归零** | 把**理论可能**误写成**实测现象** |
| 「误差是 1 美分的 `9.75e-4` 倍」 | 净偏差是 1 美分的 `5.98e-4` 倍 | 随上一个数字一并修正 |

**误差的结构**：最大单行误差全部**恰好 0.5 微**，来源是 `.5` 的舍入平局而非浮点噪声：

```
seq 922: 精确 1 127 130.5000 → 1 127 131  误差 0.5000
seq 952: 精确    65 836.5000 →    65 837  误差 0.5000
seq 130: 精确       580.5000 →       581  误差 0.5000
seq 751: 精确     3 151.5000 →     3 152  误差 0.5000
```

这直接印证了 §4.1 的方向：**只有保留有理数，才知道自己在不在平局边界上**。

**净偏差为什么比绝对误差和小约 31 倍**（5.981 vs 184.643）：`.5` 平局统一「远离零」进位，
不自我抵消；其余行的误差方向随机，互相抵消。所以对账只应看**净偏差**（`5.98e-4` 个账单粒度），
绝对误差和只是「误差全部同向」时的理论上界。

**归零的真实条件**：需要「单维度用量 × 单价 < 0.5 微」。单价 `$0.003/1M` 时该维度用量需低于约
**167 token**；真实请求的 `cacheRead` 动辄上万，到不了这个量级——这就是 749 条里 0 归零的原因。

**结论**：微单位够用，不改纳单位（与 ADR-0011 §3a 结论一致，但依据换成实测）。

### 4.7 引擎与真实数据的逐行一致性

上面 §4.6 比对的是「Python 精确值 vs 逐行舍入」；这里换成**引擎本身**跑同样的真实数据，
确认 `priceOf` / `exactPriceOf` 与独立实现的结论一致。

复现：

```sh
python3 scripts/export-real-usage.py --out /tmp/real-usage.json
REAL_USAGE_JSON=/tmp/real-usage.json node --test packages/cost-router/test/
```

| 校验项 | 结果 |
|---|---|
| 真实行数（能配到单价的） | **749**（全部） |
| 引擎逐行 `\|micro − 精确值\|` | 全部 **≤ 0.5 微**，0 行越界 |
| `priceOf` 与 `exactPriceOf` 是否给出同一 `micro` | **749/749 一致** |
| 引擎合计 vs Python 逐行舍入合计 | `7 235 352` vs `7 235 352` 微，**完全相等** |
| 单行归零 | **0** |
| 最大单行 | `1 127 131` 微 = **$1.127131**（远低于安全整数） |
| 同一模型名换 provider 金额是否改变 | **改变**：`commandcode=1 983` 微 vs `openrouter=670` 微 |

**这条用例锁死了 provider 作用域**：同一行真实 usage（`deepseek/deepseek-v4.1-flash`），
用 `commandcode` 的快照算出 `1 983` 微，用 `openrouter` 的快照算出 `670` 微，
**差 2.96 倍**。只按模型名取价时，取到哪一家是随机的。

**关于「缺 cacheRead 单价」的用例**：它验证的是引擎行为——故意去掉 cacheRead 单价后，
引擎报 `PRICING_UNPRICED_USAGE` 而不是按 0 计。这个用例**不再声称 GLM 缺价**
（那是本证据初版按模型名误取 nvidia 全零分支得出的错误结论，已在 §2.7 纠正）。

### 4.8 这套验证的边界：一致性检验，不是账单对账

**必须说清楚 §4.6 / §4.7 能证明什么、不能证明什么**，否则会被误读成「成本已经验证准确」。

**不能证明的**：宿主 usage **不含任何成本字段**。对 `~/.dsh/sessions` 全部事件的
字段全集统计，`usage` 只有五个键：

```
inputTokens / outputTokens / totalTokens / cacheReadTokens / cacheWriteTokens
```

带 `cost` / `costUsd` 的行数为 **0**。因此无法把引擎结果与厂商账单比对，
也就无法验证「单价选对了」。

**能证明的**：引擎的**算术**正确。同一批真实用量，Node 引擎与 Python `Fraction`
独立实现给出**完全相同**的合计（`7 235 352` 微），逐行偏差都 ≤ 0.5 微。
这排除了「算法实现错误」与「舍入策略错误」两类问题。

**尚未验证的三项**：

| 项 | 现状 | 风险 |
|---|---|---|
| 单价是否与真实账单一致 | 从 `@commandcode/harness` 与 pi-ai 目录手工抄录 | 目录价 ≠ 实际结算价（折扣、返点、阶梯） |
| `deepseek-flash` 峰谷 | 历史行没有窗口信息，统一按目录峰时价 | 若实际有谷时请求，该部分金额偏高约 50% |
| `cacheWrite` 单价 | Claude 路线按 `cacheWrite=2.5` 常量 | 实际 5m/1h 价不同，宿主不透出 TTL |

**结论**：一致性检验通过，误差结构符合理论预期（最大 0.5 微、净偏差 8.27e-7），
但**「算得准不准」仍需一份真实账单才能回答**。

## 5. 对设计的净影响

| 项 | 改前 | 改后 | 依据 |
|---|---|---|---|
| `cacheWrite` 语义 | 「四者互斥并列」（无出处） | **本次新建量**，附 727/727 + 前缀递增 + 下降反证 | §1 |
| `Modifier.appliesTo` 缺省 | 作用于快照全部键 | **只作用于本规则提供的键** | §3.3 漏算 375 微 |
| `exactPriceOf` | 从舍入后的 `micro` 反推 | **从源用 BigInt 分数重算** | §4.1 偏差 30% |
| 有理数还原 | 试分母 ≤ 10000 | **十进制精确还原**（`rationalOf`） | §4.2 3/27 失败 |
| `RateTable.tokens.imageOutput` | 无 | **新增** | §2.1 70 个模型在用 |
| `Usage.tokens.imageOutput` 语义 | 与 `output` 并列 | **`output` 的子集**，越界报错 | §2.9.1 并列计最多多算 320% |
| `RateCondition.cacheDuration` | 当作可用条件；缺失即不命中 | **保留；缺失时不约束** | §2.9.2 缺失即不命中会让整行 `cost = null` |
| 用量校验 | 无 | **`PRICING_INVALID_USAGE`** | §4.5 |
| 分段条件 | `promptTokensAtLeast/Below` | **不变**，口径与宿主 `inputTokens` 一致 | §2.2 |
| 价的作用域 | `(accountId, model)` | **`(accountId, provider, model)`** | §2.7 276/281 单价不一致 |

## 6. 仍未验证 / 已知限制

- `imageOutput` 无数据源：宿主不产出该用量，插件 M1 无法采集。
  语义已按 §2.9.1 定死（子集 + 独立单价），一旦宿主提供即可直接用。
- `cacheDuration` 无法求值：宿主不透出 `cacheWrite1h`（pi-ai 内部有，`mapUsage` 丢弃）。
  求值语义已按 §2.9.2 定为「缺失时不约束」，因此不会误伤，但也无法区分 TTL 档。
- 负单价（退款/补贴）未支持：`RateTable` 未校验符号，实际站点未见。
- 未测 2 层以上 `tiers`：目录里最多 2 层，3 层以上的互斥条件写法未验证。
- `deepseek-flash` 的峰谷价：历史行没有记录窗口，本次统一按目录的峰时价计算，
  实际谷时是它的一半。这只影响本证据的绝对金额，不影响偏差的相对结论。
- §2.8 只读了一家开源实现（LiteLLM）。OpenRouter / Langfuse / Helicone 的
  计费层未调研——它们更偏「用量聚合」而非「单价算法」，与我们的问题不同层。
- LiteLLM 的计价核心已迁至 Rust（`litellm/rust/crates/cost/src/price/meter.rs`），
  §2.8 读到的是 Python 桥接层与桥接前的实现。若需逐行核对结算顺序，需读 Rust 源码。
