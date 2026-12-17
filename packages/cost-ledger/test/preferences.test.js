/**
 * 偏好模式（ADR-0014）：路线目录 + 偏好规则 + auto/locked/off。
 *
 * 覆盖四层：配置校验、偏好解析/基准、selectRoute 选路语义、接线（apply/账本/status）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  rulesOf, cleanCandidates, effectiveMode, resolveLockId, resolveRule,
  baselineRouteOf, candidateIdForRoute, validatePreferenceConfig, PREFERENCE_MODES,
  normalizeRoutingConfig, originOfSession,
} from '../src/domain/preferences.js'
import { selectRoute } from '../src/domain/route.js'
import { apply, enrichWithPricing } from '../src/index.js'
import { toLedgerEntry } from '../src/ledger/write.js'
import { LedgerEntry } from '../src/domain/specs.js'
import { buildPanelData, baselineLabel, PANEL_CONTRACT } from '../src/plugin/commands.js'

const CANDIDATES = {
  'ds-flash': { provider: 'cc', model: 'deepseek-v4.1-flash' },
  'hy4-flash': { provider: 'cc', model: 'tencent/hy4-flash' },
  'glm-flash': { provider: 'cc', model: 'z-ai/glm-5.3-flash' },
  'v4-pro': { provider: 'cc', model: 'deepseek-v4-pro' },
}

const PREFS = {
  execute: {
    qualityFloor: { attested: true },
    rules: [
      { match: { window: 'offPeak' }, order: ['ds-flash', 'hy4-flash', 'glm-flash'] },
      { match: { window: 'peak' }, order: ['hy4-flash', 'ds-flash', 'glm-flash'] },
      { order: ['ds-flash', 'hy4-flash'] },
    ],
  },
  design: {
    qualityFloor: { attested: true },
    rules: [{ order: ['v4-pro', 'ds-flash'] }],
  },
}

const base = (over = {}) => ({
  role: 'execute',
  window: 'offPeak',
  candidates: CANDIDATES,
  preferences: PREFS,
  policy: { mode: 'auto' },
  ...over,
})

/* ── 配置工具与校验 ─────────────────────────────────────── */

test('偏好：rulesOf 支持 {rules} 与数组简写', () => {
  assert.deepEqual(PREFERENCE_MODES, ['auto', 'locked', 'off'])
  assert.equal(rulesOf(PREFS.execute).length, 3)
  assert.equal(rulesOf([{ order: ['a'] }]).length, 1)
  assert.deepEqual(rulesOf(null), [])
  assert.deepEqual(rulesOf({}), [])
})

test('偏好：cleanCandidates 只保留形状正确的候选并剥离多余字段', () => {
  const map = cleanCandidates({
    ok: { provider: 'p', model: 'm', extra: 'leak' },
    bad1: { provider: '', model: 'm' },
    bad2: { provider: 'p' },
    bad3: null,
  })
  assert.deepEqual([...map.keys()], ['ok'])
  assert.deepEqual(map.get('ok'), { provider: 'p', model: 'm' })
})

test('偏好：effectiveMode / resolveLockId / baselineLabel 的基础语义', () => {
  assert.equal(effectiveMode({ enabled: false, mode: 'auto' }), 'off')
  assert.equal(effectiveMode({ mode: 'off' }), 'off')
  assert.equal(effectiveMode({ mode: 'locked' }), 'locked')
  assert.equal(effectiveMode({ mode: 'auto' }), 'auto')
  assert.equal(effectiveMode({ lane: 'preferred' }), 'locked')
  assert.equal(resolveLockId('hy4-flash', 'execute'), 'hy4-flash')
  assert.equal(resolveLockId({ design: 'v4-pro' }, 'execute'), null)
  assert.equal(resolveLockId({ design: 'v4-pro' }, 'design'), 'v4-pro')
  assert.equal(resolveLockId(null, 'execute'), null)
  assert.equal(baselineLabel({ execute: { provider: 'cc', model: 'm' } }, null), '按基准算')
})

test('校验：合法偏好配置通过；旧槽位配置不报错', () => {
  assert.deepEqual(validatePreferenceConfig({
    candidates: CANDIDATES, preferences: PREFS, baseline: 'ds-flash', policy: { mode: 'auto' },
  }), [])
  assert.deepEqual(validatePreferenceConfig({ routes: { execute: { preferred: {}, recommended: {} } }, policy: { lane: 'preferred' } }), [])
  assert.deepEqual(validatePreferenceConfig({}), [])
})

test('校验：候选目录、规则形状、引用与质量门', () => {
  assert.deepEqual(
    validatePreferenceConfig({ candidates: { bad: { provider: '', model: 'm' } }, preferences: {} }),
    ['candidates[bad]:invalid-route'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: { execute: { rules: [] } } }),
    ['preferences[execute]:rules-missing'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: { execute: { rules: [{ order: ['nope'] }] } } }),
    ['preferences[execute][0]:unknown-candidate:nope'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: { execute: { rules: [{ match: { window: 'noon' }, order: ['ds-flash'] }] } } }),
    ['preferences[execute][0]:invalid-match'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: { execute: { rules: [{ match: { window: 'peak' } }] } } }),
    ['preferences[execute][0]:order-missing'],
  )
  // 多路线未声明质量门 → 拒绝；声明后通过；引用不同 id 但同路线不要求声明。
  const twoRoutes = { execute: { rules: [{ order: ['ds-flash', 'hy4-flash'] }] } }
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: twoRoutes }),
    ['preferences[execute]:quality-floor-not-attested'],
  )
  assert.deepEqual(
    validatePreferenceConfig({
      candidates: CANDIDATES, preferences: { execute: { qualityFloor: { attested: true }, rules: twoRoutes.execute.rules } },
    }),
    [],
  )
  const sameRoute = {
    a: { provider: 'cc', model: 'same' },
    b: { provider: 'cc', model: 'same' },
  }
  assert.deepEqual(
    validatePreferenceConfig({ candidates: sameRoute, preferences: { execute: { rules: [{ order: ['a', 'b'] }] } } }),
    [],
  )
})

test('校验：baseline / mode / lock 引用与旧 lane 混用', () => {
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: PREFS, baseline: 'nope' }),
    ['baseline:unknown-candidate:nope'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: PREFS, baseline: { design: 'nope' } }),
    ['baseline[design]:unknown-candidate:nope'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: PREFS, policy: { mode: 'cheap' } }),
    ['policy.mode:invalid'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: PREFS, policy: { mode: 'locked' } }),
    ['policy.lock:missing'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: PREFS, policy: { mode: 'locked', lock: 'nope' } }),
    ['policy.lock:unknown-candidate:nope'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: PREFS, policy: { mode: 'locked', lock: { design: 'nope' } } }),
    ['policy.lock[design]:unknown-candidate:nope'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: PREFS, policy: { lane: 'preferred' } }),
    ['policy.mode:required'],
  )
  assert.deepEqual(
    validatePreferenceConfig({ candidates: CANDIDATES, preferences: PREFS, policy: { mode: 'auto', lane: 'preferred' } }),
    ['policy.lane:conflict'],
    '即使给了 mode，也不能把旧 lane 静默丢掉',
  )
})

/* ── 规则解析与基准 ─────────────────────────────────────── */

test('偏好：resolveRule 首条命中生效，match 缺省是默认规则', () => {
  const off = resolveRule({ role: 'execute', window: 'offPeak', preferences: PREFS, candidates: CANDIDATES })
  assert.equal(off.ok, true)
  assert.equal(off.ruleIndex, 0)
  assert.deepEqual(off.entries.map((e) => e.id), ['ds-flash', 'hy4-flash', 'glm-flash'])

  const peak = resolveRule({ role: 'execute', window: 'peak', preferences: PREFS, candidates: CANDIDATES })
  assert.equal(peak.ruleIndex, 1)
  assert.equal(peak.entries[0].id, 'hy4-flash')

  const onlyPeak = { execute: { rules: [{ match: { window: 'peak' }, order: ['hy4-flash'] }] } }
  const none = resolveRule({ role: 'execute', window: 'offPeak', preferences: onlyPeak, candidates: CANDIDATES })
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'no-preference-rule')

  const defaultRule = resolveRule({
    role: 'execute', window: 'offPeak',
    preferences: { execute: { rules: [{ order: ['g', 'h'] }] } },
    candidates: { g: { provider: 'p', model: 'g' }, h: { provider: 'p', model: 'h' } },
  })
  assert.deepEqual(defaultRule.entries.map((e) => e.id), ['g', 'h'])
})

test('偏好：resolveRule 把未知候选标成条目错误，不编造路线', () => {
  const r = resolveRule({
    role: 'execute', window: 'peak',
    preferences: { execute: { rules: [{ order: ['nope', 'ds-flash'] }] } },
    candidates: CANDIDATES,
  })
  assert.equal(r.entries[0].error, 'unknown-candidate')
  assert.equal(r.entries[1].route.model, 'deepseek-v4.1-flash')
})

test('偏好：resolveRule 支持 match.origin（主代理/子代理），默认规则兜底', () => {
  const prefs = {
    execute: {
      qualityFloor: { attested: true },
      rules: [
        { match: { origin: 'subagent' }, order: ['glm-flash', 'hy4-flash'] },
        { match: { window: 'peak', origin: 'main' }, order: ['hy4-flash', 'ds-flash'] },
        { order: ['ds-flash', 'hy4-flash'] },
      ],
    },
  }
  const mainOff = resolveRule({ role: 'execute', window: 'offPeak', origin: 'main', preferences: prefs, candidates: CANDIDATES })
  assert.deepEqual(mainOff.entries.map((e) => e.id), ['ds-flash', 'hy4-flash'], 'main 跳过 subagent 规则，命中默认规则')
  const mainPeak = resolveRule({ role: 'execute', window: 'peak', origin: 'main', preferences: prefs, candidates: CANDIDATES })
  assert.deepEqual(mainPeak.entries.map((e) => e.id), ['hy4-flash', 'ds-flash'])
  const sub = resolveRule({ role: 'execute', window: 'peak', origin: 'subagent', preferences: prefs, candidates: CANDIDATES })
  assert.deepEqual(sub.entries.map((e) => e.id), ['glm-flash', 'hy4-flash'], 'subagent 命中自己的第一条规则')
  const noOrigin = resolveRule({ role: 'execute', window: 'offPeak', preferences: prefs, candidates: CANDIDATES })
  assert.deepEqual(noOrigin.entries.map((e) => e.id), ['ds-flash', 'hy4-flash'], '未给 origin 时不匹配带 origin 条件的规则')
  assert.equal(originOfSession({ header: { origin: 'subagent' } }), 'subagent')
  assert.equal(originOfSession({ header: { delegationDepth: 1 } }), 'subagent')
  assert.equal(originOfSession({ header: { delegationDepth: 0 } }), 'main')
  assert.equal(originOfSession({ header: { id: 's' } }), 'main')
})

test('偏好：match 拼错键名会被拒绝（不能静默匹配全部）', () => {
  assert.deepEqual(
    validatePreferenceConfig({
      candidates: CANDIDATES,
      preferences: { execute: { rules: [{ match: { orgin: 'subagent' }, order: ['ds-flash'] }] } },
    }),
    ['preferences[execute][0]:invalid-match'],
  )
})

test('偏好：match.origin 校验（只允许 main/subagent）', () => {
  assert.deepEqual(
    validatePreferenceConfig({
      candidates: CANDIDATES,
      preferences: { execute: { rules: [{ match: { origin: 'subagent' }, order: ['ds-flash'] }] } },
    }),
    [],
  )
  assert.deepEqual(
    validatePreferenceConfig({
      candidates: CANDIDATES,
      preferences: { execute: { rules: [{ match: { origin: 'child' }, order: ['ds-flash'] }] } },
    }),
    ['preferences[execute][0]:invalid-match'],
  )
})

test('偏好：基线优先级 baseline > 默认规则首候选 > 首规则首候选；旧槽位编译后保留 preferred', () => {
  assert.deepEqual(
    baselineRouteOf('execute', { candidates: CANDIDATES, preferences: PREFS, baseline: 'glm-flash' }),
    { provider: 'cc', model: 'z-ai/glm-5.3-flash' },
  )
  assert.deepEqual(
    baselineRouteOf('execute', { candidates: CANDIDATES, preferences: PREFS, baseline: { execute: 'hy4-flash' } }),
    { provider: 'cc', model: 'tencent/hy4-flash' },
  )
  // 新模型下不再直接读旧 routes：配置了偏好规则的角色的默认基准是默认规则首候选。
  assert.deepEqual(
    baselineRouteOf('execute', { candidates: CANDIDATES, preferences: PREFS }),
    { provider: 'cc', model: 'deepseek-v4.1-flash' },
  )
  const noDefault = {
    execute: { rules: [{ match: { window: 'peak' }, order: ['hy4-flash', 'ds-flash'] }] },
  }
  assert.deepEqual(
    baselineRouteOf('execute', { candidates: CANDIDATES, preferences: noDefault }),
    { provider: 'cc', model: 'tencent/hy4-flash' },
  )
  // 旧槽位配置经 normalizeRoutingConfig 编译后，基准仍是旧 preferred。
  const legacy = {
    execute: { preferred: { provider: 'legacy', model: 'p' }, recommended: { provider: 'legacy', model: 'r' } },
  }
  const compiled = normalizeRoutingConfig({ routes: legacy })
  assert.deepEqual(
    baselineRouteOf('execute', { candidates: compiled.candidates, preferences: compiled.preferences, baseline: compiled.baseline }),
    { provider: 'legacy', model: 'p' },
  )
  assert.equal(baselineRouteOf('unknown', { candidates: CANDIDATES, preferences: PREFS }), null)
})

/* ── selectRoute：偏好模式 ─────────────────────────────── */

test('偏好/auto：按匹配规则顺序取第一条，candidateId 随结果返回', () => {
  const off = selectRoute(base({ window: 'offPeak' }))
  assert.equal(off.route.model, 'deepseek-v4.1-flash')
  assert.equal(off.candidateId, 'ds-flash')
  assert.equal(off.reason, 'selected')
  assert.equal(off.lane, 'preferred', 'lane 按窗口记兼容槽位')
  assert.equal(off.lane0, 'preferred')

  const peak = selectRoute(base({ window: 'peak' }))
  assert.equal(peak.route.model, 'tencent/hy4-flash')
  assert.equal(peak.candidateId, 'hy4-flash')
  assert.equal(peak.lane, 'recommended')
})

test('偏好/auto：子代理按自己的 origin 规则独立选路，不继承父路线', () => {
  const prefs = {
    execute: {
      qualityFloor: { attested: true },
      rules: [
        { match: { origin: 'subagent' }, order: ['glm-flash', 'hy4-flash'] },
        { match: { window: 'offPeak' }, order: ['ds-flash', 'hy4-flash'] },
        { order: ['hy4-flash', 'ds-flash'] },
      ],
    },
  }
  const main = selectRoute(base({ origin: 'main', preferences: prefs, window: 'offPeak' }))
  assert.equal(main.candidateId, 'ds-flash')
  const sub = selectRoute(base({ origin: 'subagent', preferences: prefs, window: 'offPeak' }))
  assert.equal(sub.candidateId, 'glm-flash')
  assert.equal(sub.reason, 'selected')
})

test('偏好/auto：候选冷却/不可用 → 依次跳过并记 fallback:<id>', () => {
  const r = selectRoute(base({ cooledRoutes: ['cc::deepseek-v4.1-flash'] }))
  assert.equal(r.route.model, 'tencent/hy4-flash')
  assert.equal(r.candidateId, 'hy4-flash')
  assert.equal(r.reason, 'fallback:hy4-flash')
  assert.deepEqual(r.skipped, ['ds-flash:cooled'])

  const r2 = selectRoute(base({
    cooledRoutes: ['cc::deepseek-v4.1-flash'],
    isUnavailable: (route) => route.model === 'tencent/hy4-flash',
  }))
  assert.equal(r2.route.model, 'z-ai/glm-5.3-flash')
  assert.equal(r2.candidateId, 'glm-flash')
  assert.equal(r2.reason, 'fallback:glm-flash')
  assert.deepEqual(r2.skipped, ['ds-flash:cooled', 'hy4-flash:unavailable'])
})

test('偏好/auto：池过期跳过；池 expiring 提升到前面且保持组内用户顺序', () => {
  const past = new Date(Date.now() - 86_400_000).toISOString()
  const future = new Date(Date.now() + 86_400_000).toISOString()
  const expired = [{
    id: 'a', providers: ['cc'],
    pools: [
      { id: 'sub', covers: ['deepseek-v4.1-flash'], periodEnd: past },
      { id: 'api', covers: ['*'] },
    ],
  }]
  const r = selectRoute(base({ accounts: expired }))
  assert.equal(r.route.model, 'tencent/hy4-flash')
  assert.equal(r.reason, 'fallback:hy4-flash')
  assert.deepEqual(r.skipped, ['ds-flash:pool-expired'])

  const expiring = [{
    id: 'a', providers: ['cc'],
    pools: [
      { id: 'sub', covers: ['z-ai/glm-5.3-flash'], periodEnd: future },
      { id: 'api', covers: ['*'] },
    ],
  }]
  // 规则顺序 ds > hy4 > glm；glm 的池 expiring → 提到最前，reason 仍是主动 selected。
  const boosted = selectRoute(base({ accounts: expiring, now: Date.now() }))
  assert.equal(boosted.route.model, 'z-ai/glm-5.3-flash')
  assert.equal(boosted.candidateId, 'glm-flash')
  assert.equal(boosted.reason, 'selected')
  assert.deepEqual(boosted.skipped, [])

  // 两个 expiring 候选保持用户顺序（ds 在 hy4 前）
  const both = [{
    id: 'a', providers: ['cc'],
    pools: [
      { id: 's1', covers: ['deepseek-v4.1-flash'], periodEnd: future },
      { id: 's2', covers: ['tencent/hy4-flash'], periodEnd: future },
      { id: 'api', covers: ['*'] },
    ],
  }]
  const b = selectRoute(base({ accounts: both }))
  assert.equal(b.candidateId, 'ds-flash', '同为 expiring 时仍按用户顺序')
})

test('偏好/locked：锁定某条候选（manual）；不可用时按规则顺序 failover', () => {
  const r = selectRoute(base({
    policy: { mode: 'locked', lock: 'hy4-flash' },
    current: { provider: 'cc', model: 'deepseek-v4.1-flash' },
  }))
  assert.equal(r.route.model, 'tencent/hy4-flash')
  assert.equal(r.candidateId, 'hy4-flash')
  assert.equal(r.reason, 'locked')
  assert.equal(r.needed, true)

  const fb = selectRoute(base({
    policy: { mode: 'locked', lock: 'hy4-flash' },
    cooledRoutes: ['cc::tencent/hy4-flash'],
  }))
  assert.equal(fb.route.model, 'deepseek-v4.1-flash')
  assert.equal(fb.candidateId, 'ds-flash')
  assert.equal(fb.reason, 'fallback:ds-flash')
  assert.deepEqual(fb.skipped, ['lock:hy4-flash:cooled'])
})

test('偏好/locked：lock 为按角色映射时未覆盖的角色按 auto 处理', () => {
  // policy.lock 是对象时只锁定列出的角色，其余角色仍按偏好规则自动选择。
  const r = selectRoute(base({
    role: 'execute',
    policy: { mode: 'locked', lock: { design: 'v4-pro' } },
  }))
  assert.equal(r.reason, 'selected', 'execute 未被锁 → 自动')
  assert.equal(r.candidateId, 'ds-flash')

  const d = selectRoute(base({
    role: 'design',
    window: 'peak',
    policy: { mode: 'locked', lock: { design: 'v4-pro' } },
  }))
  assert.equal(d.candidateId, 'v4-pro')
  assert.equal(d.reason, 'locked')
})

test('偏好/off：mode: off 等同只读，不选路', () => {
  const r = selectRoute(base({ policy: { mode: 'off' } }))
  assert.equal(r.route, null)
  assert.equal(r.reason, 'disabled')
  assert.equal(r.candidateId, null)
})

test('偏好：全不可用 → deploy-default；连它也越界 → ROUTE_NO_AVAILABLE_ROUTE', () => {
  const allCooled = ['cc::deepseek-v4.1-flash', 'cc::tencent/hy4-flash', 'cc::z-ai/glm-5.3-flash']
  const d = selectRoute(base({
    cooledRoutes: allCooled,
    deployDefault: { provider: 'host', model: 'default' },
  }))
  assert.equal(d.route.provider, 'host')
  assert.equal(d.reason, 'fallback:deploy-default')
  assert.equal(d.candidateId, null)
  assert.equal(d.skipped.length, 3)

  const none = selectRoute(base({
    cooledRoutes: allCooled,
    allowedProviders: ['other'],
    deployDefault: { provider: 'host', model: 'default' },
  }))
  assert.equal(none.route, null)
  assert.equal(none.reason, 'ROUTE_NO_AVAILABLE_ROUTE')
  assert.equal(none.candidateId, null)
  assert.ok(none.skipped.includes('deploy-default:provider-not-allowed'))
})

test('偏好：白名单约束候选；无匹配规则明确返回', () => {
  const r = selectRoute(base({ allowedProviders: ['other'] }))
  assert.equal(r.route, null, '全是 cc 候选被挡；无 deploy-default')
  assert.equal(r.reason, 'ROUTE_NO_AVAILABLE_ROUTE')
  assert.deepEqual(r.skipped.slice(0, 3), [
    'ds-flash:provider-not-allowed',
    'hy4-flash:provider-not-allowed',
    'glm-flash:provider-not-allowed',
  ])

  const onlyPeak = { execute: { rules: [{ match: { window: 'peak' }, order: ['hy4-flash'] }] } }
  const noRule = selectRoute(base({ preferences: onlyPeak }))
  assert.equal(noRule.route, null)
  assert.equal(noRule.reason, 'no-preference-rule')
})

test('偏好：旧槽位角色与新偏好角色可按角色混用', () => {
  const legacyRoutes = {
    execute: {
      preferred: { provider: 'cc', model: 'old-pref' },
      recommended: { provider: 'cc', model: 'old-rec' },
    },
  }
  // design 有偏好、execute 没有 → execute 走旧槽位路径且行为不变
  const r = selectRoute({
    role: 'execute', window: 'offPeak',
    routes: legacyRoutes, candidates: CANDIDATES, preferences: { design: PREFS.design },
    policy: {},
  })
  assert.equal(r.route.model, 'old-pref')
  assert.equal(r.reason, 'selected')
})

test('规则单一化：normalizeRoutingConfig 把旧槽位编译为偏好规则与 mode/lock/baseline', () => {
  const routes = {
    execute: {
      qualityFloor: { attested: true },
      preferred: { provider: 'cc', model: 'prem' },
      recommended: { provider: 'cc', model: 'rec' },
    },
  }
  const auto = normalizeRoutingConfig({ routes, policy: { enabled: true, lane: 'auto' } })
  assert.deepEqual(Object.keys(auto.preferences), ['execute'])
  assert.deepEqual(auto.preferences.execute.rules.map((r) => r.order), [['prem', 'rec'], ['rec', 'prem'], ['prem', 'rec']])
  assert.deepEqual(auto.candidates, {
    prem: { provider: 'cc', model: 'prem' },
    rec: { provider: 'cc', model: 'rec' },
  })
  assert.equal(auto.policy.mode, 'auto')
  assert.equal('lane' in auto.policy, false)
  assert.equal('enabled' in auto.policy, false)
  assert.deepEqual(auto.baseline, { execute: 'prem' })
  assert.equal(auto.preferences.execute.qualityFloor.attested, true)
  assert.deepEqual(validatePreferenceConfig({
    candidates: auto.candidates, preferences: auto.preferences, baseline: auto.baseline, policy: auto.policy,
  }), [])

  const locked = normalizeRoutingConfig({ routes, policy: { enabled: true, lane: 'preferred' } })
  assert.equal(locked.policy.mode, 'locked')
  assert.deepEqual(locked.policy.lock, { execute: 'prem' })

  const off = normalizeRoutingConfig({ routes, policy: { enabled: false } })
  assert.equal(off.policy.mode, 'off')

  const custom = normalizeRoutingConfig({ routes, policy: { enabled: true, lane: 'auto', fallback: ['preferred', 'deploy-default'] } })
  assert.deepEqual(custom.preferences.execute.rules[1].order, ['rec', 'prem'], '峰段仍先 recommended；fallback 不含 recommended 以外的其他槽')
  assert.deepEqual(custom.preferences.execute.rules[0].order, ['prem'], '谷段只保留 preferred + 显式 fallback')

  // 配了 preferences 的角色忽略同名 routes
  const mixed = normalizeRoutingConfig({ routes, candidates: CANDIDATES, preferences: { execute: PREFS.execute }, policy: { mode: 'auto' } })
  assert.deepEqual(mixed.preferences.execute.rules, PREFS.execute.rules)
  assert.equal(mixed.candidates.prem, undefined)
})

test('规则单一化：旧槽位选路经统一解析器返回 candidateId 与新 reason', () => {
  const routes = {
    execute: {
      preferred: { provider: 'cc', model: 'prem' },
      recommended: { provider: 'cc', model: 'rec' },
    },
  }
  const r = selectRoute({ role: 'execute', window: 'offPeak', routes, policy: { lane: 'auto' } })
  assert.equal(r.route.model, 'prem')
  assert.equal(r.candidateId, 'prem')
  assert.equal(r.reason, 'selected')
  const fb = selectRoute({ role: 'execute', window: 'offPeak', routes, policy: { lane: 'auto' }, isUnavailable: (x) => x.model === 'prem' })
  assert.equal(fb.route.model, 'rec')
  assert.equal(fb.candidateId, 'rec')
  assert.equal(fb.reason, 'fallback:rec')
})

/* ── 账本字段 / 影子基准 / 接线 ─────────────────────────── */

const baseRow = {
  sessionId: 's1', seq: 1, ts: '2026-12-15T00:00:00Z',
  provider: 'cc', model: 'deepseek-v4.1-flash',
  usage: { tokens: { input: 100, output: 20 } },
}

test('账本：candidateId 只增可选，旧行照常通过 schema', () => {
  const withId = toLedgerEntry({ ...baseRow, candidateId: 'ds-flash' })
  assert.equal(withId.candidateId, 'ds-flash')
  assert.equal(LedgerEntry.safeParse(withId).success, true)
  const without = toLedgerEntry(baseRow)
  assert.equal('candidateId' in without, false)
  assert.equal(LedgerEntry.safeParse(without).success, true)
})

test('账本：baseline 元数据只增可选并随 toLedgerEntry 落盘', () => {
  const withBaseline = toLedgerEntry({
    ...baseRow,
    baseline: { provider: 'cc', model: 'm-base', candidateId: 'base' },
  })
  assert.deepEqual(withBaseline.baseline, { provider: 'cc', model: 'm-base', candidateId: 'base' })
  assert.equal(LedgerEntry.safeParse(withBaseline).success, true)
  const without = toLedgerEntry(baseRow)
  assert.equal('baseline' in without, false)
  assert.equal(LedgerEntry.safeParse(without).success, true)
})

test('账本行 candidateId 跟随实际路线（切换被拒/降级时不能记成目标候选）', () => {
  // 目标提示是 hy4-flash，但实际行仍是 deepseek → 应记 ds-flash。
  assert.equal(
    candidateIdForRoute({ provider: 'cc', model: 'deepseek-v4.1-flash' }, CANDIDATES, 'hy4-flash'),
    'ds-flash',
  )
  // 实际路线就是目标候选 → 用提示 id。
  assert.equal(
    candidateIdForRoute({ provider: 'cc', model: 'tencent/hy4-flash' }, CANDIDATES, 'hy4-flash'),
    'hy4-flash',
  )
  // 实际路线不在候选目录（如旧模型/宿主默认）→ 不写。
  assert.equal(
    candidateIdForRoute({ provider: 'other', model: 'legacy' }, CANDIDATES, 'hy4-flash'),
    undefined,
  )
  // 无提示 id 时按目录匹配。
  assert.equal(
    candidateIdForRoute({ provider: 'cc', model: 'z-ai/glm-5.3-flash' }, CANDIDATES),
    'glm-flash',
  )
})

test('影子基准：偏好模式下按显式 baseline 候选计，不借用旧 preferred', () => {
  const snapshots = [{
    id: 'v1', accountId: 'acme', provider: 'acme', fetchedAt: '2026-11-01T00:00:00Z',
    rules: [
      { id: 'r:actual', when: { model: ['actual'] }, rates: { tokens: { input: 0.1 } } },
      { id: 'r:base', when: { model: ['baseline'] }, rates: { tokens: { input: 2 } } },
    ],
  }]
  const row = {
    sessionId: 's1', seq: 1, ts: '2026-12-15T00:00:00Z', role: 'execute',
    lane: 'preferred', window: 'offPeak',
    provider: 'acme', model: 'actual', usage: { tokens: { input: 1_000_000 } },
  }
  const pricing = {
    candidates: {
      actual: { provider: 'acme', model: 'actual' },
      baseline: { provider: 'acme', model: 'baseline' },
    },
    preferences: {
      execute: { qualityFloor: { attested: true }, rules: [{ order: ['actual', 'baseline'] }] },
    },
    baseline: 'baseline',
  }
  const out = enrichWithPricing(row, snapshots, () => {}, {}, pricing)
  assert.equal(out.cost.micro, 100_000)
  assert.equal(out.shadowCost.micro, 2_000_000, '影子按 baseline 的 2 USD/M 算')
  assert.deepEqual(out.baseline, { provider: 'acme', model: 'baseline', candidateId: 'baseline' }, '行上固化基准身份')
})

test('接线：policy.mode: auto 即接管（无需旧 enabled: true），select() 收到偏好候选', async () => {
  const diag = join(tmpdir(), `dsh-pref-${Date.now()}.jsonl`)
  try { unlinkSync(diag) } catch { /* 首次没有 */ }
  const listeners = []
  const ctx = {
    on(e, f) { listeners.push({ e, f }); return () => {} },
    effect() {}, inject() {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register() { return () => {} } },
  }
  apply(ctx, {
    dryRun: true,
    flushIntervalMs: 0,
    diagnostics: diag,
    policy: { mode: 'auto' },
    windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
    candidates: CANDIDATES,
    preferences: PREFS,
    defaults: { role: 'execute' },
  })
  const onEvent = listeners.find((l) => l.e === 'session/event').f
  const onStop = listeners.find((l) => l.e === 'agent/turn-stopping').f
  const session = { header: { id: 's-pref' } }
  onEvent(session, {
    seq: 1, type: 'assistant/message', time: Date.now(),
    data: {
      message: { source: { provider: 'cc', model: 'z-ai/glm-5.3-flash' } },
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  })
  const calls = []
  let current = { provider: 'cc', model: 'z-ai/glm-5.3-flash' }
  const agent = {
    session,
    model: {
      current: () => ({ ...current }),
      select(selection) { calls.push(selection); current = { ...selection } },
    },
  }
  await onStop({ agent, turn: 1 })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { provider: 'cc', model: 'deepseek-v4.1-flash' })

  const lines = readFileSync(diag, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const sw = lines.find((l) => l.kind === 'route-switch')
  assert.equal(sw.candidateId, 'ds-flash')
  try { unlinkSync(diag) } catch { /* 清理 */ }
})

test('接线：非法偏好配置被拒（rejected），不注册命令不订阅事件', () => {
  let registered = 0
  let listeners = 0
  const ctx = {
    on() { listeners += 1; return () => {} },
    effect() {}, inject() {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register() { registered += 1; return () => {} } },
  }
  const r = apply(ctx, {
    dryRun: true,
    policy: { mode: 'auto' },
    candidates: CANDIDATES,
    preferences: { execute: { rules: [{ order: ['nope'] }] } },
  })
  assert.deepEqual(r.rejected, ['preferences[execute][0]:unknown-candidate:nope'])
  assert.equal(registered, 0)
  assert.equal(listeners, 0)
})

test('接线：子代理按自己的 origin 命中规则，不继承父路线（ADR-0010 修订）', async () => {
  const listeners = []
  const ctx = {
    on(e, f) { listeners.push({ e, f }); return () => {} },
    effect() {}, inject() {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register() { return () => {} } },
  }
  const preferences = {
    execute: {
      qualityFloor: { attested: true },
      rules: [
        { match: { origin: 'subagent' }, order: ['glm-flash', 'hy4-flash'] },
        { match: { window: 'offPeak' }, order: ['ds-flash', 'hy4-flash'] },
        { order: ['ds-flash', 'hy4-flash'] },
      ],
    },
  }
  apply(ctx, {
    dryRun: true,
    flushIntervalMs: 0,
    policy: { mode: 'auto' },
    windows: { tz: 'UTC', offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }] },
    candidates: CANDIDATES,
    preferences,
    defaults: { role: 'execute' },
  })
  const onEvent = listeners.find((l) => l.e === 'session/event').f
  const onStop = listeners.find((l) => l.e === 'agent/turn-stopping').f
  const emit = (session, seq) => onEvent(session, {
    seq,
    type: 'assistant/message',
    time: Date.now(),
    data: {
      message: { source: { provider: 'cc', model: 'z-ai/glm-5.3-flash' } },
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  })
  const mainSession = { header: { id: 'main-1', delegationDepth: 0 } }
  const subSession = { header: { id: 'sub-1', origin: 'subagent', parentSession: 'main-1', delegationDepth: 1 } }
  emit(mainSession, 1)
  emit(subSession, 1)
  const makeAgent = (session) => {
    const calls = []
    const agent = {
      session,
      model: {
        current: () => ({ provider: 'other', model: 'other' }),
        select(selection) { calls.push(selection) },
      },
    }
    return { agent, calls }
  }
  const main = makeAgent(mainSession)
  const sub = makeAgent(subSession)
  await onStop({ agent: main.agent, turn: 1 })
  await onStop({ agent: sub.agent, turn: 1 })
  assert.deepEqual(main.calls, [{ provider: 'cc', model: 'deepseek-v4.1-flash' }])
  assert.deepEqual(sub.calls, [{ provider: 'cc', model: 'z-ai/glm-5.3-flash' }])
})

/* ── 面板数据：偏好规则的渲染（ADR-0015） ───────────────── */

const WINDOWS_OFFPEAK = {
  tz: 'UTC',
  offPeak: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'], allDay: true }],
}
const STATUS_BASE = {
  clock: { now: Date.parse('2026-12-15T00:00:00Z'), timeZone: 'UTC' },
  windows: WINDOWS_OFFPEAK,
  routes: {},
  candidates: CANDIDATES,
  preferences: { execute: PREFS.execute },
  policy: { mode: 'auto' },
  ledger: {
    rows: 1, priced: 1, unpriced: 0, totalMicro: 100,
    savings: { byUnit: { usd: { actual: 100, shadow: 100, savingRatio: 0, rows: 1 } }, paired: 1, unpaired: 0 },
  },
}
const detailRow = (data, groupId, key) => data.details.find((g) => g.id === groupId)?.rows?.find((r) => r.key === key)

test('面板：契约 dcl-panel/2；偏好模式展示自动/基准与规则顺序', () => {
  assert.equal(PANEL_CONTRACT, 'dcl-panel/2')
  const data = buildPanelData(STATUS_BASE)
  assert.equal(data.contract, 'dcl-panel/2')
  assert.equal(data.strategy.head, '当前 谷段 · 自动 · 执行：ds-flash → hy4-flash → glm-flash')
  assert.equal(
    detailRow(data, 'strategy', '执行').value,
    '自动 · 谷段 ds-flash → hy4-flash → glm-flash / 峰段 hy4-flash → ds-flash → glm-flash / 默认 ds-flash → hy4-flash',
  )
  assert.equal(data.baseline.label, '按基准算', '基准默认取默认规则首候选 ds-flash；不等于 deployDefault')
  assert.equal(detailRow(data, 'diagnostics', '模式').value, '接管路由（自动）')
})

test('面板：显式 baseline 等于宿主默认时仍叫「不接管」', () => {
  const data = buildPanelData({
    ...STATUS_BASE,
    baseline: 'hy4-flash',
    deployDefault: { provider: 'cc', model: 'tencent/hy4-flash' },
  })
  assert.equal(data.baseline.label, '不接管', data.baseline.line)
  assert.equal(data.baseline.code, 'hostDefault')
})

test('面板：locked / off 模式在首屏与诊断里可区分', () => {
  const locked = buildPanelData({
    ...STATUS_BASE,
    policy: { mode: 'locked', lock: { execute: 'hy4-flash' } },
  })
  assert.equal(locked.strategy.head, '当前 谷段 · 锁定 hy4-flash')
  assert.match(detailRow(locked, 'strategy', '执行').value, /^锁定 hy4-flash · 谷段/)
  assert.equal(detailRow(locked, 'diagnostics', '模式').value, '接管路由（锁定：execute:hy4-flash）')

  const off = buildPanelData({ ...STATUS_BASE, policy: { mode: 'off' } })
  assert.equal(off.strategy.head, '当前 谷段 · 只读')
  assert.match(detailRow(off, 'strategy', '执行').value, /^只读 · 谷段/)
  assert.equal(detailRow(off, 'diagnostics', '模式').value, '只读（模式关闭）')
})

test('面板：主/子代理规则不同时首屏分别展示（ADR-0010 修订）', () => {
  const preferences = {
    execute: {
      qualityFloor: { attested: true },
      rules: [
        { match: { origin: 'subagent' }, order: ['glm-flash', 'hy4-flash'] },
        { match: { window: 'offPeak' }, order: ['ds-flash', 'hy4-flash'] },
        { order: ['hy4-flash', 'ds-flash'] },
      ],
    },
  }
  const data = buildPanelData({ ...STATUS_BASE, preferences })
  assert.equal(data.strategy.head, '当前 谷段 · 自动 · 执行：主代理 ds-flash → hy4-flash / 子代理 glm-flash → hy4-flash')
  assert.match(detailRow(data, 'strategy', '执行').value, /子代理 glm-flash → hy4-flash/)
  // ADR-0018 生效策略矩阵：每格用与真实选路相同的 resolveRule 解析。
  assert.equal(data.strategy.configSource, 'preferences')
  assert.equal(data.strategy.candidates.length, 4)
  const matrix = data.strategy.roles[0].matrix
  const rowOf = (key) => matrix.find((row) => row.key === key)
  assert.deepEqual(rowOf('offPeak').cells.map((c) => c.order), [['ds-flash', 'hy4-flash'], ['glm-flash', 'hy4-flash']])
  assert.equal(rowOf('offPeak').cells[1].ruleLabel, '子代理')
  assert.deepEqual(rowOf('peak').cells.map((c) => c.order), [['hy4-flash', 'ds-flash'], ['glm-flash', 'hy4-flash']])
  assert.deepEqual(rowOf('default').cells.map((c) => c.order), [['hy4-flash', 'ds-flash'], ['glm-flash', 'hy4-flash']])
})

test('面板：旧槽位配置标注为编译来源（ADR-0018）', () => {
  const data = buildPanelData({
    ...STATUS_BASE,
    preferences: {},
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'cc', model: 'deepseek-v4.1-flash' },
        recommended: { provider: 'cc', model: 'tencent/hy4-flash' },
      },
    },
  })
  assert.equal(data.strategy.configSource, 'legacy')
  assert.equal(detailRow(data, 'diagnostics', '配置来源').value, '旧槽位配置（加载时编译）')
})
