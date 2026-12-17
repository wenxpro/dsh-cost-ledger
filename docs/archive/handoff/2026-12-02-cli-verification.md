# Handoff：dsh-cost-router M1 收尾

> 更新于 2026-12-02 19:20。仓库 `f59d075`，工作区干净。
> 上一版（`4a68a33` 时的 handoff）已被本次全部覆盖，只剩「不做 desktop」与
> 「不撤回 commandcodeCatalog」两条约束仍然有效。

## 1. 目标

把 M1 的 20 项验收从「待」推到可判定的终态。**已到极限**：19 项通过、
1 项实测未通过，剩下这一项需要外部输入（见 §6）。

**不做**：桌面版（Electron）验证。desktop profile 被 Electron 独占，
`dsh --profile desktop` 会报 `managed exclusively by the Electron application`。

## 2. 当前状态

| 项 | 值 |
|---|---|
| 仓库 | `/workspace/dsh-cost-router` |
| HEAD | `f59d075` |
| 测试 | **654 项**（`sh scripts/precommit.sh` 五层通过；`--clean` 也通过） |
| M1 验收 | **19 / 20 通过，1 项未通过（AC-DATA-05）** |
| M2 / M3 | 0 / 16、0 / 1（未开始） |
| 证据文档 | 36 份（`docs/10-evidence/`） |

起点是 4/20（不是上一版 handoff 写的 5/20——`AC-FUNC-07` 的状态文本里含
「解析通过」被误计过）。本次新增 15 项。

### 已通过的 19 项

| AC | 关键证据 |
|---|---|
| `AC-DATA-01/02/09/11` | 起点即通过（记账链、固化、小时桶、能力判定） |
| `AC-DATA-03` | 计价引擎 8 条判据 + 估算路径（CJK 分档 2.07/3.14 字符每 token） |
| `AC-DATA-10` | 回填幂等、报告两条自洽等式 |
| `AC-DATA-12` | 空 `provenance` 不落键（修掉空对象被写成 `{}` 的缺陷） |
| `AC-DATA-13` | `LedgerGap` 记入 audit 月桶 |
| `AC-COMPAT-01` | 真实 JSON backend：旧版本可读不重写、per-record 高版本静默屏蔽 |
| `AC-COMPLIANCE-01` | 导出默认脱敏（sha256 前缀），`--reveal` 才明文 |
| `AC-FUNC-01` | R-1 时段判定，25 条黄金向量 |
| `AC-FUNC-02` | R-10 角色解析 + R-2 质量门 |
| `AC-FUNC-07` | 刷新单飞 + hash 去重 |
| `AC-FUNC-08` | 失败保留旧快照、指针标 `stale` |
| `AC-FUNC-10` | R-9 接缝探测与降级 |
| `AC-OPS-03` | 卸载后零残留定时器 |
| `AC-SEC-01` | 出口统一脱敏（8 种密钥形状） |
| `AC-SEC-04` | 网络边界（https/白名单/重定向/流式大小上限/超时） |
| `AC-SEC-05` | 形状守卫 + 三份真实宿主目录夹具 |

## 3. 本次真机验证暴露的 6 个测试抓不到的缺陷

这些是本次最有价值的部分——**每一个都是测试与实现共享了同一个错误假设**。

| 缺陷 | 为什么测试没抓到 | 修复 |
|---|---|---|
| 服务名写成 `ctx.storage.domain.open` | 每处测试都按这个**错误路径**造假 ctx | 改为 `ctx.storageDomain.open` |
| `optional` 挡不住读属性 | 假设可选依赖能安全返回 `undefined` | 全部移进 `inject`，能力由接缝探测判定 |
| domain 比队列先关 | 测试没验 dispose **顺序** | 同一个 disposer：先 flush 再关 |
| 快照缺 `hash/source/base` | 从没拿生成结果过 `PriceSnapshot.parse` | 补齐三字段 |
| `.manifest.json` 被当成 provider | 假 `readDir` 只喂了价目文件 | `readCatalog` 跳过点开头文件 |
| 生成的快照 `id` 写死 `v1` | 同上，从没验过版本递增 | 按上一版推导 |

教训：**真机跑一次 > 加十个测试**，前提是测试不自己造假环境。

## 4. 当前能端到端跑通的链路

```
session/event → mapping → R-10 解析 role/lane → 队列 → 选快照
  → settle 计价 → 小时桶 → 封存
                    ↓
        /cost status（时段、接缝、价表、过期、账本、缺口）
        /cost export（默认脱敏）/cost audit /cost backfill
```

真机观测（`spike` profile，headless）：

```json
{"kind":"ready","snapshots":42,"rules":2016,"models":1222,"dryRun":true,"commands":1,"statusLines":13}
```

`statusLines` 从 11 → 13（新增「时段」「接缝」两行）。进程 3.5 秒正常退出。

## 5. 关键决策（不要推翻）

| 决策 | 依据 |
|---|---|
| 价表来源只有 **宿主目录 + manual** | ADR-0013；已撤回从 Command Code 应用挖价目（`9361216`） |
| 缓存价缺失**不替代** | 实测按 `input` 替代会高估 **+476%** |
| 估算按 **CJK 分档**，不照搬宿主的固定 4 字符 | 实测中文 2.07、英文 3.14；用 4 估中文低估一半 |
| 指针失败时**不清 `latestId`** | 账本行的 `snapshotRef` 已固化 `vN` |
| `stale` **不阻止**计价 | 用旧价比不记好 |
| per-record 高版本**静默屏蔽**，不是报错 | 宿主契约 `backend.d.ts:31-33` |
| 结构不认识就**整份拒绝**，不做部分解析 | 部分解析比全错更危险，因为看起来像成功 |
| `role`/`lane` 是**记账元数据** | 与实际是否切换无关；M1 只读也照记 |

## 6. 唯一未通过项：`AC-DATA-05`

**实测不达标**（真实 860 行抽样）：

| 配置 | 覆盖率 |
|---|---|
| 默认（仅宿主目录） | **0%** |
| 用错模型名配 manual | 67.56% |
| 按真实模型名配全 | 100%（但 5/6 单价是近似值） |

**这不是缺陷**：三个真实 provider 都不在宿主目录里，是 ADR-0013 的既定事实。

**要达标需要用户提供**这 6 个组合的真实单价（站点定价页或账户信息）：

| 行数 | provider | model |
|---|---|---|
| 515 | `commandcode` | `deepseek/deepseek-v4.1-flash` |
| 276 | `deepseek-account` | `deepseek-flash`（宿主目录有此模型，可直接复用） |
| 49 | `commandcode` | `z-ai/glm-5.3-flash` |
| 17 | `commandcode-claude` | `claude-sonnet-5-5` |
| 2 | `commandcode` | `google/gemini-4-neon` |
| 1 | `commandcode-claude` | `claude-haiku-5-5` |

拿到后：

```sh
python3 scripts/export-real-usage.py --out /tmp/real-usage.json
node scripts/measure-coverage.mjs /tmp/real-usage.json --manual <manual.json>
```

脚本在覆盖率 < 99% 时非零退出。

## 7. 环境（`spike` profile）

`~/.dsh/profiles/spike/` 的配置（**desktop 完全没动**）：

```yaml
- id: cost-router
  config:
    dryRun: true
    catalogDir: ~/.dsh/profiles/node_modules/@earendil-works/pi-ai/dist/providers/data
    diagnostics: /workspace/dsh-cost-router/.spike/cost-router-diag.jsonl

- id: llm-pi-ai        # 原本是空配置，不补会报 NO_ADAPTER
  config:
    providers:
      commandcode: { apiKeyEnv: COMMANDCODE_API_KEY, api: openai-completions, ... }

- id: agent-default-model
  config: { provider: commandcode, model: z-ai/glm-5.3-flash }
```

**凭据**：钥匙串服务名 `dsh-commandcode`（不是 `commandcode`），长度 93：

```sh
KEY=$(security find-generic-password -s dsh-commandcode -a "$USER" -w)
```

**跑一次真实往返**：

```sh
env COMMANDCODE_API_KEY="$KEY" \
  node ~/.dsh/profiles/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --profile spike headless "只回答两个字：收到"
```

**一次性 patch 放在 `.spike/`**（已 gitignore）：`cli-windows.patch.yml`、
`storage.patch.yml`（加 JSON backend）、`backfill.patch.yml`。

> **踩坑**：patch 层的 `config` 是**整段替换**，不是深合并。只写一个字段会把
> 其余配置冲掉。要么写全，要么别用 patch。

## 8. 约束（不要动的东西）

- **不要装进 `desktop` profile** —— 你日常在用；且 CLI 无法运行它
- **不要把 `commandcodeCatalog` 加回来** —— 已撤回，理由见 `9361216`
- **不要放宽参数单点校验** —— `check-docs.py` 会拦截文档里手写默认值
- **不要改单位（微→纳）** —— 实测换了无用（ADR-0011 §3a）
- **不要写 `ledger/record.js`** —— 不在本项目范围内
- **不要让测试自己造假环境而不验真机** —— 本次 6 个缺陷全部源于此

## 9. 验证方式

```sh
sh scripts/precommit.sh          # 五层：文档 / 单元 / 端到端 / 功能 / 数字
sh scripts/precommit.sh --clean  # 推 CI 前：删 node_modules 重装再跑
```

`compat-integration.test.js` 在没有宿主包时**整组显式 SKIP**（不是静默通过）。
CI 上会跳过 11 项，本地跑全量。

## 10. 未决问题

| 问题 | owner | 说明 |
|---|---|---|
| `commandcode` 等三个 provider 的真实价 | **用户** | `AC-DATA-05` 的唯一阻塞项，见 §6 |
| 单价是否与真实账单一致 | — | 宿主 usage 无成本字段，只能证算术对，不能证单价选对 |
| ADR 0001/0003/0004/0005/0006/0007 仍是 `Proposed` | 用户 | 实现待 M2，状态正确地保持 Proposed |
| `newapi` / `openrouter` 适配器 | — | 未实现，`SHAPE_CHECKS` 只登记三个已实现的 kind |
| 真实抓取页（HTML → 模型抽取）的形状 | — | 三份夹具是宿主目录，不是 `/cost refresh` 抓的页面 |

## 11. 建议加载的 skill

`execution-loop`（连续执行）、`code-review`（提交前审查）、
`session-handoff`（再次交接时）。
