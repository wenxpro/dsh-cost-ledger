# M1 卸载与生命周期：无残留定时器

**采集日期**：2026-12-02
**对应验收**：AC-OPS-03
**复现**：`node --test packages/cost-router/test/lifecycle.test.js`
**结论**：两个定时器（队列 flush、封存检查）卸载后全部清理；进程正常退出

## 1. 判据拆成两半

07 的判据是「卸载后无残留定时器、下一轮回到部署默认模型」。两半的可验性不同：

| 判据 | 怎么验 |
|---|---|
| 无残留定时器 | 可自动化：用假的 `setInterval`/`clearInterval` 记录创建与清理 |
| 下一轮回到部署默认模型 | M1 只读阶段**天然成立**——插件从不调用 `saveSelection()`，所以没有可残留的选择。用静态扫描证明 |

第二半用静态扫描而不是假装能观测：M1 的 `policy.enabled` 默认 `false`，
插件不产生任何 `model/selection` 事件，宿主也从未收到过改选择的请求。

## 2. 定时器盘点

| 来源 | 条件 | 清理方式 |
|---|---|---|
| 队列定时 flush | `flushIntervalMs > 0` | `queue.close()` 里 `clearInterval` |
| 封存检查 | `sealIntervalMs > 0` | `ctx.effect(() => clearInterval(timer))` |

两个都 `unref()` 过——不阻止进程退出，但仍要显式清理，否则卸载后还在空转。

## 3. 被测行为

`lifecycle.test.js` 9 项：

| 测试 | 断言 |
|---|---|
| dispose 后零存活定时器 | 创建 2 个，dispose 后 `live.size === 0` |
| 两个间隔都为 0 | 不创建任何定时器 |
| 只开封存 | 只创建 1 个，卸载清理 |
| 重复 dispose | 不抛错，仍无残留 |
| dispose 时关闭 domain | `close()` 恰好调用一次 |
| 每个 effect 都被调用 | 包装计数，不遗漏清理 |
| 不调用 `saveSelection()` | 静态扫描全部源码 |
| 不 emit/append `model/selection` | 同上 |
| 命令 disposer 被调用 | `/cost` 卸载后不可派发 |

## 4. 真机观测

```
$ time dsh --profile spike headless "只回答两个字：收到"
real  0m3.526s
exit=0
```

进程在任务完成后 3.5 秒正常退出——**没有定时器拖住 event loop**。
如果 `unref()` 漏了或 `clearInterval` 没调，进程会挂到定时器到期（5 秒以上）。

诊断行：

```json
{"kind":"ready","snapshots":42,"rules":2016,"models":1222,"dryRun":true,"commands":1,"statusLines":13}
```

`commands: 1` 说明 `/cost` 注册了一个；dispose 后它会注销（测试覆盖）。

## 5. 顺带修掉的一处真实缺陷

真机跑回填时发现：`open()` 回调里注册的 disposer 让 **domain 比队列先关**。
cordis 按注册顺序执行 disposer，于是最后一次 flush 撞上已关闭的单元，
好端端的行被记成 `write-failed` 缺口（`lostCount: 1`）。

改为由同一个 disposer 负责：先 `queue.close()` 把行刷出去，`finally` 里再关 domain。
修复后同一场景缺口数从 1 降到 0。

这条与「无残留定时器」同源：**清理的顺序与清理本身一样重要**。

## 6. 尚未覆盖

| 项 | 说明 |
|---|---|
| 交互会话里的运行时卸载 | headless 只在退出时 dispose；`dsh tui` 里动态卸载插件没验过 |
| 「下一轮回到部署默认模型」的端到端 | 需要 M2 真正接管路由后才谈得上「回到」；M1 从未离开 |
| 定时器触发时的卸载竞态 | 若 dispose 恰好发生在 flush 中途，行为未单独验证（`queue.close()` 复用同一 Promise 已覆盖多数情形） |
