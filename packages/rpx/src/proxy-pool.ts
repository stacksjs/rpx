/**
 * Pooled raw-socket HTTP/1.1 client for the proxy hot path.
 *
 * `fetch()` is convenient but churns upstream connections under load: even with
 * a concurrency cap, Bun's fetch opens and closes connections far faster than the
 * OS recycles ephemeral ports, they pile into TIME_WAIT, and throughput collapses
 * by ~15x (verified: ~11k TIME_WAIT sockets, 45% errors at c=400). nginx avoids
 * this with a small, *reused* keepalive pool. This module gives rpx the same
 * model: persistent upstream sockets per `host:port`, reused across requests, so
 * the proxy stays flat under load instead of falling over.
 *
 * It is deliberately scoped to the common case (plain-HTTP upstream, ordinary
 * request/response). Anything unusual — streaming/large request uploads, `Expect`,
 * protocol upgrades — throws {@link FALLBACK} so the caller can defer to the
 * proven `fetch()` path. Correctness first; the fast path is the optimization.
 */
// `connect` is a Bun runtime builtin. A static value-import (`from 'bun'`) trips
// the declaration/bundle step at publish time ("Browser build cannot import Bun
// builtin: 'bun'"), so reach it through the `Bun` global instead — identical at
// runtime (rpx only ever runs under Bun), but invisible to the bundler.
const { connect } = Bun

/** Sentinel thrown when the pooled path declines a request; caller uses fetch(). */
export const FALLBACK: unique symbol = Symbol('rpx.pool.fallback')

/** Marker for "a socket closed before/at the start of the response" — retryable. */
const STALE = Symbol('rpx.pool.stale')
/**
 * Max transparent retries when a checked-out connection goes STALE (closed
 * before any response byte). Bounds the loop so a flapping/dead upstream fails
 * fast rather than spinning, while absorbing the routine connection churn a busy
 * upstream produces under concurrent bursts.
 */
const MAX_STALE_RETRIES = 4

/**
 * RFC 7231 idempotent methods. A STALE close (socket died before any response
 * byte) on a *freshly dialed* connection is always safe to retry — nothing was
 * processed. On a *reused* keepalive connection, though, a non-idempotent method
 * (POST/PATCH) might have been fully received and processed before the close, so
 * retrying could duplicate the side effect (double charge, double submit). We
 * therefore retry non-idempotent methods only on a fresh dial.
 */
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS', 'TRACE'])
function isIdempotent(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase())
}

/** Thrown when the upstream stalls past the configured timeout; caller maps to 504. */
export const TIMEOUT: unique symbol = Symbol('rpx.pool.timeout')

/**
 * Thrown when every connection to an upstream is busy and the wait for a free
 * slot exceeded {@link queueWaitMs}, or the waiter queue is already at its cap.
 * The caller maps it to a 503. This is the backstop that keeps a saturated or
 * stalled upstream from making the *listener* appear wedged: instead of parking
 * a request forever with no response (the production incident), rpx fails it
 * fast and loud so the listener keeps answering every other request.
 */
export const POOL_BUSY: unique symbol = Symbol('rpx.pool.busy')

/**
 * Max time (ms) a request waits for a free connection slot when an upstream is
 * at its connection cap, from `RPX_QUEUE_WAIT_MS` (default 30s). On expiry the
 * request gets a 503 rather than hanging indefinitely. This bound is what makes
 * a leaked/stalled slot a localized 503 instead of a global wedge.
 */
function queueWaitMs(): number {
  const v = Number.parseInt(process.env.RPX_QUEUE_WAIT_MS ?? '', 10)
  return Number.isFinite(v) && v > 0 ? v : 30_000
}

/**
 * Hard ceiling on queued waiters per upstream, from `RPX_MAX_QUEUED` (default
 * `maxTotal * 8`). Beyond this, requests are rejected with 503 immediately
 * rather than appended — so a flood (or a fully wedged upstream) can't grow the
 * waiter array without bound and exhaust memory on top of the saturation.
 */
function maxQueued(maxTotal: number): number {
  const v = Number.parseInt(process.env.RPX_MAX_QUEUED ?? '', 10)
  return Number.isFinite(v) && v > 0 ? v : maxTotal * 8
}

/**
 * Reclaim a *checked-out* connection that has seen no I/O (no upstream bytes AND
 * no reader progress) for this many ms, from `RPX_CHECKOUT_IDLE_MS`. `0` (the
 * default) disables it — like the upstream timeout, an always-on idle bound would
 * sever a legitimately-quiet long-lived stream (SSE/long-poll). When set, it is a
 * backstop against a leaked slot if a client vanishes and Bun never cancels the
 * response stream: the periodic sweeper signals the stuck socket closed (via the
 * normal timeout path, so the stream still owns the single pool teardown).
 */
function checkoutIdleMs(): number {
  const v = Number.parseInt(process.env.RPX_CHECKOUT_IDLE_MS ?? '', 10)
  return Number.isFinite(v) && v > 0 ? v : 0
}

/**
 * Upstream inactivity timeout in seconds, from `RPX_UPSTREAM_TIMEOUT`. `0`
 * (the default) disables it — rpx commonly fronts dev servers doing SSE/HMR/
 * long-poll, where an inactivity timeout would sever legitimately-quiet streams.
 * Set a value (e.g. `RPX_UPSTREAM_TIMEOUT=60`) in production to bound hung
 * upstreams.
 *
 * It bounds how long *one request* goes without hearing from the upstream: the
 * clock starts when the request is written and restarts on every upstream byte,
 * so it caps the wait for the response headers and any silent gap in the body,
 * and a streaming response that emits data periodically never trips it. Time
 * spent waiting on a slow *client* does not count, and it stops when the
 * connection is released. See {@link Conn.armUpstreamTimer}: Bun's
 * `socket.timeout()` is a deadline from when it is set rather than an
 * inactivity timer, so it must not be used for this (stacksjs/rpx#2277).
 */
function upstreamTimeoutSeconds(): number {
  const v = Number.parseInt(process.env.RPX_UPSTREAM_TIMEOUT ?? '', 10)
  return Number.isFinite(v) && v > 0 ? v : 0
}

/** Largest request body we will buffer in-memory to keep a request retry-safe. */
const MAX_BUFFERED_BODY = 1024 * 1024 // 1 MB

/**
 * Max open connections per upstream, from `RPX_MAX_UPSTREAM_CONNS` (default 256).
 * Requests beyond this queue for a free connection rather than opening more — the
 * ceiling that keeps a flood from churning sockets into TIME_WAIT. Raise it for
 * higher peak parallelism, lower it to cap upstream load.
 */
function maxTotalConns(): number {
  const v = Number.parseInt(process.env.RPX_MAX_UPSTREAM_CONNS ?? '', 10)
  return Number.isFinite(v) && v > 0 ? v : 256
}

/** How long an idle pooled connection is kept before it is closed (nginx's keepalive_timeout). */
const IDLE_TIMEOUT_MS = 30_000

/** Initial per-connection read buffer; grows on demand for larger header blocks. */
const INITIAL_BUF = 16384

/**
 * Hard cap on the response header block. A buggy or malicious upstream that
 * streams bytes without ever sending the terminating `\r\n\r\n` would otherwise
 * grow the per-connection buffer unbounded (doubling on each read) until the
 * proxy OOMs. If the header end isn't found within this many bytes, the
 * connection is torn down and the request fails with 502. 256 KB is far above
 * any legitimate header block.
 */
const MAX_HEADER_BYTES = 256 * 1024

/**
 * Backpressure water-marks for a streaming response body. When un-drained body
 * bytes (a slow downstream client) back up past the high-water mark, the upstream
 * socket is `pause()`d; it is `resume()`d once the reader drains below the
 * low-water mark. Without this a fast upstream + slow client buffers the *entire*
 * body in memory (the 1 MB cap above only bounds request *uploads*) → OOM under a
 * handful of concurrent slow readers.
 */
const BODY_HWM = 2 * 1024 * 1024
const BODY_LWM = 512 * 1024

/**
 * Bodies at least this large take the zero-copy fast path: hand the Response a
 * *view* of the read buffer and give the connection a fresh (smaller) buffer,
 * rather than copying the body out. Below it, a plain slice is cheaper than
 * allocating a replacement buffer.
 */
const BODY_HANDOFF_THRESHOLD = 8192
/** Replacement buffer size after a zero-copy hand-off (just needs the next headers). */
const HANDOFF_BUF = 4096

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * Request headers never forwarded verbatim: HTTP/1.1 framing headers (we own the
 * connection lifecycle) plus the `x-forwarded-*`/`x-real-ip` set, which the
 * caller always supplies as overrides — so client-sent copies must not be
 * passed through.
 *
 * For the two address headers this is a security property, not tidiness. rpx
 * terminates TLS and is the first hop, so a client-supplied `x-forwarded-for`
 * is an unauthenticated claim about its own identity. Stripping it and writing
 * the socket's real peer means an upstream doing per-IP rate limiting or geo
 * cannot be lied to by adding a header.
 */
const STRIP_REQUEST = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'expect',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
])

const STRIP_RESPONSE = new Set([
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
])

/** Maximum interim 1xx responses accepted before the final response. */
const MAX_INTERIM_RESPONSES = 8
/** Threshold up to which request head + body are coalesced into one write buffer. */
const COALESCE_REQ_BODY_LIMIT = 16_384
const HEADER_CRLF_OR_NUL = /[\r\n\0]/
// eslint-disable-next-line no-control-regex
const REQUEST_LINE_UNSAFE = /[\s\x00-\x1F\x7F]/
const RFC_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const DEFAULT_CONN_MAX_LIFETIME_MS = 5 * 60 * 1000

/** Client-caused 400 error from the pool (must not penalize upstream health). */
export class PoolBadRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PoolBadRequestError'
  }
}

/** Client-caused 417 Expectation Failed error from the pool. */
export class PoolExpectationFailedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PoolExpectationFailedError'
  }
}

export function isPoolBadRequestError(err: unknown): boolean {
  return err instanceof PoolBadRequestError
}

export function isPoolExpectationFailedError(err: unknown): boolean {
  return err instanceof PoolExpectationFailedError
}

function connMaxLifetimeMs(): number {
  const raw = process.env.RPX_CONN_MAX_LIFETIME_MS
  if (raw === undefined || raw === '')
    return DEFAULT_CONN_MAX_LIFETIME_MS
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_CONN_MAX_LIFETIME_MS
}

function formatHostHeaderValue(hostPort: string): string {
  if (!hostPort.startsWith('[')) {
    const first = hostPort.indexOf(':')
    const last = hostPort.lastIndexOf(':')
    if (first !== -1 && first !== last)
      return `[${hostPort}]`
  }
  return hostPort
}

/** Parse `host:port`, `[::1]:port`, `[::1]`, or `host` into `{ host, port }`. */
function parseHostPort(hostPort: string): { host: string, port: number } {
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']')
    if (end !== -1) {
      const host = hostPort.slice(1, end)
      const rest = hostPort.slice(end + 1)
      const port = rest.startsWith(':') ? Number(rest.slice(1)) : 80
      return { host, port }
    }
  }
  const idx = hostPort.lastIndexOf(':')
  const firstColon = hostPort.indexOf(':')
  // Bare IPv6 without brackets (more than one colon) — default port 80
  if (idx !== -1 && idx !== firstColon)
    return { host: hostPort, port: 80 }
  const host = idx === -1 ? hostPort : hostPort.slice(0, idx)
  const port = idx === -1 ? 80 : Number(hostPort.slice(idx + 1))
  return { host, port }
}

/** Parse the valid, case-insensitive header names nominated by Connection. */
export function connectionOptions(value: string): string[] {
  return value.split(',').map(option => option.trim().toLowerCase()).filter(option => /^[!#$%&'*+.^_`|~\w-]+$/.test(option))
}

/**
 * One pooled upstream socket. A connection serves a single request at a time
 * (HTTP/1.1, no pipelining); it is checked out of the pool for the duration of a
 * request and returned once the response body is fully read.
 */
class Conn {
  socket: import('bun').Socket<undefined> | null = null
  buf: Uint8Array = new Uint8Array(INITIAL_BUF)
  len = 0 // bytes filled
  pos = 0 // bytes consumed by the parser
  closed = false
  /** Pool ownership state — makes pool.release() and pool.destroy() strictly idempotent. */
  pooledState: 'checked-out' | 'idle' | 'destroyed' = 'checked-out'
  /** True until the first request has been written — lets the pool retry stale reuse. */
  fresh = true
  /** Set when the socket's inactivity timeout fired — surfaces as a 504, not a 502. */
  timedOut = false
  /** Monotonic ms when this connection was created (for maxLifetimeMs rotation). */
  readonly createdAt = performance.now()
  /** Jittered monotonic expiry timestamp (0 = no max lifetime). */
  maxLifetimeAt = 0
  /** Monotonic ms when this connection was last returned to the idle set (for sweeping). */
  idleSince = 0
  /** When set, push() routes body bytes here (streaming a content-length body). */
  bodyQueue: Uint8Array[] | null = null
  /** O(1) dequeue cursor into {@link bodyQueue}. */
  bodyQueueHead = 0
  /** Body bytes still expected from the socket while {@link bodyQueue} is active. */
  bodyRemaining = 0
  /** Bytes in {@link bodyQueue} awaiting the downstream reader (for backpressure). */
  queuedBytes = 0
  /** True while a response body is streaming — gates read backpressure so it never
   *  fires during header parsing. */
  streamingBody = false
  /** Whether the upstream socket is currently paused for backpressure. */
  private paused = false
  /** Monotonic ms of the last I/O on this connection while checked out — drives the
   *  checked-out reclaim (a stuck conn whose client vanished sees no I/O). */
  lastActivityAt = 0
  /** Monotonic ms of the last byte from the upstream, or of when rpx last started
   *  waiting on it — drives the per-request `RPX_UPSTREAM_TIMEOUT` bound. */
  private upstreamActivityAt = 0
  /** Pending upstream-inactivity check for the in-flight request, if armed. */
  private upstreamTimer: ReturnType<typeof setTimeout> | null = null
  /** Resolves the in-flight reader when new bytes arrive or the socket closes. */
  private waiter: (() => void) | null = null
  /** Resolves the in-flight writer when the socket's send buffer drains. */
  drainWaiter: (() => void) | null = null

  /** Write `bytes` in full, awaiting `drain` when the send buffer backs up. */
  async writeAll(bytes: Uint8Array): Promise<void> {
    const socket = this.socket
    if (!socket || this.closed)
      throw this.timedOut ? TIMEOUT : STALE
    const first = socket.write(bytes)
    if (first < 0)
      throw this.timedOut ? TIMEOUT : STALE
    let off = first
    while (off < bytes.length) {
      if (this.closed)
        throw this.timedOut ? TIMEOUT : STALE
      // Send buffer full — wait for drain before writing the remainder.
      this.upstreamActivityAt = performance.now()
      await new Promise<void>((resolve) => { this.drainWaiter = resolve })
      if (this.closed || !this.socket)
        throw this.timedOut ? TIMEOUT : STALE
      const wrote = this.socket.write(bytes.subarray(off))
      if (wrote < 0)
        throw this.timedOut ? TIMEOUT : STALE
      off += wrote
    }
  }

  /**
   * Start the upstream inactivity bound for the request about to be written on
   * this connection. Uses monotonic `performance.now()` so NTP clock jumps
   * never stall or prematurely fire the timer.
   */
  armUpstreamTimer(ms: number): void {
    this.clearUpstreamTimer()
    if (ms <= 0)
      return
    this.upstreamActivityAt = performance.now()
    const check = (): void => {
      this.upstreamTimer = null
      if (this.closed)
        return
      const waitingOnUpstream = this.waiter !== null || this.drainWaiter !== null
      const quiet = performance.now() - this.upstreamActivityAt
      if (waitingOnUpstream && quiet >= ms) {
        this.markTimedOut()
        return
      }
      const nextDelay = waitingOnUpstream ? Math.max(1, Math.min(ms, ms - quiet)) : ms
      this.upstreamTimer = setTimeout(check, nextDelay)
      this.upstreamTimer.unref?.()
    }
    this.upstreamTimer = setTimeout(check, ms)
    this.upstreamTimer.unref?.()
  }

  clearUpstreamTimer(): void {
    if (this.upstreamTimer) {
      clearTimeout(this.upstreamTimer)
      this.upstreamTimer = null
    }
  }

  wakeDrain(): void {
    const w = this.drainWaiter
    if (w) {
      this.drainWaiter = null
      w()
    }
  }

  push(chunk: Uint8Array): void {
    if (this.bodyQueue) {
      const n = chunk.length <= this.bodyRemaining ? chunk.length : this.bodyRemaining
      if (n > 0) {
        this.bodyQueue.push(chunk.slice(0, n))
        this.queuedBytes += n
      }
      this.bodyRemaining -= n
      if (n < chunk.length) // bytes past the body (pipelined/over-long) — keep for finish logic
        this.appendToBuf(chunk.subarray(n))
      this.maybePause()
      this.lastActivityAt = this.upstreamActivityAt = performance.now()
      this.wake()
      return
    }
    this.appendToBuf(chunk)
    this.maybePause()
    this.lastActivityAt = this.upstreamActivityAt = performance.now()
    this.wake()
  }

  /** Un-drained body bytes: the queue for fixed-length, the read buffer otherwise. */
  private bufferedBodyBytes(): number {
    return this.bodyQueue ? this.queuedBytes : this.len - this.pos
  }

  /** Pause the upstream socket when a streaming body backs up past the high-water
   *  mark, so a slow client can't force the whole body into memory. No-op until a
   *  body is actually streaming (never throttles header parsing). */
  private maybePause(): void {
    if (this.streamingBody && !this.paused && this.bufferedBodyBytes() > BODY_HWM) {
      this.paused = true
      ;(this.socket as { pause?: () => void } | null)?.pause?.()
    }
  }

  /** Resume the upstream once the reader has drained below the low-water mark.
   *  Also marks reader progress so an actively-consumed stream is never reclaimed. */
  resumeIfDrained(): void {
    this.lastActivityAt = performance.now()
    if (this.paused && this.bufferedBodyBytes() <= BODY_LWM) {
      this.paused = false
      ;(this.socket as { resume?: () => void } | null)?.resume?.()
    }
  }

  /** Clear streaming/backpressure state and force-resume — called before a
   *  connection is returned to the idle pool, so a reused socket is never left
   *  paused (which would silently stall its next request). */
  clearStreaming(): void {
    this.streamingBody = false
    this.bodyQueue = null
    this.bodyQueueHead = 0
    this.queuedBytes = 0
    if (this.paused) {
      this.paused = false
      ;(this.socket as { resume?: () => void } | null)?.resume?.()
    }
  }

  private appendToBuf(chunk: Uint8Array): void {
    // Reclaim already-consumed prefix before growing `buf` — prevents unbounded
    // OOM growth during long chunked or close-delimited streams.
    if (this.pos > 0) {
      if (this.pos === this.len) {
        this.pos = 0
        this.len = 0
      }
      else if (this.len + chunk.length > this.buf.length) {
        this.compact()
      }
    }
    const need = this.len + chunk.length
    if (need > this.buf.length) {
      const grown = new Uint8Array(Math.max(this.buf.length * 2, need))
      grown.set(this.buf.subarray(0, this.len))
      this.buf = grown
    }
    this.buf.set(chunk, this.len)
    this.len = need
  }

  markClosed(): void {
    this.closed = true
    this.clearUpstreamTimer()
    this.wake()
    this.wakeDrain()
  }

  /** The socket's inactivity timeout fired: flag it (→ 504) and tear it down. */
  markTimedOut(): void {
    this.timedOut = true
    this.markClosed()
  }

  private wake(): void {
    const w = this.waiter
    if (w) {
      this.waiter = null
      w()
    }
  }

  waitForData(seen: number): Promise<void> {
    if (this.len > seen || this.closed)
      return Promise.resolve()
    this.upstreamActivityAt = performance.now()
    return new Promise<void>((resolve) => { this.waiter = resolve })
  }

  /** Resolve once the body queue has a chunk to drain or the socket has closed. */
  waitForBody(): Promise<void> {
    if ((this.bodyQueue !== null && this.bodyQueueHead < this.bodyQueue.length) || this.closed)
      return Promise.resolve()
    this.upstreamActivityAt = performance.now()
    return new Promise<void>((resolve) => { this.waiter = resolve })
  }

  /** Drop already-consumed bytes so the buffer doesn't grow unbounded across reuse. */
  compact(): void {
    if (this.pos === 0)
      return
    if (this.pos === this.len) {
      this.pos = 0
      this.len = 0
      return
    }
    this.buf.copyWithin(0, this.pos, this.len)
    this.len -= this.pos
    this.pos = 0
  }

  destroy(): void {
    this.closed = true
    this.clearUpstreamTimer()
    const sock = this.socket as (import('bun').Socket<undefined> & { terminate?: () => void }) | null
    this.socket = null
    if (sock) {
      try {
        if (typeof sock.terminate === 'function')
          sock.terminate()
        else
          sock.end()
      }
      catch { /* already gone */ }
    }
    // Always unblock any suspended reader or writer so nothing hangs on destroy.
    this.wake()
    this.wakeDrain()
  }
}

/**
 * A bounded keepalive connection pool for a single upstream `host:port`.
 *
 * It caps the *total* number of open connections at `maxTotal` and **queues**
 * requests that arrive while every connection is busy, handing each released
 * connection straight to the next waiter. Connections are only ever closed on
 * error or after sitting idle past the timeout — never on the hot release path.
 *
 * Bounding the total (rather than just the idle set) is what makes it
 * collapse-safe: a fixed set of connections is reused indefinitely, so there is
 * no per-request churn to pile sockets into TIME_WAIT and exhaust ephemeral
 * ports under a flood. The price is that at concurrency above `maxTotal`,
 * throughput is bounded by the pool size instead of growing unbounded — exactly
 * the trade nginx makes, and the reason it stays up under load.
 */
class UpstreamPool {
  private idle: Conn[] = []
  /** Requests waiting for a connection when all `maxTotal` are busy (O(1) head-index queue). */
  private waiters: Array<((c: Conn | null) => void) | null> = []
  private waiterHead = 0
  private activeWaiters = 0
  /** Open connections (idle + checked-out + reserved for waking waiters). Capped at {@link maxTotal}. */
  private open = 0
  /** Lazily-started interval that closes connections idle past {@link IDLE_TIMEOUT_MS}. */
  private sweeper: ReturnType<typeof setInterval> | null = null
  /** Max ms a request waits for a free slot before getting {@link POOL_BUSY}. */
  private readonly queueWaitMs = queueWaitMs()
  /** Hard ceiling on queued waiters; beyond it, reject with {@link POOL_BUSY}. */
  private readonly maxWaiters: number
  /** Reclaim a checked-out connection idle this long; `0` disables (see {@link checkoutIdleMs}). */
  private readonly checkoutIdleMs = checkoutIdleMs()
  /** Currently checked-out connections — watched by the sweeper for stuck slots. */
  private readonly inUse = new Set<Conn>()
  /** Per-request upstream inactivity bound in ms; `0` disables (see {@link upstreamTimeoutSeconds}). */
  readonly upstreamTimeoutMs = upstreamTimeoutSeconds() * 1000
  /** Max connection lifetime in ms before retiring sockets to re-resolve DNS (`0` disables). */
  private readonly maxLifetimeMs = connMaxLifetimeMs()

  constructor(private host: string, private port: number, private maxTotal: number, private readonly key: string = '') {
    this.maxWaiters = maxQueued(maxTotal)
  }

  private stampLifetime(conn: Conn): void {
    if (this.maxLifetimeMs > 0) {
      // ±10% jitter avoids synchronized connection-retirement storms.
      const jitter = 0.9 + Math.random() * 0.2
      conn.maxLifetimeAt = conn.createdAt + this.maxLifetimeMs * jitter
    }
  }

  private isExpired(conn: Conn, now = performance.now()): boolean {
    return conn.maxLifetimeAt > 0 && now >= conn.maxLifetimeAt
  }

  private dequeueWaiter(): ((c: Conn | null) => void) | null {
    while (this.waiterHead < this.waiters.length) {
      const w = this.waiters[this.waiterHead]
      this.waiters[this.waiterHead] = null
      this.waiterHead++
      if (this.waiterHead > 64 && this.waiterHead * 2 >= this.waiters.length) {
        this.waiters = this.waiters.slice(this.waiterHead)
        this.waiterHead = 0
      }
      if (w) {
        this.activeWaiters--
        return w
      }
    }
    this.waiters.length = 0
    this.waiterHead = 0
    return null
  }

  /** Mark a connection as checked out and (when enabled) keep the sweeper alive
   *  so a stuck checkout can be reclaimed even with no idle connections around. */
  private trackCheckout(conn: Conn): void {
    conn.pooledState = 'checked-out'
    conn.lastActivityAt = performance.now()
    if (this.checkoutIdleMs > 0) {
      this.inUse.add(conn)
      this.ensureSweeper()
    }
  }

  dial(signal?: AbortSignal): Promise<Conn> {
    const conn = new Conn()
    const dialPromise = connect({
      hostname: this.host,
      port: this.port,
      socket: {
        data: (_s, chunk) => conn.push(chunk),
        drain: () => conn.wakeDrain(),
        close: () => conn.markClosed(),
        end: () => conn.markClosed(),
        error: () => conn.markClosed(),
        connectError: () => conn.markClosed(),
      },
    }).then((socket) => {
      const s = socket as unknown as { setNoDelay?: (v: boolean) => void }
      s.setNoDelay?.(true)
      conn.socket = socket as unknown as import('bun').Socket<undefined>
      return conn
    })

    if (this.upstreamTimeoutMs <= 0 && !signal)
      return dialPromise

    return new Promise<Conn>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (settled)
          return
        settled = true
        cleanup()
        reject(new Error('client aborted during upstream dial'))
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (this.upstreamTimeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled)
            return
          settled = true
          cleanup()
          reject(TIMEOUT)
        }, this.upstreamTimeoutMs)
        timer.unref?.()
      }
      dialPromise.then((c) => {
        if (settled) {
          c.destroy()
          return
        }
        settled = true
        cleanup()
        resolve(c)
      }, (err) => {
        if (settled)
          return
        settled = true
        cleanup()
        reject(err)
      })
    })
  }

  /** Pop a live idle connection synchronously (the hot path), or null if none. */
  acquireIdleSync(): Conn | null {
    const now = performance.now()
    while (this.idle.length) {
      const c = this.idle.pop()!
      if (c.pooledState === 'destroyed')
        continue
      // Unsolicited bytes arriving on an idle socket (e.g. upstream 408 timeout)
      // or an expired maxLifetime mean the connection should be retired.
      if (!c.closed && c.len === 0 && !this.isExpired(c, now)) {
        c.socket?.ref()
        c.pos = 0
        c.len = 0
        this.trackCheckout(c)
        return c
      }
      c.pooledState = 'destroyed'
      c.destroy()
      this.releaseReservedSlot()
    }
    return null
  }

  /**
   * Get a connection when the idle set is empty: dial a fresh one if under the
   * cap, otherwise wait for one to be released. Only awaited off the hot path.
   */
  async acquireOrDial(signal?: AbortSignal): Promise<Conn> {
    let slotReserved = false
    while (!slotReserved) {
      if (this.open < this.maxTotal) {
        this.open++
        slotReserved = true
        break
      }
      if (this.activeWaiters >= this.maxWaiters)
        throw POOL_BUSY
      const c = await this.waitForSlot(signal)
      if (c === POOL_BUSY)
        throw POOL_BUSY
      if (c) {
        if (c.closed || c.len > 0 || this.isExpired(c)) {
          this.destroy(c)
          continue
        }
        c.pos = 0
        c.len = 0
        this.trackCheckout(c)
        return c
      }
      // Woken with `null`: the releasing/destroying caller transferred its
      // already-counted `this.open` reservation directly to us — no race window.
      slotReserved = true
    }
    try {
      const conn = await this.dial(signal)
      this.stampLifetime(conn)
      this.trackCheckout(conn)
      return conn
    }
    catch (err) {
      this.releaseReservedSlot()
      throw err
    }
  }

  /** Release a reserved/open slot by handing it to the next waiter or decrementing `open`. */
  private releaseReservedSlot(): void {
    const waiter = this.dequeueWaiter()
    if (waiter) {
      // Keep `this.open` unchanged — the slot transfers atomically to the woken waiter.
      waiter(null)
    }
    else {
      this.open = Math.max(0, this.open - 1)
    }
  }

  /**
   * Wait for a connection to be released to us, bounded by {@link queueWaitMs}
   * and optional downstream {@link AbortSignal}.
   */
  private waitForSlot(signal?: AbortSignal): Promise<Conn | null | typeof POOL_BUSY> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('client aborted while waiting for pool slot'))
        return
      }
      let settled = false
      let index = -1
      const removeFromQueue = () => {
        if (index >= 0 && index < this.waiters.length && this.waiters[index] === waiter) {
          this.waiters[index] = null
          this.activeWaiters--
        }
        else {
          const pos = this.waiters.indexOf(waiter, this.waiterHead)
          if (pos !== -1) {
            this.waiters[pos] = null
            this.activeWaiters--
          }
        }
      }
      const finish = (v: Conn | null | typeof POOL_BUSY): void => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(v)
      }
      const onAbort = (): void => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        removeFromQueue()
        reject(new Error('client aborted while waiting for pool slot'))
      }
      const waiter = (c: Conn | null): void => finish(c)
      const timer = setTimeout(() => {
        removeFromQueue()
        finish(POOL_BUSY)
      }, this.queueWaitMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      index = this.waiters.push(waiter) - 1
      this.activeWaiters++
    })
  }

  /** Hand a healthy connection to the next waiter, or return it to the idle set. */
  release(conn: Conn): void {
    if (conn.pooledState !== 'checked-out')
      return
    this.inUse.delete(conn)
    conn.clearUpstreamTimer()
    if (conn.closed || this.isExpired(conn)) {
      conn.pooledState = 'destroyed'
      conn.destroy()
      this.releaseReservedSlot()
      return
    }
    conn.clearStreaming()
    conn.compact()
    // Shrink buffers that grew large during a previous big stream so idle
    // sockets don't pin multi-megabyte Uint8Arrays forever.
    if (conn.len === 0 && conn.buf.length > INITIAL_BUF * 4)
      conn.buf = new Uint8Array(INITIAL_BUF)
    conn.fresh = false
    const waiter = this.dequeueWaiter()
    if (waiter) {
      conn.socket?.ref()
      this.trackCheckout(conn)
      waiter(conn)
      return
    }
    conn.pooledState = 'idle'
    conn.idleSince = performance.now()
    conn.socket?.unref()
    this.idle.push(conn)
    this.ensureSweeper()
  }

  /** Permanently drop a connection (protocol error / unreusable framing). Idempotent. */
  destroy(conn: Conn): void {
    if (conn.pooledState === 'destroyed')
      return
    conn.pooledState = 'destroyed'
    this.inUse.delete(conn)
    conn.destroy()
    this.releaseReservedSlot()
  }

  /** Start the idle sweeper on first use; it self-stops once the pool drains. */
  private ensureSweeper(): void {
    if (this.sweeper)
      return
    const interval = this.checkoutIdleMs > 0 ? Math.min(IDLE_TIMEOUT_MS, this.checkoutIdleMs) : IDLE_TIMEOUT_MS
    this.sweeper = setInterval(() => this.sweep(), interval)
    this.sweeper.unref?.()
  }

  /** Close connections idle longer than the timeout; stop sweeping when truly empty. */
  private sweep(): void {
    const now = performance.now()
    const cutoff = now - IDLE_TIMEOUT_MS
    if (this.idle.length) {
      const survivors: Conn[] = []
      for (const c of this.idle) {
        if (c.pooledState === 'destroyed')
          continue
        if (c.closed || c.len > 0 || c.idleSince <= cutoff || this.isExpired(c, now)) {
          c.pooledState = 'destroyed'
          c.destroy()
          this.releaseReservedSlot()
        }
        else {
          survivors.push(c)
        }
      }
      this.idle = survivors
    }
    if (this.checkoutIdleMs > 0 && this.inUse.size) {
      const stuck = now - this.checkoutIdleMs
      for (const c of this.inUse) {
        if (!c.closed && c.lastActivityAt > 0 && c.lastActivityAt <= stuck)
          c.markTimedOut()
      }
    }
    // Only evict the pool when zero connections are open AND no waiters are queued
    // (previously checking `inUse.size === 0` evicted 100%-busy pools every 30s
    // whenever `RPX_CHECKOUT_IDLE_MS` was disabled).
    if (this.open === 0 && this.activeWaiters === 0 && this.sweeper) {
      clearInterval(this.sweeper)
      this.sweeper = null
      if (this.key && pools.get(this.key) === this)
        pools.delete(this.key)
    }
  }
}

const pools = new Map<string, UpstreamPool>()

/** Get (or create) the pool for `host:port`. */
function poolFor(hostPort: string, maxPerHost?: number): UpstreamPool {
  let pool = pools.get(hostPort)
  if (!pool) {
    const { host, port } = parseHostPort(hostPort)
    pool = new UpstreamPool(host, port, maxPerHost ?? maxTotalConns(), hostPort)
    pools.set(hostPort, pool)
  }
  return pool
}

interface ParsedHead {
  status: number
  headerEnd: number // index of the start of CRLFCRLF
  headers: Array<[string, string]>
  contentLength: number // -1 if absent
  chunked: boolean
  closeConn: boolean // upstream asked to close (or HTTP/1.0)
  malformed: boolean // unparseable/conflicting framing — refuse rather than mis-frame
}

/** Scan for the end of the header block (\r\n\r\n). Returns the index of \r or -1. */
function findHeaderEnd(buf: Uint8Array, len: number, from: number): number {
  for (let i = from + 3; i < len; i++) {
    if (buf[i] === 10 && buf[i - 1] === 13 && buf[i - 2] === 10 && buf[i - 3] === 13)
      return i - 3
  }
  return -1
}

/** Parse a complete response header block sitting in `buf[start..headerEnd)`. */
function parseHead(buf: Uint8Array, start: number, headerEnd: number): ParsedHead {
  // Decode 1:1 as Latin-1 so RFC 9110 obs-text bytes (0x80..0xFF) are preserved
  // instead of turning into U+FFFD (which causes `new Response` to throw TypeError).
  const text = Buffer.from(buf.buffer, buf.byteOffset + start, headerEnd - start).toString('latin1')
  const firstEol = text.indexOf('\r\n')
  const statusLine = firstEol === -1 ? text : text.slice(0, firstEol)
  const statusMatch = /^HTTP\/1\.([01]) (\d{3})(?: |$)/.exec(statusLine)
  const status = statusMatch ? Number(statusMatch[2]) : Number.NaN
  const http10 = statusMatch?.[1] === '0'

  const headers: Array<[string, string]> = []
  let contentLength = -1
  let chunked = false
  let closeSeen = false
  let keepAliveSeen = false
  let scopedHeaders: Set<string> | undefined
  let malformed = !statusMatch || !Number.isInteger(status) || status < 100 || status > 599

  let pos = firstEol === -1 ? text.length : firstEol + 2
  while (pos < text.length) {
    let eol = text.indexOf('\r\n', pos)
    if (eol === -1)
      eol = text.length
    const line = text.slice(pos, eol)
    pos = eol + 2
    if (line === '')
      continue
    const colon = line.indexOf(':')
    if (colon <= 0) {
      // Missing colon or obs-fold continuation line — malformed HTTP/1.1 framing.
      malformed = true
      continue
    }
    const name = line.slice(0, colon)
    const value = line.slice(colon + 1).trim()
    if (!RFC_HEADER_NAME_RE.test(name) || HEADER_CRLF_OR_NUL.test(value)) {
      malformed = true
      continue
    }
    const lower = name.toLowerCase()
    if (lower === 'content-length') {
      const n = /^\d+$/.test(value) ? Number(value) : Number.NaN
      if (!Number.isSafeInteger(n) || (contentLength >= 0 && contentLength !== n))
        malformed = true
      else
        contentLength = n
      continue
    }
    if (lower === 'transfer-encoding') {
      if (chunked) {
        // Duplicate Transfer-Encoding header is invalid per RFC 9112 §6.1.
        malformed = true
        continue
      }
      const codings = value.split(',').map(c => c.trim().toLowerCase()).filter(Boolean)
      if (codings.length === 1 && codings[0] === 'chunked') {
        chunked = true
      }
      else {
        // Non-chunked / stacked transfer codings (e.g. `gzip, chunked`) cannot
        // be decoded by chunkedStream; reject as malformed rather than corrupting.
        malformed = true
      }
      continue
    }
    if (lower === 'connection') {
      const option = value.toLowerCase()
      if (option === 'close') {
        closeSeen = true
      }
      else if (option === 'keep-alive') {
        keepAliveSeen = true
      }
      else {
        for (const field of connectionOptions(option)) {
          if (field === 'close')
            closeSeen = true
          else if (field === 'keep-alive')
            keepAliveSeen = true
          else
            (scopedHeaders ??= new Set()).add(field)
        }
      }
      continue
    }
    if (lower === 'keep-alive' || STRIP_RESPONSE.has(lower))
      continue
    headers.push([name, value])
  }
  let closeConn = closeSeen || (http10 && !keepAliveSeen)
  // A response carrying both Transfer-Encoding and Content-Length is a
  // smuggling/mis-frame risk: honor chunked, drop Content-Length, and never reuse.
  if (chunked && contentLength >= 0) {
    contentLength = -1
    closeConn = true
  }

  return {
    status,
    headerEnd,
    headers: scopedHeaders ? headers.filter(([name]) => !scopedHeaders.has(name.toLowerCase())) : headers,
    contentLength,
    chunked,
    closeConn,
    malformed,
  }
}

/**
 * Whether a response with this status / method carries no body (RFC 7230 §3.3.3).
 * Interim 1xx responses are handled separately (skipped) before this is reached.
 */
function isBodyless(status: number, isHead: boolean): boolean {
  return isHead || status === 204 || status === 304
}

export interface PoolRequest {
  /** Upstream `host:port`. */
  hostPort: string
  method: string
  /** Path + query (origin-form), e.g. `/api/x?y=1`. */
  path: string
  /** The original client request headers, forwarded minus framing/override keys. */
  reqHeaders: Headers
  /** Value for the upstream `x-forwarded-host` (the client-facing hostname). */
  forwardedHost: string
  /** Scheme received from the client (`'https'` or `'http'`). Defaults to `'https'`. */
  forwardedProto?: 'http' | 'https'
  /**
   * The socket's peer address, forwarded as `x-forwarded-for` / `x-real-ip`,
   * or the client address a trusted proxy names (see `trustedProxies`).
   * Defaults to loopback when the caller cannot name one, which is what every
   * request unconditionally sent before this was threaded through.
   */
  clientIp?: string
  /** When set (changeOrigin), the `origin` header value; also drops the client's. */
  originOverride?: string
  /** Request body stream, or null. */
  body: ReadableStream<Uint8Array> | null
  /** Pre-buffered request body bytes (e.g. from malware scanning) to avoid re-reading `body`. */
  bufferedBody?: Uint8Array
  /** Downstream disconnect signal. Cancels any checked-out upstream stream. */
  signal?: AbortSignal
  /** Max idle connections kept per upstream. */
  maxPerHost?: number
  /** Optional completion hook fired once the upstream response finishes (avoids extra stream wrapping). */
  onComplete?: () => void
}

function isNonTransientDialError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code ?? '')
    : ''
  return code === 'ENOTFOUND' || code === 'EAI_NONAME' || code === 'ECONNREFUSED'
}

/**
 * Forward a request through the pooled transport and return the upstream
 * {@link Response}. Throws {@link FALLBACK} for cases it intentionally declines
 * (large/streaming uploads, `Expect`, upgrades) so the caller can use `fetch()`.
 */
export async function proxyViaPool(reqOpts: PoolRequest): Promise<Response> {
  const { hostPort, method, path, reqHeaders, forwardedHost, forwardedProto, clientIp, originOverride, body, bufferedBody, onComplete } = reqOpts
  const isHead = method === 'HEAD'

  const accept = reqHeaders.get('accept')?.toLowerCase() ?? ''
  if (accept.includes('text/event-stream'))
    throw FALLBACK

  const expectHeader = reqHeaders.get('expect')?.trim()
  if (expectHeader) {
    if (expectHeader.toLowerCase() !== '100-continue')
      throw new PoolExpectationFailedError(`Unsupported Expect header: ${expectHeader}`)
    if (body || (bufferedBody && bufferedBody.length > 0))
      throw FALLBACK
  }

  let bodyBytes: Uint8Array | null = null
  if (bufferedBody !== undefined) {
    if (bufferedBody.length > MAX_BUFFERED_BODY)
      throw FALLBACK
    bodyBytes = bufferedBody
  }
  else if (body) {
    // Only handle bodies with a strict, modest Content-Length (and no Transfer-Encoding).
    // Streaming or unknown-length uploads are declined *before* the stream is touched,
    // so the caller can still hand the untouched body to fetch().
    if (reqHeaders.has('transfer-encoding'))
      throw FALLBACK
    const lenHeader = reqHeaders.get('content-length')?.trim() ?? ''
    if (!/^\d+$/.test(lenHeader))
      throw FALLBACK
    const declared = Number(lenHeader)
    if (!Number.isSafeInteger(declared) || declared > MAX_BUFFERED_BODY)
      throw FALLBACK
    bodyBytes = await readBodyCapped(body, Math.min(declared, MAX_BUFFERED_BODY))
    if (bodyBytes === null) {
      // Body exceeded its own declared Content-Length (framing mismatch) — never
      // throw FALLBACK after consuming/cancelling the stream.
      throw new PoolBadRequestError('request body exceeded declared Content-Length')
    }
    if (bodyBytes.length !== declared) {
      // Client disconnected or sent fewer bytes than declared — never forward a truncated body.
      throw new PoolBadRequestError('request body truncated before declared Content-Length')
    }
  }

  const head = serializeRequest(method, path, reqHeaders, hostPort, forwardedHost, forwardedProto ?? 'https', clientIp, originOverride, bodyBytes)
  // Coalesce small bodies with the head into a single write; write larger bodies
  // separately to avoid copying up to 1 MiB just to concatenate buffers.
  let coalesced: Uint8Array | null = null
  if (bodyBytes && bodyBytes.length > 0 && bodyBytes.length <= COALESCE_REQ_BODY_LIMIT) {
    coalesced = new Uint8Array(head.length + bodyBytes.length)
    coalesced.set(head)
    coalesced.set(bodyBytes, head.length)
  }
  const pool = poolFor(hostPort, reqOpts.maxPerHost)

  for (let attempt = 0; ; attempt++) {
    if (attempt > 0)
      await new Promise<void>((resolve) => { setTimeout(resolve, attempt) })

    let conn: Conn
    try {
      conn = pool.acquireIdleSync() ?? await pool.acquireOrDial(reqOpts.signal)
    }
    catch (err) {
      if (err !== POOL_BUSY && err !== TIMEOUT && !reqOpts.signal?.aborted && !isNonTransientDialError(err) && attempt < MAX_STALE_RETRIES)
        continue
      throw err
    }

    let wroteAnyByte = false
    let clientAborted = false
    const onHeadAbort = (): void => {
      clientAborted = true
      pool.destroy(conn)
    }
    if (reqOpts.signal?.aborted) {
      pool.destroy(conn)
      throw new Error('client aborted before upstream write')
    }
    reqOpts.signal?.addEventListener('abort', onHeadAbort, { once: true })

    try {
      conn.armUpstreamTimer(pool.upstreamTimeoutMs)
      if (!conn.socket || conn.closed)
        throw STALE
      if (coalesced) {
        const written = conn.socket.write(coalesced)
        if (written < 0)
          throw STALE
        if (written > 0)
          wroteAnyByte = true
        if (written < coalesced.length) {
          await conn.writeAll(written > 0 ? coalesced.subarray(written) : coalesced)
          wroteAnyByte = true
        }
      }
      else {
        const written = conn.socket.write(head)
        if (written < 0)
          throw STALE
        if (written > 0)
          wroteAnyByte = true
        if (written < head.length) {
          await conn.writeAll(written > 0 ? head.subarray(written) : head)
          wroteAnyByte = true
        }
        if (bodyBytes && bodyBytes.length > 0) {
          await conn.writeAll(bodyBytes)
          wroteAnyByte = true
        }
      }
      return await readResponse(pool, conn, isHead, reqOpts.signal, () => {
        reqOpts.signal?.removeEventListener('abort', onHeadAbort)
      }, onComplete)
    }
    catch (err) {
      reqOpts.signal?.removeEventListener('abort', onHeadAbort)
      // RFC 9110 §9.2.2: never automatically retry non-idempotent methods once
      // any request byte has been transmitted (even on a fresh connection).
      const retryable = !clientAborted && err === STALE && attempt < MAX_STALE_RETRIES && (!wroteAnyByte || isIdempotent(method))
      pool.destroy(conn)
      if (retryable)
        continue
      if (clientAborted)
        throw new Error('client aborted during upstream exchange')
      if (err === STALE)
        throw new Error('upstream closed connection')
      throw err
    }
  }
}

/** Block until the full response header block (\r\n\r\n) is buffered (incremental cursor scan). */
async function waitForHead(conn: Conn): Promise<number> {
  let scanFrom = conn.pos
  let headerEnd = findHeaderEnd(conn.buf, conn.len, scanFrom)
  while (headerEnd === -1) {
    if (conn.closed) {
      if (conn.timedOut)
        throw TIMEOUT
      if (conn.len === conn.pos)
        throw STALE
      throw new Error('upstream closed mid-header')
    }
    if (conn.len - conn.pos > MAX_HEADER_BYTES)
      throw new Error('upstream header block too large')
    const prevAvail = conn.len - conn.pos
    await conn.waitForData(conn.len)
    scanFrom = conn.pos + Math.max(0, prevAvail - 3)
    headerEnd = findHeaderEnd(conn.buf, conn.len, scanFrom)
  }
  return headerEnd
}

/** Read the response head + body from `conn`, returning a streaming Response. */
async function readResponse(
  pool: UpstreamPool,
  conn: Conn,
  isHead: boolean,
  signal?: AbortSignal,
  onHeadComplete?: () => void,
  onComplete?: () => void,
): Promise<Response> {
  let head: ParsedHead
  let interimCount = 0
  for (;;) {
    const headerEnd = await waitForHead(conn)
    head = parseHead(conn.buf, conn.pos, headerEnd)
    conn.pos = headerEnd + 4
    if (head.malformed) {
      pool.destroy(conn)
      throw new Error('upstream sent malformed response framing')
    }
    if (head.status === 101) {
      pool.destroy(conn)
      throw new Error('upstream sent unsolicited 101 Switching Protocols on pooled connection')
    }
    if (head.status >= 100 && head.status < 200) {
      if (++interimCount > MAX_INTERIM_RESPONSES) {
        pool.destroy(conn)
        throw new Error('upstream sent too many 1xx interim responses')
      }
      if (conn.pos === conn.len) {
        conn.pos = 0
        conn.len = 0
      }
      continue
    }
    break
  }

  onHeadComplete?.()

  const responseHeaders = head.headers

  if (isBodyless(head.status, isHead)) {
    const closeAfter204 = head.status === 204 && (head.chunked || head.contentLength > 0)
    if (head.status !== 204 && head.contentLength >= 0)
      responseHeaders.push(['content-length', String(head.contentLength)])
    // Construct Response BEFORE releasing conn so invalid headers never corrupt pool accounting.
    const response = new Response(null, { status: head.status, headers: responseHeaders })
    finishConn(pool, conn, head.closeConn || closeAfter204)
    onComplete?.()
    return response
  }

  if (head.chunked)
    return new Response(chunkedStream(pool, conn, head.closeConn, signal, onComplete), {
      status: head.status,
      headers: responseHeaders,
    })

  if (head.contentLength >= 0) {
    // Preserve Content-Length on fixed-length responses so clients get exact
    // framing and downstream compression / imgx size gates can inspect it.
    responseHeaders.push(['content-length', String(head.contentLength)])
    const available = conn.len - conn.pos
    if (available >= head.contentLength) {
      const bodyEnd = conn.pos + head.contentLength
      const leftover = conn.len > bodyEnd
      let out: Uint8Array | null = null
      if (head.contentLength >= BODY_HANDOFF_THRESHOLD) {
        out = conn.buf.subarray(conn.pos, bodyEnd)
        conn.buf = new Uint8Array(HANDOFF_BUF)
      }
      else if (head.contentLength > 0) {
        out = conn.buf.slice(conn.pos, bodyEnd)
      }
      conn.pos = 0
      conn.len = 0
      // Build Response BEFORE releasing conn so any header TypeError cleanly destroys conn.
      const response = new Response(out, { status: head.status, headers: responseHeaders })
      if (head.closeConn || leftover)
        pool.destroy(conn)
      else
        pool.release(conn)
      onComplete?.()
      return response
    }
    return new Response(fixedLengthStream(pool, conn, head.contentLength, head.closeConn, signal, onComplete), {
      status: head.status,
      headers: responseHeaders,
    })
  }

  // No framing info: body runs until the connection closes; not reusable.
  return new Response(untilCloseStream(pool, conn, signal, onComplete), { status: head.status, headers: responseHeaders })
}

/**
 * Return a connection to the pool, or destroy it when it can't be safely reused:
 * the upstream asked to close, or there are leftover bytes after the body (a
 * pipelined/over-long response we don't support — reusing it would mis-frame the
 * next response).
 */
function finishConn(pool: UpstreamPool, conn: Conn, closeConn: boolean): void {
  if (closeConn || conn.pos !== conn.len)
    pool.destroy(conn)
  else
    pool.release(conn)
}

/**
 * Stream a Content-Length body via the connection's body queue. The already-
 * buffered prefix is copied out once; every later socket chunk is copied
 * straight into the queue by {@link Conn.push} (no second copy through `buf`),
 * which is the dominant saving when proxying HTML/asset-sized responses.
 */
function fixedLengthStream(
  pool: UpstreamPool,
  conn: Conn,
  contentLength: number,
  closeConn: boolean,
  signal?: AbortSignal,
  onComplete?: () => void,
): ReadableStream<Uint8Array> {
  const buffered = conn.len - conn.pos
  const first = buffered > 0 ? conn.buf.slice(conn.pos, conn.len) : null
  conn.pos = 0
  conn.len = 0
  conn.bodyQueue = []
  conn.bodyQueueHead = 0
  conn.bodyRemaining = contentLength - buffered
  conn.queuedBytes = 0
  conn.streamingBody = true

  let cancelled = false
  let completed = false
  const markDone = (): void => {
    if (!completed) {
      completed = true
      onComplete?.()
    }
  }
  let downstreamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const cleanupSignal = (): void => signal?.removeEventListener('abort', abortDownstream)
  const abortDownstream = (): void => {
    if (cancelled)
      return
    cancelled = true
    conn.bodyQueue = null
    pool.destroy(conn)
    markDone()
    try {
      downstreamController?.error(new DOMException('Aborted', 'AbortError'))
    }
    catch {}
  }

  const finish = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    cleanupSignal()
    conn.bodyQueue = null
    conn.bodyQueueHead = 0
    if (closeConn || conn.len > 0)
      pool.destroy(conn)
    else
      pool.release(conn)
    markDone()
    controller.close()
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      downstreamController = controller
      if (signal?.aborted) {
        abortDownstream()
        return
      }
      signal?.addEventListener('abort', abortDownstream, { once: true })
      if (first)
        controller.enqueue(first)
      if (conn.bodyRemaining === 0 && conn.bodyQueueHead >= conn.bodyQueue!.length)
        finish(controller)
    },
    async pull(controller) {
      for (;;) {
        if (cancelled)
          return
        const q = conn.bodyQueue
        if (q && conn.bodyQueueHead < q.length) {
          const out = q[conn.bodyQueueHead++]!
          if (conn.bodyQueueHead > 64 && conn.bodyQueueHead * 2 >= q.length) {
            conn.bodyQueue = q.slice(conn.bodyQueueHead)
            conn.bodyQueueHead = 0
          }
          conn.queuedBytes -= out.length
          conn.resumeIfDrained()
          controller.enqueue(out)
          if (conn.bodyRemaining === 0 && conn.bodyQueueHead >= (conn.bodyQueue?.length ?? 0))
            finish(controller)
          return
        }
        if (conn.bodyRemaining === 0) {
          if (conn.bodyQueue)
            finish(controller)
          return
        }
        if (conn.closed) {
          cleanupSignal()
          conn.bodyQueue = null
          pool.destroy(conn)
          markDone()
          if (!cancelled)
            controller.error(new Error(conn.timedOut ? 'upstream timed out mid-body' : 'upstream closed mid-body'))
          return
        }
        await conn.waitForBody()
      }
    },
    cancel() {
      cancelled = true
      cleanupSignal()
      conn.bodyQueue = null
      pool.destroy(conn)
      markDone()
    },
  })
}

/** Stream a body that runs until the upstream closes the connection (never reused). */
function untilCloseStream(
  pool: UpstreamPool,
  conn: Conn,
  signal?: AbortSignal,
  onComplete?: () => void,
): ReadableStream<Uint8Array> {
  conn.streamingBody = true
  let cancelled = false
  let completed = false
  const markDone = (): void => {
    if (!completed) {
      completed = true
      onComplete?.()
    }
  }
  let downstreamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const cleanupSignal = (): void => signal?.removeEventListener('abort', abortDownstream)
  const abortDownstream = (): void => {
    if (cancelled)
      return
    cancelled = true
    pool.destroy(conn)
    markDone()
    try {
      downstreamController?.error(new DOMException('Aborted', 'AbortError'))
    }
    catch {}
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      downstreamController = controller
      if (signal?.aborted)
        abortDownstream()
      else
        signal?.addEventListener('abort', abortDownstream, { once: true })
    },
    async pull(controller) {
      for (;;) {
        if (cancelled)
          return
        if (conn.len > conn.pos) {
          controller.enqueue(conn.buf.slice(conn.pos, conn.len))
          // Reset cursors immediately so `buf` never grows monotonically on long streams.
          conn.pos = 0
          conn.len = 0
          conn.resumeIfDrained()
          return
        }
        if (conn.closed) {
          cleanupSignal()
          const timedOut = conn.timedOut
          pool.destroy(conn)
          markDone()
          if (!cancelled) {
            if (timedOut)
              controller.error(new Error('upstream timed out mid-body'))
            else
              controller.close()
          }
          return
        }
        await conn.waitForData(conn.len)
      }
    },
    cancel() {
      cancelled = true
      cleanupSignal()
      pool.destroy(conn)
      markDone()
    },
  })
}

/**
 * Decode a `Transfer-Encoding: chunked` body and stream the decoded bytes. Bun
 * re-frames the outgoing response to the client, so we hand it the dechunked
 * payload (with `transfer-encoding` already stripped from the headers).
 */
function chunkedStream(
  pool: UpstreamPool,
  conn: Conn,
  closeConn: boolean,
  signal?: AbortSignal,
  onComplete?: () => void,
): ReadableStream<Uint8Array> {
  conn.streamingBody = true
  let remaining = 0
  let needTrailerCrlf = false
  let cancelled = false
  let completed = false
  const markDone = (): void => {
    if (!completed) {
      completed = true
      onComplete?.()
    }
  }
  let downstreamController: ReadableStreamDefaultController<Uint8Array> | undefined

  const cleanupSignal = (): void => signal?.removeEventListener('abort', abortDownstream)
  const abortDownstream = (): void => {
    if (cancelled)
      return
    cancelled = true
    pool.destroy(conn)
    markDone()
    try {
      downstreamController?.error(new DOMException('Aborted', 'AbortError'))
    }
    catch {}
  }

  // Read the next CRLF-terminated line starting at conn.pos with incremental scan.
  // Per RFC 9112 §7.1, premature EOF before the `0\r\n\r\n` terminator is always an error.
  async function readLine(): Promise<string> {
    let scanFrom = conn.pos
    for (;;) {
      for (let i = scanFrom; i + 1 < conn.len; i++) {
        if (conn.buf[i] === 13 && conn.buf[i + 1] === 10) {
          const line = decoder.decode(conn.buf.subarray(conn.pos, i))
          conn.pos = i + 2
          if (conn.pos === conn.len) {
            conn.pos = 0
            conn.len = 0
          }
          return line
        }
      }
      if (conn.closed)
        throw new Error(conn.timedOut ? 'upstream timed out mid-chunk-header' : 'upstream closed before final chunk')
      if (conn.len - conn.pos > MAX_HEADER_BYTES)
        throw new Error('upstream chunk header too large')
      const prevAvail = conn.len - conn.pos
      await conn.waitForData(conn.len)
      scanFrom = conn.pos + Math.max(0, prevAvail - 1)
    }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      downstreamController = controller
      if (signal?.aborted)
        abortDownstream()
      else
        signal?.addEventListener('abort', abortDownstream, { once: true })
    },
    async pull(controller) {
      try {
        for (;;) {
          if (cancelled)
            return
          if (remaining > 0) {
            if (conn.len === conn.pos) {
              if (conn.closed) {
                cleanupSignal()
                pool.destroy(conn)
                markDone()
                if (!cancelled)
                  controller.error(new Error(conn.timedOut ? 'upstream timed out mid-chunk' : 'upstream closed mid-chunk'))
                return
              }
              await conn.waitForData(conn.len)
              continue
            }
            const take = Math.min(remaining, conn.len - conn.pos)
            controller.enqueue(conn.buf.slice(conn.pos, conn.pos + take))
            conn.pos += take
            remaining -= take
            if (conn.pos === conn.len) {
              conn.pos = 0
              conn.len = 0
            }
            conn.resumeIfDrained()
            if (remaining === 0)
              needTrailerCrlf = true
            return
          }
          if (needTrailerCrlf) {
            const sep = await readLine()
            if (sep !== '')
              throw new Error('upstream sent malformed chunk terminator')
            needTrailerCrlf = false
          }
          const sizeLine = await readLine()
          const semi = sizeLine.indexOf(';')
          const sizeToken = (semi === -1 ? sizeLine : sizeLine.slice(0, semi)).trim()
          if (!/^[0-9a-fA-F]+$/.test(sizeToken)) {
            cleanupSignal()
            pool.destroy(conn)
            markDone()
            controller.error(new Error('upstream sent malformed chunk size'))
            return
          }
          const size = Number.parseInt(sizeToken, 16)
          if (!Number.isSafeInteger(size) || size < 0) {
            cleanupSignal()
            pool.destroy(conn)
            markDone()
            controller.error(new Error('upstream sent malformed chunk size'))
            return
          }
          if (size === 0) {
            // Consume optional trailers up to the final blank line, bounded by MAX_HEADER_BYTES.
            let trailerBytes = 0
            for (;;) {
              const t = await readLine()
              if (t === '')
                break
              trailerBytes += t.length + 2
              if (trailerBytes > MAX_HEADER_BYTES)
                throw new Error('upstream chunk trailers too large')
            }
            finishConn(pool, conn, closeConn)
            cleanupSignal()
            markDone()
            controller.close()
            return
          }
          remaining = size
        }
      }
      catch (error) {
        pool.destroy(conn)
        cleanupSignal()
        markDone()
        if (!cancelled)
          controller.error(error)
      }
    },
    cancel() {
      cancelled = true
      cleanupSignal()
      pool.destroy(conn)
      markDone()
    },
  })
}

function serializeRequest(
  method: string,
  path: string,
  reqHeaders: Headers,
  hostValue: string,
  forwardedHost: string,
  forwardedProto: 'http' | 'https',
  clientIp: string | undefined,
  originOverride: string | undefined,
  bodyBytes: Uint8Array | null,
): Uint8Array {
  const peer = clientIp || '127.0.0.1'
  const formattedHost = formatHostHeaderValue(hostValue)
  if (
    !method
    || !path
    || REQUEST_LINE_UNSAFE.test(method)
    || REQUEST_LINE_UNSAFE.test(path)
    || HEADER_CRLF_OR_NUL.test(formattedHost)
    || HEADER_CRLF_OR_NUL.test(forwardedHost)
    || HEADER_CRLF_OR_NUL.test(peer)
    || (originOverride !== undefined && HEADER_CRLF_OR_NUL.test(originOverride))
  ) {
    throw new PoolBadRequestError('refusing request with unsafe characters in HTTP head')
  }

  let head = `${method} ${path} HTTP/1.1\r\nhost: ${formattedHost}\r\n`
    + `x-forwarded-for: ${peer}\r\nx-real-ip: ${peer}\r\nx-forwarded-proto: ${forwardedProto}\r\n`
    + `x-forwarded-host: ${forwardedHost}\r\n`
  if (originOverride !== undefined)
    head += `origin: ${originOverride}\r\n`

  const connHeader = reqHeaders.get('connection')
  const connScoped = connHeader ? new Set(connectionOptions(connHeader)) : null

  for (const [name, value] of reqHeaders) {
    // WHATWG Headers keys are already lowercase in Bun.
    if (STRIP_REQUEST.has(name) || connScoped?.has(name))
      continue
    if (originOverride !== undefined && name === 'origin')
      continue
    if (HEADER_CRLF_OR_NUL.test(name) || HEADER_CRLF_OR_NUL.test(value))
      throw new PoolBadRequestError('refusing request header containing CR/LF/NUL')
    head += `${name}: ${value}\r\n`
  }
  head += 'connection: keep-alive\r\n'
  if (bodyBytes !== null) {
    head += `content-length: ${bodyBytes.length}\r\n`
  }
  else if (
    method === 'POST'
    || method === 'PUT'
    || method === 'PATCH'
    || reqHeaders.get('content-length')?.trim() === '0'
  ) {
    // Strict HTTP/1.1 upstreams return 411 Length Required when POST/PUT/PATCH
    // lacks Content-Length even with an empty body.
    head += 'content-length: 0\r\n'
  }
  head += '\r\n'
  return encoder.encode(head)
}

/** Read a request body fully, returning null if it exceeds `limit` bytes. */
async function readBodyCapped(body: ReadableStream<Uint8Array>, limit: number = MAX_BUFFERED_BODY): Promise<Uint8Array | null> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done)
      break
    if (value) {
      total += value.length
      if (total > limit) {
        reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  }
  if (chunks.length === 1)
    return chunks[0]
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}
