/**
 * The discriminating fact, recomputed from one attempt's own chunks.
 *
 * ## Why the fact has to be recomputed
 *
 * The failure the operator sees is `LlmFailure` — a closed projection built at
 * the adapter boundary out of `message`, `code`, `status`, `providerRetryAfterMs`,
 * `requestId` and (for one in-tree consumer) `offloadImages`. It carries no
 * statement about *which* block made the adapter give up, so no listener can
 * read "the tool JSON was unparseable" off it, and parsing `message` would pin
 * this plugin to one adapter's prose.
 *
 * The chunks carry it. An adapter emits `block-start`, its deltas and then
 * `block-end` with the **assembled** block before it validates anything, and
 * `LlmRuntime.stream()` documents the rest: an adapter may throw, and the
 * runtime normalizes that throw into a terminal `error` or `aborted` finish
 * chunk before any consumer sees it. So an attempt that ends in an error finish
 * while one of its `block-end` tool calls holds a string that is not a JSON
 * object is exactly the reported shape — decided from protocol members, never
 * from what a provider wrote.
 *
 * ## Why "not a JSON object" and not "not JSON"
 *
 * `JSON.parse` accepts `[]`, `"text"`, `null` and `42`; a tool call's arguments
 * must be an object, and the shared assembler and the adapter both say so. A
 * string that parses to `[]` is as unusable as one that does not parse at all,
 * and the adapter's own `object()` check rejects both — so both are counted
 * here, and the retry covers the same set the failure covered.
 *
 * ## What is deliberately *not* in the predicate
 *
 * The failure code. Selecting on a code is the mistake this family keeps
 * repeating: `MALFORMED_RESPONSE` is one adapter's spelling for "the response
 * did not make sense", and a different adapter may arrive at the same
 * observable fact under a different code. The fact is the discriminator, and
 * the caller checks the code against the attempt's own terminal chunk so the
 * verdict cannot be applied to a failure it did not classify.
 *
 * @module @argszero/dsh-malformed-tool-json-guard/verdict
 */

import type { StreamChunk } from '@deepseek-ai/dsh-llm'

/** One tool call whose arguments are not a JSON object. */
export interface MalformedToolCall {
  /** Emission index of the block within the attempt. */
  readonly index: number
  /** Tool name as the provider wrote it; empty when the adapter sent none. */
  readonly name: string
  /** Length of the raw `arguments` string, which is what the operator has to reproduce with. */
  readonly argumentLength: number
}

/** What one attempt turned out to be, decided from its chunks alone. */
export interface Verdict {
  /** The attempt ended in an error finish (not a stop, `max-tokens` or cancellation). */
  readonly failed: boolean
  /** Code carried by that error finish; `undefined` when the attempt did not fail. */
  readonly code: string | undefined
  /** Every tool call in the attempt whose `block-end` arguments are not a JSON object, in emission order. */
  readonly malformed: readonly MalformedToolCall[]
  /**
   * Every tool-call block that opened and never closed, in emission order.
   *
   * This is the second adapter's spelling of the same fact, not a different
   * failure: an adapter that validates a tool call on its own closing event can
   * give up before publishing `block-end` at all, and then the flag reaches the
   * stream as one terminal error instead of a closed block whose arguments are
   * bad. What survives in the chunk sequence is the pair — a `block-start` with
   * no matching `block-end`, in an attempt that ended in an error finish.
   *
   * `argumentLength` here counts the `argumentsDelta` text actually received,
   * because no assembled string was ever published to measure.
   */
  readonly unterminated: readonly MalformedToolCall[]
  /**
   * The reported shape: the attempt failed **and** carried at least one tool
   * call in either form — closed with unparseable arguments, or opened and
   * never closed.
   */
  readonly malformedToolJson: boolean
}

/**
 * Whether a raw argument string is a JSON object.
 * @param raw - the provider's argument string, exactly as it arrived.
 * @returns true for a parseable, non-null, non-array JSON value.
 */
export function isJsonObject(raw: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
}

/**
 * Accumulates one attempt's chunks into a {@link Verdict}.
 *
 * The tally is fed the attempt's own frames in order and answers only after the
 * attempt has ended: {@link verdict} is a snapshot, so a caller that reads it
 * early gets `failed: false` rather than a guess.
 */
export class AttemptTally {
  private readonly malformed: MalformedToolCall[] = []
  /** Tool-call blocks that opened and have not closed, keyed by block index. */
  private readonly open = new Map<number, { name: string; argumentLength: number }>()
  private failed = false
  private code: string | undefined

  /**
   * Fold one chunk.
   * @param chunk - one stream chunk from this attempt, in emission order.
   */
  push(chunk: StreamChunk): void {
    if (chunk.type === 'block-start') {
      // Only tool-call blocks can carry the malformed-arguments fact; a text or
      // reasoning block left open by a cut stream is a truncation, and counting
      // it here would turn this guard into a generic stream-closed retry.
      if (chunk.blockType !== 'tool-call') return
      this.open.set(chunk.index, { name: '', argumentLength: 0 })
      return
    }
    if (chunk.type === 'tool-call-delta') {
      const entry = this.open.get(chunk.index)
      if (entry === undefined) return
      if (entry.name.length === 0 && chunk.name !== undefined && chunk.name.length > 0) entry.name = chunk.name
      entry.argumentLength += chunk.argumentsDelta.length
      return
    }
    if (chunk.type === 'block-end') {
      this.open.delete(chunk.index)
      const block = chunk.block
      if (block.type !== 'tool-call') return
      if (isJsonObject(block.arguments)) return
      this.malformed.push({
        index: chunk.index,
        name: block.name,
        argumentLength: block.arguments.length,
      })
      return
    }
    if (chunk.type !== 'finish') return
    this.failed = chunk.reason.kind === 'error'
    this.code = chunk.reason.kind === 'error' ? chunk.reason.failure.code : undefined
  }

  /** The attempt as it stands; `malformedToolJson` requires both halves of the shape. */
  verdict(): Verdict {
    const unterminated: MalformedToolCall[] = []
    for (const [index, entry] of this.open) {
      unterminated.push({ index, name: entry.name, argumentLength: entry.argumentLength })
    }
    unterminated.sort((left, right) => left.index - right.index)
    return {
      failed: this.failed,
      code: this.code,
      malformed: [...this.malformed],
      unterminated,
      malformedToolJson: this.failed && (this.malformed.length > 0 || unterminated.length > 0),
    }
  }
}
