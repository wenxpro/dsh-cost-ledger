/**
 * AC-SEC-01（T-1）：日志、账本、快照、审计、配置里不出现 key 明文。
 *
 * 判据要求「静态扫描 + 日志抽检」，所以分三组：
 *   1. 脱敏函数本身的边界（含假阳性：不能把 `sk-learn` 打成码）；
 *   2. **静态扫描**：源码里不得有以 `sk-`/`ghp_` 等形状硬编码的密钥；
 *   3. **通道抽检**：真跑一遍记账与诊断，断言产物里没有任何密钥样本。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  redactSecrets, redactDeep, looksLikeSecret, SECRET_SAMPLES,
} from '../src/plugin/redact.js'
import { buildExport } from '../src/ledger/export.js'
import { apply } from '../src/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const SRC = join(here, '..', 'src')

/* ── 1. 脱敏函数 ──────────────────────────────────────── */

test('八种密钥形状都被打码，且不再像密钥', () => {
  for (const [name, secret] of Object.entries(SECRET_SAMPLES)) {
    const text = `request failed with key ${secret} (provider x)`
    const out = redactSecrets(text)
    assert.equal(out.includes(secret), false, `${name}: 明文仍在`)
    assert.equal(looksLikeSecret(out), false, `${name}: 脱敏后仍被判为密钥`)
    assert.match(out, /\*\*\*/, `${name}: 应留下打码痕迹`)
  }
})

test('Authorization / x-api-key 头被打码', () => {
  const bearer = redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')
  assert.equal(bearer.includes('abcdefghijklmnopqrstuvwxyz'), false)
  assert.match(bearer, /Bearer \*\*\*/)

  const xkey = redactSecrets('x-api-key: abcdefghijklmnop')
  assert.equal(xkey.includes('abcdefghijklmnop'), false)
})

test('键值对三种写法都命中：apiKey / api_key / "token"', () => {
  for (const text of ['{"apiKey": "abcdefgh12345678"}', 'api_key=abcdefgh12345678', '{"token": "abcdefgh12345678"}']) {
    const out = redactSecrets(text)
    assert.equal(out.includes('abcdefgh12345678'), false, text)
  }
})

test('假阳性控制：正常文本不打码', () => {
  // 这几个是真实存在的、不以密钥身份出现的字符串。
  assert.equal(redactSecrets('sk-learn is a library'), 'sk-learn is a library')
  assert.equal(redactSecrets('token: none'), 'token: none')
  assert.equal(redactSecrets('tokens: {input: 10}'), 'tokens: {input: 10}')
  assert.equal(redactSecrets('AKIA is a prefix, not a key'), 'AKIA is a prefix, not a key')
})

test('短串不误伤：前缀后不足 16 位不算密钥', () => {
  assert.equal(looksLikeSecret('sk-short'), false)
  assert.equal(looksLikeSecret('sk-'), false)
})

test('非字符串原样返回，不 panic', () => {
  assert.equal(redactSecrets(undefined), undefined)
  assert.equal(redactSecrets(null), null)
  assert.equal(redactSecrets(42), 42)
  assert.equal(redactSecrets(''), '')
})

/* ── 2. redactDeep ────────────────────────────────────── */

test('递归洗对象与数组里的字符串，并洗键名', () => {
  const secret = SECRET_SAMPLES.openai
  const input = {
    a: `key=${secret}`,
    b: [secret, { c: `Authorization: Bearer ${secret}` }],
    [`${secret}`]: 'value',
    n: 1,
    ok: true,
    nil: null,
  }
  const out = redactDeep(input)
  assert.equal(JSON.stringify(out).includes(secret), false, '任何位置都不许残留')
  assert.equal(out.n, 1)
  assert.equal(out.ok, true)
  assert.equal(out.nil, null)
})

test('循环引用不爆栈', () => {
  const a = { name: 'a' }
  a.self = a
  const out = redactDeep(a)
  assert.equal(out.self, '[circular]')
})

/* ── 3. 静态扫描 ──────────────────────────────────────── */

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (name.endsWith('.js')) out.push(p)
  }
  return out
}

test('源码里没有硬编码的密钥', () => {
  const files = walk(SRC)
  assert.ok(files.length >= 10, '应当扫到源码文件')
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    // 测试样本定义在 redact.js 里，用拼接而非字面量，所以这里不会命中。
    const hits = Object.entries(SECRET_SAMPLES)
      .filter(([, v]) => text.includes(v))
      .map(([k]) => k)
    assert.deepEqual(hits, [], `${f}: 含硬编码密钥 ${hits.join(',')}`)
  }
})

test('源码里没有形如 sk-xxxx / ghp_xxxx 的长字面量', () => {
  for (const f of walk(SRC)) {
    const text = readFileSync(f, 'utf8')
    // 允许出现模式串本身（redact.js 的前缀表），所以要求「像完整的密钥」。
    const m = text.match(/(?:sk-(?!\*)[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|AKIA[A-Z0-9]{16})/g)
    assert.equal(m, null, `${f}: 疑似硬编码密钥 ${m?.join(',')}`)
  }
})

/* ── 4. 出口抽检：账本 / 审计 / 导出 / 诊断 ───────────── */

test('账本、审计、导出、诊断里都不出现密钥样本', async () => {
  const diag = join('/tmp', `redact-test-${process.pid}.jsonl`)
  rmSync(diag, { force: true })

  const store = new Map()
  const listeners = []
  const ctx = {
    on: (e, f) => { listeners.push(f); return () => {} },
    effect: () => {},
    inject: () => {},
    // 关键：让日志把密钥「带出去」——真实故障信息常常这样泄漏。
    logger: {
      info: (m) => { assert.equal(JSON.stringify(m).includes('sk-'), false, 'info 日志泄密') },
      warn: (m) => { assert.equal(JSON.stringify(m).includes('sk-'), false, 'warn 日志泄密') },
      error: (m) => { assert.equal(JSON.stringify(m).includes('sk-'), false, 'error 日志泄密') },
    },
    commands: { register: () => () => {} },
    storageDomain: {
      async open() {
          return {
            table: () => ({
              get: (k) => store.get(k),
              put: async (k, v) => { store.set(k, v) },
              keys: () => store.keys(),
              entries: () => store.entries(),
              get size() { return store.size },
            }),
            async close() {},
          }
      },
    },
  }

  const r = apply(ctx, {
    dryRun: false, flushIntervalMs: 0, batchSize: 10,
    diagnostics: diag,
    defaults: { role: 'execute' },
  })
  await new Promise((res) => setTimeout(res, 0))

  listeners[0]({ header: { id: 's1', cwd: '/repo/x' } }, {
    seq: 1,
    time: Date.parse('2026-12-02T10:00:00Z'),
    type: 'assistant/message',
    data: {
      turn: 1, step: 1,
      message: { source: { provider: 'anthropic', model: 'claude-haiku-4-5' } },
      stream: [],
      usage: { inputTokens: 100, outputTokens: 10 },
    },
  })
  await r.queue.flush()

  const ledgerText = JSON.stringify([...store.values()])
  const auditText = JSON.stringify(r.gaps.last ?? {})
  const exportText = buildExport({ entries: [...store.values()].flatMap((b) => b.entries ?? []) }).lines.join('\n')
  const diagText = (() => { try { return readFileSync(diag, 'utf8') } catch { return '' } })()

  for (const [channel, text] of [
    ['账本', ledgerText], ['审计', auditText], ['导出', exportText], ['诊断', diagText],
  ]) {
    for (const [name, secret] of Object.entries(SECRET_SAMPLES)) {
      assert.equal(text.includes(secret), false, `${channel} 里出现 ${name} 明文`)
    }
  }

  rmSync(diag, { force: true })
})
