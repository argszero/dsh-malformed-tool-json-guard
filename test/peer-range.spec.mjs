import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import semver from 'semver'

const manifest = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))

/** The line this package claims, one explicit segment per released line. */
const RANGE = manifest.peerDependencies['@deepseek-ai/dsh-llm']

/**
 * Versions that must be admitted: every released line, the shipping version of
 * each line once it stops being a prerelease, and the prerelease successors a
 * line gains while it is still open.
 */
const ADMITTED = [
  '0.1.7-rc.2',
  '0.1.7',
  '0.2.0-rc.1',
  '0.2.0-rc.2',
  '0.2.0',
  '0.2.1-alpha.1',
  '0.2.1-alpha.1.1',
  '0.2.1-alpha.5',
  '0.2.1-rc.1',
  '0.2.1-rc.2',
  '0.2.1-rc.5',
  '0.2.1',
  '0.2.2-alpha.2',
  '0.2.2-alpha.3',
  '0.2.2-rc.5',
  '0.2.2',
  '0.2.3-alpha.1',
  '0.2.3-alpha.3',
  '0.2.3',
]

/**
 * Versions that must be refused under both readings: everything before the
 * first line this package claims, and every line after the last one.
 *
 * The pair that catches a segment boundary drawn at a prerelease instead of a
 * line is `0.1.7-alpha.2` / `0.1.7-rc.2`: a range that opened at the line's
 * first prerelease would admit the alpha, and one that opened at `0.1.7-rc.1`
 * would refuse the rc this package was measured against.
 */
const REFUSED = [
  '0.1.6',
  '0.1.7-alpha.2',
  '0.1.8-rc.1',
  '0.1.8',
  '0.2.0-alpha.1',
  '0.2.2-0',
  '0.2.3-0',
  '0.2.4-0',
  '0.2.4',
  '0.3.0',
]

/** Every version this package claims, read both ways a consumer may resolve. */
const readings = version => ({
  default: semver.satisfies(version, RANGE),
  includePrerelease: semver.satisfies(version, RANGE, { includePrerelease: true }),
})

test('the peer range is one explicit segment per released line', () => {
  assert.equal(RANGE.split('||').length, 5, RANGE)
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-agent'], RANGE)
})

test('the cordis peer admits exactly the version each measured line installs', () => {
  const range = manifest.peerDependencies['@deepseek-ai/cordis']
  assert.equal(range.split('||').length, 4, range)
  // Read off the installed probe trees, not guessed: the lines up to
  // 0.2.1-rc.5 install 4.0.5, the 0.2.2 alphas 4.0.6-alpha.2, then 4.1.0,
  // then 4.2.0-alpha.2 from 0.2.3-alpha.2 on.
  const installed = ['4.0.2', '4.0.5', '4.0.6-alpha.2', '4.1.0', '4.2.0-alpha.1', '4.2.0-alpha.2']
  for (const version of installed) {
    assert.equal(semver.satisfies(version, range), true, `${version} is refused by default`)
    assert.equal(semver.satisfies(version, range, { includePrerelease: true }), true,
      `${version} is admitted only with includePrerelease`)
  }
  const refused = ['4.0.1', '4.0.6-0', '4.3.0-0', '4.3.0', '5.0.0']
  for (const version of refused) {
    assert.equal(semver.satisfies(version, range), false, `${version} is admitted by default`)
    assert.equal(semver.satisfies(version, range, { includePrerelease: true }), false,
      `${version} is admitted with includePrerelease`)
  }
})

test('every admitted line reads the same to both consumers', () => {
  for (const version of ADMITTED) {
    const { default: asDefault, includePrerelease } = readings(version)
    assert.equal(asDefault, true, `${version} is not admitted`)
    assert.equal(includePrerelease, true, `${version} is admitted only with includePrerelease`)
  }
})

test('every refused version is refused under both readings', () => {
  for (const version of REFUSED) {
    const { default: asDefault, includePrerelease } = readings(version)
    assert.equal(asDefault, false, `${version} is admitted by default`)
    assert.equal(includePrerelease, false, `${version} is admitted with includePrerelease`)
  }
})

test('the two readings admit exactly the same generated versions', () => {
  const generated = []
  for (const major of [0]) {
    for (const minor of [1, 2, 3]) {
      for (const patch of [0, 6, 7, 8, 9]) {
        generated.push(`${major}.${minor}.${patch}`)
        for (const tag of ['alpha.1', 'alpha.5', 'rc.1', 'rc.2']) {
          generated.push(`${major}.${minor}.${patch}-${tag}`)
        }
      }
    }
  }
  const disagreements = generated.filter(version => readings(version).default !== readings(version).includePrerelease)
  assert.deepEqual(disagreements, [])
})
