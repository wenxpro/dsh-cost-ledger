# 插件订阅取证（I2）

> 目的：回答 **Q-10**（第三方插件能否订阅 `session/event`），顺带确认真实事件序列与错误码形态。
> 日期：2026-11-30 · 宿主 `dsh@0.2.2-rc.5`

## 方法

1. 在工作区写一个只读探针 bundle：[packages/spike-probe](../../../packages/spike-probe)。
   - `index.js` 用 `ctx.effect()` + `ctx.on('session/event', (session, event) => …)` 订阅，把 `{session, seq, type, hasUsage, reason, code}` 追加到 JSONL；不读也不写消息内容。
   - `cordis.patch.yml` 插一行 `spike-probe`，`config.outFile` 指向 `.spike/events.jsonl`（已 gitignore）。
2. 建**独立 profile**，不碰 desktop：

   ```sh
   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" "$DSH_INSTALL_DIR/lib/bin.js" \
     plugin --profile spike add /workspace/dsh-cost-router/packages/spike-probe
   ```

   `spike` 从 `dsh-base` 模板初始化，`pnpm add` 把包 `link:` 进 profile；`--dump-config` 确认行已进配置树。
3. 该模板默认没有非交互入口，追加 `@deepseek-ai/dsh-headless` 到 `spike` 的 `dsh.profile.bundles`，再运行：

   ```sh
   "$DSH_NODE_EXECUTABLE" "$DSH_INSTALL_DIR/lib/bin.js" --profile spike headless "只回复 ok"
   ```

## 结果

- 探针在**加载时**写入 `probe-loaded`，在**卸载时**写入 `probe-disposed`，中间捕获 **18 条**已提交事件，`seq` 从 0 连续递增：

  | 事件类型 | 次数 |
  |---|---|
  | `permission/preset`、`sandbox/mode`、`approval/policy` | 各 1 |
  | `agent/inbox/spliced` | 2 |
  | `turn/start`、`step/start`、`step/end` | 各 1 |
  | `system/message` | 1 |
  | `user/message` | 3 |
  | `request/header`、`request/context` | 各 1 |
  | `session/title`、`session/title-llm-request` | 各 1 |
  | `assistant/attempt` | 1 |
  | `turn/end` | 1（`reason: error`，`code: MISSING_CREDENTIAL`） |

- 该回合因 `spike` profile 缺 `DEEPSEEK_API_KEY` 而失败（`llm-deepseek` 报 `MISSING_CREDENTIAL`），因此**没有** `assistant/message`，usage 路径未在真实回合验证。

## 结论

- **Q-10 通过**：第三方插件可以在全局 context 上订阅 `session/event`，签名 `(session, event)` 与文档一致；`session.header.id` 可取会话 id，`event.seq` 单调，可直接作为账本幂等键（`R-6` 的实现依据）。
- **旁证**：`assistant/attempt` 确实出现在日志里且**不带 usage**，与 `R-6`「失败尝试不记账」的口径一致；`turn/end.reason.error.code` 是稳定字符串（本例 `MISSING_CREDENTIAL`），可作为 `R-5` 的触发输入。
- **未关闭**：真实回合（含 `assistant/message`）的合并验证要在 I3 完成——需要给 `spike` profile 配上可用 provider，或换用 desktop 的 provider 配置。

## 副作用

- 本次运行在 `/workspace/dsh-cost-router` 下创建了一个会话 `session-<redacted>…`（写进 `~/.dsh/sessions`，与 desktop 共享 home），会出现在侧栏。属于一次性证据，保留以便复现；不需要时按归档流程删除。
- `spike` profile 位于 `~/.dsh/profiles/spike`，与 desktop 隔离；测完可整体删除。
