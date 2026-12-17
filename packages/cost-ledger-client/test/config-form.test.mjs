/**
 * ADR-0018：客户端通过宿主 configForms 读写 policy.mode/lock 的接缝。
 *
 * 验证：
 *   1. readStatus 附带当前 config form 快照（status/writable/revision）；
 *   2. subscribePolicyForm 转发订阅并可释放；
 *   3. savePolicy 带 revision 调用 config form 的 mutate；
 *   4. 宿主无 configForms 服务时降级为 null/false（面板仍可只读渲染）。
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
  useEffect: (fn) => { const c = fn(); if (typeof c === 'function') c() },
}
const fakeRequire = (spec) => {
  if (spec === 'react') return reactStub
  throw new Error('require 越界: ' + spec)
}
new Function('window', 'require', source)(globalThis.window, fakeRequire)
const exportsObj = registrations[0].factory(fakeRequire)

const failures = []
const check = (name, ok, detail) => { if (!ok) failures.push(detail ? name + ': ' + detail : name) }

let lastRegistered = []

function mount({ forms = undefined } = {}) {
  let slotDef = null
  lastRegistered = []
  const scope = {
    get: (name) => {
      if (name === 'configForms') return forms
      if (name === 'sessions') {
        return { manager: { listSnapshotCache: { items: [{ sessionId: 's1', updatedAt: 1 }] } } }
      }
      return undefined
    },
    remote: {
      commands: {
        execute: async () => ({
          ok: true,
          value: { result: { kind: 'success', text: JSON.stringify({ contract: 'dcl-panel/2', locale: 'zh' }) } },
        }),
      },
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (def, component) => {
        lastRegistered.push({ def, component })
        if (def.name === 'settings.section') slotDef = def
      },
    },
  }
  exportsObj.apply({
    locale: {
      bind: () => (k) => k,
      register: () => {},
      getSnapshot: () => ({ active: 'zh' }),
    },
    effect: (fn) => { if (typeof fn === 'function') fn() },
    inject: (_deps, cb) => cb(scope),
  })
  return slotDef?.inject?.() ?? {}
}

{
  const calls = { get: [], subscribe: [], mutate: [], unsubscribe: 0 }
  let listener = null
  const snapshot = { status: 'ready', writable: true, revision: 9, value: { policy: { mode: 'auto' } } }
  const form = {
    getSnapshot: () => snapshot,
    subscribe: (fn) => { calls.subscribe.push(fn); listener = fn; return () => { calls.unsubscribe += 1 } },
    mutate: async (ops, revision) => { calls.mutate.push({ ops, revision }); return true },
  }
  const face = mount({
    forms: {
      get: (ns) => { calls.get.push(ns); return form },
    },
  })
  const sectionEntry = lastRegistered.find((e) => e.def.name === 'settings.section')
  const iconEntry = lastRegistered.find((e) => e.def.name === 'settings.section.icon')
  check('注册设置导航图标且与 section 同 id',
    sectionEntry?.def.id === 'cost-ledger' && iconEntry?.def.id === sectionEntry?.def.id
    && iconEntry?.def.order === sectionEntry?.def.order && typeof iconEntry?.component === 'function',
    JSON.stringify(lastRegistered.map((e) => e.def.name)))
  const status = await face.readStatus('zh')
  check('readStatus 正常返回', status.kind === 'ok', JSON.stringify(status))
  check('读取命名空间 cost-ledger', calls.get.length > 0 && calls.get.every((ns) => ns === 'cost-ledger'), JSON.stringify(calls.get))
  check('附带 config form 快照',
    status.form?.status === 'ready' && status.form?.writable === true && status.form?.revision === 9,
    JSON.stringify(status.form))

  const seen = []
  const off = face.subscribePolicyForm(() => seen.push('changed'))
  check('订阅 config form 变化', calls.subscribe.length === 1 && typeof listener === 'function')
  listener()
  check('订阅回调被调用', seen.length === 1, JSON.stringify(seen))
  off()
  check('取消订阅可释放', calls.unsubscribe === 1, String(calls.unsubscribe))

  const ops = [
    { op: 'set', path: ['policy', 'mode'], value: 'locked' },
    { op: 'set', path: ['policy', 'lock'], value: { execute: 'hy4-flash' } },
  ]
  const accepted = await face.savePolicy(ops, 9)
  check('保存返回宿主结果', accepted === true)
  check('写操作带 revision 透传 mutate',
    calls.mutate.length === 1 && calls.mutate[0].revision === 9
    && JSON.stringify(calls.mutate[0].ops) === JSON.stringify(ops),
    JSON.stringify(calls.mutate))
}

{
  const face = mount({})
  const status = await face.readStatus('zh')
  check('无 configForms 时仍能读取状态', status.kind === 'ok' && status.form === null, JSON.stringify(status))
  check('无 configForms 时保存返回 false', (await face.savePolicy([], 1)) === false)
  const off = face.subscribePolicyForm(() => {})
  check('无 configForms 时订阅返回可调用释放', typeof off === 'function')
  off()
}

if (failures.length > 0) {
  console.error('FAIL')
  for (const f of failures) console.error('  - ' + f)
  process.exit(1)
}
console.log('PASS  客户端配置表单：读取快照、订阅、带 revision 写入、无服务降级')
