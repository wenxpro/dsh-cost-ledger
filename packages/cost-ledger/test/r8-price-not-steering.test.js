/**
 * R-8 不变量：价格不是方向盘（AC-FUNC-09）。
 *
 * 判据：构造「另一条更便宜」的快照 → 路线、槽位、池状态都不变。
 *
 * 为什么这条要单独测：价格是最容易"顺手拿来做选择"的信号，而一旦
 * 引入它，用户看到的路线就不再由他写的 `routes`/`policy` 决定，
 * 而是由价目表的变化决定——配置失去可解释性（ADR-0007）。
 *
 * 这里不检查"代码里没写价格比较"，而是**用行为证明**：
 * 把价格扭曲到极致（推荐路线贵 100 倍），选择必须一模一样。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectRoute } from '../src/domain/route.js'
import { adjustLane } from '../src/domain/pool.js'
import { enrichWithPricing } from '../src/index.js'

const ROUTES = {
  execute: {
    qualityFloor: { attested: true },
    preferred: { provider: 'commandcode', model: 'tencent/hy4-flash' },
    recommended: { provider: 'commandcode', model: 'z-ai/glm-5.3-flash' },
  },
}

/**
 * 构造一份快照，可指定两条路线的相对价格。
 *
 * 形状照 `pricing.test.js` 的真实用法：`when.model` 是**数组**，
 * 单价在 `rates.tokens` 里（单位 USD / 1M tokens）。
 */
function snapshot({ hy4, glm }) {
  return {
    id: 'v1',
    accountId: 'commandcode',
    provider: 'commandcode',
    source: 'test',
    unit: 'per-token',
    // 必须有 `fetchedAt` 且早于事件时间，否则 `selectSnapshot()` 判
    // `no-snapshot-before-event`——快照的语义是「这个时刻之前生效的那一版」。
    fetchedAt: '2026-01-01T00:00:00.000Z',
    rules: [
      { id: 'r-hy4', when: { model: ['tencent/hy4-flash'] }, rates: { tokens: { input: hy4, output: hy4 } } },
      { id: 'r-glm', when: { model: ['z-ai/glm-5.3-flash'] }, rates: { tokens: { input: glm, output: glm } } },
    ],
  }
}

/** 一次完整决策：时段固定，只改快照。 */
function decide(snap, window = 'offPeak') {
  const r = selectRoute({
    role: 'execute',
    window,
    routes: ROUTES,
    policy: { enabled: true, lane: 'auto' },
    accounts: [],
    current: { provider: 'commandcode', model: 'other/model' },
  })
  const row = {
    sessionId: 's1', seq: 1, ts: '2026-12-04T00:00:00.000Z',
    provider: r.route.provider, model: r.route.model,
    usage: { tokens: { input: 1000, output: 1000 } },
  }
  return { decision: r, priced: enrichWithPricing(row, [snap], () => {}, ROUTES) }
}

test('R-8：preferred 便宜时选 preferred', () => {
  const { decision, priced } = decide(snapshot({ hy4: 1, glm: 10 }))
  assert.equal(decision.lane, 'preferred')
  assert.equal(decision.route.model, 'tencent/hy4-flash')
  assert.ok(priced.cost != null, '应当计出成本')
  assert.ok(priced.cost.micro > 0)
})

test('R-8：把 recommended 改便宜 100 倍，路线与槽位一动不动', () => {
  const cheapHy4 = decide(snapshot({ hy4: 1, glm: 10 }))     // preferred 便宜
  const cheapGlm = decide(snapshot({ hy4: 100, glm: 0.01 })) // recommended 便宜得多

  assert.equal(cheapGlm.decision.lane, cheapHy4.decision.lane, '槽位不得因价格改变')
  assert.equal(
    cheapGlm.decision.route.model,
    cheapHy4.decision.route.model,
    '路线不得因价格改变——这正是 ADR-0007 的核心',
  )
  assert.equal(cheapGlm.decision.reason, cheapHy4.decision.reason, '选择理由也不该变')

  // 反证：价格确实作用在**记账**上，否则这个测试是假通过。
  // 两次都选了 preferred(hy4)，但它的单价从 1 涨到 100，
  // 所以第二笔成本必须明显更高——价格生效，只是不参与选择。
  assert.ok(cheapGlm.priced.cost != null, '应当计出成本')
  assert.ok(
    cheapGlm.priced.cost.micro > cheapHy4.priced.cost.micro * 10,
    '价格必须影响记账金额，否则测的不是「价格不参与选择」',
  )
})

test('R-8：peak 时选 recommended，同样不受价格影响', () => {
  const cheap = decide(snapshot({ hy4: 0.01, glm: 100 }), 'peak')
  assert.equal(cheap.decision.lane, 'recommended', 'peak 的槽位由 R-1 决定，与价格无关')
  assert.equal(cheap.decision.route.model, 'z-ai/glm-5.3-flash')
})

test('R-8：creditValue 不参与槽位调整', () => {
  // `adjustLane()` 的签名里根本没有价格/余额参数——这条约束由**类型**保证，
  // 不是靠约定。这里用行为复核：传入带 creditValue 的池不改变结论。
  const withCredit = { lane0: 'preferred', preferredPool: 'active', recommendedPool: 'active', creditValue: 999 }
  const without = { lane0: 'preferred', preferredPool: 'active', recommendedPool: 'active' }
  assert.equal(adjustLane(withCredit), adjustLane(without))
})

test('R-8：计价失败（无单价）也不改变选择', () => {
  // 空快照 → 所有行 cost = null。选择仍然必须一致。
  const r = selectRoute({
    role: 'execute',
    window: 'offPeak',
    routes: ROUTES,
    policy: { enabled: true, lane: 'auto' },
    accounts: [],
    current: { provider: 'commandcode', model: 'other/model' },
  })
  assert.equal(r.lane, 'preferred')
  assert.equal(r.route.model, 'tencent/hy4-flash')

  const row = {
    sessionId: 's1', seq: 1, ts: '2026-12-04T00:00:00.000Z',
    provider: r.route.provider, model: r.route.model,
    usage: { tokens: { input: 1000, output: 1000 } },
  }
  const priced = enrichWithPricing(row, [], () => {}, ROUTES)
  // `enrichWithPricing` 的契约是「算不出就原样返回行」，由 `toLedgerEntry()`
  // 把缺失的 `cost` 落成 `null`（见 write.js）。这里断言的是「没有编造金额」。
  assert.ok(priced.cost == null, '无价时不写任何金额')
  assert.equal(r.route.model, 'tencent/hy4-flash', '计价缺失不该反向影响选择')
})
