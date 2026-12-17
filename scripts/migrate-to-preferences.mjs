#!/usr/bin/env node
/**
 * 一次性迁移（ADR-0018）：把 profile 的旧槽位路由配置
 * （`routes` + 旧 `policy.enabled/lane/fallback`）编译成等价的显式
 * `candidates` / `preferences` / `baseline` / `policy` 并写回 profile patch。
 *
 * 用法：
 *   node scripts/migrate-to-preferences.mjs [--dry-run] [--profile desktop] [--home <DSH_HOME>]
 *
 * 安全约束：
 *   - 先做原始配置校验；非法配置直接报错退出，不改文件；
 *   - 用运行时同一个 normalizeRoutingConfig 编译，再对比编译前后归一化结果；
 *     deepStrictEqual 不等则中止；
 *   - 写入前备份到 `cordis.patch.yml.preferences.bak-<时间戳>`；
 *   - 已迁移（无旧槽位需要编译）时幂等退出，不重写。
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const {
  normalizeRoutingConfig, validatePreferenceConfig, hasPreferenceRules,
} = await import(join(here, '..', 'packages/cost-ledger/src/domain/preferences.js'))
const { validateQualityGate } = await import(join(here, '..', 'packages/cost-ledger/src/domain/role.js'))

const args = process.argv.slice(2)
let dryRun = false
let profile = 'desktop'
let DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]
  if (arg === '--dry-run') dryRun = true
  else if (arg === '--profile') profile = args[++i]
  else if (arg === '--home') DSH_HOME = args[++i]
  else {
    console.error(`未知参数：${arg}`)
    process.exit(2)
  }
}

const PATCH = join(DSH_HOME, 'profiles', profile, 'cordis.patch.yml')
if (!existsSync(PATCH)) {
  console.error(`找不到 ${PATCH}`)
  process.exit(2)
}

const YAML_MODULE = join(DSH_HOME, 'profiles', 'node_modules', 'yaml', 'dist', 'index.js')
const { parseDocument, isMap, isSeq } = await import(YAML_MODULE)
const text = readFileSync(PATCH, 'utf8')
const doc = parseDocument(text)
if (doc.errors?.length > 0) {
  console.error(`YAML 解析失败：${doc.errors[0].message}`)
  process.exit(2)
}

/**
 * 找到 effective config 所在节点路径：按宿主 patch 语义，非 insert 的
 * `{ id, config }` 会整块覆盖此前 insert 条目的 config。settings 写入会在
 * 末尾追加这种覆盖行，因此优先取最后一条带 config 的覆盖行；否则取 insert 行。
 */
function findEntryPath() {
  const items = doc.contents?.items
  if (!isSeq(doc.contents) || !Array.isArray(items)) return null
  let insertPath = null
  let overridePath = null
  for (let i = 0; i < items.length; i += 1) {
    const patch = items[i]
    if (!isMap(patch)) continue
    if (patch.get('id') === 'cost-ledger' && patch.get('insert') === undefined) {
      if (isMap(patch.get('config', true))) overridePath = [i]
      continue
    }
    const insert = patch.get('insert')
    if (!isSeq(insert)) continue
    const rows = insert.items ?? []
    for (let j = 0; j < rows.length; j += 1) {
      if (isMap(rows[j]) && rows[j].get('id') === 'cost-ledger') insertPath = [i, 'insert', j]
    }
  }
  return overridePath ?? insertPath
}

const entryPath = findEntryPath()
if (entryPath == null) {
  console.error(`profile "${profile}" 的 patch 里没有 cost-ledger 条目`)
  process.exit(1)
}
const configNode = doc.getIn([...entryPath, 'config'], true)
if (!isMap(configNode)) {
  console.error('cost-ledger 条目没有 config 节点')
  process.exit(1)
}
const cfg = configNode.toJSON() ?? {}
const routes = cfg.routes ?? {}
const preferences = cfg.preferences ?? {}

const legacyRoles = Object.keys(routes).filter((role) => !hasPreferenceRules(preferences, role))
if (legacyRoles.length === 0 && Object.keys(routes).length === 0) {
  console.log('没有需要迁移的旧槽位 routes；已是显式偏好配置或未配置路由。')
  process.exit(0)
}
if (Object.keys(routes).length === 0) {
  console.log('没有 legacy routes；无需迁移。')
  process.exit(0)
}

// 1. 原始配置校验（与 check-profile-config.mjs 同口径）
const prefErrors = validatePreferenceConfig({
  routes,
  candidates: cfg.candidates ?? {},
  preferences,
  baseline: cfg.baseline ?? null,
  policy: cfg.policy ?? {},
})
const legacyRoutes = Object.fromEntries(
  Object.entries(routes).filter(([role]) => !hasPreferenceRules(preferences, role)),
)
const errors = [...prefErrors, ...validateQualityGate(legacyRoutes)]
if (errors.length > 0) {
  console.error('原始配置校验未通过，拒绝迁移：')
  for (const e of errors) console.error('  - ' + e)
  process.exit(1)
}

// 2. 用运行时同一个编译器生成显式配置
const before = normalizeRoutingConfig({
  routes,
  candidates: cfg.candidates ?? {},
  preferences,
  baseline: cfg.baseline ?? null,
  policy: cfg.policy ?? {},
})
const next = {
  candidates: before.candidates,
  preferences: before.preferences,
  baseline: before.baseline,
  policy: before.policy,
}
const after = normalizeRoutingConfig({
  routes: {},
  candidates: next.candidates,
  preferences: next.preferences,
  baseline: next.baseline,
  policy: next.policy,
})
if (!isDeepStrictEqual(before, after)) {
  console.error('迁移前后归一化结果不一致，拒绝写入：')
  console.error('before =', JSON.stringify(before))
  console.error('after  =', JSON.stringify(after))
  process.exit(1)
}

// 3. 再校验生成的显式配置本身
const nextErrors = validatePreferenceConfig({
  candidates: next.candidates,
  preferences: next.preferences,
  baseline: next.baseline,
  policy: next.policy,
})
if (nextErrors.length > 0) {
  console.error('生成的显式 preferences 校验未通过，拒绝写入：')
  for (const e of nextErrors) console.error('  - ' + e)
  process.exit(1)
}

console.log('=== 迁移等价校验 ===')
console.log('legacy roles :', legacyRoles.join(', ') || '（无）')
console.log('candidates   :', Object.keys(next.candidates).join(', '))
console.log('preferences  :', Object.keys(next.preferences).join(', '))
console.log('baseline     :', JSON.stringify(next.baseline ?? null))
console.log('policy       :', JSON.stringify(next.policy ?? {}))
console.log('归一化前后 deepStrictEqual: OK；新配置 validatePreferenceConfig: 无错误')
console.log('\n=== 将写入的显式配置（节选） ===')
console.log(JSON.stringify({
  candidates: next.candidates,
  preferences: next.preferences,
  baseline: next.baseline,
  policy: next.policy,
}, null, 2))

if (dryRun) {
  console.log('\n[dry-run] 未修改文件。去掉 --dry-run 执行写入（会先备份）。')
  process.exit(0)
}

// 4. 原地改写 Document，尽量保留其余节点与注释。
// 先 JSON 克隆再 createNode：normalize 会让不同规则复用同一个 order 数组引用，
// 直接交给 yaml 会生成 `&a1` / `*a1` 锚点别名，不利于人读与手改。
const clone = (value) => JSON.parse(JSON.stringify(value))
configNode.delete('routes')
if (Object.keys(next.candidates).length > 0) configNode.set('candidates', doc.createNode(clone(next.candidates)))
else if (configNode.has('candidates')) configNode.delete('candidates')
if (Object.keys(next.preferences).length > 0) configNode.set('preferences', doc.createNode(clone(next.preferences)))
else if (configNode.has('preferences')) configNode.delete('preferences')
if (next.baseline != null) configNode.set('baseline', doc.createNode(clone(next.baseline)))
else if (configNode.has('baseline')) configNode.delete('baseline')
if (isMap(configNode.get('policy', true))) {
  const policyNode = configNode.get('policy', true)
  policyNode.delete('enabled')
  policyNode.delete('lane')
  policyNode.delete('fallback')
  if (next.policy?.mode != null) policyNode.set('mode', next.policy.mode)
  else policyNode.delete('mode')
  if (next.policy?.lock != null) policyNode.set('lock', doc.createNode(clone(next.policy.lock)))
  else policyNode.delete('lock')
  for (const [k, v] of Object.entries(next.policy ?? {})) {
    if (k === 'mode' || k === 'lock') continue
    policyNode.set(k, doc.createNode(clone(v)))
  }
} else {
  configNode.set('policy', doc.createNode(clone(next.policy ?? {})))
}

const outText = String(doc)
const backup = `${PATCH}.preferences.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
copyFileSync(PATCH, backup)
const tmp = `${PATCH}.tmp-${process.pid}`
writeFileSync(tmp, outText, 'utf8')
renameSync(tmp, PATCH)
console.log(`\n已备份到 ${backup}`)
console.log(`已写入 ${PATCH}`)
console.log('请重启 desktop（或让宿主热重载该 profile）后运行 `node scripts/check-profile-config.mjs ' + profile + '` 复核。')
