import test from 'node:test'
import assert from 'node:assert/strict'

import { selectRoute, routeKeyOf, DEFAULT_FALLBACK } from '../src/domain/route.js'
import { createCoolingTable } from '../src/domain/cooling.js'

const ROUTES = {
  execute: {
    preferred: { provider: 'cc', model: 'prem' },
    recommended: { provider: 'cc', model: 'rec' },
  },
}

const base = (over = {}) => ({
  role: 'execute',
  window: 'offPeak',
  routes: ROUTES,
  policy: { lane: 'auto' },
  ...over,
})

test('offPeak 选 preferred，peak 选 recommended', () => {
  assert.equal(selectRoute(base({ window: 'offPeak' })).route.model, 'prem')
  assert.equal(selectRoute(base({ window: 'peak' })).route.model, 'rec')
})

test('policy.enabled: false 时不接管路由', () => {
  const r = selectRoute(base({ policy: { enabled: false } }))
  assert.equal(r.route, null)
  assert.equal(r.reason, 'disabled')
})

test('角色没有配置规则时明确返回，不猜', () => {
  const r = selectRoute(base({ role: 'design' }))
  assert.equal(r.route, null)
  assert.equal(r.reason, 'no-preference-rule')
})

test('锁定 lane 跳过 R-3 的池到期调整', () => {
  // 用户显式写 lane: preferred 就是「我就要它」，池快到期不该改他的选择。
  const accounts = [{
    id: 'a1',
    providers: ['cc'],
    pools: [{ id: 'p1', covers: ['prem', 'rec'], periodEnd: new Date(Date.now() + 3600_000).toISOString() }],
  }]
  const r = selectRoute(base({
    window: 'peak', // 时段判定会选 recommended
    policy: { lane: 'preferred' }, // 但用户锁定了 preferred
    accounts,
  }))

  assert.equal(r.lane, 'recommended', '偏好模式下 lane 按窗口记兼容槽位')
  assert.equal(r.route.model, 'prem')
  assert.equal(r.reason, 'locked')
  assert.equal(r.candidateId, 'prem')
})

test('auto 时 preferred 池 expiring 会覆盖时段判定', () => {
  // 订阅到期前没用完就是浪费，优先级高于峰谷价。
  const future = new Date(Date.now() + 1 * 86_400_000).toISOString()
  const accounts = [{
    id: 'a1',
    providers: ['cc'],
    pools: [
      { id: 'sub', covers: ['prem'], periodEnd: future },
      { id: 'api', covers: ['rec'] },
    ],
  }]
  const r = selectRoute(base({ window: 'peak', accounts }))

  assert.equal(r.lane0, 'recommended', '时段判定的初值是 recommended')
  assert.equal(r.lane, 'recommended', 'lane 按窗口记兼容槽位')
  assert.equal(r.route.model, 'prem', '池将到期的候选被提升到规则顺序前面')
  assert.equal(r.candidateId, 'prem')
  assert.equal(r.reason, 'selected')
})

test('两条路线的池都不过期时保持时段判定', () => {
  const accounts = [{
    id: 'a1',
    providers: ['cc'],
    pools: [{ id: 'api', covers: ['*'] }],
  }]
  assert.equal(selectRoute(base({ window: 'peak', accounts })).lane, 'recommended')
  assert.equal(selectRoute(base({ window: 'offPeak', accounts })).lane, 'preferred')
})

test('expired 池的路线不可用，走降级链', () => {
  const past = new Date(Date.now() - 86_400_000).toISOString()
  const routes = {
    execute: {
      preferred: { provider: 'cc', model: 'prem' },
      recommended: { provider: 'cc', model: 'rec' },
    },
  }
  const accounts = [{
    id: 'a1',
    providers: ['cc'],
    pools: [
      { id: 'sub', covers: ['prem'], periodEnd: past },
      { id: 'api', covers: ['rec'] },
    ],
  }]
  const r = selectRoute(base({ window: 'offPeak', routes, accounts }))

  assert.equal(r.route.model, 'rec', 'preferred 池过期，降级到 recommended')
  assert.equal(r.reason, 'fallback:rec')
  assert.ok(r.skipped.some((s) => s.includes('pool-expired')))
})

test('冷却中的路线被跳过', () => {
  const cooling = createCoolingTable({ now: () => Date.now() })
  cooling.recordFailure({ route: { provider: 'cc', model: 'prem' }, code: 'QUOTA' })

  const r = selectRoute(base({ cooling }))
  assert.equal(r.route.model, 'rec')
  assert.equal(r.reason, 'fallback:rec')
})

test('降级链末项 deploy-default 来自宿主当前选择', () => {
  const routes = { execute: { preferred: null, recommended: null } }
  const r = selectRoute(base({
    routes,
    deployDefault: { provider: 'host', model: 'default' },
  }))

  assert.equal(r.route.provider, 'host')
  assert.equal(r.reason, 'fallback:deploy-default')
})

test('全部不可用时不编造路线', () => {
  const cooling = createCoolingTable({ now: () => Date.now() })
  cooling.recordFailure({ route: { provider: 'cc', model: 'prem' }, code: 'QUOTA' })
  cooling.recordFailure({ route: { provider: 'cc', model: 'rec' }, code: 'QUOTA' })

  const r = selectRoute(base({ cooling }))
  assert.equal(r.route, null)
  assert.equal(r.reason, 'ROUTE_NO_AVAILABLE_ROUTE')
  assert.ok(r.skipped.length >= 2)
})

test('外部不可用判定（如模型下线）也走降级', () => {
  const r = selectRoute(base({
    isUnavailable: (route) => route.model === 'prem',
  }))
  assert.equal(r.route.model, 'rec')
  assert.ok(r.skipped.some((s) => s.includes('unavailable')))
})

test('没有池配置的路线永远可用（纯 API 用法）', () => {
  // 找不到池不等于不可用——否则没配 accounts 的用户全部无法工作。
  const r = selectRoute(base({ accounts: [] }))
  assert.equal(r.route.model, 'prem')
  assert.equal(r.reason, 'selected')
})

test('未配 fallback 时用默认降级链', () => {
  assert.deepEqual(DEFAULT_FALLBACK, ['preferred', 'recommended', 'deploy-default'])
  // 只让 preferred 不可用，验证降级链确实按顺序往下走。
  const r = selectRoute(base({
    policy: {},
    isUnavailable: (route) => route.model === 'prem',
    deployDefault: { provider: 'h', model: 'd' },
  }))
  assert.equal(r.reason, 'fallback:rec')
})

test('降级链走到底时仍拿不到可用路线', () => {
  // 全部不可用（含 deploy-default）时不编造路线。
  const r = selectRoute(base({
    policy: {},
    isUnavailable: () => true,
    deployDefault: { provider: 'h', model: 'd' },
  }))
  assert.equal(r.route, null)
  assert.equal(r.reason, 'ROUTE_NO_AVAILABLE_ROUTE')
})

test('policy.lane 缺省时按 auto 处理', () => {
  const r = selectRoute(base({ policy: {} }))
  assert.equal(r.lane, 'preferred', 'offPeak + auto → preferred')
})

test('未知的 policy.lane 值退化为 auto', () => {
  const r = selectRoute(base({ window: 'peak', policy: { lane: 'nonsense' } }))
  // 关键判据：不能把 'nonsense' 当锁定值直接用。
  assert.notEqual(r.lane, 'nonsense')
  assert.equal(r.lane, 'recommended', 'peak + auto → recommended')
  assert.equal(r.lane0, 'recommended')
})

test('未知 lane 值下 R-3 仍然生效', () => {
  // 未知值走 auto 分支的旁证：池到期调整会照常覆盖时段判定。
  // 两个池要分别覆盖两条路线，否则找不到池的那条会被当成「无池信息」（可用）。
  const accounts = [{
    id: 'a1',
    providers: ['cc'],
    pools: [
      { id: 'sub', covers: ['prem'], periodEnd: new Date(Date.now() + 3600_000).toISOString() },
      { id: 'api', covers: ['rec'] },
    ],
  }]
  const r = selectRoute(base({ window: 'peak', policy: { lane: 'nonsense' }, accounts }))
  assert.equal(r.lane, 'recommended', 'lane 仍按窗口记兼容槽位')
  assert.equal(r.candidateId, 'prem', 'preferred 池将到期 → 提升到规则顺序前面')
})

test('routeKeyOf 用 provider::model 唯一标识路线', () => {
  assert.equal(routeKeyOf({ provider: 'cc', model: 'm' }), 'cc::m')
  assert.equal(routeKeyOf(null), null)
  assert.equal(routeKeyOf({ provider: 'cc' }), 'cc::?')
})

test('返回的路线只含 provider 与 model，不带配置里的额外字段', () => {
  const routes = { execute: { preferred: { provider: 'cc', model: 'm', extra: 'leak' }, recommended: null } }
  const r = selectRoute(base({ routes }))
  assert.deepEqual(Object.keys(r.route).sort(), ['model', 'provider'])
})

/* ── R-11 准入（AC-FUNC-05）──────────────────────────── */

test('目标与当前相同时 needsSwitch 为 false 且不占额度', () => {
  const r = selectRoute(base({
    current: { provider: 'cc', model: 'prem' },
    auditEntries: [],
    sessionId: 's1',
    localDate: '2026-12-02',
  }))
  assert.equal(r.needed, false)
  assert.equal(r.reason, 'same-route')
  // 准入结论**仍然给出**：记账路径不传 `current`，此时 `needed` 恒为 false。
  // 若准入也跟着跳过（旧行为返回 null），执行侧就永远拿不到 P-03/P-19 的
  // 判定结果，两道关全部失效——这是接线层真实发生过的缺陷。
  assert.equal(r.admission?.allowed, true, '不需要切时准入仍应给出结论')
})



test('上下文长度不参与准入判定（已移除固定 P-19 阈值）', () => {
  // 曾经的实现：上下文超 50000 token → ROUTE_SWITCH_PREFIX_PROTECTED。
  // 现在上下文管理完全交给宿主的 compaction-basic（按 contextWindow 比例），
  // 插件不再设第二套阈值——固定值对 1M 上下文模型等于 3.2% 就锁死。
  const r = selectRoute(base({
    current: { provider: 'cc', model: 'rec' },
    auditEntries: [],
    sessionId: 's1',
    localDate: '2026-12-02',
    contextTokens: 100_000,
    cachePrefixProtectTokens: 50_000,
  }))
  assert.equal(r.reason, 'selected', '上下文再满也不该拦路由')
  assert.equal(r.admission.allowed, true)
})

test('故障降级不受 P-19 保护限制', () => {
  // 能跑起来优先于省钱：省钱不该阻止「至少能继续」。
  const cooling = createCoolingTable({ now: () => Date.now() })
  cooling.recordFailure({ route: { provider: 'cc', model: 'prem' }, code: 'QUOTA' })

  const r = selectRoute(base({
    current: { provider: 'cc', model: 'prem' },
    cooling,
    contextTokens: 100_000,
    cachePrefixProtectTokens: 50_000,
  }))

  assert.equal(r.route.model, 'rec')
  assert.equal(r.reason, 'fallback:rec', '降级成功，不被 P-19 拦')
  assert.equal(r.admission.allowed, true)
})

/* ── T-2 工作区边界（AC-SEC-02）────────────────────────── */

test('allowedProviders 为空列表时一律部署默认，不切换', () => {
  // 关键语义：`workspaces` 里的 `[]` 表示「不切换」，
  // 而 `defaults` 里的 `[]` 表示「不限制」——同一份 `[]` 两级含义相反。
  const r = selectRoute(base({ noSwitch: true }))
  assert.equal(r.route, null, '不切换就不给路线')
  assert.equal(r.reason, 'workspace-no-switch')
})

test('noSwitch 时仍然记 lane（记账元数据与是否切换无关）', () => {
  const r = selectRoute(base({ noSwitch: true, window: 'offPeak' }))
  assert.equal(r.lane, 'preferred', '不切换也要记下本该落在哪个槽')

  const peak = selectRoute(base({ noSwitch: true, window: 'peak' }))
  assert.equal(peak.lane, 'recommended')
})

test('noSwitch 时 lane 按窗口记兼容槽位（旧 locked lane 不再改记账槽位）', () => {
  const r = selectRoute(base({ noSwitch: true, policy: { lane: 'recommended' } }))
  assert.equal(r.lane, 'preferred', 'offPeak 的窗口槽位')
})

test('allowedProviders 非空时选择不越界', () => {
  const routes = {
    execute: {
      preferred: { provider: 'outside', model: 'm1' },
      recommended: { provider: 'inside', model: 'm2' },
    },
  }
  const r = selectRoute(base({ routes, allowedProviders: ['inside'] }))

  assert.equal(r.route.provider, 'inside', '越界的 preferred 被跳过')
  assert.equal(r.reason, 'fallback:m2')
  assert.ok(r.skipped.some((s) => s.includes('provider-not-allowed')))
})

test('全部候选都越界时不编造路线', () => {
  const routes = {
    execute: {
      preferred: { provider: 'a', model: 'm1' },
      recommended: { provider: 'b', model: 'm2' },
    },
  }
  const r = selectRoute(base({
    routes,
    allowedProviders: ['c'],
    deployDefault: { provider: 'd', model: 'm3' },
  }))

  assert.equal(r.route, null)
  assert.equal(r.reason, 'ROUTE_NO_AVAILABLE_ROUTE')
})

test('allowedProviders 为 null 时不限制', () => {
  const r = selectRoute(base({ allowedProviders: null }))
  assert.equal(r.route.model, 'prem')
  assert.equal(r.reason, 'selected')
})

test('allowedProviders 为空数组传入时不限制（已由 noSwitch 处理）', () => {
  // 空列表的「不切换」语义由 `resolveRole` 翻译成 `noSwitch`，
  // 传到这里时不该再被当成「什么都不允许」。
  const r = selectRoute(base({ allowedProviders: [] }))
  assert.equal(r.route.model, 'prem', '空列表在这里表示不限制')
})

test('deploy-default 也受白名单约束', () => {
  const routes = { execute: { preferred: null, recommended: null } }
  const r = selectRoute(base({
    routes,
    allowedProviders: ['only'],
    deployDefault: { provider: 'host', model: 'd' },
  }))

  assert.equal(r.route, null, '部署默认也不该越界')
  assert.ok(r.skipped.some((s) => s.startsWith('deploy-default:')))
})

test('没有配置 routes 时仍然给出 lane（记账元数据）', () => {
  // `lane` 回答「这一行本该落在哪个兼容槽」，即使该角色没配路线也要记下来。
  const r = selectRoute(base({ routes: {}, window: 'offPeak' }))
  assert.equal(r.route, null)
  assert.equal(r.reason, 'no-preference-rule')
  assert.equal(r.lane, 'preferred', 'offPeak 的 lane 与路线是否存在无关')
})

test('没有配置 routes 时按窗口记兼容 lane（旧槽位锁定不再单独生效）', () => {
  const r = selectRoute(base({ routes: {}, policy: { lane: 'recommended' } }))
  assert.equal(r.route, null)
  assert.equal(r.lane, 'preferred', 'offPeak 的窗口兼容槽位')
})

test('peak 且没有 routes 时 lane 为 recommended', () => {
  const r = selectRoute(base({ routes: {}, window: 'peak' }))
  assert.equal(r.lane, 'recommended')
})
