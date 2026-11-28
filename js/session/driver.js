/**
 * NDJSON stdio driver.
 *
 * Reads lines from stdin concurrently with running calls:
 *   - Envelope line (no `op` field): queued for sequential dispatch
 *     via `run()`. Events written to stdout as NDJSON.
 *   - Control message `{op:"abort", callId}`: if it matches the
 *     in-flight call, aborts via AbortController.
 *
 * Single-call-at-a-time per process.
 *
 * @module session/driver
 */

import { once } from 'node:events'

import { MAX_STDIN_LINE_BYTES, exceedsLineBytes } from '#core/framing.js'
import { run } from './run.js'
import { runImage } from './run_image.js'
import { runTranscription } from './run_transcription.js'
import { runEmbedding } from './run_embedding.js'
import { runEvaluation } from './run_evaluation.js'
import { runInfo } from './run_info.js'
import { setCatalog } from './adapters/_catalog.js'

// Bounded memory for pre-dequeue aborts. Hostile/buggy supervisors
// spamming random callIds can't grow the set without bound.
const EARLY_ABORT_CAP = 128

/**
 * @param {NodeJS.ReadableStream} stdin
 * @param {NodeJS.WritableStream} stdout
 * @returns {Promise<void>}
 */
export async function drive (stdin, stdout) {
  /** @type {{callId: string, controller: AbortController} | null} */
  let currentCall = null
  /** @type {import('#core/envelope.js').CallEnvelope[]} */
  const envelopeQueue = []
  /** @type {(() => void) | null} */
  let queueNotify = null
  let stdinClosed = false
  let framingError = null
  /** Abort messages received before their envelope was dequeued.
   *  JS Sets are insertion-ordered, so `values().next()` is the
   *  oldest entry — cheap FIFO eviction at cap. */
  const earlyAborted = new Set()

  function recordEarlyAbort (callId) {
    if (earlyAborted.has(callId)) return
    if (earlyAborted.size >= EARLY_ABORT_CAP) {
      earlyAborted.delete(earlyAborted.values().next().value)
    }
    earlyAborted.add(callId)
  }

  /**
   * Write one NDJSON frame, pausing on a full pipe. A fast adapter
   * feeding a slow gate reader would otherwise grow Node's internal
   * write buffer without bound, since `for await` keeps pulling events
   * regardless of whether the previous one reached the socket.
   *
   * @param {unknown} payload
   */
  async function writeLine (payload) {
    if (!stdout.write(JSON.stringify(payload) + '\n')) {
      await once(stdout, 'drain')
    }
  }

  function stdinMalformed (detail) {
    process.stderr.write(`session: ${detail}; exiting\n`)
    const error = {
      message: 'unusable stdin line',
      detail,
      severity: 'error',
      retryable: false,
      type: 'SESSION_STDIN_MALFORMED'
    }
    stdout.write(JSON.stringify({ type: 'error', error }) + '\n')
    framingError = Object.assign(new Error('SESSION_STDIN_MALFORMED'), { detail })
    if (queueNotify) { queueNotify(); queueNotify = null }
  }

  const onLine = (line) => {
    if (framingError) return
    const trimmed = line.trim()
    if (!trimmed) return

    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch (e) {
      stdinMalformed(`stdin line is not valid JSON: ${e.message}`)
      return
    }

    if (obj && typeof obj === 'object' && obj.op === 'abort') {
      if (currentCall && currentCall.callId === obj.callId) {
        currentCall.controller.abort()
      } else {
        // Pre-dequeue abort: remember the callId so the envelope
        // aborts immediately on dispatch. Honored once then cleared.
        recordEarlyAbort(obj.callId)
      }
      return
    }

    // Catalog injection from the supervisor. Supersedes whatever was
    // loaded from disk at startup. Lets a supervisor (e.g. a
    // thin-gate session pool) run sessions in contexts without
    // access to `~/.config/mohdel/` by providing the catalog via
    // stdin instead.
    if (obj && typeof obj === 'object' && obj.op === 'set_catalog') {
      if (obj.table && typeof obj.table === 'object') {
        setCatalog(obj.table)
      } else {
        process.stderr.write('session: set_catalog requires `table: object`\n')
      }
      return
    }

    // Readiness heartbeat from supervisor: the pool sends `ping`
    // before marking a fresh session "pool-ready". Reply immediately
    // with `pong` on stdout — emitted as a standalone control frame,
    // outside any in-flight call's event stream.
    //
    // Current protocol pings only between calls. If a supervisor
    // violates that invariant and pings a busy session, emitting
    // `{op:"pong"}` mid-stream would land in the gate's
    // `pool_stream_next` read buffer, fail Event parse, and get
    // classified as `SESSION_INVALID_EVENT` — killing the session.
    // Drop mid-call pings; the supervisor can re-ping after the
    // call terminates.
    if (obj && typeof obj === 'object' && obj.op === 'ping') {
      if (currentCall) {
        process.stderr.write(
          `session: ping during in-flight call ${currentCall.callId}; ignored\n`
        )
        return
      }
      stdout.write(JSON.stringify({ op: 'pong' }) + '\n')
      return
    }

    // Parseable JSON is not yet a usable envelope: `null`, an array or
    // a bare scalar would reach the dispatch loop and throw on
    // `envelope.callId`, killing the process with no terminal event.
    // PROTOCOL.md §3 requires a terminal `error` for unusable stdin.
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      stdinMalformed(`stdin line is not an envelope object (got ${obj === null ? 'null' : Array.isArray(obj) ? 'array' : typeof obj})`)
      return
    }
    if (typeof obj.callId !== 'string' || !obj.callId) {
      stdinMalformed('envelope is missing a string `callId`')
      return
    }

    envelopeQueue.push(obj)
    if (queueNotify) { queueNotify(); queueNotify = null }
  }

  let stdinBuf = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk) => {
    stdinBuf += chunk
    let nl
    while ((nl = stdinBuf.indexOf('\n')) !== -1) {
      const line = stdinBuf.slice(0, nl)
      stdinBuf = stdinBuf.slice(nl + 1)
      onLine(line)
    }
    // The gate caps what it reads *from* a session; nothing capped what
    // a session accepts, so a supervisor streaming a newline-less line
    // grew this buffer without bound.
    if (!framingError && exceedsLineBytes(stdinBuf, MAX_STDIN_LINE_BYTES)) {
      stdinBuf = ''
      stdinMalformed(`stdin line exceeds ${MAX_STDIN_LINE_BYTES} bytes without newline`)
    }
  })
  stdin.on('end', () => {
    if (stdinBuf) onLine(stdinBuf)
    stdinClosed = true
    if (queueNotify) { queueNotify(); queueNotify = null }
  })

  while (true) {
    // `stdinClosed` flips asynchronously inside the `stdin.on('end')`
    // callback above, which also signals `queueNotify`. The linter's
    // no-unmodified-loop-condition rule can't see callback mutation,
    // so it false-positives here.
    // eslint-disable-next-line no-unmodified-loop-condition
    while (envelopeQueue.length === 0 && !stdinClosed && !framingError) {
      await new Promise(resolve => { queueNotify = resolve })
    }
    if (framingError) throw framingError
    if (envelopeQueue.length === 0) return

    const envelope = envelopeQueue.shift()
    const controller = new AbortController()
    if (earlyAborted.delete(envelope.callId)) controller.abort()
    currentCall = { callId: envelope.callId, controller }

    try {
      if (envelope.op === 'image') {
        // Image envelopes are one-shot: a single terminal line on
        // stdout, no streaming. `op` is a driver-internal tag
        // (strip before dispatch so the JS ImageEnvelope shape
        // matches `js/core/image.js` exactly).
        const { op: _op, ...imgEnv } = envelope
        const out = await runImage(imgEnv)
        if (out.ok) {
          await writeLine({ type: 'image_done', result: out.result })
        } else {
          await writeLine({ type: 'error', error: out.error })
        }
      } else if (envelope.op === 'transcription') {
        // Same one-shot contract as the image path; shape matches
        // `js/core/transcription.js` after the tag strip.
        const { op: _op, ...trEnv } = envelope
        const out = await runTranscription(trEnv)
        if (out.ok) {
          await writeLine({ type: 'transcription_done', result: out.result })
        } else {
          await writeLine({ type: 'error', error: out.error })
        }
      } else if (envelope.op === 'embed') {
        // Same one-shot contract; shape matches `js/core/embedding.js`
        // after the tag strip. One line carries all N vectors.
        const { op: _op, ...embEnv } = envelope
        const out = await runEmbedding(embEnv)
        if (out.ok) {
          await writeLine({ type: 'embed_done', result: out.result })
        } else {
          await writeLine({ type: 'error', error: out.error })
        }
      } else if (envelope.op === 'evaluate') {
        const { op: _op, ...evEnv } = envelope
        const out = await runEvaluation(evEnv)
        if (out.ok) {
          await writeLine({ type: 'evaluate_done', result: out.result })
        } else {
          await writeLine({ type: 'error', error: out.error })
        }
      } else if (envelope.op === 'info') {
        const out = await runInfo(envelope)
        if (out.ok) {
          await writeLine({ type: 'info_done', result: out.result })
        } else {
          await writeLine({ type: 'error', error: out.error })
        }
      } else {
        for await (const ev of run(envelope, { signal: controller.signal })) {
          await writeLine(ev)
        }
      }
    } finally {
      currentCall = null
    }
  }
}
