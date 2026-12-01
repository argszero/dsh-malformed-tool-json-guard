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
  assert.deepEqual(tally.verdict(), { failed: false, code: undefined, malformed: [{ index: 0, name: 'read', argumentLength: 1 }], unterminated: [], malformedToolJson: false })
})

const openCall = (index, name = 'read') => ({ type: 'block-start', index, blockType: 'tool-call' })
const delta = (index, argumentsDelta, name) => ({
  type: 'tool-call-delta',
  index,
  id: `CALL_${index}`,
  ...(name === undefined ? {} : { name }),
  argumentsDelta,
})

test('a tool call that opens and never closes, in a failed attempt, is the shape', () => {
  // The pi-ai adapter breaks on `toolcall_end` when the arguments did not parse,
  // so it never publishes `block-end`; the block's `block-start` is all that is left.
  const verdict = tallyOf(
    openCall(1),
    delta(1, '{"path":', 'read'),
    delta(1, '"a.txt'),
    errorFinish('INVALID_TOOL_ARGUMENTS'),
  )
  assert.equal(verdict.failed, true)
  assert.equal(verdict.code, 'INVALID_TOOL_ARGUMENTS')
  assert.deepEqual(verdict.malformed, [])
  assert.deepEqual(verdict.unterminated, [{ index: 1, name: 'read', argumentLength: 14 }])
  assert.equal(verdict.malformedToolJson, true)
})

test('the name may arrive on any delta of an open call', () => {
  const verdict = tallyOf(
    openCall(0),
    delta(0, '{'),
    delta(0, '"q":1}', 'grep'),
    errorFinish('INVALID_TOOL_ARGUMENTS'),
  )
  assert.deepEqual(verdict.unterminated, [{ index: 0, name: 'grep', argumentLength: 7 }])
})

test('a text block left open is not the shape', () => {
  // A stream cut off mid-text is a truncation, not malformed tool arguments.
  // Counting it here would make this guard a generic stream-closed retry.
  const verdict = tallyOf(
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'partial ans' },
    errorFinish('STREAM_CLOSED'),
  )
  assert.equal(verdict.failed, true)
  assert.deepEqual(verdict.unterminated, [])
  assert.equal(verdict.malformedToolJson, false)
})

test('an open tool call in an attempt that did not fail is not the shape', () => {
  const verdict = tallyOf(openCall(0), delta(0, '{"a'), { type: 'finish', reason: { kind: 'max-tokens' } })
  assert.equal(verdict.failed, false)
  assert.deepEqual(verdict.unterminated.map(call => call.index), [0])
  assert.equal(verdict.malformedToolJson, false)
})

test('a closed call is not also reported as unterminated', () => {
  const verdict = tallyOf(openCall(0), delta(0, '{"path":"a.txt"}'), toolCall(0, '{"path":"a.txt"}'), errorFinish())
  assert.deepEqual(verdict.unterminated, [])
  assert.equal(verdict.malformedToolJson, false)
})

test('unterminated calls are reported in emission order', () => {
  const verdict = tallyOf(openCall(2), openCall(0), delta(0, '{'), errorFinish('INVALID_TOOL_ARGUMENTS'))
  assert.deepEqual(verdict.unterminated.map(call => call.index), [0, 2])
})
