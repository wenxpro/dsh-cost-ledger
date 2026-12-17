/**
 * 价格缓存文件。
 *
 * 重点覆盖两类事故：
 *   - 文件被用户手工改过，插件却用旧内存覆盖它
 *   - 读到坏 JSON 时静默当成空，掩盖用户的编辑错误
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  readPriceCache, upsertPriceCache, isExternallyModified, writePriceCache, cacheRatesOf,
} from '../src/pricing/price-cache-file.js'

const ENTRY = { provider: 'p', url: 'https://x', fetchedAt: '2026-12-02T00:00:00Z', rates: { m: { input: 1 } } }

/* ── 读 ───────────────────────────────────────────────── */

test('未配置路径时返回空数组', () => {
  assert.deepEqual(readPriceCache(''), { ok: true, entries: [] })
})

test('文件不存在视为没有缓存，不是错误', () => {
  const r = readPriceCache('/x', {
    readFile: () => { const e = new Error('nope'); e.code = 'ENOENT'; throw e },
  })
  assert.equal(r.ok, true)
  assert.deepEqual(r.entries, [])
})

test('其它读取错误要报出来', () => {
  const r = readPriceCache('/x', {
    readFile: () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e },
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICE_CACHE_UNREADABLE')
})

test('坏 JSON 报错而不是当成空——静默变空会掩盖用户的编辑错误', () => {
  const r = readPriceCache('/x', { readFile: () => '{ 这不是 json' })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PRICE_CACHE_BAD_JSON')
})

test('顶层不是数组时报错', () => {
  const r = readPriceCache('/x', { readFile: () => '{"providers":{}}' })
  assert.equal(r.code, 'PRICE_CACHE_SHAPE')
})

test('缺 provider 或 rates 的条目整份拒绝', () => {
  assert.equal(readPriceCache('/x', { readFile: () => '[{"rates":{}}]' }).code, 'PRICE_CACHE_SHAPE')
  assert.equal(readPriceCache('/x', { readFile: () => '[{"provider":"p"}]' }).code, 'PRICE_CACHE_SHAPE')
})

test('读入时带上 mtime，供后续冲突检测', () => {
  const r = readPriceCache('/x', {
    readFile: () => JSON.stringify([ENTRY]),
    stat: () => ({ mtimeMs: 1000 }),
  })
  assert.equal(r.mtimeMs, 1000)
  assert.equal(r.entries.length, 1)
})

test('stat 失败不影响读取成功', () => {
  const r = readPriceCache('/x', {
    readFile: () => JSON.stringify([ENTRY]),
    stat: () => { throw new Error('gone') },
  })
  assert.equal(r.ok, true)
})

/* ── 合并 ─────────────────────────────────────────────── */

test('同 provider 整条替换', () => {
  const out = upsertPriceCache([ENTRY], { provider: 'p', rates: { m: { input: 2 } } })
  assert.equal(out.length, 1)
  assert.equal(out[0].rates.m.input, 2)
})

test('刷新一家不会清掉别家', () => {
  const other = { provider: 'q', rates: { n: { input: 5 } } }
  const out = upsertPriceCache([ENTRY, other], { provider: 'p', rates: { m: { input: 2 } } })
  assert.equal(out.length, 2)
  assert.equal(out.find((e) => e.provider === 'q').rates.n.input, 5)
})

test('新增 provider 时追加', () => {
  const out = upsertPriceCache([ENTRY], { provider: 'new', rates: {} })
  assert.equal(out.length, 2)
})

/* ── 外部修改检测 ─────────────────────────────────────── */

test('没有 mtime 时不判为冲突', () => {
  assert.equal(isExternallyModified(undefined, 5000), false)
})

test('mtime 前进则判为外部修改', () => {
  assert.equal(isExternallyModified(1000, 2000), true)
})

test('mtime 未变不是冲突', () => {
  assert.equal(isExternallyModified(1000, 1000), false)
})

test('mtime 相同毫秒内的写入不算冲突（容忍精度差）', () => {
  assert.equal(isExternallyModified(1000, 1000.6), false)
})

/* ── 写 ───────────────────────────────────────────────── */

test('没有配置路径时不写', async () => {
  const r = await writePriceCache('', [])
  assert.equal(r.code, 'PRICE_CACHE_NO_PATH')
})

test('宿主没提供原子写时用自己的原子替换（不是普通写）', async () => {
  // 回退实现用「同目录临时文件 + rename」，语义等价于宿主的原子替换；
  // 绝不回退到 fs.writeFile —— 那会留下半截文件。
  const { mkdtemp, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'pc-'))
  const target = join(dir, 'prices.json')

  const r = await writePriceCache(target, [ENTRY], {})
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), [ENTRY])

  // 临时文件不应残留
  const { readdir } = await import('node:fs/promises')
  assert.deepEqual((await readdir(dir)).filter((f) => f.endsWith('.tmp')), [])
})

test('写入内容是可读的 JSON 数组', async () => {
  let written = null
  const r = await writePriceCache('/x', [ENTRY], {
    writeFileAtomic: async (path, text) => { written = text },
  })
  assert.equal(r.ok, true)
  assert.deepEqual(JSON.parse(written), [ENTRY])
})

test('默认权限 0600——价表属于用户私有', async () => {
  let mode = null
  await writePriceCache('/x', [], { writeFileAtomic: async (p, t, o) => { mode = o.mode } })
  assert.equal(mode, 0o600)
})

test('写入异常不冒泡', async () => {
  const r = await writePriceCache('/x', [], {
    writeFileAtomic: async () => { throw new Error('disk full') },
  })
  assert.equal(r.code, 'PRICE_CACHE_WRITE_FAILED')
  assert.match(r.detail, /disk full/)
})

/* ── 降成快照输入 ─────────────────────────────────────── */

test('只取 provider 与 rates，不带元数据进快照', () => {
  const out = cacheRatesOf([ENTRY])
  assert.deepEqual(out, [{ provider: 'p', rates: { m: { input: 1 } } }])
})

test('脏条目被跳过而不是整份失败', () => {
  const out = cacheRatesOf([ENTRY, null, { provider: 'x' }, { provider: 'y', rates: {} }])
  assert.equal(out.length, 2)
})
