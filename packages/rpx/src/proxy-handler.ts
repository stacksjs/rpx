/**
 * The request handlers used by the shared :443 server. Both the in-process
 * multi-proxy mode in `start.ts` and the long-running daemon delegate to this
 * module so routing semantics stay in one place.
 *
 * Routes are looked up via a caller-supplied `getRoute(hostname)` callback.
 * The callback indirection lets each caller use whatever data structure makes
 * sense (a fixed Map at startup, or a hot-swappable registry view) without
 * coupling this module to either.
 *
 * Three transports are supported per route:
 *   - HTTP(S) proxying via `fetch()` to an upstream `host:port`.
 *   - WebSocket proxying via `server.upgrade()` + an upstream `WebSocket`.
 *   - Static file serving from a local directory (`route.static`).
 */
import type { ServerWebSocket } from 'bun'
import type { ResolvedAuth } from './auth'
import type { ResolvedImgxOptions } from './imgx'
import type { ResolvedScanOptions } from './scan'
import type { UpstreamPool, UpstreamState } from './load-balancer'
import type { ResolvedRedirect } from './redirect'
import type { ResolvedStaticRoute } from './static-files'
import type { ResolvedTrustedProxies } from './trusted-proxies'
import type { PathRewrite } from './types'
import { enforceBasicAuthAsync } from './auth'
import { canonicalizeRoutePath, forwardablePath } from './host-routes'
import { applyImgxTransform } from './imgx'
import { markFailure, markSuccess, selectAlternateUpstream, selectUpstream } from './load-balancer'
import {
  connectionOptions,
  FALLBACK,
  isPoolBadRequestError,
  isPoolExpectationFailedError,
  POOL_BUSY,
  proxyViaPool,
  TIMEOUT,
} from './proxy-pool'
import { buildRedirectLocation } from './redirect'
import { scanRequestBody } from './scan'
import { serveStaticFile } from './static-files'
import { trustedClientAddress } from './trusted-proxies'
import { debugLog, resolvePathRewrite } from './utils'

export interface ProxyRoute {
  /**
   * Upstream `host:port` to forward requests to (e.g. `localhost:5173`).
   * Optional when `static` is set. When {@link upstreamPool} is also set, this
   * is ignored for selection (the pool is the source of truth) but may still
   * be read by callers/tests as a hint of the primary/original upstream.
   */
  sourceHost?: string
  /**
   * Multi-upstream load-balancing pool for this route. When set (even with a
   * single upstream), request dispatch selects a target via
   * {@link selectUpstream} instead of the static {@link sourceHost}, and
   * tracks passive health / active-connection counts across requests.
   */
  upstreamPool?: UpstreamPool
  /** Strip `.html` suffix and 301 to clean URLs. */
  cleanUrls?: boolean
  /** Set the `origin` header to the target. */
  changeOrigin?: boolean
  /** Per-route path rewrites (vite/nginx-style prefix routing). */
  pathRewrites?: PathRewrite[]
  /**
   * When set, transform image responses on the fly from imgix/meema-style
   * query params (`?w=200&h=1200&q=80`) via the imgx (ts-images) pipeline.
   * Applies to proxied and static responses alike.
   */
  imgx?: ResolvedImgxOptions
  /**
   * When set, inspect matching request bodies (default `multipart/form-data`
   * and `application/octet-stream`) through `@zig-utils/anti-virus` or `zavd`
   * before forwarding to the upstream.
   */
  scan?: ResolvedScanOptions
  /** When set, serve files from a local directory instead of proxying. */
  static?: ResolvedStaticRoute
  /** When set, answer with an HTTP redirect (Location) instead of proxying/serving. */
  redirect?: ResolvedRedirect
  /**
   * Path prefix this route is mounted under (e.g. `/docs`). Used together with
   * {@link stripBasePathPrefix} to map request paths to the target. `/` (the
   * host default) is a no-op.
   */
  basePath?: string
  /**
   * Whether to strip {@link basePath} from the request pathname before
   * resolving the target.
   *
   * - Static routes default to `true`: a directory mounted at `/docs` serves
   *   its own `index.html` for `/docs` and `<root>/guide` for `/docs/guide`.
   * - Proxy routes default to `false`: most apps own their namespace (an app
   *   mounted at `/api` expects to still see `/api/...`), matching rpx's
   *   `PathRewrite.stripPrefix` default and nginx `proxy_pass` (no trailing
   *   slash) behavior.
   *
   * When unset, the per-transport default above applies.
   */
  stripBasePathPrefix?: boolean
  /**
   * Optional HTTP Basic auth gate. When set, requests to this route must carry
   * valid credentials or receive a `401` challenge — enforced before static,
   * WebSocket, or proxy handling so every transport is protected.
   */
  auth?: ResolvedAuth
  /**
   * Upstream proxies (a CDN) allowed to name the client in a header. When
   * unset, the socket's peer is the client.
   */
  trustedProxies?: ResolvedTrustedProxies
}

/**
 * Resolve a route for an incoming request. `pathname` enables path-based
 * routing within a host (e.g. `/api/*` → app, `/docs*` → static dir). Callers
 * that only route by host can ignore the second argument — it's optional so
 * existing host-only `getRoute` callbacks remain valid.
 */
export type GetRoute = (hostname: string, pathname: string) => ProxyRoute | undefined

/**
 * Outcome of the no-route fallback ({@link OnNoRoute}):
 *   - a `Response` — serve it as-is (e.g. a "starting…" splash);
 *   - `{ retry: true }` — a route was just published, so re-resolve and proxy;
 *   - `undefined` — no fallback applies, fall through to 404.
 */
export type NoRouteOutcome = Response | { retry: true } | undefined

/**
 * Called when `getRoute` finds nothing for a request. Lets the daemon lazily
 * boot an on-demand site (see {@link import('./site-supervisor').SiteSupervisor})
 * and either hold the request behind a splash or signal that the route is now live.
 */
export type OnNoRoute = (hostname: string, pathname: string, req: Request) => Promise<NoRouteOutcome>

export type ProxyFetchHandler = (req: Request, server?: ProxyServer) => Promise<Response | undefined>

/** Minimal shape of the Bun server needed for WebSocket upgrades and peer lookup. */
export interface ProxyServer {
  // `unknown` data + standard HeadersInit so it structurally accepts Bun's
  // `Server<WebSocketData>` for any data generic (the daemon/start callers
  // parameterize differently) without resorting to `any`.
  upgrade: (req: Request, options?: { data?: unknown, headers?: Bun.HeadersInit }) => boolean
  /**
   * The address of the peer on the other end of this request's socket — what
   * we forward as `x-forwarded-for`. Optional because the handler is also
   * called directly (tests, the vite plugin) with no server at all.
   */
  requestIP?: (req: Request) => { address: string } | null
}

/**
 * Loopback, and the value every upstream saw for every visitor before this
 * existed. Used when there is genuinely no peer to name: a Unix socket, a
 * connection already closed by the time the handler runs, or a caller that
 * passed no server.
 */
const UNKNOWN_PEER = '127.0.0.1'

/**
 * The address of the socket's peer, forwarded as `x-forwarded-for` unless the
 * route's {@link ProxyRoute.trustedProxies} lets that peer name the client.
 * `undefined` when there is no peer to name (see {@link UNKNOWN_PEER}).
 *
 * This was a hardcoded `'127.0.0.1'` on all three forwarding paths from the
 * original gateway commit onward, so every request reached its upstream
 * claiming to come from loopback and the real client IP was destroyed here.
 * Nothing downstream could do geo lookups, per-IP rate limiting, or abuse
 * heuristics — the input simply never arrived.
 *
 * `requestIP` reads the socket's peer, so it cannot be spoofed by a header.
 * That is the whole point: any client-supplied `x-forwarded-for` is dropped by
 * STRIP_REQUEST before ours is written, which is the correct behaviour for an
 * edge proxy. We do NOT append to a client-supplied chain — rpx terminates TLS
 * and is the first hop, so there is no trusted chain to extend.
 */
function peerAddress(req: Request, server?: ProxyServer): string | undefined {
  let address: string | undefined
  try {
    address = server?.requestIP?.(req)?.address
  }
  catch {
    return undefined
  }
  if (!address)
    return undefined
  // The pooled path writes this straight into a serialized HTTP head, so a CR or
  // LF in it would inject headers. A socket address cannot contain one, which is
  // exactly why this check is cheap enough to keep: it costs nothing and it means
  // the raw-string concatenation downstream is safe by construction rather than
  // by assumption about a Bun internal.
  return /^[0-9a-f.:]{1,45}$/i.test(address) ? address : undefined
}

/** Data attached to an upgraded client socket so the ws handler can dial upstream. */
interface WsData {
  targetUrl: string
  forwardHeaders: Record<string, string>
  protocols?: string[]
  pool?: UpstreamPool
  upstreamState?: UpstreamState
}

/** Per-socket state: the upstream client + a buffer for early client frames. */
interface WsState {
  upstream: WebSocket
  upstreamOpen: boolean
  pending: Array<string | ArrayBufferLike | Uint8Array>
  /** Running byte total of {@link pending}, bounded by {@link MAX_WS_PENDING_BYTES}. */
  pendingBytes: number
  connectTimer: ReturnType<typeof setTimeout> | null
  pool?: UpstreamPool
  upstreamState?: UpstreamState
  released: boolean
}

const WS_CONNECT_TIMEOUT_MS = 30_000

/**
 * Sanitize WebSocket close codes per RFC 6455 §7.4.1: codes 1005 (no status),
 * 1006 (abnormal), and 1015 (TLS failure) MUST NOT be sent in a Close frame
 * (Bun/browsers throw RangeError if passed to `ws.close(code)`, which would
 * silently leak the opposite socket).
 */
function sanitizeWsCloseCode(code: number | undefined): number | undefined {
  if (code === undefined || code === 0)
    return 1000
  if (code === 1005)
    return undefined
  if (code === 1006 || code === 1015)
    return 1011
  if ((code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999))
    return code
  return 1000
}

/** Truncate a WebSocket close reason to RFC 6455's 123-byte UTF-8 limit safely. */
function truncateWsCloseReason(reason: string | undefined): string {
  if (!reason)
    return ''
  if (Buffer.byteLength(reason, 'utf8') <= 123)
    return reason
  let out = ''
  let bytes = 0
  for (const ch of reason) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > 123)
      break
    out += ch
    bytes += chBytes
  }
  return out
}

function safeCloseClientWs(ws: ServerWebSocket<WsData>, code?: number, reason?: string): void {
  const safeCode = sanitizeWsCloseCode(code)
  const safeReason = truncateWsCloseReason(reason)
  try {
    if (safeCode === undefined)
      ws.close()
    else
      ws.close(safeCode, safeReason)
  }
  catch {
    try {
      if (safeCode === undefined)
        ws.close()
      else
        ws.close(safeCode)
    }
    catch { /* already closing */ }
  }
}

function safeCloseUpstreamWs(upstream: WebSocket, code?: number, reason?: string): void {
  const safeCode = sanitizeWsCloseCode(code)
  const safeReason = truncateWsCloseReason(reason)
  try {
    if (safeCode === undefined)
      upstream.close()
    else
      upstream.close(safeCode, safeReason)
  }
  catch {
    try {
      if (safeCode === undefined)
        upstream.close()
      else
        upstream.close(safeCode)
    }
    catch { /* already closed */ }
  }
}

/**
 * Cap on client→upstream frames buffered *before the upstream WebSocket opens*.
 * Without it, a fast client (or an upstream that never opens) grows `pending`
 * without bound until the gateway OOMs. Beyond the cap the client socket is
 * closed with 1009 (message too big). Override with `RPX_MAX_WS_PENDING_BYTES`;
 * read once per handler so tests (and reloads) can pick up a new value.
 */
export function wsPendingCapBytes(): number {
  return Math.max(0, Number(process.env.RPX_MAX_WS_PENDING_BYTES)) || 8 * 1024 * 1024
}

const HOP_BY_HOP = new Set([
  'connection',
  'expect',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
])

/** Strip upstream connection metadata before sending a fetch fallback response. */
function forwardFetchResponse(response: Response): Response {
  const headers = new Headers(response.headers)
  for (const field of connectionOptions(headers.get('connection') ?? ''))
    headers.delete(field)
  for (const field of HOP_BY_HOP)
    headers.delete(field)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

const COMPRESSIBLE_RESPONSE_TYPES = [
  'text/',
  'application/json',
  'application/javascript',
  'application/xml',
  'application/xhtml+xml',
  'application/rss+xml',
  'application/atom+xml',
  'application/manifest+json',
  'application/wasm',
  'image/svg+xml',
]

const MIN_COMPRESSION_BYTES = 1024

/**
 * Whether the client permits gzip. Fast-paths common headers without `;`
 * parameters to avoid per-request regex/array allocations.
 */
function acceptsGzip(header: string | null): boolean {
  if (!header)
    return false

  // Fast path: no quality parameters (`;`) in header — e.g. `gzip, deflate, br`.
  if (!header.includes(';')) {
    const lower = header.toLowerCase()
    if (lower === 'gzip' || lower === '*')
      return true
    for (const part of lower.split(',')) {
      const token = part.trim()
      if (token === 'gzip' || token === '*')
        return true
    }
    return false
  }

  let wildcardQuality: number | null = null
  for (const rawPart of header.split(',')) {
    const [rawName, ...parameters] = rawPart.trim().split(';')
    const name = rawName.trim().toLowerCase()
    if (name !== 'gzip' && name !== '*')
      continue

    let quality = 1
    for (const parameter of parameters) {
      const match = /^\s*q\s*=\s*([\d.]+)\s*$/i.exec(parameter)
      if (match)
        quality = Number.parseFloat(match[1])
    }

    if (name === 'gzip')
      return Number.isFinite(quality) && quality > 0
    wildcardQuality = quality
  }

  return wildcardQuality !== null && Number.isFinite(wildcardQuality) && wildcardQuality > 0
}

function addVaryAcceptEncoding(headers: Headers): void {
  const vary = headers.get('vary')
  if (!vary) {
    headers.set('vary', 'Accept-Encoding')
    return
  }

  const tokens = vary.split(',').map(value => value.trim().toLowerCase())
  if (tokens.includes('*') || tokens.includes('accept-encoding'))
    return
  headers.set('vary', `${vary}, Accept-Encoding`)
}

function isCompressibleMediaType(contentTypeHeader: string | null): boolean {
  const mediaType = (contentTypeHeader ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!mediaType || mediaType === 'text/event-stream')
    return false
  return COMPRESSIBLE_RESPONSE_TYPES.some(type => mediaType.startsWith(type))
    || mediaType.includes('+json')
    || mediaType.includes('+xml')
}

/**
 * Compress an upstream text response at the proxy boundary when the app did
 * not. Streaming via CompressionStream so TTFB is unaffected.
 */
export function compressResponseForClient(request: Request, response: Response): Response {
  if (
    response.status === 204
    || response.status === 206
    || response.headers.has('content-encoding')
    || request.headers.has('range')
  )
    return response

  const isCompressible = isCompressibleMediaType(response.headers.get('content-type'))
  if (!isCompressible)
    return response

  if (response.headers.get('cache-control')?.toLowerCase().includes('no-transform'))
    return response

  // On HEAD / 304 negotiable responses, keep Vary: Accept-Encoding consistent
  // with GET without attempting to compress a bodyless response.
  if (request.method === 'HEAD' || response.status === 304 || !response.body) {
    const vary = response.headers.get('vary')
    if (vary?.toLowerCase().includes('accept-encoding') || vary?.trim() === '*')
      return response
    const headers = new Headers(response.headers)
    addVaryAcceptEncoding(headers)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  const declaredLength = response.headers.get('content-length')
  if (declaredLength !== null) {
    const length = Number.parseInt(declaredLength, 10)
    if (Number.isFinite(length) && length < MIN_COMPRESSION_BYTES)
      return response
  }

  const acceptEncoding = request.headers.get('accept-encoding')
  const clientAcceptsGzip = acceptsGzip(acceptEncoding)

  if (!clientAcceptsGzip) {
    // RFC 9110 §12.5.5: advertise Vary: Accept-Encoding even on uncompressed
    // negotiable responses so shared caches don't serve wrong representations.
    if (response.headers.get('vary')?.toLowerCase().includes('accept-encoding') || response.headers.get('vary')?.trim() === '*')
      return response
    const headers = new Headers(response.headers)
    addVaryAcceptEncoding(headers)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  const headers = new Headers(response.headers)
  headers.set('content-encoding', 'gzip')
  addVaryAcceptEncoding(headers)

  headers.delete('content-length')
  headers.delete('content-md5')
  headers.delete('content-digest')
  headers.delete('accept-ranges')

  // Per RFC 9110 §8.8.3, changing content coding invalidates strong validators
  // but weak ETags remain valid (and preserve 304 caching for static assets).
  const etag = headers.get('etag')?.trim()
  if (etag && !etag.startsWith('W/'))
    headers.set('etag', `W/${etag}`)

  return new Response(response.body.pipeThrough(new CompressionStream('gzip')), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

// eslint-disable-next-line no-control-regex
const HOST_CTL_RE = /[\x00-\x1F\x7F]/

function extractHostname(req: Request): string {
  const hostHeader = (req.headers.get('host') || '').trim()
  if (hostHeader) {
    let host: string
    if (hostHeader.startsWith('[')) {
      const end = hostHeader.indexOf(']')
      host = end !== -1 ? hostHeader.slice(0, end + 1) : hostHeader
    }
    else {
      const colon = hostHeader.indexOf(':')
      host = colon === -1 ? hostHeader : hostHeader.slice(0, colon)
    }
    const lower = host.toLowerCase()
    return lower.endsWith('.') ? lower.slice(0, -1) : lower
  }
  try {
    const h = new URL(req.url).hostname.toLowerCase()
    return h.endsWith('.') ? h.slice(0, -1) : h
  }
  catch {
    return ''
  }
}

/** Preserve validated `Host` (including non-default `:port`) for `x-forwarded-host`. */
function extractForwardedHost(req: Request, fallbackHostname: string): string {
  const raw = (req.headers.get('host') || '').trim()
  if (!raw || HOST_CTL_RE.test(raw))
    return fallbackHostname
  return raw
}

function formatUrlAuthority(hostPort: string): string {
  if (!hostPort.startsWith('[')) {
    const first = hostPort.indexOf(':')
    const last = hostPort.lastIndexOf(':')
    if (first !== -1 && first !== last)
      return `[${hostPort}]`
  }
  return hostPort
}

function isIdempotentHttpMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || method === 'PUT' || method === 'DELETE'
}

/**
 * Strip the route's mount prefix (`basePath`) from a request pathname. Zero-alloc
 * hot-path check using charCodeAt(47) ('/').
 */
export function stripBasePath(pathname: string, basePath?: string): string {
  if (!basePath || basePath === '/')
    return pathname
  if (pathname === basePath)
    return '/'
  if (pathname.length > basePath.length && pathname.startsWith(basePath) && pathname.charCodeAt(basePath.length) === 47) {
    const rest = pathname.slice(basePath.length)
    return rest === '' ? '/' : rest
  }
  return pathname
}

function pickUpstream(route: ProxyRoute): UpstreamState | undefined {
  if (route.upstreamPool)
    return selectUpstream(route.upstreamPool)
  if (route.sourceHost)
    return { url: route.sourceHost, weight: 1, healthy: true, activeConnections: 0, consecutiveFailures: 0, consecutiveSuccesses: 0 }
  return undefined
}

/** Strip sensitive proxy-gate headers (Basic auth / CDN origin secret) before forwarding. */
function headersWithoutProxySecrets(reqHeaders: Headers, stripNames: readonly string[]): Headers {
  if (stripNames.length === 0)
    return reqHeaders
  let needsCopy = false
  for (const name of stripNames) {
    if (reqHeaders.has(name)) {
      needsCopy = true
      break
    }
  }
  if (!needsCopy)
    return reqHeaders
  const copy = new Headers(reqHeaders)
  for (const name of stripNames)
    copy.delete(name)
  return copy
}

export interface ProxyFetchHandlerOptions {
  /** Extra lowercased request headers to strip before forwarding (e.g. CDN origin-guard secret). */
  stripHeaders?: string[]
}

/**
 * Resolve the upstream target (`host` + `path`) for a request against a route,
 * evaluating `basePath` and `pathRewrites` against the canonicalized pathname
 * so `//docs` or `/%61dmin` can never bypass prefix stripping or rewrites. The
 * path itself goes out as the client encoded it; see {@link forwardablePath}.
 */
function resolveTarget(
  rawPathname: string,
  route: ProxyRoute,
  upstream: UpstreamState | undefined,
  verbose?: boolean,
): { targetHost: string, targetPath: string, rewritten: boolean } {
  let targetHost = upstream?.url ?? route.sourceHost ?? ''
  const stripBase = route.stripBasePathPrefix ?? false
  let targetPath = forwardablePath(rawPathname, stripBase ? route.basePath : undefined)

  const rewriteMatch = resolvePathRewrite(targetPath, route.pathRewrites)
  if (rewriteMatch) {
    targetHost = rewriteMatch.targetHost
    targetPath = rewriteMatch.targetPath
    debugLog('request', `Path rewrite: ${rawPathname} → ${targetHost}${targetPath}`, verbose)
    return { targetHost, targetPath, rewritten: true }
  }

  return { targetHost, targetPath, rewritten: false }
}

/**
 * Extract the origin-form path and query from a request URL without the cost of
 * constructing a `URL`. `req.url` is always absolute-form here
 * (`http://host/path?q`), so we slice from the first `/` after the authority.
 * The raw (un-decoded) path is forwarded verbatim, which is what a proxy wants.
 */
function splitPathQuery(rawUrl: string): { pathname: string, search: string } {
  const schemeEnd = rawUrl.indexOf('://')
  const pathStart = schemeEnd === -1 ? rawUrl.indexOf('/') : rawUrl.indexOf('/', schemeEnd + 3)
  if (pathStart === -1)
    return { pathname: '/', search: '' }
  const q = rawUrl.indexOf('?', pathStart)
  if (q === -1)
    return { pathname: rawUrl.slice(pathStart), search: '' }
  return { pathname: rawUrl.slice(pathStart, q), search: rawUrl.slice(q) }
}

/**
 * Build a Bun.serve-compatible `fetch` handler that routes requests based on
 * the `Host` header. Returns 404 when no route matches and 502 on upstream
 * failures. When a request is a WebSocket upgrade and `server` is supplied, it
 * is upgraded (returns `undefined` so Bun completes the handshake) and the
 * traffic is handled by the `websocket` handler from {@link createProxyWebSocketHandler}.
 */
/** Track `upstream.activeConnections` across the full lifetime of a streaming response body. */
function trackStreamingActiveConn(res: Response, onDone: () => void): Response {
  if (!res.body) {
    onDone()
    return res
  }
  let settled = false
  const finish = (): void => {
    if (!settled) {
      settled = true
      onDone()
    }
  }
  const reader = res.body.getReader()
  const wrapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          finish()
          controller.close()
          return
        }
        if (value)
          controller.enqueue(value)
      }
      catch (err) {
        finish()
        controller.error(err)
      }
    },
    async cancel(reason) {
      finish()
      await reader.cancel(reason).catch(() => {})
    },
  })
  return new Response(wrapped, { status: res.status, statusText: res.statusText, headers: res.headers })
}

function upstreamTimeoutMsFromEnv(): number {
  const v = Number.parseInt(process.env.RPX_UPSTREAM_TIMEOUT ?? '', 10)
  return Number.isFinite(v) && v > 0 ? v * 1000 : 0
}

interface DispatchUpstreamContext {
  req: Request
  route: ProxyRoute
  pathname: string
  search: string
  hostname: string
  forwardedHost: string
  forwardedProto: 'http' | 'https'
  clientIp: string
  forwardReqHeaders: Headers
  forwardBody: ReadableStream<Uint8Array> | null
  scannedBuffer: Uint8Array | undefined
  verbose?: boolean
}

async function dispatchHttpUpstream(
  ctx: DispatchUpstreamContext,
  upstream: UpstreamState,
  allowFailover: boolean,
): Promise<Response> {
  const {
    req,
    route,
    pathname,
    search,
    hostname,
    forwardedHost,
    forwardedProto,
    clientIp,
    forwardReqHeaders,
    forwardBody,
    scannedBuffer,
    verbose,
  } = ctx
  const { targetHost, targetPath, rewritten } = resolveTarget(pathname, route, upstream, verbose)
  const originOverride = route.changeOrigin ? `http://${formatUrlAuthority(targetHost)}` : undefined
  // If a pathRewrite directed traffic to a different host, do not charge the
  // route's primary upstreamPool with activeConnections or health outcomes.
  const pool = rewritten ? undefined : route.upstreamPool

  let connReleased = false
  const releaseActiveConn = (): void => {
    if (pool && !connReleased) {
      connReleased = true
      upstream.activeConnections = Math.max(0, upstream.activeConnections - 1)
    }
  }
  if (pool)
    upstream.activeConnections++

  try {
    const res = await proxyViaPool({
      hostPort: targetHost,
      method: req.method,
      path: `${targetPath}${search}`,
      reqHeaders: forwardReqHeaders,
      forwardedHost,
      forwardedProto,
      clientIp,
      originOverride,
      body: forwardBody,
      bufferedBody: scannedBuffer,
      signal: req.signal,
      onComplete: pool ? releaseActiveConn : undefined,
    })
    if (pool)
      markSuccess(pool, upstream)
    return await applyImgxTransform(req, pathname, search, route.imgx, res, verbose)
  }
  catch (err) {
    if (isPoolBadRequestError(err)) {
      releaseActiveConn()
      return new Response('Bad Request', { status: 400 })
    }
    if (isPoolExpectationFailedError(err)) {
      releaseActiveConn()
      return new Response('Expectation Failed', { status: 417 })
    }
    if (err === TIMEOUT) {
      releaseActiveConn()
      debugLog('request', `Upstream timeout for ${hostname}`, verbose)
      if (pool && !req.signal?.aborted)
        markFailure(pool, upstream)
      return new Response('Gateway Timeout', { status: 504 })
    }
    if (err === POOL_BUSY) {
      releaseActiveConn()
      debugLog('request', `Upstream pool saturated for ${hostname}`, verbose)
      return new Response('Service Unavailable', { status: 503, headers: { 'retry-after': '1' } })
    }
    // Only defer to fetch() when the pool intentionally declined the request
    // (FALLBACK) — never bypass framing/DoS errors (`head.malformed`, header cap).
    if (err === FALLBACK) {
      try {
        const headers = new Headers(forwardReqHeaders)
        for (const field of connectionOptions(headers.get('connection') ?? ''))
          headers.delete(field)
        for (const field of HOP_BY_HOP)
          headers.delete(field)
        headers.set('host', targetHost)
        headers.set('x-forwarded-for', clientIp)
        headers.set('x-real-ip', clientIp)
        headers.set('x-forwarded-proto', forwardedProto)
        headers.set('x-forwarded-host', forwardedHost)
        if (originOverride !== undefined)
          headers.set('origin', originOverride)

        const timeoutMs = upstreamTimeoutMsFromEnv()
        const signals: AbortSignal[] = []
        if (req.signal)
          signals.push(req.signal)
        if (timeoutMs > 0)
          signals.push(AbortSignal.timeout(timeoutMs))
        const fetchSignal = signals.length > 1
          ? AbortSignal.any(signals)
          : signals[0]

        const res = await fetch(`http://${formatUrlAuthority(targetHost)}${targetPath}${search}`, {
          method: req.method,
          headers,
          body: scannedBuffer ?? forwardBody,
          redirect: 'manual',
          decompress: false,
          signal: fetchSignal,
        })
        if (pool)
          markSuccess(pool, upstream)
        const forwarded = forwardFetchResponse(res)
        const transformed = await applyImgxTransform(req, pathname, search, route.imgx, forwarded, verbose)
        return pool ? trackStreamingActiveConn(transformed, releaseActiveConn) : transformed
      }
      catch (fetchErr) {
        releaseActiveConn()
        debugLog('request', `Proxy error for ${hostname}: ${fetchErr}`, verbose)
        const abortedByClient = Boolean(req.signal?.aborted)
        if (pool && !abortedByClient)
          markFailure(pool, upstream)
        if (fetchErr instanceof DOMException && fetchErr.name === 'TimeoutError')
          return new Response('Gateway Timeout', { status: 504 })
        return new Response(verbose ? `Proxy Error: ${fetchErr}` : 'Bad Gateway', { status: 502 })
      }
    }
    releaseActiveConn()
    debugLog('request', `Proxy error for ${hostname}: ${err}`, verbose)
    const abortedByClient = Boolean(req.signal?.aborted)
    if (pool && !abortedByClient) {
      markFailure(pool, upstream)
      // One-shot failover to another healthy backend for idempotent requests.
      if (allowFailover && isIdempotentHttpMethod(req.method) && !forwardBody) {
        const alt = selectAlternateUpstream(pool, upstream.url)
        if (alt)
          return dispatchHttpUpstream(ctx, alt, false)
      }
    }
    return new Response(verbose ? `Proxy Error: ${err}` : 'Bad Gateway', { status: 502 })
  }
}

export function createProxyFetchHandler(getRoute: GetRoute, verbose?: boolean, onNoRoute?: OnNoRoute, handlerOptions?: ProxyFetchHandlerOptions): ProxyFetchHandler {
  const extraStripHeaders = (handlerOptions?.stripHeaders ?? [])
    .map(h => h.trim().toLowerCase())
    .filter(Boolean)

  const inner = async (req: Request, server?: ProxyServer): Promise<Response | undefined> => {
    const { pathname, search } = splitPathQuery(req.url)
    const canonicalPathname = canonicalizeRoutePath(pathname)
    const hostname = extractHostname(req)
    const forwardedHost = extractForwardedHost(req, hostname)

    let route = getRoute(hostname, pathname)
    if (!route && onNoRoute) {
      const outcome = await onNoRoute(hostname, pathname, req)
      if (outcome instanceof Response)
        return outcome
      if (outcome && outcome.retry)
        route = getRoute(hostname, pathname)
    }
    if (!route) {
      debugLog('request', `No route found for host: ${hostname}`, verbose)
      return new Response(`No proxy configured for ${hostname}`, { status: 404 })
    }

    // HTTP Basic auth gate — enforced before any transport so static, WebSocket,
    // and proxied responses are all protected. ACME challenges are exempt.
    if (route.auth) {
      const challenge = await enforceBasicAuthAsync(req, canonicalPathname, route.auth)
      if (challenge) {
        debugLog('request', `401 challenge for ${hostname}${pathname}`, verbose)
        return challenge
      }
    }

    // Redirect route: answer with a `Location` instead of touching an upstream
    // or disk. Enforced after the auth gate but before every transport.
    if (route.redirect) {
      const redirPath = route.stripBasePathPrefix ? forwardablePath(pathname, route.basePath) : pathname
      const location = buildRedirectLocation(route.redirect, redirPath, search)
      debugLog('request', `${route.redirect.status} redirect ${hostname}${pathname} → ${location}`, verbose)
      return new Response(null, { status: route.redirect.status, headers: { location } })
    }

    // Static file serving short-circuits everything else.
    if (route.static) {
      const strip = route.stripBasePathPrefix ?? true
      const staticPath = strip ? forwardablePath(pathname, route.basePath) : pathname
      const staticRes = await serveStaticFile(staticPath, route.static, {
        mountPath: strip ? route.basePath : undefined,
        search,
        req,
      })
      return applyImgxTransform(req, pathname, search, route.imgx, staticRes, verbose)
    }

    // Strip `.html` and 301 to the clean URL for GET/HEAD before picking an upstream
    // (so 301s never mutate LB state or fail 502). Collapse leading `/\` to prevent
    // open redirects (`/\evil.com/x.html`) and percent-encode segments safely.
    if (route.cleanUrls && (req.method === 'GET' || req.method === 'HEAD') && /\.html$/i.test(pathname)) {
      const cleanPath = pathname.replace(/^[\/\\]+/, '/').replace(/\.html$/i, '') || '/'
      const encodedClean = cleanPath.split('/').map((seg) => {
        try {
          return encodeURIComponent(decodeURIComponent(seg))
        }
        catch {
          return encodeURIComponent(seg)
        }
      }).join('/')
      return new Response(null, {
        status: 301,
        headers: { Location: `${encodedClean}${search}` },
      })
    }

    // Deferred until we actually proxy or upgrade — skips requestIP + regex on 404/static/redirect/401.
    const peer = peerAddress(req, server)
    const namedClient = route.trustedProxies && trustedClientAddress(req.headers, peer, route.trustedProxies)
    const clientIp = namedClient ?? peer ?? UNKNOWN_PEER
    const forwardedProto: 'http' | 'https' = req.url.startsWith('http://') ? 'http' : 'https'
    const authStripHeaders = route.auth ? [...extraStripHeaders, 'authorization'] : extraStripHeaders
    // A client address nobody vouches for must not reach the upstream either.
    const stripForRoute = route.trustedProxies && !namedClient
      ? [...authStripHeaders, route.trustedProxies.header]
      : authStripHeaders
    const stripSet = stripForRoute.length > 0 ? new Set(stripForRoute) : null

    // WebSocket upgrade: require GET + Upgrade: websocket (and Connection: upgrade if Connection is present).
    const connHeader = req.headers.get('connection')
    const isWsUpgrade = req.method === 'GET'
      && req.headers.get('upgrade')?.toLowerCase() === 'websocket'
      && (!connHeader || connectionOptions(connHeader).includes('upgrade'))

    if (isWsUpgrade) {
      const wsUpstream = pickUpstream(route)
      if (!server || !wsUpstream)
        return new Response('WebSocket upgrade not supported here', { status: 400 })

      const { targetHost, targetPath, rewritten } = resolveTarget(pathname, route, wsUpstream, verbose)
      const targetUrl = `ws://${formatUrlAuthority(targetHost)}${targetPath}${search}`

      const rawProtoHeader = req.headers.get('sec-websocket-protocol') ?? ''
      const protocols = rawProtoHeader
        .split(',')
        .map(p => p.trim())
        .filter(p => /^[!#$%&\x27*+.^_\x60|~0-9A-Za-z-]+$/.test(p))

      const connScoped = connHeader ? new Set(connectionOptions(connHeader)) : null
      const forwardHeaders: Record<string, string> = {}
      for (const [k, v] of req.headers) {
        const lower = k.toLowerCase()
        if (
          !HOP_BY_HOP.has(lower)
          && !connScoped?.has(lower)
          && lower !== 'host'
          && lower !== 'sec-websocket-protocol'
          && !stripSet?.has(lower)
        ) {
          forwardHeaders[k] = v
        }
      }
      forwardHeaders.host = targetHost
      forwardHeaders['x-forwarded-for'] = clientIp
      forwardHeaders['x-real-ip'] = clientIp
      forwardHeaders['x-forwarded-proto'] = forwardedProto
      forwardHeaders['x-forwarded-host'] = forwardedHost
      if (route.changeOrigin)
        forwardHeaders.origin = `http://${formatUrlAuthority(targetHost)}`

      const data: WsData = {
        targetUrl,
        forwardHeaders,
        protocols: protocols.length > 0 ? protocols : undefined,
        pool: rewritten ? undefined : route.upstreamPool,
        upstreamState: rewritten ? undefined : wsUpstream,
      }
      const upgradeHeaders = protocols.length > 0
        ? { 'sec-websocket-protocol': protocols[0]! }
        : undefined
      const ok = server.upgrade(req, upgradeHeaders ? { data, headers: upgradeHeaders } : { data })
      if (ok) {
        debugLog('ws', `upgraded ${hostname}${targetPath} → ${targetUrl}`, verbose)
        return undefined
      }
      return new Response('WebSocket upgrade failed', { status: 400 })
    }

    const initialUpstream = pickUpstream(route)
    if (!initialUpstream)
      return new Response(`No upstream configured for ${hostname}`, { status: 502 })

    const hasBody = req.body != null && req.method !== 'GET' && req.method !== 'HEAD'
    // Never forward a body on GET/HEAD (prevents unscanned GET-with-body bypass).
    let forwardBody: ReadableStream<Uint8Array> | null = hasBody ? req.body : null
    let scannedBuffer: Uint8Array | undefined
    if (route.scan && hasBody) {
      const scanOutcome = await scanRequestBody(req, route.scan, verbose)
      if (scanOutcome.action === 'reject')
        return scanOutcome.response
      forwardBody = scanOutcome.body
      scannedBuffer = scanOutcome.buffered
    }

    const forwardReqHeaders = headersWithoutProxySecrets(req.headers, stripForRoute)

    return dispatchHttpUpstream({
      req,
      route,
      pathname,
      search,
      hostname,
      forwardedHost,
      forwardedProto,
      clientIp,
      forwardReqHeaders,
      forwardBody,
      scannedBuffer,
      verbose,
    }, initialUpstream, true)
  }

  // A reverse proxy must never drop a connection on an unexpected throw: an
  // async fetch handler that *rejects* makes Bun close the socket with no
  // response (the client sees an empty reply) and log a stack trace per hit.
  // Wrap the whole pipeline so a routing bug, a malformed request, or a static
  // helper that throws always degrades to a 502 instead of a dropped connection.
  return async (req: Request, server?: ProxyServer): Promise<Response | undefined> => {
    try {
      const response = await inner(req, server)
      return response ? compressResponseForClient(req, response) : response
    }
    catch (err) {
      debugLog('request', `Unhandled proxy handler error: ${err}`, verbose)
      return new Response('Bad Gateway', { status: 502 })
    }
  }
}

/**
 * Build the `websocket` handler block for Bun.serve. It opens an upstream
 * `WebSocket` per client socket, buffers client→upstream frames until the
 * upstream connection is open, and pipes messages, closes and errors in both
 * directions with a clean teardown.
 */
export function createProxyWebSocketHandler(verbose?: boolean) {
  const state = new WeakMap<ServerWebSocket<WsData>, WsState>()
  const maxPendingBytes = wsPendingCapBytes()

  const releaseWsState = (st: WsState): void => {
    if (st.connectTimer) {
      clearTimeout(st.connectTimer)
      st.connectTimer = null
    }
    if (!st.released && st.pool && st.upstreamState) {
      st.released = true
      st.upstreamState.activeConnections = Math.max(0, st.upstreamState.activeConnections - 1)
    }
  }

  return {
    open(ws: ServerWebSocket<WsData>): void {
      const { targetUrl, forwardHeaders, protocols, pool, upstreamState } = ws.data
      let upstream: WebSocket
      try {
        type BunWebSocketCtor = new (_url: string | URL, _options?: { headers?: Record<string, string>, protocols?: string[] }) => WebSocket
        const wsOpts: { headers: Record<string, string>, protocols?: string[] } = { headers: forwardHeaders }
        if (protocols && protocols.length > 0)
          wsOpts.protocols = protocols
        upstream = new (WebSocket as unknown as BunWebSocketCtor)(targetUrl, wsOpts)
      }
      catch (err) {
        debugLog('ws', `failed to open upstream ${targetUrl}: ${err}`, verbose)
        if (pool && upstreamState)
          markFailure(pool, upstreamState)
        safeCloseClientWs(ws, 1011, 'upstream connect failed')
        return
      }
      upstream.binaryType = 'arraybuffer'
      if (pool && upstreamState)
        upstreamState.activeConnections++

      const st: WsState = {
        upstream,
        upstreamOpen: false,
        pending: [],
        pendingBytes: 0,
        connectTimer: null,
        pool,
        upstreamState,
        released: false,
      }
      st.connectTimer = setTimeout(() => {
        st.connectTimer = null
        if (!st.upstreamOpen) {
          debugLog('ws', `upstream connect timed out for ${targetUrl}`, verbose)
          if (st.pool && st.upstreamState)
            markFailure(st.pool, st.upstreamState)
          releaseWsState(st)
          state.delete(ws)
          safeCloseClientWs(ws, 1011, 'upstream connect timeout')
          safeCloseUpstreamWs(upstream, 1011, 'connect timeout')
        }
      }, WS_CONNECT_TIMEOUT_MS)
      st.connectTimer.unref?.()
      state.set(ws, st)

      upstream.addEventListener('open', () => {
        if (st.connectTimer) {
          clearTimeout(st.connectTimer)
          st.connectTimer = null
        }
        st.upstreamOpen = true
        if (st.pool && st.upstreamState)
          markSuccess(st.pool, st.upstreamState)
        for (const frame of st.pending) {
          if (upstream.readyState !== WebSocket.OPEN)
            break
          try {
            upstream.send(frame)
          }
          catch {
            break
          }
        }
        st.pending = []
        st.pendingBytes = 0
      })
      upstream.addEventListener('message', (ev: MessageEvent) => {
        try {
          const data = ev.data as string | ArrayBuffer
          const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
          const buffered = typeof ws.getBufferedAmount === 'function' ? ws.getBufferedAmount() : 0
          if (buffered + size > maxPendingBytes) {
            debugLog('ws', `client send buffer would exceed ${maxPendingBytes}B; closing socket`, verbose)
            releaseWsState(st)
            state.delete(ws)
            safeCloseClientWs(ws, 1009, 'backpressure limit')
            safeCloseUpstreamWs(upstream, 1011, 'client backpressure overflow')
            return
          }
          ws.send(data)
        }
        catch { /* client socket already closing */ }
      })
      upstream.addEventListener('close', (ev: CloseEvent) => {
        releaseWsState(st)
        state.delete(ws)
        safeCloseClientWs(ws, ev.code, ev.reason)
      })
      upstream.addEventListener('error', () => {
        debugLog('ws', `upstream error for ${targetUrl}`, verbose)
        // Skip markFailure if client already closed the socket (st.released === true).
        if (!st.released && !st.upstreamOpen && st.pool && st.upstreamState)
          markFailure(st.pool, st.upstreamState)
        releaseWsState(st)
        state.delete(ws)
        safeCloseClientWs(ws, 1011, 'upstream error')
      })
    },

    message(ws: ServerWebSocket<WsData>, message: string | Buffer): void {
      const st = state.get(ws)
      if (!st)
        return
      const frame = typeof message === 'string' ? message : new Uint8Array(message)
      const size = typeof frame === 'string' ? Buffer.byteLength(frame) : frame.byteLength
      if (st.upstreamOpen) {
        if (st.upstream.readyState === WebSocket.OPEN) {
          if (st.upstream.bufferedAmount + size > maxPendingBytes) {
            debugLog('ws', `upstream send buffer would exceed ${maxPendingBytes}B; closing socket`, verbose)
            releaseWsState(st)
            state.delete(ws)
            safeCloseClientWs(ws, 1009, 'backpressure limit')
            safeCloseUpstreamWs(st.upstream, 1011, 'upstream backpressure overflow')
            return
          }
          try {
            st.upstream.send(frame)
          }
          catch {
            releaseWsState(st)
            state.delete(ws)
            safeCloseClientWs(ws, 1011, 'upstream send failed')
          }
        }
        return
      }
      if (st.pendingBytes + size > maxPendingBytes) {
        debugLog('ws', `pending buffer would exceed ${maxPendingBytes}B before upstream open; closing socket`, verbose)
        releaseWsState(st)
        state.delete(ws)
        safeCloseClientWs(ws, 1009, 'buffer limit')
        safeCloseUpstreamWs(st.upstream, 1011, 'client buffer overflow')
        return
      }
      st.pending.push(frame)
      st.pendingBytes += size
    },

    close(ws: ServerWebSocket<WsData>, code: number, reason: string): void {
      const st = state.get(ws)
      if (!st)
        return
      releaseWsState(st)
      state.delete(ws)
      safeCloseUpstreamWs(st.upstream, code, reason)
    },
  }
}
