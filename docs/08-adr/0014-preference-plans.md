# ADR-0014：路线目录 + 偏好规则 + 三种模式（`auto` / `locked` / `off`）

> 2026-12-16 修订：本 ADR 的偏好模型已成为**唯一**规则模型；旧槽位 `routes` 仅在加载时编译为等价的偏好规则（不再有第二套解析器/状态路径），`match` 增加 `origin` 条件，见 [ADR-0015](0015-unified-preferences-panel.md)。下文的「旧槽位模式并存」表述按此修订理解。

> 状态：Accepted
> 日期：2026-12-15
> 决策人：项目所有者
> 影响范围：`R-2`、`R-3`、`R-5`、`R-8`、`03-INTERFACE`、`04-DATA`、`GLOSSARY`、`PARAMS`

## 1. 背景

现状把「什么时候用哪条模型路线」编码成 `routes[role].preferred / recommended` 两个固定槽位：

- 只有两个模型位置：谷段走 `preferred`、峰段走 `recommended`；
- `policy.lane: auto` 只是「在两条预设路线之间二选一」，不是用户偏好；
- 想加第三种模型只能再加槽位名，或者手工改两条槽位，无法表达任意候选、按角色/时段的偏好顺序，也无法把 `policy.lane` 锁到某个具体模型。

用户需要的是：**候选模型不再局限于 DS Flash / HY Flash；用户能声明自己偏好的模型顺序；不同角色/时段可以有不同偏好；同时保留锁定某条路线与只读记账的能力。** 价格仍然只用于记账、可用性判定与提示，**不得**自动按价格排序（[ADR-0007](0007-price-is-not-the-steering-wheel.md)）。

## 2. 决策

把「路线目录」「偏好规则」「执行模式」拆成三层：

### 2.1 路线目录 `candidates`

任意多条命名路线：

```yaml
candidates:
  ds-flash:  { provider: commandcode, model: deepseek/deepseek-v4.1-flash }
  hy4-flash: { provider: commandcode, model: tencent/hy4-flash }
  glm-flash: { provider: commandcode, model: z-ai/glm-5.3-flash }
  v4-pro:    { provider: commandcode, model: deepseek/deepseek-v4-pro }
```

- 键是 `candidateId`（用户可读的稳定标识），值是 `{provider, model}`；
- 插件不在这里判断质量（NG-3 / ADR-0006），质量由角色级 `qualityFloor.attested` 声明。

### 2.2 偏好规则 `preferences[role]`

```yaml
preferences:
  execute:
    qualityFloor: { attested: true }
    rules:
      - match: { window: offPeak }
        order: [ds-flash, hy4-flash, glm-flash]
      - match: { window: peak }
        order: [hy4-flash, ds-flash, glm-flash]
      - order: [ds-flash, hy4-flash]        # 默认规则（match 缺省=匹配任何时段）
  design:
    qualityFloor: { attested: true }
    rules:
      - order: [v4-pro, ds-flash]
```

- `rules` 按顺序取**第一条命中**的规则；`match.window ∈ {offPeak, peak}`，`match` 缺省或空对象为默认规则；
- `order` 是用户声明的候选 id 有序列表：**顺序即偏好，插件不按价格重排**；
- 角色配置了 `preferences[role]` 时，该角色走偏好模式，忽略同名的旧 `routes[role]`；未配置的角色继续走旧槽位模式（向后兼容）。

### 2.3 执行模式 `policy.mode`

| 模式 | 含义 |
|---|---|
| `auto`（默认） | 按命中的偏好规则顺序选第一条可用候选；可被池到期规则提升 |
| `locked` | 锁定一条 `candidateId`：`policy.lock` 为字符串（对所有角色）或 `{ role: candidateId }`；锁定的候选不可用时按降级顺序走（failover） |
| `off` | 只读记账，不切换（等价于 `policy.enabled: false`，保留该写法） |

- `policy.lane: preferred/recommended` 及其 `fallback` 链仅继续服务旧槽位配置；**同时配置 `preferences` 与旧锁定 `lane` 时保存即拒绝**（`policy.mode:required`），避免两套语义混用。
- `policy.fallback` 在偏好模式下不生效：`order` 本身就是优先级与降级顺序，末项固定为 `deploy-default`。

### 2.4 选路语义

1. 硬约束过滤（不可用）：候选不存在/无效、provider 不在工作区白名单、池 `expired/disabled`、路线在冷却中、外部判定下线。
2. **池到期提升（仅 `auto`）**：当前命中规则内，所属池 `expiring` 的候选优先于其他候选，组内保持用户顺序（沿用 R-3「到期前尽量消耗预付额度」，优先级高于时段偏好但低于 `locked`）。池 `expired/disabled` 的候选仍按不可用跳过。
3. **`auto`**：按（可能的池到期提升后的）顺序取第一条可用候选；若此前有候选因不可用被跳过，reason 为 `fallback:<candidateId>`（按故障降级放行）；否则 `selected`（主动切换，走冷却/经济性/准入闸门）。
4. **`locked`**：先试锁定的候选，可用则 reason 为 `locked`（manual，用户意图优先，跳过冷却/经济性/准入）；不可用则按命中规则顺序找可用候选，reason 为 `fallback:<candidateId>`。`policy.lock` 未覆盖该角色时该角色按 `auto` 处理。
5. 所有候选不可用 → 尝试 `deploy-default`（reason `fallback:deploy-default`）；仍不可用则 `ROUTE_NO_AVAILABLE_ROUTE`，保持当前路线。
6. **经济性/冷却拒绝不向下列降级**：目标已按偏好选出后，若主动切换被 `SWITCH_COOLDOWN` / `REWARM_NOT_WORTH_IT` 否决，停在当前路线，不继续尝试更低偏好候选（避免偷偷降低用户偏好）。

### 2.5 影子基准 `baseline`

- 影子成本（「不接管/按基准算」）不再隐式借用 `preferred`。基准按以下优先级解析：
  1. 顶层 `baseline`：candidate id 字符串，或 `{ role: candidateId }`；
  2. 旧 `routes[role].preferred`；
  3. 偏好规则里第一条默认规则（无 `match`）的首个候选；没有默认规则时取第一条规则的首个候选。
- 新增 `baseline` 是显式配置；未配置时按上述回溯保证迁移期仍有影子成本。影子成本仍按行内 `ts` 快照计算、写入时定稿，历史行不重算。

### 2.6 账本与契约

- `LedgerEntry.lane` 保持冻结枚举 `preferred|recommended|unknown` 不变：偏好模式下仍按窗口记兼容槽位（`offPeak→preferred`、`peak→recommended`）。
- 新增可选字段 `candidateId?: string`：偏好模式实际选中的候选 id（旧配置行缺省）。只增可选，旧行照常可读。
- `route-switch` 诊断与 `switch` 审计带 `candidateId`（有值时）；`/ledger status` 当时升到 `dcl-status/5`（该命令后来由 [ADR-0015](0015-unified-preferences-panel.md) 移除，不再存在）：
  - 策略首屏/详情按模式与角色展示偏好顺序（`自动 · 谷段 a → b / 峰段 c → d`、`锁定 <id>`、`只读`）；
  - 基准标签在偏好模式下写「按基准算」（基准等于宿主默认路线时仍写「不接管」）。
- 质量门：一个角色在 `preferences[role].rules` 中引用的不同 `(provider, model)` 路线数 > 1 时，必须 `qualityFloor.attested === true`，否则拒绝配置；只引用同一条路线时免声明（与旧槽位规则一致）。

## 3. 备选与否决

| 方案 | 否决理由 |
|---|---|
| 槽位值改有序数组（`preferred: [a,b,c]`） | 仍只有两个固定槽位，无法表达任意上下文规则与锁定具体候选；只解决「备选」，不解决偏好模型 |
| 权重评分/自动按价格或性价比选 | 违反 R-8，且把用户偏好变成不可解释的数值 |
| 通用条件 DSL / 表达式引擎 | 个人工具过度设计；`match.window` 已覆盖当前需要的时段上下文，后续可加受控谓词 |

## 4. 后果

- 正面：任意模型、任意偏好顺序、按角色/时段定制、锁定到具体路线；旧配置零迁移；影子基准显式可解释；价格仍不参与选择。
- 负面：配置面变大，需要同时维护 `candidates`/`preferences` 与旧 `routes` 两套输入（旧套通过兼容路径保留）；`baseline` 需要用户理解；状态/面板文案需区分两套模式。
- 迁移：旧 `routes` 配置行为不变；新功能按角色逐个启用；`candidateId` 为可选字段，不回填旧行。

## 5. 复审触发

- 出现超过「按角色 + 时段」的受控上下文需求（如按工作区/池类型/预算档位）→ 在 `match` 上扩展受控谓词并评审；
- 旧 `routes` 用户全部迁移后可评估移除旧槽位路径（需另记 ADR 与迁移方案）。

## 6. 实施记录

- 实际结果：文档与代码已落地（2026-12-15）。配置新增 `candidates` / `preferences` / `baseline`，`policy` 新增 `mode` / `lock`；`domain/preferences.js` 负责规则匹配、候选解析、锁定、基准与校验；`selectRoute` 对偏好角色走新解析器，旧槽位路径保持逐字节兼容；账本新增可选 `candidateId`。
- 证据：[M2-preference-plans](../archive/evidence/M2-preference-plans.md)；隔离 headless 真机 run10 验证自动切换、`candidateId` 落盘与 `routeSource: plugin`；后续 desktop 迁移、配置写入与真机/模拟对话验证见 [ADR-0018](0018-preference-configuration.md)。
- 与原估算的偏差：—
- 未关闭后续项：`match` 仍只支持 `window`（`origin` 扩展见 [ADR-0015](0015-unified-preferences-panel.md)）；面板配置编辑 UI 已由 [ADR-0018](0018-preference-configuration.md) 落地。
