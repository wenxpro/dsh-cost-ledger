# `/cost status` 与命令注册

**采集日期**：2026-12-02
**对应验收**：AC-OPS-03（运维，代码层）
**复现**：`node --test packages/cost-router/test/commands.test.js`

## 1. 宿主命令契约

`@deepseek-ai/dsh-commands` 的实际签名（`lib/types/index.d.ts:38-61`、`:94`）：

```ts
ctx.commands.register({
  name: string,           // 小写、无前导斜杠
  description: string,
  handler: (invocation) => CommandResult | Promise<CommandResult>,
}): () => void            // 注销 disposer

type CommandResult =
  | { kind: 'success'; text?: string; sourceEventSeq?: SessionSeq }
  | { kind: 'error';   text: string }
```

**关键点**：handler 的结果由派发的 UI 直接渲染，**不发给模型**。因此 `status` 可以随便打表。

子命令不在框架层：`/cost` 是单层命令，`status` / `refresh` / `audit` 由 handler 自己解析 `invocation.rawInput`。

## 2. 输出实测

真实目录（42 个 pi-ai provider + Command Code 目录）下的输出：

```
cost-router 状态

模式      只读（policy.enabled: false）
槽位      auto
本地时间  2026-12-02 13:48（UTC）

价表      43 个 provider / 2133 条规则 / 1252 个模型
来源      host-catalog + commandcode-catalog

账户与池
  commandcode  1 个池
    cc-sub         active     到期 2026-12-15

账本
  今日行数  1（可计价 1，覆盖 100.0%）
  今日金额  $0.018300
  队列      0 待写 / 已写 1 / 丢弃 0
```

金额手工核对：`1000×2 + 300×10 + 8000×0.1 + 5000×2.5 = 18300` 微 = `$0.018300`。✅

## 3. 过程中修掉的两个问题

### 3.1 `dryRun` 把计价也跳过了

`sink` 原本这样写：

```js
const sink = merged.dryRun
  ? async (batch) => ({ written: batch.length })   // ← 直接返回，enrich 从未执行
  : async (batch) => { ...enrich... }
```

于是 `dryRun: true` 时 `status` 永远显示「可计价 0」。

**`dryRun` 的语义应是「计价但不写库」**，不是「什么都不做」。改成：

```js
? async (batch) => {
    for (const row of batch) enrichWithPricing(row, snapshots, onPrice)
    return { written: batch.length }
  }
```

否则 `status` 回答不了「如果写了会是多少」——而这正是只读模式最常见的用途。

### 3.2 Command Code 目录形状不同，最初完全没命中

第一版只接 pi-ai 目录，结果 `commandcode-claude` 的 usage 全部不可计价——
因为 pi-ai 那 44 个文件里**没有 commandcode 系列 provider**。

Command Code 的目录在另一处，且形状不同：

| | pi-ai | Command Code |
|---|---|---|
| 位置 | `pi-ai/dist/providers/data/*.json` | `@commandcode/harness/dist/index.js` 内的 `data[]` |
| 键名 | `input` / `output` / `cacheRead` | `inputCost` / `outputCost` / `cacheReadCost` |
| 分段 | `tiers[]` | 无 |
| 缓存写 | `cacheWrite` | `cacheWriteCost` + `cacheWrite1hCost` |

后者多一个 `cacheWrite1hCost`（1 小时档）。宿主 `TokenUsage` 不透出 TTL，
因此只取 5 分钟档，与 `03` 的 `cacheDuration` 缺口一致。

实测：123 个模型 → 117 条规则（6 个无 `pricing`）；`claude-sonnet-5-5` 解析为 `{input:2, output:10, cacheRead:0.1, cacheWrite:2.5}`，与目录原值一致。

## 4. 状态渲染的取舍

| 项 | 做法 | 理由 |
|---|---|---|
| 无价表时 | 明确说「未加载（该行 cost 将为 null）」 | 不说「$0.00」——那会被读成免费 |
| 零行时 | 不显示覆盖率 | 避免 `0/0` 显示成 0% 或 NaN |
| 池状态 | 现场按 `periodEnd` 与当前时刻算 | 不缓存，避免显示过期的「还剩几天」 |
| 时间 | 按 `windows.tz` 渲染 | 与 `localDate` 的时区语义一致 |
| 未计价行 | 单独一行说明数量 | 缺价不是 0，必须有痕迹 |

## 5. 未完成

- `/cost export`、`/cost backfill`：提示「待实现」；
- `/cost audit` 读的是空数组（审计存储在 `cost_router.audit` 表，写入路径未实现）；
- 账本统计是**进程内累计**，不是「今日」——按天切分需要读 storage 或记日期边界。
