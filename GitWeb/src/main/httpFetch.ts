import { fetch as tauriFetch } from '@tauri-apps/plugin-http'
import { tMain } from './i18n'
import { isSameOrigin } from '../shared/sameOrigin'

// Every request goes through the HTTP client in the Rust side (the Tauri http
// plugin): no CORS and no browser Local Network Access checks, so the LAN and
// localhost OpenAI-compatible servers this app talks to are reachable, and
// plain HTTP/1.1 to the servers that speak nothing else.

function networkErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return ''
  const withCause = err as { code?: unknown; cause?: unknown; message?: unknown }
  if (typeof withCause.code === 'string') return withCause.code
  return networkErrorCode(withCause.cause)
}

// The Rust client reports failures as text; these give them Node's codes,
// which describeNetworkError turns into a sentence.
const ERROR_CODES: [RegExp, string][] = [
  [/actively refused|connection refused|os error (10061|111|61)\b/i, 'ECONNREFUSED'],
  [/dns error|failed to lookup address|no such host|name or service not known|nodename nor servname/i, 'ENOTFOUND'],
  [/timed out|os error (10060|110|60)\b/i, 'ETIMEDOUT'],
  [/connection reset|forcibly closed|os error (10054|104|54)\b/i, 'ECONNRESET'],
  [/certificate|invalidcertificate|unknownissuer/i, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']
]

function withNetworkCode(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err)
  const code = ERROR_CODES.find(([pattern]) => pattern.test(message))?.[1]
  return Object.assign(err instanceof Error ? err : new Error(message), code ? { code } : {})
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
      return t.connectionReset(where, localHint)
    case 'ENOTFOUND':
      return t.dnsFailed(where)
    case 'ETIMEDOUT':
      return t.timedOut(where)
    case 'ECONNREFUSED':
      return t.refused(where)
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      return t.certificate(where)
    default:
      break
  }

  if (err instanceof Error) {
    // The Rust client's own wording for a request that never got an answer.
    if (/error sending request/i.test(err.message)) return t.failedWithCause(where, err.message, localHint)
    return where ? `${err.message} (${originLabel(url ?? '')})` : err.message
  }

  return String(err)
}

/**
 * One request, redirects handed back rather than followed (httpFetch decides),
 * the body read to the end. With `keepLastBytes`, only that many bytes from
 * the end of the body are kept.
 */
async function sendRequest(url: string, init: RequestInit, keepLastBytes?: number): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase()
  let response: Response
  try {
    // The plugin sends the window's origin unless told otherwise; an empty one
    // drops it, as Node did. Ollama, for one, refuses origins it doesn't list.
    const headers = new Headers(init.headers)
    headers.set('Origin', '')
    response = await tauriFetch(url, { ...init, method, headers, maxRedirections: 0 })
  } catch (err) {
    // The reason tells a timeout (TimeoutError) apart from a user cancel.
    if (init.signal?.aborted) throw init.signal.reason instanceof Error ? init.signal.reason : new DOMException('Aborted', 'AbortError')
    throw withNetworkCode(err)
  }
  // Response refuses any body, even an empty one, for these.
  const noBody = method === 'HEAD' || [204, 205, 304].includes(response.status)
  const bytes = noBody ? null : new Uint8Array(await response.arrayBuffer())
  return new Response(keepLastBytes !== undefined && bytes ? bytes.subarray(-keepLastBytes) : bytes, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  })
}

// The client has no cap of its own on how long a request can hang — a stalled
// connection (flaky network, a slow endpoint) would otherwise leave the
// caller's promise pending forever with zero feedback. A caller-supplied
// signal (e.g. a "stop" button) is preserved and combined with this timeout,
// not replaced by it.
const DEFAULT_TIMEOUT_MS = 30_000

// AbortSignal.any only reached WebKit (the macOS webview) in Safari 17.4.
function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals)
  const controller = new AbortController()
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}
const MAX_REDIRECTS = 5

export async function httpFetch(
  input: string | URL,
  init?: RequestInit,
  options?: { timeoutMs?: number; keepLastBytes?: number }
): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)

  const send = async (url: string, sendInit: RequestInit): Promise<Response> => {
    try {
      return await sendRequest(url, sendInit, options?.keepLastBytes)
    } catch (err) {
      // Checked on the signal itself: only the caller's own abort is "cancelled".
      if (timeoutSignal.aborted && !init?.signal?.aborted) {
        throw new Error(tMain().network.requestTimedOut(originLabel(url), timeoutMs / 1000), { cause: err })
      }
      if (err instanceof Error && err.name === 'AbortError') throw err
      throw new Error(describeNetworkError(err, url), { cause: err })
    }
  }

  // sendRequest hands redirects back; this follows them the way fetch would, but only on the same origin: every header rides along,
  // Authorization included. Anything else comes back as the 3xx it is.
  let url = typeof input === 'string' ? input : input.toString()
  let sendInit: RequestInit = {
    ...init,
    signal: init?.signal ? anySignal([init.signal, timeoutSignal]) : timeoutSignal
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
