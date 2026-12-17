#!/usr/bin/env node
/**
 * 干净发布包烟测（不依赖作者 profile / 绝对路径 / 真实 API）：
 *   1. npm pack 两个包；
 *   2. 解包到临时 DSH_HOME 的 profile node_modules；
 *   3. 校验包内文件（prices/official、models.example.yaml、cordis.patch.yml、客户端 bundle）；
 *   4. 从解包后的入口执行 apply：零配置加载包内官方价 + 加载示例 models.yaml；
 *   5. 检查发布包里没有作者本机绝对路径。
 *
 * 用法：node scripts/smoke-clean-install.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, existsSync, symlinkSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_DIR = join(ROOT, 'packages', 'cost-ledger')
const CLIENT_DIR = join(ROOT, 'packages', 'cost-ledger-client')
const temp = mkdtempSync(join(tmpdir(), 'dsh-clean-install-'))
let failed = false
const log = (...args) => console.log(...args)
const check = (name, ok, detail = '') => {
  if (ok) log(`  ✅ ${name}`)
  else { failed = true; console.error(`  ❌ ${name}${detail ? `：${detail}` : ''}`) }
}

try {
  // 1. npm pack
  const pack = (dir) => {
    const out = execFileSync('npm', ['pack', '--pack-destination', temp, '--silent'], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split('\n').pop().trim()
    return join(temp, out)
  }
  const serverTgz = pack(SERVER_DIR)
  const clientTgz = pack(CLIENT_DIR)
  log(`打包：${serverTgz}\n      ${clientTgz}`)

  // 2. 解包成临时 profile
  const profileDir = join(temp, 'dsh-home', 'profiles', 'smoke')
  const scopeDir = join(profileDir, 'node_modules', '@wenxpro')
  mkdirSync(scopeDir, { recursive: true })
  const extract = (tgz, name) => {
    const dest = join(scopeDir, name)
    mkdirSync(dest, { recursive: true })
    execFileSync('tar', ['-xzf', tgz, '-C', dest, '--strip-components=1'])
    return dest
  }
  const serverDest = extract(serverTgz, 'dsh-cost-ledger')
  const clientDest = extract(clientTgz, 'dsh-cost-ledger-client')
  // 依赖用仓库已安装的 node_modules（离线烟测，不访问 registry）
  symlinkSync(join(SERVER_DIR, 'node_modules'), join(serverDest, 'node_modules'), 'dir')

  // 3. 包内容校验
  const serverPkg = JSON.parse(readFileSync(join(serverDest, 'package.json'), 'utf8'))
  const clientPkg = JSON.parse(readFileSync(join(clientDest, 'package.json'), 'utf8'))
  check('服务端包名/版本/许可', serverPkg.name === '@wenxpro/dsh-cost-ledger' && serverPkg.version === '0.1.0' && serverPkg.license === 'MIT')
  check('客户端包名/版本/许可', clientPkg.name === '@wenxpro/dsh-cost-ledger-client' && clientPkg.version === '0.1.0' && clientPkg.license === 'MIT')
  check('包内包含官方价表', existsSync(join(serverDest, 'prices', 'official', 'commandcode.json'))
    && existsSync(join(serverDest, 'prices', 'official', 'opencode-go.json')))
  check('包内包含模型目录示例', existsSync(join(serverDest, 'models.example.yaml')))
  check('包内包含 bundle patch 且包名一致',
    existsSync(join(serverDest, 'cordis.patch.yml'))
    && readFileSync(join(serverDest, 'cordis.patch.yml'), 'utf8').includes('@wenxpro/dsh-cost-ledger')
    && readFileSync(join(serverDest, 'cordis.patch.yml'), 'utf8').includes('@wenxpro/dsh-cost-ledger-client'))
  check('客户端 bundle 存在', existsSync(join(clientDest, 'lib', 'client.js')) && existsSync(join(clientDest, 'icon.svg')))

  // 4. 解包后的入口运行：零配置官方价 + 示例 catalogFile
  const smokeCode = `
    import { apply, EMBEDDED_OFFICIAL_PRICES_DIR } from './node_modules/@wenxpro/dsh-cost-ledger/src/index.js'
    import { readFileSync, existsSync } from 'node:fs'
    const listeners = []
    const ctx = {
      on(event, fn) { listeners.push({ event, fn }); return () => {} },
      effect() {}, inject() {},
      logger: { info() {}, warn() {}, error() {} },
      commands: { register() { return () => {} }, list() { return [] } },
    }
    const base = apply(ctx, { dryRun: true, flushIntervalMs: 0, timeZone: 'UTC' })
    if (base.rejected) throw new Error('base rejected: ' + JSON.stringify(base.rejected))
    const providers = base.snapshots.map((s) => s.provider)
    if (!providers.includes('commandcode') || !providers.includes('opencode-go') || !providers.includes('deepseek-account')) {
      throw new Error('embedded prices missing: ' + providers.join(','))
    }
    if (!existsSync(EMBEDDED_OFFICIAL_PRICES_DIR)) throw new Error('EMBEDDED_OFFICIAL_PRICES_DIR missing')
    const catalog = apply(ctx, {
      dryRun: true, flushIntervalMs: 0, timeZone: 'UTC',
      catalogFile: './node_modules/@wenxpro/dsh-cost-ledger/models.example.yaml',
      embeddedPrices: false,
    })
    if (catalog.rejected) throw new Error('catalog rejected: ' + JSON.stringify(catalog.rejected))
    const acme = catalog.snapshots.find((s) => s.provider === 'acme')
    if (!acme) throw new Error('catalog provider acme missing')
    if (acme.rules.length !== 5) throw new Error('acme rules expected 5, got ' + acme.rules.length)
    // 验证模型目录示例没有改动官方价 provider 的加载逻辑
    console.log(JSON.stringify({ baseProviders: providers.length, acmeRules: acme.rules.length }))
  `
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', smokeCode], {
    cwd: profileDir, encoding: 'utf8',
  })
  check('解包入口可零配置运行并加载示例目录', run.status === 0, (run.stderr || run.stdout || '').trim().slice(0, 400))
  if (run.status === 0) log(`  ℹ ${run.stdout.trim()}`)

  // 5. 发布包不含作者本机绝对路径
  const badPaths = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git') continue
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) { walk(p); continue }
      if (!/\.(js|mjs|cjs|json|ya?ml|md|txt)$/.test(name)) continue
      const text = readFileSync(p, 'utf8')
      if (/(?:\/Users\/[A-Za-z0-9_.-]+\/|\/Volumes\/[A-Za-z0-9_.-]+\/|\/home\/[A-Za-z0-9_.-]+\/)/.test(text)) badPaths.push(p)
    }
  }
  walk(serverDest)
  walk(clientDest)
  check('发布包不含作者本机绝对路径', badPaths.length === 0, badPaths.join(', '))
} finally {
  rmSync(temp, { recursive: true, force: true })
}

if (failed) {
  console.error('\n干净发布包烟测失败')
  process.exit(1)
}
console.log('\n干净发布包烟测通过')
