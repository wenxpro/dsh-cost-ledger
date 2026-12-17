---
status: Final
owner: 项目所有者
based-on: dsh@0.2.2-rc.5
reviewed-at: 2026-12-03
reviewed-commit: e941dfe
---

# 2026-12-03 · M1 界面代码审查与文档审核

## 1. 评审对象

| 项 | 值 |
|---|---|
| 代码 | `packages/cost-router-client/`（`d90ef96` + `e941dfe`） |
| 文档 | [M1-client-surface](../evidence/M1-client-surface.md)、[00-README](../../00-README.md) 证据索引 |
| 外部依据 | DeepSeek Harness 官方文档：<https://deepseek-harness.github.io/deepseek-harness/develop/basic/>、`reference/cookbook/adding-a-settings-card`、`reference/subsystems/client-modules`、`reference/subsystems/slots` |
| 宿主版本 | `@deepseek-ai/dsh 0.2.2-rc.5`（`dsh web` 真机） |

## 2. 结论

**不通过（审查发现 4 项必须修，已全部修复并复跑；现为通过）。**

复跑证据见 §5。

## 3. 必须修（已修复）

### R-1 设计令牌名拼错，暗色主题不跟随

| 项 | 内容 |
|---|---|
| 位置 | `lib/client.js` 的 `CSS` 常量 |
| 现象 | 用 `--dsw-alias-bg-l2`，运行时**不存在**；`<pre>` 背景一直落到硬编码兜底 `rgba(127,127,127,0.08)` |
| 影响 | 暗色主题下代码块底色不随主题变化，对比度不达标 |
| 依据 | 运行时枚举 `body` 上的主题规则，共 454 个令牌，无 `bg-l2`；真实名为 `--dsw-alias-bg-layer-2` |
| 修复 | 改用 `--dsw-alias-bg-layer-2`；字体改用 `--ds-font-family-code`（原为硬编码 `ui-monospace, SFMono-Regular…`） |

同批核对的令牌全部真实存在：`--dsw-alias-label-primary` / `-tertiary`、`--dsw-alias-border-l2`、`--dsw-alias-state-error-primary`、`--dsw-focus-ring-width` / `-color`。

### R-2 组件直接读宿主服务，违反官方 Slots 约定

| 项 | 内容 |
|---|---|
| 位置 | `apply` 里的模块级 `ctxRef`，组件内 `remote()` / `sessions()` |
| 现象 | 组件通过闭包直接访问 `ctx.remote` 与 `ctx.get('sessions')` |
| 影响 | 官方文档明写「组件绝不会收到 `ctx`……service 与 model object 留在 `apply` closure 中，只向组件投影 callback 或 observable source」。当前写法让组件与宿主服务强耦合，无法独立测试，且宿主改形时错误只会在渲染期暴露 |
| 修复 | 注册项增加 `inject` face，返回 `readStatus()`；组件只接收 `{ readStatus, t }` 两个 prop。服务读取全部发生在调用时，注册阶段不碰 |

### R-3 验证脚本把「弹窗遮挡」误判为「槽位未注册」

| 项 | 内容 |
|---|---|
| 位置 | `test/verify-in-browser.mjs` |
| 现象 | 页面存在 `Preview Notice` 模态时，设置入口点不开，脚本报「设置导航里没有成本路由——客户端槽位未注册」 |
| 影响 | 这是一次真实误判：槽位其实已注册（`slots.entries('settings.section')` 能查到 `cost-router`）。脚本给出的结论指向错误方向，会浪费排查时间 |
| 依据 | 一次实测中注册表有 6 条（含 `cost-router`），而脚本报未注册；同一次页面上存在 `Continue` 按钮 |
| 修复 | 脚本进入设置前先关闭阻塞弹窗（`Continue` / `Got it` / `OK` / `知道了` / `继续`），并把该原因写进注释 |

### R-4 文档与实现不一致（文档审核）

| 项 | 内容 |
|---|---|
| 位置 | [M1-client-surface](../evidence/M1-client-surface.md) §4「三条约束」 |
| 现象 | 第 1 条写「槽位注册必须在 `ctx.inject` 里」，但当时未记录 R-2 的 inject face 要求；§2 的「手写 bundle」也没有给出令牌依据 |
| 修复 | 补齐 inject face 约束、令牌核对记录与本次审查结论 |

## 4. 建议修（本次未做，已记录）

| ID | 项 | 现状 | 建议 |
|---|---|---|---|
| S-1 | ~~未使用 `ui-primitives`~~ **已关闭** | 改为 `require('@deepseek-ai/dsh-client-ui-primitives').Button`（实测 320 个导出，非 Icon 118 个）；刷新按钮已替换 | 实证 `variant` 只有 `ghost`/`primary`、`size` 只有 `sm`/`md`，传入其他值静默无效——已写进证据文档 |
| S-2 | 会话 id 取自 `sessions.manager.listSnapshotCache` | 宿主内部结构，非公开契约 | 公开面 `sessions.search()` 实测返回 `{ok:false}`；保留内部路径但明确标注升级风险，宿主升级时按「没有活动会话」降级 |
| S-3 | 取数走文本 | `/cost status` 返回纯文本，界面无法按字段排版 | 受 Remote namespace 构建期生成限制；等宿主开放插件自定义 namespace 再改结构化 |
| S-4 | 无样式隔离 | 全局注入 `style` 标签，类名靠 `dcr-` 前缀避让 | 官方用构建期 CSS Modules；手写方案下前缀是唯一手段，可接受 |

## 5. 检查执行表

| 改动类型 | 命令 | 样本/结果 |
|---|---|---|
| 单元与契约 | `node packages/cost-router-client/test/contract.test.mjs` | PASS：lazy-CJS 形状、`apply`/`inject`、仅 `require("react")` |
| 全量单测 | `sh scripts/precommit.sh` | 815 项，失败 0 |
| 真机 UI | `DCR_URL=… node packages/cost-router-client/test/verify-in-browser.mjs` | PASS：设置分区渲染，`/cost status` 返回真实文本；截图 `/tmp/dcr-after-review.png` |
| 设计令牌 | CDP 枚举 `body` 主题规则 | 454 个令牌，逐名核对本文用到的 7 个 |
| 文档一致性 | `python3 scripts/check-docs.py` / `node scripts/check-facts.mjs` | 0 错误 |

## 6. 剩余风险

1. **Desktop 未验证**：只在 `web` profile 跑过；桌面版是 Electron 独占 profile，CLI 无法启动。
2. **`sessions.manager` 是内部结构**：宿主升级后可能取不到会话，表现为「没有活动会话」，不会崩溃（已做 try/catch 与能力探测）。
3. **手写 bundle 无构建期类型检查**：字段写错只会在运行时报错。契约测试覆盖形状，不覆盖业务逻辑。
