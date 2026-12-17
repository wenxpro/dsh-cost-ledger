# M3 历史复盘与长期统计口径（`dcr-panel/2`）

**采集日期**：2026-12-16
**宿主/环境**：`dsh@0.2.2-rc.5`；单元测试 + 客户端渲染 + precommit
**结论**：按 [ADR-0016](../../08-adr/0016-m3-history-contract.md) 收敛 M3：账本行固化 `baseline` 基准血缘；新增近 30 天历史聚合（按日/角色/时段/候选/来源/主子/池/基准）；面板契约升 `dcr-panel/2` 并直接展示历史分组（不折叠）；删除 `recommended` 自动建议与曲线/刷新成功率门禁。

## 1. 变更

| 位置 | 改动 |
|---|---|
| `packages/cost-router/src/domain/specs.js` | `LedgerEntry.baseline?: {provider, model, candidateId?}` 只增可选 |
| `packages/cost-router/src/ledger/write.js` | `toLedgerEntry` 透传/校验 `baseline`，旧行缺省不写 |
| `packages/cost-router/src/index.js` | `enrichWithPricing` 写入基准元数据；`statusInput` 全量读取桶并装配 `historyReport`（近 30 天） |
| `packages/cost-router/src/ledger/history.js` | 新增 `historyReport` / `baselineKeyOf` / `HISTORY_DAYS=30` / `HISTORY_MIN_SAMPLES=30`；按基准分组、基准未知不混算、样本不足标记 |
| `packages/cost-router/src/plugin/commands.js` | 面板契约升 `dcr-panel/2`；输出 `history` 与直接展示的「近 30 天」详情组（区间/花费/样本/按基准/按日/按候选） |
| `packages/cost-router/src/plugin/i18n.js` | 新增历史复盘中英文文案 |
| `packages/cost-router-client/lib/client.js` | 契约常量升 `dcr-panel/2`；其余渲染复用结构化分组 |

## 2. 验证

- 单元测试：`node --test test/` 通过（含新增 `test/history.test.js` 5 项：30 天窗口、基准分组/unknown 不混算、角色/时段/候选/来源/主-子/池分组、不可信成本排除、多单位不合计；`preferences.test.js`/`shadow-integration` 断言 `baseline` 落盘；`commands.test.js` 历史分组 zh/样本不足；`status-readback.test.js` 非今日行进历史但今日仍只算今日）。
- 客户端：`render-shape.test.mjs` 覆盖历史平铺分组与样本不足展示；契约 `/2` 守卫通过；`session-retry` 仍按 `/cost --json --locale` 取数。
- `sh scripts/precommit.sh` 全绿（1041 项单测，0 失败）。

## 3. 边界

- 真实生产 KPI-2/KPI-3 仍靠上线后人工/观测；历史面板为只读聚合，不自动改配置。
- 旧账本行无 `baseline` 归「基准未知」组，不补算历史影子成本。
- SVG 曲线与周期刷新/KPI-6 自动统计未实现（后者已移出 M3 门禁）。
