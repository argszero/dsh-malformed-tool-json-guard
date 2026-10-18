import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAY_MS,
  resolveConfig,
} from '../lib/config.js'

test('defaults: guard, every route, one retry, no wait, logging on', () => {
  assert.deepEqual(resolveConfig(), {
    mode: 'guard',
    providers: [],
    maxRetries: DEFAULT_MAX_RETRIES,
    retryDelayMs: DEFAULT_RETRY_DELAY_MS,
    logRetries: true,
  })
  assert.equal(DEFAULT_MAX_RETRIES, 1)
  assert.equal(DEFAULT_RETRY_DELAY_MS, 0)
})

test('an unknown mode is rejected instead of silently equalling guard', () => {
  assert.throws(() => resolveConfig({ mode: 'repair' }), /unknown mode "repair"/)
})

test('providers are copied, so later mutation of the array reaches nothing', () => {
  const providers = ['deepseek-official']
  const resolved = resolveConfig({ providers })
  providers.push('deepseek-gateway')
  assert.deepEqual(resolved.providers, ['deepseek-official'])
})

test('an empty provider name is rejected', () => {
  assert.throws(() => resolveConfig({ providers: [''] }), /provider names must not be empty/)
})

test('maxRetries accepts zero, which diagnoses without retrying', () => {
  assert.equal(resolveConfig({ maxRetries: 0 }).maxRetries, 0)
})

test('maxRetries rejects negatives and fractions', () => {
  assert.throws(() => resolveConfig({ maxRetries: -1 }), /maxRetries must be a non-negative integer/)
  assert.throws(() => resolveConfig({ maxRetries: 1.5 }), /maxRetries must be a non-negative integer/)
})

test('retryDelayMs rejects values a timer cannot honour', () => {
  assert.throws(() => resolveConfig({ retryDelayMs: -5 }), /retryDelayMs must be a non-negative integer/)
  assert.throws(() => resolveConfig({ retryDelayMs: Number.NaN }), /retryDelayMs must be a non-negative integer/)
})

test('logRetries can be turned off', () => {
  assert.equal(resolveConfig({ logRetries: false }).logRetries, false)
})
