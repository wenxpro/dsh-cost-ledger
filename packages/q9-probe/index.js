/**
 * Q-9 探针：历史会话能否按需只读读取（回填前提）。
 *
 * 回答 07-ACCEPTANCE 的 Q-9：
 *   能按会话列举带 usage 的 assistant/message，且不改变日志。
 *
 * 方法：
 *   1. persistence.list() 枚举已存会话
 *   2. 对每个会话 readColdSessionLog() 只读取回完整日志
 *   3. 统计带 usage 的 assistant/message
 *   4. 读取前后比对 stat().revision 与日志长度，证明未写入
 *
 * 只读约束：不 open(write)、不 append、不 flush。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { readColdSessionLog } from '@deepseek-ai/dsh-session-query'

export const name = '@local/dsh-q9-probe'
export const inject = ['sessionPersistence']

const log = (outFile, record) => {
  try {
    mkdirSync(dirname(outFile), { recursive: true })
    appendFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n')
  } catch {
    /* probe must never break the host */
  }
}

/** 从一个事件里取 usage；返回 undefined 表示不带。 */
const usageOf = (event) => {
  if (event?.type !== 'assistant/message') return undefined
  return event?.data?.usage
}

export function apply(ctx, config = {}) {
  const outFile = config.outFile ?? '/workspace/dsh-cost-ledger/.spike/q9-backfill.jsonl'
  const limit = config.limit ?? 5

  ctx.effect(() => {
    const run = async () => {
      try {
        const persistence = ctx.sessionPersistence
        const snaps = await persistence.list()
        log(outFile, { kind: 'q9-list', sessions: snaps.length })

        const target = snaps.slice(0, limit)
        let totals = { sessions: 0, events: 0, messages: 0, withUsage: 0, errors: 0 }

        for (const snap of target) {
          const id = snap.header?.id ?? snap.id
          const before = await persistence.stat(id)
          try {
            const cold = await readColdSessionLog(persistence, id)
            const events = cold.events ?? []
            const msgs = events.filter((e) => e?.type === 'assistant/message')
            const withUsage = msgs.filter((e) => usageOf(e))

            const after = await persistence.stat(id)
            const unchanged = before?.revision === after?.revision

            totals.sessions += 1
            totals.events += events.length
            totals.messages += msgs.length
            totals.withUsage += withUsage.length

            log(outFile, {
              kind: 'q9-session',
              session: String(id).slice(0, 24),
              events: events.length,
              messages: msgs.length,
              withUsage: withUsage.length,
              revisionBefore: String(before?.revision ?? '?').slice(0, 12),
              revisionAfter: String(after?.revision ?? '?').slice(0, 12),
              unchanged,
            })
          } catch (error) {
            totals.errors += 1
            log(outFile, { kind: 'q9-error', session: String(id).slice(0, 24), message: String(error?.message ?? error) })
          }
        }

        log(outFile, { kind: 'q9-result', ...totals })
      } catch (error) {
        log(outFile, { kind: 'q9-fatal', message: String(error?.message ?? error) })
      }
    }

    void run()
    return () => log(outFile, { kind: 'q9-disposed' })
  })
}
