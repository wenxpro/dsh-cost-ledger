#!/usr/bin/env node
/**
 * 校验通用模型目录 YAML（models.yaml）。
 *
 * 用法：
 *   node scripts/validate-model-catalog.mjs <path>
 *   node scripts/validate-model-catalog.mjs packages/cost-ledger/models.example.yaml
 *
 * 退出码：0 合法；1 校验失败；2 无法读取文件。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseModelCatalog } from '../packages/cost-ledger/src/domain/model-catalog.js'

const arg = process.argv[2]
if (!arg) {
  console.error('用法：node scripts/validate-model-catalog.mjs <models.yaml>')
  process.exit(2)
}
const file = resolve(arg)
let text
try {
  text = readFileSync(file, 'utf8')
} catch (error) {
  console.error(`无法读取 ${file}：${String(error?.message ?? error)}`)
  process.exit(2)
}
const result = parseModelCatalog(text)
if (!result.ok) {
  console.error(`❌ ${file}`)
  for (const e of result.errors) console.error(`  - ${e}`)
  process.exit(1)
}
const v = result.value
console.log(`✅ ${file}`)
console.log(`  models     : ${Object.keys(v.candidates).join(', ')}`)
console.log(`  preferences: ${Object.keys(v.preferences).join(', ') || '无'}`)
console.log(`  baseline   : ${typeof v.baseline === 'string' ? v.baseline : JSON.stringify(v.baseline)}`)
console.log(`  policy     : ${JSON.stringify(v.policy)}`)
console.log(`  accounts   : ${v.accounts.length}`)
console.log(`  pricing    : ${v.snapshots.length} 个 provider / ${v.snapshots.reduce((n, s) => n + s.rules.length, 0)} 条规则`)
