# M1 事件到账本行的映射

**采集日期**：2026-12-02
**宿主版本**：dsh 0.2.2-rc.5
**对应验收**：AC-DATA-01（R-6 记账）
**复现**：`node --test packages/cost-router/test/mapping.test.js`
**数据**：`~/.dsh/sessions` 全部会话，**6581 个事件、23 个会话**

## 1. 事件的真实形状

### 1.1 `assistant/message`

```
data 顶层键: ['message', 'step', 'stream', 'turn', 'usage']
message 键:  ['content', 'id', 'role', 'source']
```

`data` 里**没有** provider/model——真实位置是 `data.message.source`：

```json
{"kind":"model","provider":"deepseek-account","model":"deepseek-flash","replayState":{...}}
```

`usage` 的形状（`dsh-llm/lib/types/types.d.ts:167`）：

```ts
interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}
```

与之前实测一致，**没有 `reasoning` 之外的意外字段**。

### 1.2 `assistant/attempt`

```
data 顶层键: ['step', 'stream', 'turn']
attempt usage: null
```

**它根本没有 `usage` 字段**。此前文档写「usage 恒为 0」，
实测更准确的说法是「没有该字段」——两者对记账的结论相同（不计数），
但判定写法不同：应判「字段缺省」而不是「值为 0」。

### 1.3 无 usage 的 `assistant/message`

752 条里只有 **2 条**，且**全部带 `interrupted: true`**：

| seq | turn | step | provider / model |
|---|---|---|---|
| 824 | 12 | 1 | `commandcode-claude` / `claude-sonnet-5-5` |
| 422 | 2 | 1 | `commandcode` / `deepseek/deepseek-v4.1-flash` |

**这是一条重要情报**：`assistant/message` 缺 usage 只会发生在中断回合，
不是「provider 不给 usage」。因此 R-6 里「缺 usage → 用 tokenMeter 估算」
能否成立，取决于是否要为中断回合记估算行——按 Q-2 的结论，估算行不进统计，
所以更简单的做法可能是**直接跳过并计入缺口**。

## 2. 映射结果（全量实测）

`src/plugin/mapping.js` 跑全部 6581 个事件：

| 项 | 数 |
|---|---|
| 事件总数 | 6581 |
| **接受**（生成账本行入参） | **752** |
| 跳过：非 `assistant/message` | 5827 |
| 跳过：无 usage | 2 |
| **幂等键冲突** | **0** |

752 与独立脚本统计的「带 usage 的 assistant/message」**完全一致**，
说明过滤规则没有误杀也没有多收。

## 3. 过滤规则与依据

| 规则 | 判定 | 依据 |
|---|---|---|
| 只收 `assistant/message` | `type !== 'assistant/message'` → skip | `assistant/attempt` 不计数（R-6） |
| provider/model 取自 `message.source` | 缺失 → `missing-source` | 实测 `model/selection` 只在切换时出现（82 条消息仅 8 条） |
| 无 usage → skip | `data.usage == null` | 实测 2/752，全部 interrupted |
| 四维全 0 → skip | 会产生 0 成本行 | R-6：污染 KPI-1 分母 |
| 幂等键 `(sessionId, seq)` | — | R-6：`seq = log.length`，单调 |

**数值健壮性**：负数、小数、`NaN` 一律按 0 处理。这些不该出现在宿主
usage 里，但静默传递会让引擎的 `PRICING_INVALID_USAGE` 报错，
不如在边界处归一。

## 4. 幂等性

`idempotencyKey(input) = \`${sessionId}:${seq}\``。

全量重放实测：**6581 个事件产生 752 个键，0 冲突**。
同一段事件流映射两次，键集合完全相同。

注意这里只保证**映射层**幂等。存储层「同一键写两次不产生两行」
要等插件骨架落地才能验，因此 AC-DATA-01 整体仍不是「通过」。

## 5. 与文档的三处偏差

| 文档说 | 实测 |
|---|---|
| `assistant/attempt` 的 usage 恒为 0 | **没有 usage 字段**，不是 0 |
| 缺 usage 是 provider 不提供 | **只发生在 interrupted 回合**（2/2） |
| 取数路径曾写 `model/selection` | 必须是 `message.source`（已在 M1-host-usage-fields §5 纠正） |

## 6. 事件信封

`assistant/message` 的信封字段实测为：

```json
{"type":"assistant/message","seq":17,"time":1796034383983,"surfaceOp":"append","data":{...}}
```

**没有 `at` 或 `ts`**——时间戳是 `time`，毫秒整数。映射里转成 ISO 字符串，
全量 752 条**全部成功**（0 缺失）。

```js
ts: Number.isFinite(event.time) ? new Date(event.time).toISOString() : null
```

这条最初写错成 `event.at`（凭印象猜的字段名），跑全量验证才发现 752 条全是 `null`。

## 7. 未完成

- **storage 层幂等未验**：需要真实 domain 写入；
- **中断回合的处置未定**：目前跳过并计入 `skipped`，是否要写 `LedgerGap`
  或估算行，取决于 Q-2 的取舍，需要确认。
