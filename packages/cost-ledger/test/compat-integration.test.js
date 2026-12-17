/**
 * AC-COMPAT-01 集成层：用真实 JSON backend 打开 domain。
 *
 * 与 `compat.test.js` 的区别：那里只验**声明**（`defineDomain` 的规则），
 * 这里用真实 backend + `DomainFacility` 跑完整加载路径：
 *
 *   ① 已登记的旧版本可读，且**不被重写**；
 *   ② per-record 布局下，不被接受版本的单条记录被当成不存在（契约如此）；
 *   ③ single 布局下，高版本显式报 `version-mismatch`。
 *
 * ② 的「静默跳过」比报错更需要测：它意味着一个高版本记录会**安静消失**，
 * 而不是把整个单元炸掉。契约见 `dsh-storage/lib/types/backend.d.ts:31-33`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

/**
 * 依赖解析：`dsh-storage-json` 是宿主 profile 里的包，本仓库不声明它
 * （registry 上的版本是另一代 `0.0.1-rc.1`，拉进来反而制造版本分裂）。
 *
 * 因此按优先级找：
 *   1. 本包自己的 node_modules（CI 里只有 storage / storage-domain）；
 *   2. 宿主 profile 的 node_modules（本地开发环境）。
 *
 * **找不到 json backend 时整组跳过并说明原因**——不能静默通过，
 * 那会让「没跑」看起来像「跑过了」。
 */
const BASES = [
  import.meta.url,
  join(process.env.DSH_HOME ?? join(process.env.HOME ?? '', '.dsh'), 'profiles', 'node_modules', 'noop.js'),
  join(process.cwd(), 'node_modules', 'noop.js'),
]

const resolvePkg = (name) => {
  for (const base of BASES) {
    try {
      return createRequire(base)(name)
    } catch { /* 试下一个 */ }
  }
  return null
}

const storagePkg = resolvePkg('@deepseek-ai/dsh-storage')
const jsonPkg = resolvePkg('@deepseek-ai/dsh-storage-json')
const domainPkg = resolvePkg('@deepseek-ai/dsh-storage-domain')
const zodPkg = resolvePkg('zod')

const SKIP = !storagePkg || !jsonPkg || !domainPkg || !zodPkg
  ? `缺宿主包（storage=${!!storagePkg} json=${!!jsonPkg} domain=${!!domainPkg} zod=${!!zodPkg}）`
  : false

// 缺包时不执行任何用例：下方用例统一带 `{ skip: SKIP }`，跳过原因直接体现在 TAP 输出里。
// 不再额外注册一条「跳过」用例——那会让测试总数随环境变化（CI=1086、本地=1085），
// 导致 check-facts 的测试项数对账漂移。

const { BackendRegistry } = storagePkg ?? {}
const { JsonStorageBackend } = jsonPkg ?? {}
const { DomainFacility, defineDomain, domainTable } = domainPkg ?? {}
const { z } = zodPkg ?? {}
const needsPkgs = SKIP ? { skip: SKIP } : {}

/** 每个测试一个独立根目录，避免互相干扰。 */
function harness() {
  const root = mkdtempSync(join(tmpdir(), 'compat-'))
  const registry = new BackendRegistry()
  registry.register('json', new JsonStorageBackend(root))
  // `DomainFacility` 只用到 `ctx.storage.backend.get(name)`；
  // 不必构造完整 `Storage`（那是 cordis Service，需要真 ctx）。
  const ctx = {
    storage: { backend: registry },
    effect: (f) => { const off = f(); return off ?? (() => {}) },
    inject: () => {},
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  return {
    root,
    ctx,
    facility: () => new DomainFacility(ctx, { backend: 'json', routes: {} }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

const rowSpec = (over = {}) => defineDomain({
  name: 'compat_probe',
  version: 2,
  compatibleVersions: [1],
  layout: 'per-record',
  tables: {
    rows: domainTable(z.object({
      id: z.string(),
      // 新字段一律可选——「旧数据可读」的具体形态
      note: z.string().optional(),
    })),
  },
  ...over,
})

/* ── ① 旧版本可读且不被重写 ───────────────────────────── */

test('compatibleVersions 内的旧版本可读', needsPkgs, async () => {
  const h = harness()
  try {
    const dir = join(h.root, 'compat_probe', 'rows')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ version: 1, record: { id: 'a' } }))

    const domain = await h.facility().open(rowSpec())
    assert.deepEqual(domain.table('rows').get('a'), { id: 'a' })
    await domain.close()
  } finally {
    h.cleanup()
  }
})

test('读旧版本不重写磁盘（版本戳保持 1）', needsPkgs, async () => {
  const h = harness()
  try {
    const file = join(h.root, 'compat_probe', 'rows', 'a.json')
    mkdirSync(join(h.root, 'compat_probe', 'rows'), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 1, record: { id: 'a' } }))
    const before = readFileSync(file, 'utf8')

    const domain = await h.facility().open(rowSpec())
    domain.table('rows').get('a')
    await domain.close()

    assert.equal(readFileSync(file, 'utf8'), before, '读操作不该改动文件')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 1)
  } finally {
    h.cleanup()
  }
})

test('写旧记录时只改被写的那一条，其他保留原版本', needsPkgs, async () => {
  const h = harness()
  try {
    const dir = join(h.root, 'compat_probe', 'rows')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ version: 1, record: { id: 'a' } }))
    writeFileSync(join(dir, 'b.json'), JSON.stringify({ version: 1, record: { id: 'b' } }))

    const domain = await h.facility().open(rowSpec())
    await domain.table('rows').put('c', { id: 'c' })
    await domain.close()

    assert.equal(JSON.parse(readFileSync(join(dir, 'a.json'), 'utf8')).version, 1, 'a 未被重写')
    assert.equal(JSON.parse(readFileSync(join(dir, 'b.json'), 'utf8')).version, 1, 'b 未被重写')
    assert.equal(JSON.parse(readFileSync(join(dir, 'c.json'), 'utf8')).version, 2, '新写入用当前版本')
  } finally {
    h.cleanup()
  }
})

test('最小旧行（只有必填字段）能被当前 schema 解析', needsPkgs, async () => {
  const h = harness()
  try {
    const dir = join(h.root, 'compat_probe', 'rows')
    mkdirSync(dir, { recursive: true })
    // 不带 note（后来才加的字段）
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ version: 1, record: { id: 'a' } }))
    const domain = await h.facility().open(rowSpec())
    assert.deepEqual(domain.table('rows').get('a'), { id: 'a' })
    await domain.close()
  } finally {
    h.cleanup()
  }
})

/* ── ② per-record：高版本文档被当成不存在 ─────────────── */

test('高版本文档在 per-record 布局下被静默屏蔽，不炸整个单元', needsPkgs, async () => {
  const h = harness()
  try {
    const dir = join(h.root, 'compat_probe', 'rows')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ version: 1, record: { id: 'a' } }))
    writeFileSync(join(dir, 'b.json'), JSON.stringify({ version: 99, record: { id: 'b' } }))

    const domain = await h.facility().open(rowSpec())
    const keys = [...domain.table('rows').keys()]
    assert.deepEqual(keys, ['a'], '低版本仍在，高版本不可见')
    assert.equal(domain.table('rows').get('b'), undefined)
    await domain.close()
  } finally {
    h.cleanup()
  }
})

test('屏蔽是「当它不存在」，不是删除文件', needsPkgs, async () => {
  const h = harness()
  try {
    const file = join(h.root, 'compat_probe', 'rows', 'b.json')
    mkdirSync(join(h.root, 'compat_probe', 'rows'), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 99, record: { id: 'b' } }))

    const domain = await h.facility().open(rowSpec())
    domain.table('rows').get('b')
    await domain.close()

    assert.equal(existsSync(file), true, '文件应仍在——数据没被销毁，只是读不到')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 99)
  } finally {
    h.cleanup()
  }
})

/* ── ③ single 布局：高版本显式报错 ────────────────────── */

test('single 布局下高版本报 version-mismatch', needsPkgs, async () => {
  const h = harness()
  try {
    const spec = defineDomain({
      name: 'compat_single',
      version: 2,
      compatibleVersions: [1],
      layout: 'single',
      tables: { rows: domainTable(z.object({ id: z.string() })) },
    })

    // 先用后端自己写一份正确格式的单元，再改写版本戳——免得手猜布局。
    const d0 = await h.facility().open(spec)
    await d0.table('rows').put('x', { id: 'x' })
    await d0.close()

    const file = join(h.root, 'compat_single.json')
    assert.equal(existsSync(file), true, 'single 布局写在 <root>/<name>.json')
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    // 版本在 unit.version（json backend 的 parse 读 unit header）
    writeFileSync(file, JSON.stringify({ ...doc, unit: { ...doc.unit, version: 99 } }))

    await assert.rejects(
      () => h.facility().open(spec),
      (err) => {
        assert.equal(err.code, 'version-mismatch')
        assert.match(err.message, /99/)
        return true
      },
    )
  } finally {
    h.cleanup()
  }
})

test('single 布局兼容版本可读', needsPkgs, async () => {
  const h = harness()
  try {
    const spec = defineDomain({
      name: 'compat_single',
      version: 2,
      compatibleVersions: [1],
      layout: 'single',
      tables: { rows: domainTable(z.object({ id: z.string() })) },
    })
    const d0 = await h.facility().open(spec)
    await d0.table('rows').put('x', { id: 'x' })
    await d0.close()

    const file = join(h.root, 'compat_single.json')
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...doc, unit: { ...doc.unit, version: 1 } }))

    const d1 = await h.facility().open(spec)
    assert.deepEqual(d1.table('rows').get('x'), { id: 'x' })
    await d1.close()
  } finally {
    h.cleanup()
  }
})

/* ── ④ 记录形状不符 ───────────────────────────────────── */

test('记录不符合当前 schema 时，open 拒绝（默认 invalidRecords）', needsPkgs, async () => {
  const h = harness()
  try {
    const dir = join(h.root, 'compat_probe', 'rows')
    mkdirSync(dir, { recursive: true })
    // id 是必填字符串，这里给数字
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ version: 2, record: { id: 123 } }))

    await assert.rejects(() => h.facility().open(rowSpec()))
  } finally {
    h.cleanup()
  }
})

test('声明 invalidRecords: backup-and-skip 时坏记录被跳过，其余可读', needsPkgs, async () => {
  const h = harness()
  try {
    const dir = join(h.root, 'compat_probe', 'rows')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ version: 2, record: { id: 123 } }))
    writeFileSync(join(dir, 'ok.json'), JSON.stringify({ version: 2, record: { id: 'ok' } }))

    const domain = await h.facility().open(rowSpec({ invalidRecords: 'backup-and-skip' }))
    const keys = [...domain.table('rows').keys()]
    assert.deepEqual(keys, ['ok'], '坏记录被移走，好记录保留')
    await domain.close()
  } finally {
    h.cleanup()
  }
})
