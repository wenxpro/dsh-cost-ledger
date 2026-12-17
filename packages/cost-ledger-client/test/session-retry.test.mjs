/**
 * 客户端取数行为：会话候选排序与逐个重试。
 *
 * `contract.test.mjs` 只验 bundle **形状**；这里验**行为**。
 *
 * 起因（真机 2026-12-14）：设置页报
 *   `读取 /ledger 失败: session "f025dc8e-…" is owned by subagent routing`
 * 原实现只取 `updatedAt` 最新的一条会话，撞上宿主拒绝执行命令的会话，
 * 整个面板就显示「读取失败」。
 *
 * 宿主判据在桌面端封闭 bundle 里，快照行没有公开字段能事先分辨，
 * 所以改成「按新到旧逐个试，直到成功」，并给 RPC 次数设上限。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

const registrations = []
globalThis.window = { __ModuleLoader__: { load: (r) => registrations.push(r) } }
globalThis.document = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild: () => {} },
}

const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (i) => [typeof i === 'function' ? i() : i, () => {}],
  useMemo: (f) => f(),
  useRef: (i) => ({ current: i }),
  useEffect: (fn) => { const c = fn(); if (typeof c === 'function') c() },
}
const seed = new Map([
  ['react', reactStub],
  ['@deepseek-ai/dsh-client-ui-primitives', { Button: (p) => ({ type: 'Button', props: p }) }],
])
const fakeRequire = (spec) => {
  if (!seed.has(spec)) throw new Error('require 越界: ' + spec)
  return seed.get(spec)
}
new Function('window', 'require', source)(globalThis.window, fakeRequire)
const exportsObj = registrations[0].factory(fakeRequire)

/** 驱动 apply，取出 readStatus。 */
function mount({ items, execute, locale = 'zh' }) {
  let readStatus = null
  const scope = {
    get: (name) => (name === 'sessions' ? { manager: { listSnapshotCache: { items } } } : undefined),
    remote: { commands: { execute } },
    slots: {
      inject: (_name, fn) => fn(),
      register: (def) => { if (def.name === 'settings.section') readStatus = def.inject().readStatus },
    },
  }
  exportsObj.apply({
    locale: {
      bind: () => (k) => k,
      register: () => {},
      getSnapshot: () => ({ active: locale }),
    },
    effect: (fn) => { if (typeof fn === 'function') fn() },
    inject: (_deps, cb) => cb(scope),
  })
  return readStatus
}

const OK = (text = JSON.stringify({ contract: 'dcl-panel/1', locale: 'zh' })) => ({
  ok: true, value: { result: { kind: 'success', text } },
})
const REJECT = (msg) => ({ ok: false, error: { message: msg } })

const failures = []
const check = (name, ok, detail) => { if (!ok) failures.push(detail ? name + ': ' + detail : name) }

const rows = [
  { sessionId: 'old', updatedAt: 100 },
  { sessionId: 'newest', updatedAt: 300 },
  { sessionId: 'middle', updatedAt: 200 },
]

// 1. 正常路径：只用最新的会话
{
  const tried = []
  const rs = mount({ items: rows, execute: async (sid) => { tried.push(sid); return OK() } })
  const r = await rs()
  check('正常：取到文本', r.kind === 'ok', JSON.stringify(r))
  check('正常：只用最新的会话', tried.length === 1 && tried[0] === 'newest', JSON.stringify(tried))
}

// 2. 第一个会话被宿主拒绝 → 换下一个（这次修复的核心）
{
  const tried = []
  const rs = mount({
    items: rows,
    execute: async (sid) => {
      tried.push(sid)
      if (sid === 'newest') return REJECT('session "newest" is owned by subagent routing')
      return OK()
    },
  })
  const r = await rs()
  check('重试：最终成功', r.kind === 'ok', JSON.stringify(r))
  check('重试：按新到旧试', JSON.stringify(tried) === JSON.stringify(['newest', 'middle']), JSON.stringify(tried))
  check('重试：用上的会话 id', r.sessionId === 'middle', String(r.sessionId))
}

// 3. 全部被拒 → 报最后一个原因 + 说明试过几个（中英文各一份）
{
  const rs = mount({ items: rows, execute: async () => REJECT('owned by subagent routing') })
  const r = await rs()
  check('全拒：kind=failed', r.kind === 'failed', JSON.stringify(r))
  check('全拒：带原因', /subagent routing/.test(String(r.detail)), String(r.detail))
  check('全拒：说明试过几个', /试过 3 个会话/.test(String(r.detail)), String(r.detail))

  const rsEn = mount({
    items: rows, locale: 'en',
    execute: async () => REJECT('owned by subagent routing'),
  })
  const rEn = await rsEn()
  check('全拒（英文）：说明试过几个', /\(tried 3 sessions\)/.test(String(rEn.detail)), String(rEn.detail))
  check('全拒（英文）：不含中文', !/[\u4e00-\u9fff]/.test(String(rEn.detail)), String(rEn.detail))
}

// 4. 候选上限：RPC 次数有界
{
  const many = Array.from({ length: 12 }, (_, i) => ({ sessionId: 's' + i, updatedAt: i }))
  const tried = []
  const rs = mount({ items: many, execute: async (sid) => { tried.push(sid); return REJECT('x') } })
  await rs()
  check('上限：最多试 5 个', tried.length === 5, String(tried.length))
  check('上限：从最新开始', tried[0] === 's11', tried[0])
}

// 5. 拿不到会话
{
  const rs = mount({ items: [], execute: async () => OK() })
  const r = await rs()
  check('无会话：no-session', r.kind === 'no-session', JSON.stringify(r))
}

// 6. 宿主内部结构变了 → 降级为 no-session，不崩
{
  const rs = mount({ items: undefined, execute: async () => OK() })
  const r = await rs()
  check('结构变化：no-session', r.kind === 'no-session', JSON.stringify(r))
}

// 7. 语言跟随宿主 locale：命令带 --locale，显式参数优先
{
  const lines = []
  const rs = mount({
    items: [{ sessionId: 'only', updatedAt: 1 }],
    locale: 'en',
    execute: async (sid, line) => { lines.push(line); return OK() },
  })
  await rs()
  check('locale：跟随宿主 en', lines[0] === '/ledger --json --locale en', lines[0])
  await rs('zh')
  check('locale：显式参数优先', lines[1] === '/ledger --json --locale zh', lines[1])
}

if (failures.length > 0) {
  console.error('FAIL')
  for (const f of failures) console.error('  - ' + f)
  process.exit(1)
}
console.log('PASS  客户端取数：候选排序、逐个重试、上限、全拒报错、降级')
