#!/usr/bin/env node
/**
 * Every claim this package makes is enforced by a test; this script proves it
 * by breaking one claim at a time and requiring the suite to notice.
 *
 * Each arm applies one textual mutation to one source file, rebuilds **with
 * `--noEmitOnError`** (a mutant that does not compile has measured nothing),
 * runs the suite, and requires a non-zero exit. A mutant the suite accepts is
 * reported as SURVIVED, and the script exits non-zero: an arm that survives is a
 * test that does not test what it says.
 *
 * The original sources are restored and the package rebuilt before the script
 * exits, whatever happened.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const tests = readdirSync(join(root, 'test'))
  .filter(name => name.endsWith('.spec.mjs'))
  .map(name => join('test', name))

/** Arms are (file, old text, new text); the mutation must apply exactly once. */
const ARMS = [
  ['src/verdict.ts', "!Array.isArray(parsed)", 'true', 'an array is accepted as a tool object'],
  ['src/verdict.ts', "typeof parsed === 'object' && ", '', 'a JSON string or number is accepted'],
  ['src/verdict.ts', 'parsed !== null && ', '', 'JSON null is accepted'],
  ['src/verdict.ts', "this.failed = chunk.reason.kind === 'error'", "this.failed = chunk.reason.kind !== 'stop'", 'a cancellation counts as a failure'],
  ['src/verdict.ts', 'malformedToolJson: this.failed && (this.malformed.length > 0 || unterminated.length > 0)', 'malformedToolJson: this.malformed.length > 0 || unterminated.length > 0', 'the shape is claimed without a failure'],
  ['src/verdict.ts', "if (chunk.blockType !== 'tool-call') return", 'if (false) return', 'a text block left open is counted as a tool call'],
  ['src/verdict.ts', '      this.open.delete(chunk.index)\n', '\n', 'a closed block stays open'],
  ['src/verdict.ts', 'entry.argumentLength += chunk.argumentsDelta.length', 'entry.argumentLength += 0', 'the streamed argument length is not counted'],
  ['src/verdict.ts', 'argumentLength: block.arguments.length', 'argumentLength: 0', 'the reported length is not the real one'],
  ['src/guard.ts', "if (verdict.code !== report.failure.code) {", 'if (false) {', 'the verdict is applied to a failure it did not classify'],
  ['src/guard.ts', 'if (policyCovers(report.retryPolicy, report.failure.code)) {', 'if (false) {', 'the provider policy is not consulted'],
  ['src/guard.ts', 'if (state.used >= policy.maxRetries) {', 'if (false) {', 'the retry budget is never spent'],
  ['src/guard.ts', 'state.used += 1', 'state.used += 0', 'a retry is not counted against the step'],
  ['src/guard.ts', 'if (policy.providers.length > 0 && !policy.providers.includes(report.provider)) {', 'if (false) {', 'the provider filter is not applied'],
  ['src/guard.ts', '      state.used = 0\n', '\n', 'a new step inherits the last step budget'],
  ['src/guard.ts', '    if (policy.observe) {', '    if (false) {', 'observe mode retries'],
  ['src/guard.ts', '    if (fused.aborted) {\n      policy.onDecline', '    if (false) {\n      policy.onDecline', 'a cancelled turn is retried'],
  ['src/guard.ts', 'const MAX_LIVE_ATTEMPTS = 64', 'const MAX_LIVE_ATTEMPTS = 128', 'the unfinished-attempt bound is not enforced'],
  ['src/guard.ts', '    policy.onAttempt(verdict)\n', '\n', 'a settled attempt is never reported'],
  ['src/guard.ts', '    return decision ?? next()', '    return decision ?? undefined', 'a declining listener swallows the failure'],
  ['src/index.ts', 'if (verdict.malformedToolJson) counters.malformed += 1', 'if (verdict.malformedToolJson) counters.malformed += 0', 'the malformed counter never moves'],
  ['src/index.ts', "  exhausted: 'exhausted',", "  exhausted: 'delegated',", 'an exhausted step is counted as delegated'],
  ['src/index.ts', '      counters.retries += 1', '      counters.retries += 0', 'the retry counter never moves'],
  ['src/config.ts', 'export const DEFAULT_MAX_RETRIES = 1', 'export const DEFAULT_MAX_RETRIES = 2', 'the default retry budget is not one'],
]

function run(command, args) {
  try {
    execFileSync(command, args, { cwd: root, stdio: 'pipe', timeout: 120_000 })
    return { ok: true, output: '' }
  } catch (error) {
    return { ok: false, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
const rows = []
let unapplied = 0
let survived = 0
let buildFailed = 0

for (const [file, find, replacement, description] of ARMS) {
  const path = join(root, file)
  const original = readFileSync(path, 'utf8')
  const occurrences = original.split(find).length - 1
  if (occurrences !== 1) {
    unapplied += 1
    rows.push({ description, outcome: `NOT-APPLIED (${occurrences} matches)` })
    console.log(`NOT-APPLIED ${file}: ${description} (${occurrences} matches)`)
    continue
  }
  writeFileSync(path, original.replace(find, replacement))
  let outcome
  try {
    const build = run(npx, ['tsc', '--noEmitOnError'])
    if (!build.ok) {
      buildFailed += 1
      outcome = 'BUILD-FAIL'
      console.log(`BUILD-FAIL ${file}: ${description}\n${build.output.split('\n').slice(0, 4).join('\n')}`)
    } else {
      const suite = run(process.execPath, ['--test', ...tests])
      if (suite.ok) {
        survived += 1
        outcome = 'SURVIVED'
        console.log(`SURVIVED   ${file}: ${description}`)
      } else {
        outcome = 'CAUGHT'
        console.log(`CAUGHT     ${file}: ${description}`)
      }
    }
  } finally {
    writeFileSync(path, original)
  }
  rows.push({ description, outcome })
}

const restore = run(npx, ['tsc', '--noEmitOnError'])
if (!restore.ok) {
  console.error(`FAIL: the restored sources do not build\n${restore.output}`)
  process.exit(1)
}

const caught = rows.filter(row => row.outcome === 'CAUGHT').length
console.log('')
console.log(`${caught}/${ARMS.length} arms CAUGHT, `
  + `${survived} SURVIVED, ${buildFailed} BUILD-FAIL, ${unapplied} NOT-APPLIED`)
if (survived > 0 || unapplied > 0 || buildFailed > 0) process.exit(1)
