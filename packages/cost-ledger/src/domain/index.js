/**
 * storage domain 与 schema 的再导出。
 *
 * `package.json` 的 `exports["./domain"]` 指向这里。用途是让**测试与外部消费者**
 * 拿到 domain 声明和 schema，而不必加载整个插件（插件入口有宿主依赖）。
 *
 * 加载本文件不会触碰宿主服务，因此可以在 `node --test` 里直接 import。
 *
 * 按 ADR-0013，五个 domain 已收敛为单个 `cost_ledger`；
 * `ledgerDomain` 保留为同一对象的别名，避免既有调用方改动。
 */

export {
  SCHEMA_VERSION,
  ALL_DOMAINS,
  costLedgerDomain,
  ledgerDomain,
  // 常用 schema：测试与外部校验直接用
  LedgerEntry,
  PriceSnapshot,
  SnapshotPointer,
  PriceApplication,
  Usage,
  RateTable,
  ValueProvenance,
  LedgerField,
  Money,
  LedgerGap,
  SessionProfile,
  PoolState,
} from './specs.js'

export {
  DAYS,
  validateWindowConfig,
  expandWindows,
  windowPlan,
  minuteOfWeek,
  classifyWindow,
} from './window.js'

export {
  ROLES,
  globToRegExp,
  matchGlob,
  matchWorkspace,
  resolveRole,
  validateQualityGate,
} from './role.js'

export {
  PREFERENCE_MODES,
  rulesOf,
  hasPreferenceRules,
  cleanCandidates,
  effectiveMode,
  resolveLockId,
  resolveRule,
  baselineRouteOf,
  candidateIdForRoute,
  validatePreferenceConfig,
  normalizeRoutingConfig,
  originOfSession,
  ORIGINS,
} from './preferences.js'
