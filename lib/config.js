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
/**
 * One retry per step.
 *
 * The corruption is per response: a second response is an independent draw, so
 * one repeat tests it, while a third would mean the operator is paying for a
 * loop. The provider's own policy is a separate budget and is never touched.
 */
export const DEFAULT_MAX_RETRIES = 1;
/** No wait: the corruption belongs to the response, not to a rate limit. */
export const DEFAULT_RETRY_DELAY_MS = 0;
const MODES = ['guard', 'observe', 'off'];
function count(name, value) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`malformed-tool-json-guard: ${name} must be a non-negative integer, got ${String(value)}`);
    }
    return value;
}
/**
 * Apply defaults and reject values that would silently do nothing.
 * @param config - raw loader configuration.
 * @returns the normalized configuration.
 */
export function resolveConfig(config = {}) {
    const mode = config.mode ?? 'guard';
    if (!MODES.includes(mode))
        throw new Error(`malformed-tool-json-guard: unknown mode ${JSON.stringify(mode)}`);
    const providers = [...(config.providers ?? [])];
    for (const provider of providers) {
        if (provider.length === 0)
            throw new Error('malformed-tool-json-guard: provider names must not be empty');
    }
    return {
        mode,
        providers,
        maxRetries: count('maxRetries', config.maxRetries ?? DEFAULT_MAX_RETRIES),
        retryDelayMs: count('retryDelayMs', config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS),
        logRetries: config.logRetries ?? true,
    };
}
