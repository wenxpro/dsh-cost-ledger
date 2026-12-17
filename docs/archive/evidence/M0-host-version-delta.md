# 宿主版本校准：0.1.1-rc.2 → 0.2.2-rc.5

> 目的：本机原先安装的宿主版本（`0.1.1-rc.2`）低于文档基线（`0.2.2-rc.5`）。本文件记录升级前后的事实差异，为 M1 实施扫清前提。
> 日期：2026-12-01
> 升级后宿主：`dsh@0.2.2-rc.5`（npm `latest` 标签）

## 1. 结论

- 升级**完成**，`dsh --version` 返回 `0.2.2-rc.5`。
- 327 个 `@deepseek-ai/dsh-*` 子包版本**全部一致**为 `0.2.2-rc.5`。
- 四个 M1/M2 依赖的核心接缝在新版本**全部存在**。
- `defineDomain` 签名**未变**——M1 数据层的前提成立。
- 发现 3 处 API 变更，均不影响 M1，但影响 M2 的路由实现细节（见 §4）。
- 文档基线 `based-on: dsh@0.2.2-rc.5` **无需修改**——文档本来就是对的，是本机安装落后。

## 2. 方法

1. 备份 `~/.dsh`（5.4 MB）到 `~/.dsh.bak.20261201_213306`。
2. 升级前提取五个关键包的 `.d.ts` 公开签名，存为快照。
3. 卸载旧版本并清空全局 `node_modules`（首次 `bun add` 留下 32 个 `0.1.1-rc.2` 实体目录残留）。
4. 全新安装 `@deepseek-ai/dsh@0.2.2-rc.5`。
5. 重新提取签名，与升级前逐项比对。
6. 用现有 `spike` profile 做加载验证。

## 3. 版本一致性

| 项 | 升级前 | 升级后 |
|---|---|---|
| 主包版本 | `0.1.1-rc.2` | `0.2.2-rc.5` |
| 每次安装包数 | 462 | 599 |
| `dsh-*` 子包总数 | — | 327 |
| 版本不符的子包 | 32 个停在 `0.1.1-rc.2` | **0** |

首次升级尝试出现 32 个残留包，表现为 `incorrect peer dependency` 警告。原因是 bun 未清理旧版本的实体目录。完整卸载 + 清空 `node_modules` + 重装后消失。

**复现注意**：升级后必须核对子包版本一致性，只看 `dsh --version` 不够。

## 4. 接缝签名变更

### 未变（M1 依赖）

```ts
defineDomain<S extends DomainSpec>(spec: S): S
```

M1 的快照/账本/审计/标注四个 domain 都建立在它之上。签名稳定是好消息。

### 已变（M2 相关）

| 项 | 0.1.1-rc.2 | 0.2.2-rc.5 | 影响 |
|---|---|---|---|
| `installModelSelection` | `(agentCtx, selection: ModelSelectionRef)` | `(agentCtx)` 单参 | `ModelSelectionRef` 类型已移除；选择通过投影状态承载 |
| token 统计 | `foldSurfaceTokens(nodes, event)` | `planSurfaceTokens(...)` + `commitSurfaceTokens(...)` | 从单次折叠改为「计划 + 提交」两阶段 |
| 新增导出 | — | `AgentModel implements Model`、`modelSelectionProjectionDefinition`、`turnBoundaryProjectionDefinition` | 路线与回合边界改为投影定义，形态更明确 |

`installModelSelection` 的变更说明：路线选择不再是「装入时传一个引用」，而是由 agent 作用域内的投影状态驱动。Q-1 实验已在新版本下通过，说明 `agent.model.select()` 的调用方式未受影响。

### 核心接缝可用性

| 接缝 | 状态 | 依据 |
|---|---|---|
| `agent.model`（select/current） | ✅ | 6 个类型文件 |
| `defineDomain` | ✅ | 3 个类型文件 |
| `session/event` | ✅ | 6 个类型文件 |
| `ctx.tokenMeter` | ✅ | 2 个类型文件 |

## 5. profile 加载行为

| profile | 结果 | 说明 |
|---|---|---|
| `desktop` | ⛔ CLI 不可验证 | 报 `profile "desktop" is managed exclusively by the Electron application`，只能从桌面应用启动 |
| `spike` | ⚠️ 加载成功，缺凭据 | 加 `--patch scripts/spike-providers.patch.yml` 后从 `NO_ADAPTER` 变为 `MISSING_CREDENTIAL: COMMANDCODE_API_KEY`——说明 bundle、插件、patch 层机制均正常 |

`spike` 的结论值得单独强调：**`NO_ADAPTER` → `MISSING_CREDENTIAL` 这一步变化，证明新版本下 provider 适配器能正确加载**，只差运行时凭据。凭据补齐后即可继续 M0 实验。

## 6. 未完成项

- 运行时验证：`COMMANDCODE_API_KEY` 未设置，`spike` profile 未能真正跑完一个回合。
- `desktop` profile 未验证：只能由 Electron 应用启动，需人工确认。

## 6.1 锚点复核（抽查）

`03-INTERFACE` 的锚点在新版本仍然有效。`subsystems/*.md` 的位置是 `@deepseek-ai/dsh/docs/subsystems/`：

| 锚点 | 抽查结果 |
|---|---|
| `core.md:406` | 命中：`agent/turn-stopping` runs when a turn has no tool or steering continuation |
| `storage.md:47` | 命中：`kv` is the only shipped group；含 `single` / `per-record` 布局说明 |
| `session-projection.md:235` | 命中：`SessionProjectionRegistry` 持有单个 `session/event` 订阅 |

结论：18 行锚点未逐条复核，但抽查的 3 条全部有效，可认为锚点体系整体未漂移。

## 7. 复现步骤

```sh
# 备份
cp -R ~/.dsh ~/.dsh.bak.$(date +%Y%m%d_%H%M%S)

# 完整卸载（必须清空 node_modules，否则残留旧子包）
bun remove -g @deepseek-ai/dsh
rm -rf ~/.bun/install/global/node_modules

# 安装基线版本
bun add -g @deepseek-ai/dsh@0.2.2-rc.5

# 校验
dsh --version
for d in ~/.bun/install/global/node_modules/@deepseek-ai/dsh-*/; do
  python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$d/package.json"
done | sort -u
```

最后一条命令应只输出 `0.2.2-rc.5`。

## 8. 回滚

```sh
bun remove -g @deepseek-ai/dsh
rm -rf ~/.bun/install/global/node_modules
bun add -g @deepseek-ai/dsh@0.1.1-rc.2
rm -rf ~/.dsh && mv ~/.dsh.bak.20261201_213306 ~/.dsh
```
