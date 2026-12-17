/**
 * 真机 UI 验证：启动 dsh web profile 后，用 CDP 走
 * 「设置 → 成本账本」，断言面板拿到 `/ledger --json` 的结构化数据并渲染出收益卡。
 *
 * 前置：
 *   1. dsh web profile 已启动，日志里有一行 `dsh web: http://.../?token=...`
 *   2. 该 profile 加载了 cost-ledger（宿主）与 cost-ledger-client（界面）
 *   3. Chrome 以 `--remote-debugging-port=9222` 启动，并打开上面的 URL
 *
 * 用法：
 *   DCL_URL='http://127.0.0.1:3080/?token=...' \
 *   node packages/cost-ledger-client/test/verify-in-browser.mjs
 *
 * 退出码 0 = 设置分区渲染且 `dcl-panel/1` 面板正常显示（收益卡 + 折叠诊断）。
 */
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const authUrl = process.env.DCL_URL
if (!authUrl) {
  console.error('缺少 DCL_URL，例如 DCL_URL="http://127.0.0.1:3080/?token=..."')
  process.exit(2)
}

const profileDir = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles')
const wsModule = pathToFileURL(join(profileDir, 'node_modules', 'ws', 'index.js')).href
const { default: WebSocket } = await import(wsModule)

const CDP = process.env.DCL_CDP ?? 'http://127.0.0.1:9222'
const SHOT = process.env.DCL_SHOT ?? '/tmp/dsh-cost-ledger-ui.png'

const list = await (await fetch(`${CDP}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1:3080'))
if (!page) {
  console.error('没找到 dsh web 页面目标；请先启动 Chrome 并打开 dsh web 的 URL')
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
let nextId = 1
const pending = new Map()
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
  setTimeout(() => reject(new Error(`CDP 超时: ${method}`)), 20000)
})
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString())
  if (msg.id == null) return
  const p = pending.get(msg.id)
  pending.delete(msg.id)
  if (msg.error) p?.reject(new Error(msg.error.message))
  else p?.resolve(msg.result)
})

await new Promise((resolve) => { ws.on('open', resolve); setTimeout(resolve, 8000) })
await send('Runtime.enable')
await send('Page.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Page.navigate', { url: authUrl })
await new Promise((r) => setTimeout(r, 10000))

const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) return { __threw: result.exceptionDetails.text }
  return result.result.value
}
const clickAt = async (x, y) => {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}

// 关掉可能存在的阻塞弹窗（版本更新 / Preview Notice）。
// 不处理它时，设置入口点不开，表现为「槽位未注册」——一次真实的误判。
async function dismissBlockingModal() {
  const btn = await evaluate(`(() => {
    for (const el of document.querySelectorAll('button')) {
      const text = (el.textContent || '').trim()
      if (!/^(Continue|Got it|OK|知道了|继续)$/.test(text)) continue
      const r = el.getBoundingClientRect()
      if (r.width === 0) continue
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text }
    }
    return null
  })()`)
  if (btn) {
    await clickAt(btn.x, btn.y)
    await new Promise((r) => setTimeout(r, 1200))
    return btn.text
  }
  return null
}
const dismissed = await dismissBlockingModal()
console.log('阻塞弹窗:', dismissed ?? '（无）')

// 展开侧边栏（收起时账户菜单在负坐标，点不到）。
await clickAt(26, 25)
await new Promise((r) => setTimeout(r, 800))

const account = await evaluate(`(() => {
  const b = [...document.querySelectorAll('button')].find(b => /account menu/i.test(b.getAttribute('aria-label') || ''))
  if (!b) return null
  const r = b.getBoundingClientRect()
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
})()`)
if (account) await clickAt(account.x, account.y)
await new Promise((r) => setTimeout(r, 1200))

const settings = await evaluate(`(() => {
  for (const el of document.querySelectorAll('[role=menuitem],button,a')) {
    if (!/^Settings|^设置/.test((el.textContent || '').trim())) continue
    const r = el.getBoundingClientRect()
    if (r.width === 0) continue
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  }
  return null
})()`)
if (settings) await clickAt(settings.x, settings.y)
await new Promise((r) => setTimeout(r, 2000))

const nav = await evaluate(`(() => {
  for (const el of document.querySelectorAll('button,[role=tab],[role=button],a')) {
    if (!/成本账本|Cost ledger/.test(el.textContent || '')) continue
    const r = el.getBoundingClientRect()
    if (r.width === 0) continue
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  }
  return null
})()`)
if (!nav) {
  console.error('FAIL 设置导航里没有「成本账本」——客户端槽位未注册')
  process.exit(1)
}
await clickAt(nav.x, nav.y)
await new Promise((r) => setTimeout(r, 1500))

const after = await evaluate(`(() => {
  const s = document.querySelector('.dcl-section')
  return {
    notice: s?.querySelector('.dcl-notice')?.textContent ?? null,
    hasGain: s?.querySelector('.dcl-gain') != null,
    hasDiag: s?.querySelector('.dcl-diag') != null,
    gain: s?.querySelector('.dcl-gain')?.textContent?.slice(0, 500) ?? null,
    error: s?.querySelector('.dcl-error')?.textContent ?? null,
  }
})()`)

const shot = await send('Page.captureScreenshot', { format: 'png' })
writeFileSync(SHOT, Buffer.from(shot.data, 'base64'))

console.log('分区导航 : 找到')
console.log('提示     :', after.notice ?? '（无）')
console.log('有收益卡 :', after.hasGain)
console.log('有诊断折叠:', after.hasDiag)
console.log('截图     :', SHOT)
if (after.gain) console.log('收益卡   :', after.gain)

ws.terminate()
const ok = after.hasGain === true && after.hasDiag === true && after.error == null
console.log(ok ? '\nPASS  M1 界面已在真机 Web 客户端跑通' : '\nFAIL  面板未渲染出 dcl-panel/1 收益卡')
process.exit(ok ? 0 : 1)
