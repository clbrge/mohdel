import { describe, test, expect } from 'vitest'
import { anthropic } from '../../js/session/adapters/anthropic.js'
import { setPricing } from '../../js/session/adapters/_pricing.js'
import { STATUS_COMPLETED, STATUS_INCOMPLETE } from '#core'

setPricing({
  'anthropic/claude-sonnet-4-5': { input: 3, output: 15 }
})

/** @returns {import('#core/envelope.js').CallEnvelope} */
function envelope (overrides = {}) {
  return {
    callId: 'c1',
    authId: 'a1',
    auth: { key: 'sk-ant-test' },
    model: 'anthropic/claude-sonnet-4-5',
    prompt: 'hi',
    ...overrides
  }
}

async function collect (iter) {
  const out = []
  for await (const v of iter) out.push(v)
  return out
}

function makeClient ({ events = [], throws = null } = {}) {
  /** @type {any} */
  const captured = {}
  const client = {
    messages: {
      create (request) {
        captured.request = request
        if (throws) throw throws
        return {
          async * [Symbol.asyncIterator] () {
            for (const e of events) yield e
          }
        }
      }
    }
  }
  return { client, captured }
}

describe('session/adapters/anthropic', () => {
  test('happy path yields delta events + completed done', async () => {
    const { client } = makeClient({
      events: [
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: ' there' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }
      ]
    })

    const events = await collect(anthropic(envelope(), { client }))
    expect(events.map(e => e.type)).toEqual(['delta', 'delta', 'done'])
    expect(events[0].delta).toEqual({ type: 'message', delta: 'Hi' })
    expect(events[1].delta).toEqual({ type: 'message', delta: ' there' })
    const done = events[2]
    expect(done.result.status).toBe(STATUS_COMPLETED)
    expect(done.result.output).toBe('Hi there')
    expect(done.result.inputTokens).toBe(10)
    expect(done.result.outputTokens).toBe(2)
    expect(done.result.warning).toBeUndefined()
  })

  test('mixed-TTL cache_creation surfaces the 1h subset of the write total', async () => {
    // A request can mix TTLs, so both tiers are non-zero; cacheWriteInputTokens
    // is the total and cacheWrite1hInputTokens the 1h subset (5m = total − 1h).
    const { client } = makeClient({
      events: [
        {
          type: 'message_start',
          message: {
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 1000,
              cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 400 },
              cache_read_input_tokens: 500
            }
          }
        },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }
      ]
    })
    const done = (await collect(anthropic(envelope(), { client }))).at(-1)
    expect(done.result.cacheWriteInputTokens).toBe(1000)
    expect(done.result.cacheWrite1hInputTokens).toBe(400)
    expect(done.result.cacheReadInputTokens).toBe(500)
  })

  test('max_tokens truncation produces incomplete + warning', async () => {
    const { client } = makeClient({
      events: [
        { type: 'message_start', message: { usage: { input_tokens: 5 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Cut' } },
        { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 1 } }
      ]
    })

    const events = await collect(anthropic(envelope(), { client }))
    const done = events.at(-1)
    expect(done.result.status).toBe(STATUS_INCOMPLETE)
    expect(done.result.warning).toBe('insufficientOutputBudget')
  })

  test('a refusal before any output is incomplete, blocked, with its category', async () => {
    const { client } = makeClient({
      events: [
        { type: 'message_start', message: { usage: { input_tokens: 412 } } },
        {
          type: 'message_delta',
          delta: { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'frontier_llm', explanation: 'declined' } },
          usage: { output_tokens: 0 }
        }
      ]
    })
    const done = (await collect(anthropic(envelope(), { client }))).at(-1)
    expect(done.result.status).toBe(STATUS_INCOMPLETE)
    expect(done.result.warning).toBe('contentBlocked')
    expect(done.result.warningDetail).toBe('frontier_llm')
    expect(done.result.output).toBeNull()
  })

  test('a refusal after a streamed tool call is incomplete, not a call to run', async () => {
    const { client } = makeClient({
      events: [
        { type: 'message_start', message: { usage: { input_tokens: 5 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'exec', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"cmd":"ls"}' } },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'refusal', stop_details: { type: 'refusal', category: null, explanation: null } },
          usage: { output_tokens: 72 }
        }
      ]
    })
    const done = (await collect(anthropic(envelope(), { client }))).at(-1)
    expect(done.result.status).toBe(STATUS_INCOMPLETE)
    expect(done.result.warning).toBe('contentBlocked')
    expect(done.result.warningDetail).toBe('refusal')
  })

  test('a normal end on a reply carrying a tool call is incomplete, inconsistentReply, not a call to run', async () => {
    const { client } = makeClient({
      events: [
        { type: 'message_start', message: { usage: { input_tokens: 5 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'ask them' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ask', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"question":"Which one?"}' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_details: null }, usage: { output_tokens: 40 } }
      ]
    })
    const done = (await collect(anthropic(envelope(), { client }))).at(-1)
    expect(done.result.status).toBe(STATUS_INCOMPLETE)
    expect(done.result.warning).toBe('inconsistentReply')
    expect(done.result.warningDetail).toBe('end_turn')
    expect(done.result.toolCalls).toHaveLength(1)
  })

  test('the finish is logged at debug with the raw stop reason and every block type', async () => {
    const lines = []
    const log = { debug: (fields, msg) => lines.push({ fields, msg }), warn: () => {} }
    const { client } = makeClient({
      events: [
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ask', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }
      ]
    })
    await collect(anthropic(envelope(), { client, log }))
    expect(lines).toEqual([{ fields: { stopReason: 'tool_use', blocks: ['text', 'tool_use'] }, msg: '[mohdel:anthropic] finish' }])
  })

  test('model_context_window_exceeded is incomplete with contextOverflow', async () => {
    const { client } = makeClient({
      events: [{ type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded', stop_details: null } }]
    })
    const done = (await collect(anthropic(envelope(), { client }))).at(-1)
    expect(done.result.status).toBe(STATUS_INCOMPLETE)
    expect(done.result.warning).toBe('contextOverflow')
  })

  test('a stop reason mohdel does not know is incomplete, unmapped, with the reason as detail', async () => {
    const { client } = makeClient({
      events: [{ type: 'message_delta', delta: { stop_reason: 'some_future_reason' } }]
    })
    const done = (await collect(anthropic(envelope(), { client }))).at(-1)
    expect(done.result.status).toBe(STATUS_INCOMPLETE)
    expect(done.result.warning).toBe('unmappedReason')
    expect(done.result.warningDetail).toBe('some_future_reason')
  })

  test('a message_delta without a stop reason changes nothing', async () => {
    const { client } = makeClient({
      events: [
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } },
        { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 1 } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }
      ]
    })
    const done = (await collect(anthropic(envelope(), { client }))).at(-1)
    expect(done.result.status).toBe(STATUS_COMPLETED)
    expect(done.result.warning).toBeUndefined()
  })

  test('string prompt becomes user message; system-only messages go to top-level', async () => {
    const { client, captured } = makeClient({
      events: [{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }]
    })
    await collect(anthropic(envelope({
      prompt: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'hi' }
      ]
    }), { client }))

    expect(captured.request.system).toBe('Be terse.')
    expect(captured.request.messages).toEqual([{ role: 'user', content: 'hi' }])
  })

  test('outputBudget maps to Anthropic max_tokens', async () => {
    const { client, captured } = makeClient({
      events: [{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }]
    })
    await collect(anthropic(envelope({ outputBudget: 512 }), { client }))
    expect(captured.request.max_tokens).toBe(512)
  })

  test('the request asks for the raw event stream', async () => {
    const { client, captured } = makeClient({
      events: [{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }]
    })
    await collect(anthropic(envelope(), { client }))
    expect(captured.request.stream).toBe(true)
  })

  test.each([
    ['not JSON', 'oops not json'],
    ['JSON but not an object', '["a"]']
  ])('tool input that is %s is incomplete, malformedResponse, never a call to run', async (_, input) => {
    const { client } = makeClient({
      events: [
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ask', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: input } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } }
      ]
    })
    const done = (await collect(anthropic(envelope(), { client }))).at(-1)
    expect(done.type).toBe('done')
    expect(done.result.status).toBe(STATUS_INCOMPLETE)
    expect(done.result.warning).toBe('malformedResponse')
    expect(done.result.warningDetail).toBe('tool_use')
  })

  test('a tool call with no input deltas is a call with no arguments', async () => {
    const { client } = makeClient({
      events: [
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ask', input: {} } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }
      ]
    })
    const done = (await collect(anthropic(envelope(), { client }))).at(-1)
    expect(done.result.status).toBe('tool_use')
    expect(done.result.toolCalls).toHaveLength(1)
  })

  test('SDK throwing 401 yields error event', async () => {
    const err = Object.assign(new Error('nope'), { status: 401 })
    const { client } = makeClient({ throws: err })
    const events = await collect(anthropic(envelope(), { client }))
    expect(events.length).toBe(1)
    expect(events[0].type).toBe('error')
    expect(events[0].error.type).toBe('AUTH_INVALID')
  })

  test('done includes non-zero cost for a priced model', async () => {
    const { client } = makeClient({
      events: [
        { type: 'message_start', message: { usage: { input_tokens: 100 } } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } }
      ]
    })
    const events = await collect(anthropic(envelope({ model: 'anthropic/claude-sonnet-4-5' }), { client }))
    const done = events.at(-1)
    expect(done.result.cost).toBeGreaterThan(0)
  })

  test('done cost is 0 for unknown model', async () => {
    const { client } = makeClient({
      events: [{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } }]
    })
    const events = await collect(anthropic(envelope({ model: 'anthropic/unknown-xyz' }), { client }))
    expect(events.at(-1).result.cost).toBe(0)
  })
})

describe('session/adapters/anthropic — abort', () => {
  test('abort mid-stream → aborted done with partial output and the input tokens already reported', async () => {
    const { client } = makeClient({
      events: [
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: ' there' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: '!' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }
      ]
    })
    const controller = new AbortController()
    const events = []
    for await (const ev of anthropic(envelope(), { client, signal: controller.signal })) {
      events.push(ev)
      if (events.filter(e => e.type === 'delta').length === 2) controller.abort()
    }
    expect(events.map(e => e.type)).toEqual(['delta', 'delta', 'done'])
    const done = events.at(-1)
    expect(done.result.status).toBe(STATUS_INCOMPLETE)
    expect(done.result.warning).toBe('aborted')
    expect(done.result.output).toBe('Hi there')
    expect(done.result.inputTokens).toBe(10)
    expect(done.result.outputTokens).toBe(0)
  })

  test('SDK throwing under an aborted signal → aborted done, not an error event', async () => {
    const controller = new AbortController()
    controller.abort()
    const { client } = makeClient({ throws: new Error('Request was aborted.') })
    const events = await collect(anthropic(envelope(), { client, signal: controller.signal }))
    expect(events.map(e => e.type)).toEqual(['done'])
    expect(events[0].result.warning).toBe('aborted')
  })
})
