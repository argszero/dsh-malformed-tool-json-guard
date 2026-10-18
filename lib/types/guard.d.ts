/**
 * The two listeners: classify the attempt, then recover the step.
 *
 * ## Why these two seams
 *
 * The fact that decides this failure is not in the failure. `LlmFailure` is a
 * closed projection (`message`, `code`, `status`, `providerRetryAfterMs`,
 * `requestId`, `offloadImages`) built at the adapter boundary, so "a tool call's
 * arguments were not JSON" never reaches `agent/request-error` in a readable
 * form, and matching on `failure.message` would make this plugin depend on one
 * adapter's wording. The chunks do carry it — `block-end` closes with the
 * assembled arguments before the adapter validates them — and the loop
 * publishes every chunk it receives as an `agent/assistant-stream` frame whose
 * envelope carries `agent`, `turn` and `step`:
 *
 * - `agent/assistant-stream` (emit) — accumulate the attempt; on its `end`
 *   frame, record the verdict for that agent at that `turn`/`step`.
 * - `agent/request-error` (waterfall) — answer `{ kind: 'retry' }` for a step
 *   whose recorded verdict is the shape, bounded per step.
 *
 * Correlating through `agent/assistant-stream` rather than intercepting the
 * `llm/stream` waterfall is deliberate: the frame envelope *is* the tuple the
 * error event is addressed by, so an attempt cannot be attributed to another
 * agent or step, and no chunk this plugin sees is on a path it could alter.
 *
 * ## Why a retry and not a repair
 *
 * `JSON.parse` failing happens before the loop commits `assistant/message`, so
 * the failed attempt records only `assistant/attempt` and no tool ever ran:
 * repeating the step has no side effect to undo, which is the test this family
 * uses for retryability. Repairing instead — dropping the call, or substituting
 * arguments — would publish a tool call the model never made, and a turn that
 * looks finished while the work is missing is the worse failure.
 *
 * ## Bounded, and outside the provider's budget
 *
 * `retryPolicy` is the provider's own retry budget, executed by the in-tree
 * `llm-retry` plugin. This plugin never spends it: when the resolved policy
 * already covers the failure code (`mode: 'always'`, or the code listed in
 * `retryableCodes`) it delegates to `next()` and adds nothing. Its own counter
 * is per `(agent, turn, step)` and defaults to one retry, because the corruption
 * is per response: a second response is an independent draw, and a third would
 * be paying for a loop.
 *
 * ## Fail-open, always
 *
 * A guard that swallowed a working model call, or that turned one recoverable
 * failure into a thrown exception, would be worse than the failure it prevents.
 * Every decision runs behind a `try`, `next()` is called exactly once and
 * outside that `try` (so a downstream throw is never re-dispatched), and a
 * failed decision delegates to `next()` with a counter moved.
 *
 * @module @argszero/dsh-malformed-tool-json-guard/guard
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm';
import type { MalformedToolCall, Verdict } from './verdict.ts';
/** Why a step that looked recoverable was not retried. */
export type DeclineReason = 
/** This plugin holds no verdict for that agent at that turn and step. */
'no-verdict'
/** The attempt did not carry the shape. */
 | 'not-malformed'
/** The recorded attempt failed with a different code than the one being dispatched. */
 | 'code-mismatch'
/** `providers` names routes and this one is not among them. */
 | 'provider'
/** The provider's own policy already covers this code; delegating leaves it one owner. */
 | 'policy'
/** The step's retry budget is spent. */
 | 'exhausted'
/** `mode: 'observe'` decided to retry and was not allowed to. */
 | 'observed'
/** The turn was cancelled before the retry could be answered. */
 | 'aborted';
/** What one retried step looked like. */
export interface RetryFacts {
    readonly turn: number;
    readonly step: number;
    readonly provider: string;
    readonly code: string;
    /** 1-based retry number within this step. */
    readonly attempt: number;
    readonly toolCalls: readonly MalformedToolCall[];
}
/** Where the listeners report what they did. */
export interface GuardPolicy {
    /** When true, everything is decided and counted, and nothing is retried. */
    readonly observe: boolean;
    /** Provider routes the guard applies to; empty means every route. */
    readonly providers: readonly string[];
    /** Retries one step may spend. */
    readonly maxRetries: number;
    /** Milliseconds to wait before answering the retry. */
    readonly retryDelayMs: number;
    /** One attempt settled, with the verdict its chunks produced. */
    readonly onAttempt: (verdict: Verdict) => void;
    /** One step actually retried. */
    readonly onRetry: (facts: RetryFacts) => void;
    /** One recoverable-looking step that was not retried. */
    readonly onDecline: (reason: DeclineReason) => void;
    /** One classification or decision failure that was failed open. */
    readonly onFailure: (error: unknown) => void;
}
/**
 * Whether a provider policy already retries this code.
 * @param policy - the resolved policy of the adapter registration that served the request.
 * @param code - the failure code being dispatched.
 * @returns true when the in-tree executor owns this failure.
 */
export declare function policyCovers(policy: ResolvedRetryPolicy | undefined, code: string): boolean;
/**
 * Install both listeners.
 *
 * `global` on both: the loop dispatches agent-scoped events with the agent as
 * `this`, and a mount scoped to a profile is not necessarily an ancestor of the
 * agent's scope — the frames are the only way to see the attempt at all.
 * `prepend` on the error waterfall: this decides before the provider policy
 * runs, so delegating to `next()` hands the failure to that policy intact
 * instead of racing it.
 * @param ctx - the context to register on.
 * @param policy - where to report.
 */
export declare function installGuard(ctx: Context, policy: GuardPolicy): void;
//# sourceMappingURL=guard.d.ts.map