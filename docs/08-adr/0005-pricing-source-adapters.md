# ADR-0005：定价源用适配器 + 周期/手动刷新，换算基准留在站点配置

> 状态：Proposed
> 日期：2026-11-30
> 决策人：项目所有者
> 影响范围：pricing 上下文、`R-7`、AC-FUNC-07/AC-FUNC-08/AC-SEC-05、M1
> 修订：默认改为 **宿主内置目录 + 本地 `manual` 覆写**（零网络依赖），联网适配器降为可选扩展（[ADR-0013](0013-architecture-simplification.md)）。

## 1. 背景

站点定价的形态差别很大：New API/One API 系的倍率接口、OpenRouter 系的 per-token 定价、只在文档/公告里的表格、以及完全没有接口的订阅站。用户明确要求：**价格从站点获取，可周期抓取，也可手动触发**，不接受逐模型人工录入。

难点不在抓取，而在口径：倍率需要基准才能变单价；目录价还要乘充值折扣；缓存价常常缺失；峰谷窗口不一定在接口里。

## 2. 备选

| 方案 | 优点 | 代价 | 否决理由 |
|---|---|---|---|
| A 每次请求实时探测 | 价格最准 | 请求路径依赖外部网络，延迟与失败面不可接受 | 与 KPI-5 冲突 |
| B 周期 + 手动刷新，适配器归一化，基准留配置 | 请求路径零外部依赖；口径错可定位到站点字段 | 价格滞后一个周期；每站适配器有维护成本 | — |
| C 逐模型人工录入 | 最可控 | 维护成本随模型数线性增长 | 用户明确否决（但保留 `manual` 源作为无接口站的兜底） |

## 3. 决策

采用 **B**：

- 适配器只做「取原始数据 + 归一化」，不换算成美元；`kind ∈ {newapi, openrouter, json, manual}`（`manual` 是用户维护的本地文件，走同一归一化契约）；
- 换算基准（`quotaPerUnit`、池的 `discountFactor`）作为配置填**一次**；
- 快照不可变、带 `hash`；内容未变不产生新版本；失败保留旧快照并把指针标 `stale`；
- 刷新单飞；凭据每次刷新时经 `ctx.credentials` 解析；
- 网络边界：主机白名单、强制 https、禁止跨主机重定向、响应大小上限、超时、退避。

## 4. 后果

- 正面：模型调用路径不依赖任何外部定价服务；口径错误可复现、可对账；新增站点只需加适配器或一个 `manual` 文件。
- 负面：价格最多滞后一个刷新周期；站点结构变化会让适配器失效（`PRICING_SHAPE_UNSUPPORTED`）；`manual` 源仍需人工维护，但只针对无接口的站点。
- 迁移/兼容：`formatVersion` 控制快照格式；新增 `kind` 不影响旧快照读取。
- 需要补的验收：AC-FUNC-07（单飞与 hash）、AC-FUNC-08（失败保留）、AC-SEC-04（主机边界）、AC-SEC-05（夹具）。

## 5. 复审触发

- 目标站点提供实时价或 webhook；
- 实测同一站点日内价差 > 20%（说明周期不够）；
- 适配器维护成本超过收益（站点数 > 5 且结构各异）。

## 6. 实施记录

- 实际结果：**部分实现**。
  - 已实现：`host-catalog` 加载器（`src/pricing/catalog.js`，本机实测 44 个 provider / 2250 条规则）、
    `manual` 覆写（含为宿主目录未收录的 provider 建价）、抓取结果的四项机械校验与缓存
    （`src/pricing/scrape.js`、`src/pricing/scrape-cache.js`）。
  - 未实现：联网拉取入口（`/ledger refresh` 命令、HTTP 抓取、模型抽取调用）。校验与落盘已就绪，
    缺的是「怎么拿到 HTML」那一段。
  - 可选源（`newapi` / `openrouter` / `json`）按 ADR-0013 降为扩展，未启动。
- 证据：[archive/evidence/M1-host-integration.md](../archive/evidence/M1-host-integration.md)、
  [archive/evidence/M1-architecture-simplification.md](../archive/evidence/M1-architecture-simplification.md)
- 与原估算的偏差：原计划先建多源联网框架（ETag、白名单、单飞、退避），实际改为「宿主目录 +
  本地覆写」优先。理由：本机实测宿主已自带 44 个 provider 的价表，而 Q-4（站点定价接口）至今未验，
  先建联网框架没有依据。
- 未关闭后续项：联网拉取入口、`allowedHosts` 白名单校验、`etag` 复用。
