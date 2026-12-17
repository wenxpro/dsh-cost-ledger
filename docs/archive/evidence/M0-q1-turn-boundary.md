# Q-1 轮次边界切换取证（I3）

> 目的：回答 **Q-1**——在回合边界调用 `agent.model.select()`，是否作用于**下一回合首个 step**，且不打断当前回合。
> 日期：2026-12-01 · 宿主 `dsh@0.2.2-rc.5` · 挂载点本次为 `agent/turn-stopping`

## 方法

1. 探针 bundle：[packages/q1-probe](../../../packages/q1-probe)。
   - `inject = ['agents']`；在**顶层 ctx**（不是 `ctx.effect` 回调里）调用 `ctx.agents.create()`——在 effect 回调内取 `ctx.agents` 会报 `cannot get required service "agents" in inactive context`（见下文「踩坑」）。
   - 建一次性会话，初始路线 A＝`commandcode/z-ai/glm-5.3-flash` + `reasoningEffort: low`。
   - 回合 1 用 `followup()` 驱动；在 `agent/turn-stopping` 里对 `turn === 1` 调用 `select(路线 B)`，B 与 A 只差 `reasoningEffort: high`。
   - 回合 2 再 `followup()`；从会话日志的 `request/header.config` 读出实际生效的路线。
2. 用**独立 profile** `spike` + `--patch scripts/spike-providers.patch.yml`（复用 desktop 的 `llm-pi-ai` provider 配置，不改任何 profile 文件）+ 环境变量注入 `COMMANDCODE_API_KEY`：

   ```sh
   COMMANDCODE_API_KEY=… "$DSH_NODE_EXECUTABLE" "$DSH_INSTALL_DIR/lib/bin.js" \
     --profile spike --patch scripts/spike-providers.patch.yml headless "ping"
   ```

## 结果

同一会话（`session-1`）里只有 2 条 `request/header`：

| seq | reasoningEffort | 说明 |
|---|---|---|
| 12 | `low` | 回合 1 首个 step，用初始路线 A |
| 26 | `high` | **回合 2 首个 step，已切到路线 B** |

配套证据：
- `turn-stopping-fired` 触发 2 次（turn 1，两个回合各一次）；
- `model/selection` 事件在 `select()` 之后写入日志（seq 19），说明选择被持久化；
- `turn/end` 两回合都是 `reason: completed`——**回合 1 没有被切换打断**；
- `select-called` 两次都在 `turn-stopping` 阶段执行；
- 结束时 `agent.model.current()` 返回路线 B。

## 结论

- **Q-1 基本通过**（`turn-stopping` 挂载点）：`select()` 在回合边界调用后，**下一回合的第一个 step 就用了新路线**，且当前回合完整结束、未被打断。

## 补测（2026-12-03，探针扩展为 `scenario: cross-model | steering`）

上一轮列出的两个待补测项已实测，**结论有变化**：

### 补测 1：跨模型切换 —— 通过

`glm-5.3-flash` → `hy4-flash`（不同目录项，`contextWindow` 1,048,576 → 1,024,000）：

| 回合 | 实际生效 |
|---|---|
| turn 1 step 1 | `commandcode/z-ai/glm-5.3-flash` |
| `turn-stopping(1)` | `select(hy4-flash)` |
| turn 2 step 1 | `commandcode/tencent/hy4-flash` ✅ |

跨目录项切换不影响生效时机，`turn-stopping` 的结论对跨模型同样成立。

### 补测 2：steering 续接 —— **不通过，暴露真实缺陷**

在 `turn-stopping` 里 `select()` 之后调用 `steer()`：

| 步骤 | 实际生效 |
|---|---|
| turn 1 step 1 | `glm-5.3-flash` |
| `turn-stopping(1)` | `select(hy4-flash)` + `steer()` |
| **turn 1 step 2**（同一回合的续接步） | **`hy4-flash`** ⚠️ |

`agent/turn-stopping` 在最后一次 steering drain **之前**触发，所以续接步会落在同一回合内。这直接违背 R-4「只在轮次边界切换」与 ADR-0013「长会话保前缀缓存」。

### 补测 3：`turn/end` 挂载点 —— 硬性不可用

在 `session/event` 的 `turn/end` 发布过程中调用 `select()`：

```
select-failed: session append cannot reenter while another append is being published
```

这不是竞态，是宿主的硬性禁止。**`turn/end` 不能作为替代挂载点**，候选只剩 `agent/turn-stopping`。

### 对 Q-1 的修订

原判定「基本通过」应降级为**不通过**——两个候选挂载点都无法同时满足「轮次边界」与「可用」：

| 挂载点 | 下一回合生效 | steering 场景 | 可用性 |
|---|---|---|---|
| `agent/turn-stopping` | ✅ | ❌ 同回合续接步就切 | ✅ |
| `session/event` 的 `turn/end` | — | — | ❌ append 重入 |

需要在策略层决策（见 `09-reviews` 中 M2 设计讨论）：接受同回合切换、延迟一回合、或只对新会话切换。

- **仍未测**：20 轮稳定性。

## 踩坑记录（对 M1 实现有用）

| 现象 | 原因 | 结论 |
|---|---|---|
| `cannot get property "agents" without inject` | 插件未声明 `inject` | 用 `ctx.agents` 必须 `export const inject = ['agents']` |
| `cannot get required service "agents" in inactive context` | 在 `ctx.effect(() => …)` 的回调体内取服务 | 服务应在 `apply` 顶层上下文取；effect 只用来注册监听与清理 |
| headless 模式下自测拿不到结果 | 宿主因 `MISSING_CREDENTIAL` 立刻结束，插件 effect 被 dispose，异步自测被裁掉 | M0 类自测要放在常驻应用里跑，或保证 provider 可用 |
| `--profile spike web` 不存在 | `spike` profile 的 bundle 列表里没有 web app | 该模板只装了 `dsh-base`；本轮用 `headless` 即可 |

## 副作用

- 运行期在仓库目录下新建了会话 `session-<redacted>…`（工作目录会话）与探针创建的 `session-1`（**注意：`session-1` 是非法 id，`ctx.agents.create()` 未显式传 `sessionId` 时宿主给了占位值，落盘时可能与真实会话冲突，M1 必须显式生成会话 id**）。
- `spike` profile 仍在 `~/.dsh/profiles/spike`，与 desktop 隔离。
