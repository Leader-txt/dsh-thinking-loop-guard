/**
 * Host half of the `dsh-thinking-loop-guard` bundle.
 *
 * The plugin watches the `llm/stream` waterfall. Every model call is observed
 * by its own {@link RepetitionDetector}; when the reasoning channel (or the
 * text channel, when configured) starts repeating itself, the guard stops
 * reading that stream, ends the call with a normal `finish` chunk, and queues
 * a model-facing notice for the same agent. The agent loop sees the injected
 * notice as next-step input, so the turn continues: the model is told that its
 * thinking repeated and is asked to keep executing instead of repeating.
 *
 * Nothing is failed or retried. Without an agent in scope (for example a
 * title-generation call) the stream is left completely untouched.
 *
 * @module dsh-thinking-loop-guard
 */
import { randomUUID } from 'node:crypto'
import { DEFAULT_NOTICE, RepetitionDetector, normalizeOptions } from './detector.js'

export const name = 'thinking-loop-guard'

/** Source label stamped on every notice this plugin injects. */
const NOTICE_SOURCE = 'thinking-loop-guard'

/** Default cap on notices per conversation window. */
const DEFAULT_MAX_NUDGES = 3

/**
 * Register the stream guard and the per-agent notice counter.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning plugin context.
 * @param {unknown} config - raw plugin config from the bundle row.
 */
export function apply(ctx, config) {
  const raw = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const options = normalizeOptions(raw)
  const notice = typeof raw.message === 'string' && raw.message.trim().length > 0
    ? raw.message.trim()
    : DEFAULT_NOTICE
  const maxNudges = typeof raw.maxNudges === 'number' && Number.isFinite(raw.maxNudges)
    ? Math.max(1, Math.floor(raw.maxNudges))
    : DEFAULT_MAX_NUDGES
  const logging = raw.log !== false

  /** Notices already queued per agent; cleared by a real user message. */
  const nudges = new Map()

  /**
   * Log through the host logger without ever letting logging affect a turn.
   * @param {'debug' | 'warn'} level - logger method.
   * @param {string} text - line to record.
   */
  function log(level, text) {
    if (!logging) return
    try {
      ctx.logger?.[level](text)
    } catch {
      // A broken logger must not break a model call.
    }
  }

  /**
   * Find the agent that currently initiated model work.
   * @returns {object | undefined} live agent, when the call belongs to one.
   */
  function currentAgent() {
    try {
      const agents = ctx.get('agents')
      const initiator = agents?.currentInitiator()
      if (initiator !== undefined) return initiator
      // Fallback for scopes where the initiator boundary is not observable:
      // only an unambiguous single running agent is safe to notify.
      if (typeof agents?.list !== 'function') return undefined
      const running = agents.list().filter(candidate => candidate?.status === 'running')
      return running.length === 1 ? running[0] : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Count one notice for an agent, refusing past the per-window cap.
   * @param {object} agent - agent receiving the notice.
   * @returns {boolean} whether another notice may be queued.
   */
  function claimNudge(agent) {
    const count = nudges.get(agent) ?? 0
    if (count >= maxNudges) return false
    nudges.set(agent, count + 1)
    return true
  }

  // A new user prompt starts a fresh conversation window with a fresh budget.
  // The listener must always hand the chain on: a waterfall decision returned
  // here would replace the step the loop proposed.
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    if (Array.isArray(messages) && messages.some(message =>
      message !== null && typeof message === 'object' && message.source?.kind === 'user')) {
      nudges.delete(agent)
    }
    return next()
  })

  log('info', `thinking-loop-guard active: channels=[${options.channels.join(',')}]`
    + ` maxNudges=${maxNudges}`)

  ctx.on('llm/stream', function streamGuard(_request, next) {
    return guard(next())
  })

  /**
   * Wrap one adapter stream, ending the call the moment repetition is proven.
   * @param {AsyncIterable<object>} inner - adapter chunk stream from `next()`.
   * @returns {AsyncGenerator<object>} guarded chunk stream.
   */
  async function* guard(inner) {
    const detector = new RepetitionDetector(options)
    let detectionBroken = false
    let muted = false

    for await (const chunk of inner) {
      const channel = detectionBroken || muted ? undefined : channelOf(chunk)
      if (channel !== undefined) {
        let hit = null
        try {
          hit = detector.push(channel, chunk.text)
        } catch (error) {
          // Detection is best-effort: a detector bug must never break the turn.
          detectionBroken = true
          log('warn', `thinking-loop-guard: repetition detection disabled (${String(error)})`)
        }
        if (hit !== null) {
          const agent = currentAgent()
          if (agent === undefined) {
            log('warn', `thinking-loop-guard: ${hit.kind} detected but no agent is in scope; stream left untouched`)
            muted = true
          } else if (claimNudge(agent)) {
            if (queueNotice(agent, notice, log)) {
              log('warn', `thinking-loop-guard: stopped ${channel} after ${hit.kind}`
                + ` (unit=${hit.unitLength}, repeats=${hit.repeats}, chars=${hit.chars})`
                + ' and asked the model to continue')
              yield finishStop()
              return
            }
            log('warn', `thinking-loop-guard: ${hit.kind} detected but no notice could be queued; stream left untouched`)
            muted = true
          } else {
            // Budget spent: still stop this call so a repetition cannot run
            // away, but queue no new message — the turn ends normally with
            // what it has already produced.
            log('warn', `thinking-loop-guard: ${hit.kind} detected again after ${maxNudges}`
              + ' notices; stopped the call without a new notice')
            yield finishStop()
            return
          }
        }
      }

      yield chunk
      if (chunk !== null && typeof chunk === 'object' && chunk.type === 'finish') return
    }
  }
}

/**
 * Queue one model-facing notice on the agent's next-step inbox.
 * @param {object} agent - agent to notify.
 * @param {string} text - notice body.
 * @param {(level: 'debug' | 'warn', line: string) => void} log - logger.
 * @returns {boolean} whether the notice was queued.
 */
function queueNotice(agent, text, log) {
  if (typeof agent?.inject !== 'function') return false
  try {
    agent.inject({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: NOTICE_SOURCE, form: 'notice' },
    })
    return true
  } catch (error) {
    log('warn', `thinking-loop-guard: could not queue the continued-thinking notice (${String(error)})`)
    return false
  }
}

/**
 * Name the channel a delta belongs to.
 * @param {unknown} chunk - candidate stream chunk.
 * @returns {'reasoning' | 'text' | undefined} inspected channel, if any.
 */
function channelOf(chunk) {
  if (chunk === null || typeof chunk !== 'object') return undefined
  if (chunk.type === 'reasoning-delta') return 'reasoning'
  if (chunk.type === 'text-delta') return 'text'
  return undefined
}

/**
 * Build the normal finish chunk that closes a truncated model call.
 * @returns {{type: 'finish', reason: {kind: 'stop'}}} finish chunk.
 */
function finishStop() {
  return { type: 'finish', reason: { kind: 'stop' } }
}