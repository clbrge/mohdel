/**
 * OpenAI Responses API adapter.
 *
 * Scope:
 *   - Text in, text out, streaming
 *   - Status contract (incomplete + warning on max_output_tokens)
 *   - Tools: unified format → OpenAI function tool; streaming
 *     function_call argument deltas; tool_use terminal state;
 *     function_call_output input items on the way back in
 *   - AbortSignal forwarded to SDK
 *
 * Deferred: vision, reasoning (outputEffort → reasoning.effort),
 *           outputStyle (GPT-5 verbosity).
 *
 * @module session/adapters/openai
 */

import OpenAI from 'openai'
import { SPEED_LANES } from './_registry.js'

import {
  STATUS_COMPLETED,
  STATUS_INCOMPLETE,
  STATUS_TOOL_USE,
  WARNING_CONTENT_BLOCKED,
  WARNING_INSUFFICIENT_OUTPUT_BUDGET,
  WARNING_UNMAPPED_REASON
} from '#core/status.js'

import { abortedDone } from './_aborted.js'
import { getSpec } from './_catalog.js'
import { classifyProviderError } from './_errors.js'
import { hasImagePart, loadImageParts, loadImages } from './_images.js'
import { isTrustedMedia } from './_media.js'
import { costFor } from './_pricing.js'
import { catalogKey, providerOf, bareOf } from '#core/model-id.js'
import {
  toOpenAITools,
  fromOpenAIToolCalls,
  toToolChoice
} from './_tools.js'
import { streamingDispatcher } from './_dispatcher.js'

const INCOMPLETE_WARNINGS = {
  max_output_tokens: WARNING_INSUFFICIENT_OUTPUT_BUDGET,
  content_filter: WARNING_CONTENT_BLOCKED
}

/**
 * @param {import('#core/envelope.js').CallEnvelope} envelope
 * @param {{client?: OpenAI, signal?: AbortSignal, log?: any, span?: any}} [deps]
 * @returns {AsyncGenerator<import('#core/events.js').Event>}
 */
export async function * openai (envelope, deps = {}) {
  const client = deps.client ?? new OpenAI({
    apiKey: envelope.auth.key,
    maxRetries: 0,
    fetchOptions: { dispatcher: streamingDispatcher() }
  })
  const signal = deps.signal
  const log = deps.log
  const start = String(process.hrtime.bigint())
  let first = null

  let imageParts
  let imageInputs = []
  try {
    const trusted = isTrustedMedia(envelope)
    imageParts = await loadImageParts(envelope.prompt, { trusted })
    if (envelope.images?.length) {
      imageInputs = (await loadImages(envelope.images, { trusted })).map(toOpenAIImagePart)
    }
  } catch (e) {
    log?.warn({ err: e }, '[mohdel:openai] image load failed')
    const typed = /** @type {any} */(e).typed
    yield { type: 'error', error: typed || classifyProviderError(e, envelope.auth?.key, { provider: 'openai' }) }
    return
  }

  const { instructions, input } = splitPrompt(envelope.prompt, imageParts, {
    toolResultImages: ['openai', 'chatgpt'].includes(providerOf(envelope.model)),
    model: envelope.model
  })
  if (imageInputs.length) injectImageParts(input, imageInputs)

  // OpenAI places `instructions` after the input on its recent models, outside every cache
  // breakpoint, and bills them uncached on each call. As a developer message they open the prefix.
  const leads = instructions && ['openai', 'chatgpt'].includes(providerOf(envelope.model))
  if (leads) input.unshift({ role: 'developer', content: instructions })

  const request = buildRequest(envelope, input, leads ? '' : instructions)

  // Array + join, not `+=`: per-delta cons-strings are the cost on a long stream.
  /** @type {Array<{item: string, text: string}>} */
  const outputParts = []
  // A message item's phase, from the item as it opens or closes: its text deltas carry only the item id.
  /** @type {Map<string, string>} */
  const phases = new Map()
  const currentOutput = () => outputParts.filter(p => phases.get(p.item) !== 'commentary').map(p => p.text).join('')
  /** @type {import('#core/envelope.js').MessagePart[]} */
  const commentaryParts = []
  let inputTokens = 0
  let outputTokens = 0
  let thinkingTokens = 0
  let cachedInputTokens = 0
  let cacheWriteTokens = 0
  let terminalResponse = false
  let status = STATUS_COMPLETED
  /** @type {string | undefined} */
  let warning
  /** @type {string | undefined} */
  let warningDetail
  /** @type {string | null | undefined} */
  let servedTier

  // Tool-call accumulation: itemId → {call_id, name, arguments}
  /** @type {Map<string, {call_id: string, name: string, arguments: string}>} */
  const toolItems = new Map()
  /** @type {import('#core/envelope.js').MessagePart[]} */
  const reasoningParts = []

  try {
    const stream = await client.responses.create(request, { signal })

    for await (const event of stream) {
      if (signal?.aborted) {
        yield abortedDone(start, first, envelope, currentOutput(), inputTokens, outputTokens)
        return
      }
      switch (event.type) {
        case 'response.output_text.delta':
          if (event.delta) {
            if (first === null) first = String(process.hrtime.bigint())
            if (phases.get(event.item_id) === 'commentary') {
              yield { type: 'delta', delta: { type: 'commentary', delta: event.delta } }
            } else {
              outputParts.push({ item: event.item_id, text: event.delta })
              yield { type: 'delta', delta: { type: 'message', delta: event.delta } }
            }
          }
          break

        case 'response.reasoning_summary_part.added':
          if (event.summary_index > 0) yield { type: 'delta', delta: { type: 'reasoning_summary', delta: '\n\n' } }
          break

        case 'response.reasoning_summary_text.delta':
          if (event.delta) {
            if (first === null) first = String(process.hrtime.bigint())
            yield { type: 'delta', delta: { type: 'reasoning_summary', delta: event.delta } }
          }
          break

        case 'response.reasoning_text.delta':
          if (event.delta) {
            if (first === null) first = String(process.hrtime.bigint())
            yield { type: 'delta', delta: { type: 'reasoning', delta: event.delta } }
          }
          break

        case 'response.output_item.added':
          if (event.item?.type === 'message' && typeof event.item.phase === 'string') {
            phases.set(event.item.id, event.item.phase)
          }
          if (event.item?.type === 'function_call') {
            toolItems.set(event.item.id, {
              call_id: event.item.call_id ?? event.item.id,
              name: event.item.name ?? '',
              arguments: ''
            })
          }
          break

        case 'response.output_item.done':
          if (event.item?.type === 'message' && event.item.phase === 'commentary') {
            phases.set(event.item.id, 'commentary')
            const text = (event.item.content ?? []).filter(c => c.type === 'output_text').map(c => c.text).join('')
            if (text) commentaryParts.push({ type: 'text', text, phase: 'commentary' })
          }
          if (event.item?.type === 'reasoning' && event.item.encrypted_content) {
            reasoningParts.push({
              type: 'reasoning',
              text: (event.item.summary ?? []).map(s => s.text).join('\n'),
              id: event.item.id,
              encrypted: event.item.encrypted_content,
              model: envelope.model
            })
          }
          break

        case 'response.function_call_arguments.delta':
          if (event.item_id && event.delta) {
            const t = toolItems.get(event.item_id)
            if (t) {
              t.arguments += event.delta
              if (first === null) first = String(process.hrtime.bigint())
              yield {
                type: 'delta',
                delta: { type: 'function_call', delta: event.delta }
              }
            }
          }
          break

        case 'response.completed':
          terminalResponse = true
          servedTier = event.response?.service_tier ?? servedTier
          if (event.response?.usage) {
            inputTokens = event.response.usage.input_tokens ?? 0
            outputTokens = event.response.usage.output_tokens ?? 0
            thinkingTokens = event.response.usage.output_tokens_details?.reasoning_tokens ?? 0
            cachedInputTokens = event.response.usage.input_tokens_details?.cached_tokens ?? 0
            cacheWriteTokens = event.response.usage.input_tokens_details?.cache_write_tokens ?? 0
          }
          if (toolItems.size > 0) {
            status = STATUS_TOOL_USE
          }
          break

        case 'response.incomplete':
          terminalResponse = true
          servedTier = event.response?.service_tier ?? servedTier
          status = STATUS_INCOMPLETE
          warningDetail = event.response?.incomplete_details?.reason
          warning = INCOMPLETE_WARNINGS[warningDetail] ?? WARNING_UNMAPPED_REASON
          if (event.response?.usage) {
            inputTokens = event.response.usage.input_tokens ?? 0
            outputTokens = event.response.usage.output_tokens ?? 0
            thinkingTokens = event.response.usage.output_tokens_details?.reasoning_tokens ?? 0
            cachedInputTokens = event.response.usage.input_tokens_details?.cached_tokens ?? 0
            cacheWriteTokens = event.response.usage.input_tokens_details?.cache_write_tokens ?? 0
          }
          break

        case 'response.failed': {
          const provider = providerOf(envelope.model)
          const failure = Object.assign(new Error(`${provider} response failed`), { error: event.response?.error })
          yield { type: 'error', error: classifyProviderError(failure, envelope.auth?.key, { provider }) }
          return
        }

        default:
          break
      }
    }
  } catch (e) {
    if (signal?.aborted) {
      yield abortedDone(start, first, envelope, currentOutput(), inputTokens, outputTokens)
      return
    }
    log?.warn({ err: e }, '[mohdel:openai] stream failed')
    yield { type: 'error', error: summariesRefused(e, envelope) ?? classifyProviderError(e, envelope.auth?.key, { provider: providerOf(envelope.model) }) }
    return
  }

  if (signal?.aborted) {
    yield abortedDone(start, first, envelope, currentOutput(), inputTokens, outputTokens)
    return
  }

  const end = String(process.hrtime.bigint())
  if (!terminalResponse) {
    const provider = providerOf(envelope.model)
    yield { type: 'error', error: classifyProviderError(new Error(`${provider} stream ended before completion`), envelope.auth?.key, { provider }) }
    return
  }
  // OpenAI Responses reports `output_tokens` INCLUDING reasoning
  // tokens. The `AnswerResult` contract separates them into
  // `outputTokens` (message-only) and `thinkingTokens`, so subtract
  // one from the other for the message-only count.
  const messageOutputTokens = Math.max(0, outputTokens - thinkingTokens)

  // OpenAI counts cached_tokens and cache_write_tokens as SUBSETS of
  // input_tokens. Convert to mohdel's additive convention (cacheRead/
  // cacheWriteInputTokens are separate from inputTokens) by subtracting
  // both portions before pricing. Both adapters and computeCost stay
  // simpler with the additive shape.
  const regularInputTokens = Math.max(0, inputTokens - cachedInputTokens - cacheWriteTokens)

  const billed = billedEnvelope(envelope, servedTier, log)

  /** @type {import('#core/events.js').DoneEvent} */
  const done = {
    type: 'done',
    result: {
      status,
      output: currentOutput() || null,
      inputTokens: regularInputTokens,
      outputTokens: messageOutputTokens,
      thinkingTokens,
      ...(cacheWriteTokens > 0 && { cacheWriteInputTokens: cacheWriteTokens }),
      ...(cachedInputTokens > 0 && { cacheReadInputTokens: cachedInputTokens }),
      ...(envelope.speed && { servedSpeed: billed.served }),
      cost: costFor(
        billed.envelope,
        {
          inputTokens: regularInputTokens,
          outputTokens: messageOutputTokens,
          thinkingTokens,
          cacheWriteInputTokens: cacheWriteTokens,
          cacheReadInputTokens: cachedInputTokens
        }
      ),
      timestamps: { start, first: first ?? end, end }
    }
  }
  if (warning) done.result.warning = warning
  if (warningDetail) done.result.warningDetail = warningDetail
  if (reasoningParts.length) done.result.reasoningParts = reasoningParts
  if (commentaryParts.length) done.result.commentaryParts = commentaryParts
  if (toolItems.size > 0) {
    done.result.toolCalls = fromOpenAIToolCalls(Array.from(toolItems.values()))
  }
  yield done
}

/** Providers whose organizations must be verified for reasoning summaries: asked only when the credential says it may. */
const SUMMARIES_NEED_VERIFIED = new Set(['openai', 'chatgpt'])

/**
 * A request refused for asking for reasoning summaries — an organization not verified for them —
 * told as such, naming the setting that stops asking; null for any other failure.
 *
 * @param {any} e
 * @param {import('#core/envelope.js').CallEnvelope} envelope
 * @returns {import('#core/errors.js').TypedError | null}
 */
function summariesRefused (e, envelope) {
  if ((e?.param ?? e?.error?.param) !== 'reasoning.summary') return null
  const provider = providerOf(envelope.model)
  return {
    type: 'SUMMARIES_REFUSED',
    message: `${provider} refused reasoning summaries for this credential`,
    detail: `its account may not ask for them — set reasoningSummaries: false for ${provider} in providers.json, or auth.summaries: false with the key`,
    severity: 'error',
    retryable: false
  }
}

/**
 * Lane names the OpenAI adapter can put on `service_tier`. `run.js`
 * reads this before dispatch; a lane outside it never reaches here.
 */
openai.speedLanes = SPEED_LANES.openai

/**
 * Lane the response says was served, given the one requested.
 *
 * OpenAI answers `service_tier: 'priority'` to a granted request for
 * either premium lane, so the echo alone cannot name which was asked
 * for — the request is the other half of the answer. Any other value
 * is the tier that actually ran, `null` when nothing was reported.
 *
 * @param {string} requested
 * @param {string | null | undefined} servedTier
 * @returns {string | null | undefined}
 */
function servedLane (requested, servedTier) {
  if (servedTier == null) return undefined
  if (servedTier === 'priority') {
    return (requested === 'fast' || requested === 'priority') ? requested : 'priority'
  }
  return openai.speedLanes.has(servedTier) ? servedTier : null
}

/**
 * Envelope to price the call against. OpenAI serves Standard instead
 * when a premium lane is unavailable — documented behaviour above the
 * ramp rate limit — so billing the requested lane would charge premium
 * rates for standard service.
 *
 * When a lane was requested and nothing was reported back, the request
 * is the only evidence available: bill it and say so.
 *
 * @param {import('#core/envelope.js').CallEnvelope} envelope
 * @param {string | null | undefined} servedTier
 * @param {any} [log]
 * @returns {{envelope: import('#core/envelope.js').CallEnvelope, served: string | null}}
 */
function billedEnvelope (envelope, servedTier, log) {
  if (!envelope.speed) return { envelope, served: null }

  const served = servedLane(envelope.speed, servedTier)
  if (served === undefined) {
    log?.warn(
      { model: envelope.model, speed: envelope.speed },
      '[mohdel:openai] no service_tier reported; billing the requested lane'
    )
    return { envelope, served: envelope.speed }
  }
  if (served === envelope.speed) return { envelope, served }

  log?.warn(
    { model: envelope.model, requested: envelope.speed, servedTier, served },
    '[mohdel:openai] provider served a different speed lane; billing what was served'
  )
  return { envelope: { ...envelope, speed: served ?? undefined }, served }
}

/**
 * @param {import('#core/envelope.js').CallEnvelope} envelope
 * @param {Array<any>} input
 * @param {string} instructions
 */
function buildRequest (envelope, input, instructions) {
  const spec = getSpec(catalogKey(envelope.model))
  const provider = providerOf(envelope.model)

  /** @type {Record<string, any>} */
  const request = {
    model: spec?.model ?? bareOf(envelope.model),
    input,
    stream: true
  }
  if (instructions) request.instructions = instructions
  if (envelope.outputBudget !== undefined) request.max_output_tokens = envelope.outputBudget
  if (envelope.tools?.length) {
    request.tools = toOpenAITools(envelope.tools)
  }
  if (envelope.toolChoice) {
    request.tool_choice = toToolChoice('openai', envelope.toolChoice)
  }
  if (envelope.parallelToolCalls === false) {
    request.parallel_tool_calls = false
  }

  // Thinking: when the spec has `thinkingEffortLevels`, set
  // `reasoning.effort` and add the thinking-budget headroom on top
  // of the user's `outputBudget`. Both OpenAI (gpt-5.x) and xAI
  // (grok-4.3+) accept the same `reasoning: { effort }` shape on
  // the Responses API, including the literal value 'none' to
  // disable reasoning entirely.
  if (spec?.thinkingEffortLevels) {
    const effort = envelope.outputEffort ?? spec.defaultThinkingEffort ?? 'low'
    if (effort && spec.thinkingEffortLevels[effort] != null) {
      const headroom = spec.thinkingEffortLevels[effort]
      if (request.max_output_tokens && typeof headroom === 'number') {
        request.max_output_tokens += headroom
      }
      request.reasoning = { effort }
      if (effort !== 'none') {
        request.include = ['reasoning.encrypted_content']
        if (envelope.reasoningSummaries === true && (envelope.auth?.summaries ?? !SUMMARIES_NEED_VERIFIED.has(providerOf(envelope.model)))) request.reasoning.summary = 'auto'
      }
    }
  }

  // outputType: 'json' → text.format
  if (envelope.outputType === 'json') {
    request.text = { ...(request.text || {}), format: { type: 'json_object' } }
  }

  // outputStyle: 'chat' → GPT-5 verbosity hint (only on gpt-5 family)
  if (envelope.outputStyle && /gpt-5/.test(envelope.model)) {
    request.text = {
      ...(request.text || {}),
      verbosity: envelope.outputStyle === 'chat' ? 'high' : 'low'
    }
  }

  // Per-user identifier — openai uses `safety_identifier`, which the ChatGPT
  // backend refuses; other Responses-API providers (xai) use the legacy `user` field.
  if (envelope.identifier) {
    if (provider === 'openai') {
      request.safety_identifier = envelope.identifier
      request.prompt_cache_key = envelope.identifier
    } else if (provider === 'chatgpt') {
      request.prompt_cache_key = envelope.identifier
    } else {
      request.user = envelope.identifier
    }
  }

  if (envelope.speed) request.service_tier = envelope.speed

  // Meta's Responses API stores every prompt and response unless told not to.
  if (provider === 'meta') request.store = false
  if (provider === 'chatgpt') request.store = false

  return request
}

/**
 * `toolResultImages`: whether a `function_call_output` may carry
 * images. Where it may not, a tool result's images go into one user
 * message after the run of tool results.
 *
 * @param {string | import('#core/envelope.js').Message[]} prompt
 * @param {Map<object, import('./_images.js').LoadedImage>} imageParts
 * @param {{toolResultImages: boolean, model: string}} opts
 */
function splitPrompt (prompt, imageParts, opts) {
  if (typeof prompt === 'string') {
    return { instructions: '', input: [{ role: 'user', content: prompt }] }
  }
  /** @type {string[]} */
  const systemParts = []
  /** @type {Array<any>} */
  const input = []
  /** @type {Array<any>} */
  let hoisted = []
  const flushHoisted = () => {
    if (hoisted.length) input.push({ role: 'user', content: hoisted })
    hoisted = []
  }
  for (const m of prompt) {
    if (m.role !== 'tool') flushHoisted()
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'reasoning' && p.encrypted && p.model === opts.model) {
          input.push({
            type: 'reasoning',
            id: p.id,
            summary: p.text ? [{ type: 'summary_text', text: p.text }] : [],
            encrypted_content: p.encrypted
          })
        }
      }
    }
    if (m.role === 'system') {
      systemParts.push(flattenText(m.content))
    } else if (m.role === 'tool') {
      let output = flattenText(m.content)
      if (hasImagePart(m.content)) {
        const content = toInputContent('user', m.content, imageParts)
        if (opts.toolResultImages) {
          output = content
        } else {
          hoisted.push(...content.filter(p => p.type === 'input_image'))
        }
      }
      input.push({
        type: 'function_call_output',
        call_id: m.toolCallId ?? '',
        output
      })
    } else if (m.role === 'assistant' && (m.toolCalls?.length || hasCommentary(m.content))) {
      // Responses API wants its message items — what the model said while it worked, each with its
      // phase, then the answer — followed by one function_call item per tool invocation.
      for (const p of Array.isArray(m.content) ? m.content : []) {
        if (p.type === 'text' && p.phase === 'commentary' && p.text) {
          input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: p.text }], phase: 'commentary' })
        }
      }
      const text = flattenText(m.content)
      if (text) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text }],
          ...(hasCommentary(m.content) && { phase: 'final_answer' })
        })
      }
      for (const tc of m.toolCalls ?? []) {
        input.push({
          type: 'function_call',
          name: tc.name,
          call_id: tc.id,
          arguments: stringifyToolArgs(tc.arguments)
        })
      }
    } else {
      input.push({
        role: m.role,
        content: toInputContent(m.role, m.content, imageParts)
      })
    }
  }
  flushHoisted()
  return { instructions: systemParts.filter(Boolean).join('\n\n'), input }
}

/**
 * The answer's text: every text part but what the model said while it worked.
 *
 * @param {string | import('#core/envelope.js').MessagePart[]} content
 */
function flattenText (content) {
  if (typeof content === 'string') return content
  return content.filter(p => p.type === 'text' && p.text && p.phase !== 'commentary').map(p => p.text).join('\n')
}

/** @param {string | import('#core/envelope.js').MessagePart[]} content */
function hasCommentary (content) {
  return Array.isArray(content) && content.some(p => p.type === 'text' && p.phase === 'commentary')
}

/**
 * OpenAI's `function_call` item demands a JSON string for arguments.
 * The unified `ToolCall.arguments` is an object, so stringify here
 * and fall back to `"{}"` on any JSON oddness rather than crashing
 * mid-call.
 * @param {unknown} args
 */
function stringifyToolArgs (args) {
  if (typeof args === 'string' && args) return args
  try {
    return JSON.stringify(args ?? {})
  } catch {
    return '{}'
  }
}

/**
 * @param {string} role
 * @param {string | import('#core/envelope.js').MessagePart[]} content
 * @param {Map<object, import('./_images.js').LoadedImage>} imageParts
 */
function toInputContent (role, content, imageParts) {
  if (typeof content === 'string') return content
  const partType = role === 'assistant' ? 'output_text' : 'input_text'
  return content.filter(p => p.type !== 'reasoning').map(p => {
    if (p.type === 'text') return { type: partType, text: p.text ?? '' }
    if (p.type === 'image') return toOpenAIImagePart(imageParts.get(p))
    throw new Error(`unsupported content part type: ${p.type}`)
  })
}

/** @param {import('./_images.js').LoadedImage} img */
function toOpenAIImagePart (img) {
  if (img.url) {
    return { type: 'input_image', image_url: img.url }
  }
  if (img.base64) {
    // Responses API takes a data URI for inline images.
    return {
      type: 'input_image',
      image_url: `data:${img.mimeType};base64,${img.base64}`
    }
  }
  return null
}

/**
 * Inject image parts into the LAST user input item.
 *
 * @param {Array<any>} input
 * @param {Array<any>} parts
 */
function injectImageParts (input, parts) {
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i]
    if (item.role !== 'user') continue
    if (typeof item.content === 'string') {
      item.content = [{ type: 'input_text', text: item.content }, ...parts]
    } else if (Array.isArray(item.content)) {
      item.content = [...item.content, ...parts]
    }
    return
  }
  input.push({ role: 'user', content: parts })
}
