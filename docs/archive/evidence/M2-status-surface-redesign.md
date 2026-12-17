# `/cost` 文本与设置面板的对齐重做

**采集日期**：2026-12-15
**宿主**：`dsh@0.2.2-rc.5`，desktop profile（反馈来自 2026-12-15 17:0x 的真实会话）
**结论**：两根时段条改为**共用一个网格**（标签／条／金额／行数四列），空态不再画假条；`/cost status` 文本按**显示宽度**对齐，并在首屏固定给出「今日金额」；契约升到 `dcr-status/3`

> **后续**：同日第二轮把首屏改成「基准对比 + 主/子代理各自省了多少」，并给账本行加了自代理归因与路线来源，契约升到 `dcr-status/4`——见 [M2-savings-attribution](M2-savings-attribution.md)。本文件描述的第一轮形态已被它取代。

## 1. 反馈与根因

真机反馈：「谷段 暂无／峰段 $0.010359 很明显没有对齐，缺乏设计感」。

- **面板**：每行是独立的 `grid-template-columns: 34px 1fr auto` 网格，`auto` 列按**各自内容**取宽——「暂无」与「$0.010359（4 行）」左边缘对不齐、条长也不一致；空态那条还画了整宽灰槽，视觉上像有值。
- **文本**：标签列补齐用 `String.length`，中文按 1 列算，等宽渲染下值列错位；首屏有时段数据时**不显示今日总额**，读者得去详情里找。

## 2. 改动

宿主文本（`packages/cost-router/src/plugin/commands.js`）：

- 新增 `displayWidth()`（CJK 与全角按 2 列）与按显示宽度补齐的 `pad()`，标签列统一 10 列。既有断言的间距（4 字标签 2 空格、2 字标签 6 空格）恰好就是 10 列，所以 964 项单测**零改动**通过。
- 首屏第一行固定为「今日金额」——两个时段的条是它的**拆分**，不是替代品。
- 时段说明缩短为「谷段走 preferred，峰段走 recommended」；原括号里的解释在窄容器里会折成三行。
- 契约 `dcr-status/2` → `dcr-status/3`（客户端不认识就显示「版本不匹配」，不静默错位）。

面板（`packages/cost-router-client/lib/client.js`）：

- 两根条放进**同一个**网格：标签 44px／条 1fr／金额 108px（右对齐、等宽数字）／行数 52px。
- 值拆成金额、行数、补充说明三部分；反事实（「按 preferred 算 …」）不再挤在金额格里，单独成一行备注。
- 条长改为**占今日总额的比例**：只有峰段有数据时它就是满格——那是事实，比「单条固定 62%」诚实。
- 空态：金额列写「暂无」并降级为三级色，**不画填充条**。
- 首屏新增「今日」卡（金额 + 行数）；详情键列 84px → 96px。

## 3. 验证

- `node --test packages/cost-router/test/`：**964 项，失败 0**（未改任何既有断言）。
- 客户端三层：`contract.test.mjs`、`session-retry.test.mjs`、新增 `render-shape.test.mjs`（共用网格 8 单元格、空态 `is-empty` 且无填充条、占比条 100%、今日卡、契约不匹配必须报错）全过；`render-shape` 已接入 `scripts/precommit.sh` 的 2b 层。
- 离线驱动真实 bundle 的 `CostSection`（React 桩 + 组件展开），元素树与设计一致：

```
div.dcr-body
  div.dcr-today      今日 «$0.010359» «4 行»
  div.dcr-win        （一个网格，8 个单元格）
    label 谷段 · track（无填充）· amount is-empty «暂无» · rows «»
    label 峰段 · track ▸ fill [width 100%] · amount «$0.010359» · rows «4 行»
  div.dcr-notes      «谷段走 preferred，峰段走 recommended» / «峰段：按 preferred 算 $0.030000»
  div.dcr-groups     配置 / 账本 …（契约行不显示）
```

## 4. 真机验证（2026-12-15 17:25–18:14 CST）

桌面应用重启后（进程 pid 18156 → 20069），真实诊断出现新的 `ready`（`09:25:23Z`，`statusLines` 23 → 24，正是首屏多出的「今日金额」）。用 Computer Use 在**部署里的 desktop profile** 上核了两处：

- **设置 → 成本路由面板**：顶部「今日 $0.010359 · 4 行」卡；两根条在同一网格里，金额右对齐到同一列（谷段「暂无」为三级色且**没有填充条**，峰段条满格＝今天的钱全在峰段）；说明行已缩短为「谷段走 preferred，峰段走 recommended」。
- **会话里的 `/cost status` 文本**：展开后值列齐平（标签列 10 列），首行是「今日金额」，契约行 `dcr-status/3`；同一会话里的旧胶囊仍是 `dcr-status/2` 且没有「今日金额」，新旧可对照。

账本、诊断与路由判定路径未受影响——本次只改渲染。
