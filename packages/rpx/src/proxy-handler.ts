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
import type { PathRewrite } from './types'
import { enforceBasicAuth } from './auth'
import { applyImgxTransform } from './imgx'
import { markFailure, markSuccess, selectUpstream } from './load-balancer'
import { connectionOptions, FALLBACK, POOL_BUSY, proxyViaPool, TIMEOUT } from './proxy-pool'
import { buildRedirectLocation } from './redirect'
import { scanRequestBody } from './scan'
import { serveStaticFile } from './static-files'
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
 * The address to forward as `x-forwarded-for`.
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
function peerAddress(req: Request, server?: ProxyServer): string {
  let address: string | undefined
  try {
    address = server?.requestIP?.(req)?.address
  }
  catch {
    return UNKNOWN_PEER
  }
  if (!address)
    return UNKNOWN_PEER
  // The pooled path writes this straight into a serialized HTTP head, so a CR or
  // LF in it would inject headers. A socket address cannot contain one, which is
  // exactly why this check is cheap enough to keep: it costs nothing and it means
  // the raw-string concatenation downstream is safe by construction rather than
  // by assumption about a Bun internal.
  return /^[0-9a-f.:]{1,45}$/i.test(address) ? address : UNKNOWN_PEER
}

/** Data attached to an upgraded client socket so the ws handler can dial upstream. */
interface WsData {
  targetUrl: string
  forwardHeaders: Record<string, string>
}

/** Per-socket state: the upstream client + a buffer for early client frames. */
interface WsState {
  upstream: WebSocket
  upstreamOpen: boolean
  pending: Array<string | ArrayBufferLike | Uint8Array>
  /** Running byte total of {@link pending}, bounded by {@link MAX_WS_PENDING_BYTES}. */
  pendingBytes: number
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
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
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
  headers.delete('proxy-connection')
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
  'image/svg+xml',
]

const MIN_COMPRESSION_BYTES = 1024

/**
 * Whether the client permits gzip. Quality values matter: `gzip;q=0` is an
 * explicit refusal, even though a substring check would mistake it for
 * support. A wildcard applies only when gzip was not named directly.
 */
function acceptsGzip(header: string | null): boolean {
  if (!header)
    return false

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

  if (!vary.split(',').some(value => value.trim().toLowerCase() === 'accept-encoding'))
    headers.set('vary', `${vary}, Accept-Encoding`)
}

/**
 * Compress an upstream text response at the proxy boundary when the app did
 * not. This is deliberately streaming: buffering a large server-rendered page
 * would trade transfer time for a later first byte, while CompressionStream
 * can start sending gzip output as soon as the upstream produces body chunks.
 *
 * Applications that already serve Brotli/gzip pass through untouched. Range
 * responses and `no-transform` opt-outs are also preserved byte-for-byte.
 */
export function compressResponseForClient(request: Request, response: Response): Response {
  if (
    request.method === 'HEAD'
    || response.status === 204
    || response.status === 206
    || response.status === 304
    || !response.body
    || response.headers.has('content-encoding')
    || response.headers.get('cache-control')?.toLowerCase().includes('no-transform')
    || request.headers.has('range')
    || !acceptsGzip(request.headers.get('accept-encoding'))
  )
    return response

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  // Event streams must deliver small frames while the response stays open.
  // CompressionStream buffers them until its block fills or the stream ends,
  // hiding heartbeats and leaving an otherwise healthy connection idle.
  if (contentType.split(';', 1)[0]?.trim() === 'text/event-stream')
    return response
  if (!COMPRESSIBLE_RESPONSE_TYPES.some(type => contentType.startsWith(type)))
    return response

  const declaredLength = response.headers.get('content-length')
  if (declaredLength !== null) {
    const length = Number.parseInt(declaredLength, 10)
    if (Number.isFinite(length) && length < MIN_COMPRESSION_BYTES)
      return response
  }

  const headers = new Headers(response.headers)
  headers.set('content-encoding', 'gzip')
  addVaryAcceptEncoding(headers)

  // These describe the original representation and become invalid after the
  // proxy transforms it. Bun will frame the streaming body for the client.
  headers.delete('content-length')
  headers.delete('content-md5')
  headers.delete('content-digest')
  headers.delete('accept-ranges')
  headers.delete('etag')

  return new Response(response.body.pipeThrough(new CompressionStream('gzip')), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function extractHostname(req: Request): string {
  const hostHeader = req.headers.get('host') || ''
  // Strip port (`stacks.localhost:443` → `stacks.localhost`) without allocating
  // an array (`split`) on every request.
  const colon = hostHeader.indexOf(':')
  return colon === -1 ? hostHeader : hostHeader.slice(0, colon)
}

/**
 * Strip the route's mount prefix (`basePath`) from a request pathname so a
 * target mounted under `/docs` sees `/` for `/docs` and `/guide` for
 * `/docs/guide`. A `/` (or empty) base strips nothing. The result always keeps
 * a leading `/`.
 */
export function stripBasePath(pathname: string, basePath?: string): string {
  if (!basePath || basePath === '/')
    return pathname
  if (pathname === basePath)
    return '/'
  if (pathname.startsWith(`${basePath}/`)) {
    const rest = pathname.slice(basePath.length)
    return rest === '' ? '/' : rest
  }
  return pathname
}

/**
 * Select the upstream for this request from the route's load-balancer pool,
 * when it has one. Returns `undefined` for a static/redirect route (no pool,
 * no `sourceHost`) or when an N>1 pool has no healthy upstream left — the
 * caller treats that as a 502. A route with no pool falls back to the plain
 * `sourceHost` string (pre-load-balancer behavior), reported here as a
 * synthetic state with no health tracking.
 */
function pickUpstream(route: ProxyRoute): UpstreamState | undefined {
  if (route.upstreamPool)
    return selectUpstream(route.upstreamPool)
  if (route.sourceHost)
    return { url: route.sourceHost, weight: 1, healthy: true, activeConnections: 0, consecutiveFailures: 0, consecutiveSuccesses: 0 }
  return undefined
}

/**
 * Resolve the upstream target (`host` + `path`) for a request against a route,
 * applying any matching path rewrite. Takes the already-extracted `pathname` so
 * the hot path never re-parses the request URL. `upstream` is the pool
 * selection already made for this request (see {@link pickUpstream}).
 */
function resolveTarget(pathname: string, route: ProxyRoute, upstream: UpstreamState | undefined, verbose?: boolean): { targetHost: string, targetPath: string } {
  let targetHost = upstream?.url ?? route.sourceHost ?? ''
  // Proxy backends preserve their mount prefix by default (most apps own their
  // `/api` namespace), opting in to stripping via `stripBasePathPrefix`.
  // Explicit `pathRewrites` still apply on top of this.
  const stripBase = route.stripBasePathPrefix ?? false
  let targetPath = stripBase ? stripBasePath(pathname, route.basePath) : pathname

  const rewriteMatch = resolvePathRewrite(targetPath, route.pathRewrites)
  if (rewriteMatch) {
    targetHost = rewriteMatch.targetHost
    targetPath = rewriteMatch.targetPath
    debugLog('request', `Path rewrite: ${pathname} → ${targetHost}${targetPath}`, verbose)
  }

  return { targetHost, targetPath }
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
export function createProxyFetchHandler(getRoute: GetRoute, verbose?: boolean, onNoRoute?: OnNoRoute): ProxyFetchHandler {
  const inner = async (req: Request, server?: ProxyServer): Promise<Response | undefined> => {
    const { pathname, search } = splitPathQuery(req.url)
    const hostname = extractHostname(req)
    // Resolved once, here: the socket may be gone by the time a fallback or
    // retry runs, and every forwarding path below must agree on one value.
    const clientIp = peerAddress(req, server)

    let route = getRoute(hostname, pathname)
    if (!route && onNoRoute) {
      // No live route — give the daemon a chance to boot an on-demand site. It
      // either serves a splash/error page directly, or signals `retry` once the
      // freshly-published route is in the table so we proxy this same request.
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
      const challenge = enforceBasicAuth(req, pathname, route.auth)
      if (challenge) {
        debugLog('request', `401 challenge for ${hostname}${pathname}`, verbose)
        return challenge
      }
    }

    // Redirect route: answer with a `Location` instead of touching an upstream
    // or disk. Enforced after the auth gate but before every transport.
    if (route.redirect) {
      const location = buildRedirectLocation(route.redirect, pathname, search)
      debugLog('request', `${route.redirect.status} redirect ${hostname}${pathname} → ${location}`, verbose)
      return new Response(null, { status: route.redirect.status, headers: { location } })
    }

    // Static file serving short-circuits everything else. Strip the route's
    // mount prefix (default for static) so a dir mounted at `/docs` serves its
    // own root for `/docs`.
    //
    // The stripped prefix and the query string are handed along, because a
    // clean-URL redirect has to name a URL the client can come back to: built
    // from the stripped path alone it pointed outside the mount entirely.
    if (route.static) {
      const strip = route.stripBasePathPrefix ?? true
      const staticPath = strip ? stripBasePath(pathname, route.basePath) : pathname
      const staticRes = await serveStaticFile(staticPath, route.static, {
        mountPath: strip ? route.basePath : undefined,
        search,
        req,
      })
      return applyImgxTransform(req, pathname, search, route.imgx, staticRes, verbose)
    }

    // WebSocket upgrade: hand the socket to Bun and dial the upstream on open.
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const wsUpstream = pickUpstream(route)
      if (!server || !wsUpstream)
        return new Response('WebSocket upgrade not supported here', { status: 400 })

      const { targetHost, targetPath } = resolveTarget(pathname, route, wsUpstream, verbose)
      const targetUrl = `ws://${targetHost}${targetPath}${search}`

      const forwardHeaders: Record<string, string> = {}
      for (const [k, v] of req.headers) {
        if (!HOP_BY_HOP.has(k.toLowerCase()) && k.toLowerCase() !== 'host')
          forwardHeaders[k] = v
      }
      forwardHeaders.host = targetHost
      forwardHeaders['x-forwarded-for'] = clientIp
      forwardHeaders['x-real-ip'] = clientIp
      forwardHeaders['x-forwarded-proto'] = 'https'
      forwardHeaders['x-forwarded-host'] = hostname

      const data: WsData = { targetUrl, forwardHeaders }
      const ok = server.upgrade(req, { data })
      if (ok) {
        debugLog('ws', `upgraded ${hostname}${targetPath} → ${targetUrl}`, verbose)
        return undefined
      }
      return new Response('WebSocket upgrade failed', { status: 400 })
    }

    const upstream = pickUpstream(route)
    if (!upstream) {
      // Either no upstream configured at all, or (N>1 pool) every upstream is
      // currently unhealthy — same 502 status as the pre-load-balancer
      // "no upstream configured" case for a static/redirect-less route.
      return new Response(`No upstream configured for ${hostname}`, { status: 502 })
    }

    // Strip `.html` and 301 to the clean URL when enabled — before any upstream
    // work, since the redirect doesn't depend on the origin response. `pathname`
    // still carries the mount prefix on this path (proxy routes don't strip by
    // default), but the query string lives in `search` and would be dropped.
    if (route.cleanUrls && pathname.endsWith('.html')) {
      const cleanPath = pathname.replace(/\.html$/, '')
      return new Response(null, {
        status: 301,
        headers: { Location: `${cleanPath}${search}` },
      })
    }

    const { targetHost, targetPath } = resolveTarget(pathname, route, upstream, verbose)
    const originOverride = route.changeOrigin ? `http://${targetHost}` : undefined

    // Forward through the pooled raw-socket transport: a reused keepalive pool
    // per upstream (like nginx's `keepalive`) that stays flat under load, where
    // fetch()'s connection churn exhausts ephemeral ports and collapses (~15x).
    // Forwarded headers (host, x-forwarded-*, origin) are serialized inline with
    // the passthrough headers — no intermediate Headers copy on the hot path. The
    // pool declines what it doesn't handle (streaming uploads, Expect, upgrades)
    // via FALLBACK, and bodyless requests can retry through fetch() as a backstop.
    const hasBody = req.body != null && req.method !== 'GET' && req.method !== 'HEAD'

    // Per-route request body malware scanning (Guardian P8.20): inspect before
    // any bytes reach the upstream, returning 403/413/503 on rejection or
    // forwarding the exact unmodified body bytes on a clean verdict.
    let forwardBody: ReadableStream<Uint8Array> | null = req.body
    let scannedBuffer: Uint8Array | undefined
    if (route.scan && hasBody) {
      const scanOutcome = await scanRequestBody(req, route.scan, verbose)
      if (scanOutcome.action === 'reject')
        return scanOutcome.response
      forwardBody = scanOutcome.body
      scannedBuffer = scanOutcome.buffered
    }

    const pool = route.upstreamPool
    if (pool)
      upstream.activeConnections++
    try {
      const res = await proxyViaPool({
        hostPort: targetHost,
        method: req.method,
        path: `${targetPath}${search}`,
        reqHeaders: req.headers,
        forwardedHost: hostname,
        clientIp,
        originOverride,
        body: forwardBody,
        signal: req.signal,
      })
      if (pool)
        markSuccess(pool, upstream)
      return await applyImgxTransform(req, pathname, search, route.imgx, res, verbose)
    }
    catch (err) {
      // Upstream stalled past the configured timeout → 504 (no fetch retry — it
      // would just stall again).
      if (err === TIMEOUT) {
        debugLog('request', `Upstream timeout for ${hostname}`, verbose)
        if (pool)
          markFailure(pool, upstream)
        return new Response('Gateway Timeout', { status: 504 })
      }
      // Pool saturated: every connection to this upstream is busy and the wait
      // for a free slot timed out. Fail fast and loud (503) instead of parking
      // the request forever — a parked request with no response is what made the
      // listener appear "wedged" in production. Saturation isn't a liveness
      // failure, so it does not count against the upstream's passive health.
      if (err === POOL_BUSY) {
        debugLog('request', `Upstream pool saturated for ${hostname}`, verbose)
        return new Response('Service Unavailable', { status: 503, headers: { 'retry-after': '1' } })
      }
      if (err === FALLBACK || !hasBody) {
        try {
          const headers = new Headers(req.headers)
          headers.set('host', targetHost)
          headers.set('x-forwarded-for', clientIp)
          headers.set('x-real-ip', clientIp)
          headers.set('x-forwarded-proto', 'https')
          headers.set('x-forwarded-host', hostname)
          if (originOverride !== undefined)
            headers.set('origin', originOverride)
          const res = await fetch(`http://${targetHost}${targetPath}${search}`, {
            method: req.method,
            headers,
            body: scannedBuffer ?? forwardBody,
            redirect: 'manual',
            // Forward the encoded wire body with its Content-Encoding header.
            // Bun otherwise decodes it here and the client tries to decode it again.
            decompress: false,
          })
          if (pool)
            markSuccess(pool, upstream)
          return await applyImgxTransform(req, pathname, search, route.imgx, forwardFetchResponse(res), verbose)
        }
        catch (fetchErr) {
          debugLog('request', `Proxy error for ${hostname}: ${fetchErr}`, verbose)
          if (pool)
            markFailure(pool, upstream)
          return new Response(`Proxy Error: ${fetchErr}`, { status: 502 })
        }
      }
      debugLog('request', `Proxy error for ${hostname}: ${err}`, verbose)
      if (pool)
        markFailure(pool, upstream)
      return new Response(`Proxy Error: ${err}`, { status: 502 })
    }
    finally {
      if (pool)
        upstream.activeConnections--
    }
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

  return {
    open(ws: ServerWebSocket<WsData>): void {
      const { targetUrl, forwardHeaders } = ws.data
      let upstream: WebSocket
      try {
        // Bun's WebSocket accepts a `headers` option (control-channel auth etc.)
        // that the DOM lib's constructor type doesn't model — describe that
        // extended constructor precisely instead of falling back to `any`.
        type BunWebSocketCtor = new (_url: string | URL, _options?: { headers?: Record<string, string> }) => WebSocket
        upstream = new (WebSocket as unknown as BunWebSocketCtor)(targetUrl, { headers: forwardHeaders })
      }
      catch (err) {
        debugLog('ws', `failed to open upstream ${targetUrl}: ${err}`, verbose)
        ws.close(1011, 'upstream connect failed')
        return
      }
      upstream.binaryType = 'arraybuffer'
      const st: WsState = { upstream, upstreamOpen: false, pending: [], pendingBytes: 0 }
      state.set(ws, st)

      upstream.addEventListener('open', () => {
        st.upstreamOpen = true
        for (const frame of st.pending)
          upstream.send(frame)
        st.pending = []
        st.pendingBytes = 0
      })
      upstream.addEventListener('message', (ev: MessageEvent) => {
        // Forward both binary (ArrayBuffer) and text frames to the client.
        // `binaryType` is 'arraybuffer', so `ev.data` is `string | ArrayBuffer`.
        ws.send(ev.data as string | ArrayBuffer)
      })
      upstream.addEventListener('close', (ev: CloseEvent) => {
        try { ws.close(ev.code || 1000, ev.reason || '') }
        catch { /* already closing */ }
      })
      upstream.addEventListener('error', () => {
        debugLog('ws', `upstream error for ${targetUrl}`, verbose)
        try { ws.close(1011, 'upstream error') }
        catch { /* already closing */ }
      })
    },

    message(ws: ServerWebSocket<WsData>, message: string | Buffer): void {
      const st = state.get(ws)
      if (!st)
        return
      const frame = typeof message === 'string' ? message : new Uint8Array(message)
      if (st.upstreamOpen) {
        st.upstream.send(frame)
        return
      }
      // Upstream not open yet — buffer, but bound the buffer: a fast client (or an
      // upstream that never opens) must not grow `pending` until the gateway OOMs.
      const size = typeof frame === 'string' ? Buffer.byteLength(frame) : frame.byteLength
      if (st.pendingBytes + size > maxPendingBytes) {
        debugLog('ws', `pending buffer would exceed ${maxPendingBytes}B before upstream open; closing socket`, verbose)
        try { ws.close(1009, 'buffer limit') }
        catch { /* already closing */ }
        try { st.upstream.close(1011, 'client buffer overflow') }
        catch { /* already closing */ }
        state.delete(ws)
        return
      }
      st.pending.push(frame)
      st.pendingBytes += size
    },

    close(ws: ServerWebSocket<WsData>, code: number, reason: string): void {
      const st = state.get(ws)
      if (!st)
        return
      state.delete(ws)
      try { st.upstream.close(code || 1000, reason || '') }
      catch { /* already closed */ }
    },
  }
}
