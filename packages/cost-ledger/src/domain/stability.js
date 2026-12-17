/**
 * KPI-4 切换稳定性统计（AC-OPS-01）。
 *
 * 判据：失败率 `< 1%`。这里只有**观测**，没有切换次数上限——曾有的 P-03
 * 已移除，理由见 `switch.js` 文件头。
 *
 * 数据来源只能是审计——`switch` 条目记成功切换，`route-switch-failed`
 * 记失败。不另存计数器：审计已经是唯一事实源，再存一份就有两个真相
 * （同 `switch.js` 的理由）。
 *
 * **失败率的分母**是「切换尝试」= 成功 + 失败，不是「所有回合」。
 * 用回合数当分母会把「一轮都没切」的会话算成 0% 失败，看起来更好看，
 * 但那样这个指标就失去意义了。
 */

import { localDateOf } from '../domain/switch.js'

/** 审计里表示「切换失败」的 kind。 */
const FAILURE_KINDS = new Set(['route-switch-failed', 'switch-failed'])

/**
 * 统计某段时间内的切换稳定性。
 *
 * @param {object[]} entries 审计条目
 * @param {object} [opts]
 * @param {string} [opts.timeZone] 本地日按这个时区算（不是 UTC 截断）
 * @param {string} [opts.localDate] 只统计这一天；不传则统计全部
 * @returns {{
 *   attempts: number, succeeded: number, failed: number,
 *   failureRate: number|null,
 *   bySession: Record<string, {attempts: number, succeeded: number, failed: number}>,
 *   worstSession: {sessionId: string, attempts: number} | null,
 * }}
 */
export function switchStability(entries, opts = {}) {
  const { timeZone = 'UTC', localDate } = opts
  const list = Array.isArray(entries) ? entries : []

  let succeeded = 0
  let failed = 0
  const bySession = {}
  const bucketOf = (sessionId) => {
    if (bySession[sessionId] == null) bySession[sessionId] = { attempts: 0, succeeded: 0, failed: 0 }
    return bySession[sessionId]
  }

  for (const e of list) {
    if (e == null || typeof e !== 'object') continue
    const isSwitch = e.kind === 'switch'
    const isFailure = FAILURE_KINDS.has(e.kind)
    if (!isSwitch && !isFailure) continue

    // 按本地日过滤用配置时区，不用 UTC 截断。
    if (localDate != null && localDateOf(e.at, timeZone) !== localDate) continue

    // 用户手动切换不计入自动切换的稳定性指标（只算 actor: system）。
    if (e.actor !== 'system') continue

    const sessionId = String(e.sessionId ?? '')
    // 没有 sessionId 的条目无法归因到会话，但它是真实的切换尝试，
    // 计入总数而不计入 bySession——这样失败率仍然准确。
    if (isSwitch) {
      succeeded += 1
      if (sessionId !== '') {
        bucketOf(sessionId).succeeded += 1
        bucketOf(sessionId).attempts += 1
      }
    } else {
      failed += 1
      if (sessionId !== '') {
        bucketOf(sessionId).failed += 1
        bucketOf(sessionId).attempts += 1
      }
    }
  }

  const attempts = succeeded + failed
  // 一次都没尝试时失败率是 `null` 而不是 0——0% 会被读成「很稳定」，
  // 而实际是「没有数据」。UI 应当显示「无数据」。
  const failureRate = attempts === 0 ? null : failed / attempts

  // 最忙的会话：用于回答「是不是某个会话在反复切」。
  let worstSession = null
  for (const [sessionId, s] of Object.entries(bySession)) {
    if (worstSession == null || s.attempts > worstSession.attempts) {
      worstSession = { sessionId, attempts: s.attempts }
    }
  }

  return {
    attempts,
    succeeded,
    failed,
    failureRate,
    bySession,
    worstSession,
  }
}

/**
 * 把统计渲染成人读的几行，供面板诊断分组使用。
 *
 * 单独成函数而不是内联在 `status` 里，是因为数字的**措辞**很重要：
 * 失败率必须带分母，否则「1%」在 100 次和 1 次时意义完全不同。
 */
const ZH_FALLBACK = {
  'diag.switchStats': '切换统计',
  'diag.worstSession': '最忙会话',
  'stability.none': '无数据（尚未发生切换）',
  'stability.rateNone': '无数据',
  'stability.line': '{ok} 成功 / {fail} 失败 / 共 {attempts} 次（失败率 {rate}）',
  'stability.worst': '{hash} 切换 {n} 次',
}

function fallbackT(key, vars) {
  const template = ZH_FALLBACK[key] ?? key
  if (vars == null) return template
  return template.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m))
}

export function stabilityRows(stats, { hashSession = (id) => id, t } = {}) {
  const tr = typeof t === 'function' ? t : fallbackT
  if (stats == null || stats.attempts === 0) {
    return [{ key: tr('diag.switchStats'), value: tr('stability.none') }]
  }
  const rate = stats.failureRate == null
    ? tr('stability.rateNone')
    : `${(stats.failureRate * 100).toFixed(2)}%`
  const rows = [
    {
      key: tr('diag.switchStats'),
      value: tr('stability.line', {
        ok: stats.succeeded,
        fail: stats.failed,
        attempts: stats.attempts,
        rate,
      }),
    },
  ]
  // 最忙的会话：回答「是不是某个会话在反复切」——振荡的直接指标。
  // 会话 id 必须脱敏（T-6），哈希函数由调用方注入，本模块不依赖 ledger 层。
  const worst = stats.worstSession
  if (worst != null && typeof worst.sessionId === 'string' && worst.sessionId !== '') {
    rows.push({
      key: tr('diag.worstSession'),
      value: tr('stability.worst', {
        hash: hashSession(worst.sessionId),
        n: worst.attempts,
      }),
    })
  }
  return rows
}

export function renderStability(stats, opts = {}) {
  return stabilityRows(stats, opts).map((row) => `  ${row.key}  ${row.value}`)
}
