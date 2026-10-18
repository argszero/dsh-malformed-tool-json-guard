/**
 * Config shape and its defaults.
 *
 * The object is deliberately not exported as the plugin's `Config`: cordis
 * validates `Config` with a `~standard` schema, so an object that is only read
 * here would be asked to validate itself. The loader passes plain data and
 * {@link resolveConfig} normalizes it.
 *
 * @module @argszero/dsh-malformed-tool-json-guard/config
 */

/** How the guard behaves. */
export type Mode =
  /** Retry the step when the attempt carried the shape (default). */
  | 'guard'
  /** Decide and count exactly as `guard` does, and retry nothing. */
  | 'observe'
  /** Install no listener. */
  | 'off'

/** Raw plugin configuration. */
export interface Config {
  /** Behaviour; defaults to `guard`. */
  readonly mode?: Mode
  /** Provider routes to recover; empty (the default) means every route. */
  readonly providers?: readonly string[]
  /**
   * Retries one step may spend; defaults to {@link DEFAULT_MAX_RETRIES}.
   * `0` diagnoses without retrying, which is `observe` with counters.
   */
  readonly maxRetries?: number
  /** Wait before the retried request; defaults to {@link DEFAULT_RETRY_DELAY_MS}. */
  readonly retryDelayMs?: number
  /** Emit one log line per retry; defaults to `true`. */
  readonly logRetries?: boolean
}

/**
 * One retry per step.
 *
 * The corruption is per response: a second response is an independent draw, so
 * one repeat tests it, while a third would mean the operator is paying for a
 * loop. The provider's own policy is a separate budget and is never touched.
 */
export const DEFAULT_MAX_RETRIES = 1

/** No wait: the corruption belongs to the response, not to a rate limit. */
export const DEFAULT_RETRY_DELAY_MS = 0

const MODES: readonly Mode[] = ['guard', 'observe', 'off']

/** Configuration with every default applied. */
export interface ResolvedConfig {
  readonly mode: Mode
  readonly providers: readonly string[]
  readonly maxRetries: number
  readonly retryDelayMs: number
  readonly logRetries: boolean
}

function count(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`malformed-tool-json-guard: ${name} must be a non-negative integer, got ${String(value)}`)
  }
  return value
}

/**
 * Apply defaults and reject values that would silently do nothing.
 * @param config - raw loader configuration.
 * @returns the normalized configuration.
 */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  const mode = config.mode ?? 'guard'
  if (!MODES.includes(mode)) throw new Error(`malformed-tool-json-guard: unknown mode ${JSON.stringify(mode)}`)
  const providers = [...(config.providers ?? [])]
  for (const provider of providers) {
    if (provider.length === 0) throw new Error('malformed-tool-json-guard: provider names must not be empty')
  }
  return {
    mode,
    providers,
    maxRetries: count('maxRetries', config.maxRetries ?? DEFAULT_MAX_RETRIES),
    retryDelayMs: count('retryDelayMs', config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS),
    logRetries: config.logRetries ?? true,
  }
}
