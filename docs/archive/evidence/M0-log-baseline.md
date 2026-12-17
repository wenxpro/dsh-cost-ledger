# 会话日志取证（I1）

- 数据源：`~/.dsh/sessions`（多帧 zstd，`zstd -dc` 解压）
- 会话数：2；事件数：2139；解析失败行：0
- 生成命令：`python3 scripts/analyze-session-logs.py --out <本案>`

## 1. usage 覆盖（Q-2）

| 指标 | 值 |
|---|---|
| `assistant/message` 总数 | 272 |
| 带 `usage` | 271 |
| 不带 `usage` | 1 |
| 缺失率 | 0.37% |
| `assistant/attempt`（日志中**本就无 usage**） | 15 |
| `turn/end` | 25（失败 5） |
| `model/selection` | 26 |

## 2. 按路线分解

| 路线 | 调用 | 带 usage | input | output | cacheRead | cacheWrite |
|---|---|---|---|---|---|---|
| `commandcode-claude/claude-haiku-5-5` | 1 | 1 | 4 | 870 | 0 | 39417 |
| `commandcode-claude/claude-sonnet-5-5` | 18 | 17 | 44 | 222695 | 6352778 | 904715 |
| `commandcode/google/gemini-4-neon` | 2 | 2 | 171428 | 1511 | 155001 | 0 |
| `deepseek-account/deepseek-flash` | 251 | 251 | 897564 | 277482 | 46007680 | 0 |

## 3. 回合结束与失败码（Q-7）

| `turn/end.reason.kind` | 次数 |
|---|---|
| `completed` | 19 |
| `error` | 5 |
| `aborted` | 1 |

| `reason.error.code` | 次数 |
|---|---|
| `QUOTA` | 3 |
| `TRANSPORT` | 2 |

## 4. 每会话

| 会话 | 事件 | 消息 | 出现过的路线 |
|---|---|---|---|
| `04cf4006` | 611 | 82 | commandcode-claude/claude-haiku-5-5, deepseek-account/deepseek-flash |
| `cae8dbea` | 1528 | 190 | commandcode-claude/claude-sonnet-5-5, commandcode/google/gemini-4-neon, deepseek-account/deepseek-flash |

## 结论

- **Q-2（部分通过；已被 [M0-q2-estimate-accuracy](M0-q2-estimate-accuracy.md) 的 602 样本复核更新）**：`assistant/message.usage` 缺失率 0.37%（1/272），集中在 `commandcode-claude/claude-sonnet-5-5`。判定标准的前半句（缺失率 = 0）不成立，后半句（缺失时 `tokenMeter` 估算偏差 ≤ 10%）**尚未验证**——只有 1 条样本，无法估计偏差。结论：账本必须保留 `usageSource: 'estimate'` 路径；`estimated` 不能当作异常，只能当作常规标记。
- **Q-7（通过）**：真实路径上 `turn/end.reason.error.code` 观测到 `QUOTA`（3 次，commandcode 路径）与 `TRANSPORT`（2 次）。R-5 用该码做冷却触发可行，且事件可从日志读到。
- **基线**：`deepseek-account/deepseek-flash` 占绝大多数调用（251/272），`cacheReadTokens` 量为 `inputTokens` 的约 50 倍——长会话里缓存读是 token 主体，账本若缺 `cacheRead` 价会把成本算错一个量级。这一条直接支持「缓存价缺失不得当 0」的规则。
- **旁证**：`model/selection` 26 条、`assistant/attempt` 15 条——用户切换模型时确实会产生选择记录；失败尝试不进 usage 覆盖统计的口径成立。

> 重跑脚本会覆盖本文件；样本变化时请输出到新文件名（如 `M0-log-baseline-2026-12-05.md`），并把结论一并更新。
