# M1 计价形状调研

**采集日期**：2026-12-01
**用途**：为 `PriceEntry` / `PriceBasis` / `Cost` 的抽象层次提供事实依据（对应 Q-4 的上游输入）
**方法**：直接读取厂商官方定价页；第三方聚合页仅用于交叉验证。

## 1. 结论先行

现有设计只有 `input` / `output` / `cacheRead` / `cacheWrite` 四个标量单价，加一个 `discountFactor`。真实计价有**五个维度**无法表达：

| # | 维度 | 真实例子 | 现有设计 |
|---|---|---|---|
| 1 | **价格随请求长度分段** | Gemini Pro >200K、Claude Haiku 5.5 >100K 用更高单价 | ❌ 单价与用量无关 |
| 2 | **乘性修正可叠加** | Anthropic：缓存 × 批量 × 地域 × 加速，各自独立相乘 | ❌ 只有一个 `discountFactor` |
| 3 | **非 token 计量单位** | 搜索按次、OCR 按页、TTS 按字符、ASR 按小时 | ❌ `tokens` 无位置 |
| 4 | **同一字段分档** | 缓存写 5 分钟 1.25×、1 小时 2× | ❌ `cacheWrite` 是单值 |
| 5 | **记账单位可换算** | CCU（$0.01/个）、站点积分 | 🔶 `credits`/`usd` 二选一，无换算 |

## 2. DeepSeek

来源：`https://api-docs.deepseek.com/quick_start/pricing/`

| 项 | 形状 |
|---|---|
| 峰谷 | 谷时正好是峰时的 **0.5×**；峰时 = 01:00–04:00、06:00–10:00 UTC，周一至周五，排除中国法定假日 |
| 缓存 | 命中/未命中两个独立单价（Flash：$0.003 vs $0.15，比值 **0.02×**） |
| 搜索 API | **每 1000 次** $0.75 —— 与 token 无关 |
| Fetch API | 每 1000 次 $0.75 |
| 文件解析 / OCR | **每 1000 页** $0.225 |
| TTS | 每 **10000 字符** $0.45 |
| ASR | 每 **小时音频** $0.116 |

**要点**：一个厂商内部就同时存在「时段倍率」「缓存分档」「按次/按页/按字符/按小时」四种形状。

**扣费顺序**：赠金（granted balance）优先于充值余额 —— 这影响池归属，不是价格。

## 3. Anthropic

来源：`https://platform.claude.com/docs/en/about-claude/pricing`

### 乘性修正（可叠加）

| 修正项 | 倍数 |
|---|---|
| 缓存写 5 分钟 | 1.25× 输入价 |
| 缓存写 1 小时 | 2× 输入价 |
| 缓存读 | 0.1×（新型号 0.025×–0.05×） |
| Batch API | 双方向 **0.5×** |
| 地域 `inference_geo: us` | **1.1×**（作用于全部 token 类别） |
| Fast mode | 输出提速 2.5×，价格翻倍（Opus 5.5：$4→$8 输入，$20→$40 输出） |

官方原话：「These multipliers **stack** with other pricing modifiers, including the Batch API discount and data residency.」

### 长度分段

- Claude Haiku 5.5：prompt ≤100,000 tokens 时 $0.10/MTok，**>100,000 时 $0.50/MTok**（5×）。
- **按请求逐次判定**：一次请求超过阈值就整条按高价计，且已发生的请求不改写。
- `prompt length` 计入 cache read 与 cache write。

- Claude 4.6+ 的 1M 上下文**不分段**（900K 请求与 9K 请求同价）—— 说明分段是逐模型策略，不能全局假设。

### 非 token 计量

| 项 | 单位 |
|---|---|
| Web search | **$10 / 1000 次** |
| Code execution | **$0.05 / 小时 / 容器**（含每月 1550 小时免费） |
| Session runtime | **$0.08 / 会话小时**，毫秒计量 |

### 记账单位

Claude Platform on AWS / Microsoft Foundry 用 **CCU（Claude Consumption Unit）**：
- 固定 **$0.01 USD / CCU**
- 先把 token 用量按 USD 计价，再除以 0.01 换成 CCU
- 折扣体现为「少记 CCU」，不改 CCU 单价

这正是「积分可换算成金额」的实际形态。

## 4. Google Gemini

来源：`https://onpremisia.com/llm-api-pricing/google`（官方页为 JS 渲染，取聚合页交叉验证）

- **仅 Pro 层级**有上下文分段：约 200K tokens 以上，输入与输出单价同时提高。
- Flash / Flash-Lite 为**统一单价**。
- 上下文缓存按输入价的一小部分计费，另有大块缓存的**存储费**（按时间）。
- Batch 档位有异步折扣。

**要点**：分段是**逐模型**属性，同一厂商不同档位策略不同。

## 5. 对设计的直接影响

### 5.1 价格不是标量，是「条件 → 单价」的规则集

同一模型在下列条件下单价不同：

```
(model, accountId, promptTokens ≥ 阈值?, 时段, 批量?, 加速?, 地域?, 缓存时长?)
```

现有 `PriceEntry` 是「一个模型一行标量」，无法承载。必须改成**规则列表 + 首条命中**。

### 5.2 修正必须是具名倍率链，不是单个系数

`discountFactor: number` 只能表达一个折扣。真实需要：

```ts
modifiers: [
  { name: 'cache-write-1h', factor: 2 },
  { name: 'batch',          factor: 0.5 },
  { name: 'residency-us',   factor: 1.1 },
]
```

且**必须留痕**——对账时要知道这个价是怎么算出来的，不能只有一个结果数字。

### 5.3 用量是多维向量，token 只是其中一维

```ts
usage = {
  'token.input': 1200,
  'token.output': 300,
  'call.search': 1,
  'page.ocr': 12,
}
```

### 5.4 金额必须带「原币种 + 可选换算」

`Cost.unit: 'credits' | 'usd'` 的二选一不够：

- 每个池有自己的记账单位（USD / CCU / 站点积分）
- 换算率已知时给 `asUsdMicro` 用于跨池比较
- 换算率未知时 `asUsdMicro` 缺省，该行**不能参与跨池总额**——这正好复用 R-6a 的 `unavailable` 语义

### 5.5 分段计费的行，成本不能事后重算

Anthropic 明确「earlier requests keep the prices they were billed at」。所以账本行必须记录**当时命中的规则标识**，而不能只记 `snapshotRef`。否则价格表更新后无法还原。

## 6. 不采纳的做法

| 做法 | 为什么不行 |
|---|---|
| 把 `credits` 改名为 `points` | 只是换名，仍无法表达「按次」与「按页」 |
| 加一个 `extraCost` 数字字段 | 丢失单位，无法核对，也无法按类别切片 |
| 用 `discountFactor` 连乘塞进一个数 | 丢失具名修正，对账时无法解释差异来源 |
| 每个厂商写一个适配器分支 | 每接一家改一次核心类型，违反 R-6 的「新增来源不改规则」 |

## 7. 待办

- [ ] 把 §5 落成 `04-DATA.md` 的新类型（`RateRule` / `Usage` / `Money`）
- [ ] `03-INTERFACE.md` 的定价源配置需要能表达规则集
- [ ] Q-4 的真实站点比对，按新结构验证至少两家的解析结果
