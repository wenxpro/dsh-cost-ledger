# 收益口径与主/子代理归因（账本字段 + 首屏重做）

**采集日期**：2026-12-15
**宿主**：`dsh@0.2.2-rc.5`，desktop profile
**结论**：账本行新增 `origin`／`parentSession`／`delegationDepth`／`routeSource`；`/cost status` 首屏改为「基准对比（毛／重灌／净）＋ 主代理／子代理各自省了多少 ＋ 委派／归属／策略」，初始化与排障信息降级到详情的「诊断」组；契约 `dcr-status/3` → `dcr-status/4`

## 1. 反馈

> 「应该体现自动接管后能节省多少成本，类似于使用基准线做对比本来是多少；使用自动代理后主 agent 和子 agent 分别降低了多少。这些信息只是再初始化的时候有用。」

## 2. 口径（先定死，否则是假账）

- **基准线**：`shadow` ＝同一批 token 按 preferred 算。只有当每个角色的 preferred 就是**宿主默认模型**时，它才等于「不接管会花多少」，面板才写「不接管」；否则写「按 preferred 算」（`baselineLabel()`；宿主默认经**可选注入**的 `agentDefaultModel.currentSelection()` 读取，只读，不参与路由）。
- **必须扣重灌**：净节省 ＝ 毛节省 − 重灌代价。切换打碎前缀缓存多付的钱不在影子对比里。
- **覆盖不全不做差**：`shadowSavings` 只统计两种成本都有的行；只要还有 unpaired，就显示「净 —（影子覆盖不全，不做差）」，不给数字。
- **多记账单位不合计**：换算率不是这里能决定的。
- **质量未知**：账本只有成本、没有质量信号——面板只说「更省」，不说「更好」。
- **归因边界**：只有 `routeSource = plugin` 的行算自动接管的功劳；子代理被 `tool-subagent.agentOptions` 钉住、创建时继承、用户手动切，都归 `host`。

## 3. 数据层

- **映射**：`toLedgerInput()` 从 `session.header` 搬 `origin`／`parentSession`／`delegationDepth`（只搬存在且类型正确的值；顶层会话 `delegationDepth: 0`，它是「主代理」这个判断的唯一依据）。
- **写入**：`toLedgerEntry()` 落盘，缺省不写空壳；schema 只增可选字段，旧行照常可读。
- **路线来源**：插件观察 `model/selection` 事件——自己 `select()` **之前**先挂号（宿主 `select()` 内部同步派发 `session/event`，之后挂号会晚一步；见 §7），紧随其后的那条归 `plugin`，其余归 `host`；`accepted` 诊断行也带上它，真机可直接核对。
- **聚合**：`costByGroup()` 统一口径，派生 `costByAgentKind`（主／子／未知）、`costByRouteSource`（插件／宿主／未知）、`delegationStats()`（子会话数／父会话数／行数）。

## 4. 渲染

首屏（`dcr-status/4`）：

```
今日金额  $0.010359（4 行）
基准      不接管 $0.010359（影子覆盖 4/4 行）
节省      毛 $0.000000 · 重灌 $0.001029（1 次） · 净 $-0.001029
主代理    实际 $0.007766 · 不接管 $0.007766 · 省 $0.000000（3 行）
子代理    实际 $0.002593 · 不接管 $0.002593 · 省 $0.000000（1 行）
委派      1 个子会话 / 1 个父会话（1 行）
归属      插件切换 0 行 · 宿主选择 4 行
策略      当前 peak · 谷段 deepseek/deepseek-v4.1-flash · 峰段 tencent/hy4-flash
```

详情：**策略**（角色路线）／**时段**（谷段、峰段各自的实际·基准·省）／**账本** 平铺；**诊断**（模式、槽位、本地时间、时段、接缝、队列、价表、来源、稳定性、上下文、账户与池）默认折叠。

面板：收益卡（今日 ＋ 基准 ＋ 毛／重灌／净三枚）＋ 主/子代理网格（标签／条／实际／省，条长＝占今日总额的比例）＋ 委派／归属／策略；异常置顶；诊断折叠。

截图（真实 `client.js` bundle 经 Chrome 离线渲染，非手绘 HTML）：设计样例（§4 数据）与真实桌面账本 2026-12-15（217 行）截图仅本地核验，按仓库约定不入库。

## 5. 验证

- 单测 **990 项**（新增 16 项 `attribution.test.js`：映射／写入／schema／三类聚合／基准线／节省分量／异常收集／路线来源接线，含同步派发与 `select()` 抛错两条回归；另新增 10 项 `reasoning-effort.test.js` 覆盖切换时的 effort 保留，见 [M2-peak-switch-live](M2-peak-switch-live.md) §5），失败 0。
- 客户端三项：契约、取数、**渲染形状**（新结构）全过；`render-shape` 与 `attribution` 已接入 `scripts/precommit.sh`。
- 离线驱动真实 bundle 渲染 `CostSection`，结构与设计一致。

## 6. 未验证 / 待决

- **真实数据驱动**：2026-12-15 23:55 CST（Asia/Shanghai）用真实桌面账本（`~/.dsh/storages/cost_router/`，当日 217 行 / 合计 `$0.680505`）驱动插件自身的 `apply()` + `/cost status`，输出为 `dcr-status/4`：首屏有今日／基准／节省／主代理／未归因／归属／策略，详情有策略／时段／账本／诊断；旧行归「未归因」，归属只有宿主选择 140 行与未归因 77 行（当时部署尚未产生插件切换行）。新桌面进程于 23:37:55 CST 加载新版本（诊断 `ready` / `statusLines: 27`），23:45:01–23:45:37 CST 的真实会话写入 5 行带 `delegationDepth: 0`（主代理），映射已生效。
- **人工视觉复核**：桌面重启后插件已加载、真实数据渲染结构已验证；但本自动化没有对桌面 UI 做截图核对（面板观感仍需人眼确认一次）。
- 旧行没有归因字段 → 面板里归「未归因」；要看主/子分账需要新会话。
- [ADR-0010](../../08-adr/0010-session-as-unit.md) §7 的 (a)(b)（是否对自代理停止主动切换／是否按 `origin` 分槽位）仍未决。

## 7. 复核修正：`select()` 同步派发导致 `routeSource` 错标（2026-12-15）

- **真机证据**：`.spike/verify-peak/cost-router.diag.jsonl` 中 `13:45:14.936Z` 插件放行 `route-switch`（`verify-1797342305806`，`to: tencent/hy4-flash`）；该会话下一回合 `14:00:34.300Z` 的 `accepted` 行（`model: tencent/hy4-flash`）却带着 `routeSource: "host"`。插件切的路线被记成宿主选择，会让「归属／插件切换」永远归零——正好打穿本页的收益归因。
- **根因**：宿主 `agent.model.select()` 内部 `session.append('model/selection')`，而 `Session.commit()` 会**同步**调用 `session/event` 观察者（`dsh-session/lib/index.js:1657-1677`）。原实现在 `select()` 返回**之后**才 `pendingPluginSelection.add(sessionId)`，观察者先一步把这条选择判成了 `host`；残留的挂号还会把下一次宿主选择误标成 `plugin`。
- **修复**：挂号移到 `select()` 之前；`select()` 抛错时在 catch 里清理；不改变其余决策与审计。新增两条回归测试：假 agent 的 `select()` 内同步 `emit('session/event')`（断言本次 `plugin`、下一次宿主选择 `host`），以及 `select()` 抛错后的清理（断言下一次宿主选择 `host`）。
- **验证**：`node --test test/attribution.test.js` 16 项全过；`sh scripts/precommit.sh` 全绿（990 项单测）。隔离真机 run7（`.spike/verify-peak/run7-reasoning-effort.diag.jsonl`）里 `route-switch` 之后下一回合 `accepted`（seq 35）带 `routeSource: "plugin"`——修复前同场景为 `host`。
