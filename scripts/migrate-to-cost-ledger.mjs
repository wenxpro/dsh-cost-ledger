#!/usr/bin/env node
/**
 * 旧名 `cost-router` → `cost-ledger` 的一次性本地迁移（v0.3 改名）。
 *
 * 做五件事（都幂等；目标已存在则跳过不覆盖）：
 *   1. 账本存储域目录：`<DSH_HOME>/storages/cost_router` → `cost_ledger`；
 *   2. 诊断日志：`<DSH_HOME>/cost-router.diag.jsonl` → `cost-ledger.diag.jsonl`；
 *   3. `profiles/<name>/cordis.patch.yml` 里的插件 id / 包名 / 诊断文件名；
 *   4. `profiles/<name>/package.json` 与 `pnpm-lock.yaml` 里的旧依赖名/路径
 *      （插件管理器会按 package.json 的依赖解析 profile bundle，漏改会报
 *      `cannot resolve profile bundle "@local/dsh-cost-router"`）；
 *   5. `profiles/<name>/node_modules/@local/dsh-cost-router{,-client}` 链接/目录改名。
 *
 * 不触碰仓库目录、profile 里指向仓库的价表路径和其它配置字段。
 * 用法：node scripts/migrate-to-cost-ledger.mjs [--dry-run] [--home <DSH_HOME>]
 */
import {
  existsSync, readdirSync, readFileSync, writeFileSync, renameSync,
  lstatSync, readlinkSync, symlinkSync, unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const homeIdx = argv.indexOf('--home')
const DSH_HOME = resolve(homeIdx >= 0 && argv[homeIdx + 1] ? argv[homeIdx + 1] : (process.env.DSH_HOME || join(homedir(), '.dsh')))

const moved = []
const skipped = []
const failed = []

function moveAbs(from, to, label) {
  if (!existsSync(from)) return
  if (existsSync(to)) {
    skipped.push(`${label}：目标已存在，跳过（${from}）`)
    return
  }
  if (dryRun) { moved.push(`${label}：${from} → ${to}（dry-run）`); return }
  try {
    renameSync(from, to)
    moved.push(`${label}：${from} → ${to}`)
  } catch (error) {
    failed.push(`${label}：${error?.message ?? error}`)
  }
}

const storages = join(DSH_HOME, 'storages')
moveAbs(join(storages, 'cost_router'), join(storages, 'cost_ledger'), '账本域目录')
moveAbs(join(DSH_HOME, 'cost-router.diag.jsonl'), join(DSH_HOME, 'cost-ledger.diag.jsonl'), '诊断日志')

function migrateProfiles() {
  const profilesDir = join(DSH_HOME, 'profiles')
  if (!existsSync(profilesDir)) return
  for (const name of readdirSync(profilesDir)) {
    const dir = join(profilesDir, name)
    let stat
    try { stat = lstatSync(dir) } catch { continue }
    if (!stat.isDirectory()) continue
    const file = join(dir, 'cordis.patch.yml')
    if (existsSync(file)) {
      const before = readFileSync(file, 'utf8')
      const after = before
        .replace(/@local\/dsh-cost-router-client\b/g, '@wenxpro/dsh-cost-ledger-client')
        .replace(/@local\/dsh-cost-router\b/g, '@wenxpro/dsh-cost-ledger')
        .replace(/^(\s*-\s+id:\s*)cost-router-client\b/gm, '$1cost-ledger-client')
        .replace(/^(\s*-\s+id:\s*)cost-router\b/gm, '$1cost-ledger')
        .replace(/cost-router\.diag\.jsonl/g, 'cost-ledger.diag.jsonl')
        .replace(/cost-router-diag\.jsonl/g, 'cost-ledger-diag.jsonl')
      if (after !== before) {
        if (dryRun) moved.push(`profile 配置：${file}（dry-run）`)
        else {
          writeFileSync(file, after)
          moved.push(`profile 配置：${file}`)
        }
      }
    }
    for (const file of ['package.json', 'pnpm-lock.yaml']) {
      const target = join(dir, file)
      if (!existsSync(target)) continue
      const before = readFileSync(target, 'utf8')
      const after = before
        .replace(/@local\/dsh-cost-router-client\b/g, '@wenxpro/dsh-cost-ledger-client')
        .replace(/@local\/dsh-cost-router\b/g, '@wenxpro/dsh-cost-ledger')
        .replace(/\/dsh-cost-router\/packages\/cost-router-client\b/g, '/dsh-cost-ledger/packages/cost-ledger-client')
        .replace(/\/dsh-cost-router\/packages\/cost-router\b/g, '/dsh-cost-ledger/packages/cost-ledger')
      if (after !== before) {
        if (dryRun) moved.push(`profile 依赖清单：${target}（dry-run）`)
        else {
          writeFileSync(target, after)
          moved.push(`profile 依赖清单：${target}`)
        }
      }
    }
    const localDir = join(dir, 'node_modules', '@local')
    if (!existsSync(localDir)) continue
    for (const suffix of ['', '-client']) {
      const oldLink = join(localDir, `dsh-cost-router${suffix}`)
      const newLink = join(localDir, `dsh-cost-ledger${suffix}`)
      if (!existsSync(oldLink) && !isSymlink(oldLink)) continue
      if (existsSync(newLink) || isSymlink(newLink)) {
        skipped.push(`profile 链接：${newLink} 已存在，跳过`)
        continue
      }
      try {
        if (isSymlink(oldLink)) {
          const target = readlinkSync(oldLink)
          const newTarget = target.replace(
            new RegExp(`(^|/)packages/cost-router${suffix === '-client' ? '-client' : ''}$`),
            `$1packages/cost-ledger${suffix === '-client' ? '-client' : ''}`,
          )
          if (dryRun) {
            moved.push(`profile 链接：${oldLink} → ${newLink}（目标 ${newTarget}，dry-run）`)
          } else {
            symlinkSync(newTarget, newLink)
            unlinkSync(oldLink)
            moved.push(`profile 链接：${oldLink} → ${newLink}`)
          }
        } else {
          moveAbs(oldLink, newLink, `profile 目录：${name}@local`)
        }
      } catch (error) {
        failed.push(`profile 链接 ${oldLink}：${error?.message ?? error}`)
      }
    }
  }
}

function isSymlink(path) {
  try { return lstatSync(path).isSymbolicLink() } catch { return false }
}

migrateProfiles()

console.log(`DSH_HOME: ${DSH_HOME}${dryRun ? '（dry-run）' : ''}`)
for (const line of moved) console.log(`  ✓ ${line}`)
for (const line of skipped) console.log(`  - ${line}`)
for (const line of failed) console.error(`  ✗ ${line}`)
if (failed.length > 0) process.exitCode = 1
else if (moved.length === 0 && skipped.length === 0) console.log('  没有需要迁移的内容。')
