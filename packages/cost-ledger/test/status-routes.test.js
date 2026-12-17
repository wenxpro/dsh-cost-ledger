import test from 'node:test'
import assert from 'node:assert/strict'

import { buildPanelData } from '../src/plugin/commands.js'

const ROUTES = {
  design: {
    preferred: { provider: 'cc', model: 'claude-opus-5-5' },
    recommended: { provider: 'cc', model: 'deepseek/deepseek-v4-pro' },
  },
  execute: {
    preferred: { provider: 'cc', model: 'deepseek-v4.1-flash' },
    recommended: { provider: 'cc', model: 'deepseek-v4.1-flash' },
  },
}

const group = (data, id) => detailsOf(data).find((g) => g.id === id) ?? null
const detailsOf = (data) => data.details ?? []
const row = (data, groupId, key) => group(data, groupId)?.rows?.find((r) => r.key === key) ?? null
const groupText = (data, groupId) => (group(data, groupId)?.rows ?? []).map((r) => `${r.key}=${r.value}`).join('\n')

test('面板策略展示每个角色两个时段各走哪条（旧槽位配置编译为偏好规则）', () => {
  const data = buildPanelData({ routes: ROUTES })
  const value = row(data, 'strategy', '设计').value
  assert.match(value, /^自动 · 谷段 claude-opus-5-5 → deepseek\/deepseek-v4-pro/)
  assert.match(value, /峰段 deepseek\/deepseek-v4-pro → claude-opus-5-5/)
  assert.equal(data.strategy.window.key, 'peak', '默认窗口未配置按峰段')
  assert.equal(data.strategy.roles.length, 2)
})

test('未配置路线的角色明确标「未配置」', () => {
  const data = buildPanelData({ routes: { design: null } })
  assert.equal(row(data, 'strategy', '设计').value, '未配置')
})

test('没有 routes 时整段不出现，避免一堆无意义输出', () => {
  const data = buildPanelData({ routes: {} })
  assert.equal(group(data, 'strategy'), null)
  assert.equal(detailsOf(data).some((g) => g.id === 'strategy'), false)
})

test('只配了一条 preferred 时两个时段都用它（新规则顺序即偏好与降级）', () => {
  const data = buildPanelData({
    routes: { execute: { preferred: { provider: 'cc', model: 'm' }, recommended: null } },
  })
  const value = row(data, 'strategy', '执行').value
  assert.match(value, /^自动 · 谷段 m \/ 峰段 m \/ 默认 m$/)
})

test('roles 参数可强制显示指定角色', () => {
  const data = buildPanelData({ routes: ROUTES, roles: ['design'] })
  const keys = group(data, 'strategy').rows.map((r) => r.key)
  assert.deepEqual(keys, ['设计'])
  assert.equal(groupText(data, 'strategy').includes('执行'), false, '不在 roles 里的角色不该出现')
})

test('路线归在「策略」组里，排在账本组之前', () => {
  const data = buildPanelData({ routes: ROUTES, snapshots: [] })
  const ids = detailsOf(data).map((g) => g.id)
  assert.ok(ids.indexOf('strategy') >= 0, '应有策略组')
  assert.ok(ids.indexOf('strategy') < ids.indexOf('ledger'), '策略组排在账本组之前')
})

test('未提供 switchQuota 时不显示该行', () => {
  const data = buildPanelData({ routes: ROUTES })
  assert.doesNotMatch(groupText(data, 'ledger'), /切换额度/)
})

/* ── KPI-3 影子成本（AC-DATA-08）────────────────────────── */

test('正数才叫「省」', () => {
  const data = buildPanelData({
    ledger: {
      rows: 1, priced: 1, totalMicro: 150_000,
      savings: { byUnit: { usd: { actual: 150_000, shadow: 2_000_000, savingRatio: 0.925, rows: 1 } }, paired: 1, unpaired: 0 },
    },
  })
  assert.equal(row(data, 'ledger', '影子成本').value, '美元 省 92.5%（1 行可比）')
})

test('持平时明说持平，不显示 0%', () => {
  // 谷段实际就走在基准上 → 比率恒为 0。显示「0%」会被读成
  // 「一分钱没省」，而插件在这个时段其实正按配置正常工作。
  const data = buildPanelData({
    ledger: {
      rows: 1, priced: 1, totalMicro: 100,
      savings: { byUnit: { usd: { actual: 100, shadow: 100, savingRatio: 0, rows: 1 } }, paired: 1, unpaired: 0 },
    },
  })
  assert.equal(row(data, 'ledger', '影子成本').value, '美元 与基准持平（1 行可比）')
  assert.doesNotMatch(row(data, 'ledger', '影子成本').value, /0\.0%/)
})

test('负数说「比基准贵」，不显示负的节省率', () => {
  const data = buildPanelData({
    ledger: {
      rows: 1, priced: 1, totalMicro: 300,
      savings: { byUnit: { usd: { actual: 300, shadow: 100, savingRatio: -2, rows: 1 } }, paired: 1, unpaired: 0 },
    },
  })
  assert.equal(row(data, 'ledger', '影子成本').value, '美元 比基准贵 200%（1 行可比）')
  assert.doesNotMatch(row(data, 'ledger', '影子成本').value, /-200%|-2\.0%/)
})

test('没有可配对行时明确说「无对比数据」，不显示 0%', () => {
  const data = buildPanelData({
    ledger: { rows: 5, priced: 5, totalMicro: 100, savings: { byUnit: {}, paired: 0, unpaired: 3 } },
  })
  assert.equal(row(data, 'ledger', '影子成本').value, '无对比数据')
})

test('比率算不出（影子为 0）时显示破折号', () => {
  const data = buildPanelData({
    ledger: {
      rows: 1, priced: 1, totalMicro: 100,
      savings: { byUnit: { usd: { actual: 100, shadow: 0, savingRatio: null, rows: 1 } }, paired: 1, unpaired: 0 },
    },
  })
  assert.equal(row(data, 'ledger', '影子成本').value, '美元 —（1 行可比）')
})

test('多单位分别显示', () => {
  const data = buildPanelData({
    ledger: {
      rows: 2, priced: 2, totalMicro: 200,
      savings: {
        byUnit: {
          usd: { actual: 80, shadow: 100, savingRatio: 0.2, rows: 1 },
          'credits:cc': { actual: 50, shadow: 100, savingRatio: 0.5, rows: 1 },
        },
        paired: 2, unpaired: 0,
      },
    },
  })
  assert.equal(row(data, 'ledger', '影子成本').value, '美元 省 20.0%，credits:cc 省 50.0%（2 行可比）')
})

test('未提供 savings 时不显示该行', () => {
  const data = buildPanelData({ ledger: { rows: 1, priced: 1, totalMicro: 100 } })
  assert.equal(row(data, 'ledger', '影子成本'), null)
  assert.doesNotMatch(groupText(data, 'ledger'), /影子成本/)
})
