/**
 * M0 观测探针。
 *
 * 目的：验证 Q-10（第三方插件能否订阅 `session/event`）与 Q-2 的采样缺口，
 * 为后续 I3 的 Q-1 实验（轮次边界 `select()`）提供同一套观测底座。
 *
 * 约束：
 *  - 只读：不改模型、不写会话事件、不碰配置与账本。
 *  - 记录字段只有类型/序号/usage 有无/失败码；不写消息内容。
 *  - 丢弃写失败，永不阻断会话。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = '@local/dsh-spike-probe'

export function apply(ctx, config = {}) {
  const outFile = config.outFile ?? '/tmp/dsh-spike-events.jsonl'
  const counters = { events: 0, messages: 0, withUsage: 0, estimates: 0, turnEnds: 0, selections: 0 }

  try {
    mkdirSync(dirname(outFile), { recursive: true })
  } catch {
    /* 目录不可写时由 write() 静默丢弃 */
  }

  const write = (record) => {
    try {
      appendFileSync(outFile, JSON.stringify(record) + '\n')
    } catch {
      /* never break the session for a probe write */
    }
  }

  ctx.effect(() => {
    write({ at: new Date().toISOString(), kind: 'probe-loaded', outFile })

    ctx.on('session/event', (session, event) => {
      counters.events += 1
      const sessionId = session?.header?.id ?? session?.id ?? 'unknown'
      const record = {
        at: new Date().toISOString(),
        kind: 'event',
        session: String(sessionId),
        seq: event?.seq,
        type: event?.type,
      }

      if (event?.type === 'assistant/message') {
        counters.messages += 1
        const usage = event.data?.usage
        record.hasUsage = Boolean(usage)
        if (usage) {
          counters.withUsage += 1
          record.usage = {
            input: usage.inputTokens,
            output: usage.outputTokens,
            cacheRead: usage.cacheReadTokens,
            cacheWrite: usage.cacheWriteTokens,
          }
        } else {
          counters.estimates += 1
        }
      } else if (event?.type === 'turn/end') {
        counters.turnEnds += 1
        const reason = event.data?.reason ?? {}
        record.reason = reason.kind
        if (reason.error) record.code = reason.error.code
      } else if (event?.type === 'model/selection') {
        counters.selections += 1
        record.route = event.data
      }

      write(record)
    })

    return () => write({ at: new Date().toISOString(), kind: 'probe-disposed', counters })
  })
}
