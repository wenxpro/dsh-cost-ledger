---
status: Draft
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
last-verified: 2026-12-17
review-by: 2026-12-31
---

# 09 · 通用模型目录（models.yaml）

一份可读 YAML 同时声明模型、价格、自动/固定选路与账户池；插件把它编译成现有的
`candidates` / `preferences` / `baseline` / `policy` / `accounts` 与价格快照规则。
完整示例见 [`packages/cost-ledger/models.example.yaml`](../packages/cost-ledger/models.example.yaml)。

## 1. 两层分工

| 层 | 负责 | 位置 |
|---|---|---|
| 宿主 provider | 怎么调用模型：provider id、`baseURL`、`apiKeyEnv`、协议、模型 id、上下文窗口、reasoning | 宿主 profile（如 `llm-pi-ai.providers`） |
| 模型目录 `models.yaml` | 成本与路由：模型候选、价格、自动规则、固定策略、账户/池 | 由 `cost-ledger.catalogFile` 指向 |

- 目录里的 `provider` / `model` 必须与宿主 provider 配置完全一致；插件不保存密钥。
- 目录提供**默认值**；profile 里显式写的 `candidates` / `preferences` / `baseline` / `accounts` / `policy` 覆盖目录中的同名项（live 的 `policy.mode/lock` 由面板写入后同样优先）。

## 2. 顶层字段（version: 1）

```yaml
version: 1
models: { ... }
routing: { ... }
accounts: [ ... ]
```

### 2.1 `models`

键是 candidate id（模型目录内唯一，`preferences.order` / `baseline` / `policy.lock` 引用它）：

```yaml
models:
  acme/large:
    provider: acme            # 必填，与宿主 provider 一致
    model: acme-large-v2      # 必填，与宿主模型 id 一致
    label: Acme Large         # 可选，展示名
    pricing:                  # 可选；省略时该模型无目录价（可继承 manual / official / 宿主目录）
      currency: USD           # v1 仅支持 USD（默认）
      unit: per-1m-tokens     # v1 仅支持 USD / 1M tokens（默认）
      rates:                  # token 单价：input / output / cacheRead / cacheWrite / imageOutput
        input: 2.0
        output: 8.0
        cacheRead: 0.2
        cacheWrite: 2.5
      windows:                # 可选：按 R-1 时段覆盖 rates（peak / offPeak）
        peak:
          input: 4.0
          output: 16.0
      tiers:                  # 可选：按 prompt tokens 累计覆盖，阈值必须严格递增
        - promptTokensAtLeast: 200001
          rates:
            input: 4.0
            output: 16.0
      external:               # 可选：非 token 计量，USD / 单位；键须匹配 call.* / page.* / char.* / hour.* / image.*
        call.search: 0.01
      modifiers:              # 可选：倍率修饰项
        - name: batch
          factor: 0.5
          when: { batch: true }
          # appliesTo: [tokens.input]   # 省略 = 仅作用于本规则提供的单价键
```

- 同一 `provider/model` 不能重复声明；同 provider 多个模型合并为一份价格快照。
- 生效优先级：基础 `rates` → `tiers` 累计覆盖 → `windows` 覆盖（时段最后生效）；未写的维度继承基础价。
- 缺 `cacheRead` / `cacheWrite` 就是未知，不会按 0 或 `input` 价替代；有用量却缺价时该行 `cost = null` 并按未计价报出。
- `external` 在目录里用 USD / 单位书写，编译为引擎的微美元单价。

### 2.2 `routing`

```yaml
routing:
  baseline: acme/large        # 影子成本基准；也支持 { execute: acme/large }
  roles:
    execute:
      qualityFloor:
        attested: true        # 规则引用多条不同 provider/model 路线时必须显式声明
      rules:
        - when: { window: offPeak }
          order: [acme/large, acme/mini]
        - when: { window: peak }
          order: [acme/mini, acme/large]
        - when: { origin: subagent }
          order: [acme/mini]
  policy:
    mode: auto                # auto | locked | off
    lock:
      execute: acme/large
```

- **自动选择**：按 `when`（`window: offPeak|peak`、`origin: main|subagent`）命中第一条规则，按 `order` 取第一个可用候选；**不按价格重排**（ADR-0007 / R-8）。
- **固定选择**：`policy.mode: locked` + `policy.lock`（字符串或按角色映射）；锁定候选不可用时仍按规则顺序降级。
- 价格只用于记账、影子成本与切换经济性判断，不参与自动选路。
- `rules[].when` 编译为现有偏好模型的 `match`；未写 `when` 为兜底规则。

### 2.3 `accounts`

沿用现有账户/池形状，用于归属与可用性（池 `expired` / `disabled` 会让对应路线不可用）：

```yaml
accounts:
  - id: acme
    providers: [acme]
    pools:
      - id: acme-pro
        kind: subscription   # subscription | api
        covers: [acme-large-v2, "*"]
        periodEnd: '2027-01-15T00:00:00Z'
```

**订阅计费边界（v1）**：账本 `cost` 仍是逐请求按价格规则计算的成本；`kind: subscription`
只表达覆盖范围与到期状态，不把固定月费/套餐费按请求摊销。订阅模型若要在账本里体现
金额，请在 `pricing` 中写明按量参考价（或依赖 manual/official/宿主目录）；未写价就是未计价，
不会伪造 0 成本。

## 3. 配置与校验

```yaml
# profile 的 cost-ledger 配置
- id: cost-ledger
  config:
    catalogFile: ~/.dsh/cost-ledger/models.yaml   # 支持 ~、相对 cwd 或绝对路径
    dryRun: false
    timeZone: Asia/Shanghai
```

- 校验：`node scripts/validate-model-catalog.mjs <models.yaml>`。
- 启动/加载时同一套校验会在插件入口执行；失败会拒绝配置并把可读错误（带字段路径）写入诊断文件 `config-rejected`，不会带病运行。
- 价格加载优先级：目录显式价 > `manual` > 包内 `officialPricesDir` > 宿主 `catalogDir`。
- 包内自带 `prices/official/*.json`：未显式配置 `officialPricesDir` 时自动启用（`embeddedPrices: false` 可禁用）。
- `catalogDir` 是宿主内置价目表目录（如 pi-ai 的 `providers/data`）；目录价覆盖同 provider/model 的旧规则，不影响其它模型。

## 4. 与旧配置兼容

- 显式 `candidates` / `preferences` / `baseline` / `accounts` 仍可用，并覆盖目录默认值；旧槽位 `routes.preferred/recommended` 仍按 ADR-0014 编译。
- 面板的「自动 / 锁定 / 只读」与候选单选仍只写 `policy.mode/lock`（live Config），不会改 `models.yaml`。
