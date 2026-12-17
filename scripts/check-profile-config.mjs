/**
 * 校验**实际部署的** profile 配置，而不是手抄的副本。
 *
 * 起因：排查「`/ledger` 状态显示时段 peak、价表未加载」时，反复出现
 * 「本地测试通过、真机不对」。根因之一是手抄配置与部署文件不等价——
 * `to: '24:00'` 就是只存在于部署文件、被我漏掉的一个值。
 *
 * 用法：
 *   node scripts/check-profile-config.mjs [profile名]
 * 默认 profile：desktop
 *
 * 判定：用插件自己的 validateWindowConfig / classifyWindow，不另写一套规则。
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const HOME = homedir()
const DSH_HOME = process.env.DSH_HOME || join(HOME, '.dsh')
const profile = process.argv[2] ?? 'desktop'
const PATCH = join(DSH_HOME, 'profiles', profile, 'cordis.patch.yml')

if (!existsSync(PATCH)) {
  console.error(`找不到 ${PATCH}`)
  process.exit(2)
}

// 用宿主 profile 里的 yaml 依赖解析，避免额外引入依赖。
const YAML_HOME = existsSync(join(DSH_HOME, 'profiles', 'node_modules', 'yaml'))
  ? DSH_HOME
  : join(HOME, '.dsh')
const { parse } = await import(
  join(YAML_HOME, 'profiles', 'node_modules', 'yaml', 'dist', 'index.js')
)

const doc = parse(readFileSync(PATCH, 'utf8'))

/**
 * 与宿主 `applyEntryPatches` 同语义解析出指定 id 的有效条目：
 * `insert` 追加条目；非 insert 的 `{ id, config }` 整块替换该条目的 `config`
 * （settings 写入会在 profile patch 末尾追加这样一行覆盖，不能只看 insert 行）。
 */
function findEntry(doc, id) {
  let entry = null
  for (const patch of doc ?? []) {
    for (const item of patch?.insert ?? []) {
      if (item?.id === id) entry = item
    }
    if (patch?.id === id && patch.insert === undefined) {
      entry = entry == null ? { ...patch } : { ...entry, ...patch }
      // `{ ...entry, ...patch }` 已让 patch.config 整块替换旧 config；无需深合并。
    }
  }
  return entry
}

const entry = findEntry(doc, 'cost-ledger')
if (entry == null) {
  console.error(`❌ profile "${profile}" 的 patch 里没有 cost-ledger 条目`)
  process.exit(1)
}

const cfg = entry.config ?? {}

// 若 profile 使用通用模型目录（catalogFile），先按插件同样的规则加载/编译，
// 再做路由与偏好校验——避免「目录写错了但 profile 校验通过」。
let effectiveCfg = cfg
if (typeof cfg.catalogFile === 'string' && cfg.catalogFile !== '') {
  const { readFileSync: readText } = await import('node:fs')
  const { resolve: resolvePath } = await import('node:path')
  const { homedir } = await import('node:os')
  const { parseModelCatalog, mergeCatalogIntoConfig } = await import(
    new URL('../packages/cost-ledger/src/domain/model-catalog.js', import.meta.url)
  )
  const rawPath = cfg.catalogFile
  const expanded = rawPath === '~' ? homedir() : rawPath.startsWith('~/') ? resolvePath(homedir(), rawPath.slice(2)) : resolvePath(rawPath)
  try {
    const compiled = parseModelCatalog(readText(expanded, 'utf8'))
    if (!compiled.ok) {
      console.error(`\n❌ 模型目录校验失败：${expanded}`)
      for (const e of compiled.errors) console.error(`  - ${e}`)
      process.exit(1)
    }
    effectiveCfg = mergeCatalogIntoConfig(cfg, compiled.value)
    console.log(`模型目录    : ${expanded}`)
    console.log(`目录候选    : ${Object.keys(compiled.value.candidates).join(', ')}`)
  } catch (error) {
    console.error(`❌ 无法读取模型目录 ${expanded}：${String(error?.message ?? error)}`)
    process.exit(1)
  }
}

console.log(`=== profile: ${profile} ===`)
console.log('dryRun      :', effectiveCfg.dryRun)
console.log('policy      :', JSON.stringify(effectiveCfg.policy))
console.log('windows.tz  :', effectiveCfg.windows?.tz)
console.log('offPeak 条数:', effectiveCfg.windows?.offPeak?.length ?? 0)
console.log('routes      :', JSON.stringify(effectiveCfg.routes))
if (effectiveCfg.candidates != null || effectiveCfg.preferences != null) {
  console.log('candidates  :', Object.keys(effectiveCfg.candidates ?? {}).join(', ') || '无')
  console.log('preferences :', Object.keys(effectiveCfg.preferences ?? {}).join(', ') || '无')
  console.log('baseline    :', JSON.stringify(effectiveCfg.baseline ?? null))
}

const { validateWindowConfig, classifyWindow } = await import(
  new URL('../packages/cost-ledger/src/domain/window.js', import.meta.url)
)
const { validatePreferenceConfig, hasPreferenceRules, normalizeRoutingConfig } = await import(
  new URL('../packages/cost-ledger/src/domain/preferences.js', import.meta.url)
)
const { validateQualityGate } = await import(
  new URL('../packages/cost-ledger/src/domain/role.js', import.meta.url)
)

console.log('\n=== 路由配置校验（统一偏好规则 / ADR-0015） ===')
const prefErrors = validatePreferenceConfig({
  routes: effectiveCfg.routes ?? {},
  candidates: effectiveCfg.candidates ?? {},
  preferences: effectiveCfg.preferences ?? {},
  baseline: effectiveCfg.baseline ?? null,
  policy: effectiveCfg.policy ?? {},
})
const legacyRoutes = Object.fromEntries(
  Object.entries(effectiveCfg.routes ?? {}).filter(([role]) => !hasPreferenceRules(effectiveCfg.preferences, role)),
)
const routeErrors = [...prefErrors, ...validateQualityGate(legacyRoutes)]
// 旧槽位配置编译成偏好规则后，再按编译结果校验一次（确保编译产物自洽）。
const routing = normalizeRoutingConfig({
  routes: effectiveCfg.routes ?? {},
  candidates: effectiveCfg.candidates ?? {},
  preferences: effectiveCfg.preferences ?? {},
  baseline: effectiveCfg.baseline ?? null,
  policy: effectiveCfg.policy ?? {},
})
if (routeErrors.length === 0) {
  routeErrors.push(...validatePreferenceConfig({
    candidates: routing.candidates,
    preferences: routing.preferences,
    baseline: routing.baseline,
    policy: routing.policy,
  }))
}
console.log('errors:', routeErrors.length === 0 ? '无' : routeErrors)
if (routeErrors.length > 0) {
  console.log('\n❌ 部署配置的路由/偏好规则非法，插件会拒绝该配置')
  process.exit(1)
}
console.log('生效规则（编译后）:')
console.log('  mode       :', routing.policy.mode, routing.policy.lock != null ? JSON.stringify(routing.policy.lock) : '')
console.log('  candidates :', Object.keys(routing.candidates).join(', ') || '无')
console.log('  baseline   :', JSON.stringify(routing.baseline ?? null))
for (const [role, spec] of Object.entries(routing.preferences)) {
  console.log(`  ${role}: ${JSON.stringify(spec?.rules ?? [])}`)
}

const errs = validateWindowConfig(cfg.windows)
console.log('\n=== 窗口校验 ===')
console.log('errors:', errs.length === 0 ? '无' : errs)

if (errs.length > 0) {
  console.log('\n❌ 部署配置的窗口定义非法，路由会降级为恒 peak')
  process.exit(1)
}

// 用几个代表时刻验证判定符合预期（周五/周六，峰/谷）。
const cases = [
  ['工作日 10:00（应 peak）', '2026-12-04T02:00:00Z', 'peak'],
  ['工作日 23:00（应 offPeak）', '2026-12-04T15:00:00Z', 'offPeak'],
  ['工作日 08:00（应 offPeak）', '2026-12-04T00:00:00Z', 'offPeak'],
  ['周六 12:00（应 offPeak）', '2026-12-05T04:00:00Z', 'offPeak'],
]

console.log('\n=== 时段判定 ===')
let allOk = true
for (const [name, iso, expect] of cases) {
  const got = classifyWindow(cfg.windows, new Date(iso))
  const ok = got === expect
  if (!ok) allOk = false
  console.log(` ${ok ? '✅' : '❌'} ${name.padEnd(24)} 实际 ${got}`)
}

console.log(`\n${allOk ? '✅ 部署配置正确' : '❌ 部署配置与预期不符'}`)
process.exit(allOk ? 0 : 1)
