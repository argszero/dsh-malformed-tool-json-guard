#!/usr/bin/env node
/**
 * Measure every released line this package claims, by driving that line's own
 * shipped adapter against a real loopback Messages endpoint.
 *
 * Nothing here is a transcription of the code under test: the adapter, its
 * option resolver, its file store and its error type all come from the line's
 * own install directory, and the response is served over HTTP so the shipped
 * SSE parser, replay assembler and translator all run.
 *
 * Four things are asserted per line, and a line that cannot be measured is a
 * failure rather than a skip:
 *
 * 1. **The defect is there.** A response whose tool-call arguments never became
 *    a JSON object makes that line's adapter reject the attempt with
 *    `MALFORMED_RESPONSE` — after it emitted the assembled `block-end` chunk,
 *    which is what makes the fact observable to a listener at all.
 * 2. **The runtime publishes it as a finish.** The shipped `dsh-llm` bundle
 *    still converts an adapter throw into a terminal `{ kind: 'error', failure }`
 *    finish chunk, and the failure object the adapter threw (`LlmError.failure`)
 *    is exactly the one that conversion carries.
 * 3. **The verdict follows.** Feeding this package's `AttemptTally` the chunks
 *    that line produced, plus the terminal chunk the runtime builds from the
 *    throw, yields `malformedToolJson: true`.
 * 4. **Nothing else moved.** Three control responses — complete arguments, a
 *    `max_tokens` truncation the assembler prunes, and a text-only answer —
 *    each yield `malformedToolJson: false`.
 *
 * The peer range this package declares is read from `package.json`; every
 * probed version must satisfy it under **both** readings (default, and with
 * `includePrerelease`), and every published version it admits must be probed.
 */
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import semver from 'semver'
import { AttemptTally } from '../lib/verdict.js'

const root = process.cwd()
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const declared = manifest.peerDependencies?.['@deepseek-ai/dsh-llm']
if (typeof declared !== 'string' || declared.length === 0) {
  console.error('FAIL: package.json declares no @deepseek-ai/dsh-llm peer range')
  process.exit(1)
}

const MODEL = 'deepseek-flash'
const START = { type: 'message_start', message: { id: 'msg_probe', model: MODEL, usage: { input_tokens: 12, output_tokens: 1 } } }
const end = reason => [
  { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
]
const sse = events => events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

/** The reported shape: a tool call whose arguments never closed into JSON. */
const malformed = [
  START,
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'CALL_A', name: 'read', input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a' } },
  { type: 'content_block_stop', index: 0 },
  ...end('tool_use'),
]
/** Control 1: the same call with arguments that do close. */
const complete = [
  START,
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'CALL_A', name: 'read', input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt"}' } },
  { type: 'content_block_stop', index: 0 },
  ...end('tool_use'),
]
/** Control 2: the same truncation, but the provider says so. */
const truncated = [
  START,
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'CALL_A', name: 'read', input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a' } },
  { type: 'content_block_stop', index: 0 },
  ...end('max_tokens'),
]
/** Control 3: no tool call at all. */
const textOnly = [
  START,
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
  { type: 'content_block_stop', index: 0 },
  ...end('end_turn'),
]

/** Serve one fixed SSE response on a loopback port for the length of one request. */
async function serve(events) {
  const body = sse(events)
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/event-stream')
    response.end(body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const close = () => new Promise(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
  return { url: `http://127.0.0.1:${address.port}/anthropic`, close }
}

/** Load one line's shipped adapter and its own option resolver. */
async function loadLine(dir) {
  const require = createRequire(join(dir, 'package.json'))
  const entry = require.resolve('@deepseek-ai/dsh-llm-deepseek')
  const llmEntry = require.resolve('@deepseek-ai/dsh-llm')
  return {
    adapter: await import(pathToFileURL(entry).href),
    llm: await import(pathToFileURL(llmEntry).href),
    llmBundlePath: llmEntry,
  }
}

/** Drive one response through the line's adapter and collect what it produced. */
async function capture(line, events) {
  const endpoint = await serve(events)
  const baseURL = endpoint.url
  const instance = new line.adapter.DeepSeekAdapter({
    options: () => line.adapter.resolveAdapterOptions({ baseURL }),
    resolveAuth: () => Promise.resolve({ headers: { 'x-api-key': 'probe' } }),
    resolveUserId: () => 'probe',
    resolveAttachments: () => undefined,
    resolveImageAccess: () => undefined,
    resolveFiles: () => new line.adapter.DeepSeekFileStore(),
    prepareExtensions: () => Promise.resolve({ fields: {}, accept: async () => {} }),
  })
  const chunks = []
  let thrown
  try {
    for await (const chunk of instance.stream({
      provider: 'deepseek-official',
      model: MODEL,
      messages: [line.llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'read a.txt' }] })],
    })) chunks.push(chunk)
  } catch (error) {
    thrown = error
  } finally {
    await endpoint.close()
  }
  return { chunks, thrown }
}

/**
 * The terminal chunk the shipped runtime builds from an adapter throw.
 *
 * `adapterFailureChunk` in the shipped `dsh-llm` bundle is
 * `{ type: 'finish', reason: aborted ? {kind:'aborted',failure} : {kind:'error',failure} }`
 * with `failure = normalizeLlmFailure(error)`; for an `LlmError` that is the
 * error's own `failure` projection, which the line supplies here rather than
 * this probe rebuilding it. Only the error-vs-aborted branch is restated, and
 * that shape is asserted against the bundle separately.
 */
function terminalChunk(thrown) {
  return { type: 'finish', reason: { kind: 'error', failure: thrown.failure } }
}

/** Whether the shipped runtime still converts an adapter throw into an error finish. */
function runtimeConverts(bundlePath) {
  if (!existsSync(bundlePath)) return false
  const source = readFileSync(bundlePath, 'utf8')
  return /function adapterFailureChunk\(error, signal\) \{/.test(source)
    && /const failure = normalizeLlmFailure\(error\);/.test(source)
    && /type: "finish",\s*\n\s*reason: signal\?\.aborted \|\| failure\.code === "ABORTED" \? \{\s*\n\s*kind: "aborted"/.test(source)
}

/** Fold one attempt's chunks, plus the runtime's terminal chunk when the adapter threw. */
function verdictOf({ chunks, thrown }) {
  const tally = new AttemptTally()
  for (const chunk of chunks) tally.push(chunk)
  if (thrown !== undefined) tally.push(terminalChunk(thrown))
  return tally.verdict()
}

/** Every probed line, by directory name. */
function lines() {
  return readdirSync(join(root, 'probe'), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('line-'))
    .map(entry => ({ dir: join(root, 'probe', entry.name), version: entry.name.slice('line-'.length) }))
    .sort((a, b) => semver.compare(a.version, b.version))
}

const probeDirs = lines()
if (probeDirs.length === 0) {
  console.error('FAIL: no probe/line-* directory to measure')
  process.exit(1)
}

const rows = []
let failures = 0

for (const { dir, version } of probeDirs) {
  const admittedDefault = semver.satisfies(version, declared)
  const admittedIncludePrerelease = semver.satisfies(version, declared, { includePrerelease: true })
  if (admittedDefault !== admittedIncludePrerelease) {
    console.error(`FAIL ${version}: the declared range reads differently to the two consumers `
      + `(default=${admittedDefault}, includePrerelease=${admittedIncludePrerelease})`)
    failures += 1
    continue
  }
  if (!admittedDefault) {
    console.error(`FAIL ${version}: probed but not admitted by ${declared}`)
    failures += 1
    continue
  }
  if (!existsSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh-llm-deepseek'))) {
    console.error(`FAIL ${version}: probe directory holds no installed adapter`)
    failures += 1
    continue
  }

  let line
  try {
    line = await loadLine(dir)
  } catch (error) {
    console.error(`FAIL ${version}: adapter did not load: ${String(error)}`)
    failures += 1
    continue
  }

  // 1 + 3: the reported shape, measured through the line's own adapter.
  const broken = await capture(line, malformed)
  const brokenVerdict = verdictOf(broken)
  const defect = broken.thrown?.failure?.code === 'MALFORMED_RESPONSE'
  const blockEnded = broken.chunks.some(chunk =>
    chunk.type === 'block-end' && chunk.block.type === 'tool-call' && chunk.block.arguments === '{"path":"a')
  const verdict = brokenVerdict.malformedToolJson === true && brokenVerdict.failed === true

  // 2: the shipped runtime still normalizes an adapter throw into a finish chunk.
  const converts = runtimeConverts(line.llmBundlePath)

  // 4: the control arms.
  const completeVerdict = verdictOf(await capture(line, complete))
  const truncatedVerdict = verdictOf(await capture(line, truncated))
  const textOnlyVerdict = verdictOf(await capture(line, textOnly))
  const controls = !completeVerdict.malformedToolJson
    && !truncatedVerdict.malformedToolJson
    && !textOnlyVerdict.malformedToolJson

  const ok = defect && blockEnded && verdict && converts && controls
  if (!ok) failures += 1
  rows.push({ version, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${version.padEnd(14)} `
    + `defect=${defect} blockEnd=${blockEnded} verdict=${verdict} runtime=${converts} controls=${controls}  `
    + `code=${broken.thrown?.failure?.code ?? '(none)'} `
    + `malformed=${brokenVerdict.malformed.map(call => `${call.name}:${call.argumentLength}`).join('|')}`)
}

console.log('')
const passed = rows.filter(row => row.ok).length
console.log(`${passed}/${probeDirs.length} probed lines pass (peer range: ${declared})`)
if (rows.length !== probeDirs.length || failures > 0) {
  console.error(`${failures} line(s) failed`)
  process.exit(1)
}

/**
 * And the other half of the claim: every version the range admits that the
 * registry publishes is one of the probed lines, so "admits" and "measured"
 * are the same set. The admitted set is computed here from the declared range
 * and the registry's own version list, never compared by eye.
 */
const { execFileSync } = await import('node:child_process')
const published = JSON.parse(execFileSync('npm', [
  'view', '@deepseek-ai/dsh-llm-deepseek', 'versions', '--json',
  '--proxy', 'http://127.0.0.1:6501', '--https-proxy', 'http://127.0.0.1:6501',
], { encoding: 'utf8', env: process.env }))
/** Both readings of the declared range must agree on every published version. */
const disagreements = published.filter(version =>
  semver.satisfies(version, declared) !== semver.satisfies(version, declared, { includePrerelease: true }))
if (disagreements.length > 0) {
  console.error(`FAIL: the declared range reads differently under includePrerelease for [${disagreements.join(' ')}]`)
  process.exit(1)
}
const admitted = published
  .filter(version => semver.satisfies(version, declared))
  .sort((a, b) => semver.compare(a, b))
const probed = probeDirs.map(entry => entry.version).sort((a, b) => semver.compare(a, b))
const missing = admitted.filter(version => !probed.includes(version))
const extra = probed.filter(version => !admitted.includes(version))
console.log(`admits ${admitted.length} published version(s): ${admitted.join(' ')}`)
if (missing.length > 0 || extra.length > 0) {
  console.error(`FAIL: admitted-but-unprobed=[${missing.join(' ')}] probed-but-unadmitted=[${extra.join(' ')}]`)
  process.exit(1)
}
console.log('the admitted set and the measured set are the same set')

/**
 * And the refused side, measured rather than assumed: the boundaries this range
 * excludes are excluded under both readings, and every published version it
 * refuses is refused the same way. A range that widened by accident shows up
 * here as an admitted boundary.
 */
const boundaries = ['0.1.7-rc.1', '0.1.8-0', '0.1.8', '0.2.0-0', '0.2.0-alpha.1', '0.2.2-0', '0.2.3-0', '0.2.4-0', '0.2.4']
const admittedBoundary = boundaries.filter(version =>
  semver.satisfies(version, declared) || semver.satisfies(version, declared, { includePrerelease: true }))
if (admittedBoundary.length > 0) {
  console.error(`FAIL: the declared range admits boundary [-${admittedBoundary.join(' ')}-], which it must refuse`)
  process.exit(1)
}
const refused = published.filter(version => !semver.satisfies(version, declared))
console.log(`refuses ${refused.length} published version(s): ${refused.join(' ')}`)
console.log(`refuses every boundary: ${boundaries.join(' ')}`)
