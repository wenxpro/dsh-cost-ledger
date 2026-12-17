/**
 * 客户端 bundle 契约验证。
 *
 * 宿主 `dsh-client-modules` 对 `./client` 的要求是：
 *   1. 一段脚本，调用 `window.__ModuleLoader__.load({id, factory})`
 *   2. `factory(require)` 返回 exports，exports 里必须有 `apply` 与 `inject`
 *   3. 只能 require 平台种子表里的模块（react 等）
 *   4. 不能在 module 顶层产生副作用之外的执行（惰性）
 *
 * 这里用一个假的 loader 跑一遍真实 bundle，验证形状而不是渲染结果。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const bundlePath = join(here, '..', 'lib', 'client.js')
const source = readFileSync(bundlePath, 'utf8')

const failures = []
const check = (name, ok, detail) => {
  if (ok) return
  failures.push(detail ? `${name}: ${detail}` : name)
}

// ── 1. 顶层不得出现 ESM 语法 ──
const esmHits = source.match(/^\s*(import|export)\s/mg)
check('bundle 是脚本而非 ESM（无顶层 import/export）', esmHits == null, String(esmHits))

// ── 2. 必须调用 __ModuleLoader__.load ──
check('调用 window.__ModuleLoader__.load', /window\.__ModuleLoader__\.load\(\{/.test(source))

// ── 3. 用假 loader 执行 ──
const requireLog = []
const registrations = []

globalThis.window = {
  __ModuleLoader__: {
    load: (registration) => registrations.push(registration),
  },
}

// 假的 react：只需要 createElement 与几个 hook。
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (initial) => ({ current: initial }),
  useEffect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanup() },
}

// 平台种子表里本包允许使用的模块（与前端 bundle 的静态表一致）。
const primitivesStub = {
  Button: (props) => ({ type: 'Button', props }),
}
const seed = new Map([
  ['react', reactStub],
  ['@deepseek-ai/dsh-client-ui-primitives', primitivesStub],
])
const fakeRequire = (spec) => {
  requireLog.push(spec)
  if (!seed.has(spec)) {
    throw new Error(`require("${spec}") missed the module table — not a platform seed word`)
  }
  return seed.get(spec)
}

// 在隔离的模块作用域里执行源代码。
new Function('window', 'require', source)(globalThis.window, fakeRequire)

check('至少登记一次', registrations.length === 1, `registered ${registrations.length}`)

const registration = registrations[0] ?? {}
check('登记 id 是包名', registration.id === '@wenxpro/dsh-cost-ledger-client', String(registration.id))
check('factory 是函数', typeof registration.factory === 'function')

let exportsObj
try {
  exportsObj = registration.factory(fakeRequire)
} catch (error) {
  failures.push(`factory 执行抛错: ${error?.message ?? error}`)
}

if (exportsObj != null) {
  check('导出 apply 函数', typeof exportsObj.apply === 'function', typeof exportsObj.apply)
  check('导出 inject 数组', Array.isArray(exportsObj.inject), typeof exportsObj.inject)

  const inject = exportsObj.inject ?? []
  check('inject 含 slots', inject.includes('slots'), JSON.stringify(inject))
  check('inject 含 locale', inject.includes('locale'), JSON.stringify(inject))
  check('inject 含 remote.commands', inject.includes('remote.commands'), JSON.stringify(inject))

  // 只允许平台种子表内的 require。
  const badRequires = requireLog.filter((spec) => !seed.has(spec))
  check('require 只命中平台种子表', badRequires.length === 0, JSON.stringify(badRequires))

  // 面板不再有按钮（刷新按钮去掉了，取数改为挂载时一次），
  // 所以不再 require ui-primitives——种子表留着，requireLog 里没有它是正常的。
}

if (failures.length > 0) {
  console.error('FAIL')
  for (const f of failures) console.error('  - ' + f)
  process.exit(1)
}

console.log('PASS  客户端 bundle 契约验证')
console.log(`  registration: ${registration.id}`)
console.log(`  inject: ${JSON.stringify(exportsObj.inject)}`)
console.log(`  require: ${JSON.stringify([...new Set(requireLog)])}`)
console.log(`  导出: ${Object.keys(exportsObj).join(', ')}`)
