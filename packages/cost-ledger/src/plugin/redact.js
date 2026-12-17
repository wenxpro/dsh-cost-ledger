/**
 * T-1 的脱敏工具：日志、错误信息、审计里不得出现密钥明文。
 *
 * 判据（05-SECURITY T-1、07 的 AC-SEC-01）：
 *   「日志、账本、快照、审计、配置里不出现 key 明文」。
 *
 * 这里只做**出口**脱敏：把已经存在的字符串洗干净。
 * 入口侧的约束（凭据只存环境变量名、每次经 `ctx.credentials` 解析）由配置层保证。
 *
 * 为什么按模式而不是按字段名：错误信息来自任意层（宿主、fetch、fs），
 * 字段名不可控。只能按「长得像密钥」的形状兜底。
 * 这必然有假阳性，因此只替换而不是拒绝——日志宁可少一段，也不能泄一个 key。
 */

/** 常见密钥前缀。**长的在前**，否则 `sk-` 会先吃掉 `sk_live_` 的前缀。 */
const PREFIXES = [
  'sk_live_',       // Stripe（必须排在 sk- 之前）
  'sk-',            // OpenAI / Anthropic / Command Code
  'ghp_', 'gho_', 'ghs_', 'ghu_', 'github_pat_',  // GitHub
  'AKIA', 'ASIA',   // AWS access key id
  'AIza',           // Google API key
  'xoxb-', 'xoxp-', // Slack
]

/** 密钥串的通用长度：前缀之后至少这么多个 [A-Za-z0-9_-]。 */
const MIN_BODY = 16

/** 构造前缀匹配的正则：`sk-` 后面跟足够长的体才算，避免误伤 `sk-learn`。 */
const PREFIX_RE = new RegExp(
  `(?:${PREFIXES.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[A-Za-z0-9_-]{${MIN_BODY},}`,
  'g',
)

/** `Authorization: Bearer <token>` / `x-api-key: <token>` 这类头。 */
const HEADER_RE = /\b(authorization\s*:\s*(?:bearer|basic)\s+|x-api-key\s*:\s*)([A-Za-z0-9._~+/=-]{8,})/gi

/**
 * 形如 `apiKey=...` / `"token": "..."` / `password: xxx` 的键值对。
 *
 * 键名部分要能命中 `apiKey`（驼峰）与 `api_key`/`api-key` 三种写法，
 * 所以用 `api[_-]?key` 之外再单独列 `apikey` 并开 `i` 标志。
 * 值至少 8 个字符，避免把 `token: none` 这类正常文本打码。
 */
const KV_RE = /(["']?)(api[_-]?key|apikey|access[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|token)\1(\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\4/gi

/** 替换成什么。保留前缀便于判断「是哪种密钥」，但截掉主体。 */
const MASK = '***'

/**
 * 洗一个字符串。非字符串原样返回（不把数字、对象变成字符串）。
 *
 * @param {string} text
 * @returns {string}
 */
/**
 * 保留可识别的前缀（到第一个 `-`/`_` 为止），主体一律打码。
 * 这样日志里还能看出「是 Stripe 的 key」，但拿不到值。
 */
function keepPrefix(match) {
  const cut = match.search(/[-_]/)
  return cut === -1 ? `${match.slice(0, 4)}${MASK}` : `${match.slice(0, cut + 1)}${MASK}`
}

export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  let out = text
  out = out.replace(PREFIX_RE, keepPrefix)
  out = out.replace(HEADER_RE, (_m, head) => `${head}${MASK}`)
  out = out.replace(KV_RE, (_m, q1, key, sep, q2) => `${q1}${key}${q1}${sep}${q2}${MASK}${q2}`)
  return out
}

/**
 * 递归洗一个对象里的所有字符串。
 *
 * 用于审计 `detail`、诊断记录这类自由结构。
 * 循环引用用 `WeakSet` 兜住——洗日志不该因为数据形状奇怪而抛错。
 *
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 */
export function redactDeep(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactSecrets(value)
  if (value == null || typeof value !== 'object') return value
  if (seen.has(value)) return '[circular]'
  seen.add(value)

  if (Array.isArray(value)) return value.map((v) => redactDeep(v, seen))

  const out = {}
  for (const [k, v] of Object.entries(value)) {
    // 键名本身也可能泄密（如把 key 当成对象键），所以也要洗。
    out[redactSecrets(k)] = redactDeep(v, seen)
  }
  return out
}

/**
 * 判断一个字符串里是否**还可能**含密钥。
 *
 * 只用于测试与自检：脱敏后再扫一遍应为 false。
 * 不是安全边界的唯一依赖——它是「脱敏有没有漏」的检查器。
 */
export function looksLikeSecret(text) {
  if (typeof text !== 'string') return false
  PREFIX_RE.lastIndex = 0
  if (PREFIX_RE.test(text)) return true
  HEADER_RE.lastIndex = 0
  if (HEADER_RE.test(text) && !text.includes(MASK)) return true
  KV_RE.lastIndex = 0
  if (KV_RE.test(text) && !text.includes(MASK)) return true
  return false
}

/** 供测试与自检枚举的密钥形状样本。 */
export const SECRET_SAMPLES = {
  openai: `sk-proj-${'a'.repeat(40)}`,
  anthropic: `sk-ant-api03-${'b'.repeat(40)}`,
  github: `ghp_${'c'.repeat(36)}`,
  aws: `AKIA${'D'.repeat(16)}`,
  google: `AIza${'e'.repeat(35)}`,
  stripe: `sk_live_${'f'.repeat(24)}`,
  slack: `xoxb-${'1'.repeat(12)}-${'g'.repeat(12)}`,
}
