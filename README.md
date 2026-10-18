# dsh-malformed-tool-json-guard

Retries one step when a model attempt fails because the response carried a tool
call whose assembled arguments are not a JSON object.

A [discussion #10195](https://github.com/deepseek-ai/deepseek-harness/discussions/10195)
report describes DSH Desktop 0.2.1-rc.2 on Windows 11 answering, through
`https://api.deepseek.com/anthropic` with `deepseek-flash`:

```
MALFORMED_RESPONSE: tool input is invalid JSON
```

at least three times in thirty minutes, each time abandoning the whole turn with
no retry. The plugin turns that abandoned turn into one bounded retry.

## What actually happens

`@deepseek-ai/dsh-llm-deepseek` validates the arguments of every tool call after
the provider's stream has closed its blocks:

```ts
// packages/llm/llm-deepseek/src/translate.ts
if (reason.kind !== 'max-tokens') {
  for (const { content } of blocks.values()) {
    if (content.type !== 'tool-call') continue
    let parsed: unknown
    try { parsed = JSON.parse(content.arguments) } catch (_invalidProviderToolJson) { return malformed('tool input is invalid JSON') }
    object(parsed)
  }
}
```

A truncated response is pruned by the shared assembler and never reaches that
loop, so this branch means the stream delivered a complete, closed tool-call
block whose argument string is not JSON.

The provider retry policy does not cover it. Its default eligible set is

```ts
const DEFAULT_RETRYABLE_CODES = Object.freeze([
  EMPTY_RESPONSE_CODE, 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT',
])
```

(packages/llm/llm/src/retry-policy.ts) — five codes, and `MALFORMED_RESPONSE` is
not one of them. So the strictly worse *empty* response is retried up to five
times, while a response that at least carried a parseable request to retry is
abandoned on the first occurrence.

## Why this is a plugin and not a config edit

`retryPolicy.retryableCodes` can be widened to include `MALFORMED_RESPONSE`, and
on a plain configuration file that is the whole fix. On the desktop build it is
not reachable: a profile's `cordis.yml` config entries **replace** the provider
config object as a whole rather than merging into it, so the entry has to restate
every field the deployment needs, and the desktop's own route configuration lives
inside the packaged `app.asar`, where an overlay is the only way in. The people
who hit this are running a released desktop build, not a source checkout.

`mode: 'always'` also exists and retries every failure. That is a blunt instrument
for one code: it makes a deterministic 400, an invalid key and a cancelled turn
all eligible, and it is exactly what the retry policy's own docs warn about.

## What the plugin does

It observes two global events, which every provider's agent loop emits for every
attempt, so it is provider-agnostic and holds no reference to the `llm` service:

- `agent/assistant-stream` — the attempt's own chunk frames. The plugin folds
  them into an `AttemptTally`: every `block-end` chunk of a tool call whose
  `arguments` is not a JSON object is recorded, and the terminal `finish` chunk
  supplies `failed` and the failure code.
- `agent/request-error` (`prepend: true`) — the decision point. When the
  attempt's failure code is `MALFORMED_RESPONSE` **and** the tally recorded at
  least one such call, the listener returns `{ kind: 'retry' }`. Otherwise it
  returns nothing and the failure propagates exactly as before.

Both halves are required. A failure code alone would also fire on an attempt
whose tool calls were fine, and a malformed call alone would also fire on an
attempt that recovered by itself. The shape the report describes has both.

The retry is safe because the failed attempt committed nothing: `JSON.parse`
fails before the assistant message is produced at all, so no tool ran and no
assistant message was appended. The only trace of the discarded attempt is its
own `assistant/attempt` record. A retry costs tokens, nothing else.

The plugin never repairs a response, never writes the session log, never writes
to disk, and never mutates the frozen chunk payload it reads. It also does not
spend the provider's retry budget: `maxRetries` here is its own bound, default
`1`, and re-entry from the same step is guarded.

## Measured

Every line this package declares is measured by driving that line's own shipped
adapter against a real loopback Messages endpoint — the shipped SSE parser,
replay assembler and translator all run — and then folding the chunks the
adapter actually produced into this package's own `AttemptTally`
(`scripts/probe-lines.mjs`):

| line | adapter throws `MALFORMED_RESPONSE` | `block-end` emitted first | tally says the shape | runtime converts the throw | three controls clean |
|---|---|---|---|---|---|
| 0.1.7-rc.2 … 0.2.1-rc.2 (10 published lines) | yes | yes | yes | yes | yes |

```
10/10 probed lines pass
admits 10 published version(s): 0.1.7-rc.2 0.2.0-rc.1 0.2.0-rc.2 0.2.1-alpha.1 … 0.2.1-rc.2
the admitted set and the measured set are the same set
refuses 27 published version(s); refuses every boundary
```

The three controls are the same response with arguments that do close, the same
truncation with `stop_reason: max_tokens` (pruned upstream, no failure), and a
text-only answer. None of them is claimed, so the guard only claims the reported
shape.

## Three hypotheses the source rules out

The discussion thread floated several causes. Only the last one survives:

- **A CJK character split across SSE frames.** False. `parseSse` feeds a
  `TextDecoderStream`, which decodes across frame boundaries, and the assembled
  string is what gets parsed — a split multi-byte character reassembles before
  `JSON.parse` ever sees it.
- **`startBlock.input` overwriting accumulated arguments.** False under the
  Anthropic block contract the adapter implements: `content_block_start` carries
  an empty object for a tool call, and every argument byte arrives as
  `input_json_delta`. The accumulator starts from the deltas.
- **A truncated stream.** Would surface as `STREAM_CLOSED` from the same file's
  final line, not `MALFORMED_RESPONSE`. This code proves `message_stop` arrived
  and the block closed, so the bad JSON was assembled upstream of the harness.

That is the reason this plugin retries rather than repairs: the corruption is not
in the harness, and the harness cannot see where it happened.

## Usage

Mount it as a plugin; with a bundle-aware profile, the shipped patch is enough:

```yaml
# cordis.yml
- insert:
    - id: malformed-tool-json-guard
      name: '@argszero/dsh-malformed-tool-json-guard'
      config:
        mode: guard
```

or, for a source checkout:

```sh
pnpm dsh --profile <profile> --patch ./cordis.patch.yml "task"
```

## Configuration

| key | default | meaning |
|---|---|---|
| `mode` | `guard` | `guard` retries; `observe` decides and counts exactly as `guard` does and retries nothing; `off` installs no listener. |
| `providers` | `[]` (every route) | Provider ids to recover. |
| `maxRetries` | `1` | Retries one step may spend. `0` diagnoses without retrying. |
| `retryDelayMs` | `0` | Wait before the retried request. The corruption belongs to the response, not to a rate limit. |
| `logRetries` | `true` | Emit one log line per retry, naming the tool and the argument length. |

## Reading the counters

`{{malformedToolJsonGuard}}` serves a read-only `snapshot()`:

```json
{"mode":"guard","providers":[],"maxRetries":1,"attempts":0,"malformed":0,
 "retries":0,"exhausted":0,"delegated":0,"observed":0,"errors":0,"blindSpots":[ … ]}
```

`attempts` counts terminal finishes seen, `malformed` attempts that carried the
shape, `retries` decisions this plugin made, `exhausted` steps that had no budget
left, `delegated` failures it deliberately left to someone else, `observed`
chunks folded, `errors` classification failures it failed open on.

`blindSpots` is not a counter. It is the list of things this plugin cannot do,
returned on every read so an operator meets them where they look:

1. It retries; it never repairs. A deterministic corruption fails again, and the
   step ends after `maxRetries`.
2. It reads chunk frames. An adapter that rejects unparseable tool arguments
   before emitting `block-end` is invisible here — that is why the probe asserts
   the `block-end` chunk, not just the throw.
3. It cannot say which side corrupted the arguments — gateway, SSE framing or
   provider — only that the string was not a JSON object.
4. A retry costs tokens: the discarded attempt was already billed.

## Limits worth knowing

- **A deterministic corruption is not fixed, only survived once.** If the same
  request reliably produces the same bad JSON, the retry fails the same way and
  the turn ends as it would have without this plugin.
- **The report names Windows 11 and a released desktop build.** Nothing in this
  plugin is platform-specific, but the corruption's cause is not in the harness,
  so whether this recovers a given user's turn depends on whether the corruption
  is per-response. `mode: observe` for a day answers that before the retry is
  trusted with tokens.
- **The default is one retry, deliberately.** A second response is an independent
  draw; a third means the operator is paying for a loop.
- **It holds no runtime dependency.** It imports harness packages for types only,
  so a profile deployment cannot materialize a second copy of a harness package —
  a failure this ecosystem has shipped more than once.

## Development

```sh
npm install
npx tsc          # build
npm test         # unit suite
npm run test:inject   # mutation arms: 21/21 caught, 0 survived
npm run test:mount    # mount smoke
npm run test:probe    # cross-line probe (needs network + the proxy env below)
```

The probe installs one directory per line under `probe/` and measures only
`probe/line-*`; a line it cannot measure is a failure, never a skip.

## License

MIT
