/**
 * 订阅商官方定价页适配器（`kind: html-table`）。
 *
 * 与 `scrape.js` 的分工：
 *   - 本模块只做「HTML 表格 → 结构化行」，**不做任何价格判断**；
 *   - 校验与采纳由 `snapshotFromScraped` 的四关负责。
 *
 * 为什么要按「表格」而不是交给模型抽取：官方页的价目是**结构化的 HTML 表格**，
 * 逐格对应 input/output/cacheRead/cacheWrite。让模型读这种页面，等于把
 * 确定性数据交给不确定的解析——而漏掉 cacheRead 这类错误不会报错，
 * 只会让账本默默算错。表格解析可复现、可测、可 diff。
 *
 * 模型抽取仍然保留给「价格散落在正文里」的页面。
 *
 * 已知限制（如实记录，不假装通用）：
 *   - 只认 `<table>`；靠 div/flex 排版的价目页不支持，需改用模型抽取；
 *   - 表头按关键词匹配（input/output/cache read/cache write），不做列序假设；
 *   - 单元格里的脚注标记（如 `$0.15+1`、`~~$0.60~~$0.30`）会被清理。
 */

/**
 * 表头关键词 → 单价键。
 *
 * 顺序有意义：`cache read` 必须排在 `read` 之前，否则会被更宽的关键词先命中。
 */
const HEADER_PATTERNS = [
  [/^cache\s*read$/i, 'cacheRead'],
  [/^cache\s*write$/i, 'cacheWrite'],
  [/^(input|input\s*price)$/i, 'input'],
  [/^(output|output\s*price)$/i, 'output'],
]

/** 表头里出现这些词的列一律跳过：它们不是 token 单价。 */
const NON_PRICE_HEADERS = [
  /context/i,
  /caps?$/i,
  /credit/i,
  /request/i,
  /^[-\s]*$/,
]

/**
 * 从单元格文本解析单价。
 *
 * 处理三种官网常见写法：
 *   `$0.15`         → 0.15
 *   `$0.15+1`       → 0.15（`+1` 是脚注标记）
 *   `~~$0.60~~$0.30`→ 0.30（删除线是原价，取现价）
 *   `Free`          → 0
 *   `—` / `-` / 空  → null（该维度未定义，不是 0）
 */
export function parsePriceCell(text) {
  if (typeof text !== 'string') return null
  let s = text.trim()
  if (s === '') return null

  // 删除线价格：取最后一个才是现价。
  const struck = [...s.matchAll(/~~([^~]+)~~/g)].map((m) => m[1])
  if (struck.length > 0) s = s.replace(/~~[^~]*~~/g, '').trim()

  if (/^free$/i.test(s)) return 0
  if (/^[—–\-−]+$/.test(s)) return null

  // 去掉脚注后缀（`+1`、`+2`）与货币符号、千分位。
  s = s.replace(/\+\d+$/, '').replace(/[$,\s]/g, '')
  if (s === '') return null

  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/**
 * 把 HTML 里所有表格解析成 `{headers, rows}`。
 *
 * 不用 DOM 解析器：仓库没有该依赖，且我们只需要 `table/tr/td/th` 这一层。
 * 正则方案对畸形 HTML 的鲁棒性有限，因此**每一行都要对齐列数**，
 * 对不上的直接丢弃并计数——静默错位比丢行危险得多。
 *
 * @param {string} html
 * @returns {{ tables: {headers: string[], rows: string[][]}[], dropped: number }}
 */
export function parseTables(html) {
  const tables = []
  let dropped = 0

  for (const tableMatch of String(html ?? '').matchAll(/<table[\s\S]*?<\/table>/gi)) {
    const body = tableMatch[0]
    const rawRows = [...body.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) => m[0])
    if (rawRows.length < 2) continue

    const cellsOf = (rowHtml) =>
      [...rowHtml.matchAll(/<t[dh][\s\S]*?<\/t[dh]>/gi)]
        .map((c) => decodeEntities(c[0].replace(/<[^>]*>/g, '')).trim())

    const headers = cellsOf(rawRows[0])
    if (headers.length === 0) continue

    const rows = []
    for (const rowHtml of rawRows.slice(1)) {
      const cells = cellsOf(rowHtml)
      if (cells.length !== headers.length) {
        dropped += 1
        continue
      }
      rows.push(cells)
    }
    tables.push({ headers, rows })
  }

  return { tables, dropped }
}

/**
 * 从一张表里识别出「模型 × 四价」的行。
 *
 * @param {{headers: string[], rows: string[][]}} table
 * @returns {{ model: string, rates: object }[]}
 */
export function extractPricedRows(table) {
  // 表头常带排序图标（`Input↕`）或箭头（`Input ↑`），先剥掉再去匹配。
  // 不剥的话 `^input$` 类锚定模式永远不命中——78 行的主价目表会整张被跳过。
  const headers = (table?.headers ?? []).map(cleanHeader)

  const colOf = {}
  for (const [i, h] of headers.entries()) {
    if (NON_PRICE_HEADERS.some((p) => p.test(h))) continue
    for (const [pattern, key] of HEADER_PATTERNS) {
      if (pattern.test(h) && colOf[key] == null) {
        colOf[key] = i
        break
      }
    }
  }

  const modelCol = headers.findIndex((h) => /model/i.test(h))
  if (modelCol < 0) return []
  // 四个维度至少要有 input/output，否则这张表不是价目表。
  if (colOf.input == null || colOf.output == null) return []

  const out = []
  for (const cells of table.rows) {
    const name = cells[modelCol]?.trim()
    if (!name || name === '') continue

    const rates = {}
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
      const idx = colOf[key]
      if (idx == null) continue
      const price = parsePriceCell(cells[idx])
      if (price != null) rates[key] = price
    }
    if (rates.input == null || rates.output == null) continue

    out.push({ model: name, rates })
  }
  return out
}

/**
 * 从整页 HTML 里取主价目表。
 *
 * 官方页会有多张含四价的表：完整目录、各档 credits 子集、单模型示例。
 * 取**可解析行数最多**的一张——完整目录必然覆盖最多模型。
 *
 * 用量估算表（`Model / Requests / 5 hours / …`）不含 Input/Output 列，
 * 在 `extractPricedRows` 阶段就被排除，不会参与比较。
 *
 * `hasCacheColumns` 只是回传的事实，供调用方判断缓存价是否可用，
 * **不参与选表**：实测 credits 表同样带 `Cache Read` / `Cache Write` 列，
 * 拿它当区分依据反而会选错。
 *
 * @param {string} html
 * @returns {{ ok: true, rows: object[], dropped: number, hasCacheColumns: boolean } | { ok: false, code: string, detail: string }}
 */
export function extractPricingFromHtml(html) {
  const { tables, dropped } = parseTables(html)
  if (tables.length === 0) {
    return { ok: false, code: 'SCRAPE_NO_TABLE', detail: '页面里没有任何表格' }
  }

  let best = null
  for (const t of tables) {
    const rows = extractPricedRows(t)
    if (rows.length === 0) continue
    if (best == null || rows.length > best.rows.length) {
      best = { rows, hasCacheColumns: t.headers.some((h) => /cache\s*(read|write)/i.test(h)) }
    }
  }

  if (best == null) {
    return {
      ok: false,
      code: 'SCRAPE_NO_PRICED_TABLE',
      detail: `找到 ${tables.length} 张表，但没有一张同时含「Model / Input / Output」列`,
    }
  }
  return { ok: true, rows: best.rows, dropped, hasCacheColumns: best.hasCacheColumns }
}

/**
 * 官方页的模型名 → 账本里的模型 ID。
 *
 * 真实账本用的是带命名空间的写法（`deepseek/deepseek-v4.1-flash`），
 * 而官网表里写的是展示名（`DeepSeek V4.1 Flash (latest)`）。两者不转化，
 * 死价永远匹配不上——这是覆盖率为 0% 的直接原因。
 *
 * 规则保守：只做确定性的字符归一化（小写、去括号后缀、空格转连字符），
 * **不做模糊匹配**。匹配不上宁可漏，也不能把两个模型的价串了。
 *
 * @param {string} displayName
 * @param {string} [namespace]
 */
export function modelIdOf(displayName, namespace) {
  let s = String(displayName ?? '').trim()
  // 单元格里除模型名外还塞了计价说明：
  // `DeepSeek V4.1 Flash (latest)Off-peak shown (17h/day) · peak $0.30 / $1.20 ...`
  // 从第一个 `Off-peak`/`peak` 之类的说明词起全部截掉，否则模型 ID 带一大串注记。
  s = s.split(/\s*(?:Off-peak|Peak|Limited|Decision model|New\b)/i)[0]
  s = s.replace(/\s*\((latest|exp|preview|free|new)\)\s*$/gi, '')
  s = s.replace(/\s+/g, '-').replace(/[()]/g, '')
  s = s.toLowerCase()
  return namespace ? `${namespace}/${s}` : s
}

/**
 * 从模型单元格里取出**分时价**信息。
 *
 * 官网对 DeepSeek 系列写：`Off-peak shown (17h/day) · peak $0.30 / $1.20 01–04 & 06–10 UTC, Mon–Fri`
 * 也就是说表里的价是**非高峰价**，高峰价另写在说明里。
 *
 * 这是 515 行主力模型的定价，只取表内值会**系统性低估**一半。
 * 返回的高峰窗口按 R-1 的语法表达：周一至周五 01:00–04:00 与 06:00–10:00，UTC。
 *
 * @param {string} cellText
 * @returns {{ peakInput: number, peakOutput: number, windows: object[] } | null}
 */
export function peakInfoOf(cellText) {
  const text = String(cellText ?? '')
  const m = /peak\s+\$?([\d.]+)\s*\/\s*\$?([\d.]+)/i.exec(text)
  if (!m) return null

  const peakInput = Number(m[1])
  const peakOutput = Number(m[2])
  if (!Number.isFinite(peakInput) || !Number.isFinite(peakOutput)) return null

  // 时段说明：`01–04 & 06–10 UTC, Mon–Fri`
  const windows = []
  const rangeRe = /(\d{1,2})[–-](\d{1,2})/g
  let range
  while ((range = rangeRe.exec(text)) !== null) {
    const from = Number(range[1])
    const to = Number(range[2])
    if (from >= 0 && from <= 24 && to >= 0 && to <= 24) {
      windows.push({
        days: ['MO', 'TU', 'WE', 'TH', 'FR'],
        from: `${String(from).padStart(2, '0')}:00`,
        to: `${String(to).padStart(2, '0')}:00`,
      })
    }
  }

  return windows.length > 0 ? { peakInput, peakOutput, windows } : null
}

/** HTML 实体解码：只需要最常见的几个，价目表里不会更复杂。 */
function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

/**
 * 归一化表头：剥掉排序图标与不可见字符，压缩空白。
 *
 * 实测反例：Command Code 的原生表格表头是 `Input↕`、`Cache read↕`
 * （`↕` 是排序提示），不剥掉会让锚定的 `^input$` 全部失效。
 */
function cleanHeader(text) {
  return String(text ?? '')
    // 箭头、排序、方向类符号
    .replace(/[↕⇅⇄⇋↑↓←→▲▼◀▶▴▾▸◂]/g, '')
    // 零宽字符与变体选择符（VS16 是组合选择符，这里就是要从表头剥掉它）
    // eslint-disable-next-line no-misleading-character-class
    .replace(/[\u200B-\u200D\uFE0F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}
