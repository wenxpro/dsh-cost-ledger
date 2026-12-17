# 宿主目录价表加载

**采集日期**：2026-12-02
**对应验收**：AC-FUNC-07、AC-FUNC-08（R-7 本地源部分）
**依据**：ADR-0013（默认源改为宿主目录 + 本地覆写）
**复现**：`node --test packages/cost-router/test/catalog.test.js`

## 1. 宿主目录的实测形状

`~/.dsh/profiles/node_modules/@earendil-works/pi-ai/dist/providers/data/*.json`，**44 个文件**：

```json
{ "<api>": { "chat:<modelId>": {
    "id": "<modelId>", "provider": "<provider>", "type": "chat",
    "cost": { "input": 0.33, "output": 2.75, "cacheRead": 0.0825, "cacheWrite": 0,
              "tiers"?: [{ "inputTokensAbove": 100000, ... }], "imageOutput"?: 40 },
    "contextWindow": 1000000 } } }
```

单价单位是 **USD / 1M tokens**，与 `RateTable.tokens.*` 语义一致。

## 2. 解析结果

| 项 | 实测 |
|---|---|
| provider 文件 | 44 |
| 生成快照 | **42**（2 个文件无 chat 模型） |
| 规则总数 | **2016** |
| 抽样计价（每 provider 前 30 条规则） | **680 条，0 失败** |
| `exactPriceOf` 与 `priceOf` 偏差 | **0 条** |

## 3. 三个关键语义

### 3.1 阈值是「严格大于」

宿主 `tiers: [{ inputTokensAbove: 100000 }]` 表示 **> 100000**。
归一化为我们的 `>=` 语义：

```
inputTokensAbove: N  →  promptTokensAtLeast: N + 1
```

实测边界（`input` 价 0.1 → 高档 0.5）：

| 用量 | 命中档 | 金额（微） |
|---|---|---|
| 99 999 | base | 10 000 |
| **100 000** | **base** | **10 000** |
| **100 001** | **above** | **50 001** |

若不做 `+1` 换算，第 100 000 个 token 会判错档。

### 3.2 高档继承低档未覆盖的维度

宿主的分段条目可以只写部分键。展开时逐层合并：

```
第 i 档的 rates = 基础价 + 前 i 档依次覆盖
```

实测：基础价 `{input:0.1, output:0.5, cacheWrite:0.125}`，高档只写 `{input:0.5}`，
则高档实际为 `{input:0.5, output:0.5, cacheWrite:0.125}`——未覆盖的维度不会变成 0。

**这是我先写错、被测试抓出来的地方**：第一版把基础价整个合并进去，
导致低档用了高档的价（99 999 也算成 50 001 微）。

### 3.3 缺价维度不写 0

宿主条目若只给 `{input, output}`，规则里就只有这两个键。
`cacheRead` 缺省会让引擎报 `PRICING_UNPRICED_USAGE`（有缓存用量却无价），
而不是按 0 计——与 [§2.10](M1-schema-computation.md#210-缓存价缺失不能按-input-替代) 一致。

## 4. 只收 chat 模型

目录里还有 `image:` / `embedding:` 等类型，它们的成本结构不同（按张、按页），
混进 token 规则会算错。加载器只收 `type === 'chat'`。

同时校验 `model.provider === 目录名`，跨目录错放的模型跳过。

## 5. `manual` 覆写的语义

按 `(provider, model)` 整条替换；新模型追加：

```yaml
manual:
  providers:
    anthropic:
      models:
        claude-haiku-5-5: { input: 0.8, output: 4 }   # 覆盖
    openrouter:
      models:
        my-custom-model: { input: 1, output: 2 }      # 追加
```

「本地说了算」——用于自定义折扣或宿主未收录的模型。未提及的 provider 原样保留。

## 6. 接入插件

`src/index.js` 新增：

- `Config.catalogDir`：指向宿主目录；留空则只读 `manual`；
- `Config.manual`：本地覆写对象；
- `buildSnapshots(cfg, io)`：纯函数，优先显式 `snapshots`，否则解析目录；
- `apply()` 启动时解析一次（2000 条规则不必每次 flush 重解析），结果经 `get snapshots()` 暴露。

目录不可读时返回空快照并告警——**不阻断会话**（R-9）。

## 7. 未完成

- **联网源**：`newapi` / `openrouter` / `json` 适配器与单飞、ETag、hash 去重（AC-FUNC-07 的另一半）；
- **写回 storage**：当前快照只存在内存，进程重启要重新解析（启动约几十毫秒，暂可接受）；
- **`/cost refresh`**：重建快照的命令入口。
