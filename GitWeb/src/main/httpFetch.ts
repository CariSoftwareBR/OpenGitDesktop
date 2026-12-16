import { net } from 'electron'
import { tMain } from './i18n'
import { isSameOrigin } from '../shared/sameOrigin'
import http from 'node:http'
import https from 'node:https'
import type { RequestOptions as HttpRequestOptions } from 'node:http'
import type { RequestOptions as HttpsRequestOptions } from 'node:https'

// Local OpenAI-compatible servers (LAN IPs, http://) must use Node's HTTP/1.1
// stack: Chromium `net.fetch` applies Local Network Access checks and may
// HTTP/2-preface a server that only speaks HTTP/1.1, which shows up as
// net::ERR_CONNECTION_RESET. Public HTTPS APIs are the opposite problem —
// Node/undici on Windows often ECONNRESET, while Chromium's TLS works.
// Try the stack that matches the URL first, then fall back once.

function networkErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return ''
  const withCause = err as { code?: unknown; cause?: unknown; message?: unknown }
  if (typeof withCause.code === 'string') return withCause.code
  if (typeof withCause.message === 'string') {
    const chrome = withCause.message.match(/net::([A-Z0-9_]+)/)
    if (chrome) return chrome[1]
  }
  return networkErrorCode(withCause.cause)
}

// Failures that prove the request never reached the server.
const NEVER_SENT = new Set(['ECONNREFUSED', 'ERR_CONNECTION_REFUSED', 'ENOTFOUND', 'ERR_NAME_NOT_RESOLVED'])

function isRetryableNetworkError(err: unknown, method: string): boolean {
  if (err instanceof Error && err.name === 'AbortError') return false
  const code = networkErrorCode(err)
  if (NEVER_SENT.has(code)) return true
  // The rest can strike after the server already acted on the request:
  // sending a merge, a comment or a paid chat call again could do it twice.
  if (method !== 'GET' && method !== 'HEAD') return false
  const message = err instanceof Error ? err.message : String(err)
  return (
    code === 'ECONNRESET' ||
    code === 'ERR_CONNECTION_RESET' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'ERR_CONNECTION_TIMED_OUT' ||
    message.includes('fetch failed') ||
    message.includes('ERR_CONNECTION_RESET') ||
    message.includes('ERR_FAILED')
  )
}

function originLabel(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return url
  }
}

function isPrivateOrLocalUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url)
    if (protocol === 'http:') return true
    const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return true
    if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true
    if (/^192\.168\.\d+\.\d+$/.test(host)) return true
    if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)) return true
    return false
  } catch {
    return false
  }
}

export function describeNetworkError(err: unknown, url?: string): string {
  const t = tMain().network
  if (err instanceof Error && err.name === 'AbortError') return t.cancelled

  const where = url ? t.where(originLabel(url)) : ''
  const code = networkErrorCode(err)
  const localHint = url && isPrivateOrLocalUrl(url) ? t.localHint : t.remoteHint

  switch (code) {
    case 'ECONNRESET':
    case 'ERR_CONNECTION_RESET':
      return t.connectionReset(where, localHint)
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return t.dnsFailed(where)
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'ERR_CONNECTION_TIMED_OUT':
      return t.timedOut(where)
    case 'ECONNREFUSED':
    case 'ERR_CONNECTION_REFUSED':
      return t.refused(where)
    case 'CERT_HAS_EXPIRED':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
      return t.certificate(where)
    default:
      break
  }

  if (err instanceof Error) {
    const cause = 'cause' in err && err.cause instanceof Error ? err.cause.message : ''
    if (err.message.includes('fetch failed') || err.message.includes('ERR_CONNECTION_RESET')) {
      return cause ? t.failedWithCause(where, cause, localHint) : t.failed(where, localHint)
    }
    return where ? `${err.message} (${originLabel(url ?? '')})` : err.message
  }

  return String(err)
}

function headerRecord(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = { connection: 'close' }
  if (!headers) return out
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value
    })
    return out
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key] = value
    return out
  }
  return { ...out, ...headers }
}

function nodeRequest(url: string, init?: RequestInit, keepLastBytes?: number): Promise<Response> {
  const parsed = new URL(url)
  const isHttps = parsed.protocol === 'https:'
  const lib = isHttps ? https : http
  const headers = headerRecord(init?.headers)
  const method = (init?.method ?? 'GET').toUpperCase()
  const body = typeof init?.body === 'string' ? init.body : undefined
  if (body && !headers['content-length'] && !headers['Content-Length']) {
    headers['content-length'] = String(Buffer.byteLength(body))
  }

  const options: HttpRequestOptions & HttpsRequestOptions = {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: parsed.port || (isHttps ? 443 : 80),
    path: `${parsed.pathname}${parsed.search}`,
    method,
    headers,
    family: 4,
    agent: isHttps
      ? new https.Agent({ keepAlive: false, family: 4 })
      : new http.Agent({ keepAlive: false, family: 4 })
  }

  return new Promise((resolve, reject) => {
    const req = lib.request(options, (res) => bufferResponse(res, method, settle, keepLastBytes))
    const settle = dispatch(req, () => req.destroy(), body, init?.signal, resolve, reject)
  })
}

// net.fetch cannot hand a redirect back: with redirect 'manual' it rejects
// ("Redirect was cancelled", Electron 45), and with 'follow' it replays every
// header, Authorization included, to whatever origin the Location names.
// net.request, which it is built on, reports the hop, so the 3xx comes back as
// the response — as nodeRequest already does — and httpFetch decides.
function chromiumFetch(url: string, init?: RequestInit, keepLastBytes?: number): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase()
  // credentials and cache as net.fetch passes them on.
  const req = net.request({ url, method, redirect: 'manual', credentials: 'include', cache: init?.cache })
  for (const [name, value] of new Headers(init?.headers)) req.setHeader(name, value)
  return new Promise((resolve, reject) => {
    const body = typeof init?.body === 'string' ? init.body : undefined
    const settle = dispatch(req, () => req.abort(), body, init?.signal, resolve, reject)
    req.on('response', (res) => bufferResponse(res, method, settle, keepLastBytes))
    req.on('redirect', (status, _method, _url, headers) => {
      req.abort()
      settle(new Response(null, { status, headers: toHeaders(headers) }))
    })
  })
}

type RawHeaders = Record<string, string | string[] | undefined>

function toHeaders(raw: RawHeaders): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') headers.set(key, value)
    else if (Array.isArray(value)) headers.set(key, value.join(', '))
  }
  return headers
}

/**
 * Reads a Node or Electron IncomingMessage to the end into a fetch Response.
 * With `keepLastBytes`, only the body's last that many bytes are kept while it
 * streams in, so a huge download never sits in memory whole.
 */
function bufferResponse(
  res: {
    statusCode?: number
    statusMessage?: string
    headers: RawHeaders
    on(event: 'data', listener: (chunk: Buffer) => void): unknown
    on(event: 'end', listener: () => void): unknown
  },
  method: string,
  resolve: (response: Response) => void,
  keepLastBytes?: number
): void {
  const chunks: Buffer[] = []
  let held = 0
  res.on('data', (chunk) => {
    chunks.push(chunk)
    held += chunk.length
    // Older chunks go once the newer ones alone cover what is kept.
    while (keepLastBytes !== undefined && chunks.length > 1 && held - chunks[0].length >= keepLastBytes) held -= chunks.shift()!.length
  })
  res.on('end', () => {
    const status = res.statusCode ?? 0
    // Response refuses any body, even an empty one, for these.
    const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304
    resolve(
      new Response(noBody ? null : keepLastBytes !== undefined ? Buffer.concat(chunks).subarray(-keepLastBytes) : Buffer.concat(chunks), {
        status,
        statusText: res.statusMessage ?? '',
        headers: toHeaders(res.headers)
      })
    )
  })
}

/**
 * Sends the body and ties the request to the caller's signal, for either stack.
 * Returns the resolve to settle with, which also lets go of the signal: not on
 * 'close', which Electron's request emits as soon as the body is written.
 */
function dispatch(
  req: {
    on(event: 'error', listener: (err: Error) => void): unknown
    write(chunk: string): unknown
    end(): unknown
  },
  cancel: () => void,
  body: string | undefined,
  signal: AbortSignal | null | undefined,
  resolve: (response: Response) => void,
  reject: (reason: unknown) => void
): (response: Response) => void {
  const onAbort = (): void => {
    cancel()
    // The reason tells a timeout (TimeoutError) apart from a user cancel.
    reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
  }
  const detach = (): void => signal?.removeEventListener('abort', onAbort)
  req.on('error', (err) => {
    detach()
    reject(err)
  })
  if (signal?.aborted) {
    onAbort()
  } else {
    signal?.addEventListener('abort', onAbort, { once: true })
    if (body) req.write(body)
    req.end()
  }
  return (response) => {
    detach()
    resolve(response)
  }
}

// Neither Chromium's net.request nor the raw Node http/https path below has any
// built-in cap on how long a request can hang — a stalled connection (flaky
// network, a slow endpoint) would otherwise leave the caller's promise
// pending forever with zero feedback. A caller-supplied signal (e.g. a "stop"
// button) is preserved and combined with this timeout, not replaced by it.
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_REDIRECTS = 5

export async function httpFetch(
  input: string | URL,
  init?: RequestInit,
  options?: { timeoutMs?: number; keepLastBytes?: number }
): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)

  const send = async (url: string, sendInit: RequestInit): Promise<Response> => {
    const method = (sendInit.method ?? 'GET').toUpperCase()
    const order = isPrivateOrLocalUrl(url)
      ? [nodeRequest, chromiumFetch]
      : [chromiumFetch, nodeRequest]

    let lastError: unknown
    for (let i = 0; i < order.length; i++) {
      try {
        return await order[i](url, sendInit, options?.keepLastBytes)
      } catch (err) {
        // Checked on the signal itself: net.fetch reports both a timeout and a
        // user cancel as a plain AbortError, and only the latter is "cancelled".
        if (timeoutSignal.aborted && !init?.signal?.aborted) {
          throw new Error(tMain().network.requestTimedOut(originLabel(url), timeoutMs / 1000), { cause: err })
        }
        if (err instanceof Error && err.name === 'AbortError') throw err
        lastError = err
        const retry = i < order.length - 1 && isRetryableNetworkError(err, method)
        if (retry) {
          console.warn(`[httpFetch] ${method} ${originLabel(url)} failed via ${order[i].name}, retrying:`, err)
          continue
        }
        break
      }
    }

    throw new Error(describeNetworkError(lastError, url))
  }

  // Neither stack follows redirects on its own (see chromiumFetch); this does,
  // the way fetch would, but only on the same origin: every header rides along,
  // Authorization included. Anything else comes back as the 3xx it is.
  let url = typeof input === 'string' ? input : input.toString()
  let sendInit: RequestInit = {
    ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
  }
  for (let hops = 0; ; hops++) {
    const response = await send(url, sendInit)
    const location = response.headers.get('location')
    const redirect = [301, 302, 303, 307, 308].includes(response.status)
    if (!redirect || !location || hops === MAX_REDIRECTS || !isSameOrigin(location, url)) return response
    const method = (sendInit.method ?? 'GET').toUpperCase()
    if (
      (response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    ) {
      sendInit = { ...sendInit, method: 'GET', body: undefined }
    }
    url = new URL(location, url).toString()
  }
}
