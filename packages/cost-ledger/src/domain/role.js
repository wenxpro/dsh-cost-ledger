/**
 * R-10 会话元数据与角色解析。
 *
 * 规格见 02-ARCHITECTURE 的 R-10，配置形状见 03 §2。
 *
 * 解析顺序（逐级回退，缺省才往下走）：
 *
 *   role     = SessionProfile.role ?? workspaces[命中].role ?? presetRole ?? defaults.role
 *   highValue = SessionProfile.highValue ?? workspaces[命中].highValue ?? presetRole? —— 缺省 false
 *
 * 三处容易写错的地方：
 *   - **`??` 而不是 `||`**：`highValue: false` 是显式声明，不该被下一级覆盖。
 *   - **`workspaces` 首个命中生效**，不是「最具体的那条」。
 *   - **`allowedProviders: []` 在两级语义相反**：`workspaces` 里空列表表示
 *     「该工作区不切换、一律用部署默认」（T-2）；`defaults` 里空列表表示
 *     「不限制 provider」。两者不能合并成一个判断。
 *
 * 纯函数，不读宿主、不读文件。
 */

/** 角色取值。与 `domain/specs.js` 的 `Role` 同源，此处避免引入 zod。 */
export const ROLES = ['design', 'execute']

/**
 * 极简 glob：支持 `*`（不跨 `/`）、`**`（跨 `/`）、`?`。
 *
 * 不用 `path.matchesGlob`：它在 Node 里仍是 experimental，且不同小版本的
 * 边界行为（尾部 `/`、Windows 分隔符）不一致。工作区匹配只用于本地路径，
 * 这三种通配足够，且行为可被下列测试钉死。
 */
export function globToRegExp(pattern) {
  let out = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    // 结尾的 `/**` 匹配零层或多层：`/a/**` 同时命中 `/a` 与 `/a/b/c`。
    // 工作区规则写成 `/workspace/**` 时，用户直接在该目录下开会话也应命中。
    if (ch === '/' && pattern[i + 1] === '*' && pattern[i + 2] === '*' && i + 3 === pattern.length) {
      out += '(?:/.*)?'
      i += 2
      continue
    }
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*'
        i += 1
        if (pattern[i + 1] === '/') i += 1
      } else {
        out += '[^/]*'
      }
      continue
    }
    if (ch === '?') { out += '[^/]'; continue }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${out}$`)
}

/** 路径 glob 匹配。任一侧为空都返回 false（不把空 cwd 当成命中）。 */
export function matchGlob(pattern, cwd) {
  if (typeof pattern !== 'string' || pattern.length === 0) return false
  if (typeof cwd !== 'string' || cwd.length === 0) return false
  return globToRegExp(pattern).test(cwd)
}

/**
 * 按配置顺序找**首个**命中的工作区规则。
 *
 * @param {object[]} workspaces `[{ match, role?, highValue?, allowedProviders? }]`
 * @param {string} cwd `agent.session.header.cwd`
 * @returns {object|null}
 */
export function matchWorkspace(workspaces, cwd) {
  if (!Array.isArray(workspaces)) return null
  for (const ws of workspaces) {
    if (matchGlob(ws?.match, cwd)) return ws
  }
  return null
}

/**
 * 解析角色与 `highValue`。
 *
 * @param {object} input
 * @param {{role?: string, highValue?: boolean}} [input.profile] 持久化的会话标注
 * @param {string} [input.cwd] 会话工作目录
 * @param {object} [input.config] `{ workspaces, defaults }`
 * @param {string} [input.presetRole] 预设角色（M2 灰度用）
 * @returns {{
 *   role: string, highValue: boolean, source: string,
 *   workspace: object|null,
 *   allowedProviders: string[]|null,
 *   noSwitch: boolean,
 * }}
 */
export function resolveRole({ profile, cwd, config, presetRole } = {}) {
  const ws = matchWorkspace(config?.workspaces, cwd)
  const defaults = config?.defaults ?? {}

  let role
  let source
  if (profile?.role != null) {
    role = profile.role
    source = 'session-profile'
  } else if (ws?.role != null) {
    role = ws.role
    source = 'workspace'
  } else if (presetRole != null) {
    role = presetRole
    source = 'preset'
  } else if (defaults.role != null) {
    role = defaults.role
    source = 'defaults'
  } else {
    // 全缺时不猜：`unknown` 已由账本 schema 接受，且不会触发任何切槽逻辑。
    role = 'unknown'
    source = 'fallback'
  }

  let highValue
  if (profile?.highValue != null) {
    highValue = profile.highValue
  } else if (ws?.highValue != null) {
    highValue = ws.highValue
  } else {
    highValue = false
  }

  // allowedProviders：工作区命中时用工作区那级（空列表＝不切换，T-2）；
  // 未命中工作区时才用 defaults（空列表＝不限制）。
  const fromWorkspace = ws?.allowedProviders
  const fromDefaults = defaults.allowedProviders

  let allowedProviders = null
  let noSwitch = false
  if (Array.isArray(fromWorkspace)) {
    if (fromWorkspace.length === 0) noSwitch = true
    else allowedProviders = [...fromWorkspace]
  } else if (Array.isArray(fromDefaults) && fromDefaults.length > 0) {
    allowedProviders = [...fromDefaults]
  }

  return { role, highValue, source, workspace: ws, allowedProviders, noSwitch }
}

/**
 * R-2 质量门：`recommended ≠ preferred` 时该角色必须声明 `qualityFloor.attested`。
 *
 * 返回错误列表（空表示通过）。错误码与 03 §2 的表格对应。
 *
 * @param {object} routes `{ [role]: { preferred, recommended, qualityFloor } }`
 */
export function validateQualityGate(routes) {
  const errors = []
  for (const [role, spec] of Object.entries(routes ?? {})) {
    const p = spec?.preferred
    const r = spec?.recommended
    if (p == null || r == null) {
      errors.push(`routes[${role}]:route-missing`)
      continue
    }
    // 「同一路线」按 (provider, model) 判定：reasoningEffort 可不同，
    // 那只是同一条路线上的参数差异，不是两条路线。
    const same = p.provider === r.provider && p.model === r.model
    if (!same && spec.qualityFloor?.attested !== true) {
      errors.push(`routes[${role}]:quality-floor-not-attested`)
    }
  }
  return errors
}
