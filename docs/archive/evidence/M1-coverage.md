# M1 账本覆盖率：真实数据抽样

**采集日期**：2026-12-02
**对应验收**：AC-DATA-05（KPI-1）
**复现**：
```
python3 scripts/export-real-usage.py --out /tmp/real-usage.json
node scripts/sync-official-prices.mjs
node scripts/measure-coverage.mjs /tmp/real-usage.json --official prices/official
```
**结论**：**达标**——860/860 = **100.00%**，单价全部来自官方源，无一处近似值

## 1. 判据

KPI-1（01-PRD §6）：

> 会话日志扫描：带 `usage` 的 `assistant/message` 步数 vs **`costStatistics` 为真的账本行数**
> （估算行与缺口行不入分子；`assistant/attempt` 不带 usage，不入分母）
>
> 目标：**≥ 99%**

## 2. 真实数据

`scripts/export-real-usage.py` 从 `~/.dsh/sessions` 导出：

| 项 | 值 |
|---|---|
| 总行数 | **860** |
| provider/model 组合 | 6 种 |

| 行数 | provider | model |
|---|---|---|
| 515 | `commandcode` | `deepseek/deepseek-v4.1-flash` |
| 276 | `deepseek-account` | `deepseek-flash` |
| 49 | `commandcode` | `z-ai/glm-5.3-flash` |
| 17 | `commandcode-claude` | `claude-sonnet-5-5` |
| 2 | `commandcode` | `google/gemini-4-neon` |
| 1 | `commandcode-claude` | `claude-haiku-5-5` |

## 3. 三次测量（同一批数据，价源不同）

### ① 仅宿主目录（默认配置）：**0.00%**

```
分母 860 / 分子 0 = 0.00%
原因: {"no-snapshot-for-provider": 860}
```

三个真实 provider（`commandcode`、`commandcode-claude`、`deepseek-account`）
**都不在宿主目录里**。宿主目录有 `deepseek`，但日志里写的是 `deepseek-account`。

这是 [ADR-0013](../../08-adr/0013-architecture-simplification.md) 的既定设计
（价表来源只有宿主目录 + manual），不是缺陷。

### ② 用近似价配 manual：**67.56%**

```
分母 860 / 分子 581 = 67.56%
原因: {"PRICING_NO_RULE": 279}
```

第一次我用 `deepseek-v4-pro` 这类目录里的名字配，实际日志用的是
`deepseek/deepseek-v4.1-flash`。**模型名差一个前缀，规则就命中不了**——
印证 04 规则 11h：价的作用域是精确的 `(accountId, provider, model)`。

### ③ 官方价源（`prices/official/`）：**100.00%**

```
价源：宿主目录 + official(prices/official)
覆盖率：860/860 = 100.00%  （KPI-1 要求 ≥ 99%）
```

逐项单价来源：

| provider/model | 来源 | input / output |
|---|---|---|
| `commandcode/deepseek/deepseek-v4.1-flash` | 官方 GOAT 计划页 | 0.15 / 0.60 |
| `deepseek-account/deepseek-flash` | 宿主目录 `deepseek.json`（DeepSeek 官方标价） | 0.30 / 1.20 |
| `commandcode/z-ai/glm-5.3-flash` | 官方 GOAT 计划页 | 0.15 / 0.50 |
| `commandcode-claude/claude-sonnet-5-5` | 官方 GOAT 计划页（别名 provider） | 2.00 / 10.00 |
| `commandcode/google/gemini-4-neon` | 官方价格与额度页（补充源） | 3.00 / 15.00 |
| `commandcode-claude/claude-haiku-5-5` | 官方 GOAT 计划页（别名 provider） | 0.10 / 0.50 |

**6/6 全部来自官方页面或宿主内置目录，没有一处是近似值。**

## 4. 价源是怎么接上的

`scripts/sync-official-prices.mjs` 从官方页抓取并固化到 `prices/official/<id>.json`。
两种 `kind`：

| kind | 适用 | 实例 |
|---|---|---|
| `html-table` | 官方页有「Model × 四价」表 | `commandcode`（77 行主表 + 40 行补充） |
| `host-catalog` | 官方页只给订阅额度，单价在宿主目录 | `opencode-go`、`deepseek-account` |

插件侧对应配置 `officialPricesDir`，与 `manual` 分开：
`manual` 是人的判断，官方目录是机器的抓取；冲突时 `manual` 优先。

## 5. 过程中暴露的五个缺陷

这些都是**测试抓不到、只有跑真数据/真机才发现**的类型。

### 5.1 表头排序图标导致主表被整张跳过

Command Code 的原生表格表头是 `Input↕`、`Cache read↕`（`↕` 是排序提示）。
锚定的 `^input$` 全部失效，78 行的主价目表被跳过，只抓到 45 行的 credits 子表。
修法：匹配前剥离箭头/排序/零宽字符。见 `official-html.js::cleanHeader`。

### 5.2 `readDir` 的键已去掉扩展名

`officialManualOf` 一开始写了 `if (!name.endsWith('.json')) continue`，
但 `readDir` 返回的键是 `commandcode` 而不是 `commandcode.json`。
**整目录被跳过，覆盖率停在 0%，而且没有任何报错。**

### 5.3 分时价：表内价只是非高峰价

官方页对 DeepSeek 系列标注：

> Off-peak shown (17h/day) · peak $0.30 / $1.20 01–04 & 06–10 UTC, Mon–Fri

515 行主力模型属于这一类。只取表内价会**系统性低估一半**。

### 5.4 两个时段窗口写法非法导致判定静默退化

我第一版把非高峰写成 `{ from: '10:00', to: '24:00' }`。R-1 的时间只接受
`00:00`–`23:59`，`24:00` 让**整组窗口**被校验拒绝；而 `classifyWindow`
在校验失败时退化为 `peak`（保守方向）——不报错，但所有行都按高峰价算。

实测：`2026-12-02T19:52Z`（周三，应属 10:00–24:00 非高峰）被判成 `peak`。

正确写法是 `to: '00:00'`（语义为「延续到次日 00:00」）。

### 5.5 基础规则省略 `window` 导致高峰时两条规则冲突

展开分时价时，基础规则若省略 `when.window` 就会**恒命中**：
高峰时基础规则与 `peak` 规则同时提供 `input`/`output`，
引擎报 `PRICING_RULE_CONFLICT`，整行算不出价。

真机结算验证才暴露——规则形状断言看不出来（两条规则确实存在且值正确）。
修法：两条规则**都显式带 `window`**（`offPeak` / `peak`），靠它互斥；
同时在 `contextOf` 里把缺省时段归一化为 `offPeak`，
否则「不知道时段」的上下文（回填、覆盖率抽样）会对两条都不命中。

## 6. 真机验证（2026-12-02 19:54 UTC）

配置 `officialPricesDir: <repo>/prices/official` 后跑真实 headless 会话：

```json
{"kind":"ready","snapshots":45,"rules":2402,"models":1335,"dryRun":true,"commands":1}
{"kind":"accepted","seq":15,"provider":"commandcode","model":"z-ai/glm-5.3-flash",
 "tokens":{"input":296,"output":3,"cacheRead":7616}}
{"kind":"priced","micro":274}
```

金额核对（官方价 input 0.15 / output 0.50 / cacheRead 0.03 USD/M）：

| 维度 | tokens | 微美元 |
|---|---|---|
| input | 296 | 44.4 |
| output | 3 | 1.5 |
| cacheRead | 7616 | 228.48 |
| **合计** | | **274** |

与真机诊断的 `274` 完全一致。缓存读占 83%，印证官方页说的「多数流量是缓存读」。

另验：分时价在结算层的行为——1M input 时非高峰 150000 微、高峰 300000 微，
恰好 2 倍；时段未知时按非高峰计。见 `test/peak-settlement.test.js`。

## 7. 另两个真实形态问题

1. **别名 provider**：`commandcode` 与 `commandcode-claude` 是同一账户下的两条
   DSH provider（共用一把密钥，见 01-PRD §19）。官方页只有一份价，
   不展开别名会有 18 行永久算不出钱。
2. **补充源**：GOAT 计划页只列本档可用的模型，Pro/Max 档的模型不在表里
   （`gemini-4-neon` 有 2 行真实用量却抓不到）。价格与额度页有全量 JSON，用它补齐。

## 8. 结论

KPI-1 达标，且是**可复现**的达标：

- 价源可重新抓取（`node scripts/sync-official-prices.mjs`，幂等、无变化不重写）
- 抓取产物进版本库，价格变化可 diff、可 review
- 测试锁住五个真实缺陷（`official-integration.test.js`、`peak-settlement.test.js`）
- 真机验证：真实回合计价 274 微，与手工按官方价核对一致

**前提条件**：配置里要写 `officialPricesDir: ./prices/official`。
未配置时行为与接入前一致（覆盖率 0%），这是刻意的——不配置就不该凭空有价。
