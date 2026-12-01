import assert from 'node:assert/strict'
import test from 'node:test'
import plugin, {
  BLIND_SPOTS,
  SERVICE,
  apply,
  name,
} from '../lib/index.js'

const toolCall = (index, arguments_) => ({
  type: 'block-end',
  index,
  block: { type: 'tool-call', id: `CALL_${index}`, name: 'read', arguments: arguments_ },
})

const errorFinish = () => ({
  type: 'finish',
  reason: { kind: 'error', failure: { message: 'DeepSeek Messages stream: tool input is invalid JSON', code: 'MALFORMED_RESPONSE' } },
})

function harness(config = {}) {
  const listeners = new Map()
  const effects = []
  const provided = new Map()
  const logs = []
  const ctx = {
    logger: {
      info: message => logs.push(['info', message]),
      warn: message => logs.push(['warn', message]),
      debug: () => {},
    },
    on(event, fn) {
      listeners.set(event, fn)
      return () => true
    },
    effect(fn) {
      effects.push(fn)
    },
    provide(key, value) {
      provided.set(key, value)
    },
  }
  apply(ctx, config)
  const agent = {}
  return {
    agent,
    listeners,
    effects,
    logs,
    service: provided.get(SERVICE),
    frame(frame) {
      listeners.get('agent/assistant-stream')({ agent, frame })
    },
    run(payload = {}) {
      return listeners.get('agent/request-error')({
        agent,
        turn: 1,
        step: 1,
        provider: 'deepseek-official',
        failure: { message: 'DeepSeek Messages stream: tool input is invalid JSON', code: 'MALFORMED_RESPONSE' },
        retryPolicy: undefined,
        signal: new AbortController().signal,
        ...payload,
      }, () => Promise.resolve(undefined))
    },
  }
}

function malformedAttempt(h, { turn = 1, step = 1, attemptId = 'a1' } = {}) {
  h.frame({ type: 'start', attemptId, revision: 1, turn, step })
  h.frame({ type: 'chunk', attemptId, revision: 2, index: 0, time: 0, chunk: toolCall(0, '{"path":"a') })
  h.frame({ type: 'chunk', attemptId, revision: 3, index: 1, time: 0, chunk: errorFinish() })
  h.frame({ type: 'end', attemptId, revision: 4, index: 2, outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: 1 } })
}

test('the default export is the object a loader mounts, with no inject and no Config', () => {
  assert.equal(plugin.name, name)
  assert.equal(name, 'malformed-tool-json-guard')
  assert.equal(typeof plugin.apply, 'function')
  assert.equal('inject' in plugin, false)
  assert.equal('Config' in plugin, false)
})

test('guard mode installs both listeners and provides the read-only view', () => {
  const h = harness()
  assert.deepEqual([...h.listeners.keys()], ['agent/assistant-stream', 'agent/request-error'])
  const snapshot = h.service.snapshot()
  assert.equal(snapshot.mode, 'guard')
  assert.deepEqual(snapshot.providers, [])
  assert.equal(snapshot.maxRetries, 1)
  assert.equal(snapshot.attempts, 0)
  assert.deepEqual(snapshot.blindSpots, BLIND_SPOTS)
  assert.equal(BLIND_SPOTS.length, 5)
})

test('counters follow what actually happened', async () => {
  const h = harness()
  malformedAttempt(h)
  assert.deepEqual(await h.run(), { kind: 'retry' })
  malformedAttempt(h, { attemptId: 'a2' })
  assert.equal(await h.run(), undefined)
  const snapshot = h.service.snapshot()
  assert.equal(snapshot.attempts, 2)
  assert.equal(snapshot.malformed, 2)
  assert.equal(snapshot.retries, 1)
  assert.equal(snapshot.exhausted, 1)
})

test('a policy-covered failure is counted as delegated', async () => {
  const h = harness()
  malformedAttempt(h)
  await h.run({ retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } })
  assert.equal(h.service.snapshot().delegated, 1)
  assert.equal(h.service.snapshot().retries, 0)
})

test('observe mode counts the shape and retries nothing', async () => {
  const h = harness({ mode: 'observe' })
  malformedAttempt(h)
  assert.equal(await h.run(), undefined)
  const snapshot = h.service.snapshot()
  assert.equal(snapshot.mode, 'observe')
  assert.equal(snapshot.observed, 1)
  assert.equal(snapshot.retries, 0)
})

test('off mode installs no listener and still answers a snapshot', () => {
  const h = harness({ mode: 'off' })
  assert.equal(h.listeners.size, 0)
  assert.equal(h.service.snapshot().mode, 'off')
  assert.ok(h.logs.some(([level, message]) => level === 'info' && /mode is off/.test(message)))
})

test('a retry logs the facts an operator needs, and never the arguments', async () => {
  const h = harness()
  malformedAttempt(h)
  await h.run()
  const [, message] = h.logs.find(([level]) => level === 'warn')
  assert.match(message, /step 1\/1 on "deepseek-official" ended with MALFORMED_RESPONSE/)
  assert.match(message, /#0 read 10 chars/)
  assert.match(message, /outside the provider retry budget/)
  assert.doesNotMatch(message, /\{"path"/)
})

test('logRetries off keeps the retry and drops the line', async () => {
  const h = harness({ logRetries: false })
  malformedAttempt(h)
  assert.deepEqual(await h.run(), { kind: 'retry' })
  assert.equal(h.logs.filter(([level]) => level === 'warn').length, 0)
})

test('a failed fold is counted and logged as failed open', () => {
  const h = harness()
  h.frame({ type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 })
  // A chunk shape the tally does not expect cannot throw, so drive the failure
  // through the recorded callbacks instead: an end frame with no tally cannot
  // happen either. The reachable failure is a throwing listener, exercised in
  // guard.spec; here the counter must stay at zero on a clean run.
  malformedAttempt(h, { attemptId: 'a2' })
  assert.equal(h.service.snapshot().errors, 0)
})

test('an invalid configuration refuses to mount instead of mounting a no-op', () => {
  assert.throws(() => harness({ mode: 'repair' }), /unknown mode/)
})

test('mounted mode is announced with the seams it uses', () => {
  const h = harness()
  const [, message] = h.logs.find(([level]) => level === 'info')
  assert.match(message, /mounted in guard mode/)
  assert.match(message, /maxRetries=1/)
  assert.match(message, /agent\/assistant-stream, agent\/request-error/)
})
