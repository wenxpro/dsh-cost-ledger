# M1 宿主 usage 与事件形状验证

**采集日期**：2026-12-01
**宿主版本**：dsh 0.2.2-rc.5
**样本**：`~/.dsh/sessions/**/session.v4.jsonl.zstd`，80+ 会话，单个会话 611 事件
**方法**：`zstd -dc` 解压后逐行解析 JSON，对字段做全量断言而非抽样

## 1. usage 真实形状

三种键组合，全部来自 `assistant/message`：

| 键组合 | 出现会话数 |
|---|---|
| `cacheReadTokens, inputTokens, outputTokens, totalTokens` | 15 |
| `inputTokens, outputTokens, totalTokens` | 5 |
| `cacheReadTokens, cacheWriteTokens, inputTokens, outputTokens, totalTokens` | 2 |

**没有** `reasoningTokens`。原设计里 `usage.tokens.reasoning` 是**凭空的字段**。

## 2. 验证 1：`inputTokens` 是否含 cache —— 通过

关键断言：`totalTokens === inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens`

结果：**82/82 条全等**（单会话），跨会话无例外。

样本（token 数递增，缓存占比越来越高）：

```
 input   cacheRead  cacheWrite  output    total
 11565           0           0     214    11779
  1074       11776           0     362    13212
  2089       13184           0     122    15395
  247       15232           0     186    15665
 10956        8960           0     312    20228
  2160       20224           0     822    23206
```

**结论**：四者互斥并列，`inputTokens` 仅计未缓存输入。这与 `04-DATA` 的假设一致，**无需修改**。

缓存命中率极高：多数请求 `cacheRead` 的**用量**是 `input` 的 5–10 倍。

**但「用量大」不等于「单价高」**：缓存**单价**反而便宜得多——`input` 单价是
`cacheRead` 单价的 5–50 倍（Haiku 10×、Sonnet 20×、DeepSeek 50×）。
本条初版把这两件事混为一谈，写成「`cacheRead` 是 `input` 的 5–10 倍」，
进而推出「按 input 价替代会高估数倍」——方向对但理由错。

实际影响按 749 条真实数据量化：全量按 `input` 价替代缓存维度，
合计从 $7.235 涨到 $41.665（**+476%**），且 Haiku 的 `cacheWrite`
（0.125 > input 0.1）反被低估。
详见 [M1-schema-computation §2.10](M1-schema-computation.md#210-缓存价缺失不能按-input-替代)。

## 3. 验证 2：非 token 计量 —— 不可行，设计需降级

`web/deepseek-search-llm-request` 事件结构：

```json
{
  "endpoint": "https://api.deepseek.com/anthropic/v1/messages",
  "body": {
    "model": "deepseek-v4-flash",
    "messages": [{ "role": "user", "content": "Perform a web search for..." }],
    "tools": [{ "type": "web_search_20250305", "max_uses": 5 }]
  }
}
```

**只有请求，没有响应，没有 usage，没有费用。**

时序（seq 279–320）显示它是 `tool/call` 的展开，请求发出后结果回到 `tool/result`，搜索消耗计入**下一次 `assistant/message` 的 token 用量**，没有独立计费事件。

另外：DeepSeek 官方文档明确，2026-11-18 起服务端搜索与 fetch **不再单独计费**，结果并入模型上下文按 token 计。

**结论**：
- `ExternalUnit` 的 `call.search` 在**本宿主上取不到数据**。
- 类型保留（未来可能有独立计费的站点），但 M1 不实现任何 external 采集。
- 计价引擎对 `external` 的处理保持可用，只是当前没有数据源。

## 4. 验证 3：失败与重试 —— 原文档写错了

`04-DATA` 规则 10 说：「`assistant/attempt` 无 usage，无法归因」。

实测 **`assistant/attempt` 存在**（35 条），且结构是：

```json
{
  "turn": 18, "step": 1,
  "stream": [
    { "type": "chunk", "chunk": { "type": "usage",
      "usage": { "inputTokens": 0, "outputTokens": 0, "totalTokens": 0 } } },
    { "type": "chunk", "chunk": { "type": "finish",
      "reason": { "kind": "error", "failure": { "message": "Connection error.", "code": "TRANSPORT" } } } }
  ]
}
```

**带 `usage`，但全是 0**；`finish.reason.kind === 'error'` 表示失败。

还有 `llm/retry` 与 `llm/retry-started`（各 19 条）：

```json
{ "retryId": "...", "turn": 18, "step": 1, "provider": "commandcode",
  "retry": 1, "maxRetries": 5, "delayMs": 485.5,
  "policyKey": "[\"normal\",5,[\"EMPTY_RESPONSE\",\"RATE_LIMIT\",...],500,10000,0.1]",
  "failure": { ... } }
```

观察到的失败码：`TRANSPORT`、`TIMEOUT`、`insufficient credits`（400）。

**结论**：
- 「attempt 不计数」的结果是对的，但**理由错了**——不是无 usage，而是 usage 恒为 0。
- **必须显式排除**：`assistant/attempt` 的 usage 全 0，若照着记账会产生 0 成本行，污染 KPI-1 的分母。
- `llm/retry` 提供了重试证据，可用于**解释同一个 step 出现多次 attempt**，但不应产生账本行。

## 5. 附带发现：路由必须从 `message.source` 取

`assistant/message` 的 `data` 只有 `turn / step / message / usage / stream`，**没有 model/provider**。

真实位置是 `data.message.source`：

```json
{ "kind": "model", "provider": "deepseek-account", "model": "deepseek-flash",
  "replayState": { ... } }
```

而 `model/selection` 事件只在**切换时**产生：82 条消息只有 8 条 selection。

```
seq 68 SEL deepseek-flash
seq 69 MSG
seq 77 MSG     ← 同一次选择，没有新 SEL
seq 84 SEL claude-haiku-5-5
```

**结论**：`model/selection` 不能作为记账依据，必须读 `message.source`。原设计把取数路径写成 `model/selection` 是错的。

## 6. 对设计的净影响

| 项 | 原设计 | 实测后 |
|---|---|---|
| `usage.tokens.reasoning` | 有字段 | **删除**——宿主不提供 |
| `inputTokens` 语义 | 仅未缓存输入 | ✅ 一致，保留 |
| `usage.external` | 计划采集 | 类型保留，**M1 无数据源** |
| `assistant/attempt` 排除理由 | 「无 usage」 | **「usage 恒为 0」** |
| `llm/retry` | 未纳入 | 需订阅，用于解释重复 attempt |
| 路由取数路径 | `model/selection` | **`message.source`** |
| 缓存价缺失的影响 | 高估 | **不替代，报 `PRICING_UNPRICED_USAGE`**（替代会高估 476%，见 §2.10） |

## 7. 仍未验证

- ~~`cacheWrite` 的语义与计价~~ → **已解决**：它是本次新建量，与 `input` 并列；
  727 条全量验证见 [M1-schema-computation](M1-schema-computation.md) §1。
- 订阅池剩余额度（Q-8，需手配）
- 跨会话成本归集（父子会话）
- 模型别名归一（`deepseek-v4-flash` 与 `deepseek-flash` 同模型不同名，官方已确认）
