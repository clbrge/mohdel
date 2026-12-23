/**
 * Cost computation from curated catalog spec.
 *
 * Reads `inputPrice` / `outputPrice` / `thinkingPrice` from the
 * catalog spec (loaded via `_catalog.js`). Returns a single number
 * (USD) written to `AnswerResult.cost`. Unknown models or specs
 * without prices return `0` — graceful degradation.
 *
 * @module session/adapters/_pricing
 */

import { setCatalog, specFor } from './_catalog.js'
import { providerOf } from '#core/model-id.js'
import providers from '../../../src/lib/providers.js'

// `plan` and `capacity` calls have no per-call API invoice, so `cost`, which is
// API USD, is 0 whatever the catalog prices. `fake` and `echo` are adapters,
// not providers: they carry no declaration and price from the catalog.
function unmetered (model) {
  const def = providers[providerOf(model)]
  return def !== undefined && def.billing.kind !== 'metered'
}

/**
 * Pure cost computation from spec + usage.
 *
 * Each price field (`inputPrice` / `outputPrice` / `thinkingPrice` /
 * `cacheWritePrice` / `cacheReadPrice`) is one of:
 *
 *   - a `number` — flat per-million rate; or
 *   - an object `{">N": number, ..., "default": number}` — tiered.
 *     The active rate is the one under the highest `>N` key that the
 *     prompt exceeds, the prompt being `inputTokens +
 *     cacheWriteInputTokens + cacheReadInputTokens`, as Anthropic and
 *     OpenAI count it; falls back to `"default"` when nothing matches.
 *     Keys that aren't `">N"` or `"default"` are ignored. `>` is
 *     strict — at exactly N, the default is used.
 *
 * Optional fields fall back to other prices when absent:
 *   - `thinkingPrice` → `outputPrice`
 *   - `cacheWritePrice` → `inputPrice` (graceful for non-caching providers)
 *   - `cacheWrite1hPrice` → `cacheWritePrice` (graceful when only one write tier is priced)
 *   - `cacheReadPrice` → `inputPrice`
 *
 * `cacheWrite1hInputTokens` is the 1h-TTL subset of `cacheWriteInputTokens`
 * (Anthropic bills 1h writes at a higher rate than 5m). The 5m portion is
 * `cacheWriteInputTokens - cacheWrite1hInputTokens`. When the 1h field is
 * absent or the catalog has no `cacheWrite1hPrice`, the whole write bills at
 * `cacheWritePrice` — identical to the single-tier behaviour.
 *
 * Token-counting convention: this function is purely additive across
 * `inputTokens`, `cacheWriteInputTokens`, `cacheReadInputTokens`,
 * `outputTokens`, and `thinkingTokens`. Adapters normalize provider-specific
 * shapes (e.g. subset-of-input vs. additional-to-input) before calling here.
 *
 * @param {any} spec  Catalog entry, or `undefined`.
 * @param {{inputTokens?: number, outputTokens?: number, thinkingTokens?: number,
 *          cacheWriteInputTokens?: number, cacheWrite1hInputTokens?: number,
 *          cacheReadInputTokens?: number}} usage
 * @returns {number}
 */
export function computeCost (spec, usage) {
  if (!spec) return 0
  const i = usage.inputTokens ?? 0
  const o = usage.outputTokens ?? 0
  const t = usage.thinkingTokens ?? 0
  const cw = usage.cacheWriteInputTokens ?? 0
  const cw1h = Math.min(cw, usage.cacheWrite1hInputTokens ?? 0)
  const cw5m = Math.max(0, cw - cw1h)
  const cr = usage.cacheReadInputTokens ?? 0
  const prompt = i + cw + cr
  const ip = resolveTier(spec.inputPrice, prompt)
  const op = resolveTier(spec.outputPrice, prompt)
  if (typeof ip !== 'number' || typeof op !== 'number') return 0
  const tp = resolveTier(spec.thinkingPrice, prompt)
  const tpFinal = typeof tp === 'number' ? tp : op
  const cwp = resolveTier(spec.cacheWritePrice, prompt)
  const cwpFinal = typeof cwp === 'number' ? cwp : ip
  const cw1hp = resolveTier(spec.cacheWrite1hPrice, prompt)
  const cw1hpFinal = typeof cw1hp === 'number' ? cw1hp : cwpFinal
  const crp = resolveTier(spec.cacheReadPrice, prompt)
  const crpFinal = typeof crp === 'number' ? crp : ip
  const total = (i * ip + cw5m * cwpFinal + cw1h * cw1hpFinal + cr * crpFinal + o * op + t * tpFinal) / 1_000_000
  return round(total)
}

/**
 * Resolve a price field against a token count. Scalars pass through;
 * tiered maps return the rate of the highest `>N` key that
 * `tokens` exceeds, falling back to `default`. Returns `null` when
 * the field is absent or malformed — callers decide whether to treat
 * that as "no price" (cost=0) or fall back (thinkingPrice→outputPrice).
 *
 * @param {unknown} price
 * @param {number} tokens
 * @returns {number | null}
 */
function resolveTier (price, tokens) {
  if (typeof price === 'number') return price
  if (!price || typeof price !== 'object') return null
  let best = null
  let bestThreshold = -1
  for (const key of Object.keys(price)) {
    if (key === 'default') continue
    const m = /^>(\d+)$/.exec(key)
    if (!m) continue
    const threshold = Number(m[1])
    if (tokens > threshold && threshold > bestThreshold) {
      bestThreshold = threshold
      const v = /** @type {Record<string, unknown>} */ (price)[key]
      if (typeof v === 'number') best = v
    }
  }
  if (best != null) return best
  const d = /** @type {Record<string, unknown>} */ (price).default
  return typeof d === 'number' ? d : null
}

/**
 * Cost of a call, priced against the envelope's effective spec so an
 * active speed lane bills at the lane's rates.
 *
 * @param {import('#core/envelope.js').CallEnvelope} envelope
 * @param {{inputTokens?: number, outputTokens?: number, thinkingTokens?: number}} usage
 * @returns {number}
 */
export function costFor (envelope, usage) {
  if (unmetered(envelope.model)) return 0
  return computeCost(specFor(envelope), usage)
}

/**
 * @param {{model: string}} envelope
 * @param {any} spec
 * @param {{durationSeconds?: number | null, inputTokens?: number, outputTokens?: number}} usage
 * @returns {number}
 */
export function transcriptionCostFor (envelope, spec, usage) {
  return unmetered(envelope.model) ? 0 : computeTranscriptionCost(spec, usage)
}

/**
 * @param {{model: string}} envelope
 * @param {any} spec
 * @param {{inputTokens?: number}} usage
 * @returns {number}
 */
export function embeddingCostFor (envelope, spec, usage) {
  return unmetered(envelope.model) ? 0 : computeEmbeddingCost(spec, usage)
}

/**
 * @param {{model: string}} envelope
 * @param {any} spec
 * @param {{inputTokens: number, outputTokens: number}} usage
 * @returns {number}
 */
export function evaluationCostFor (envelope, spec, usage) {
  return unmetered(envelope.model) ? 0 : computeCost(spec, usage)
}

/**
 * Cost of a transcription call.
 *
 * Providers bill speech-to-text two ways, and the catalog supports both:
 *
 *   - `transcriptionPrice` — flat USD per audio **minute** (Groq,
 *     Mistral; the industry quoting unit). Used when the provider
 *     reported the audio duration.
 *   - token pricing (`inputPrice`/`outputPrice`) — OpenAI's
 *     gpt-4o-*-transcribe models report token usage instead of
 *     duration; falls through to `computeCost`.
 *
 * Duration wins when both are available. Unknown models or specs
 * without prices return `0` — same graceful degradation as
 * `computeCost`.
 *
 * @param {any} spec  Catalog entry, or `undefined`.
 * @param {{durationSeconds?: number | null, inputTokens?: number, outputTokens?: number}} usage
 * @returns {number}
 */
export function computeTranscriptionCost (spec, usage) {
  if (!spec) return 0
  const seconds = usage.durationSeconds
  if (typeof seconds === 'number' && seconds > 0 && typeof spec.transcriptionPrice === 'number') {
    return round((seconds / 60) * spec.transcriptionPrice)
  }
  if (usage.inputTokens || usage.outputTokens) {
    return computeCost(spec, { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens })
  }
  return 0
}

/**
 * Embedding cost. `embeddingPrice` is USD per million input tokens; nothing is
 * generated, so there is no output side.
 *
 * @param {any} spec
 * @param {{inputTokens?: number}} usage
 * @returns {number}
 */
export function computeEmbeddingCost (spec, usage) {
  if (!spec || typeof spec.embeddingPrice !== 'number') return 0
  const tokens = usage.inputTokens
  if (typeof tokens !== 'number' || tokens <= 0) return 0
  return round((tokens / 1_000_000) * spec.embeddingPrice)
}

/**
 * Test convenience: inject pricing-only specs by model id. Wraps
 * `setCatalog` with the `{input, output, thinking?}` shape used in
 * existing tests, translating to spec fields.
 *
 * @param {Record<string, {input: number, output: number, thinking?: number}>} table
 */
export function setPricing (table) {
  /** @type {Record<string, any>} */
  const wrapped = {}
  for (const [k, v] of Object.entries(table)) {
    wrapped[k] = {
      inputPrice: v.input,
      outputPrice: v.output,
      ...(v.thinking != null && { thinkingPrice: v.thinking })
    }
  }
  setCatalog(wrapped)
}

/** @param {number} n */
// 1e-10 USD, not 1e-6. Six decimals reads as plenty until you price a short
// embedding: 4 tokens at $0.02 per million is 8e-8, which rounds to zero, and
// a million such calls then sum to zero instead of to their real cost.
function round (n) {
  return Math.round(n * 1e10) / 1e10
}
