# 真机集成验证（spike profile）

**采集日期**：2026-12-02
**宿主**：`dsh@0.2.2-rc.5`，profile `spike`（与 desktop 隔离，不改日常配置）
**结论**：**插件在真实 dsh 里成功激活**；3 个只能在真机暴露的问题已修

## 1. 安装方式

沿用 `q1-probe` 已验证的机制：`link:` 本地包 + 在 `dsh.profile.bundles` 登记。

```json
// ~/.dsh/profiles/spike/package.json
{
  "dependencies": { "@local/dsh-cost-router": "link:/workspace/dsh-cost-router/packages/cost-router" },
  "dsh": { "profile": { "bundles": [ "...", "@local/dsh-cost-router" ] } }
}
```

```yaml
# ~/.dsh/profiles/spike/cordis.patch.yml（id 定向覆盖）
- id: cost-router
  config:
    dryRun: true
    catalogDir: /Users/…/pi-ai/dist/providers/data
    diagnostics: /workspace/dsh-cost-router/.spike/cost-router-diag.jsonl
```

**改动前已备份** `package.json`（`package.json.bak.<时间戳>`）。

## 2. 三个只能在真机暴露的问题

### 2.1 `Config` 必须是 schemastery schema，不能是普通对象

```
TypeError: Cannot read properties of undefined (reading 'validate')
    at resolveConfig (cordis/lib/index.js:246)
```

cordis 在挂载前调 `Config['~standard'].validate(raw)`。普通对象没有这个接口，
整个插件不激活。

**连带问题**：`apply` 里原来写 `{ ...Config, ...config }` 取默认值——
schema 展开得到的是内部结构，不是默认值。改成
`Config['~standard'].validate(config).value`。

### 2.2 访问 `ctx.commands` 必须在 `inject` 里声明

```
Error: cannot get property "commands" without inject
```

与 `M0-q1-turn-boundary.md` 的「踩坑记录」同源：cordis 的服务访问受
`inject` 静态约束。

但 `storage` 只在 `dryRun: false` 时才需要，而 `inject` 无法按配置切换。
因此声明 `inject = ['commands']` + `optional = ['storage']`——
缺 storage 时仍能激活，只是退化为只读。

### 2.3 `SessionProfile` / `AuditEntry` 没有导出

```
SyntaxError: The requested module './specs.js' does not provide an export named 'SessionProfile'
```

`domainTable(SessionProfile)` 用到了它，但 `specs.js` 里是 `const` 而非 `export const`。
249 项单元测试全绿也没发现——因为**没有测试 import 过 `domain/index.js`**。

这暴露一个测试盲区：只测模块内部行为，没测模块的公开出口。

## 3. 验证结果

启动后的诊断行（插件自己写入）：

```json
{"kind":"ready","snapshots":42,"rules":2016,"models":1222,
 "dryRun":true,"commands":1,"statusLines":11}
```

| 项 | 值 |
|---|---|
| 价表快照 | **42** |
| 规则数 | **2016** |
| 覆盖模型 | **1222** |
| 注册命令 | **1**（`/cost`） |
| `status` handler 自调用输出行数 | **11** |

`statusLines: 11` 是在真机上下文里直接调用 `cost` 命令的 handler 得到的——
说明 handler 能访问到配置、快照与统计，不是「注册成功但调用即崩」。

## 4. 功能验证（不只是「插件活着」）

真机激活只说明插件被加载，不说明功能可用。补了 `scripts/verify-functional.mjs`，
在**宿主同款环境**（spike 的 node_modules）里用真实宿主目录跑完整链路，
带断言、失败非 0 退出，已接入 `precommit.sh` 第 4 层。

实测（`node scripts/verify-functional.mjs`）：

```
=== 1. 价表加载 ===
快照 42，规则 2016

=== 2. 事件进入 ===
accepted=1 priced=0 unpriced=1        ← commandcode-claude 不在 pi-ai 目录

=== 3. 用 anthropic provider 验证真计价 ===
priced=1 totalMicro=9550

=== 4. 命令输出 ===
今日行数  2（可计价 1，覆盖 50.0%）
今日金额  $0.009550
未计价    1 行（缺价或缺规则，不按 0 计）
```

**金额手工核对**：`claude-haiku-4-5` 在宿主目录里是
`{input:1, output:5, cacheRead:0.1, cacheWrite:1.25}`，

```
1000×1 + 300×5 + 8000×0.1 + 5000×1.25
= 1000 + 1500 + 800 + 6250 = 9550 微 = $0.009550  ✅
```

诊断留痕（插件自己写入）：

```json
{"kind":"ready","snapshots":42,"rules":2016,"models":1222,"commands":1}
{"kind":"accepted","seq":9001,"provider":"commandcode-claude","model":"claude-sonnet-5-5"}
{"kind":"unpriced","code":"no-snapshot-for-provider"}
{"kind":"accepted","seq":9002,"provider":"anthropic","model":"claude-haiku-4-5"}
{"kind":"priced","micro":9550}
```

**验证脚本本身也验过**：把断言改成 `9999`，脚本退出码 1；还原后 0。

### 这条验证覆盖了什么

| 环节 | 验证方式 |
|---|---|
| 价表加载 | 42 快照 / 2016 规则 |
| 事件 → 映射 | accepted 计数与 provider/model 留痕 |
| 选快照 | 无匹配 provider 时明确报 `no-snapshot-for-provider` |
| 计价 | 金额与手工计算一致 |
| 统计 | 可计价/未计价/总额三项 |
| 命令 | handler 真实执行，输出含全部段落 |

## 4a. 真实模型往返（已跑通）

**先纠正一处我先前的错误判断。** 我曾说「钥匙串 `COMMANDCODE_API_KEY` 是空的」——
那是我查错了服务名。实际：

| 项 | 值 |
|---|---|
| 钥匙串服务名 | **`dsh-commandcode`**（不是 `commandcode`） |
| key 长度 | **93**，`user_2…` 开头 |
| dsh 的引用方式 | `.credentials.yaml` 的 `refs.COMMANDCODE_API_KEY` 指向该条目 |

所以凭据本来就与 dsh 共用，不需要单独配。

用正确凭据跑真实回合：

```sh
KEY=$(security find-generic-password -s dsh-commandcode -a "$USER" -w)
env COMMANDCODE_API_KEY="$KEY" node …/bin.js --profile spike   --patch scripts/spike-providers.patch.yml headless "回答一个词：ok"
```

诊断输出：

```json
{"kind":"ready","snapshots":44,"rules":2250,"models":1252,"commands":1}
{"kind":"accepted","seq":16,"provider":"commandcode","model":"z-ai/glm-5.3-flash",
 "tokens":{"input":7912,"output":3}}
{"kind":"priced","micro":1188}
```

**金额核对**：`glm-5.3-flash` 目录价 `0.15 / 0.5 / 0.03`，

```
7912 × 0.15 + 3 × 0.5 = 1186.8 + 1.5 = 1188.3 → 1188 微  ✅
```

### 一处已撤回的设计

我曾加过 `commandcodeCatalog`：从 harness 的 `dist/index.js` 里截取 Command Code
的应用内目录，让 `commandcode` / `commandcode-claude` 也能计价。

**已撤回。** 理由：插件是给 dsh 用的，价表来源按 ADR-0013 只有两个——
读宿主目录（`host-catalog`）与本地覆写（`manual`）。从另一个应用的二进制里挖价目
等于引入隐藏耦合：那个应用一升级，路径和结构就变，而 dsh 这边毫无察觉。

正确做法是：这些 provider 若宿主不提供价格，就写在 `manual` 里显式声明，
价格来自站点定价页或账户信息，不来自其他应用的内部文件。

撤回后：`commandcode` 系列的调用报 `no-snapshot-for-provider`，账本行
`pricing`/`cost` 为 `null` 并有缺口记录——**这是正确行为**，比算出一个
来源不明的数好。

## 4b. 真实宿主往返（真机复验）

在 `spike` profile 里跑真实模型往返，插件收到真实事件：

```json
{"kind":"ready","snapshots":42,"rules":2016,"models":1222,"dryRun":true,"commands":1,"statusLines":11}
{"kind":"accepted","seq":16,"provider":"commandcode","model":"z-ai/glm-5.3-flash",
 "tokens":{"input":7929,"output":3}}
{"kind":"unpriced","code":"no-snapshot-for-provider"}
```

**`unpriced` 是预期行为**：宿主目录（pi-ai 的 44 个文件）里没有 `commandcode`
这个 provider。撤回 `commandcodeCatalog`（见 §4a）后，这是唯一的正确结果——
价位该由 `manual` 显式声明，而不是从别的应用里挖。

要跑这条往返，`spike` 需要三样原本没有的配置：`llm-pi-ai` 的 provider 段
（`spike` 只有 `dsh-base`，而 base 挂载的 `llm-pi-ai` 是空配置）、
`agent-default-model`、以及 `COMMANDCODE_API_KEY`。`desktop` 被 Electron
独占，`dsh` CLI 拒绝以 `--profile desktop` 运行。

### 一个只有真机才暴露的缺陷

`statusLines` 一度恒为 0。原因：`/cost` 的 handler 在支持联网刷新后变成
`async`，而诊断代码仍同步取 `r.text`，拿到的是 Promise。

**14 项相关单元测试全绿，没有一个能发现它**——它们直接用假 ctx 调 handler，
从不经过「handler 被 async 化」这条路径。是 `verify-functional.mjs` 里那条
「status 输出必须含关键字段」的断言暴露的（`statusLines: 0`）。

### 仍不覆盖