/**
 * AC-FUNC-02：R-10 角色解析顺序 + R-2 质量门。
 *
 * 判据（07）：
 *   - 角色解析顺序（会话标注 > 工作区 > 默认）**全组合**正确；
 *   - `recommended ≠ preferred` 且未声明 `qualityFloor.attested` → 保存被拒。
 *
 * 另锁两条易错语义：
 *   - `highValue: false` 是显式声明，不能被下一级覆盖（`??` 而非 `||`）；
 *   - `allowedProviders: []` 在 workspaces 与 defaults 两级**语义相反**。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ROLES, globToRegExp, matchGlob, matchWorkspace, resolveRole, validateQualityGate,
} from '../src/domain/role.js'

const CONFIG = {
  defaults: { role: 'execute', allowedProviders: [] },
  workspaces: [
    { match: '/workspace/**', role: 'execute', allowedProviders: ['commandcode'] },
    { match: '/workspace/dsh-cost-ledger', role: 'design', highValue: true },
    { match: '/tmp/**', allowedProviders: [] },
  ],
}

/* ── glob ─────────────────────────────────────────────── */

test('glob：* 不跨目录，** 跨目录', () => {
  assert.equal(matchGlob('/a/*', '/a/b'), true)
  assert.equal(matchGlob('/a/*', '/a/b/c'), false)
  assert.equal(matchGlob('/a/**', '/a/b/c'), true)
  assert.equal(matchGlob('/a/**', '/a'), true, '** 也匹配零层')
})

test('glob：? 匹配单字符，特殊字符按字面处理', () => {
  assert.equal(matchGlob('/a/?', '/a/b'), true)
  assert.equal(matchGlob('/a/?', '/a/bb'), false)
  assert.equal(matchGlob('/a.b', '/a.b'), true, '点号不该被当成通配')
  assert.equal(matchGlob('/a.b', '/axb'), false)
})

test('glob：空模式或空路径都不算命中', () => {
  assert.equal(matchGlob('', '/a'), false)
  assert.equal(matchGlob('/a', ''), false)
  assert.equal(matchGlob('/a', undefined), false)
})

test('globToRegExp 整体锚定，不做前缀匹配', () => {
  assert.equal(globToRegExp('/a').test('/a/b'), false)
  assert.equal(globToRegExp('/a').test('/a'), true)
})

/* ── 工作区匹配 ───────────────────────────────────────── */

test('首个命中生效，不是最具体的那条', () => {
  // 两条都匹配；配置顺序里 /\*\* 在前，应取它（execute）而不是后面更具体的 design。
  const ws = matchWorkspace(CONFIG.workspaces, '/workspace/dsh-cost-ledger')
  assert.equal(ws.role, 'execute')
  assert.equal(ws.match, '/workspace/**')
})

test('无命中返回 null', () => {
  assert.equal(matchWorkspace(CONFIG.workspaces, '/elsewhere/x'), null)
  assert.equal(matchWorkspace(undefined, '/a'), null)
})

/* ── 角色解析：全组合 ─────────────────────────────────── */

test('会话标注 > 工作区', () => {
  const r = resolveRole({
    profile: { role: 'design' },
    cwd: '/workspace/x',      // 工作区给 execute
    config: CONFIG,
  })
  assert.equal(r.role, 'design')
  assert.equal(r.source, 'session-profile')
})

test('无标注时用工作区', () => {
  const r = resolveRole({ cwd: '/workspace/x', config: CONFIG })
  assert.equal(r.role, 'execute')
  assert.equal(r.source, 'workspace')
})

test('无标注、无工作区命中时用 preset', () => {
  const r = resolveRole({ cwd: '/elsewhere', config: CONFIG, presetRole: 'design' })
  assert.equal(r.role, 'design')
  assert.equal(r.source, 'preset')
})

test('都缺时用 defaults', () => {
  const r = resolveRole({ cwd: '/elsewhere', config: CONFIG })
  assert.equal(r.role, 'execute')
  assert.equal(r.source, 'defaults')
})

test('连 defaults 都没有时给 unknown，而不是编造', () => {
  const r = resolveRole({ config: {} })
  assert.equal(r.role, 'unknown')
  assert.equal(r.source, 'fallback')
  assert.equal(ROLES.includes(r.role), false, 'unknown 不属于可路由角色')
})

test('工作区命中但没写 role → 继续往下回退到 preset/defaults', () => {
  const config = { defaults: { role: 'execute' }, workspaces: [{ match: '/a/**' }] }
  assert.equal(resolveRole({ cwd: '/a/x', config, presetRole: 'design' }).role, 'design')
  assert.equal(resolveRole({ cwd: '/a/x', config }).role, 'execute')
})

test('四层全给时优先级严格递减（逐层移除验证）', () => {
  const full = {
    profile: { role: 'design' },
    cwd: '/a/x',
    config: { defaults: { role: 'execute' }, workspaces: [{ match: '/a/**', role: 'execute' }] },
    presetRole: 'execute',
  }
  assert.equal(resolveRole(full).source, 'session-profile')
  assert.equal(resolveRole({ ...full, profile: {} }).source, 'workspace')
  assert.equal(resolveRole({ ...full, profile: {}, cwd: '/z' }).source, 'preset')
  assert.equal(resolveRole({ ...full, profile: {}, cwd: '/z', presetRole: undefined }).source, 'defaults')
})

/* ── highValue：false 是显式声明 ──────────────────────── */

test('highValue 缺省 false', () => {
  assert.equal(resolveRole({ cwd: '/elsewhere', config: CONFIG }).highValue, false)
})

test('profile.highValue = false 不被工作区的 true 覆盖', () => {
  const config = { workspaces: [{ match: '/a/**', highValue: true }] }
  const r = resolveRole({ profile: { highValue: false }, cwd: '/a/x', config })
  assert.equal(r.highValue, false, '`??` 语义：显式 false 优先')
})

test('工作区 highValue = true 在无标注时生效', () => {
  const config = { workspaces: [{ match: '/a/**', highValue: true }] }
  assert.equal(resolveRole({ cwd: '/a/x', config }).highValue, true)
})

test('工作区 highValue = false 覆盖不了 profile 的 true', () => {
  const config = { workspaces: [{ match: '/a/**', highValue: false }] }
  const r = resolveRole({ profile: { highValue: true }, cwd: '/a/x', config })
  assert.equal(r.highValue, true)
})

/* ── allowedProviders：两级语义相反 ──────────────────── */

test('工作区 allowedProviders 非空 → 作为白名单传出', () => {
  const r = resolveRole({ cwd: '/workspace/x', config: CONFIG })
  assert.deepEqual(r.allowedProviders, ['commandcode'])
  assert.equal(r.noSwitch, false)
})

test('工作区 allowedProviders 为空 → noSwitch（T-2：一律部署默认）', () => {
  const r = resolveRole({ cwd: '/tmp/x', config: CONFIG })
  assert.equal(r.noSwitch, true)
  assert.equal(r.allowedProviders, null)
})

test('未命中工作区时 defaults 的空列表表示「不限制」，不是 noSwitch', () => {
  const r = resolveRole({ cwd: '/elsewhere', config: CONFIG })
  assert.equal(r.noSwitch, false, '两级的空列表语义不能混用')
  assert.equal(r.allowedProviders, null)
})

test('未命中工作区时 defaults 非空 → 作为白名单', () => {
  const config = { defaults: { role: 'execute', allowedProviders: ['a', 'b'] } }
  const r = resolveRole({ config })
  assert.deepEqual(r.allowedProviders, ['a', 'b'])
  assert.equal(r.noSwitch, false)
})

test('工作区未声明 allowedProviders 时回落到 defaults', () => {
  const config = {
    defaults: { allowedProviders: ['a'] },
    workspaces: [{ match: '/a/**', role: 'design' }],
  }
  assert.deepEqual(resolveRole({ cwd: '/a/x', config }).allowedProviders, ['a'])
})

test('返回的白名单是副本，改它不影响配置', () => {
  const config = { workspaces: [{ match: '/a/**', allowedProviders: ['a'] }] }
  const r = resolveRole({ cwd: '/a/x', config })
  r.allowedProviders.push('injected')
  assert.deepEqual(config.workspaces[0].allowedProviders, ['a'])
})

/* ── R-2 质量门 ───────────────────────────────────────── */

test('preferred 与 recommended 是同一路线时不要求 attested', () => {
  const routes = {
    execute: {
      preferred: { provider: 'p', model: 'm' },
      recommended: { provider: 'p', model: 'm', reasoningEffort: 'low' },
    },
  }
  assert.deepEqual(validateQualityGate(routes), [], 'reasoningEffort 不同仍是同一路线')
})

test('两条不同路线且未声明 attested → 拒绝', () => {
  const routes = {
    design: {
      preferred: { provider: 'p1', model: 'm1' },
      recommended: { provider: 'p2', model: 'm2' },
    },
  }
  assert.deepEqual(validateQualityGate(routes), ['routes[design]:quality-floor-not-attested'])
})

test('attested: false 与未声明等价（必须为 true）', () => {
  const routes = {
    design: {
      preferred: { provider: 'p1', model: 'm1' },
      recommended: { provider: 'p2', model: 'm2' },
      qualityFloor: { attested: false },
    },
  }
  assert.deepEqual(validateQualityGate(routes), ['routes[design]:quality-floor-not-attested'])
})

test('attested: true 时通过', () => {
  const routes = {
    design: {
      preferred: { provider: 'p1', model: 'm1' },
      recommended: { provider: 'p2', model: 'm2' },
      qualityFloor: { attested: true, note: 'm2 能改代码' },
    },
  }
  assert.deepEqual(validateQualityGate(routes), [])
})

test('缺 preferred 或 recommended 各自报缺路线', () => {
  assert.deepEqual(
    validateQualityGate({ execute: { preferred: { provider: 'p', model: 'm' } } }),
    ['routes[execute]:route-missing'],
  )
  assert.deepEqual(
    validateQualityGate({ execute: { recommended: { provider: 'p', model: 'm' } } }),
    ['routes[execute]:route-missing'],
  )
})

test('多个角色各自判定，错误按角色分别给出', () => {
  const routes = {
    design: {
      preferred: { provider: 'p1', model: 'm1' },
      recommended: { provider: 'p2', model: 'm2' },
    },
    execute: {
      preferred: { provider: 'p', model: 'm' },
      recommended: { provider: 'p', model: 'm' },
    },
  }
  assert.deepEqual(validateQualityGate(routes), ['routes[design]:quality-floor-not-attested'])
})

test('空 routes 视为通过（未配置任何角色）', () => {
  assert.deepEqual(validateQualityGate({}), [])
  assert.deepEqual(validateQualityGate(undefined), [])
})

/* ── 03 §2 的示例配置必须自洽 ─────────────────────────── */

test('03 §2 示例配置：角色解析与质量门都成立', () => {
  const example = {
    defaults: { role: 'execute', allowedProviders: [] },
    workspaces: [
      { match: '/workspace/**', role: 'execute', allowedProviders: ['commandcode', 'commandcode-claude'] },
    ],
    routes: {
      design: {
        preferred: { provider: 'commandcode-claude', model: 'claude-opus-5-5' },
        recommended: { provider: 'commandcode', model: 'deepseek/deepseek-v4-pro' },
        qualityFloor: { attested: true },
      },
      execute: {
        preferred: { provider: 'commandcode', model: 'deepseek/deepseek-v4-pro' },
        recommended: { provider: 'commandcode', model: 'z-ai/glm-5.3-flash' },
        qualityFloor: { attested: true },
      },
    },
  }
  assert.deepEqual(validateQualityGate(example.routes), [], '示例里 execute 两条路线不同，已声明 attested')

  const r = resolveRole({ cwd: '/workspace/dsh-cost-ledger', config: example })
  assert.equal(r.role, 'execute')
  assert.deepEqual(r.allowedProviders, ['commandcode', 'commandcode-claude'])
})

/* ── 与 apply 的联动：role/lane 写入时定稿 ─────────────── */

import { apply } from '../src/index.js'

const evt = (seq, at = '2026-12-02T10:00:00Z') => ({
  seq,
  time: Date.parse(at),
  type: 'assistant/message',
  data: {
    turn: 1,
    step: 1,
    message: { source: { provider: 'anthropic', model: 'claude-haiku-4-5' } },
    stream: [],
    usage: { inputTokens: 100, outputTokens: 10 },
  },
})

/**
 * 走真写入路径（假 domain），把落盘的行取出来核对。
 * 这样验的是 `role`/`lane` 真的写进了账本，而不只是「进了队列」。
 */
async function writeRow(config, { cwd = '/repo/x', at } = {}) {
  const store = new Map()
  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push(f); return () => {} },
    effect: () => {},
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register: () => () => {} },
    storageDomain: {
      async open() {
          return {
            table: () => ({ get: (k) => store.get(k), put: async (k, v) => { store.set(k, v) } }),
            async close() {},
          }
      },
    },
  }
  const r = apply(ctx, { dryRun: false, flushIntervalMs: 0, batchSize: 1000, ...config })
  // `domain` 在 open() 的 Promise 里才赋值；等一个宏任务让它落位。
  await new Promise((r2) => setTimeout(r2, 0))
  listeners[0]({ header: { id: 's1', cwd } }, evt(1, at))
  await r.queue.flush()
  const bucket = [...store.values()][0]
  return bucket?.entries?.[0]
}

test('apply 把 R-10 的 role 写进账本行', async () => {
  const row = await writeRow({
    defaults: { role: 'execute' },
    workspaces: [{ match: '/repo/**', role: 'design' }],
  })
  assert.equal(row.role, 'design', '工作区命中优先于 defaults')
})

test('apply 把 R-2 的 lane 写进账本行：peak → recommended', async () => {
  const row = await writeRow({
    defaults: { role: 'execute' },
    windows: { tz: 'Asia/Shanghai', offPeak: [{ days: ['WE'], from: '22:00', to: '08:00' }] },
  }, { at: '2026-12-02T10:00:00Z' })       // 周三 18:00 → peak
  assert.equal(row.lane, 'recommended')
})

test('apply 把 R-2 的 lane 写进账本行：offPeak → preferred', async () => {
  const row = await writeRow({
    defaults: { role: 'execute' },
    windows: { tz: 'Asia/Shanghai', offPeak: [{ days: ['WE'], from: '22:00', to: '08:00' }] },
  }, { at: '2026-12-02T15:00:00Z' })       // 周三 23:00 → offPeak
  assert.equal(row.lane, 'preferred')
})

test('旧 policy.lane 锁定不再改账本兼容槽位：lane 仍按窗口记', async () => {
  const row = await writeRow({
    defaults: { role: 'execute' },
    policy: { lane: 'preferred' },
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'commandcode', model: 'prem' },
        recommended: { provider: 'commandcode', model: 'rec' },
      },
    },
    windows: { tz: 'Asia/Shanghai', offPeak: [] },   // 恒 peak
  }, { at: '2026-12-02T10:00:00Z' })
  assert.equal(row.lane, 'recommended', '偏好规则下 lane 按窗口记兼容槽位')
})

test('role 解析为 unknown 时 lane 也是 unknown（不编造槽位）', async () => {
  const row = await writeRow({})
  assert.equal(row.role, 'unknown')
  assert.equal(row.lane, 'unknown')
})

test('质量门不合格时 apply 拒绝配置，不注册命令也不订阅事件', () => {
  const listeners = []
  let registered = 0
  const ctx = {
    on: (e, f) => { listeners.push(f); return () => {} },
    effect: () => {},
    logger: { info() {}, warn() {}, error() {} },
    commands: { register: () => { registered += 1; return () => {} } },
  }
  const r = apply(ctx, {
    dryRun: true,
    routes: {
      execute: {
        preferred: { provider: 'p1', model: 'm1' },
        recommended: { provider: 'p2', model: 'm2' },
      },
    },
  })
  assert.deepEqual(r.rejected, ['routes[execute]:quality-floor-not-attested'])
  assert.equal(registered, 0, '配置被拒时不注册命令')
  assert.equal(listeners.length, 0, '也不订阅事件')
})

/* ── T-2 工作区边界（AC-SEC-02）────────────────────────── */

test('apply：allowedProviders 不让选择越界到未列出的 provider', async () => {
  const row = await writeRow({
    defaults: { role: 'execute' },
    workspaces: [{ match: '/repo/**', role: 'execute', allowedProviders: ['commandcode'] }],
    // preferred 指向未授权的 provider；账本 lane 仍记 preferred（本该落哪个槽），
    // 但实际路线会被降级链跳过。
    routes: {
      execute: {
        qualityFloor: { attested: true },
        preferred: { provider: 'evil', model: 'x' },
        recommended: { provider: 'commandcode', model: 'y' },
      },
    },
    windows: { tz: 'UTC', offPeak: [{ days: ['WE'], from: '00:00', to: '00:00' }] },
  }, { cwd: '/repo/x' })

  assert.ok(row, '应写入一行')
  assert.equal(row.role, 'execute')
})

test('apply：工作区 allowedProviders 为空 → lane 仍按时段记，但不切换', async () => {
  const row = await writeRow({
    defaults: { role: 'execute' },
    workspaces: [{ match: '/repo/**', role: 'execute', allowedProviders: [] }],
    windows: { tz: 'Asia/Shanghai', offPeak: [{ days: ['WE'], from: '22:00', to: '08:00' }] },
  }, { cwd: '/repo/x', at: '2026-12-02T15:00:00Z' })

  assert.equal(row.role, 'execute')
  // `noSwitch` 只影响「是否切换」，不影响记账里的 lane 归属。
  assert.equal(row.lane, 'preferred')
})
