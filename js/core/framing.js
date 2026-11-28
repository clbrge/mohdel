/**
 * NDJSON framing limits, shared by every JS reader of the protocol.
 *
 * The cap bounds a single unterminated line, not accumulated buffered
 * frames, and is measured in UTF-8 bytes so it matches the gate's
 * `read_capped_line` (`rust/thin-gate/src/server.rs`), which counts
 * bytes off the socket. A reader that capped UTF-16 units instead
 * would accept up to three times what the gate does.
 *
 * @module core/framing
 */

/** An event line: what a session writes and a gate streams back. */
export const MAX_LINE_BYTES = 16 * 1024 * 1024

/**
 * A session's stdin line: one request as the gate forwards it, up to the
 * gate's body cap (`MAX_CALL_BODY_BYTES`, 64 MiB) plus the fields the
 * gate fills in.
 */
export const MAX_STDIN_LINE_BYTES = 65 * 1024 * 1024

/**
 * Exact byte length is O(n) in the string, so it is only computed in
 * the band where the answer is in doubt: UTF-8 encodes a UTF-16 unit
 * as 1-3 bytes, which brackets the count between `length` and
 * `3 * length`.
 *
 * @param {string} s
 * @param {number} [cap]
 * @returns {boolean}
 */
export function exceedsLineBytes (s, cap = MAX_LINE_BYTES) {
  if (s.length > cap) return true
  if (s.length * 3 <= cap) return false
  return Buffer.byteLength(s, 'utf8') > cap
}
