# M1 R-1 时段判定：25 条黄金向量与 6 条非法配置

**采集日期**：2026-12-02
**对应验收**：AC-FUNC-01
**复现**：`node --test packages/cost-router/test/window.test.js`
**夹具**：`packages/cost-router/test/fixtures/r1-golden.json`（由 `scripts/r1_reference.py` 生成）

## 1. 为什么参考实现与实现分开

R-1 的规格用文字写有两处歧义（02-ARCHITECTURE R-1）：

- 「`days` 是起点日」还是「命中日」；
- 跨午夜时 `from > to` 的区间归属。

处理办法是**规格以例子为准**：`scripts/r1_reference.py` 是独立的 Python 参考实现，
生成 07 附录 A 的 25 条向量；JS 侧 `src/domain/window.js` 只负责与向量对齐。
两者不共享代码，因此「都错成一样」的概率很低。

## 2. 实现的三条边界

| 边界 | 处理 | 反例（若写错） |
|---|---|---|
| `days` 是起点日 | 起点所在日展开区间，`from > to` 时终点落在次日 | 把 `SA` 当成「周六凌晨」会让周五夜漏判 |
| 窗口取并集 | 区间列表求并，重叠合法 | 取交集会让「周日全天 ∩ 周日夜」变成只有夜里 |
| 只做瞬时 → 墙钟 | `Intl.DateTimeFormat` 取墙钟，不做反向换算 | 反向换算需要特判 DST 跳过/重复的本地时刻 |

额外约束：**未命中任何窗口 → `peak`**（按贵的方向兜底）；配置非法同样恒 `peak`，
并通过 `windowPlan()` 返回错误码，供 `/cost status` 展示。

## 3. 覆盖范围

`window.test.js` 共 43 项：

| 组 | 项数 | 内容 |
|---|---|---|
| 附录 A 向量 | 25 | 每条向量逐条比对 `classifyWindow` |
| 配置可接受性 | 1 | 25 条向量的配置都能被 `windowPlan` 接受 |
| 附录 B 非法配置 | 6 | 错误码逐条比对（含 `24:00` 非法、`from == to`、`allDay` 并用时报错） |
| 非法配置降级 | 1 | 不被展开、判定恒 `peak` |
| 示例配置 | 1 | 03 §2 的配置合法，展开为 8 段 |
| 语义细节 | 9 | 跨午夜、周日起点回绕、并集、秒级向下取整、`minuteOfWeek` 边界、空窗口、缺时区、非法瞬时 |

两个配置覆盖了 DST 的两个方向：

- `E`（`Asia/Shanghai`，无 DST）：验证「周日夜窗口延续到周一」的跨午夜语义；
- `F`（`Europe/Berlin`）：春季跳过 `02:00–02:59`、秋季重复 `02:30`，各自按瞬时判定。

## 4. 夹具漂移防线

只把 25 条向量写进测试常量，等于让实现自己证明自己。因此：

1. 夹具由 `scripts/r1_reference.py` 生成，不手写；
2. `scripts/check-r1-fixture.py` 重新生成并逐字节比对，漂移即报错；
3. 该检查已加进 `precommit.sh` 第 1 层与 CI 的 `docs` job。

实测：

```
$ python3 scripts/check-r1-fixture.py
通过：25 条向量、6 条非法配置与参考实现一致
```

## 5. CLI 真机观测

`spike` profile + 一次性 patch 叠加层（不改 profile 本体）：

```sh
node ~/.dsh/profiles/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --profile spike --patch ./.spike/cli-windows.patch.yml headless "只回答两个字：收到"
```

诊断行（`.spike/cost-router-diag.jsonl`）：

```json
{"kind":"ready","snapshots":42,"rules":2016,"models":1222,"dryRun":true,"commands":1,"statusLines":12}
```

`statusLines` 从 11 变为 **12**，多出来的正是 `时段` 一行。

`/cost status` 实际输出（宿主同款环境，2026-12-02T18:18Z = 上海周四 02:18）：

```
本地时间  2026-12-03 02:18（Asia/Shanghai）
时段      offPeak
```

三点核对：

| 检查 | 结果 |
|---|---|
| 02:18 是否落在 `TH 22:00–08:00`（跨午夜）内 | 是 → `offPeak` ✅ |
| 未配 `windows` 时的降级 | `peak（未配置 windows，无低谷时段）` ✅ |
| 窗口非法时是否报出错误码 | `peak（窗口配置非法：window[0]:empty-days）` ✅ |

**踩坑**：patch 层的 `config` 是**整段替换**，不是深合并。
第一版补丁只写 `windows`，结果把 spike 里的 `catalogDir` / `diagnostics` 一起冲掉，
诊断文件根本不产出。已在补丁文件里注明。

## 6. 尚未覆盖的部分

| 项 | 状态 |
|---|---|
| `windows` 参与 R-2 槽位选择 | 未实现（M2）。M1 只读，不做切换 |
| 非法配置「保留上一份有效配置」 | 未实现。当前非法配置直接降级为 `peak` 并告警，不保留上一份 |
| 真实宿主时区数据 | 用 Node 内置 ICU。CI 的 `ubuntu-latest` + Node 22 自带完整 tzdata，与本地一致 |

第 2 行是有意留下的差距：R-1 原文要求「保留上一份有效配置」，
而当前实现是「非法即 peak」。两者在 M1 只读阶段行为等价（不产生切换），
但 M2 接管路由前必须补上保留逻辑，否则用户改错配置会静默变成全时段高峰价。
