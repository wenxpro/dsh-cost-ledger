/**
 * M2 端到端验证（真实宿主，headless）。
 *
 * 判定链路（全部来自真实事件，不是 mock）：
 *   1. 诊断文件里有 `route-switch`                       ← turn-stopping 执行了 select()
 *   2. 会话日志里有对应的 `model/selection`              ← 选择真的落到会话上
 *   3. 该事件在 `turn/end` 之前                          ← 时序正确（回合边界）
 *   4. 无 `route-switch-failed`
 *
 * 用法：
 *   COMMANDCODE_API_KEY=xxx node scripts/verify-m2-live.mjs
 *
 * 前置：`~/.dsh/profiles/headlessm2` 存在且装了本插件。
 * 为什么另起一个 profile：desktop 被 Electron 独占，CLI 拒绝管理它。
 */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync, rmSync, readdirSync, statSync, createReadStream } from 'node:fs'
import { createZstdDecompress } from 'node:zlib'
import { join } from 'node:path'
import { homedir } from 'node:os'

const HOME = homedir()
const DIAG = join(HOME, '.dsh', 'cost-ledger-m2.diag.jsonl')
const SESSIONS = join(HOME, '.dsh', 'sessions')
const BIN = join(HOME, '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')

if (!process.env.COMMANDCODE_API_KEY) {
  console.error('需要 COMMANDCODE_API_KEY（headless 不读凭据服务的 ref）')
  process.exit(2)
}

if (existsSync(DIAG)) rmSync(DIAG)
const started = Date.now()

const child = spawn(process.execPath, [BIN, '--profile', 'headlessm2', '只回复：OK'], {
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.on('data', () => {})
child.stderr.on('data', () => {})
const timer = setTimeout(() => child.kill('SIGTERM'), 180000)
await new Promise((r) => child.on('exit', r))
clearTimeout(timer)

// ── 1. 诊断 ─────────────────────────────────────────────
const diag = existsSync(DIAG)
  ? readFileSync(DIAG, 'utf8').trim().split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  : []
const switches = diag.filter((e) => e.kind === 'route-switch')
const failures = diag.filter((e) => e.kind === 'route-switch-failed')
const accepted = diag.filter((e) => e.kind === 'accepted')

console.log('=== 诊断 ===')
console.log(`accepted ${accepted.length} | route-switch ${switches.length} | failed ${failures.length}`)
for (const s of switches) {
  console.log(`  ${s.from?.model ?? '?'} → ${s.to?.model}  (lane=${s.lane}, role=${s.role}, turn=${s.turn})`)
}
for (const f of failures) console.log('  失败:', f.message)

// ── 2. 会话日志 ──────────────────────────────────────────
function newestSession() {
  const found = []
  for (const d of readdirSync(SESSIONS)) {
    const dir = join(SESSIONS, d)
    if (!statSync(dir).isDirectory()) continue
    for (const s of readdirSync(dir)) {
      const p = join(dir, s, 'session.v4.jsonl.zstd')
      if (existsSync(p) && statSync(p).mtimeMs > started) found.push({ p, m: statSync(p).mtimeMs })
    }
  }
  return found.sort((a, b) => b.m - a.m)[0]?.p ?? null
}

const file = newestSession()
let timeline = []
if (file) {
  const raw = await new Promise((resolve) => {
    const chunks = []
    createReadStream(file).pipe(createZstdDecompress())
      .on('data', (d) => chunks.push(d))
      .on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
  timeline = raw.trim().split('\n')
    .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

console.log('\n=== 会话事件 ===')
for (const e of timeline) {
  let x = ''
  if (e.type === 'request/header') x = '→ 请求 ' + e.data?.header?.config?.model
  if (e.type === 'model/selection') x = '→ 选择 ' + e.data?.model
  if (e.type === 'assistant/message') x = '→ 响应 ' + e.data?.message?.source?.model
  if (e.type === 'turn/end') x = '--- 回合结束 ---'
  if (x) console.log(' ', e.type, x)
}

const target = switches[0]?.to?.model
const selIdx = timeline.findIndex((e) => e.type === 'model/selection' && (!target || e.data?.model === target))
const endIdx = timeline.findIndex((e) => e.type === 'turn/end')

const checks = [
  ['诊断记录了切换', switches.length > 0],
  ['会话日志有对应 model/selection', selIdx >= 0],
  ['切换在回合结束之前（时序正确）', selIdx >= 0 && endIdx > selIdx],
  ['没有切换失败', failures.length === 0],
]
console.log('\n=== 判定 ===')
let ok = true
for (const [name, pass] of checks) {
  console.log(` ${pass ? '✅' : '❌'} ${name}`)
  if (!pass) ok = false
}
process.exit(ok ? 0 : 1)
