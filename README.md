# DSH Cost Ledger

[![verify](https://github.com/wenxpro/dsh-cost-ledger/actions/workflows/verify.yml/badge.svg)](https://github.com/wenxpro/dsh-cost-ledger/actions/workflows/verify.yml)

为 DeepSeek Harness 记录可回溯的模型调用成本账本，并按「时段 × 会话角色 × 计费池状态」选择模型路线。

- **自动选择**：按 `preferences` 规则顺序选第一个可用候选（按时段/主子代理），不按价格自动重排。
- **固定选择**：`policy.mode: locked` + `policy.lock`（可在设置面板里改，或写 profile 配置）。
- **通用模型目录**：一份可读 `models.yaml`（`catalogFile`）声明模型、价格、自动规则、固定策略与账户池，不绑定具体服务商。
- **成本账本**：逐请求固化计价快照（含峰谷价、阶梯价、缓存价、external 计量），支持影子成本、主/子代理分账与近 30 天实际/基准趋势。
- **设置面板**：设置 → 成本账本（中英文、路由策略卡、今日收益、主/子分账、近 30 天面板）；`/ledger` 命令提供摘要与 `refresh / audit / export / backfill`。

## 安装（DSH profile）

要求：DSH `^0.2.2-rc.5`；Node 22+。

服务端与客户端是两个包，bundle patch 会一次挂载两者：

```sh
# 在 DSH profile 目录（或从 GitHub Release 下载 .tgz 安装）
npm install @wenxpro/dsh-cost-ledger @wenxpro/dsh-cost-ledger-client
```

并在 profile 的 `dsh.profile.bundles` 里加入 `@wenxpro/dsh-cost-ledger`。安装后默认 `dryRun: true`（只计价、不写 storage），确认价表和路由后再在 profile 覆盖配置 `cost-ledger.config.dryRun: false`。

## 快速开始：接入任意 provider

1. **宿主里声明 provider**（以 `llm-pi-ai.providers` 为例）：填 `baseURL`、`apiKeyEnv`、协议和模型 id。插件不保存密钥。
2. **写一份 `models.yaml`**（完整字段说明见 [docs/09-MODEL-CATALOG.md](docs/09-MODEL-CATALOG.md)，可复制 [`packages/cost-ledger/models.example.yaml`](packages/cost-ledger/models.example.yaml)）：

   ```yaml
   version: 1
   models:
     acme/large:
       provider: acme
       model: acme-large-v2
       pricing:
         rates: { input: 2.0, output: 8.0, cacheRead: 0.2, cacheWrite: 2.5 }
         windows:
           peak: { input: 4.0, output: 16.0, cacheRead: 0.4, cacheWrite: 5.0 }
   routing:
     baseline: acme/large
     roles:
       execute:
         rules:
           - when: { window: offPeak }
             order: [acme/large]
           - when: { window: peak }
             order: [acme/large]
     policy:
       mode: locked
       lock: { execute: acme/large }
   ```

3. **在 profile 的 `cost-ledger` 配置里指向它**：

   ```yaml
   - id: cost-ledger
     config:
       catalogFile: ~/.dsh/cost-ledger/models.yaml
       dryRun: false
       timeZone: Asia/Shanghai
       windows:
         tz: Asia/Shanghai
         peak: [{ days: [MO, TU, WE, TH, FR], from: '09:00', to: '22:00' }]
         offPeak:
           - { days: [MO, TU, WE, TH, FR], from: '22:00', to: '23:59' }
           - { days: [MO, TU, WE, TH, FR], from: '00:00', to: '09:00' }
           - { days: [SA, SU], allDay: true }
   ```

4. 校验：`node scripts/validate-model-catalog.mjs <models.yaml>`（或安装后的同规则校验器）。配置错误会拒绝加载并把带字段路径的原因写入诊断，不会带病运行。

自动规则里的 `when` 支持 `window: offPeak|peak` 与 `origin: main|subagent`，`order` 即优先级；规则引用多条不同路线时需写 `qualityFloor: { attested: true }`。固定选择用 `policy.mode: locked` + `policy.lock`；锁定候选不可用时仍按规则顺序降级。panel 写入的 `policy.mode/lock` 是 live 配置，优先于目录默认值。

## 价格与订阅

- 价格优先级：`models.yaml` 显式价 > `manual` > `officialPricesDir` > 宿主 `catalogDir`。
- 包内自带 `prices/official/*.json`，未配置 `officialPricesDir` 时自动加载；其它 provider 用 `models.yaml` 的 `pricing` 声明（基础价、峰谷覆盖、阶梯价、external 美元/单位、倍率）。
- 缺价不会被当作 0：有用量却没有单价的行按未计价报出（`cost = null` + 诊断/面板异常提示）。
- `accounts[].pools` 的 `kind: subscription` 表示订阅池的覆盖范围与有效期（过期/停用会让路线不可用）；v1 的账本 `cost` 仍是逐请求按价格规则计算的成本，不摊销固定月费。订阅模型请在 `pricing` 写明按量参考价，或明确不写价。

## 仓库结构

- `packages/cost-ledger/`：服务端插件（模型目录编译、计价、账本、路由、命令、面板数据）；内置 `prices/official/` 与 `models.example.yaml`。
- `packages/cost-ledger-client/`：浏览器设置面板（lazy-CJS bundle，无构建链）。
- `scripts/`：校验、迁移、打包烟测与取证脚本；`scripts/precommit.sh` 为提交前全量检查。
- `docs/`：规范与设计文档；入口 [docs/00-README.md](docs/00-README.md)，模型目录规范 [docs/09-MODEL-CATALOG.md](docs/09-MODEL-CATALOG.md)。

## 开发

```sh
sh scripts/precommit.sh                          # 文档/lint/单测/客户端/端到端/功能/发布包烟测/数字/部署自检
node scripts/validate-model-catalog.mjs packages/cost-ledger/models.example.yaml
node scripts/smoke-clean-install.mjs             # npm pack → 临时 DSH_HOME 解包运行
```
