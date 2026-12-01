/**
 * Retry one step when a model attempt carried a tool call whose arguments are
 * not a JSON object.
 *
 * ## The failure
 *
 * `@deepseek-ai/dsh-llm-deepseek` closes every block, and only then validates
 * the assembled tool arguments:
 *
 * ```ts
 * // packages/llm/llm-deepseek/src/translate.ts, at message_stop
 * try { parsed = JSON.parse(content.arguments) } catch { return malformed('tool input is invalid JSON') }
 * ```
 *
 * `malformed()` throws an `LlmError` with the code `MALFORMED_RESPONSE`, and the
 * runtime's default retryable set does not contain that code:
 *
 * ```ts
 * // packages/llm/llm/src/retry-policy.ts
 * const DEFAULT_RETRYABLE_CODES = Object.freeze([
 *   EMPTY_RESPONSE_CODE, 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT',
 * ])
 * ```
 *
 * `INVALID_TOOL_ARGUMENTS` belongs in that quote: the shipped bundle names it
 * only from `0.2.3-alpha.3` on, which is the line where the sibling `llm-pi-ai`
 * adapter throws it for the same fact. On that line the core retries the step
 * itself, so this plugin reads the route's resolved policy and declines when it
 * already covers the code (`policyCovers`) — otherwise one failure would spend
 * two retries.
 *
 * So the strictly worse `EMPTY_RESPONSE` — a response with no content at all —
 * is retried by default, and a response the harness could not parse is not. The
 * turn aborts, the half-done work stays half done, and nothing in the message
 * names the tool, the block, or the length of what arrived.
 *
 * ## What the retry is worth, and what it is not
 *
 * Failing to parse means the loop had not yet committed `assistant/message`:
 * the attempt records only `assistant/attempt`, `{ kind: 'retry' }` reruns the
 * step, and **no tool ever executed**. There is no side effect to undo, which is
 * the test this repository uses for retryability — not the severity of the code.
 *
 * A retry is not a repair. If the corruption is deterministic the second
 * response fails the same way, the step ends, and the operator has paid for two
 * attempts instead of one. That is why the default is one retry and why the
 * counts are readable afterwards.
 *
 * ## What a plugin can prove that the message cannot
 *
 * The adapter has thrown by the time anything is decided, so the answer has to
 * come from the protocol stream. Two facts are available there and neither is
 * prose: the attempt published `block-end` with the assembled `arguments`
 * (`block.json`, which the adapter assigned before validating it), and it ended
 * in an `error` finish whose code the dispatch repeats. This plugin requires
 * both — the shape **and** that the failure being dispatched is the one it
 * classified — and never looks at `failure.message`.
 *
 * ## What this plugin does not claim to know
 *
 * Which side corrupted the string. A gateway, the SSE framing or the provider's
 * own assembler can each produce it, and the harness sees only the result. Three
 * hypotheses are worth ruling out from this side, and all three are:
 *
 * - **Multi-byte characters split across SSE frames** — the transport decodes
 *   with `TextDecoderStream`, which holds the incomplete sequence across frames.
 * - **`startBlock.input` overwritten by the deltas** — the assembled string
 *   replaces the start `input` only when the provider actually sent deltas, and
 *   under the block contract it does.
 * - **A truncated stream** — that ends before `message_stop` and surfaces as
 *   `STREAM_CLOSED`, not as this code. Receiving `MALFORMED_RESPONSE` proves the
 *   stream reached `message_stop` with every block closed.
 *
 * What is left is a string the upstream side assembled and the harness rejected.
 *
 * @module @argszero/dsh-malformed-tool-json-guard
 */

import type { Context } from '@deepseek-ai/cordis'
import { resolveConfig } from './config.ts'
import type { Config, Mode, ResolvedConfig } from './config.ts'
import { installGuard } from './guard.ts'
import type { DeclineReason, RetryFacts } from './guard.ts'
import type { Verdict } from './verdict.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'malformed-tool-json-guard'

/** The name under which the read-only view is provided. */
export const SERVICE = 'malformedToolJsonGuard'

/** What an operator may read back, and what the plugin will not do. */
export interface Snapshot {
  /** The resolved mode. */
  readonly mode: Mode
  /** Provider routes covered; empty means every route. */
  readonly providers: readonly string[]
  /** Retries one step may spend. */
  readonly maxRetries: number
  /** Attempts whose chunks this plugin classified. */
  readonly attempts: number
  /** Attempts that carried a tool call whose arguments are not a JSON object. */
  readonly malformed: number
  /** Steps actually retried. */
  readonly retries: number
  /** Recoverable-looking steps whose budget was already spent. */
  readonly exhausted: number
  /** Recoverable-looking steps the provider's own policy already covered. */
  readonly delegated: number
  /** Recoverable-looking steps `observe` counted and left alone. */
  readonly observed: number
  /** Classification or decision failures that were failed open. */
  readonly errors: number
  /** The properties this plugin does not have, stated where an operator will read them. */
  readonly blindSpots: readonly string[]
}

/** The read-only view this plugin provides. */
export interface MalformedToolJsonGuardService {
  /** A point-in-time copy of the counters. */
  snapshot(): Snapshot
}

/** The properties this plugin is honest about not having. */
export const BLIND_SPOTS: readonly string[] = [
  'It retries; it never repairs the response. A deterministic corruption fails again and the step ends after maxRetries.',
  'An attempt cut off in the middle of a tool call also leaves a block-start with no block-end, so a stream that closed early is retried here too. That is the same recoverability argument — nothing was committed and no tool ran — but it is a wider claim than "the arguments were not JSON".',
  'It reads chunk frames: an adapter that rejects unparseable tool arguments without ever publishing either a tool-call block-start or a block-end is invisible here.',
  'It cannot say which side corrupted the arguments — gateway, SSE framing or provider — only that the string was not a JSON object.',
  'A retry costs tokens: the discarded attempt was already billed.',
]

/** The mutable state behind the read-only view. */
interface Counters {
  attempts: number
  malformed: number
  retries: number
  exhausted: number
  delegated: number
  observed: number
  errors: number
}

const DECLINE_COUNTERS: Partial<Record<DeclineReason, keyof Counters>> = {
  exhausted: 'exhausted',
  policy: 'delegated',
  observed: 'observed',
}

/**
 * Mount the plugin.
 * @param ctx - the context this plugin is mounted on.
 * @param config - what the operator wrote.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const settings: ResolvedConfig = resolveConfig(config)
  const counters: Counters = { attempts: 0, malformed: 0, retries: 0, exhausted: 0, delegated: 0, observed: 0, errors: 0 }

  const say = (level: 'info' | 'warn', message: string): void => {
    if (level === 'warn') ctx.logger.warn(`malformed-tool-json-guard: ${message}`)
    else ctx.logger.info(`malformed-tool-json-guard: ${message}`)
  }

  const service: MalformedToolJsonGuardService = {
    snapshot: (): Snapshot => ({
      mode: settings.mode,
      providers: settings.providers,
      maxRetries: settings.maxRetries,
      attempts: counters.attempts,
      malformed: counters.malformed,
      retries: counters.retries,
      exhausted: counters.exhausted,
      delegated: counters.delegated,
      observed: counters.observed,
      errors: counters.errors,
      blindSpots: BLIND_SPOTS,
    }),
  }

  if (settings.mode === 'off') {
    say('info', 'mode is off: no listener is installed')
    ctx.provide(SERVICE, service)
    return
  }

  installGuard(ctx, {
    observe: settings.mode === 'observe',
    providers: settings.providers,
    maxRetries: settings.maxRetries,
    retryDelayMs: settings.retryDelayMs,
    onAttempt: (verdict: Verdict) => {
      counters.attempts += 1
      if (verdict.malformedToolJson) counters.malformed += 1
    },
    onRetry: (facts: RetryFacts) => {
      counters.retries += 1
      if (!settings.logRetries) return
      const calls = facts.toolCalls
        .map(call => `#${call.index} ${call.name.length > 0 ? call.name : '(unnamed)'} `
          + `${call.argumentLength} chars`)
        .join(', ')
      say('warn', `step ${facts.turn}/${facts.step} on "${facts.provider}" ended with `
        + `${facts.code} after ${facts.toolCalls.length} tool call(s) whose arguments are not a JSON object `
        + `(${calls}); retrying the step (${facts.attempt} of ${settings.maxRetries}), `
        + 'outside the provider retry budget')
    },
    onDecline: (reason: DeclineReason) => {
      const counter = DECLINE_COUNTERS[reason]
      if (counter !== undefined) counters[counter] += 1
    },
    onFailure: (error: unknown) => {
      counters.errors += 1
      say('warn', `failed to classify or recover one attempt and left it to the next listener: ${String(error)}`)
    },
  })

  say('info', `mounted in ${settings.mode} mode `
    + `(${settings.providers.length === 0 ? 'every provider route' : settings.providers.join(', ')}; `
    + `maxRetries=${settings.maxRetries}; seams: agent/assistant-stream, agent/request-error)`)
  ctx.provide(SERVICE, service)
}

export type { Config, Mode, ResolvedConfig } from './config.ts'
export { DEFAULT_MAX_RETRIES, DEFAULT_RETRY_DELAY_MS, resolveConfig } from './config.ts'
export { installGuard, policyCovers } from './guard.ts'
export type { DeclineReason, GuardPolicy, RetryFacts } from './guard.ts'
export { AttemptTally, isJsonObject } from './verdict.ts'
export type { MalformedToolCall, Verdict } from './verdict.ts'

/**
 * The object a loader entry mounts: the loader normalises a plugin module with
 * `exports.default ?? exports` and hands this to `ctx.plugin`.
 *
 * Deliberately no `Config` key — see the note in `config.ts`. No `inject`
 * either: both seams are events, and this plugin reads no service, so a mount
 * cannot be held pending by one that has not appeared yet.
 */
export default { name, apply }
