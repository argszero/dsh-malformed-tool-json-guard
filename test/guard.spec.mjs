import assert from 'node:assert/strict'
import test from 'node:test'
import { installGuard, policyCovers } from '../lib/guard.js'

const toolCall = (index, arguments_, name = 'read') => ({
  type: 'block-end',
  index,
  block: { type: 'tool-call', id: `CALL_${index}`, name, arguments: arguments_ },
})

const errorFinish = (code = 'MALFORMED_RESPONSE') => ({
  type: 'finish',
  reason: { kind: 'error', failure: { message: 'DeepSeek Messages stream: tool input is invalid JSON', code } },
})

const stopFinish = () => ({ type: 'finish', reason: { kind: 'stop' } })

/**
 * A context that records registrations and lets a test drive both listeners by
 * hand, so the frame sequence and the error dispatch are the only inputs.
 */
function harness(overrides = {}) {
  const registrations = []
  const listeners = new Map()
  const effects = []
  const calls = { attempt: [], retry: [], decline: [], failure: [] }
  const ctx = {
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
    on(name, fn, options) {
      registrations.push({ name, options })
      listeners.set(name, fn)
      return () => true
    },
    effect(fn) {
      effects.push(fn)
    },
  }
  installGuard(ctx, {
    observe: false,
    providers: [],
    maxRetries: 1,
    retryDelayMs: 0,
    onAttempt: verdict => calls.attempt.push(verdict),
    onRetry: facts => calls.retry.push(facts),
    onDecline: reason => calls.decline.push(reason),
    onFailure: error => calls.failure.push(error),
    ...overrides,
  })
  const agent = {}
  return {
    agent,
    registrations,
    effects,
    calls,
    frame(frame) {
      listeners.get('agent/assistant-stream')({ agent, frame })
    },
    run(payload = {}) {
      let nexts = 0
      const promise = listeners.get('agent/request-error')({
        agent,
        turn: 1,
        step: 1,
        provider: 'deepseek-official',
        failure: { message: 'DeepSeek Messages stream: tool input is invalid JSON', code: 'MALFORMED_RESPONSE' },
        retryPolicy: undefined,
        signal: new AbortController().signal,
        ...payload,
      }, () => {
        nexts += 1
        return Promise.resolve(undefined)
      })
      return { promise, nextCount: () => nexts }
    },
    listener(name) {
      return listeners.get(name)
    },
  }
}

/** Drive one whole attempt: start, chunks, end. */
function attempt(h, { attemptId = 'a1', turn = 1, step = 1, chunks = [], abandoned = false } = {}) {
  h.frame({ type: 'start', attemptId, revision: 1, turn, step })
  chunks.forEach((chunk, index) => {
    h.frame({ type: 'chunk', attemptId, revision: 2 + index, index, time: 0, chunk })
  })
  h.frame({
    type: 'end',
    attemptId,
    revision: 100,
    index: chunks.length,
    outcome: abandoned
      ? { kind: 'abandoned' }
      : { kind: 'committed', eventType: 'assistant/attempt', seq: 7 },
  })
}

const malformedAttempt = (h, options = {}) => attempt(h, {
  chunks: [toolCall(0, '{"path":"a'), errorFinish()],
  ...options,
})

test('both listeners register globally, and the error waterfall prepends', () => {
  const h = harness()
  assert.deepEqual(h.registrations.map(entry => entry.name), ['agent/assistant-stream', 'agent/request-error'])
  assert.deepEqual(h.registrations[0].options, { global: true })
  assert.deepEqual(h.registrations[1].options, { global: true, prepend: true })
})

test('the reported shape retries the step', async () => {
  const h = harness()
  malformedAttempt(h)
  const { promise, nextCount } = h.run()
  assert.deepEqual(await promise, { kind: 'retry' })
  assert.equal(nextCount(), 0)
  assert.deepEqual(h.calls.retry, [{
    turn: 1,
    step: 1,
    provider: 'deepseek-official',
    code: 'MALFORMED_RESPONSE',
    attempt: 1,
    toolCalls: [{ index: 0, name: 'read', argumentLength: 10 }],
  }])
})

test('an attempt that settled cleanly delegates', async () => {
  const h = harness()
  attempt(h, { chunks: [toolCall(0, '{"path":"a.txt"}'), errorFinish()] })
  const { promise, nextCount } = h.run()
  assert.equal(await promise, undefined)
  assert.equal(nextCount(), 1)
  assert.deepEqual(h.calls.decline, ['not-malformed'])
})

test('an error with no verdict at all delegates', async () => {
  const h = harness()
  const { promise, nextCount } = h.run()
  assert.equal(await promise, undefined)
  assert.equal(nextCount(), 1)
  assert.deepEqual(h.calls.decline, ['no-verdict'])
})

test('a verdict from another step is not applied to this failure', async () => {
  const h = harness()
  malformedAttempt(h, { turn: 1, step: 1 })
  const { promise, nextCount } = h.run({ step: 2 })
  assert.equal(await promise, undefined)
  assert.equal(nextCount(), 1)
  assert.deepEqual(h.calls.decline, ['no-verdict'])
})

test('a verdict from another turn is not applied to this failure', async () => {
  const h = harness()
  malformedAttempt(h, { turn: 4, step: 1 })
  const { promise } = h.run({ turn: 5, step: 1 })
  assert.equal(await promise, undefined)
  assert.deepEqual(h.calls.decline, ['no-verdict'])
})

test('a failure with a different code than the classified attempt delegates', async () => {
  const h = harness()
  malformedAttempt(h)
  const { promise } = h.run({ failure: { message: 'other', code: 'SERVER' } })
  assert.equal(await promise, undefined)
  assert.deepEqual(h.calls.decline, ['code-mismatch'])
})

test('providers narrow the guard, and an unlisted route delegates', async () => {
  const h = harness({ providers: ['deepseek-gateway'] })
  malformedAttempt(h)
  const { promise } = h.run({ provider: 'deepseek-official' })
  assert.equal(await promise, undefined)
  assert.deepEqual(h.calls.decline, ['provider'])
})

test('a listed route still retries', async () => {
  const h = harness({ providers: ['deepseek-official'] })
  malformedAttempt(h)
  assert.deepEqual(await h.run().promise, { kind: 'retry' })
})

test('an "always" policy already owns every failure, so this delegates', async () => {
  const h = harness()
  malformedAttempt(h)
  const { promise, nextCount } = h.run({
    retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 },
  })
  assert.equal(await promise, undefined)
  assert.equal(nextCount(), 1)
  assert.deepEqual(h.calls.decline, ['policy'])
})

test('a policy that already lists the code owns it, so this delegates', async () => {
  const h = harness()
  malformedAttempt(h)
  const { promise } = h.run({
    retryPolicy: {
      mode: 'normal', maxRetries: 5, retryableCodes: ['MALFORMED_RESPONSE'],
      initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0,
    },
  })
  assert.equal(await promise, undefined)
  assert.deepEqual(h.calls.decline, ['policy'])
})

test('a policy that lists other codes leaves this one to the plugin', async () => {
  const h = harness()
  malformedAttempt(h)
  assert.deepEqual(await h.run({
    retryPolicy: {
      mode: 'normal', maxRetries: 5, retryableCodes: ['SERVER'],
      initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0,
    },
  }).promise, { kind: 'retry' })
})

test('policyCovers answers for both shapes and for no policy', () => {
  const normal = codes => ({ mode: 'normal', maxRetries: 1, retryableCodes: codes, initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 })
  assert.equal(policyCovers(undefined, 'X'), false)
  assert.equal(policyCovers(normal(['X']), 'X'), true)
  assert.equal(policyCovers(normal(['Y']), 'X'), false)
  assert.equal(policyCovers({ mode: 'always', initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 }, 'X'), true)
})

test('one retry per step, then the budget is spent', async () => {
  const h = harness({ maxRetries: 1 })
  malformedAttempt(h, { attemptId: 'a1' })
  assert.deepEqual(await h.run().promise, { kind: 'retry' })
  // The loop reruns the same step: a second attempt, the same shape.
  malformedAttempt(h, { attemptId: 'a2' })
  const second = h.run()
  assert.equal(await second.promise, undefined)
  assert.equal(second.nextCount(), 1)
  assert.deepEqual(h.calls.decline, ['exhausted'])
  assert.equal(h.calls.retry.length, 1)
})

test('a new step starts with a fresh budget', async () => {
  const h = harness({ maxRetries: 1 })
  malformedAttempt(h, { attemptId: 'a1', step: 1 })
  assert.deepEqual(await h.run({ step: 1 }).promise, { kind: 'retry' })
  malformedAttempt(h, { attemptId: 'a2', step: 2 })
  assert.deepEqual(await h.run({ step: 2 }).promise, { kind: 'retry' })
  assert.equal(h.calls.retry.length, 2)
})

test('two retries are possible when the operator asks for two', async () => {
  const h = harness({ maxRetries: 2 })
  for (const id of ['a1', 'a2']) {
    malformedAttempt(h, { attemptId: id })
    assert.deepEqual(await h.run().promise, { kind: 'retry' })
  }
  assert.deepEqual(h.calls.retry.map(facts => facts.attempt), [1, 2])
})

test('observe decisions count and retry nothing', async () => {
  const h = harness({ observe: true })
  malformedAttempt(h)
  const { promise, nextCount } = h.run()
  assert.equal(await promise, undefined)
  assert.equal(nextCount(), 1)
  assert.deepEqual(h.calls.decline, ['observed'])
  assert.equal(h.calls.retry.length, 0)
})

test('a configured wait happens before the retry is answered', async () => {
  const h = harness({ retryDelayMs: 5 })
  malformedAttempt(h)
  const started = Date.now()
  assert.deepEqual(await h.run().promise, { kind: 'retry' })
  assert.ok(Date.now() - started >= 4, 'the wait was skipped')
})

test('a cancellation during the wait declines instead of retrying', async () => {
  const h = harness({ retryDelayMs: 10_000 })
  malformedAttempt(h)
  const controller = new AbortController()
  const { promise, nextCount } = h.run({ signal: controller.signal })
  controller.abort()
  assert.equal(await promise, undefined)
  assert.equal(nextCount(), 1)
  assert.deepEqual(h.calls.decline, ['aborted'])
  assert.equal(h.calls.retry.length, 0)
})

test('a turn cancelled before the decision declines instead of retrying', async () => {
  const h = harness()
  malformedAttempt(h)
  const controller = new AbortController()
  controller.abort()
  const { promise } = h.run({ signal: controller.signal })
  assert.equal(await promise, undefined)
  assert.deepEqual(h.calls.decline, ['aborted'])
})

test('disposing the plugin cancels an in-flight wait', async () => {
  const h = harness({ retryDelayMs: 10_000 })
  malformedAttempt(h)
  const { promise } = h.run()
  // The plugin registers one effect whose result is the disposer; running that
  // is what a profile unload does.
  assert.equal(h.effects.length, 1)
  const dispose = h.effects[0]()
  await dispose()
  assert.equal(await promise, undefined)
  assert.deepEqual(h.calls.decline, ['aborted'])
})

test('chunk frames for an attempt that never started are ignored', async () => {
  const h = harness()
  h.frame({ type: 'chunk', attemptId: 'ghost', revision: 1, index: 0, time: 0, chunk: toolCall(0, '{') })
  h.frame({ type: 'end', attemptId: 'ghost', revision: 2, index: 1, outcome: { kind: 'abandoned' } })
  assert.deepEqual(h.calls.attempt, [])
  const { promise } = h.run()
  assert.equal(await promise, undefined)
  assert.deepEqual(h.calls.decline, ['no-verdict'])
})

test('an abandoned attempt still produces a verdict for its step', async () => {
  const h = harness()
  malformedAttempt(h, { abandoned: true })
  assert.equal(h.calls.attempt.length, 1)
  assert.deepEqual(await h.run().promise, { kind: 'retry' })
})

test('the unfinished-attempt map is bounded and drops the oldest', () => {
  const h = harness()
  for (let index = 0; index < 65; index += 1) {
    h.frame({ type: 'start', attemptId: `a${index}`, revision: 1, turn: 1, step: 1 })
  }
  // The first start was evicted, so its end frame reaches no tally.
  h.frame({ type: 'end', attemptId: 'a0', revision: 2, index: 0, outcome: { kind: 'abandoned' } })
  assert.deepEqual(h.calls.attempt, [])
  // The newest is still tracked.
  h.frame({ type: 'end', attemptId: 'a64', revision: 2, index: 0, outcome: { kind: 'abandoned' } })
  assert.equal(h.calls.attempt.length, 1)
})

test('a throw while folding a frame is failed open and the loop keeps running', () => {
  const h = harness({ onAttempt: () => { throw new Error('boom') } })
  malformedAttempt(h)
  assert.equal(h.calls.failure.length, 1)
  assert.match(String(h.calls.failure[0]), /boom/)
})

test('a throw while deciding is failed open and delegates exactly once', async () => {
  const h = harness()
  malformedAttempt(h)
  const { promise, nextCount } = h.run({
    failure: { message: 'x', get code() { throw new Error('boom') } },
  })
  assert.equal(await promise, undefined)
  assert.equal(nextCount(), 1)
  assert.equal(h.calls.failure.length, 1)
})

test('a throw from the next listener propagates instead of being swallowed', async () => {
  const h = harness()
  const listener = h.listener('agent/request-error')
  await assert.rejects(
    () => listener({
      agent: h.agent,
      turn: 1,
      step: 1,
      provider: 'deepseek-official',
      failure: { message: 'x', code: 'MALFORMED_RESPONSE' },
      retryPolicy: undefined,
      signal: new AbortController().signal,
    }, () => Promise.reject(new Error('downstream'))),
    /downstream/,
  )
})

test('a non-failing attempt is reported to the caller too', () => {
  const h = harness()
  attempt(h, { chunks: [stopFinish()] })
  assert.equal(h.calls.attempt.length, 1)
  assert.equal(h.calls.attempt[0].malformedToolJson, false)
})

const openCall = (index, name) => ({ type: 'block-start', index, blockType: 'tool-call' })

const delta = (index, argumentsDelta, name) => ({
  type: 'tool-call-delta',
  index,
  id: `CALL_${index}`,
  ...(name === undefined ? {} : { name }),
  argumentsDelta,
})

test('an attempt whose tool call never closed still retries the step', async () => {
  // llm-pi-ai breaks out of `toolcall_end` and throws without publishing
  // `block-end`, so this is the only shape left on that adapter.
  const h = harness()
  attempt(h, {
    chunks: [openCall(0), delta(0, '{"path":"a', 'read'), errorFinish('INVALID_TOOL_ARGUMENTS')],
  })
  const { promise } = h.run({
    failure: { message: 'Tool call "read": unexpected end of JSON input', code: 'INVALID_TOOL_ARGUMENTS' },
  })
  assert.deepEqual(await promise, { kind: 'retry' })
  assert.equal(h.calls.retry.length, 1)
  assert.deepEqual(h.calls.retry[0].toolCalls, [{ index: 0, name: 'read', argumentLength: 10 }])
})

test('an attempt cut off in the middle of a text block does not retry', async () => {
  const h = harness()
  attempt(h, {
    chunks: [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'partial' },
      errorFinish('STREAM_CLOSED'),
    ],
  })
  assert.equal(await h.run({ failure: { message: 'stream closed', code: 'STREAM_CLOSED' } }).promise, undefined)
  assert.deepEqual(h.calls.decline, ['not-malformed'])
})

test('both forms in one attempt are reported together, in emission order', async () => {
  const h = harness()
  attempt(h, {
    chunks: [
      openCall(0),
      delta(0, '{"path"', 'read'),
      toolCall(1, '[1,2]', 'write'),
      errorFinish('INVALID_TOOL_ARGUMENTS'),
    ],
  })
  assert.deepEqual(await h.run({
    failure: { message: 'x', code: 'INVALID_TOOL_ARGUMENTS' },
  }).promise, { kind: 'retry' })
  assert.deepEqual(h.calls.retry[0].toolCalls.map(call => [call.index, call.name]), [[0, 'read'], [1, 'write']])
})
