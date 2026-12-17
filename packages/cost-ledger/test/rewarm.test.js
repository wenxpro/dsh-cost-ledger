/**
 * 重灌代价与切换经济性（ledger/rewarm.js）。
 *
 * 数字取自真机账本 `session-<redacted>` 的 seq 54 → 72 这次切换，
 * 方便对照 10-evidence 里记录的实测值。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  priceTokens, reWarmCostOf, switchEconomics, reWarmReport, DEFAULT_SWITCH_HORIZON,
} from '../src/ledger/rewarm.js'

/** 宿主默认 deepseek-flash 的生效单价（USD / 1M tokens）。 */
const DEEPSEEK = { tokens: { input: 0.3, output: 1.2, cacheRead: 0.006 } }
/** 谷段 preferred tencent/hy4-flash 的生效单价。 */
const HY4 = { tokens: { input: 0.07, output: 0.281, cacheRead: 0.003 } }

/** seq 54：切换前最后一个请求的用量。 */
const SEQ54 = { input: 1282, output: 1346, cacheRead: 25344 }

const near = (got, want, eps = 0.01) =>
  assert.ok(Math.abs(got - want) <= eps, `期望 ≈${want}，实际 ${got}`)


test('priceTokens：口径与账本一致（micro = Σ tokens × rate）', () => {
  // 账本里 seq 54 的 cost.micro 是 2152。
  near(priceTokens(SEQ54, DEEPSEEK), 2151.864)
  // 舍入到 micro 后与账本一致。
  assert.equal(Math.round(priceTokens(SEQ54, DEEPSEEK)), 2152)
})

test('priceTokens：用量为 0 的键不要求单价', () => {
  // effective 只记录「参与结算的键」，没量的键缺席是正常的。
  near(priceTokens({ input: 100, output: 0 }, { tokens: { input: 0.5 } }), 50)
})

test('priceTokens：有量没价返回 null，不按 0 计', () => {
  // 回归：曾按**单价键**遍历，导致「有 token 量、但 effective 里没这个键」
  // 被静默漏掉。真机上 seq 72 那行 cacheRead=0，它的 effective 因此没有
  // cacheRead 单价，用它给切换前的 25,344 个 cacheRead token 计价会少算。
  assert.equal(priceTokens(SEQ54, { tokens: { input: 0.07, output: 0.281 } }), null)
})

test('priceTokens：imageOutput 无法拆分时返回 null', () => {
  // 图片输出是 output 的替代，用量里没有拆分比例——不猜。
  assert.equal(
    priceTokens({ input: 10, output: 10 }, { tokens: { input: 0.5, output: 1, imageOutput: 2 } }),
    null,
  )
})

test('priceTokens：缺 tokens 段返回 null', () => {
  assert.equal(priceTokens(SEQ54, null), null)
  assert.equal(priceTokens(SEQ54, {}), null)
})


test('reWarmCostOf：减项是**当前**路线的 cacheRead，不是目标的', () => {
  // 25344 × (0.07 − 0.006) = 1622.016
  near(reWarmCostOf(SEQ54, HY4, DEEPSEEK), 1622.016)
  // 写成减**目标**的 cacheRead 会得到 1698.048——高估 4.7%。
  assert.ok(
    Math.abs(reWarmCostOf(SEQ54, HY4, DEEPSEEK) - 25344 * (0.07 - 0.003)) > 70,
    '必须减当前路线的 cacheRead 价',
  )
})

test('reWarmCostOf：没有缓存可打碎时为 0', () => {
  assert.equal(reWarmCostOf({ input: 100, cacheRead: 0 }, HY4, DEEPSEEK), 0)
  assert.equal(reWarmCostOf({}, HY4, DEEPSEEK), 0)
})

test('reWarmCostOf：当前路线不缓存时为 0，不是 null', () => {
  // 当前路线没有 cacheRead 单价 = 它压根不缓存，「不打碎缓存」这个反事实
  // 不成立，没有可省的重灌。
  assert.equal(reWarmCostOf(SEQ54, HY4, { tokens: { input: 0.3, output: 1.2 } }), 0)
})

test('reWarmCostOf：目标缺 input 单价返回 null', () => {
  assert.equal(reWarmCostOf(SEQ54, { tokens: { output: 0.281 } }, DEEPSEEK), null)
})

test('reWarmCostOf：异常价表不编造负代价', () => {
  // input 比 cacheRead 还便宜时，重灌「代价」会是负数——不编造。
  assert.equal(
    reWarmCostOf(SEQ54, { tokens: { input: 0.001, cacheRead: 0.003 } }, DEEPSEEK),
    0,
  )
})


test('switchEconomics：划算就切，并给出回本周期', () => {
  const r = switchEconomics({
    tokens: SEQ54, currentEffective: DEEPSEEK, targetEffective: HY4, horizon: 4,
  })
  assert.equal(r.ok, true)
  near(r.reWarmCost, 1622.016)
  near(r.savingPerRequest, 1607.866)
  near(r.expectedSaving, 1607.866 * 4)
  assert.equal(r.worthIt, true)
  near(r.breakEvenRequests, 1622.016 / 1607.866, 0.001)
})

test('switchEconomics：horizon 缺省走 P-20 默认值', () => {
  const r = switchEconomics({
    tokens: SEQ54, currentEffective: DEEPSEEK, targetEffective: HY4,
  })
  assert.equal(r.horizon, DEFAULT_SWITCH_HORIZON)
})

test('switchEconomics：回收窗口太短就不切', () => {
  // 只剩 1 个请求：省 1607.87 < 重灌 1622.02，划不来。
  const r = switchEconomics({
    tokens: SEQ54, currentEffective: DEEPSEEK, targetEffective: HY4, horizon: 1,
  })
  assert.equal(r.worthIt, false)
  assert.ok(r.breakEvenRequests > 1, '回本需要超过 1 个请求')
})

test('switchEconomics：打平时偏保守，不切', () => {
  const r = switchEconomics({
    tokens: SEQ54,
    currentEffective: DEEPSEEK,
    // 目标单价被调成恰好打平
    targetEffective: DEEPSEEK,
    horizon: 4,
  })
  // 重灌 25344 × (0.3 − 0.006) = 7451.136，节省 0 → 0 > 7451.136 为假
  assert.equal(r.worthIt, false)
  assert.equal(r.savingPerRequest, 0)
  assert.equal(r.breakEvenRequests, null, '节省为 0 时回本周期无意义')
})

test('switchEconomics：切过去更贵时 worthIt 为假且回本为 null', () => {
  const r = switchEconomics({
    tokens: SEQ54, currentEffective: HY4, targetEffective: DEEPSEEK, horizon: 4,
  })
  assert.ok(r.savingPerRequest < 0, '切到更贵的路线节省为负')
  assert.equal(r.worthIt, false)
  assert.equal(r.breakEvenRequests, null)
})

test('switchEconomics：算不出时 ok:false，不编造结论', () => {
  const r = switchEconomics({
    tokens: SEQ54, currentEffective: DEEPSEEK,
    targetEffective: { tokens: { output: 0.281 } }, horizon: 4,
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'REWARM_UNPRICED')
})

test('switchEconomics：horizon 非法时退回默认值', () => {
  for (const horizon of [0, -1, NaN, null, 'abc']) {
    const r = switchEconomics({
      tokens: SEQ54, currentEffective: DEEPSEEK, targetEffective: HY4, horizon,
    })
    assert.equal(r.horizon, DEFAULT_SWITCH_HORIZON, `horizon=${String(horizon)}`)
  }
})


/** 构造账本行。 */
const row = (sessionId, seq, route, tokens, effective) => ({
  sessionId, seq, ts: `2026-12-13T10:${String(seq % 60).padStart(2, '0')}:00.000Z`,
  route, usage: { tokens }, pricing: { effective }, cost: { unit: 'usd', micro: 0 },
})

const DS = { provider: 'deepseek-account', model: 'deepseek-flash' }
const HY = { provider: 'commandcode', model: 'tencent/hy4-flash' }

test('reWarmReport：只认路线变化点，同路线连续行不计', () => {
  const rows = [
    row('s1', 1, DS, { input: 100, cacheRead: 1000 }, DEEPSEEK),
    row('s1', 2, DS, { input: 100, cacheRead: 2000 }, DEEPSEEK),
    row('s1', 3, HY, { input: 2000 }, HY4),
    row('s1', 4, HY, { input: 100, cacheRead: 2000 }, HY4),
  ]
  const r = reWarmReport(rows)
  assert.equal(r.switches, 1)
  // 用切换前一行（seq 2）的 cacheRead=2000：2000 × (0.07 − 0.006) = 128
  near(r.reWarmMicro, 128)
  assert.equal(r.unattributed, 0)
})

test('reWarmReport：分会话统计，不跨会话串', () => {
  const rows = [
    row('s1', 1, DS, { input: 100, cacheRead: 1000 }, DEEPSEEK),
    row('s1', 2, HY, { input: 1000 }, HY4),
    // s2 的第一行不能拿 s1 的最后一行当「切换前」
    row('s2', 1, DS, { input: 100, cacheRead: 500 }, DEEPSEEK),
    row('s2', 2, HY, { input: 500 }, HY4),
  ]
  const r = reWarmReport(rows)
  assert.equal(r.switches, 2)
  // 1000×0.064 + 500×0.064 = 96
  near(r.reWarmMicro, 96)
})

test('reWarmReport：isPluginSwitch 排除宿主造成的切换', () => {
  const rows = [
    row('s1', 1, DS, { input: 100, cacheRead: 1000 }, DEEPSEEK),
    row('s1', 2, HY, { input: 1000 }, HY4),
    row('s1', 3, HY, { input: 100, cacheRead: 3000 }, HY4),
    row('s1', 4, DS, { input: 3000 }, DEEPSEEK),
  ]
  // 只认第一次切换（1→2），第二次（3→4）算宿主的
  const r = reWarmReport(rows, { isPluginSwitch: (prev, next) => next.seq === 2 })
  assert.equal(r.switches, 1)
  assert.equal(r.unattributed, 1)
  near(r.reWarmMicro, 64)
})

test('reWarmReport：seq 不连续也能正确排序', () => {
  // 真机上 62 行跨 seq 23..1316。
  const rows = [
    row('s1', 1316, HY, { input: 100 }, HY4),
    row('s1', 23, DS, { input: 100, cacheRead: 4000 }, DEEPSEEK),
    row('s1', 72, HY, { input: 4000 }, HY4),
  ]
  const r = reWarmReport(rows)
  assert.equal(r.switches, 1)
  near(r.reWarmMicro, 4000 * 0.064)
})

test('reWarmReport：算不出重灌代价的切换计入 unpriced', () => {
  const rows = [
    row('s1', 1, DS, { input: 100, cacheRead: 1000 }, DEEPSEEK),
    // 切换后那行缺 input 单价
    row('s1', 2, HY, { input: 1000 }, { tokens: { output: 0.281 } }),
  ]
  const r = reWarmReport(rows)
  assert.equal(r.switches, 0)
  assert.equal(r.unpriced, 1)
  assert.equal(r.reWarmMicro, 0)
})

test('reWarmReport：空输入与缺 sessionId 的行', () => {
  assert.deepEqual(
    reWarmReport([]),
    { reWarmMicro: 0, switches: 0, unattributed: 0, unpriced: 0, duplicateSeq: 0 },
  )
  const r = reWarmReport([
    row('', 1, DS, { input: 100, cacheRead: 1000 }, DEEPSEEK),
    row('', 2, HY, { input: 1000 }, HY4),
  ])
  assert.equal(r.switches, 0, '缺 sessionId 的行无法归因，不参与')
})

test('reWarmReport：内存行没有 route 字段时也能识别路线变化', () => {
  // dryRun / domain 没开时走内存退路，那里的行只有 provider/model，没有 route。
  // 只认 route 的话所有路线变化都被跳过，switches 恒为 0——
  // 与「算不出」不可区分，报表会静默说谎。
  const rows = [
    {
      sessionId: 's1', seq: 1, provider: 'p', model: 'a',
      usage: { tokens: { input: 100, cacheRead: 1000 } },
      pricing: { effective: { tokens: { input: 1.0, cacheRead: 0.1 } } },
    },
    {
      sessionId: 's1', seq: 2, provider: 'p', model: 'b',
      usage: { tokens: { input: 1000 } },
      pricing: { effective: { tokens: { input: 0.5, cacheRead: 0.05 } } },
    },
  ]
  const r = reWarmReport(rows)
  assert.equal(r.switches, 1, '内存行也要能识别路线变化')
  // 1000 × (0.5 − 0.1) = 400
  near(r.reWarmMicro, 400)
})

test('reWarmReport：同 (sessionId, seq) 重复只认第一条', () => {
  // backfill/重放或分桶重写会留下重复行；不去重会把它们当成路线变化，
  // 计入一笔幻影重灌。
  //
  // 形状刻意设计成「去重与否结果不同」：
  //   不去重 → [DS(1), HY(1), DS(2)]：两次路线变化（DS->HY、HY->DS）
  //   去重   → [DS(1), DS(2)]        ：同路线，零次
  // 若用 [DS(1), HY(1), HY(2)]，两种情况都是 1 次 64 micro，测不出差别。
  const rows = [
    row('s1', 1, DS, { input: 100, cacheRead: 1000 }, DEEPSEEK),
    row('s1', 1, HY, { input: 1000 }, HY4),
    row('s1', 2, DS, { input: 100, cacheRead: 500 }, DEEPSEEK),
  ]
  const r = reWarmReport(rows)
  assert.equal(r.duplicateSeq, 1)
  assert.equal(r.switches, 0, '去重后 seq1 与 seq2 同路线，无切换')
  assert.equal(r.reWarmMicro, 0)
})


/* 变异测试 M4 缺口：打平点必须被守住。
 *
 * 原先那个名为「打平时偏保守，不切」的用例传的是 currentEffective ===
 * targetEffective：expectedSaving=0、reWarmCost=7451，「0 > 7451」与
 * 「0 >= 7451」同为 false——根本没踩到打平点。变异测试证实：把判据 >
 * 改成 >= 后全套 23 项仍然通过。下面这个用例让 expectedSaving 恰好等于
 * reWarmCost。 */
test('switchEconomics：expectedSaving 恰好等于 reWarmCost 时不切（守住 > 与 >= 的差别）', () => {
  // tokens {input:1000, cacheRead:2000}
  //   reWarmCost       = 2000 * (0.2 - 0.1)        = 200
  //   当前价 = 1000*0.5 + 2000*0.1                 = 700
  //   目标价 = 1000*0.2 + 2000*0.05                = 300
  //   savingPerRequest = 400；horizon 0.5 -> expectedSaving = 200 === reWarmCost
  const r = switchEconomics({
    tokens: { input: 1000, output: 0, cacheRead: 2000 },
    currentEffective: { tokens: { input: 0.5, cacheRead: 0.1 } },
    targetEffective: { tokens: { input: 0.2, cacheRead: 0.05 } },
    horizon: 0.5,
  })
  assert.equal(r.ok, true)
  near(r.reWarmCost, 200)
  near(r.expectedSaving, 200)
  assert.equal(r.expectedSaving, r.reWarmCost, '这必须是精确打平，否则测不到 > 与 >= 的差别')
  assert.equal(r.worthIt, false, '相等时偏保守：不切')
})


/* 用量守卫：三类输入必须拒绝，而不是静默出错。 */

test('守卫：NaN 用量返回 ok:false，不是 NaN 经济性', () => {
  // typeof NaN === 'number' 会绕过朴素类型检查，旧实现因此返回
  // {ok:true, savingPerRequest:NaN}——「算不出」被报成「算过了，不划算」。
  const r = switchEconomics({
    tokens: { input: NaN, cacheRead: 1000 },
    currentEffective: DEEPSEEK, targetEffective: HY4,
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'NO_USABLE_TOKENS')
})

test('守卫：Infinity 用量返回 null', () => {
  assert.equal(priceTokens({ input: Infinity }, DEEPSEEK), null)
  assert.equal(reWarmCostOf({ cacheRead: Infinity }, HY4, DEEPSEEK), null)
})

test('守卫：字符串 cacheRead 不得让重灌代价静默为 0', () => {
  // 旧实现 typeof '25344' !== 'number' 走「无缓存」分支返回 0，
  // 闸门会以为切换免费而直接放行——这正是整次改动要防的错数。
  assert.equal(reWarmCostOf({ cacheRead: '25344' }, HY4, DEEPSEEK), null)
  assert.equal(priceTokens({ cacheRead: '25344' }, DEEPSEEK), null)
})

test('守卫：负数用量返回 null，不静默抵减', () => {
  // 负数会让 reWarmMicro 被抵减，报表少报重灌量且不留痕。
  assert.equal(priceTokens({ input: -1000 }, DEEPSEEK), null)
  assert.equal(reWarmCostOf({ cacheRead: -100 }, HY4, DEEPSEEK), null)
})

test('守卫：tokens 缺失返回 ok:false，不是「不划算」', () => {
  for (const tokens of [undefined, null, 'x', 42]) {
    const r = switchEconomics({
      tokens, currentEffective: DEEPSEEK, targetEffective: HY4,
    })
    assert.equal(r.ok, false, 'tokens=' + String(tokens))
    assert.equal(r.code, 'NO_USABLE_TOKENS')
  }
})

test('守卫：目标路线有 cacheWrite 价时取较大值（保守）', () => {
  // 官方价表里 commandcode 有 26 个、opencode-go 有 9 个模型 cacheWrite > 0。
  // 重新计费的 token 可能按 cacheWrite 计；取 input 与 cacheWrite 的较大值，
  // 宁可高估重灌（少切），不可低估（错切）。
  const withWrite = { tokens: { input: 0.07, output: 0.281, cacheRead: 0.003, cacheWrite: 0.125 } }
  // 25344 * (max(0.07, 0.125) - 0.006) = 25344 * 0.119
  near(reWarmCostOf(SEQ54, withWrite, DEEPSEEK), 25344 * 0.119)
  // 目标没有 cacheWrite 价时退回 input 价，行为不变。
  near(reWarmCostOf(SEQ54, HY4, DEEPSEEK), 1622.016)
})
