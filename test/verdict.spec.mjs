import assert from 'node:assert/strict'
import test from 'node:test'
import { AttemptTally, isJsonObject } from '../lib/verdict.js'

const toolCall = (index, arguments_, name = 'read') => ({
  type: 'block-end',
  index,
  block: { type: 'tool-call', id: `CALL_${index}`, name, arguments: arguments_ },
})

const errorFinish = (code = 'MALFORMED_RESPONSE') => ({
  type: 'finish',
  reason: { kind: 'error', failure: { message: 'DeepSeek Messages stream: tool input is invalid JSON', code } },
})

const tallyOf = (...chunks) => {
  const tally = new AttemptTally()
  for (const chunk of chunks) tally.push(chunk)
  return tally.verdict()
}

test('isJsonObject accepts an object and refuses everything else that parses', () => {
  assert.equal(isJsonObject('{"path":"a.txt"}'), true)
  assert.equal(isJsonObject('{}'), true)
  assert.equal(isJsonObject('[]'), false)
  assert.equal(isJsonObject('"text"'), false)
  assert.equal(isJsonObject('null'), false)
  assert.equal(isJsonObject('42'), false)
  assert.equal(isJsonObject('true'), false)
})

test('isJsonObject refuses a string that does not parse', () => {
  assert.equal(isJsonObject('{"path":"a'), false)
  assert.equal(isJsonObject(''), false)
})

test('a truncated tool call plus an error finish is the shape', () => {
  const verdict = tallyOf(toolCall(0, '{"path":"a'), errorFinish())
  assert.equal(verdict.failed, true)
  assert.equal(verdict.code, 'MALFORMED_RESPONSE')
  assert.equal(verdict.malformedToolJson, true)
  assert.deepEqual(verdict.malformed, [{ index: 0, name: 'read', argumentLength: 10 }])
})

test('a tool call that parses to an array is the shape too', () => {
  // The adapter's own object() check rejects it, so the retry must cover it.
  assert.equal(tallyOf(toolCall(0, '[1,2]'), errorFinish()).malformedToolJson, true)
})

test('a well-formed tool call is never the shape', () => {
  const verdict = tallyOf(toolCall(0, '{"path":"a.txt"}'), errorFinish())
  assert.equal(verdict.failed, true)
  assert.deepEqual(verdict.malformed, [])
  assert.equal(verdict.malformedToolJson, false)
})

test('a failed attempt without any tool call is not the shape', () => {
  const verdict = tallyOf({ type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } }, errorFinish())
  assert.equal(verdict.malformedToolJson, false)
})

test('a malformed call in an attempt that did not fail is not the shape', () => {
  // max-tokens truncation is pruned by the assembler; it is a different problem.
  const verdict = tallyOf(toolCall(0, '{"path":"a'), { type: 'finish', reason: { kind: 'max-tokens' } })
  assert.equal(verdict.failed, false)
  assert.equal(verdict.code, undefined)
  assert.equal(verdict.malformed.length, 1)
  assert.equal(verdict.malformedToolJson, false)
})

test('a normal stop is not a failure', () => {
  const verdict = tallyOf(toolCall(0, '{"path":"a.txt"}'), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(verdict.failed, false)
  assert.equal(verdict.code, undefined)
})

test('a cancellation is not a failure and carries no code', () => {
  const verdict = tallyOf(toolCall(0, '{'), {
    type: 'finish',
    reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } },
  })
  assert.equal(verdict.failed, false)
  assert.equal(verdict.code, undefined)
  assert.equal(verdict.malformedToolJson, false)
})

test('the code comes from the terminal chunk, whatever it is', () => {
  assert.equal(tallyOf(errorFinish('ANYTHING_ELSE')).code, 'ANYTHING_ELSE')
})

test('every malformed call is reported, in emission order', () => {
  const verdict = tallyOf(
    toolCall(0, '{"path":"a'),
    toolCall(1, '{"path":"b.txt"}', 'write'),
    toolCall(2, '[', 'grep'),
    errorFinish(),
  )
  assert.deepEqual(verdict.malformed.map(call => [call.index, call.name]), [[0, 'read'], [2, 'grep']])
})

test('an unnamed call is still reported, with an empty name', () => {
  const verdict = tallyOf(toolCall(0, '{', ''), errorFinish())
  assert.equal(verdict.malformed[0].name, '')
})

test('deltas and usage do not affect the verdict', () => {
  const verdict = tallyOf(
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'CALL_0', name: 'read', argumentsDelta: '{"path"' },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
    toolCall(0, '{'),
    errorFinish(),
  )
  assert.equal(verdict.malformedToolJson, true)
  assert.equal(verdict.malformed.length, 1)
})

test('verdict() is a snapshot, not a live view', () => {
  const tally = new AttemptTally()
  tally.push(toolCall(0, '{'))
  tally.push(errorFinish())
  const first = tally.verdict()
  first.malformed.push({ index: 99, name: 'injected', argumentLength: 1 })
  assert.equal(tally.verdict().malformed.length, 1)
})

test('an unfinished attempt reads as not failed', () => {
  const tally = new AttemptTally()
  tally.push(toolCall(0, '{'))
  assert.deepEqual(tally.verdict(), { failed: false, code: undefined, malformed: [{ index: 0, name: 'read', argumentLength: 1 }], malformedToolJson: false })
})
