/**
 * R-1 时段判定：把窗口配置展开成周时间轴区间，再按瞬时判定 peak / offPeak。
 *
 * 规格见 docs/02-ARCHITECTURE.md 的 R-1 与 docs/07-ACCEPTANCE.md 附录 A/B；
 * 附录 A 的 25 条向量由 `scripts/r1_reference.py` 生成，冲突时以向量为准。
 *
 * 三条容易写错的语义：
 *   - `days` 里的每一天都是**起点日**，`from > to` 时窗口延续到次日；
 *   - 窗口取**并集**，重叠合法；
 *   - 判定只做「瞬时 → 墙钟」一个方向，DST 被跳过的本地时刻无需特判。
 *
 * 纯函数，不读配置、不碰宿主。
 */

export const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
const DAY_MIN = 1440
const WEEK_MIN = 7 * DAY_MIN

const DAY_INDEX = Object.fromEntries(DAYS.map((d, i) => [d, i]))
const WEEKDAY_INDEX = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }

/** `HH:MM` → 分钟；`24:00` 与任何非两位格式都非法。 */
function parseTime(text) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof text === 'string' ? text : '')
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || tz.length === 0) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/**
 * 校验窗口配置，返回错误码列表（空列表表示合法）。
 *
 * 错误码与 07 附录 B 一一对应，顺序也一致：时区错误在前，窗口错误按序。
 *
 * @param {{tz?: string, offPeak?: object[]}} cfg
 * @returns {string[]}
 */
export function validateWindowConfig(cfg) {
  const errs = []
  if (!isValidTimeZone(cfg?.tz)) errs.push('unknown-timezone')

  const windows = Array.isArray(cfg?.offPeak) ? cfg.offPeak : []
  windows.forEach((w, i) => {
    const days = Array.isArray(w?.days) ? w.days : []
    if (days.length === 0) errs.push(`window[${i}]:empty-days`)
    for (const d of days) {
      if (!(d in DAY_INDEX)) errs.push(`window[${i}]:unknown-day`)
    }

    if (w?.allDay) {
      if (Object.hasOwn(w, 'from') || Object.hasOwn(w, 'to')) {
        errs.push(`window[${i}]:allDay-with-times`)
      }
      return
    }

    const from = parseTime(w?.from)
    const to = parseTime(w?.to)
    if (from == null || to == null) {
      errs.push(`window[${i}]:bad-time`)
      return
    }
    if (from === to) errs.push(`window[${i}]:from-equals-to`)
  })

  return errs
}

/**
 * 窗口 → 周时间轴区间 `[a, b)`（分钟，周一 00:00 为 0）。
 *
 * `b` 可能超过一周（跨午夜且起点在周日），判定时靠 `+ WEEK_MIN` 回绕。
 * 调用前必须保证配置合法；非法配置直接抛出，避免产生静默错误的路由。
 */
export function expandWindows(cfg) {
  const errs = validateWindowConfig(cfg)
  if (errs.length > 0) throw new Error(`invalid window config: ${errs.join(',')}`)

  const out = []
  for (const w of cfg.offPeak) {
    for (const d of w.days) {
      const base = DAY_INDEX[d] * DAY_MIN
      if (w.allDay) {
        out.push([base, base + DAY_MIN])
        continue
      }
      const a = parseTime(w.from)
      const b = parseTime(w.to)
      const end = base + b + (a > b ? DAY_MIN : 0)
      out.push([base + a, end])
    }
  }
  return out
}

/**
 * 一次性解析配置：合法时给出时区与区间，非法时给出错误码。
 * 非法配置的判定降级为恒 `peak`（R-1：保守兜底）。
 */
export function windowPlan(cfg) {
  const errors = validateWindowConfig(cfg)
  if (errors.length > 0) return { ok: false, errors, tz: cfg?.tz ?? null, intervals: [] }
  return { ok: true, errors: [], tz: cfg.tz, intervals: expandWindows(cfg) }
}

/**
 * 时区 → 已构造的格式化器缓存。
 *
 * 与 `switch.js` 里的同类缓存理由相同：`minuteOfWeek()` 在
 * **每个 `session/event`** 上都会调一次，而构造 `Intl.DateTimeFormat`
 * 比复用它贵两个数量级。时区来自配置（实际就一个），不会被打爆。
 */
const minuteFormatterCache = new Map()

function minuteFormatterFor(timeZone) {
  const key = String(timeZone)
  let f = minuteFormatterCache.get(key)
  if (f == null) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: key,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    minuteFormatterCache.set(key, f)
  }
  return f
}

/** 瞬时 → 配置时区的「周内分钟数」；时区不可用或时间非法时返回 null。 */
export function minuteOfWeek(instant, timeZone) {
  const d = instant instanceof Date ? instant : new Date(instant)
  if (Number.isNaN(d.getTime())) return null

  let parts
  try {
    parts = minuteFormatterFor(timeZone).formatToParts(d)
  } catch {
    return null
  }

  const field = (type) => parts.find((p) => p.type === type)?.value
  const day = WEEKDAY_INDEX[field('weekday')]
  const hour = Number(field('hour'))
  const minute = Number(field('minute'))
  if (day == null || !Number.isFinite(hour) || !Number.isFinite(minute)) return null

  return day * DAY_MIN + (hour % 24) * 60 + minute
}

/**
 * 判定一个瞬时属于 `peak` 还是 `offPeak`。
 *
 * 未命中任何窗口 → `peak`（按贵的方向兜底）；配置非法同样 `peak`。
 *
 * @param {{tz?: string, offPeak?: object[]}} cfg
 * @param {Date|number|string} instant
 * @returns {'peak'|'offPeak'}
 */
export function classifyWindow(cfg, instant) {
  const plan = windowPlan(cfg)
  if (!plan.ok) return 'peak'

  const m = minuteOfWeek(instant, plan.tz)
  if (m == null) return 'peak'

  for (const [a, b] of plan.intervals) {
    if ((a <= m && m < b) || (a <= m + WEEK_MIN && m + WEEK_MIN < b)) return 'offPeak'
  }
  return 'peak'
}
