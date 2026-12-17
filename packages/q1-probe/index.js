/**
 * Q-1 补充探针：M2 设计需要的两个判定。
 *
 * 原探针只测了「reasoningEffort 变化 + 无 steering 续接」。两个关键风险未测：
 *
 *   A. **跨模型切换**（glm-5.3-flash → hy4-flash，不同目录项、不同
 *      contextWindow）。M2 的降级链会跨模型，缓存路径与压缩校验都不同。
 *   B. **steering 续接**。`agent/turn-stopping` 在最后一次 steering drain
 *      **之前**触发。若此时 select()，选择可能落在**同一回合**的续接步上，
 *      而不是下一回合首步——这直接决定「长会话保前缀缓存」能否成立。
 *
 * 场景由 config.scenario 选择：'cross-model' | 'steering'。
 *
 * 判定方式：读会话日志的 `request/header.config`，看每一步实际生效的
 * provider/model。那是宿主自己记的账，不是我们的推断。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = '@local/dsh-q1-probe'

/** `ctx.agents` 必须声明，否则激活期报 cannot get property "agents" without inject。 */
export const inject = ['agents']

/** 路线 A：起点，便宜档。 */
const ROUTE_A = { provider: 'commandcode', model: 'z-ai/glm-5.3-flash' }
/** 路线 B：另一个模型，跨目录项（不同 contextWindow 与价格）。 */
const ROUTE_B = { provider: 'commandcode', model: 'tencent/hy4-flash' }

const log = (outFile, record) => {
  try {
    mkdirSync(dirname(outFile), { recursive: true })
    appendFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n')
  } catch {
    /* 探针绝不能影响宿主 */
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function apply(ctx, config = {}) {
  const outFile = config.outFile ?? '/tmp/dsh-q1b.jsonl'
  const scenario = config.scenario ?? 'cross-model'
  const mount = config.mount ?? 'turn-stopping'
  const run = config.selfTest ?? true

  log(outFile, { kind: 'probe-loaded', scenario, mount, routeA: ROUTE_A, routeB: ROUTE_B })

  // 事件观察：请求头、选择事件、回合结束原因、步骤起点。
  ctx.effect(() => {
    const off = ctx.on('session/event', (session, event) => {
      const sid = session?.header?.id
      if (event?.type === 'turn/end') {
        log(outFile, {
          kind: 'turn-end', session: sid, seq: event.seq,
          turn: event.data?.turn,
          reason: event.data?.reason?.kind,
          code: event.data?.reason?.error?.code,
        })
      }
      if (event?.type === 'model/selection') {
        log(outFile, { kind: 'selection-event', session: sid, seq: event.seq, data: event.data })
      }
      if (event?.type === 'request/header') {
        const cfg = event.data?.header?.config ?? {}
        log(outFile, {
          kind: 'request-header', session: sid, seq: event.seq,
          turn: event.data?.header?.turn,
          provider: cfg.provider, model: cfg.model, reasoningEffort: cfg.reasoningEffort,
        })
      }
      if (event?.type === 'step/start') {
        log(outFile, { kind: 'step-start', session: sid, seq: event.seq, turn: event.data?.turn, step: event.data?.step })
      }
    })
    return () => { off?.(); log(outFile, { kind: 'probe-disposed' }) }
  })

  if (!run) return

  const selfTest = async () => {
    await sleep(1500)
    let handle
    const result = { kind: 'q1b-result', scenario, routeA: ROUTE_A, routeB: ROUTE_B }
    try {
      // 必须显式给 sessionId：headless 主会话已占用默认的 "session-1"。
      handle = await ctx.agents.create({
        sessionId: `q1b-${scenario}-${Date.now()}`,
        agentOptions: ROUTE_A,
      })
      const sessionId = handle.agent.session?.header?.id ?? handle.id ?? 'unknown'
      result.sessionId = String(sessionId)
      log(outFile, { kind: 'session-created', session: result.sessionId })

      let acted = false

      if (mount === 'turn-end') {
        const offEnd = ctx.on('session/event', (session, event) => {
          if (event?.type !== 'turn/end') return
          if (String(session?.header?.id) !== result.sessionId) return
          if (event.data?.turn !== 1 || acted) return
          acted = true
          try {
            handle.agent.model.select(ROUTE_B)
            log(outFile, { kind: 'select-called', mount: 'turn-end', turn: 1, seq: event.seq })
          } catch (error) {
            log(outFile, { kind: 'select-failed', mount: 'turn-end', message: String(error?.message ?? error) })
          }
        })
        ctx.effect(() => offEnd)
      }

      const off = ctx.on('agent/turn-stopping', async (payload) => {
        const turn = payload?.turn
        log(outFile, { kind: 'turn-stopping-fired', session: result.sessionId, turn })
        if (mount !== 'turn-stopping') return
        if (turn !== 1 || acted) return
        acted = true

        try {
          payload.agent.model.select(ROUTE_B)
          log(outFile, { kind: 'select-called', scenario, turn, route: ROUTE_B })
        } catch (error) {
          log(outFile, { kind: 'select-failed', turn, message: String(error?.message ?? error) })
          return
        }

        if (scenario === 'steering') {
          try {
            payload.agent.steer({
              content: [{ type: 'text', text: '再补一句：二。' }],
              source: { kind: 'user' },
            })
            log(outFile, { kind: 'steer-called', turn })
          } catch (error) {
            log(outFile, { kind: 'steer-failed', turn, message: String(error?.message ?? error) })
          }
        }
      })
      ctx.effect(() => off)

      handle.agent.followup({ content: [{ type: 'text', text: '回答一个词：一。' }], source: { kind: 'user' } })
      await handle.agent.whenIdle()
      log(outFile, { kind: 'turn1-done', session: result.sessionId })
      await sleep(500)

      if (scenario === 'cross-model' || mount === 'turn-end') {
        handle.agent.followup({ content: [{ type: 'text', text: '回答一个词：二。' }], source: { kind: 'user' } })
        await handle.agent.whenIdle()
        log(outFile, { kind: 'turn2-done', session: result.sessionId })
      }

      result.currentAfter = handle.agent.model.current?.() ?? null
    } catch (error) {
      result.error = String(error?.message ?? error)
      log(outFile, { kind: 'q1b-error', message: result.error })
    } finally {
      try { await handle?.dispose() } catch { /* ignore */ }
      log(outFile, result)
    }
  }

  void selfTest()
}
