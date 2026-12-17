# M1 接缝探测与降级：SEAM_MISSING

**采集日期**：2026-12-02
**对应验收**：AC-FUNC-10
**复现**：`node --test packages/cost-router/test/seams.test.js`
**结论**：缺接缝只停用依赖它的上下文；审计带接缝名；会话可继续

## 1. 判据与实现边界

07 的判据是「移除一个 required 接缝 → 依赖上下文只读、写 `SEAM_MISSING`、会话可继续」。
三条都要能单独验证，因此探测层与插件接线分开：

| 层 | 文件 | 职责 |
|---|---|---|
| 纯函数 | `src/plugin/seams.js` | 探测、判定上下文、生成审计条目 |
| 接线 | `src/index.js` | 依判定选 sink、决定是否打开 domain、写审计与诊断 |

「只查存在性」是不够的：`ctx.commands` 存在而 `register` 不是函数，等于没有。
所以每个接缝都带 `probe(ctx)`，检查的是**形状**。

## 2. 一处必须先说清的取舍：dryRun 下 storage 不是必需接缝

`inject` 里 `storage` 声明为**可选依赖**（`optional = ['storage']`），
原因是 cordis 的 inject 是静态的，无法按配置切换；而 `dryRun: true` 根本不写库。

因此接缝清单里 `storage` 带 `optionalWhen(config) => config.dryRun === true`：

| 配置 | 无 storage 时 |
|---|---|
| `dryRun: true` | **不算缺失**（本来就不写库），`seams.ok = true` |
| `dryRun: false` | 算缺失，账本只读，写 `SEAM_MISSING` |

这一条是实测发现的：第一版没有 `optionalWhen`，spike profile（`dryRun: true`）
每次启动都写一条 `seam-missing` 审计——那是**虚报故障**。

## 3. 真机同款环境实测

脚本 `.spike/probe-seams2.mjs`（临时探针，不入库），`dryRun: false` 且 ctx 无 `storage`：

```
seams.ok: false | contexts: {"ledger":false,"surface":true,"route":true,"pricing":true}
模式      接管路由
接缝      缺 1 个：ctx.storage.domain.open
价表      42 个 provider / 2016 条规则 / 1222 个模型
audit: 2026-12-02T18:34:11.316Z  seam-missing  ctx.storage.domain.open 缺失：账本退化为内存缓冲：行只统计不落盘
```

三点核对：

| 判据 | 观测 |
|---|---|
| 依赖上下文只读 | `contexts.ledger = false`，`surface` 仍 `true`（`/cost status` 可用） |
| 写 `SEAM_MISSING` | `/cost audit` 直接读得到，带接缝名与后果 |
| 会话可继续 | 事件照常接受与计价，只是不落盘；`apply` 不抛错 |

对照：同一个 ctx 加 `dryRun: true` → `seams.ok: true`，`/cost audit` 显示「暂无审计记录」。

## 4. 覆盖

`seams.test.js` 19 项：

| 组 | 内容 |
|---|---|
| 探测 | 三条齐全；缺 storage/commands/on 各自只报自己；形状不符算缺失；getter 抛错按缺失处理；空 ctx 全缺 |
| 上下文判定 | 缺 storage 只关 ledger；缺 commands 只关 surface；缺 `ctx.on` 关 ledger |
| dryRun 语义 | 缺失不算降级、不写审计；与 `dryRun: false` 的对照 |
| 审计 | 每条缺失一条记录、含 `seam`/`context`/`consequence`；不合并；齐全时不产生 |
| 清单自洽 | 反查；所有项 `required` 且有 `probe` |
| 与 apply 联动 | 不抛错、事件照常接受；`/cost audit` 读得到；齐全时给「暂无审计记录」 |

## 5. 顺带修掉的问题

`/cost audit` 此前恒返回空数组——审计表建了但没有任何写入者，命令是个假实现。
现在两条路径都会进内存审计日志：

1. 接缝缺失（启动时探测）；
2. `LedgerGap`（队列溢出、关闭时放弃写入）。

`LedgerGap` 与接缝审计在 domain 打开后也会落盘到 `audit` 月桶。

## 6. 尚未覆盖

| 项 | 说明 |
|---|---|
| 每次 `llm/adapters-updated` 后重新探测 | R-9 要求运行期复查，当前只在启动时探测一次 |
| `pricing` / `route` 两类接缝 | 对应能力（联网刷新、路由切换）未实现，清单里先保留上下文位 |
| `engines.dsh` 版本校验 | 由宿主执行（03 §7），插件不做 |
