# ADR-0019：通用模型目录（models.yaml）与可发布打包

> 状态：Accepted
> 日期：2026-12-17（项目所有者批准）
> 决策人：项目所有者
> 影响范围：`03-INTERFACE` 配置、`06-RUNBOOK`、`07-ACCEPTANCE` 数据/功能验证、包元数据与发布

## 1. 背景

自动选择与固定选择的规则层（`candidates` / `preferences` / `policy.mode/lock` / `baseline`）本身不绑定 provider，但实际使用中存在三类摩擦：

- 任意 provider 的模型需要在宿主 provider、`candidates`、`preferences`、`baseline`、`policy` 多处重复写 `provider/model`；
- 价格导入分散在 `manual`（仅简单 token 单价）、`officialPricesDir`（按现有站点格式生成）、`catalogDir` 与底层 `snapshots`，分时价/阶梯价/external/倍率没有统一可读入口；
- 公开安装依赖作者 profile 的绝对路径（`catalogDir` / `officialPricesDir` / 工作区）与 `@local/*` 包名，无法直接交给其他人使用。

## 2. 决策

### 2.1 引入版本化 `models.yaml`

一份 YAML 同时声明：

- `models`: `candidateId -> { provider, model, label?, pricing? }`；`pricing` 用可读字段表达基础 token 单价、`windows`（peak/offPeak）、`tiers`（prompt token 阈值累计覆盖）、`external`（USD/单位，编译为微美元）与 `modifiers`（倍率 + 条件）。
- `routing`: `baseline`、`roles.<role>.rules`（`when` + `order`，编译为 `preferences` 的 `match` + `order`）与默认 `policy`；多条路线必须显式 `qualityFloor.attested: true`。
- `accounts`: 沿用账户/池结构（归属、`covers`、`periodEnd`）；`kind: subscription` 只表达覆盖与有效期，v1 不摊销固定月费，`cost` 仍按价格规则逐请求计算。

插件通过 `catalogFile` 加载：校验失败拒绝配置并把带字段路径的错误写入诊断；目录提供默认值，profile 显式 `candidates` / `preferences` / `baseline` / `accounts` / `policy` 覆盖同名项；面板写入的 live `policy.mode/lock` 优先。

### 2.2 价格优先级与快照

目录显式价 > `manual` > `officialPricesDir` > 宿主 `catalogDir`；目录价按 provider 覆盖同模型规则，保留其它模型和其它 provider。缺价不写 0，按未计价报出。目录价格编译为现有 `RateRule[]`，复用同一计价引擎与快照格式。

### 2.3 公开发布打包

- 包名改为 `@wenxpro/dsh-cost-ledger` 与 `@wenxpro/dsh-cost-ledger-client`（版本 0.1.0，MIT，`engines.dsh: ^0.2.2-rc.5`，去除 `private`）。
- 官方价表移入服务端包 `packages/cost-ledger/prices/official`，作为零配置默认值；`embeddedPrices: false` 可禁用。`scripts/sync-official-prices.mjs` 同步改写输出目录。
- 提供 `models.example.yaml`、校验脚本 `scripts/validate-model-catalog.mjs`、发布包烟测 `scripts/smoke-clean-install.mjs`（`npm pack` → 临时 DSH_HOME 解包 → 解包入口零配置加载官方价与示例目录 → 检查无作者绝对路径）。
- 增加 `.github/workflows/release.yml`：校验、打 tarball、GitHub Release；配置 `NPM_TOKEN` 时发布 npm 两个包。

## 3. 后果

- 新增 provider 只需宿主声明调用方式 + 目录声明模型/价格/路由/池，不改核心代码。
- 现有显式配置与旧槽位 `routes` 继续兼容；目录与显式配置的覆盖关系明确。
- `manual` 仍保留为简单覆写；完整分时/阶梯/external/倍率走 `models.yaml`。
- 已知边界：v1 价格只支持 USD / 1M tokens；订阅固定费用不摊销；真实订阅费用分摊若需要另立决策。

## 4. 实施记录

- 实际结果：已实现（2026-12-17）。`src/domain/model-catalog.js` 编译/校验 + `catalogFile` 接入 `apply`/`buildSnapshots`；官方价表内置并默认加载；包元数据/许可证/发布流水线/烟测脚本落地；文档 `09-MODEL-CATALOG.md` 与示例目录同步。
- 测试：`model-catalog.test.js` 13 项（示例编译、基础/峰时/阶梯/倍率/external 计价、校验错误、合并优先级、`apply` 集成、内置官方价）；`smoke-clean-install.mjs` 覆盖打包与解包运行。
