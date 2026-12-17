# ADR-0008：账户与计费池是独立实体，provider 多对一归属账户

> 状态：Accepted
> 日期：2026-11-30
> 决策人：项目所有者
> 影响范围：billing 上下文、`R-3`、`R-6`、AC-FUNC-03/AC-DATA-04/AC-DATA-06、M1/M2

## 1. 背景

真实账号的形态不是「一个 provider = 一个计费来源」：

- 作者的 desktop profile 里，`commandcode` 与 `commandcode-claude` 两条 DSH provider **共用同一个 `COMMANDCODE_API_KEY`**（profile 的 `cordis.patch.yml` 里两处 `apiKeyEnv` 相同）；
- 同一账户内可能有**订阅池**（覆盖部分模型、有周期）与 **API 池**（按量余额）并存；
- 一次实测：`google/gemini-4-neon` 因 API 池额度耗尽失败（`QUOTA`），而订阅池内另有可用模型——没有任何机制改走可用路线。

上一版设计假设 provider、priceSource、计费模式一一对应，无法表达上述形态。

## 2. 备选

| 方案 | 优点 | 代价 | 否决理由 |
|---|---|---|---|
| A provider 1:1 计费来源 | 模型最简单 | 无法表达共用密钥、多池并存 | 与真实账号不符 |
| B 账户 + 池 + provider 多对一 | 与真实形态一致；可表达「订阅优先、API 兜底」 | 需要维护 `covers`/`periodEnd`/`granted`；归属是推断 | — |
| C 只看金额、不区分池 | 无需维护池 | 无法回答「额度还剩多少」；订阅内会过度节省 | 与 U-2/U-5 冲突 |

## 3. 决策

采用 **B**：

- `Account{id, site, credential, providers[]}`；`Pool{kind, covers, granted?, periodEnd?, creditValue?, discountFactor}`；
- 池状态每池独立（ADR-0003）；
- **池归属是推断**：路线 → 账户 → 按 `covers` 与配置顺序取第一个可用订阅池，否则 API 池（`R-6`）；账本存 `accountId`/`poolId`；
- 归属由对账校验（KPI-2）：偏差超标时账户标 `unreconciled`，**不改路由**。

## 4. 后果

- 正面：能表达「同一密钥下订阅优先、API 兜底」；账本能按池切片出「订阅还剩多少」。
- 负面：`covers`/`periodEnd`/`granted` 只能手配（站点不提供）；归属推断可能与站点实际扣费口径不一致，需靠对账发现。
- 迁移/兼容：数据格式之一；M1 前可改，M1 后改名＝迁移。
- 需要补的验收：AC-FUNC-03（池状态）、AC-DATA-04（归属解析）、AC-DATA-06（对账）。

## 5. 复审触发

- 站点提供可编程的「套餐覆盖 + 余额 + 到期」接口；
- 对账显示归属推断系统性错误（说明站点按其他规则扣费）。

## 6. 实施记录

- 实际结果：**部分实现**（M1）。`PoolState` 已落为 4 个确定性状态（ADR-0013 收敛后）；账本行有 `accountId` / `poolId` / `poolState` 字段与 `provenance.poolId = inferred` 标注。代码：`src/domain/specs.js`。
- 证据：`test/capabilities.test.js::inferred 只阻断归属相关的两项`。
- 与原估算的偏差：ADR-0013 砍掉了余额扣减，池归属只按 `covers` 与配置顺序推断，不再依赖校准。
- 未关闭后续项：R-6 的池归属解析实现（M1 后续工作包）、Q-8。
