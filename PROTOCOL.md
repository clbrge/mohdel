# Mohdel Wire Protocol

**Version:** 0.90. Frozen on release; additive extensions only. This is the
wire version and it moves independently of the npm package version — a 1.x
package speaks wire 0.90.
**Audience:** implementors of mohdel session subprocesses and
cross-language callers hitting `thin-gate` directly.
**Authority:** JS types in `js/core/*.js` and Rust types in
`rust/protocol/src/protocol.rs` are the ground truth; this doc
describes the wire contract they encode.

Key words **MUST**, **MUST NOT**, **SHOULD**, **MAY** follow
[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119).

---

## 1. Principle

**Wire shape = flat `answer(prompt, options)` surface + minimum
transport metadata.** The envelope is the answer options flat; the
terminal `done` event carries the full `AnswerResult`. Transport
metadata is limited to what a subprocess boundary actually needs:
`callId` (correlate), `authId` (quota-scope), `auth.key` (provider
API key), `traceparent` (W3C trace context), and an abort control
message.

## 2. Transport

A session is a subprocess spawned by a supervisor (typically
thin-gate). The supervisor writes envelopes and control messages to
stdin; the session writes events to stdout.

- **Encoding:** UTF-8. LF line endings on output. CRLF accepted on
  input.
- **Framing:** one JSON document per line (NDJSON). Empty lines on
  input are ignored; output MUST NOT produce empty lines.
  Lines are delimited by `\n` (0x0A) **only**. Readers MUST NOT treat
  any other code point as a line terminator — in particular
  U+2028/U+2029, which JSON serializers (JSON.stringify, serde_json)
  legally emit *unescaped* inside strings, so they are ordinary
  payload bytes. Node's `readline` splits on U+2028/U+2029 and is
  therefore not a conforming reader; use a byte-level `\n` splitter.
- **Malformed lines:** a stdin line that is not valid JSON means the
  framing itself is broken; recovery is not possible because message
  boundaries can no longer be trusted. The session MUST emit a
  terminal `error` event (`type: "SESSION_STDIN_MALFORMED"`) and exit
  non-zero rather than skip the line and wait silently.
- **Field names:** camelCase.
- **Stderr:** diagnostics only; no protocol semantics.

## 3. Stdin

Two message types, discriminated by presence of the `op` field.

### 3.1 Envelope (no `op`)

```ts
interface CallEnvelope {
  // --- Transport metadata ---
  callId:       string            // unique per call
  authId:       string            // quota-scoping key for thin-gate
  auth:         { key: string,    // provider API key
                  summaries?: boolean } // whether this credential's account may
                                        // ask for reasoning summaries where a
                                        // provider allows them only to some
                                        // accounts (openai, chatgpt: verified
                                        // organizations); absent there, not asked
  traceparent?: string            // W3C trace context
  baggage?:     string            // W3C baggage

  // --- Routing ---
  model:        string             // full mohdel id `"<provider>/<bare>"`,
                                   // with optional `:<effort>` and
                                   // `@<speed>` suffixes, in that order
                                   // (e.g. `"anthropic/claude-opus-5-5:max@fast"`).
                                   // Same shape as `mo model list`.
                                   // The gate
                                   // splits the provider prefix server-
                                   // side (see §3.1.1). Callers MUST NOT
                                   // send a separate `provider` field —
                                   // it is rejected by `deny_unknown_fields`.

  // --- answer() first arg ---
  prompt:       string | Message[]

  // --- answer options (flat) ---
  outputBudget?:      number
  outputType?:        'text' | 'json'
  outputStyle?:       'chat' | 'coding' | 'analysis' | 'translation' | 'creative'
  outputEffort?:      string        // per-model; validated against
                                    // the model's thinkingEffortLevels.
                                    // Redundant with the `:effort` suffix
                                    // on `model`; when both present,
                                    // explicit `outputEffort` wins.
  speed?:             string        // per-model service lane; validated
                                    // against the model's `speeds`.
                                    // Redundant with the `@speed` suffix
                                    // on `model`; when both present,
                                    // explicit `speed` wins. No default:
                                    // omitting it sends no parameter.
  images?:            MediaRef[]
  videos?:            MediaRef[]
  cache?:             boolean       // Gemini video upload caching
  tools?:             ToolSpec[]
  toolChoice?:        'auto' | 'required' | 'none' | string
  parallelToolCalls?: boolean
  identifier?:        string        // opaque per-user ID forwarded to provider
  idleHeartbeatMs?:   number        // emit synthetic 'idle' events when adapter is silent
                                    // for ≥ N ms (re-emitted every N ms). Advisory only —
                                    // mohdel does not abort on its own. Omit to disable.
  reasoningSummaries?: boolean      // ask for a summary of the model's reasoning,
                                    // streamed as 'reasoning_summary' deltas;
                                    // absent, none is asked for or streamed
  rawReasoning?:      boolean       // stream the provider's raw reasoning as
                                    // 'reasoning' deltas; absent, none is streamed
                                    // (it is still kept for replay)
}

interface Message {
  role:         'system' | 'user' | 'assistant' | 'tool'
  content:      string | MessagePart[]
  toolCallId?:  string   // set on role='tool' — links to the assistant's invocation
  toolName?:    string   // set on role='tool' — which tool produced the content
  toolCalls?:   ToolCall[] // set on role='assistant' when the model invoked tools
}

interface ToolCall {
  id:                string
  name:              string
  arguments:         object
  thoughtSignature?: string   // provider-opaque, carried back on the replay of this call —
                              // Gemini loses its thinking state across tool rounds without it
}

type MessagePart =
  | { type: 'text',      text: string; cache?: '5m' | '1h'; phase?: string }
                              // phase: 'commentary' on what the model wrote for the person
                              // while it worked, as it came in commentaryParts; sent back so
                              // the model that wrote it reads it as such
                              // cache: on a system part, a breakpoint at this block; on any
                              // other part, opts the conversation into prefix caching and the
                              // adapter places the breakpoints. Ignored where caching is automatic.
                              // On another part type, or with another value, the call is refused:
                              // SESSION_INVALID_PROMPT; at the gate, 400 PROTOCOL_INVALID_ENVELOPE.
  | { type: 'reasoning', text: string; encrypted?: string; id?: string; model?: string }
                              // encrypted: the provider's opaque reasoning, as it came in
                              // reasoningParts; model: the model that produced it — only that
                              // model is sent it back
  | { type: 'image',     fileUri: string; mimeType: string }  // role 'user' or 'tool'

interface MediaRef { fileUri: string; mimeType: string }
interface ToolSpec { name: string; description?: string; parameters: object }
```

Unknown fields **MUST** be ignored (additive tolerance). `auth.key`
**MUST NOT** appear in any event, log, or stderr output.

#### 3.1.1 Routing normalization — `<provider>/<bare>[:<effort>][@<speed>]`

The gate parses `model` on ingress:

1. The substring before the first `/` is the **provider**.
2. The remainder is the **bare provider-native id**, optionally
   suffixed with `:<effort>`, then `@<speed>`.

Downstream runtime code (cooldown keys, rate-limit buckets, session
adapter dispatch, JS session `run.js`) reads the two parts in split
form on the post-normalization envelope. Consumers SHOULD use the
same split rule (`.split_once('/')` in Rust, `str.split('/', 2)` in
JS) when interpreting stored / logged envelopes.

Malformed `model` — no `/`, or an empty provider or bare half —
**MUST** be rejected at ingress with `PROTOCOL_INVALID_ENVELOPE`.

The session runtime resolves the **whole** `model` string against the
catalog first, and only attempts to split suffixes when that misses.
A bare provider-native id that itself contains `:` or `@` — an
OpenRouter variant id, a version-pinned Vertex id — is therefore a
catalog key in its own right and is never mistaken for a suffixed one.

The optional `:<effort>` suffix selects a thinking-effort level
for the call. The session splits it before dispatch when all of the
following hold:

1. The whole string does not itself resolve to a spec.
2. `envelope.outputEffort` is not already set — explicit
   `outputEffort` wins over the suffix.
3. The base resolves to a known spec via `<provider>/<base>`.
4. The spec has `thinkingEffortLevels` **and** the candidate level
   is either `"none"` or a key in `thinkingEffortLevels`.

On mismatch (base resolves but spec has no `thinkingEffortLevels`,
or the candidate is not in the level set), the session emits a
terminal `error` event with `type: 'SESSION_INVALID_OUTPUT_EFFORT'`.
If the base does not resolve, the session leaves `model` untouched
and the normal not-found path handles it.

The optional `@<speed>` suffix selects a **service speed lane** and is
parsed off before `:<effort>`, so the two are read in canonical order.
Splitting follows the same rules, and explicit `envelope.speed` wins
over the suffix.

Lane validity is checked after normalization, so an explicitly-set
`envelope.speed` passes through the same two guards as the suffix form.
Both are raised before the provider call, so a rejected lane costs
nothing:

- `SESSION_INVALID_SPEED` — the resolved spec has no `speeds`, or the
  lane is not among its keys.
- `SESSION_SPEED_NOT_IMPLEMENTED` — the spec declares the lane but the
  provider's adapter emits no lane parameter.

There is **no default lane and no fallback to standard service**.
Omitting `speed` sends no parameter; naming an unusable one fails the
call. Providers vary in whether an unsupported lane errors or is
silently ignored and billed at standard rates, so the catalog — never
the provider's response — decides whether a lane may be sent.

Both suffixes mirror the factory's `mohdel().use('model:effort')`
convenience so factory and wire callers see identical ergonomics.

#### Operational note — auth.key lifetime asymmetry

`auth.key` crosses the gate → session boundary as plain
JSON on stdin; the session needs it in cleartext to construct the
provider SDK client. On the Rust side, `SecretString` zeroizes on
`Drop`; V8 has no string-zeroize primitive, so once in the session
process the key lives in a GC-managed string until collection.

`SecretString` covers the parsed envelope, not every copy the gate
makes of it. Serializing an envelope for session stdin materializes
the key into a plain byte buffer; the gate wipes that buffer once the
write completes, but `serde_json` grows it by reallocation and the
intermediate allocations are freed without zeroing. `Auth` also
derives a `#[serde(transparent)]` `Serialize`, so any incidental
`to_string(&envelope)` — a debug print, a future log line — emits the
key in cleartext. Gate-side zeroizing therefore narrows the window; it
does not make the gate key-free.

Implications for operators:

- Process inspection (`strace`, `ptrace`, `/proc/<pid>/mem`) of the
  session subprocess shows the key in cleartext.
- Core dumps from the session process may contain the key; disable
  core dumps or restrict their visibility on production hosts. Gate
  core dumps may still contain reallocation residue.
- The gate → session boundary relies on the socket's own permissions
  (see unix-socket `0o600` mode) for confidentiality, not on key
  wrapping.
- Never serialize a `CallEnvelope` for diagnostics. `Debug` redacts
  the key; `Serialize` does not.

If a deployment's threat model includes local process inspection,
treat each session subprocess as carrying the secret for its full
lifetime and lock down the host accordingly.

### 3.2 Control: `abort`

```json
{ "op": "abort", "callId": "<id>" }
```

- If `callId` matches the in-flight call, the session **MUST** abort
  it and emit a terminal `done` event with
  `result.status = 'incomplete'` and `result.warning = 'aborted'`.
  Its usage is a lower bound: what the provider had reported before the
  cut, priced.
- Stale or unknown `callId` **MUST** be silently ignored.

Two words for a caller stopping a call:

- **abort** — the caller asks mohdel to stop a call on its side. The
  session aborts its provider request and reports the usage it had been
  told so far. The provider is not asked to stop, only disconnected,
  and bills what it processed; the aborted `done`'s usage is a lower
  bound.
- **abandon** — the caller drops the stream. mohdel aborts the call the
  same way, but the `done` has no reader and is lost.

"Cancel" is reserved for a provider-side cancel, which mohdel does not
offer.

### 3.3 One-shot: `info`

```json
{ "op": "info", "callId": "<id>", "model": "<provider>/<id>[:effort][@speed]" }
```

Asks the session for the catalog entry a call with `model` would run
on. Queued like an envelope; answered with exactly one line, outside
the §4 event stream:

```json
{ "type": "info_done", "result": { "...": "the catalog entry" } }
```

- `result` is the entry resolved as a call resolves `model`: the exact
  key, else the key with `:effort` and `@speed` removed. When a lane is
  named, `result.speed` carries it; the lane overlay is left as declared
  under `speeds`.
- An unknown model **MUST** answer `result: null`.
- An effort or speed lane the entry cannot take **MUST** answer the
  `error` line (§4.4) a call would terminate with
  (`SESSION_INVALID_OUTPUT_EFFORT`, `SESSION_INVALID_SPEED`,
  `SESSION_SPEED_NOT_IMPLEMENTED`, `SESSION_UNKNOWN_PROVIDER`).
- The gate serves it as `POST /v1/info` (§10), and embedders call
  `SessionPool::info`.

## 4. Stdout — four events

```ts
type Event =
  | { type: 'delta', delta: DeltaChunk }
  | { type: 'idle',  sinceMs: number }
  | { type: 'done',  result: AnswerResult }
  | { type: 'error', error: TypedError }
```

**Field-order invariant:** `type` **MUST** be the first key emitted
in every event object. Supervisors fast-path delta events via a
prefix scan (`{"type":"delta"`) and only fully deserialize terminals.
Breaking the invariant doesn't corrupt the wire — it just reverts
the supervisor to full-parse-per-frame, a perf regression. All
session implementations built on `JSON.stringify({type: ..., ...})`
satisfy this automatically.

### 4.1 `delta` — streaming chunk

```ts
interface DeltaChunk {
  type: 'message'            // the answer's text, and nothing else
      | 'function_call'      // a tool call's arguments as they stream
      | 'commentary'         // text the model writes for the person while it works
      | 'reasoning_summary'  // a summary of its reasoning — only when the envelope sets reasoningSummaries
      | 'reasoning'          // raw reasoning — only when the envelope sets rawReasoning
  delta: string
}
```

Zero or more per call. Adapters **SHOULD** flush after each delta so
downstream consumers see low latency. `output` is what the `message`
deltas said; commentary and reasoning are never part of it.

### 4.2 `idle` — synthetic heartbeat

```ts
interface IdleEvent {
  type:    'idle'
  sinceMs: number          // ms since the last real event (or call start)
}
```

Emitted by the session loop, not by adapters, and only when the
caller sets `idleHeartbeatMs` on the envelope. Re-emitted every
`idleHeartbeatMs` while the silence persists; the timer resets on
the next real event. Advisory only — mohdel never aborts on its
own. Consumers decide whether to log, bump a watchdog, or trigger
an external abort. Never terminal; further events may follow.

`idleHeartbeatMs` has a floor of **250 ms**. A positive value below
it is raised to the floor and the session logs a `warn` naming both
the requested and applied values; the cadence is a service policy,
not a caller guarantee.

### 4.3 `done` — terminal with `AnswerResult`

```ts
interface AnswerResult {
  status:         'completed' | 'tool_use' | 'incomplete'
  output:         string | null
  inputTokens:    number
  outputTokens:   number
  thinkingTokens: number
  cost:           number                 // USD — single number
  timestamps:     { start: string, first: string, end: string }
                                         // process.hrtime.bigint() as strings (ns)
  warning?:       string                 // 'insufficientOutputBudget' | 'aborted' | ...
  toolCalls?:     Array<{
    id:        string
    name:      string
    arguments: object                    // parsed — not a JSON string
  }>
  maxInterFrameMs?: number               // longest gap (ms) between adapter events
                                         // in this call: startedAt→first frame,
                                         // between consecutive frames, last frame→terminal
  speed?:         string                 // speed lane requested for the call
  servedSpeed?:   string | null          // lane the provider reports serving, when it
                                         // reports one. `null` means it downgraded to
                                         // standard service. `cost` follows this, not
                                         // `speed`
  commentaryParts?: Array<{              // what the model wrote for the person while
    type:  'text'                        // it worked, in order; a multi-turn caller
    text:  string                        // puts them in the assistant message it
    phase: string                        // records, after reasoningParts, so the
  }>                                     // provider gets them back where they were
}
```

### 4.4 `error` — terminal on failure

```ts
interface TypedError {
  message:   string
  detail?:   string
  severity:  'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'
  retryable: boolean
  type?:     string              // e.g. 'PROVIDER_COOLDOWN', 'AUTH_INVALID'
}
```

`type` is the canonical tag callers branch on; `message` is a short
human-readable label, stable per classification; `detail` carries the
provider's own rejection text. `message` MUST NOT contain provider
response bodies — some providers echo API keys back on 401.

### 4.5 Emission invariants

Per envelope:
1. Zero or more `delta` events MAY be emitted in the adapter's native
   order.
2. Zero or more `idle` events MAY appear between any two non-terminal
   events while the adapter is silent (only when the caller opted in
   via `idleHeartbeatMs`).
3. Exactly one terminal event (`done` or `error`) MUST be the last
   line.
4. No event MAY appear after the terminal.

## 5. Status semantics

| Status       | When                                                    |
|--------------|---------------------------------------------------------|
| `completed`  | Model finished normally with final output               |
| `tool_use`   | Model emitted tool calls and expects a round-trip       |
| `incomplete` | Call was cut short (truncation, safety filter, abort)   |

`warning` qualifies `incomplete` status:

| Warning                     | When                                        |
|-----------------------------|---------------------------------------------|
| `insufficientOutputBudget`  | Response truncated by output budget         |
| `aborted`                   | Call stopped by an abort (§3.2)             |

Per-provider truncation signals (for adapter implementors):
- **Anthropic**: `message_delta.stop_reason === 'max_tokens'`
- **OpenAI**: `response.incomplete` + `incomplete_details.reason === 'max_output_tokens'`
- **Gemini**: `candidates[].finishReason === 'MAX_TOKENS'`

## 6. Session lifecycle

- **Startup:** session begins reading stdin immediately. No handshake.
- **Call handling:** read envelope, process, emit zero or more deltas
  + one terminal, loop.
- **Concurrency:** one call at a time per session (serial).
- **Pooling:** session MUST continue reading stdin after a terminal
  (for reuse). Exit only on stdin EOF.
- **Shutdown:** on stdin EOF, drain the in-flight call and exit 0.
  On SIGTERM, same behavior; SIGKILL follows supervisor grace period.
- **Crash:** if the session dies mid-call, the supervisor synthesizes
  a terminal `error` event with `type: 'SESSION_DIED'` and does NOT
  reuse the session.

## 7. Stderr

No protocol semantics. Implementations MAY write diagnostics freely.
Supervisors SHOULD forward stderr to their logs. Implementations
MUST NOT write `auth.key` or any secret to stderr.

## 8. Versioning

Frozen at 0.90. Post-release:

- **Additive:** new optional envelope fields, new `TypedError.type`
  values, new `warning` strings, new `Status` values — allowed without a
  bump.
- **New delta chunk types** are breaking: a typed consumer (the Rust
  protocol crate, the clients, the gate's abort drain) refuses a type it does
  not know, and a consumer that joins every delta's text into the answer
  would show text that is not the answer. They require a major version bump.
- **Breaking:** renames, required-field additions, removal — require
  a major version bump.

## 9. Compliance checklist

- [ ] Reads NDJSON from stdin; tolerates empty lines and CRLF
- [ ] Splits stdin on `\n` bytes only (U+2028/U+2029 are payload, not terminators)
- [ ] Emits terminal `SESSION_STDIN_MALFORMED` + exits non-zero on an unparseable stdin line
- [ ] Writes NDJSON events with LF
- [ ] Uses camelCase field names on the wire
- [ ] Emits exactly one terminal (`done` or `error`) per envelope
- [ ] `done.result` round-trips through `test/conformance/events.json`
- [ ] `error` never contains provider response bodies or secrets
- [ ] Reports `status: 'incomplete'` + `warning: 'insufficientOutputBudget'`
      on output-budget truncation
- [ ] Reports `status: 'tool_use'` when finishing on tool calls
- [ ] Honors `{op:'abort', callId}` — aborts, emits `done` with
      `warning: 'aborted'`
- [ ] Ignores an abort for unknown / stale `callId`
- [ ] Handles malformed stdin without crashing
- [ ] Returns to idle between calls
- [ ] Exits cleanly on stdin EOF
- [ ] Writes no secrets to stdout or stderr

## 10. Gate HTTP surface (clients)

thin-gate fronts the session protocol above with HTTP/1.1 over a unix
domain socket. A client speaks only this surface; it never sees the
stdin/stdout framing.

- **Sockets:** data plane (`--data`) serves calls; admin plane
  (`--admin`) serves health. Owner-only permissions; no TCP listener.
- **Requests:** `POST /v1/call`, `POST /v1/image`,
  `POST /v1/transcription`, `POST /v1/embed`, `POST /v1/evaluate` with
  `Content-Type: application/json` and the envelope (§3.1) as the
  body; `POST /v1/abort` with `{ callId, authId, gate }`; `POST /v1/info`
  with `{ model }`; `GET /v1/health`
  on the admin plane. One request per
  connection; `Connection: close` is honoured.
- **`/v1/call` response:** `200 OK`, `Content-Type: application/x-ndjson`,
  `Transfer-Encoding: chunked`. The body is the §4 event stream, one
  event per LF-terminated line, ending after the terminal event. Chunk
  boundaries carry no meaning: de-chunk, then split on `\n` only (§2
  framing rules and the 16 MiB per-line cap apply). Failures raised by
  the session arrive inside the stream as a terminal `error` event
  under a `200` (e.g. `SESSION_UNKNOWN_MODEL`). A gate with a session
  pool names itself in a `mohdel-gate` header: an opaque token an
  abort of this call must carry.
- **`/v1/image`, `/v1/transcription`, `/v1/embed`, `/v1/evaluate`,
  `/v1/health` responses:** `200 OK`, `Content-Type: application/json`,
  `Content-Length` set; the body is an `ImageResult`, a
  `TranscriptionResult`, an `EmbedResult`, an `EvaluateResult`, or
  `{ status, version, uptime_ms }`.
- **`/v1/info` response:** `200 OK` with the catalog entry (§3.3) as
  JSON, or `null` when the catalog has none. A lane the entry cannot
  take is `400` with the session's `TypedError`. It runs no auth, quota
  or rate check: it reaches no provider.
- **Rejections before dispatch:** a non-200 status with a `TypedError`
  (§4.4) JSON body — `400` (`PROTOCOL_INVALID_ENVELOPE`), `401`,
  `413` (`PROTOCOL_PAYLOAD_TOO_LARGE`, a body over 64 MiB), `503`
  (`SESSION_POOL_BUSY`), `500`. A body that does not parse as a
  `TypedError` is reported as `PROTOCOL_HTTP_ERROR`, retryable for 5xx.
  The body cap is the gate's: the in-process library has none, and a
  request too large for its provider is refused by the provider.
- **Refusal before the body is read:** the gate may answer a rejection
  and close before reading the whole request. A client whose write then
  fails reads on: a complete non-200 response is the answer. Only when
  none is there, or the response is a `200` the gate cannot have sent
  for a request it never had in full, is the outcome the write's own
  `NET_ERROR`.
- **Abort:** `POST /v1/abort` with the `callId` and `authId` of an
  in-flight `/v1/call`, and `gate`, the `mohdel-gate` of its
  response. `202` with an empty body: the gate sends the session
  `abort` (§3.2), and the call's own stream ends with the session's
  aborted `done`, which the client keeps reading. The wait for that
  `done` has no limit of its own; a client that stops waiting abandons
  the call. `404` (`CALL_NOT_FOUND`): this gate has no such call in
  flight; for the ids of a call it streamed, its terminal was already
  sent, and the client reads on to it. `421` (`CALL_MISDIRECTED`): the
  abort reached a gate that did not stream the call; nothing was
  aborted, and the client reports it. A `/v1/call` response without
  `mohdel-gate` cannot be aborted; the client reports
  `PROTOCOL_GATE_UNIDENTIFIED`.
- **Abandon:** close the connection. The gate aborts the call the same
  way, but its `done` has no reader and is lost; a client that
  abandons has no usage to report.
- **Non-events:** a line that is not one of the four §4 events is a
  framing violation; the client reports `PROTOCOL_INVALID_EVENT` and
  closes.

Reference clients: `js/client` (Node) and `clients/lua` (Lua).
Fixtures under `test/conformance/` are the round-trip set every client
is expected to pass.
