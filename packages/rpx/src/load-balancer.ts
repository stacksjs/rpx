/**
 * Multi-upstream load balancing for a single route's `from`.
 *
 * A route's `from` is either a single `host:port` string (the historical,
 * backward-compatible shape — a degenerate one-item pool) or an array of
 * upstreams to distribute traffic across. This module normalizes either shape
 * into an `UpstreamPool`, applies the configured strategy to pick an upstream
 * per request, and tracks passive (and optionally active) health so a failing
 * upstream is taken out of rotation and restored once healthy again.
 *
 * State lives on the pool object itself (not recreated per-request) — callers
 * build one pool per route at route-construction time and reuse it across
 * requests for that route's lifetime.
 */
import type { HealthCheckConfig, LoadBalancerConfig, LoadBalancerStrategy, ProxyFrom, UpstreamTarget } from './types'

/** Per-upstream runtime state tracked across requests. */
export interface UpstreamState {
  /** Upstream `host:port`. */
  url: string
  /** Relative weight for weighted strategies. */
  weight: number
  /** Whether this upstream currently receives traffic. */
  healthy: boolean
  /** In-flight requests currently dispatched to this upstream. */
  activeConnections: number
  /** Consecutive failed outcomes (resets on any success). */
  consecutiveFailures: number
  /** Consecutive successful outcomes (resets on any failure). */
  consecutiveSuccesses: number
  /** Smooth weighted-round-robin accumulator stored per upstream (survives pool membership shifts). */
  currentWeight?: number
  /** Epoch ms until which a passively-ejected upstream stays out of rotation before half-open retry. */
  unhealthyUntil?: number
  /** True while an active health-check probe is currently in flight for this upstream. */
  probing?: boolean
}

const DEFAULT_HEALTHY_THRESHOLD = 2
const DEFAULT_UNHEALTHY_THRESHOLD = 3
const DEFAULT_HEALTH_CHECK_PATH = '/'
const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 10_000
const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 2_000
/** Passive-only cooldown before an ejected upstream gets a half-open retry (like Nginx fail_timeout). */
const DEFAULT_PASSIVE_COOLDOWN_MS = 15_000

interface ResolvedHealthCheckConfig {
  enabled: boolean
  path: string
  interval: number
  timeout: number
  healthyThreshold: number
  unhealthyThreshold: number
}

function resolveHealthCheckConfig(config?: HealthCheckConfig): ResolvedHealthCheckConfig {
  const rawPath = (config?.path ?? DEFAULT_HEALTH_CHECK_PATH).trim() || '/'
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  const interval = typeof config?.interval === 'number' && Number.isFinite(config.interval)
    ? Math.max(100, Math.floor(config.interval))
    : DEFAULT_HEALTH_CHECK_INTERVAL_MS
  const timeout = typeof config?.timeout === 'number' && Number.isFinite(config.timeout)
    ? Math.max(50, Math.floor(config.timeout))
    : DEFAULT_HEALTH_CHECK_TIMEOUT_MS
  const healthyThreshold = typeof config?.healthyThreshold === 'number' && Number.isFinite(config.healthyThreshold)
    ? Math.max(1, Math.floor(config.healthyThreshold))
    : DEFAULT_HEALTHY_THRESHOLD
  const unhealthyThreshold = typeof config?.unhealthyThreshold === 'number' && Number.isFinite(config.unhealthyThreshold)
    ? Math.max(1, Math.floor(config.unhealthyThreshold))
    : DEFAULT_UNHEALTHY_THRESHOLD
  return {
    enabled: config?.enabled ?? false,
    path,
    interval,
    timeout,
    healthyThreshold,
    unhealthyThreshold,
  }
}

/** A route's normalized upstream pool + selection/health state. */
export interface UpstreamPool {
  upstreams: UpstreamState[]
  strategy: LoadBalancerStrategy
  healthCheck: ResolvedHealthCheckConfig
  /** Rotation cursor for round-robin / weighted-round-robin. */
  cursor: number
  /** Weighted-round-robin's current weight-cursor state (Nginx smooth WRR). */
  wrrCurrentWeights: number[]
  /** Active health-check interval handle, when running. */
  healthCheckTimer: ReturnType<typeof setInterval> | null
}

function normalizeUpstreams(from: ProxyFrom): UpstreamState[] {
  const list = Array.isArray(from) ? from : [from]
  return list.map((entry): UpstreamState => {
    const target: UpstreamTarget = typeof entry === 'string' ? { url: entry } : entry
    return {
      url: target.url,
      weight: typeof target.weight === 'number' && Number.isFinite(target.weight) && target.weight > 0 ? target.weight : 1,
      healthy: true,
      activeConnections: 0,
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
    }
  })
}

/**
 * The ordered list of upstream `host:port` URLs a {@link ProxyFrom} resolves
 * to, ignoring weight/other per-upstream config. Lets callers cheaply compare
 * "does this pool still match this `from`" without rebuilding a full pool —
 * see `entryToRoute` in daemon.ts, which reconciles a cached pool against a
 * registry entry's current `from` on every call.
 */
export function resolveUpstreamUrls(from: ProxyFrom): string[] {
  const list = Array.isArray(from) ? from : [from]
  return list.map(entry => (typeof entry === 'string' ? entry : entry.url))
}

/**
 * The first upstream's `host:port` from a {@link ProxyFrom}, for call sites
 * that need a single representative address (connection testing before the
 * pool exists, hosts-file checks, id derivation, log lines) rather than the
 * full pool. Defaults to `'localhost:5173'` to match rpx's historical
 * single-upstream default when `from` is unset.
 */
export function primaryUpstreamUrl(from?: ProxyFrom): string {
  if (!from)
    return 'localhost:5173'
  const first = Array.isArray(from) ? from[0] : from
  if (!first)
    return 'localhost:5173'
  return typeof first === 'string' ? first : first.url
}

/**
 * Build a pool from a route's `from` (single string or array) plus optional
 * load-balancer config. Always returns at least one upstream when `from` is
 * set to a non-empty string/array; callers pass `''`/`[]` only for
 * static/redirect routes that carry no upstream at all (in which case use of
 * the pool is skipped entirely).
 */
export function createUpstreamPool(from: ProxyFrom, lbConfig?: LoadBalancerConfig): UpstreamPool {
  return {
    upstreams: normalizeUpstreams(from),
    strategy: lbConfig?.strategy ?? 'round-robin',
    healthCheck: resolveHealthCheckConfig(lbConfig?.healthCheck),
    cursor: 0,
    wrrCurrentWeights: [],
    healthCheckTimer: null,
  }
}

/** Upstreams currently eligible for traffic (zero-allocation fast path when all healthy). */
function healthyUpstreams(pool: UpstreamPool): UpstreamState[] {
  const upstreams = pool.upstreams
  if (upstreams.length <= 1)
    return upstreams

  let allHealthy = true
  for (let i = 0; i < upstreams.length; i++) {
    if (!upstreams[i]!.healthy) {
      allHealthy = false
      break
    }
  }
  if (allHealthy)
    return upstreams

  const now = !pool.healthCheck.enabled ? Date.now() : 0
  const eligible: UpstreamState[] = []
  for (let i = 0; i < upstreams.length; i++) {
    const u = upstreams[i]!
    if (u.healthy) {
      eligible.push(u)
    }
    else if (!pool.healthCheck.enabled && u.unhealthyUntil !== undefined && now >= u.unhealthyUntil) {
      // Passive cooldown expired: allow half-open retry so a recovered backend
      // can receive traffic and transition back to healthy via markSuccess().
      eligible.push(u)
    }
  }
  return eligible
}

function selectRoundRobin(pool: UpstreamPool, candidates: UpstreamState[]): UpstreamState {
  const idx = pool.cursor % candidates.length
  pool.cursor = (pool.cursor + 1) % candidates.length
  return candidates[idx]
}

/**
 * Smooth weighted round-robin (Nginx's algorithm): stores each upstream's
 * accumulator directly on `UpstreamState.currentWeight` so recovery/ejection
 * shifts never transfer stale weights between different upstreams.
 */
function selectWeightedRoundRobin(candidates: UpstreamState[]): UpstreamState {
  let totalWeight = 0
  let best = candidates[0]!
  let bestWeight = Number.NEGATIVE_INFINITY
  for (let i = 0; i < candidates.length; i++) {
    const u = candidates[i]!
    totalWeight += u.weight
    const next = (u.currentWeight ?? 0) + u.weight
    u.currentWeight = next
    if (next > bestWeight) {
      bestWeight = next
      best = u
    }
  }
  best.currentWeight = (best.currentWeight ?? 0) - totalWeight
  return best
}

function selectLeastConnections(pool: UpstreamPool, candidates: UpstreamState[]): UpstreamState {
  // Start scanning from `pool.cursor` so ties distribute round-robin instead of
  // starving every upstream after index 0 under low/fast traffic.
  const start = pool.cursor % candidates.length
  let best = candidates[start]!
  let bestIdx = start
  for (let offset = 1; offset < candidates.length; offset++) {
    const idx = (start + offset) % candidates.length
    const cand = candidates[idx]!
    if (cand.activeConnections < best.activeConnections) {
      best = cand
      bestIdx = idx
    }
  }
  pool.cursor = (bestIdx + 1) % candidates.length
  return best
}

function claimHalfOpenIfNeeded(pool: UpstreamPool, chosen: UpstreamState): UpstreamState {
  // Prevent a thundering herd when a passively ejected upstream's cooldown
  // expires: bump its cooldown immediately so only this single probe request
  // hits it while concurrent requests stay on healthy backends.
  if (!chosen.healthy && !pool.healthCheck.enabled)
    chosen.unhealthyUntil = Date.now() + DEFAULT_PASSIVE_COOLDOWN_MS
  return chosen
}

export function selectUpstream(pool: UpstreamPool): UpstreamState | undefined {
  const candidates = healthyUpstreams(pool)
  if (candidates.length === 0)
    return undefined
  if (candidates.length === 1)
    return claimHalfOpenIfNeeded(pool, candidates[0]!)

  switch (pool.strategy) {
    case 'weighted-round-robin':
      return claimHalfOpenIfNeeded(pool, selectWeightedRoundRobin(candidates))
    case 'least-connections':
      return claimHalfOpenIfNeeded(pool, selectLeastConnections(pool, candidates))
    case 'round-robin':
    default:
      return claimHalfOpenIfNeeded(pool, selectRoundRobin(pool, candidates))
  }
}

/**
 * Pick an alternate healthy upstream excluding `excludeUrl` for one-shot
 * failover of idempotent requests when the primary backend fails to connect.
 */
export function selectAlternateUpstream(pool: UpstreamPool, excludeUrl: string): UpstreamState | undefined {
  const candidates = healthyUpstreams(pool).filter(u => u.url !== excludeUrl)
  if (candidates.length === 0)
    return undefined
  if (candidates.length === 1)
    return claimHalfOpenIfNeeded(pool, candidates[0]!)
  return claimHalfOpenIfNeeded(pool, selectRoundRobin(pool, candidates))
}

/** Record a successful outcome for `upstream` — passive health-check bookkeeping. */
export function markSuccess(pool: UpstreamPool, upstream: UpstreamState): void {
  upstream.consecutiveFailures = 0
  upstream.consecutiveSuccesses += 1
  if (!upstream.healthy && upstream.consecutiveSuccesses >= pool.healthCheck.healthyThreshold) {
    upstream.healthy = true
    upstream.unhealthyUntil = undefined
  }
}

/** Record a failed outcome for `upstream` — passive health-check bookkeeping. */
export function markFailure(pool: UpstreamPool, upstream: UpstreamState): void {
  upstream.consecutiveSuccesses = 0
  upstream.consecutiveFailures += 1
  if (upstream.healthy && upstream.consecutiveFailures >= pool.healthCheck.unhealthyThreshold) {
    upstream.healthy = false
    if (!pool.healthCheck.enabled)
      upstream.unhealthyUntil = Date.now() + DEFAULT_PASSIVE_COOLDOWN_MS
  }
  else if (!upstream.healthy && !pool.healthCheck.enabled) {
    // Half-open probe failed: extend cooldown before trying again.
    upstream.unhealthyUntil = Date.now() + DEFAULT_PASSIVE_COOLDOWN_MS
  }
}

/** Split `host:port` (including bracketed IPv6 `[::1]:8080`) into fetch-able parts. */
function splitHostPort(hostPort: string): { hostname: string, port: number } {
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']')
    if (end !== -1) {
      const hostname = hostPort.slice(0, end + 1)
      const rest = hostPort.slice(end + 1)
      const port = rest.startsWith(':') ? Number(rest.slice(1)) : 80
      return { hostname, port: Number.isFinite(port) ? port : 80 }
    }
  }
  const idx = hostPort.lastIndexOf(':')
  const firstColon = hostPort.indexOf(':')
  if (idx === -1 || idx !== firstColon) {
    const hostname = idx !== -1 ? `[${hostPort}]` : hostPort
    return { hostname, port: 80 }
  }
  const port = Number(hostPort.slice(idx + 1))
  return { hostname: hostPort.slice(0, idx), port: Number.isFinite(port) ? port : 80 }
}

/** Probe a single upstream once via HTTP GET and report the outcome to the pool. */
async function probeUpstream(pool: UpstreamPool, upstream: UpstreamState): Promise<void> {
  if (upstream.probing)
    return
  upstream.probing = true
  const { hostname, port } = splitHostPort(upstream.url)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), pool.healthCheck.timeout)
  timer.unref?.()
  try {
    const res = await fetch(`http://${hostname}:${port}${pool.healthCheck.path}`, {
      signal: controller.signal,
      redirect: 'manual',
    })
    void res.body?.cancel().catch(() => {})
    if (pool.healthCheckTimer !== null) {
      if (res.status >= 200 && res.status < 400)
        markSuccess(pool, upstream)
      else
        markFailure(pool, upstream)
    }
  }
  catch {
    if (pool.healthCheckTimer !== null)
      markFailure(pool, upstream)
  }
  finally {
    clearTimeout(timer)
    upstream.probing = false
  }
}

/**
 * Start active health checking for `pool` when `healthCheck.enabled` — probes
 * every upstream on `healthCheck.interval`, independent of live traffic. No-op
 * (and idempotent) when active checks are disabled or already running. Always
 * pair with {@link stopHealthChecks} on server shutdown so the interval
 * doesn't leak.
 */
export function startHealthChecks(pool: UpstreamPool): void {
  if (!pool.healthCheck.enabled || pool.healthCheckTimer || pool.upstreams.length < 2)
    return
  const timer = setInterval(() => {
    for (const upstream of pool.upstreams)
      void probeUpstream(pool, upstream)
  }, pool.healthCheck.interval)
  timer.unref?.()
  pool.healthCheckTimer = timer
}

/** Stop active health checking for `pool`, if running. Safe to call repeatedly. */
export function stopHealthChecks(pool: UpstreamPool): void {
  if (pool.healthCheckTimer) {
    clearInterval(pool.healthCheckTimer)
    pool.healthCheckTimer = null
  }
}
