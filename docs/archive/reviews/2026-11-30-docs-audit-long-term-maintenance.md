# 文档审核：长期维护性评估

> 日期：2026-11-30 · 类型：文档审核（**不是**设计评审；首次设计评审仍待办，见 [README](README.md)）
> 对象：`README.md` 与 `docs/00`–`10`（19 个文件、1201 行；项目尚未 `git init`，以目录快照为准）
> 依据：`@deepseek-ai/dsh 0.2.2-rc.5`（Desktop 安装版的文档与源码）；你的 desktop profile `cordis.patch.yml`
> 审核方：AI（claude-sonnet-5-5）· 状态：**已整改（2026-11-30），待评审确认**；条目处置见 §11，不删除原条目
> 编号：本文引用的是首版平面编号 `AC-01`…`AC-34`（历史），与现行编号的对照见 [07 附录 C](../../07-ACCEPTANCE.md#附录-c-编号迁移)。
> 引用格式：`02:79` = `docs/02-ARCHITECTURE.md` 第 79 行。行号是快照，文档改动后会漂移，以条目 ID 与章节为准。

## 1. 结论

设计基线合格，但还不能当长期维护的单一事实源。问题集中在三类：

1. **规则还不可判定**：自相矛盾（R-3）、示例违反规则（R-1）、依赖未定义的输入（role、qualityFloor、remainingCredit、highValue）。
2. **同一事实多处维护，且没有机器校验**：阈值、ID、Q 表、lock 状态各有多份。
3. **对宿主的「已核」没有版本锚点，而宿主变化很快**：升级指南 15 个版本目录、145 条；本文依据的是 rc 版本。

整改顺序按**改动成本曲线**排：现在改＝改文档；M1 写出数据后改＝数据迁移；M2 后改＝行为变更。所以 §3.1（会烙进账本的东西）先于严重程度更高、但可以事后修的项。

## 2. 评分

| 维度 | 评价 | 依据 |
|---|---|---|
| 结构与槽位 | 良 | 槽位齐全；索引、阅读顺序、里程碑三处一致；链接与锚点 0 断裂（脚本核） |
| 规则可判定性 | 弱 | N-3、N-7、N-8、N-9、F-1、F-2 |
| 单一事实源 | 弱 | N-14、N-19、F-7：阈值多点、双 ID、两份 Q 表、lock 两处 |
| 可追溯性 | 中 | R→AC 全覆盖；M/S/T→AC 有 5 处缺口（N-12）；尚无代码，AC→代码锚点暂不要求 |
| 宿主耦合与时效 | 弱 | N-13、N-15、N-21：会话性「已核」、依赖 rc、无兼容策略 |
| 数据可演进性 | 中 | 快照不可变、写入时定稿的方向正确；但 layout 与版本模型和宿主不一致，缺 Account/Task/Audit |
| 维护成本 | 中 | 19 文件/1201 行对单人偏重，且无机器校验；可用 Deferred 标注 + 脚本压缩 |

## 3. 发现清单

### 3.1 会烙进账本的设计缺口（M1 前必须定）

| ID | 问题与证据 | 建议 |
|---|---|---|
| N-1 | **计费池**。`BillingState.mode` 是全局单值（04:94-101），R-3 是全局状态机；真实账号是「同一站点多个池，各覆盖不同模型」。证据：profile 里 `commandcode`（L53）与 `commandcode-claude`（L203）两条 provider 共用 `COMMANDCODE_API_KEY`（L55、L205）；本次 `gemini-4-neon` 报额度耗尽，而你确认走的是 API、订阅覆盖另一批模型。文档假设 provider、priceSource、计费模式一一对应（03:55-62、02:7-13） | 引入 `Account{id, site, credentialRef}` 与 `Pool{accountId, kind(subscription/api), covers[], periodEnd?, remaining?}`；provider→account 多对一；每条路线解析到一个池；账本存 `accountId`/`poolId`；R-3 改为「每池状态 + 路线→池解析」；priceSource 挂在 account 上（D-6） |
| N-2 | **任务与质量标注无处存放**。01:25、01:37、01:67 以「单位任务成本、通过率」为核心指标，04 既无 task 也无标注实体（全文无「任务/Task」）；ADR-0006 要求人工标注 | 先定任务边界（D-8）；`LedgerEntry.taskId?`；独立表 `TaskAnnotation{taskId, verdict, reworkCount, labeledAt}`（可后补，不改账本行） |
| N-3 | **`role` 没有判定规则**。R-2 用 `routes[role][tier]`（02:70），全库没有定义哪次调用算 design/execute。宿主侧：`subagent/start` 是 emit（只观测，subagent.md:695-697），`agentOptions` 只能由发起方传入（L104-111），插件没有「为子代理绑定路线」的接缝；03:12 把 LLM 工具参数当成了插件接缝 | v1 角色粒度定为**会话级**（用户给会话/工作区标注），子代理继承父路线；按轮/按子代理留待有接缝再做，并记 ADR（D-4） |
| N-4 | **命名烙印**。`tier` 三义：02:69 preferred/recommended、03:39 `qualityFloor.tier` 能力档、你 profile 里的便宜/中间/质量档（L65、L139、L175）；`mode`（BillingState）与 `policy.mode`（03:46）同名异义；`lock-*` 既在 03:46 的配置、又在 04:99 的 `BillingState.override`，且 `lock-offPeak` 是路由策略却放在 billing 上下文（02:38）；`priceRef`（02:99）与 `snapshotRef`（04:78）；指标 `M-3` 与里程碑 `M3` 形近。`tier`/`mode` 会写进每行账本 | M1 前一次改定（D-5）；`lock` 只保留一份来源（建议留在配置，状态里不存） |
| N-5 | **账本落盘形态与粒度**。04:16-26 未指定 `layout`。宿主 `single`＝整文档原子替换（storage.md:102），`per-record`＝一条记录一个文档（L60-67），单元不串行并发写（L47）。04 自己的估算 0.5MB/天×180 天≈90MB → `single` 每次追加重写 90MB；逐行一条记录则约 18 万个文件。`DailyRollup`（04:103-114）只有日粒度，180 天后答不了「几点最划算」。本机存储目录只有 JSON（`workspace.json` 单文档、`session_projcache/` per-record），没有 SQLite | `per-record` + **小时桶**（键为 UTC 小时，值为该小时的行数组，过点封存）+ 单写者队列；rollup 改小时粒度并永久保留；先做 Q-3 实测再定（D-7） |
| N-6 | **迁移模型与宿主不一致**。04:147-151 自创 `schemaVersion`/`formatVersion` + 一次性迁移；宿主是 `compatibleVersions` + 宽容读取、混代共存、不重写已存数据（storage.md:100-106） | 默认「新字段一律可选 + 登记 compatibleVersions」，仅破坏性变更才写迁移；改写 04 §6 |

### 3.2 规则不可判定或自相矛盾（M0 前改文档）

上一轮 F-1…F-7 复核全部成立，沿用编号；N-7 起为本轮新增。

| ID | 问题与证据 | 建议 |
|---|---|---|
| F-1 | `remainingCredit` 没有数据来源（02:78、02:80、04:96、06:30） | 来源三选一（D-1）。无论选哪个，用 `turn/end` 的 `QUOTA` 做**边沿触发**：它是「池×模型×请求规模」范围的不可用信号，**不是余额**（本次 neon 失败即是例子），所以只触发降级链；跨路线连续出现 N 次才提示切 payg，由用户确认。证据见 §4 |
| F-2 | `highValue` 未定义（02:79；ADR-0003 称「待定」，规则却已依赖） | D-2：落地前 `draining` 阶段直接全走 `recommended`，或禁用该分支并报「未配置」 |
| F-3 | `PriceSnapshot.stale`（04:50）放进「不可变」快照，与 ADR-0002 冲突 | 拆出 `SnapshotPointer{providerId, latestId, stale?}`，快照本体不带易变字段 |
| F-4 | `priceRef` 与 `snapshotRef` 同义两名 | 并入 N-4 |
| F-5 | 01:51 把「账本无真实数据前不上路由」归因给 ADR-0001；实际出自 ADR-0004 §3 | 改引用 |
| F-6 | 02:89 要求「通过 R-5 的准入检查」，但 R-5 是降级，不是准入 | 新增 R-5a「切换准入」或改引用 |
| F-7 | 重复维护：Q 表（00:43-50 与 07:10-17）；`PriceEntry`（03:103-111 与 04:53-60），且 `unit`/`discountFactor` 在 03 属条目层、在 04 属快照层，已不一致 | Q 表只留一份；`PriceEntry` 只在 04 定义，03 引用 |
| N-7 | **R-3 自相矛盾，且缺到期触发**。02:79 让 `draining` 下的非 highValue 任务走 recommended（改变了档位），02:81 却写「模式改变只改变记账单位与预算护栏，不改变 R-2 的档位规则」（01:58、ADR-0003 同样复述）。你的原话是「订阅**结束后**再走 API」，R-3 与 U-2（01:24）只有额度耗尽/手动，没有 `periodEnd`，也没有「将到期则尽量消耗」（ADR-0003:10、:26 提到风险却无机制） | 把「档位规则随池状态变化」明写进 R-3 并删掉「不改变档位规则」；新增 `periodEnd` 与到期窗口规则（与 N-1 的 Pool 一起做） |
| N-8 | **R-1 的示例违反 R-1**。脚本实测（R-1 字面语义）：03:32-33 的两条窗口——周五夜窗口溢出到周六，与「周六全天」交集 **480 分钟**（R-1 要求重叠拒绝加载，02:65）；周一 00:00–08:00 有 **480 分钟空洞**（周日夜没有延续）。另 02:63「不存在本地时间跳过」对有 DST 的时区不成立（春季会跳过） | 改为「每周时间轴区间 + 并集语义」（重叠无害，只拒绝语法错误）；判定一律 instant→墙钟，不做反向换算；07 附黄金测试向量，并把本示例收为首条用例 |
| N-9 | **`qualityFloor` 校验不可判定**。02:71、03:71、AC-02 要求保存时校验 recommended 达标，但没有「模型→能力档」目录；来源、维护者、未知模型怎么处理都未定义 | 二选一：定义目录（含 `unknown` 处理），或降级为用户勾选确认并记录 |
| N-10 | **M-3 的测量法不可执行**。01:67、01:71、AC-16 要求同批任务「各跑一遍」，对有副作用的编码任务既不可重复，又使成本翻倍 | 账本增 `shadowCost`：同样的 token 按 preferred 路线当时价格算的反事实成本，零额外花费，给出成本下限（声明不同模型 token 数不同带来的偏差）；A/B 只作抽样校准 |
| N-11 | **配置/数据契约漂移**。05/06/07 引用而 03 schema 里没有：`neverRoute`/`allowedProviders`（05:28、07:44）、`policy.enabled`（06:39）、baseUrl 白名单（05:31）；04 没有 `AuditEntry`（05:42-50 要求审计）；R-4 的「每会话每日切换上限」（02:88）没有持久化计数，重启即绕过 | 03/04 补齐，或从 05/06/07 删去引用 |
| N-12 | **安全 AC 排期倒置，且有 5 项无 AC**。07:60-62 把 AC-19（key 不泄露）、AC-20（neverRoute）排在 M3，而凭据抓取在 M1、自动切换在 M2；无 AC 覆盖：M-4（切换失败率）、S-3、T-3、T-5、T-7 | AC-19 前移 M1、AC-20 前移 M2；补 5 条；Q-5（图表）移出 M0（只影响 M3） |
| N-13 | **宿主接缝表述不准（03 §1）**。①`agentDefaultModel.saveSelection()` 会写 profile 的 patch（其 README 摘要：Saved selections update the active profile patch），03:11 未提——用于时段切换＝每天两次改写你自己的配置文件；②`assistant/message.usage` 在 schema 中是**可选**（persistence-catalog.md:302-316），Q-2 文档层已可答；③见 N-3 | 03:11 加「禁止用于时段切换」；Q-2 改为「已核：可选；待测：各 provider 缺失率」；Q-3 同理（见 §4） |

### 3.3 防漂移（让机器守一致性）

| ID | 问题与证据 | 建议 |
|---|---|---|
| N-14 | **一致性靠人眼**。实测重复：对账偏差 5% 出现 7 处、5 个文件；≥99% 4 处；≥15% 5 处（4 个文件）；12h 6 处；p99<5ms 3 处；≥30 样本至少 3 处。`M-1/M-2/M-4/M-5` 与 `S-1/S-5/S-4/S-2` 是同一批指标的两套 ID | 一张参数表单点定义（`docs/PARAMS.md` 或 02 内一节），其余只写参数名；检查脚本（链接/锚点、R↔AC↔T↔M↔S 双向覆盖、数字单点、ADR 索引⇄文件、front-matter 完整性），挂 pre-commit |
| N-15 | **「已核」是会话性的，没有锚点**。03:5、00:56 的定义是「本会话读过」，会话结束即无法复核；全库只有 README 写了宿主版本，没有日期 | 每篇 front-matter：`status`/`owner`/`based-on`/`last-verified`/`review-by`；「已核」改成 `包@版本 路径:行 · 日期`（§4 即示范） |
| N-16 | **ID 与术语治理缺位** | ID 只增不改不复用，废弃标 Deprecated；指标改 `KPI-n`（或里程碑改 `MS-n`）；M/S 指标合并，SLO 引用 KPI；术语表从 01 §8 独立成页，新增术语（Account/Pool 等）先入表 |
| N-17 | **文档→代码交接未定义** | M1 起 TS 类型块以代码为准，03/04 只留不变量与理由并链接，否则 03/04/代码三处分叉 |
| N-18 | **ADR 治理**。6 篇全 `Proposed`，决策人均为「项目所有者」，§6 实施记录为 6 个空壳 | 设计评审后一次迁 Accepted；§6 实施前删去；补 ADR：R-8（价格不是方向盘——全项目最重要的约束，现在只是 02 里的一条规则）、整数微单位、账本存储形态、Account/Pool、命名；为「已考察、不采用」留位置（例：session plugin records，见 N-22） |
| N-19 | **依赖图、规则句、事件表三者不一致**：02:43 称 ledger 只读 pricing，02:136 却让 ledger 订阅 `route/decided`；02:38 画出 surface 写 billing lock，规则却说 surface 只读 | 统一：事件订阅不算依赖，或把 `RouteContext` 放进共享内核；lock 见 N-4 |
| N-20 | **06 的两处假设偏弱**。「存储丢失视为可接受损失」（06:43）与「账本是核心资产」矛盾——宿主已持久化每步 usage（`assistant/message.usage`），账本可作为**可重建视图**；SLO 的 S-3/S-4 在 04 里没有对应数据（无 Health 存储） | 提供 `backfill`（缺 usage/stamp 的行标 `estimated`/`unknown`），顺带让 M1 第一天就有安装前的历史曲线（D-9）；S-3/S-4 要么补存储，要么降级为「按需自检」 |

### 3.4 与宿主一起演进

| ID | 问题与证据 | 建议 |
|---|---|---|
| N-21 | **无兼容策略**。升级指南 15 个版本目录、145 条，`v0.2.2-alpha.2` 22 条、`v0.2.2-rc.1` 19 条；按标题，至少 5 条触及本插件接缝：`session-model-selection`、`model-switch-compaction`、`subagent-service-methods`、`subagent-explicit-reasoning`、`stored-credentials-precedence` | ①声明 `engines.dsh`（宿主以它为准，缺省才回退 peer）；②启动时能力探测，接缝缺失→回只读模式并报 `SEAM_MISSING`，不崩溃、不半切换；③接缝注册表（§4 扩展：契约摘要、验证方式、对应升级指南、核对版本与日期）；④06 增「升级手册」：升级后对照升级指南命中项 |
| N-22 | **不要依赖 experimental 能力**。session plugin records 限 experimental 包，且不属于已发布 schema（session.md:788-808）；「把切换决策写进会话日志」这条路径不采用 | 写进 ADR 的「已考察、不采用」 |

## 4. 宿主事实锚点（`@deepseek-ai/dsh 0.2.2-rc.5`，核对日 2026-11-30）

这张表既是本审核的证据，也是 N-15/N-21 所建议的接缝注册表的雏形。`dsh` 指安装目录下的 `docs/`。

| 事实 | 锚点 | 影响 |
|---|---|---|
| `assistant/message.usage` 可选，「absent when the adapter reported none」，无独立 usage 记录 | dsh `persistence-catalog.md:302-316` | Q-2 文档层已答；无 usage 是常规路径 |
| `agent/turn-stopping`：serial；无工具/steering 续接时、最后一次 steering drain 之前触发；载荷 `{agent, turn, signal}` | dsh `subsystems/core.md:406`、`:1092-1114` | Q-1 备选挂载点成立，仍待实测 |
| `select()` 作用于「尚未开始准备的下一步」 | `dsh-agent` README「Select a model」 | 同上 |
| `subagent/start`、`subagent/end` 是 emit；`agentOptions` 是请求字段，由发起方提供 | dsh `subsystems/subagent.md:638-640`、`:695-697`、`:104-111` | N-3 |
| 存储：`kv` 是唯一发行的操作组；layout 为 `single`/`per-record`；单元不串行并发写；JSON `single`＝整文档原子替换 | dsh `subsystems/storage.md:47`、`:60-67`、`:100-106` | N-5、N-6；Q-3 文档层已答 |
| `compatibleVersions` + 宽容读取，不重写已存数据 | 同上 `:100-102` | N-6 |
| session plugin records 仅限 experimental 包，不进已发布 schema | dsh `subsystems/session.md:788-808` | N-22 |
| `agentDefaultModel.saveSelection()` 写 profile patch | `dsh-agent-default-model` README「Summary」 | N-13 |
| `engines.dsh` 优先于 peer 范围 | dsh `upgrade-guide/v0.2.1-alpha.3/plugin-engines-dsh/guide.md:12`、`:18` | N-21 |
| 切换会校验目标窗口压力，可能 `MODEL_SWITCH_COMPACTION_FAILED` | dsh `upgrade-guide/v0.2.1-alpha.4/model-switch-compaction/guide.md:12` | Q-6 |
| `turn/end` 带 `reason:{kind:'error', error:{code}}`；`QUOTA`/`ACCOUNT_QUOTA` 触发客户端「当前请求的额度已用尽」 | `dsh-client-ui-chat` `src/client/apply.ts:112-115`、`MessageItem.tsx:59`、`locale.ts:188`；`dsh-llm` `lib/types/error.js:53` | F-1 |
| 升级指南体量：15 个版本目录、145 条 | dsh `upgrade-guide/` | N-21 |

## 5. 待决（设计提案，未写入规则）

| ID | 待决 | 选项（建议在前） |
|---|---|---|
| D-1 | 额度来源与到期（F-1、N-7） | 手工校准 + `QUOTA` 边沿触发 ＞ 账本按消耗扣减 ＞ 站点余额接口（多数站没有）；另需 `periodEnd` |
| D-2 | `highValue` 落地前（F-2） | `draining` 全走 recommended ＞ 禁用分支并报「未配置」 |
| D-3 | 是否独立「规则索引页」 | 与 N-16 合并裁决 |
| D-4 | 角色粒度（N-3） | 会话级 ＞ 按轮 ＞ 按子代理 |
| D-5 | 命名（N-4） | `preferred/recommended` 改叫「槽位」（lane），`tier` 只留给能力档；`lock` 单一来源 |
| D-6 | 是否引入 Account/Pool（N-1） | 引入（建议）＞ 保持全局 mode |
| D-7 | 账本存储（N-5） | per-record 小时桶 ＞ SQLite backend ＞ 外部 JSONL |
| D-8 | 任务边界（N-2） | 一个会话 ＞ 一次用户提交 ＞ 用户手动标记 |
| D-9 | 是否做 `backfill`（N-20） | 做（建议） |

## 6. 对上一轮报告的处置

| 上一轮 | 处置 |
|---|---|
| F-1…F-7 | 全部复核成立，沿用 |
| S-1、S-2、S-4 | 并入 N-15 |
| S-3 | 并入 N-14/N-17：三向索引由脚本生成，不手写 |
| S-5 | 并入 N-19 |
| S-6 | 并入 N-14 |
| S-7 | 并入 N-12 |
| S-8 | **部分撤回**：不再建议新增 `CHANGELOG`；用 git 历史 + `last-verified`，少一个手维护文件（前提：先 `git init`）；09/10 README 合并仍成立 |
| D-1…D-3 | 见 §5 |
| 「核对无误」栏 | 修正：「每条 AC 都能追到来源」只验了一个方向，正向有 5 处缺口（N-12） |

## 7. 建议顺序

1. 逐个裁决 §5（约 1 小时）。
2. 改文档：§3.1 + §3.2（约半天）。
3. `git init` + 参数表 + 检查脚本 + front-matter（约半天）。
4. 兼容策略：`engines.dsh`、能力探测、接缝注册表、升级手册（约 2 小时）。
5. 跑 M0，并把结果回填到 §4 的锚点表。

## 8. 整改时要保留的

- R-8「价格不是方向盘」与 AC-13 的回归守护。
- 不可变快照 + 写入时定稿（ADR-0002）。
- 「失败只降级、不阻断会话」的统一约定。
- 先 M0、再 M1 只读、最后才动路由的顺序。
- ADR 的「复审触发」栏；「已核/未验证」的标注习惯（缺的只是锚点）。
- 非目标清单（N-1…N-6）。

## 9. 方法与局限

- **方法**：全文通读；对全库 grep 阈值、ID、`role`、配置键；用脚本按 R-1 字面语义计算示例窗口；读取宿主 0.2.2-rc.5 的文档与源码锚点（§4）；对照你的 profile。
- **局限**：未运行任何插件代码；Q-1、Q-6、Q-3 的写成本仍待 M0 实测；`QUOTA` 在 pi-ai 适配器路径上的映射，由「本次 neon 请求出现了该界面文案」推断，未读 pi-ai 源码；「一站两池、各覆盖不同模型」来自你的口述与 profile，未查 commandcode 套餐页。

## 10. 补充发现与现状（同日晚）

整改尝试中核对宿主文档时新增，尚未并入 §3 的表格。

| ID | 问题与证据 | 建议 |
|---|---|---|
| N-23 | **失败尝试不记账**：`assistant/attempt` 在日志里只有 `{turn, step, stream}`，没有 usage（persistence-catalog.md:282-290）；只有 `assistant/message` 带可选 `usage` | M-1 的分母只算带 usage 的 `assistant/message`，并写明失败尝试的成本不可见 |
| N-24 | **幂等键应使用事件 `seq`**：事件信封有单调的 `seq`（session.md:230）；04:64 的 `sessionId:turn:step:messageId` 依赖未核实的 `messageId` | 改为 `(sessionId, seq)` |
| N-25 | **命令形态与宿主不符**：宿主命令是单层 slash 命令，`name` 小写，子命令由 handler 解析（commands.md:35-53）；03:119-120 的 `cost-router.refresh` 式命名不成立 | 改为 `/cost refresh`、`/cost status` 等 |
| N-26 | **凭据引用与宿主不符**：宿主凭据引用是环境变量名，`ctx.credentials.resolve(ref)` 每次操作重新解析、不缓存（credentials.md:21）；03:59 的 `auth: { credential: relay-a-key }` 与此不一致 | `auth: { ref: <环境变量名> }`，每次刷新时解析 |
| N-27 | **T-4 的缓解与 R-8 冲突**：05:30、06:21、AC-21 写「冻结该站点的路由权重 / 暂停 recommended 资格」，但设计里没有路由权重，且记账可信度不该改变路由 | 改为：账户标 `unreconciled`，曲线与 KPI 对其标注不可信并提示核对折扣系数与换算基准；不动路由 |
| N-28 | **Q-1 与切换准入的时序需细化**：`agent/turn-stopping` 在最后一次 steering drain 之前触发（core.md:406），若随后有 steering 续接，`select()` 会落在同一回合；`turn/end` 是回合关闭后的已提交事件，无此歧义但竞态未知。`MODEL_SWITCH_COMPACTION_FAILED` 在记录新请求头之前才检查（upgrade-guide v0.2.1-alpha.4/model-switch-compaction:12），`select()` 时无法精确预判 | Q-1 两个挂载点都实测；R-4 的准入改为「保守预检 + 失败后回切」 |

**整改现状**：曾尝试一次性整改全部文档，范围过大已搁置。草稿（仅 01、02、PARAMS、GLOSSARY、R-1 参考实现与黄金向量）封存在分支 `wip/long-term-revision-draft`，未合并；`main` 保持整改前基线。

## 11. 处置结果（2026-11-30）

被审核的快照是提交 `08f5a58`（19 文件、1201 行）。整改后的文档集见 [00-README](../../00-README.md)；下列处置均已落到文档，`python3 scripts/check-docs.py` 通过（0 错误）。

| 发现 | 处置 | 落在哪里 |
|---|---|---|
| N-1、N-3、N-4 | 引入账户/计费池；角色改为会话级标注；命名一次定死（`lane` / `grade` 留给能力档 / `KPI-*` / 单一 lock） | [ADR-0008](../../08-adr/0008-account-and-pool.md)、[ADR-0010](../../08-adr/0010-session-as-unit.md)、[R-3](../../02-ARCHITECTURE.md)、[R-10](../../02-ARCHITECTURE.md)、[GLOSSARY](../../GLOSSARY.md) |
| N-2 | 会话即任务；新增结果标注；质量用通过率近似 | [04 §3](../../04-DATA.md)、[KPI-3](../../01-PRD.md)、AC-19 |
| N-5、N-6 | 账本改 `per-record` + UTC 小时桶 + 单写者队列；汇总改小时粒度；迁移改用 `compatibleVersions` | [ADR-0009](../../08-adr/0009-ledger-hour-buckets.md)、[04 §2/§6](../../04-DATA.md)、AC-31、AC-32 |
| N-7 | R-3 重写：每池状态机、到期触发、校准值 + 账本增量、`QUOTA` 只作迹象 | [R-3](../../02-ARCHITECTURE.md)、[ADR-0003](../../08-adr/0003-billing-mode-state-machine.md) |
| N-8 | R-1 改并集语义（重叠合法、起点日）、判定只走瞬时→墙钟；示例修正为 `SU…FR`；25 条黄金向量 + 6 条非法配置由脚本生成 | [R-1](../../02-ARCHITECTURE.md)、[07 附录 A/B](../../07-ACCEPTANCE.md)、`scripts/r1_reference.py`、AC-01 |
| N-9 | 质量门改为用户声明 `qualityFloor.attested`，不做能力目录 | [R-2](../../02-ARCHITECTURE.md)、[ADR-0006](../../08-adr/0006-quality-gate-proxy-metrics.md)、AC-02 |
| N-10 | 新增 `shadowCost`，节省判据改用影子成本，A/B 仅作抽样 | [KPI-3](../../01-PRD.md)、[04 §3](../../04-DATA.md)、AC-20 |
| N-11 | 补齐 `workspaces[].allowedProviders`、`policy.enabled`、`safety.allowedHosts`、`AuditEntry`、切换计数持久化 | [03 §2](../../03-INTERFACE.md)、[04 §3](../../04-DATA.md)、AC-26、AC-28 |
| N-12 | 新增 AC-23/25/26/27/28/29/34；key 不泄露前移 M1、工作区约束前移 M2；Q-5 移出 M0 | [07](../../07-ACCEPTANCE.md) |
| N-13、N-23、N-24、N-25、N-26、N-28 | 接缝注册表：锚点 + 核对日期 + 禁止项（`saveSelection`、`llm/stream`、`agent/request`、session plugin records）；幂等键改 `seq`；命令改 `/cost`；凭据改环境变量引用；Q-1 两个挂载点都测 | [03 §1](../../03-INTERFACE.md)、[R-6](../../02-ARCHITECTURE.md) |
| N-14、N-16 | 参数与 KPI 单点定义；ID 只增不改；指标改 `KPI-*`、非目标改 `NG-*`；新增检查脚本 | [PARAMS](../../PARAMS.md)、[00 §约定](../../00-README.md)、`scripts/check-docs.py` |
| N-15 | 每篇 front-matter（`based-on`/`last-verified`/`review-by`）；「已核」改为带版本的锚点 | 全部文档 |
| N-17 | 文档→代码交接写进约定：M1 起 TS 类型以代码为准 | [00 §约定](../../00-README.md) |
| N-18 | ADR 增至 11 篇（新增价格不是方向盘、账户与池、小时桶、会话为单位、整数微单位）；索引与状态齐全 | [08-adr](../../08-adr) |
| N-19 | `RouteContext` 放进共享内核，事件订阅与依赖方向分开表述；`surface` 只经命令端口写 | [02 §2/§5](../../02-ARCHITECTURE.md) |
| N-20 | 回填成为受支持路径（`/cost backfill`），账本可重建；S-3/S-4 并入 KPI-6/KPI-4 并落到审计 | [04 §7](../../04-DATA.md)、[06 §1](../../06-RUNBOOK.md)、AC-33 |
| N-21 | `engines.dsh` + 启动探测 + 接缝注册表 + 宿主升级手册 | [R-9](../../02-ARCHITECTURE.md)、[03 §7](../../03-INTERFACE.md)、[06 §7](../../06-RUNBOOK.md) |
| N-22 | session plugin records 明确「不采用」（实验性） | [03 §1](../../03-INTERFACE.md) |
| N-27 | T-4 改为账户标 `unreconciled`，不再改路由 | [05 §3](../../05-SECURITY.md)、AC-27 |
| F-1…F-7、S-1…S-8、D-1…D-9 | 全部按 §5 的建议方向落地；D-3（独立规则索引页）不采纳，改为脚本校验 | 同上各条 |

**仍然待项目所有者确认的**：ADR-0001…0011 由 `Proposed` 迁 `Accepted`（首次设计评审），以及 [07 §M0](../../07-ACCEPTANCE.md) 的实测结果。
