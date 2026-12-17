# M1 角色解析：R-10 回退链与 R-2 质量门

**采集日期**：2026-12-02
**对应验收**：AC-FUNC-02
**复现**：`node --test packages/cost-router/test/role.test.js`
**结论**：四层回退全组合正确；质量门拦住了示例配置里的一处真实缺陷

## 1. 判据拆成三件事

07 的判据是两句话，但实现上是三个独立事实：

| 事实 | 位置 | 依据 |
|---|---|---|
| 角色回退顺序 | `resolveRole()` | R-10 |
| `lane` 由时段推导 | `apply()` 的入队处 | R-2 `lane0 = offPeak ? preferred : recommended` |
| 质量门 | `validateQualityGate()` | R-2、03 §2 校验表 |

三者分开是因为**回退顺序与槽位无关**：同一个 `role` 在峰谷两段会得到不同 `lane`，
把两者写在一起会让「顺序对了但槽位错了」的缺陷互相掩盖。

## 2. 回退链

```
role     = SessionProfile.role ?? workspaces[命中].role ?? presetRole ?? defaults.role ?? 'unknown'
highValue = SessionProfile.highValue ?? workspaces[命中].highValue ?? false
```

两处必须用 `??` 而不是 `||`：

- `highValue: false` 是显式声明，不该被工作区的 `true` 覆盖；
- `role: 'unknown'` 是兜底值，不是「用户选了 unknown」。

测试里逐层移除验证（`四层全给时优先级严格递减`），不是只测最终结果。

## 3. `allowedProviders` 的两级语义相反

这是本项最容易写错的地方，文档两处注释恰好相反：

| 位置 | 空列表含义 | 依据 |
|---|---|---|
| `workspaces[].allowedProviders: []` | **该工作区不切换**，一律部署默认 | T-2 |
| `defaults.allowedProviders: []` | **不限制** provider | 03 §2 |

实现上分成 `noSwitch` 与 `allowedProviders` 两个字段而不是合并成一个，
测试里也有专门的对照用例（`未命中工作区时 defaults 的空列表表示「不限制」，不是 noSwitch`）。

## 4. 发现并修掉一处文档缺陷

03 §2 的示例配置里，`execute` 角色的两条路线不同：

```yaml
execute:
  preferred:   { provider: commandcode, model: deepseek/deepseek-v4-pro }
  recommended: { provider: commandcode, model: z-ai/glm-5.3-flash }
```

却没有 `qualityFloor.attested`——**违反它自己的 R-2**。
AC-FUNC-01 的判据里有一条「03 §2 的示例配置本身合法」，因此这是真实缺陷，不是测试写错。

已给示例补上 `qualityFloor: { attested: true, note: ... }`。

这与之前 R-1 遇到的同类问题一致：**示例配置没有被校验过**，因为此前没有任何代码读它。

## 5. 写入时定稿

`role`/`lane` 在**入队时**解析并随行带进账本（04-DATA §4 规则 1），
不是在写入时现算——这正是「重放同一段日志得到同一结果」的前提。

一条容易误解的取舍：`lane` 是**记账元数据**（这一行本该落在哪个槽），
与实际是否切换无关。M1 是只读的（`policy.enabled: false`），但 `lane` 照样记，
否则账本无法回答「如果按策略跑会走哪条」。

`role` 解析为 `unknown` 时 `lane` 也是 `unknown`——没有角色就谈不上槽位。

## 6. 实测

真机同款环境（`.spike/probe-role.mjs`，临时探针）：

```
{"cwd":"/workspace/dsh-cost-router","role":"execute","source":"workspace","allowedProviders":["commandcode"],"noSwitch":false}
{"cwd":"/workspace/other","role":"execute","source":"workspace","allowedProviders":["commandcode"],"noSwitch":false}
{"cwd":"/tmp/x","role":"execute","source":"defaults","workspace":null,"allowedProviders":null,"noSwitch":false}
```

注意第一条：`/workspace/dsh-cost-router` 同时匹配 `**` 与更具体的规则，
但配置里 `**` 在前，因此取 `execute`——**首个命中生效**，不是「最具体优先」。

## 7. 覆盖

`role.test.js` 37 项：

| 组 | 内容 |
|---|---|
| glob | `*` 不跨目录、`**` 跨目录且匹配零层、`?`、字面特殊字符、空值 |
| 工作区匹配 | 首个命中；无命中返回 null |
| 回退顺序 | 逐层移除验证；工作区命中但无 role 时继续回退；全缺给 `unknown` |
| `highValue` | 缺省 false；显式 false 不被覆盖（两个方向都测） |
| `allowedProviders` | 两级空列表语义对照；返回值是副本 |
| 质量门 | 同路线不要求 attested（`reasoningEffort` 不同仍是同一路线）；不同路线未 attested 拒绝；`attested: false` 等价于未声明；缺路线 |
| 与 apply 联动 | 真写入路径取落盘行，核对 `role`/`lane`（peak→recommended、offPeak→preferred、锁定覆盖、unknown 不编造） |
| 配置拒绝 | 质量门不合格时 `apply` 不注册命令、不订阅事件 |

## 8. 尚未覆盖

| 项 | 说明 |
|---|---|
| `SessionProfile` 持久化 | `sessions` 表的读写与 `/cost label` 命令属 M2；M1 只用工作区与默认值 |
| `presetRole` 的来源 | 配置字段已支持，但没有「预设角色」的配置项，M2 灰度时补 |
| 子代理继承（NG-8） | 不做，明确非目标 |
| 03 §2 其余校验规则 | 路线可用性、`covers` 覆盖、`fallback` 末项等尚未实现，属 M2 |
