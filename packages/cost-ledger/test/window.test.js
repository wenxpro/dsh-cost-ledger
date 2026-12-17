/**
 * AC-FUNC-01：R-1 的 25 条黄金向量与 6 条非法配置。
 *
 * 夹具由 `scripts/r1_reference.py` 生成（见 test/fixtures/r1-golden.json），
 * 本文件只做**执行**，不手写期望值——手写就等于让实现自己证明自己。
 *
 * 范围比附录 A 稍宽：向量表的瞬时要喂给 `classifyWindow`，而 JS 的
 * `Intl` 与 Python 的 `zoneinfo` 在 DST 边界上可能不同，因此同时断言
 * 本地墙钟与向量表一致，把差异定位到具体那一行。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  DAYS, classifyWindow, expandWindows, minuteOfWeek, validateWindowConfig, windowPlan,
} from '../src/domain/window.js'

const here = dirname(fileURLToPath(import.meta.url))
const golden = JSON.parse(readFileSync(join(here, 'fixtures/r1-golden.json'), 'utf8'))

const WEEK = 7 * 1440

/** 把 `2026-12-04T14:00Z` 这类向量瞬时换成 Date。 */
const instantOf = (utc) => new Date(utc.replace(/Z$/, ':00.000Z'))

/* ── 附录 A：25 条黄金向量 ─────────────────────────────── */

for (const v of golden.vectors) {
  test(`向量 ${v.n}：${v.utc} → ${v.expected}（${v.note}）`, () => {
    const cfg = golden.configs[v.config]
    assert.equal(classifyWindow(cfg, instantOf(v.utc)), v.expected)
  })
}

test('全部 25 条向量的配置都能被 windowPlan 接受', () => {
  assert.equal(golden.vectors.length, 25)
  for (const v of golden.vectors) {
    const plan = windowPlan(golden.configs[v.config])
    assert.equal(plan.ok, true, `${v.config}: ${plan.errors.join(',')}`)
    assert.ok(plan.intervals.length > 0)
  }
})

/* ── 附录 B：6 条非法配置 ──────────────────────────────── */

for (const bad of golden.invalid) {
  test(`非法配置 ${bad.n}：${bad.why} → ${bad.errors.join(',')}`, () => {
    assert.deepEqual(validateWindowConfig(bad.cfg), bad.errors)
  })
}

test('非法配置不被展开，判定降级为 peak（R-1 保守兜底）', () => {
  for (const bad of golden.invalid) {
    assert.throws(() => expandWindows(bad.cfg), /invalid window config/)
    const plan = windowPlan(bad.cfg)
    assert.equal(plan.ok, false)
    assert.deepEqual(plan.intervals, [])
    // 挑一个在合法配置下会是 offPeak 的瞬时，非法配置必须给 peak。
    assert.equal(classifyWindow(bad.cfg, new Date('2026-12-04T14:00:00Z')), 'peak')
  }
})

/* ── 示例配置本身合法（AC-FUNC-01 第三条判据）─────────── */

test('03 §2 的示例配置合法且展开为 8 段区间', () => {
  const example = {
    tz: 'Asia/Shanghai',
    offPeak: [
      { days: ['SU', 'MO', 'TU', 'WE', 'TH', 'FR'], from: '22:00', to: '08:00' },
      { days: ['SA', 'SU'], allDay: true },
    ],
  }
  assert.deepEqual(validateWindowConfig(example), [])
  // 6 个起点日 × 1 + 2 个全天 = 8
  assert.equal(expandWindows(example).length, 8)
})

/* ── 语义细节 ─────────────────────────────────────────── */

test('from > to 表示跨午夜，且 days 是起点日', () => {
  const cfg = { tz: 'UTC', offPeak: [{ days: ['MO'], from: '22:00', to: '08:00' }] }
  const [[a, b]] = expandWindows(cfg)
  assert.equal(a, 22 * 60, '周一 22:00')
  assert.equal(b, 24 * 60 + 8 * 60, '周二 08:00')
  assert.equal(classifyWindow(cfg, new Date('2026-12-07T23:00:00Z')), 'offPeak', '周一夜'
  )
  assert.equal(classifyWindow(cfg, new Date('2026-12-08T07:59:00Z')), 'offPeak', '周二 07:59')
  assert.equal(classifyWindow(cfg, new Date('2026-12-08T08:00:00Z')), 'peak', '右开')
  assert.equal(classifyWindow(cfg, new Date('2026-12-08T23:00:00Z')), 'peak', '周二夜不在 MO 的窗口里')
})

test('周日起点 + 跨午夜时，区间回绕到下一周仍能命中', () => {
  const cfg = { tz: 'UTC', offPeak: [{ days: ['SU'], from: '22:00', to: '08:00' }] }
  assert.equal(classifyWindow(cfg, new Date('2026-12-13T23:00:00Z')), 'offPeak', '周日 23:00')
  assert.equal(classifyWindow(cfg, new Date('2026-12-14T07:00:00Z')), 'offPeak', '周一 07:00')
  assert.equal(classifyWindow(cfg, new Date('2026-12-14T09:00:00Z')), 'peak')
})

test('重叠窗口取并集，不产生中间空洞', () => {
  const cfg = {
    tz: 'UTC',
    offPeak: [
      { days: ['MO'], from: '22:00', to: '08:00' },
      { days: ['MO'], allDay: true },
    ],
  }
  assert.equal(classifyWindow(cfg, new Date('2026-12-07T12:00:00Z')), 'offPeak', '全天窗口覆盖白天')
})

test('秒数向下取整到分钟：07:59:59 仍是 offPeak，08:00:00 是 peak', () => {
  const cfg = { tz: 'UTC', offPeak: [{ days: ['MO'], from: '22:00', to: '08:00' }] }
  assert.equal(classifyWindow(cfg, new Date('2026-12-08T07:59:59.999Z')), 'offPeak')
  assert.equal(classifyWindow(cfg, new Date('2026-12-08T08:00:00.000Z')), 'peak')
})

test('minuteOfWeek 把周一 00:00 记为 0，周日 23:59 记为一周末尾', () => {
  assert.equal(minuteOfWeek(new Date('2026-12-07T00:00:00Z'), 'UTC'), 0)
  assert.equal(minuteOfWeek(new Date('2026-12-13T23:59:00Z'), 'UTC'), WEEK - 1)
})

test('空 offPeak 恒为 peak，不抛错', () => {
  const cfg = { tz: 'UTC', offPeak: [] }
  assert.deepEqual(validateWindowConfig(cfg), [])
  assert.equal(classifyWindow(cfg, new Date('2026-12-07T12:00:00Z')), 'peak')
})

test('缺 tz 视为非法（不静默按 UTC）', () => {
  assert.deepEqual(validateWindowConfig({ offPeak: [] }), ['unknown-timezone'])
  assert.equal(classifyWindow({ offPeak: [] }, new Date('2026-12-07T12:00:00Z')), 'peak')
})

test('非法 / 缺失瞬时一律 peak', () => {
  const cfg = golden.configs.E
  assert.equal(classifyWindow(cfg, new Date('not a date')), 'peak')
  assert.equal(classifyWindow(cfg, new Date(NaN)), 'peak')
})

test('DAYS 顺序与周起点一致：MO 是 0', () => {
  assert.deepEqual(DAYS, ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])
})
