/**
 * Low-level unix-socket HTTP transport for mohdel client.
 *
 * Stateless — each request opens and closes its own socket. Pooling/
 * keep-alive can be added later if measurement shows a bottleneck;
 * unix-socket overhead is typically negligible.
 *
 * @module client/transport
 */

import http from 'node:http'

/**
 * @typedef {object} RequestOptions
 * @property {string} socketPath
 * @property {string} path
 * @property {string} method
 * @property {object} [body]
 * @property {AbortSignal} [signal]
 * @property {Record<string,string>} [headers]
 */

/**
 * A gate refusing a request may answer and close before reading all of
 * it. The write then fails after the response has arrived, when http has
 * stopped listening on the socket: the response is the answer, and an
 * unheard socket error would end the process. Once per socket, since the
 * agent reuses sockets across requests.
 */
const ignoreLateError = () => {}

/**
 * @param {RequestOptions} options
 * @returns {Promise<http.IncomingMessage>}
 */
export function requestUnix ({ socketPath, path, method, body, signal, headers }) {
  return new Promise((resolve, reject) => {
    /** @type {Record<string,string>} */
    const h = { ...(headers || {}) }
    if (body !== undefined) h['content-type'] = 'application/json'

    const onAbort = () => req.destroy(new Error('aborted'))
    const req = http.request({ socketPath, path, method, headers: h }, (res) => {
      signal?.removeEventListener('abort', onAbort)
      resolve(res)
    })
    req.on('error', reject)
    req.on('socket', (socket) => {
      if (!socket.listeners('error').includes(ignoreLateError)) socket.on('error', ignoreLateError)
    })

    if (signal) {
      if (signal.aborted) {
        req.destroy(new Error('aborted'))
        reject(new Error('aborted'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      req.on('close', () => signal.removeEventListener('abort', onAbort))
    }

    if (body !== undefined) req.end(JSON.stringify(body))
    else req.end()
  })
}
