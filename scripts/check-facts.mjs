#!/usr/bin/env node
/**
 * 事实自检：文档里手写的容量数字必须与文件系统/测试实际一致。
 *
 * 只查**能从仓库自身测出来**的事实。不可测的（如「估算约 0.3%」）不在此列，
 * 那属于证据文档的内容，靠 10-evidence 的复现步骤保证。
 *
 * 检查项：
 *   1. `docs/00-README.md` 的 08-adr / 09-reviews / 10-evidence 计数（后两者归档在 docs/archive/）
 *   2. `docs/00-README.md` 的 ADR 状态分布（Proposed / Accepted 各几篇）
 *   3. 各文档 `last-verified` 不超过今天
 *   4. 测试项数：README / 00-README 里写的「N 项测试」与 `node --test` 实际一致
 *
 * 用 0 退出码表示通过。与 check-docs.py 分开：那个查结构，这个查数字。
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DOCS = join(ROOT, 'docs')

const errors = []
const warnings = []

const md = (p) => readFileSync(join(ROOT, p), 'utf8')
const list = (dir) => readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.md') && f !== 'README.md')

/** 从 adr 文件读状态行。 */
const adrStatus = (file) => {
  const t = readFileSync(join(DOCS, '08-adr', file), 'utf8')
  const m = /^> 状态：(\S+)/m.exec(t)
  return m ? m[1] : null
}

/* ── 1. 索引计数 ─────────────────────────────────────── */

const adrFiles = readdirSync(join(DOCS, '08-adr')).filter((f) => /^\d{4}-.+\.md$/.test(f))
const reviewFiles = list('docs/archive/reviews')
const evidenceFiles = list('docs/archive/evidence')

const readme = md('docs/00-README.md')

const expectCount = (label, actual, pattern) => {
  const m = new RegExp(pattern).exec(readme)
  if (!m) {
    errors.push(`00-README: 找不到「${label}」的计数（模式 ${pattern}）`)
    return
  }
  const written = Number(m[1])
  if (written !== actual) {
    errors.push(`00-README: 「${label}」写 ${written}，实际 ${actual}`)
  }
}

expectCount('ADR 篇数', adrFiles.length, '\\| \\[08-adr\\]\\(08-adr/\\)[^|]*\\| [^|]*\\| (\\d+) 篇')
expectCount('评审份数', reviewFiles.length, '\\| \\[09-reviews\\]\\(archive/reviews/\\)[^|]*\\| [^|]*\\| (\\d+) 份')
expectCount('证据份数', evidenceFiles.length, '\\| \\[10-evidence\\]\\(archive/evidence/\\)[^|]*\\| [^|]*\\| (\\d+) 份')

/* ── 2. ADR 状态分布 ─────────────────────────────────── */

const byStatus = new Map()
for (const f of adrFiles) {
  const s = adrStatus(f)
  if (s == null) {
    errors.push(`docs/08-adr/${f}: 缺「> 状态：」行`)
    continue
  }
  byStatus.set(s, (byStatus.get(s) ?? 0) + 1)
}

const proposed = byStatus.get('Proposed') ?? 0
const accepted = byStatus.get('Accepted') ?? 0

// 00-README 当前写的是「ADR 12 篇中 11 篇为 `Proposed`，等待首次设计评审；`0012` 已 `Accepted`。」
// 先断言"全部 ADR 为 Proposed"这类旧表述已经不在了，再核对两个数字。
const flat = readme.replace(/\n/g, ' ')
if (/全部 ADR 为 `?Proposed`?/.test(flat)) {
  errors.push('00-README: 仍写着「全部 ADR 为 Proposed」，但存在 Accepted 的 ADR')
}

const statusLine = /ADR (\d+) 篇中 (\d+) 篇为 `Proposed`/.exec(flat)
if (!statusLine) {
  errors.push('00-README: 找不到「ADR N 篇中 M 篇为 Proposed」的表述')
} else {
  const [, total, p] = statusLine
  if (Number(total) !== adrFiles.length) errors.push(`00-README: ADR 总数写 ${total}，实际 ${adrFiles.length}`)
  if (Number(p) !== proposed) errors.push(`00-README: Proposed 写 ${p}，实际 ${proposed}`)
}

// Accepted 的篇数要单独在索引行里体现（「N 篇 `Accepted`」）
const acceptedLine = /(\d+) 篇 `Accepted`/.exec(flat)
if (acceptedLine) {
  if (Number(acceptedLine[1]) !== accepted) {
    errors.push(`00-README: Accepted 写 ${acceptedLine[1]}，实际 ${accepted}`)
  }
} else if (accepted > 0) {
  errors.push(`00-README: 有 ${accepted} 篇 Accepted，但索引里没写篇数`)
}

/* ── 3. last-verified 不得晚于今天 ───────────────────── */

const today = new Date().toISOString().slice(0, 10)
for (const f of readdirSync(DOCS).filter((x) => x.endsWith('.md'))) {
  const t = readFileSync(join(DOCS, f), 'utf8')
  const m = /^last-verified: (\d{4}-\d{2}-\d{2})$/m.exec(t)
  if (!m) continue
  if (m[1] > today) errors.push(`docs/${f}: last-verified ${m[1]} 晚于今天 ${today}`)
}

/* ── 4. 测试项数与实际一致 ───────────────────────────── */

/**
 * 只有提供了 TEST_COUNT 环境变量时才核对——CI 里由测试 job 的产物传入。
 * 本地跑 scripts/check-facts.mjs 时若未提供，只提示不报错，
 * 因为跑一遍全量测试的开销不该塞进文档检查。
 */
const declared = (() => {
  const out = []
  for (const p of ['README.md', 'docs/00-README.md']) {
    const t = md(p)
    for (const m of t.matchAll(/（(\d+) 项测试）/g)) out.push({ file: p, n: Number(m[1]) })
    for (const m of t.matchAll(/（(\d+) 项，其中 6 项/g)) out.push({ file: p, n: Number(m[1]) })
  }
  return out
})()

if (declared.length > 0) {
  const nums = new Set(declared.map((d) => d.n))
  if (nums.size > 1) {
    errors.push(`文档里的测试项数不一致：${[...nums].join(', ')}`)
  }
}

const expectedTests = process.env.TEST_COUNT ? Number(process.env.TEST_COUNT) : null
if (expectedTests != null) {
  for (const d of declared) {
    if (d.n !== expectedTests) {
      errors.push(`${d.file}: 写「${d.n} 项测试」，实际 ${expectedTests}`)
    }
  }
} else if (declared.length > 0) {
  warnings.push(
    `未提供 TEST_COUNT，跳过测试项数核对（文档写 ${[...new Set(declared.map((d) => d.n))].join(', ')}）`,
  )
}

/* ── 5. 证据索引与文件一致 ───────────────────────────── */

const evidenceReadme = md('docs/archive/evidence/README.md')
for (const f of evidenceFiles) {
  if (!evidenceReadme.includes(f)) {
    errors.push(`archive/evidence/README.md: 缺 ${f} 的索引条目`)
  }
}

// 反向：README 里链接的证据文件必须存在
for (const m of evidenceReadme.matchAll(/\]\((M[0-9][^)]+\.md)\)/g)) {
  if (!existsSync(join(DOCS, 'archive/evidence', m[1]))) {
    errors.push(`archive/evidence/README.md: 链接的 ${m[1]} 不存在`)
  }
}

/* ── 6. ADR 实施记录 ↔ 代码探针 ─────────────────────── */

/**
 * 每个 ADR 声明「实现探针」：代码里必须存在（或必须不存在）的符号。
 * 用来回答一个机械问题——**ADRs 的实施记录，与代码现状是否一致**。
 *
 * 只做「有 / 没有」的粗判：探针命中 ≠ 完全实现，探针缺失 ≠ 完全没实现。
 * 它拦的是「代码明明有了、记录还写着未实施」这类时序脱节。
 */
const ADR_PROBES = {
  '0001-route-at-turn-boundary': { symbols: ['model.select', 'selectRoute'], mustHave: false },
  '0002-immutable-price-snapshots': { symbols: ['SnapshotPointer'], mustHave: true },
  '0003-billing-mode-state-machine': { symbols: ['poolStateOf', 'statusOfPool'], mustHave: false },
  '0004-selection-over-virtual-provider': { symbols: ['callSelect'], mustHave: false },
  '0005-pricing-source-adapters': { symbols: ['loadHostCatalog', 'PriceSourceAdapter'], mustHave: false },
  '0006-quality-gate-proxy-metrics': { symbols: ['qualityFloor'], mustHave: false },
  '0007-price-is-not-the-steering-wheel': { symbols: ['mustNotSteerByPrice'], mustHave: false },
  '0008-account-and-pool': { symbols: ['PoolState'], mustHave: true },
  '0009-ledger-hour-buckets': { symbols: ['createBucketSink'], mustHave: true },
  '0010-session-as-unit': { symbols: ['SessionProfile'], mustHave: true },
  '0011-integer-micro-units': { symbols: ['exactPriceOf'], mustHave: true },
}

const srcDir = join(ROOT, 'packages', 'cost-ledger', 'src')
const srcText = (() => {
  const out = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.js')) out.push(readFileSync(p, 'utf8'))
    }
  }
  walk(srcDir)
  return out.join('\n')
})()

// 只把「代码行」当证据：去掉注释，避免「已删除 xxx」这类说明被误判为实现
const codeOnly = srcText
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((l) => !l.trim().startsWith('//'))
  .join('\n')

for (const [name, probe] of Object.entries(ADR_PROBES)) {
  const adrPath = join(DOCS, '08-adr', `${name}.md`)
  if (!existsSync(adrPath)) { errors.push(`ADR 探针登记了不存在的文件：${name}`); continue }
  const body = readFileSync(adrPath, 'utf8')
  const rec = /- 实际结果：(.+)/.exec(body)
  if (!rec) { errors.push(`docs/08-adr/${name}.md: 缺「实际结果」行`); continue }

  // 只看「实际结果」的**开头**判定实现程度：
  //   「未实施」「设计阶段」「待 M2」开头 → 视为未实现
  //   「已实现」「部分实现」开头 → 视为有实现
  // 不能在全句里搜「待 M2」——「部分实现（槽位调整待 M2）」是有代码的。
  const head = rec[1].slice(0, 12)
  const claimsImplemented = !/^(未实施|待 M2|待实现|设计阶段)/.test(head)
  const hasCode = probe.symbols.some((s) => codeOnly.includes(s))

  if (hasCode && !claimsImplemented) {
    errors.push(`docs/08-adr/${name}.md: 实施记录说未实现，但代码里出现了 ${probe.symbols.join(' / ')}`)
  }
  if (!hasCode && probe.mustHave) {
    errors.push(`docs/08-adr/${name}.md: 探针要求已实现，但代码里找不到 ${probe.symbols.join(' / ')}`)
  }
}

/* ── 输出 ─────────────────────────────────────────────── */

for (const w of warnings) console.log(`WARN  ${w}`)
for (const e of errors) console.log(`ERROR ${e}`)
console.log(`\n结果：${errors.length} 个错误，${warnings.length} 个警告`)
console.log(
  `实际：ADR ${adrFiles.length}（Proposed ${proposed} / Accepted ${accepted}）、` +
  `评审 ${reviewFiles.length}、证据 ${evidenceFiles.length}`,
)
process.exit(errors.length === 0 ? 0 : 1)
