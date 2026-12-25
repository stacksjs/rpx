/**
 * The rpx daemon: a single long-running process that fronts :443 and :80, holds
 * the shared Root CA + host cert, and routes traffic per the registry.
 *
 * Lifecycle:
 *   1. acquireDaemonLock() — atomic create of `daemon.pid` (or take over a
 *      stale one whose writer is gone). Bails if a healthy daemon is already
 *      running.
 *   2. Bootstrap TLS (reuses the Root CA persisted by https.ts).
 *   3. Bun.serve :443 with the proxy fetch handler; HTTP→HTTPS redirect on :80.
 *   4. Watch the registry, rebuild the routing table on every change. Periodic
 *      PID GC reaps entries from writers that died `kill -9`.
 *   5. SIGINT/SIGTERM → drain in-flight, release lock, exit 0.
 *
 * Tests inject a `rpxDir`/`registryDir`/non-priv ports, so all the heavy I/O
 * paths are reachable without touching `~/.stacks/rpx` or :443.
 */
/* eslint-disable no-console */
import type { LocalCaConfig, OnDemandSitesConfig, OnDemandTlsConfig, ProductionTlsConfig, ProxyOptions, SSLConfig, TlsOption } from './types'
import type { DefaultTlsContext } from './sni'
import type { OnNoRoute, ProxyRoute, ProxyServer as ProxyServerLike } from './proxy-handler'
import { execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import * as path from 'node:path'
import * as process from 'node:process'
import { log } from './logger'
import {
  buildRegistryTlsProxyOptions,
  certIncludesSanHostnames,
  checkExistingCertificates,
  clearSslConfigCache,
  devSslToSniEntries,
  generateCertificate,
  SHARED_DEV_HOST_CERT_PATH,
} from './https'
import { createUpstreamPool, primaryUpstreamUrl, startHealthChecks, stopHealthChecks } from './load-balancer'
import type { UpstreamPool } from './load-balancer'
import { createProxyFetchHandler, createProxyWebSocketHandler } from './proxy-handler'
import { resolveImgx } from './imgx'
import { resolveScan } from './scan'
import { resolveTrustedProxies } from './trusted-proxies'
import { readAcmeChallenge } from './acme-challenge'
import { matchesWildcard, reactiveIssuanceAllowed } from './host-match'
import { buildHostRoutes, matchHostList, matchHostRoute, normalizePathPrefix } from './host-routes'
import type { HostRoutes } from './host-routes'
import { buildListenerTls, buildSniTlsConfig, capTlsContexts, fallbackTlsContext, withLowMemoryTls } from './sni'
import { ensureLocalCa, resolveLocalCaConfig } from './local-ca'
import { OnDemandCertManager, resolveCertificateReloadStrategy } from './on-demand'
import { createSiteResolver } from './site-resolver'
import { SiteSupervisor } from './site-supervisor'
import type { SiteSnapshot } from './site-supervisor'
import { renderFailedPage, renderStartingPage } from './site-splash'
import { resolveStaticRoute } from './static-files'
import { resolveAuth } from './auth'
import { resolveRedirect } from './redirect'
import { gcStaleEntries, getRegistryDir, isPidAlive, readAll, watchRegistry } from './registry'
import type { RegistryEntry } from './registry'
import { removeStaleRpxHosts } from './hosts'
import {
  reconcileStaleDevelopmentDns,
  syncDevelopmentDnsFromRegistry,
  tearDownDevelopmentDns,
} from './dns'
import { debugLog, execSudoFileSync, http2ServeOptions, proxyIdleTimeout, proxyMaxRequestBodySize, shouldReusePort } from './utils'

export interface DaemonOptions {
  verbose?: boolean
  /** Override `~/.stacks/rpx`. Used by tests to avoid touching the real dir. */
  rpxDir?: string
  /** Override the registry directory. Defaults to `<rpxDir>/registry.d`. */
  registryDir?: string
  /** HTTPS listen port. Defaults to 443. */
  httpsPort?: number
  /** HTTP redirect port. Defaults to 80. Pass 0 to skip the redirect server. */
  httpPort?: number
  /** Listener bind address. Defaults to `0.0.0.0`. */
  hostname?: string
  /**
   * TLS bootstrap options forwarded to httpsConfig. `false` runs the daemon as
   * a plain-HTTP gateway: the proxy handler is served on `httpPort` and nothing
   * is bound on `httpsPort` (no redirect, no cert bootstrap, no on-demand
   * ACME). Not available with `workers > 1`.
   */
  https?: boolean | TlsOption
  /**
   * Production per-domain SNI certs (real PEMs on disk). When usable certs are
   * found, the listener serves them per SNI server name instead of the dev
   * self-signed shared cert.
   */
  productionCerts?: ProductionTlsConfig
  /**
   * On-demand TLS: lazily issue real certs for approved unknown hosts via ACME
   * http-01 (served from this daemon's `:80` listener). Opt-in via `enabled`.
   * Seeded with the `productionCerts`/`certsDir` certs already on disk.
   */
  onDemandTls?: OnDemandTlsConfig
  /**
   * LAN production mode: a local Root CA under `dir` signs one leaf for the
   * given hosts / IPs, served per SNI name and as the default TLS context.
   * See {@link LocalCaConfig}.
   */
  localCa?: LocalCaConfig
  /** Memory guard on the live SNI set; see `SharedProxyConfig.maxTlsContexts`. */
  maxTlsContexts?: number
  /**
   * On-demand sites: lazily boot a project's dev server the first time its host
   * is visited and proxy to it (Valet/puma-dev style). Opt-in via `enabled`.
   * Only honored by the single-process daemon (ignored when `workers > 1`).
   */
  onDemandSites?: OnDemandSitesConfig
  /**
   * Directory an external ACME client (e.g. a `tlsx acme:renew --webroot <dir>`
   * cron) drops http-01 challenge tokens into. When set, the `:80` listener
   * serves `/.well-known/acme-challenge/<token>` from `<webroot>/<token>` before
   * redirecting to HTTPS, so certs can be issued/renewed without freeing `:80`.
   * This is independent of `onDemandTls` (which uses an in-memory challenge
   * store) — both are checked, so webroot renewal works even when on-demand TLS
   * is disabled. Omit to disable webroot challenge serving.
   */
  acmeChallengeWebroot?: string
  /** PID-GC interval in ms. Defaults to 5000. */
  gcIntervalMs?: number
  /**
   * Run as a multi-core cluster: a coordinator owns the singletons (lock, certs,
   * DNS, hosts, :80 ACME/redirect) and spawns this many worker processes that
   * bind :443 with `reusePort` and serve traffic. Defaults to 1 (single process).
   * Also settable via `RPX_WORKERS`. On Linux the kernel load-balances accepted
   * connections across workers; on macOS `SO_REUSEPORT` doesn't, so it falls back
   * to effectively one active worker (still correct, just not parallel).
   */
  workers?: number
}

export interface DaemonHandle {
  /** Stop the daemon, drain in-flight, release the lock. */
  stop: () => Promise<void>
  /** Resolves when the daemon has fully shut down. */
  done: Promise<void>
  httpsPort: number
  httpPort: number
  pidPath: string
  /**
   * Pre-warm an on-demand cert for `host` (issue it now if approved & missing,
   * rebuilding the `:443` listener). Resolves `true` if a cert is available
   * afterwards. No-op resolving `false` when on-demand TLS isn't enabled. Lets a
   * tunnel server warm a subdomain's cert at registration time.
   */
  ensureCert: (host: string) => Promise<boolean>
  /**
   * Snapshot of the on-demand sites this daemon is supervising (empty when
   * on-demand sites are disabled, or for the cluster coordinator / workers).
   */
  listSites: () => SiteSnapshot[]
}

const DEFAULT_GC_INTERVAL_MS = 5000

export function getDaemonRpxDir(): string {
  return path.join(homedir(), '.stacks', 'rpx')
}

export function getDaemonPidPath(rpxDir: string = getDaemonRpxDir()): string {
  return path.join(rpxDir, 'daemon.pid')
}

/**
 * Read the PID stored in `daemon.pid`, or `null` if no file / unparseable.
 */
export async function readDaemonPid(rpxDir: string = getDaemonRpxDir()): Promise<number | null> {
  try {
    const raw = await fsp.readFile(getDaemonPidPath(rpxDir), 'utf8')
    const n = Number.parseInt(raw.trim(), 10)
    if (!Number.isFinite(n) || n <= 0)
      return null
    return n
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw err
  }
}

/**
 * True if `daemon.pid` points at a process that is still alive.
 */
export async function isDaemonRunning(rpxDir: string = getDaemonRpxDir()): Promise<boolean> {
  const pid = await readDaemonPid(rpxDir)
  return pid !== null && isPidAlive(pid)
}

const MAX_LOCK_ATTEMPTS = 10

/**
 * Acquire the daemon's single-instance lock by atomically writing a temp file
 * containing our PID and hard-linking it to `daemon.pid`. Unlike `O_CREAT|O_EXCL`
 * followed by a separate `write()`, a hard-link guarantees `daemon.pid` NEVER
 * appears as a 0-byte empty file to concurrent readers. Bounded retries prevent
 * infinite loops if the stale file cannot be unlinked.
 */
export async function acquireDaemonLock(rpxDir: string = getDaemonRpxDir()): Promise<string> {
  await fsp.mkdir(rpxDir, { recursive: true })
  const pidPath = getDaemonPidPath(rpxDir)
  const tmpPath = `${pidPath}.tmp.${process.pid}.${randomUUID()}`

  await fsp.writeFile(tmpPath, `${process.pid}\n`, { encoding: 'utf8', mode: 0o644 })
  try {
    for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt++) {
      try {
        await fsp.link(tmpPath, pidPath)
        return pidPath
      }
      catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'EEXIST') {
          // On filesystems without hard-link support (e.g. certain virtual FS),
          // fall back to atomic 'wx' creation.
          if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
            try {
              const fh = await fsp.open(pidPath, 'wx')
              try {
                await fh.write(`${process.pid}\n`)
              }
              finally {
                await fh.close()
              }
              return pidPath
            }
            catch (wxErr) {
              if ((wxErr as NodeJS.ErrnoException).code !== 'EEXIST')
                throw wxErr
            }
          }
          else {
            throw err
          }
        }
      }

      // File exists — figure out whether it's a real owner or a stale leftover.
      const existing = await readDaemonPid(rpxDir)
      if (existing !== null && isPidAlive(existing))
        throw new Error(`rpx daemon already running (pid=${existing})`)

      // Stale: remove and retry.
      await fsp.unlink(pidPath).catch(() => {})
      if (attempt > 0)
        await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error(`failed to acquire rpx daemon lock at ${pidPath} after ${MAX_LOCK_ATTEMPTS} attempts`)
  }
  finally {
    await fsp.unlink(tmpPath).catch(() => {})
  }
}

/**
 * Release the daemon lock file. When `expectedPid` is provided, only unlinks if
 * the file still references that PID (or is dead/unparseable), preventing an
 * exiting process from deleting a newer daemon's lock.
 */
export async function releaseDaemonLock(rpxDir: string = getDaemonRpxDir(), expectedPid?: number): Promise<void> {
  const pidPath = getDaemonPidPath(rpxDir)
  if (expectedPid !== undefined) {
    const current = await readDaemonPid(rpxDir).catch(() => null)
    if (current !== null && current !== expectedPid && isPidAlive(current))
      return
  }
  await fsp.unlink(pidPath).catch(() => {})
}

/**
 * Default module-level upstream pool cache used by `entryToRoute` when callers
 * (such as unit tests) do not pass an instance-scoped cache. Daemon instances
 * pass their own private Map so concurrent in-process daemons never clobber
 * each other's pools on shutdown.
 */
const registryUpstreamPools = new Map<string, UpstreamPool>()

/**
 * Drop cached pools for entries no longer present in the registry (and stop
 * their active-health-check timers) so a removed/renamed route's pool doesn't
 * leak forever.
 */
function pruneRegistryUpstreamPools(liveIds: Set<string>, cache: Map<string, UpstreamPool> = registryUpstreamPools): void {
  for (const [id, pool] of cache) {
    if (!liveIds.has(id)) {
      stopHealthChecks(pool)
      cache.delete(id)
    }
  }
}

/**
 * Whether `pool`'s upstream URLs, weights, strategy, and health-check settings
 * still match what `(from, loadBalancer)` currently resolves to.
 */
function poolMatchesConfig(pool: UpstreamPool, from: RegistryEntry['from'], loadBalancer?: RegistryEntry['loadBalancer']): boolean {
  const expected = createUpstreamPool(from ?? 'localhost:1', loadBalancer)
  if (pool.strategy !== expected.strategy)
    return false
  if (pool.upstreams.length !== expected.upstreams.length)
    return false
  for (let i = 0; i < expected.upstreams.length; i++) {
    if (pool.upstreams[i]!.url !== expected.upstreams[i]!.url)
      return false
    if (pool.upstreams[i]!.weight !== expected.upstreams[i]!.weight)
      return false
  }
  const a = pool.healthCheck
  const b = expected.healthCheck
  return a.enabled === b.enabled
    && a.path === b.path
    && a.interval === b.interval
    && a.timeout === b.timeout
    && a.healthyThreshold === b.healthyThreshold
    && a.unhealthyThreshold === b.unhealthyThreshold
}

/**
 * Translate a registry entry into the routing shape consumed by the proxy
 * fetch handler. The entry's `from` is normalized to `host:port`, or (for a
 * multi-upstream `from`) load-balanced via a per-entry-id cached pool.
 *
 * Exported for tests, which exercise the entry-id-keyed pool cache/reconcile
 * logic directly rather than through a full daemon + live HTTP round trip.
 */
export function entryToRoute(
  entry: RegistryEntry,
  poolCache: Map<string, UpstreamPool> = registryUpstreamPools,
): ProxyRoute {
  const cleanUrls = entry.cleanUrls ?? false
  const basePath = normalizePathPrefix(entry.path)
  const auth = resolveAuth(entry.auth)
  const trustedProxies = resolveTrustedProxies(entry.trustedProxies)
  if (entry.redirect) {
    return {
      redirect: resolveRedirect(entry.redirect),
      cleanUrls,
      basePath,
      auth,
    }
  }
  if (entry.static) {
    return {
      static: resolveStaticRoute(entry.static, cleanUrls),
      cleanUrls,
      imgx: resolveImgx(entry.imgx),
      scan: resolveScan(entry.scan),
      basePath,
      auth,
    }
  }
  const from = entry.from ?? 'localhost:1'
  const primaryFrom = primaryUpstreamUrl(from)
  const fromUrl = new URL(/^https?:\/\//i.test(primaryFrom) ? primaryFrom : `http://${primaryFrom}`)

  let pool = poolCache.get(entry.id)
  // A registry entry keeps its `id` across in-place edits (e.g. `from`, weights,
  // strategy, or health-check settings change). Rebuild any stale pool.
  if (pool && !poolMatchesConfig(pool, from, entry.loadBalancer)) {
    stopHealthChecks(pool)
    pool = undefined
  }
  if (!pool) {
    pool = createUpstreamPool(from, entry.loadBalancer)
    startHealthChecks(pool)
    poolCache.set(entry.id, pool)
  }

  return {
    sourceHost: fromUrl.host,
    upstreamPool: pool,
    cleanUrls,
    changeOrigin: entry.changeOrigin ?? false,
    imgx: resolveImgx(entry.imgx),
    scan: resolveScan(entry.scan),
    pathRewrites: entry.pathRewrites,
    basePath,
    auth,
    trustedProxies,
  }
}

/**
 * Bootstrap the daemon's TLS material. Reuses the persisted Root CA and any
 * existing trusted host cert; mints fresh ones if none exist.
 *
 * The host cert SAN list includes every hostname in the registry (e.g.
 * `postline.localhost`, `api.postline.localhost`). Chrome does not treat
 * `*.localhost` as matching `<app>.localhost`, so those names must be explicit.
 */
function pickPrimaryRegistryHost(hosts: string[]): string {
  const appHost = hosts.find(h => !/^api\./.test(h) && !/^docs\./.test(h) && !/^dashboard\./.test(h))
  return appHost ?? hosts[0] ?? 'rpx.localhost'
}

async function bootstrapTls(opts: DaemonOptions, registryDir: string, extraHosts: string[] = [], force = false): Promise<SSLConfig> {
  const entries = await readAll(registryDir, opts.verbose)
  // `extraHosts` covers on-demand sites that are booting but haven't published a
  // registry route yet — so their "starting…" splash is served with a cert that
  // already names them (no browser warning before the app even loads).
  const registryHosts = [...new Set([...entries.map(e => e.to).filter(Boolean), ...extraHosts])]
  const primary = pickPrimaryRegistryHost(registryHosts)
  const hostnames = [...new Set([primary, ...registryHosts, 'rpx.localhost'])]

  const proxyOpts = buildRegistryTlsProxyOptions(registryHosts, primary, opts.verbose)
  if (typeof opts.https === 'object' && typeof proxyOpts.https === 'object')
    proxyOpts.https = { ...proxyOpts.https, ...opts.https }

  const resolvedCertPath = typeof proxyOpts.https === 'object' && proxyOpts.https.certPath
    ? proxyOpts.https.certPath
    : SHARED_DEV_HOST_CERT_PATH

  let sslConfig = await checkExistingCertificates(proxyOpts)
  // `force` regenerates even when the coverage check passes — needed for on-demand
  // hosts, because the dev cert's `*.localhost` wildcard makes the check think a
  // new `<app>.localhost` is already covered, yet Chrome rejects `*.localhost` and
  // demands an EXPLICIT per-host SAN. Forcing adds the host name literally.
  if (sslConfig && (force || !certIncludesSanHostnames(resolvedCertPath, hostnames))) {
    debugLog('daemon', `regenerating shared cert for host(s): ${hostnames.join(', ')}`, opts.verbose)
    clearSslConfigCache()
    sslConfig = null
  }

  if (!sslConfig) {
    debugLog('daemon', 'no usable cert on disk, generating one via tlsx', opts.verbose)
    await generateCertificate({ ...proxyOpts, forceRegenerate: true } as ProxyOptions & { forceRegenerate?: boolean })
    sslConfig = await checkExistingCertificates(proxyOpts)
  }
  if (!sslConfig)
    throw new Error('failed to bootstrap TLS for rpx daemon')
  return sslConfig
}

/**
 * Binding :443/:80 requires root. When the daemon is launched as a normal user
 * (the common case — `./buddy dev`), re-exec it through `sudo` so the elevated
 * copy can bind the privileged ports. HOME/PATH are forwarded explicitly (via
 * `env`) so the root daemon reads the *user's* `~/.stacks/rpx` state, certs and
 * registry instead of root's home. The password is fed on stdin only — never
 * placed in argv — so it can't leak via `ps`, and the root daemon doesn't need
 * it (it can already sudo).
 *
 * Returns a launcher handle: this unprivileged process has done its job once
 * the elevated daemon has written its pid, so `done` resolves immediately and
 * the launcher exits, leaving the root daemon running independently (its pid
 * file is how everyone else finds it).
 */
async function elevateDaemonToRoot(
  rpxDir: string,
  httpsPort: number,
  httpPort: number,
  verbose: boolean,
): Promise<DaemonHandle> {
  const sudoPassword = process.env.SUDO_PASSWORD
  const home = process.env.HOME ?? homedir()
  const inner = [process.execPath, ...process.argv.slice(1)]
  const forwardedEnv = [`HOME=${home}`, `PATH=${process.env.PATH ?? ''}`]
  if (verbose)
    forwardedEnv.push('RPX_VERBOSE=1')
  // Forward rpx/Stacks-rpx config env so on-demand-site overrides
  // (e.g. STACKS_RPX_SITE_ROOTS) survive the privileged re-exec — sudo otherwise
  // drops the environment. Passed as `env KEY=VAL` argv, so no shell-quoting risk.
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'RPX_VERBOSE' && /^(?:RPX_|STACKS_RPX_)/.test(key))
      forwardedEnv.push(`${key}=${value}`)
  }

  // `sudo -S` reads the password from stdin; `-n` (no password) relies on a
  // cached credential. Either way we never block on an interactive prompt.
  const sudoArgs = sudoPassword
    ? ['-S', '-p', '', 'env', ...forwardedEnv, '--', ...inner]
    : ['-n', 'env', ...forwardedEnv, '--', ...inner]

  debugLog('daemon', `elevating daemon via sudo for privileged ports ${httpsPort}/${httpPort}`, verbose)
  const child = nodeSpawn('sudo', sudoArgs, {
    detached: true,
    stdio: [sudoPassword ? 'pipe' : 'ignore', 'ignore', 'ignore'],
  })

  let spawnError: Error | null = null
  let sudoExitCode: number | null = null
  child.once('error', (err) => { spawnError = err })
  child.once('exit', (code) => { sudoExitCode = code ?? 0 })

  if (sudoPassword && child.stdin) {
    child.stdin.on('error', () => {})
    child.stdin.write(`${sudoPassword}\n`)
    child.stdin.end()
  }
  child.unref()

  const pidPath = getDaemonPidPath(rpxDir)
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (spawnError)
      throw spawnError
    const pid = await readDaemonPid(rpxDir)
    if (pid !== null && isPidAlive(pid)) {
      if (verbose)
        log.success(`rpx daemon elevated to root (pid=${pid}, https on :${httpsPort})`)
      return {
        httpsPort,
        httpPort,
        pidPath,
        done: Promise.resolve(),
        stop: async () => {
          // The daemon is root-owned; a normal user can't signal it. `./buddy
          // dev` intentionally leaves the shared daemon running across sessions.
          try { process.kill(pid, 'SIGTERM') }
          catch { /* EPERM — root-owned shared daemon */ }
        },
        // On-demand issuance runs inside the elevated child's own runDaemon
        // handle; this caller-side stub can't reach it directly.
        ensureCert: () => Promise.resolve(false),
        // The supervisor lives in the elevated child too; not reachable here.
        listSites: () => [],
      }
    }
    // sudo exits fast when auth fails; while the daemon runs it stays alive.
    if (sudoExitCode !== null && sudoExitCode !== 0) {
      throw new Error(
        `rpx daemon could not elevate to bind :${httpsPort} (sudo exited ${sudoExitCode}). `
        + 'Set SUDO_PASSWORD in .env or run `sudo -v` first.',
      )
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  if (child.pid) {
    try { process.kill(child.pid, 'SIGTERM') }
    catch {}
  }
  throw new Error(`rpx daemon failed to elevate within 15000ms (rpxDir=${rpxDir})`)
}

/**
 * Start the daemon. Returns a handle that resolves `done` once the daemon has
 * cleanly shut down (signal received and listeners closed).
 *
 * The promise itself resolves as soon as the daemon is *ready* — i.e. both
 * listeners are bound and the initial routing table is populated. Use
 * `handle.done` for the lifetime promise.
 */
let crashGuardsInstalled = false

/**
 * A reverse proxy must outlive a single bad request. A stray uncaught exception
 * or unhandled rejection — a malformed upstream response, a registry-watcher
 * callback bug, a `void`-ed promise — would otherwise crash the whole daemon and
 * drop :443 for *every* host behind it. Log and keep serving; systemd still
 * restarts a genuinely fatal exit, but one bad request no longer takes the
 * gateway down. Idempotent so the worker/coordinator entry points can each call
 * it without stacking duplicate handlers.
 */
const CRASH_WINDOW_MS = 10_000
const MAX_CRASHES_PER_WINDOW = 20

function installDaemonCrashGuards(): void {
  if (crashGuardsInstalled)
    return
  crashGuardsInstalled = true
  const crashTimestamps: number[] = []
  const recordCrash = (kind: string, detail: string): void => {
    const now = Date.now()
    crashTimestamps.push(now)
    while (crashTimestamps.length > 0 && now - crashTimestamps[0]! > CRASH_WINDOW_MS)
      crashTimestamps.shift()
    if (crashTimestamps.length > MAX_CRASHES_PER_WINDOW) {
      log.error(`rpx daemon: fatal crash loop (${crashTimestamps.length} ${kind}s in ${CRASH_WINDOW_MS / 1000}s); exiting so supervisor can restart: ${detail}`)
      process.exit(1)
    }
    log.error(`rpx daemon: ${kind} (continuing): ${detail}`)
  }
  process.on('uncaughtException', (err) => {
    recordCrash('uncaught exception', (err as Error)?.stack ?? String(err))
  })
  process.on('unhandledRejection', (reason) => {
    recordCrash('unhandled rejection', reason instanceof Error ? (reason.stack ?? reason.message) : String(reason))
  })
}

/** Gracefully drain a Bun server with a bounded deadline before force-closing. */
async function drainServer(server: ReturnType<typeof Bun.serve> | null, graceMs = 3000): Promise<void> {
  if (!server)
    return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve(server.stop(false)),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          try {
            server.stop(true)
          }
          catch {}
          resolve()
        }, graceMs)
        timer.unref?.()
      }),
    ])
  }
  catch {
    try {
      server.stop(true)
    }
    catch {}
  }
  finally {
    if (timer)
      clearTimeout(timer)
  }
}

/** Build HostRoutes safely so one malformed registry entry never freezes healthy routes. */
function safeBuildHostRoutes(
  entries: RegistryEntry[],
  upstreamPools: Map<string, UpstreamPool>,
  verbose?: boolean,
): HostRoutes<ProxyRoute> {
  const valid: Array<{ host: string, path?: string, route: ProxyRoute }> = []
  for (const e of entries) {
    try {
      valid.push({ host: e.to, path: e.path, route: entryToRoute(e, upstreamPools) })
    }
    catch (err) {
      log.warn(`rpx daemon: skipping malformed registry entry "${e.id}": ${(err as Error).message}`)
      debugLog('daemon', `skipped registry entry ${e.id}: ${err}`, verbose)
    }
  }
  return buildHostRoutes(valid)
}

/**
 * The daemon's gate for reactive issuance from a plaintext hit: the same
 * {@link reactiveIssuanceAllowed} the gateway (`startProxies`) applies, so a
 * host covered by a loaded wildcard route certificate (deeper names included)
 * never spends the domain's Let's Encrypt quota, and an unrouted host is not
 * issued for. One difference: with on-demand sites an unrouted host may be a
 * site about to boot, so it stays eligible unless a wildcard route covers it.
 */
export function daemonReactiveIssuanceAllowed(
  hostname: string,
  routeHosts: Set<string>,
  hasServerName: (name: string) => boolean,
  onDemandSites = false,
): boolean {
  if (reactiveIssuanceAllowed(hostname, routeHosts, hasServerName))
    return true
  return onDemandSites && ![...routeHosts].some(pattern => matchesWildcard(hostname, pattern))
}

/**
 * Parse and validate an HTTP Host header for safe HTTPS redirect construction.
 * Preserves bracketed IPv6 literals (`[::1]:8080` → `[::1]`) and rejects
 * invalid/injected host strings (slashes, `@`, whitespace, CR/LF, etc.).
 */
function parseSafeRedirectHost(rawHost: string): string | null {
  const trimmed = rawHost.trim()
  if (!trimmed || trimmed.length > 255)
    return null
  // Reject any characters that could inject path, userinfo, query, fragment, or headers.
  if (/[\s/@\\?#\r\n]/.test(trimmed))
    return null
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    if (end <= 1)
      return null
    const literal = trimmed.slice(1, end)
    if (!/^[0-9a-f:.]+$/i.test(literal))
      return null
    const rest = trimmed.slice(end + 1)
    if (rest && !/^:\d{1,5}$/.test(rest))
      return null
    return `[${literal}]`
  }
  const colonIdx = trimmed.indexOf(':')
  const host = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)
  if (colonIdx !== -1 && !/^\d{1,5}$/.test(trimmed.slice(colonIdx + 1)))
    return null
  if (!host || !/^[a-z0-9.-]+$/i.test(host) || host.startsWith('-') || host.includes('..'))
    return null
  return host
}

/**
 * Bind a Bun server, falling back to `0.0.0.0` when the default dual-stack `::`
 * address is unsupported on an IPv4-only host.
 */
function serveDualStack(
  options: Parameters<typeof Bun.serve>[0],
  hostnameIsDefault: boolean,
  verbose?: boolean,
): ReturnType<typeof Bun.serve> {
  try {
    return Bun.serve(options)
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const unsupported = /EAFNOSUPPORT|EADDRNOTAVAIL|address family/i.test(message)

    if (!hostnameIsDefault || (options as { hostname?: string }).hostname !== '::' || !unsupported)
      throw error

    debugLog('daemon', `no IPv6 on this host (${message}); binding 0.0.0.0`, verbose)
    return Bun.serve({ ...options, hostname: '0.0.0.0' } as Parameters<typeof Bun.serve>[0])
  }
}

/** Detach a signal handler defensively (tolerating stubbed `process` in tests). */
function detachSignal(event: NodeJS.Signals, handler: (...args: any[]) => void): void {
  const remove = (process as Partial<NodeJS.Process>).removeListener ?? (process as Partial<NodeJS.Process>).off
  if (typeof remove === 'function')
    remove.call(process, event, handler)
}

/**
 * The shared `:80` handler: serve ACME http-01 challenges, kick off on-demand
 * issuance for an approved-but-uncovered host, then 301 to HTTPS. The request
 * target is parsed defensively — scanners constantly send malformed/relative
 * targets, and a thrown `new URL` would reject the fetch handler and make Bun
 * drop the connection with no response. A bad target becomes a 400 instead.
 * `shouldEnsureCert` gates that issuance (see {@link daemonReactiveIssuanceAllowed}).
 */
export function handleHttpRedirect(
  req: Request,
  onDemand: OnDemandCertManager | null,
  acmeChallengeWebroot?: string,
  shouldEnsureCert?: (host: string) => boolean,
  httpsPort = 443,
): Response {
  let u: URL
  try {
    u = new URL(req.url)
  }
  catch {
    return new Response('Bad Request', { status: 400 })
  }
  const host = parseSafeRedirectHost(req.headers.get('host') ?? u.hostname)
  if (!host)
    return new Response('Bad Request', { status: 400 })

  if (u.pathname.startsWith('/.well-known/acme-challenge/')) {
    // On-demand TLS (rpx's own ACME client) keeps its tokens in memory.
    if (onDemand) {
      const keyAuth = onDemand.challengeStore.handlePath(u.pathname)
      if (keyAuth !== undefined)
        return new Response(keyAuth, { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    // An external `tlsx acme:renew --webroot` drops tokens on disk. Serve those
    // too, independent of on-demand TLS, so webroot renewal works with no cert
    // manager running. Only redirect a challenge request once BOTH stores miss.
    if (acmeChallengeWebroot) {
      const keyAuth = readAcmeChallenge(acmeChallengeWebroot, u.pathname)
      if (keyAuth != null)
        return new Response(keyAuth, { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    if (onDemand)
      return new Response('challenge not found', { status: 404 })
  }

  // First plaintext hit for an approved-but-uncovered host: kick off issuance so
  // the cert exists for the subsequent HTTPS request (don't block the redirect).
  const lookupHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (onDemand && !onDemand.hasCert(lookupHost) && (!shouldEnsureCert || shouldEnsureCert(lookupHost)))
    onDemand.ensureCert(lookupHost).catch(() => {})

  const authority = httpsPort > 0 && httpsPort !== 443 ? `${host}:${httpsPort}` : host
  const safePath = u.pathname.startsWith('//') ? `/${u.pathname.replace(/^\/+/, '')}` : u.pathname
  return new Response(null, {
    status: 301,
    headers: { Location: `https://${authority}${safePath}${u.search}` },
  })
}

// `opts` IS used throughout; pickier's no-unused-vars mis-fires on this fn after
// the on-demand serve refactor (its --fix would wrongly rename to `_opts`).
// eslint-disable-next-line pickier/no-unused-vars
export async function runDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  installDaemonCrashGuards()
  const verbose = opts.verbose ?? false
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  const registryDir = opts.registryDir ?? path.join(rpxDir, 'registry.d')
  const httpsPort = opts.httpsPort ?? 443
  const httpPort = opts.httpPort ?? 80
  // `https: false`: plain HTTP on `httpPort`, nothing on `httpsPort`.
  const plainHttp = opts.https === false
  // Config validation before the lock, the ports, or any cert work.
  if (opts.localCa)
    resolveLocalCaConfig(opts.localCa, opts.onDemandTls)
  /*
   * Dual-stack by default.
   *
   * `0.0.0.0` is IPv4 only, so a site behind rpx was unreachable from an
   * IPv6-only client even on a box with a global v6 address — and the failure
   * is invisible from anywhere with working IPv4: the operator can open the
   * site, the visitor cannot. `::` accepts both families on Linux (v6only is
   * off by default), and `serveDualStack` falls back to `0.0.0.0` on a host
   * without IPv6 rather than refusing to start.
   *
   * An explicit `hostname` from the caller is left exactly as given: someone
   * who asked to bind one address meant it.
   */
  const hostname = opts.hostname ?? '::'
  const hostnameIsDefault = opts.hostname == null
  const gcIntervalMs = opts.gcIntervalMs ?? DEFAULT_GC_INTERVAL_MS

  // A spawned cluster worker (RPX_DAEMON_WORKER=1) serves :443 only and is
  // configured entirely via RPX_WORKER_* env (set by the coordinator). Handled
  // before the privileged-port check because a worker never self-elevates — it
  // inherits the coordinator's privileges and gets its port from env.
  if (process.env.RPX_DAEMON_WORKER === '1') {
    return runDaemonWorker({
      rpxDir: process.env.RPX_WORKER_RPXDIR ?? rpxDir,
      registryDir: process.env.RPX_WORKER_REGISTRYDIR ?? registryDir,
      httpsPort: Number.parseInt(process.env.RPX_WORKER_HTTPSPORT ?? '', 10) || httpsPort,
      hostname: process.env.RPX_WORKER_HOSTNAME ?? hostname,
      verbose: process.env.RPX_WORKER_VERBOSE === '1' || verbose,
    })
  }

  // Privileged ports need root. If we were launched unprivileged (the usual
  // `./buddy dev` case), re-exec through sudo and hand off to the elevated
  // copy — it becomes the real daemon. Tests inject high ports and so skip this.
  const needsPrivilegedPort = (!plainHttp && httpsPort > 0 && httpsPort < 1024) || (httpPort > 0 && httpPort < 1024)
  const alreadyRoot = typeof process.getuid === 'function' && process.getuid() === 0
  if (process.platform !== 'win32' && needsPrivilegedPort && !alreadyRoot)
    return elevateDaemonToRoot(rpxDir, httpsPort, httpPort, verbose)

  // Cluster coordinator: owns the singletons and spawns N workers that bind :443.
  const workers = Math.max(1, opts.workers ?? (Number.parseInt(process.env.RPX_WORKERS ?? '', 10) || 1))
  if (workers > 1) {
    if (plainHttp)
      throw new Error('rpx daemon: https: false is not supported with workers > 1 (the cluster shares the HTTPS port only); run a single process')
    if (httpsPort === 0)
      throw new Error('rpx daemon: ephemeral httpsPort=0 is not supported with workers > 1; pass an explicit port')
    if (opts.onDemandSites?.enabled)
      log.warn('rpx: on-demand sites are not supported in cluster mode (workers > 1); ignoring')
    return runDaemonCoordinator(opts, { rpxDir, registryDir, httpsPort, httpPort, hostname, hostnameIsDefault, verbose, gcIntervalMs, workers })
  }

  const pidPath = await acquireDaemonLock(rpxDir)

  // Instance-scoped upstream pool cache so concurrent in-process daemons
  // never interfere with each other's pools or health-check timers.
  const upstreamPools = new Map<string, UpstreamPool>()

  // Module-scoped state so the watcher and fetch handler share one routing view.
  // Routing table keyed by host pattern; each host owns an ordered list of
  // path-scoped routes. Lookup prefers an exact host match, then the
  // most-specific `*.suffix` wildcard (see `matchHostList`); within a host the
  // longest matching path prefix wins (see `matchHostRoute`).
  let routingTable: HostRoutes<ProxyRoute> = new Map()
  let supervisor: SiteSupervisor | null = null
  const getRoute = (host: string, pathname: string): ProxyRoute | undefined => {
    const route = matchHostRoute(routingTable, host, pathname)
    if (route && supervisor)
      supervisor.touch(host)
    return route
  }

  function rebuild(entries: RegistryEntry[]): void {
    routingTable = safeBuildHostRoutes(entries, upstreamPools, verbose)
    pruneRegistryUpstreamPools(new Set(entries.map(e => e.id)), upstreamPools)
    const hosts = Array.from(routingTable.keys())
    debugLog('daemon', `routing table now covers ${hosts.length} host(s): ${hosts.join(', ') || '<empty>'}`, verbose)
  }

  let httpsServer: ReturnType<typeof Bun.serve> | null = null
  let httpServer: ReturnType<typeof Bun.serve> | null = null

  try {
    // Initial GC + load before binding so the very first request finds a route.
    await gcStaleEntries(registryDir, verbose).catch((err) => {
      debugLog('daemon', `initial gc failed: ${err}`, verbose)
    })
    // Reap rpx-owned /etc/hosts lines whose dev-session owner is gone; they
    // outrank DNS, so a leftover line hijacks the domain even after the
    // registry entry and resolver file are cleaned up.
    await removeStaleRpxHosts({ verbose }).catch((err) => {
      debugLog('daemon', `stale hosts GC on start failed: ${err}`, verbose)
    })
    const initialEntries = await readAll(registryDir, verbose)
    rebuild(initialEntries)

    await reconcileStaleDevelopmentDns({ rpxDir, verbose }).catch((err) => {
      debugLog('daemon', `DNS reconcile on start failed: ${err}`, verbose)
    })
    await syncDevelopmentDnsFromRegistry(initialEntries, { rpxDir, verbose, ownerPid: process.pid }).catch((err) => {
      debugLog('daemon', `DNS setup on start failed: ${err}`, verbose)
    })

    // Production per-domain SNI: serve real PEM certs (e.g. Let's Encrypt) keyed
    // by server name on the one listener. Falls back to the dev shared cert when
    // no usable production certs are configured.
    let sniTls: Array<{ serverName: string, cert: string, key: string }> = []
    if (opts.productionCerts && !plainHttp) {
      sniTls = await buildSniTlsConfig(opts.productionCerts, verbose)
      if (verbose && sniTls.length > 0)
        log.info(`SNI: serving ${sniTls.length} real cert(s): ${sniTls.map(e => e.serverName).join(', ')}`)
    }
    // LAN production mode: the local-CA leaf goes first in the SNI set (so the
    // memory cap can never drop it) and doubles as the default context for
    // connections that send no SNI (an IP-literal URL).
    let defaultTls: DefaultTlsContext | null = null
    if (opts.localCa && !plainHttp) {
      const local = await ensureLocalCa(opts.localCa, { verbose, onDemandTls: opts.onDemandTls })
      const localHosts = new Set(local.entries.map(e => e.serverName))
      sniTls = [...local.entries, ...sniTls.filter(e => !localHosts.has(e.serverName))]
      defaultTls = local.defaultTls
      if (verbose)
        log.info(`Local CA: ${local.leafMinted ? `minted leaf (${local.renewalReason})` : 'reusing leaf'} for ${[...localHosts].join(', ')}; valid until ${local.notAfter.toISOString()}`)
    }
    // Real certs: a name none of them matches gets a neutral certificate, never
    // whichever tenant's certificate Bun would otherwise default to.
    if (!defaultTls && !plainHttp && (sniTls.length > 0 || opts.onDemandTls?.enabled))
      defaultTls = await fallbackTlsContext(verbose)

    // On-demand sites (opt-in): when a request finds no live route, resolve the
    // host to a project, boot its dev server, and hold the request behind a
    // "starting…" splash until the freshly-published route goes live.
    // Hosts whose on-demand site is booting (but hasn't published a route yet) —
    // included in the dev cert SAN so their splash has a valid certificate.
    const onDemandCertHosts = new Set<string>()
    let onNoRoute: OnNoRoute | undefined
    if (opts.onDemandSites?.enabled) {
      supervisor = new SiteSupervisor({
        resolver: createSiteResolver(opts.onDemandSites),
        registryDir,
        rpxDir,
        verbose,
        startupTimeoutMs: opts.onDemandSites.startupTimeoutMs,
        // The routing table is rebuilt in place on every registry change; the
        // closure reads the current value so "is this host live yet?" stays fresh.
        isHostRoutable: host => matchHostList(routingTable, host) !== undefined,
        // Cover a booting host in the dev cert before its route exists.
        onSiteActivating: (host) => { void ensureHostInDevCert(host) },
      })
      onNoRoute = async (host, _pathname, req) => {
        const status = await supervisor!.onRequest(host, req)
        switch (status.kind) {
          case 'ready':
            return { retry: true }
          case 'starting':
            return renderStartingPage({ host: status.host, sinceMs: status.sinceMs, logTail: status.logTail })
          case 'failed':
            onDemandCertHosts.delete(host.toLowerCase())
            return renderFailedPage({ host: status.host, error: status.error, logTail: status.logTail })
          case 'unknown':
          default:
            return undefined
        }
      }
      if (verbose)
        log.info('rpx: on-demand sites enabled')
    }

    const fetchHandler = createProxyFetchHandler(getRoute, verbose, onNoRoute)
    const wsHandler = createProxyWebSocketHandler(verbose)

    // Bootstrap the dev shared cert once when there's no real SNI set, so a single
    // SNI listener with on-demand can still answer hosts that aren't covered yet.
    let devSslConfig: SSLConfig | null = null
    if (!plainHttp && sniTls.length === 0)
      devSslConfig = await bootstrapTls(opts, registryDir)

    // On-demand TLS manager (opt-in). Holds the live SNI set; lazily issues real
    // certs for approved unknown hosts via ACME http-01 served from our :80
    // listener (Bun can't issue at handshake time — see on-demand.ts header).
    const onDemandCfg = opts.onDemandTls
    const onDemand: OnDemandCertManager | null = onDemandCfg?.enabled && !plainHttp
      ? new OnDemandCertManager({
          config: onDemandCfg,
          certsDir: onDemandCfg.certsDir ?? opts.productionCerts?.certsDir ?? path.join(rpxDir, 'on-demand-certs'),
          initial: sniTls,
          verbose,
          // A supervised production process restarts after the PEM is safely on
          // disk. Local foreground use keeps the sub-second in-process rebind.
          onCertAdded: (entries) => {
            if (resolveCertificateReloadStrategy() === 'restart') {
              debugLog('on-demand', 'certificate installed; restarting supervised gateway to reload TLS', verbose)
              setTimeout(() => process.kill(process.pid, 'SIGTERM'), 10).unref()
            }
            else {
              void rebuildTls(entries)
            }
          },
        })
      : null

    /** Build the TLS option for Bun.serve from the current SNI set (or dev cert). */
    function tlsFor(entries: Array<{ serverName: string, cert: string, key: string }>): Bun.TLSOptions | Bun.TLSOptions[] {
      if (entries.length > 0)
        return buildListenerTls({ sni: entries, defaultTls, maxTlsContexts: opts.maxTlsContexts, verbose })
      // No real certs: fall back to the dev self-signed shared cert.
      return withLowMemoryTls({
        key: devSslConfig!.key,
        cert: devSslConfig!.cert,
        ca: devSslConfig!.ca,
        requestCert: false,
        rejectUnauthorized: false,
      })
    }

    /** (Re)create the :443 listener. Factored so on-demand can rebuild it. */
    function serveHttps(entries: Array<{ serverName: string, cert: string, key: string }>): ReturnType<typeof Bun.serve> {
      const tls = tlsFor(entries)
      return serveDualStack({
        maxRequestBodySize: proxyMaxRequestBodySize(),
        idleTimeout: proxyIdleTimeout(),
        port: httpsPort,
        hostname,
        // Opt-in (RPX_REUSE_PORT): multi-instance :443 sharing on Linux. Off by
        // default — see shouldReusePort(). rpx never spawns its own cluster.
        reusePort: shouldReusePort(),
        tls,
        // Opt-in (RPX_HTTP2): h2 over ALPN beside HTTP/1.1. See shouldServeHttp2().
        ...http2ServeOptions(tls),
        fetch(req: Request, server: unknown) {
          return fetchHandler(req, server as ProxyServerLike)
        },
        websocket: wsHandler,
        error(err: Error) {
          debugLog('daemon', `https server error: ${err}`, verbose)
          return new Response(`Server Error: ${err.message}`, { status: 500 })
        },
      }, hostnameIsDefault, verbose)
    }

    const registryHostsForTls = (entries: RegistryEntry[]) =>
      [...new Set(entries.map(e => e.to).filter(Boolean))]

    const devSanHosts = (entries: RegistryEntry[]) => {
      // Prune any on-demand cert hosts that are no longer tracked by the supervisor
      // and not in the registry, preventing unbounded SAN growth.
      if (supervisor) {
        const activeSites = new Set(supervisor.list().map(s => s.host.toLowerCase()))
        for (const h of onDemandCertHosts) {
          if (!activeSites.has(h))
            onDemandCertHosts.delete(h)
        }
      }
      return [...new Set([...registryHostsForTls(entries), ...onDemandCertHosts, 'rpx.localhost'])].sort()
    }

    const devTlsEntries = (entries: RegistryEntry[]) => {
      if (!devSslConfig)
        return sniTls
      return devSslToSniEntries(devSanHosts(entries), devSslConfig)
    }

    let lastDevSanKey = devSanHosts(initialEntries).join(',')

    httpsServer = plainHttp
      ? null
      : serveHttps(
          onDemand
            ? onDemand.sniEntries()
            : (sniTls.length > 0 ? sniTls : devTlsEntries(initialEntries)),
        )

    // Single-flight rebuild state. Concurrent on-demand issuances must never run
    // two `stop(false)`/`serveHttps()` swaps at once (they'd race the `httpsServer`
    // reference and could leave :443 unbound or serving a stale SNI set). Instead
    // we record the newest desired set and let one in-flight rebuild converge to it.
    let rebuildLatest: Array<{ serverName: string, cert: string, key: string }> | null = null
    let rebuilding = false

    async function rebuildTls(entries: Array<{ serverName: string, cert: string, key: string }>): Promise<void> {
      if (stopped || plainHttp)
        return
      rebuildLatest = entries // newest desired SNI set
      if (rebuilding)
        return // an in-flight rebuild will pick up `rebuildLatest` and converge
      rebuilding = true
      try {
        while (!stopped && rebuildLatest) {
          const target = rebuildLatest
          rebuildLatest = null
          debugLog('daemon', `rebuilding :443 with ${target.length} SNI cert(s)`, verbose)
          const prevServer = httpsServer
          httpsServer = null
          await drainServer(prevServer, 2000)
          let lastErr: unknown
          let rebound = false
          const REBIND_MAX_ATTEMPTS = 60
          const REBIND_BACKOFF_CAP_MS = 500
          for (let attempt = 0; !stopped && !rebound; attempt++) {
            try {
              httpsServer = serveHttps(target)
              rebound = true
              break
            }
            catch (err) {
              // EADDRINUSE while the old socket releases — back off and retry.
              lastErr = err
              if (attempt >= REBIND_MAX_ATTEMPTS)
                break
              await new Promise(resolve => setTimeout(resolve, Math.min(25 * 2 ** Math.min(attempt, 4), REBIND_BACKOFF_CAP_MS)))
            }
          }
          if (!rebound)
            log.error(`rpx: CRITICAL — could not rebind :443 after ${REBIND_MAX_ATTEMPTS} attempts issuing cert; HTTPS unbound until the next cert event or a gateway restart: ${(lastErr as Error)?.message}`)
        }
      }
      finally {
        rebuilding = false
      }
    }

    const boundHttpsPort = httpsServer && typeof httpsServer.port === 'number' ? httpsServer.port : (plainHttp ? 0 : httpsPort)

    if (plainHttp) {
      // Plain-HTTP gateway: the proxy handler itself answers on `httpPort` (0 =
      // an ephemeral port, reported through the handle). No redirect, no :443.
      httpServer = serveDualStack({
        maxRequestBodySize: proxyMaxRequestBodySize(),
        idleTimeout: proxyIdleTimeout(),
        port: httpPort,
        hostname,
        reusePort: shouldReusePort(),
        fetch(req: Request, server: unknown) {
          return fetchHandler(req, server as ProxyServerLike)
        },
        websocket: wsHandler,
        error(err: Error) {
          debugLog('daemon', `http server error: ${err}`, verbose)
          return new Response(`Server Error: ${err.message}`, { status: 500 })
        },
      }, hostnameIsDefault, verbose)
    }
    else if (httpPort > 0) {
      httpServer = serveDualStack({
        port: httpPort,
        hostname,
        fetch(req: Request) {
          return handleHttpRedirect(
            req,
            onDemand,
            opts.acmeChallengeWebroot,
            host => daemonReactiveIssuanceAllowed(host, new Set(routingTable.keys()), name => !!onDemand?.hasServerName(name), !!supervisor),
            boundHttpsPort,
          )
        },
        error() {
          return new Response('Bad Request', { status: 400 })
        },
      }, hostnameIsDefault, verbose)
    }

    if (verbose) {
      if (plainHttp)
        log.success(`rpx daemon listening on http://${hostname}:${httpServer?.port ?? httpPort} (https disabled)`)
      else
        log.success(`rpx daemon listening on https://${hostname}:${boundHttpsPort}${httpServer ? ` (http→https on :${httpPort})` : ''}`)
      log.info(`pid file: ${pidPath}`)
      log.info(`registry: ${registryDir}`)
    }

    // Single-flight dev TLS sync queue: prevents overlapping `bootstrapTls` calls
    // and skips rebinding :443 when the SAN host set has not actually changed.
    let devTlsSyncInFlight = false
    let devTlsPending: { entries: RegistryEntry[], force: boolean } | null = null

    async function syncDevTlsWithRegistry(entries: RegistryEntry[], force = false): Promise<void> {
      if (stopped || sniTls.length > 0 || onDemand || !devSslConfig)
        return
      const nextSanKey = devSanHosts(entries).join(',')
      if (!force && nextSanKey === lastDevSanKey)
        return
      devTlsPending = { entries, force: force || Boolean(devTlsPending?.force) }
      if (devTlsSyncInFlight)
        return
      devTlsSyncInFlight = true
      try {
        while (!stopped && devTlsPending) {
          const batch = devTlsPending
          devTlsPending = null
          const sanKey = devSanHosts(batch.entries).join(',')
          if (!batch.force && sanKey === lastDevSanKey)
            continue
          const refreshed = await bootstrapTls(opts, registryDir, [...onDemandCertHosts], batch.force)
          devSslConfig = refreshed
          lastDevSanKey = sanKey
          await rebuildTls(devTlsEntries(batch.entries))
        }
      }
      catch (err) {
        debugLog('daemon', `TLS sync on registry change failed: ${err}`, verbose)
      }
      finally {
        devTlsSyncInFlight = false
      }
    }

    /**
     * Ensure the dev cert names `host` now — called when an on-demand site begins
     * booting, so its "starting…" splash is served with a valid certificate before
     * the site has published any route. No-op in real-SNI / on-demand-TLS modes, or
     * when the host is already covered.
     */
    async function ensureHostInDevCert(host: string): Promise<void> {
      if (stopped || sniTls.length > 0 || onDemand || !devSslConfig || !host)
        return
      const normalized = host.toLowerCase()
      if (onDemandCertHosts.has(normalized))
        return
      onDemandCertHosts.add(normalized)
      try {
        const entries = await readAll(registryDir, verbose)
        await syncDevTlsWithRegistry(entries, true)
      }
      catch (err) {
        debugLog('daemon', `dev cert refresh for ${normalized} failed: ${err}`, verbose)
      }
    }

    const watcher = watchRegistry(
      (entries) => {
        rebuild(entries)
        void syncDevTlsWithRegistry(entries)
        syncDevelopmentDnsFromRegistry(entries, { rpxDir, verbose, ownerPid: process.pid }).catch((err) => {
          debugLog('daemon', `DNS sync on registry change failed: ${err}`, verbose)
        })
      },
      { dir: registryDir, verbose },
    )

    let gcInFlight = false
    const gcInterval = setInterval(() => {
      if (gcInFlight || stopped)
        return
      gcInFlight = true
      Promise.allSettled([
        gcStaleEntries(registryDir, verbose)
          .then((removed) => {
            if (removed > 0)
              debugLog('daemon', `gc reaped ${removed} stale entries`, verbose)
          })
          .catch((err) => {
            debugLog('daemon', `periodic gc failed: ${err}`, verbose)
          }),
        removeStaleRpxHosts({ verbose })
          .then((removed) => {
            if (removed.length > 0)
              debugLog('daemon', `gc reaped stale hosts entries: ${removed.join(', ')}`, verbose)
          })
          .catch((err) => {
            debugLog('daemon', `periodic hosts gc failed: ${err}`, verbose)
          }),
      ]).finally(() => {
        gcInFlight = false
      })
    }, gcIntervalMs)
    // Don't keep the event loop alive just for GC.
    if (typeof gcInterval.unref === 'function')
      gcInterval.unref()

    let stopped = false
    let resolveDone!: () => void
    const done = new Promise<void>((r) => { resolveDone = r })

    const onSignal = (sig: NodeJS.Signals) => {
      debugLog('daemon', `received ${sig}, shutting down`, verbose)
      stop().catch(() => {})
    }

    async function stop(): Promise<void> {
      if (stopped)
        return done
      stopped = true
      detachSignal('SIGINT', onSignal)
      detachSignal('SIGTERM', onSignal)
      clearInterval(gcInterval)
      watcher.close()
      // Stop any on-demand sites we booted (and deregister their routes) before
      // tearing the listeners down.
      await supervisor?.stopAll().catch((err) => {
        debugLog('daemon', `site supervisor stopAll failed: ${err}`, verbose)
      })
      // Gracefully drain in-flight requests before releasing pools and lock.
      await Promise.all([
        drainServer(httpsServer, 3000),
        drainServer(httpServer, 3000),
      ])
      await tearDownDevelopmentDns({ rpxDir, verbose }).catch((err) => {
        debugLog('daemon', `DNS teardown failed: ${err}`, verbose)
      })
      pruneRegistryUpstreamPools(new Set(), upstreamPools)
      await releaseDaemonLock(rpxDir, process.pid)
      if (verbose)
        log.info('rpx daemon stopped')
      resolveDone()
      return done
    }

    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)

    return {
      stop,
      done,
      httpsPort: boundHttpsPort,
      httpPort: httpServer && typeof httpServer.port === 'number' ? httpServer.port : httpPort,
      pidPath,
      ensureCert: (host: string) => (onDemand ? onDemand.ensureCert(host) : Promise.resolve(false)),
      listSites: () => supervisor?.list() ?? [],
    }
  }
  catch (err) {
    // Clean up any partially-initialized resources and release the PID lock on startup failure.
    await supervisor?.stopAll().catch(() => {})
    httpsServer?.stop(true)
    httpServer?.stop(true)
    pruneRegistryUpstreamPools(new Set(), upstreamPools)
    await releaseDaemonLock(rpxDir, process.pid).catch(() => {})
    throw err
  }
}

// ───────────────────────── cluster: coordinator + workers ─────────────────────

interface WorkerCtx {
  rpxDir: string
  registryDir: string
  httpsPort: number
  hostname: string
  hostnameIsDefault?: boolean
  verbose: boolean
}

interface CoordinatorCtx extends WorkerCtx {
  httpPort: number
  gcIntervalMs: number
  workers: number
}

type SniEntry = { serverName: string, cert: string, key: string }
interface ClusterSni {
  sni: SniEntry[]
  dev: { key: string, cert: string, ca?: string } | null
  /** Default (no-SNI) context, e.g. the local-CA leaf. Absent in older files. */
  defaultTls?: DefaultTlsContext | null
  /** Memory cap forwarded from coordinator so workers honor `opts.maxTlsContexts`. */
  maxTlsContexts?: number
}

/** Path of the file the coordinator publishes the live SNI set to for workers. */
function clusterSniPath(rpxDir: string): string {
  return path.join(rpxDir, 'cluster-sni.json')
}

/**
 * Atomically publish the current cert+key material with mode `0600` so private
 * keys are never world-readable and workers never read a partial file.
 */
async function writeClusterSni(
  rpxDir: string,
  sni: SniEntry[],
  dev: ClusterSni['dev'],
  defaultTls: DefaultTlsContext | null = null,
  maxTlsContexts?: number,
): Promise<void> {
  const target = clusterSniPath(rpxDir)
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
  try {
    await fsp.writeFile(
      tmp,
      JSON.stringify({ sni, dev, defaultTls, maxTlsContexts } satisfies ClusterSni),
      { encoding: 'utf8', mode: 0o600 },
    )
    await fsp.chmod(tmp, 0o600).catch(() => {})
    await fsp.rename(tmp, target)
  }
  catch (err) {
    await fsp.unlink(tmp).catch(() => {})
    throw err
  }
}

async function readClusterSni(rpxDir: string): Promise<ClusterSni | null> {
  try {
    const parsed = JSON.parse(await fsp.readFile(clusterSniPath(rpxDir), 'utf8')) as Partial<ClusterSni>
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sni))
      return null
    return {
      sni: parsed.sni,
      dev: parsed.dev ?? null,
      defaultTls: parsed.defaultTls ?? null,
      maxTlsContexts: typeof parsed.maxTlsContexts === 'number' ? parsed.maxTlsContexts : undefined,
    }
  }
  catch {
    return null
  }
}

/** Build the Bun.serve `tls` option from a published SNI set (or the dev fallback). */
function clusterTlsFor(cfg: ClusterSni): Bun.TLSOptions | Bun.TLSOptions[] | undefined {
  if (cfg.sni.length > 0)
    return buildListenerTls({ sni: cfg.sni, defaultTls: cfg.defaultTls ?? null, maxTlsContexts: cfg.maxTlsContexts })
  if (cfg.dev)
    return withLowMemoryTls({ key: cfg.dev.key, cert: cfg.dev.cert, ca: cfg.dev.ca, requestCert: false, rejectUnauthorized: false })
  if (cfg.defaultTls)
    return withLowMemoryTls({ key: cfg.defaultTls.key, cert: cfg.defaultTls.cert })
  return undefined
}

/**
 * Command used to re-exec this process as a cluster worker. `RPX_WORKER_BIN`
 * overrides the script path — needed when `argv[1]` isn't the rpx entrypoint
 * (e.g. under a test runner, or an unusual deployment layout).
 */
function workerSpawnCommand(): string[] {
  const exec = process.execPath
  const binOverride = process.env.RPX_WORKER_BIN
  if (binOverride)
    return [exec, binOverride, 'daemon:start']
  const interpName = path.basename(exec).toLowerCase()
  const isInterpreter = interpName === 'bun' || interpName === 'node' || interpName.startsWith('bun-')
  if (isInterpreter && process.argv[1])
    return [exec, process.argv[1], 'daemon:start']
  return [exec, 'daemon:start']
}

/**
 * A cluster worker: binds :443 with `reusePort`, serves the proxy handler, keeps
 * its routing table in sync with the registry, and reloads its TLS certs from
 * the coordinator-published file on `SIGHUP`. It owns none of the singletons
 * (lock, DNS, hosts, :80, ACME issuance) — the coordinator does.
 */
export async function runDaemonWorker(ctx: WorkerCtx): Promise<DaemonHandle> {
  installDaemonCrashGuards()
  const { rpxDir, registryDir, httpsPort, hostname, verbose } = ctx
  const hostnameIsDefault = ctx.hostnameIsDefault ?? hostname === '::'
  const upstreamPools = new Map<string, UpstreamPool>()

  let routingTable: HostRoutes<ProxyRoute> = new Map()
  const getRoute = (host: string, pathname: string): ProxyRoute | undefined =>
    matchHostRoute(routingTable, host, pathname)
  const rebuild = (entries: RegistryEntry[]): void => {
    routingTable = safeBuildHostRoutes(entries, upstreamPools, verbose)
    pruneRegistryUpstreamPools(new Set(entries.map(e => e.id)), upstreamPools)
  }
  rebuild(await readAll(registryDir, verbose))

  const fetchHandler = createProxyFetchHandler(getRoute, verbose)
  const wsHandler = createProxyWebSocketHandler(verbose)

  let stopped = false
  const serve = (tls: Bun.TLSOptions | Bun.TLSOptions[]): ReturnType<typeof Bun.serve> => serveDualStack({
    maxRequestBodySize: proxyMaxRequestBodySize(),
    idleTimeout: proxyIdleTimeout(),
    port: httpsPort,
    hostname,
    reusePort: true, // workers share :443; the kernel load-balances (on Linux)
    tls,
    ...http2ServeOptions(tls),
    fetch(req: Request, server: unknown) {
      return fetchHandler(req, server as ProxyServerLike)
    },
    websocket: wsHandler,
    error(err: Error) {
      debugLog('daemon', `worker https error: ${err}`, verbose)
      return new Response(`Server Error: ${err.message}`, { status: 500 })
    },
  }, hostnameIsDefault, verbose)

  // Never downgrade :443 to plaintext HTTP: if cluster-sni.json is missing or
  // empty at worker boot, fall back to the neutral self-signed TLS context.
  const initialCfg = await readClusterSni(rpxDir)
  let initialTls = initialCfg ? clusterTlsFor(initialCfg) : undefined
  if (!initialTls) {
    const fb = await fallbackTlsContext(verbose)
    if (!fb)
      throw new Error('rpx worker: no TLS material published and fallback cert minting failed; refusing to serve plaintext on HTTPS port')
    initialTls = withLowMemoryTls({ cert: fb.cert, key: fb.key })
  }
  let httpsServer = serve(initialTls)

  // Single-flight SIGHUP TLS reload so concurrent SIGHUP bursts cannot leak listeners.
  let reloadInFlight = false
  let reloadQueued = false

  async function reloadTls(): Promise<void> {
    if (stopped)
      return
    reloadQueued = true
    if (reloadInFlight)
      return
    reloadInFlight = true
    try {
      while (!stopped && reloadQueued) {
        reloadQueued = false
        const cfg = await readClusterSni(rpxDir)
        const nextTls = cfg ? clusterTlsFor(cfg) : undefined
        if (!nextTls) {
          log.error('rpx worker reloadTls: failed to read valid TLS material from cluster-sni.json; keeping existing HTTPS listener')
          continue
        }
        let next: ReturnType<typeof Bun.serve> | null = null
        for (let attempt = 0; attempt < 20 && !stopped; attempt++) {
          try {
            next = serve(nextTls)
            break
          }
          catch {
            await new Promise(resolve => setTimeout(resolve, 25))
          }
        }
        if (!next) {
          debugLog('daemon', 'worker reloadTls: could not bind new listener; keeping current', verbose)
          continue
        }
        if (stopped) {
          next.stop(true)
          return
        }
        const old = httpsServer
        httpsServer = next
        void drainServer(old, 3000) // drain the old listener now that the new one is live
      }
    }
    finally {
      reloadInFlight = false
    }
  }

  const watcher = watchRegistry(entries => rebuild(entries), { dir: registryDir, verbose })
  const onHup = (): void => { reloadTls().catch(() => {}) }
  process.on('SIGHUP', onHup)

  let resolveDone!: () => void
  const done = new Promise<void>((r) => { resolveDone = r })
  const onSignal = (): void => { stop().then(() => process.exit(0)).catch(() => process.exit(0)) }

  async function stop(): Promise<void> {
    if (stopped)
      return done
    stopped = true
    detachSignal('SIGHUP', onHup)
    detachSignal('SIGTERM', onSignal)
    detachSignal('SIGINT', onSignal)
    watcher.close()
    await drainServer(httpsServer, 3000)
    pruneRegistryUpstreamPools(new Set(), upstreamPools)
    resolveDone()
    return done
  }
  process.once('SIGTERM', onSignal)
  process.once('SIGINT', onSignal)

  if (verbose)
    log.success(`rpx worker (pid ${process.pid}) serving :${httpsPort}`)

  return {
    stop,
    done,
    httpsPort: typeof httpsServer.port === 'number' ? httpsServer.port : httpsPort,
    httpPort: 0,
    pidPath: '',
    ensureCert: () => Promise.resolve(false),
    listSites: () => [],
  }
}

/**
 * The cluster coordinator: owns the lock, certs, DNS, hosts, registry GC, and the
 * :80 listener (ACME http-01 + HTTP→HTTPS redirect). It does NOT bind :443 —
 * instead it spawns {@link CoordinatorCtx.workers} worker processes that do, and
 * republishes the SNI set (+ SIGHUPs the workers) whenever an on-demand cert is
 * issued. Workers that crash are respawned.
 */
async function runDaemonCoordinator(opts: DaemonOptions, ctx: CoordinatorCtx): Promise<DaemonHandle> {
  installDaemonCrashGuards()
  const { rpxDir, registryDir, httpsPort, httpPort, hostname, verbose, gcIntervalMs, workers } = ctx
  const hostnameIsDefault = ctx.hostnameIsDefault ?? hostname === '::'
  const pidPath = await acquireDaemonLock(rpxDir)

  let httpServer: ReturnType<typeof Bun.serve> | null = null
  let watcher: ReturnType<typeof watchRegistry> | null = null
  let gcInterval: ReturnType<typeof setInterval> | null = null
  const procs: import('bun').Subprocess[] = []
  const respawnTimers = new Set<ReturnType<typeof setTimeout>>()

  try {
    // Bootstrap certs to disk + assemble the initial SNI set.
    let sniTls: SniEntry[] = []
    if (opts.productionCerts)
      sniTls = await buildSniTlsConfig(opts.productionCerts, verbose)
    let defaultTls: DefaultTlsContext | null = null
    if (opts.localCa) {
      const local = await ensureLocalCa(opts.localCa, { verbose, onDemandTls: opts.onDemandTls })
      const localHosts = new Set(local.entries.map(e => e.serverName))
      sniTls = [...local.entries, ...sniTls.filter(e => !localHosts.has(e.serverName))]
      defaultTls = local.defaultTls
    }
    if (!defaultTls && (sniTls.length > 0 || opts.onDemandTls?.enabled))
      defaultTls = await fallbackTlsContext(verbose)
    let devSslConfig: SSLConfig | null = null
    if (sniTls.length === 0)
      devSslConfig = await bootstrapTls(opts, registryDir)
    let dev: ClusterSni['dev'] = devSslConfig
      ? { key: devSslConfig.key, cert: devSslConfig.cert, ca: Array.isArray(devSslConfig.ca) ? devSslConfig.ca.join('\n') : devSslConfig.ca }
      : null

    let stopped = false
    function signalWorkers(sig: NodeJS.Signals): void {
      for (const p of procs) {
        try { p.kill(sig) }
        catch { /* already gone */ }
      }
    }
    // Single-flight latest-wins SNI publisher so concurrent cert issuances never
    // overwrite a newer cluster-sni.json with an older snapshot.
    let publishInFlight = false
    let publishLatest: SniEntry[] | null = null
    async function publishSni(entries: SniEntry[]): Promise<void> {
      if (stopped)
        return
      publishLatest = entries
      if (publishInFlight)
        return
      publishInFlight = true
      try {
        while (!stopped && publishLatest) {
          const target = publishLatest
          publishLatest = null
          await writeClusterSni(
            rpxDir,
            capTlsContexts(target, opts.maxTlsContexts, verbose),
            dev,
            defaultTls,
            opts.maxTlsContexts,
          )
          signalWorkers('SIGHUP')
        }
      }
      finally {
        publishInFlight = false
      }
    }

    // On-demand TLS lives on the coordinator (it owns :80 + ACME). New certs are
    // republished to the workers.
    const onDemandCfg = opts.onDemandTls
    const onDemand: OnDemandCertManager | null = onDemandCfg?.enabled
      ? new OnDemandCertManager({
          config: onDemandCfg,
          certsDir: onDemandCfg.certsDir ?? opts.productionCerts?.certsDir ?? path.join(rpxDir, 'on-demand-certs'),
          initial: sniTls,
          verbose,
          onCertAdded: (entries) => {
            if (resolveCertificateReloadStrategy() === 'restart') {
              debugLog('on-demand', 'certificate installed; restarting supervised gateway to reload TLS', verbose)
              setTimeout(() => process.kill(process.pid, 'SIGTERM'), 10).unref()
            }
            else {
              void publishSni(entries)
            }
          },
        })
      : null

    await writeClusterSni(
      rpxDir,
      capTlsContexts(onDemand ? onDemand.sniEntries() : sniTls, opts.maxTlsContexts, verbose),
      dev,
      defaultTls,
      opts.maxTlsContexts,
    )

    // DNS + hosts + registry GC (workers handle routing themselves).
    const initialEntries = await readAll(registryDir, verbose)
    // Routed hosts, for the reactive-issuance gate on :80 (workers route).
    let routeHosts = new Set(initialEntries.map(e => e.to).filter(Boolean))
    let lastCoordDevSanKey = [...routeHosts].sort().join(',')
    await reconcileStaleDevelopmentDns({ rpxDir, verbose }).catch((err) => {
      debugLog('daemon', `DNS reconcile on start failed: ${err}`, verbose)
    })
    await syncDevelopmentDnsFromRegistry(initialEntries, { rpxDir, verbose, ownerPid: process.pid }).catch((err) => {
      debugLog('daemon', `DNS setup on start failed: ${err}`, verbose)
    })
    await gcStaleEntries(registryDir, verbose).catch(() => {})
    await removeStaleRpxHosts({ verbose }).catch(() => {})
    watcher = watchRegistry(
      (entries) => {
        routeHosts = new Set(entries.map(e => e.to).filter(Boolean))
        const nextSanKey = [...routeHosts].sort().join(',')
        if (sniTls.length === 0 && !onDemand && dev && nextSanKey !== lastCoordDevSanKey) {
          lastCoordDevSanKey = nextSanKey
          bootstrapTls(opts, registryDir)
            .then((refreshed) => {
              devSslConfig = refreshed
              dev = { key: refreshed.key, cert: refreshed.cert, ca: Array.isArray(refreshed.ca) ? refreshed.ca.join('\n') : refreshed.ca }
              return publishSni([])
            })
            .catch((err) => {
              debugLog('daemon', `coordinator dev TLS refresh failed: ${err}`, verbose)
            })
        }
        syncDevelopmentDnsFromRegistry(entries, { rpxDir, verbose, ownerPid: process.pid }).catch((err) => {
          debugLog('daemon', `DNS sync on registry change failed: ${err}`, verbose)
        })
      },
      { dir: registryDir, verbose },
    )
    let gcInFlight = false
    gcInterval = setInterval(() => {
      if (gcInFlight || stopped)
        return
      gcInFlight = true
      Promise.allSettled([
        gcStaleEntries(registryDir, verbose).catch(() => {}),
        removeStaleRpxHosts({ verbose }).catch(() => {}),
      ]).finally(() => {
        gcInFlight = false
      })
    }, gcIntervalMs)
    gcInterval.unref?.()

    // :80 — ACME http-01 challenges + HTTP→HTTPS redirect (kicks off on-demand).
    if (httpPort > 0) {
      httpServer = serveDualStack({
        port: httpPort,
        hostname,
        fetch(req: Request) {
          return handleHttpRedirect(
            req,
            onDemand,
            opts.acmeChallengeWebroot,
            host => daemonReactiveIssuanceAllowed(host, routeHosts, name => !!onDemand?.hasServerName(name)),
            httpsPort,
          )
        },
        error() {
          return new Response('Bad Request', { status: 400 })
        },
      }, hostnameIsDefault, verbose)
    }

    const MAX_RESTARTS = 10
    const RESTART_WINDOW_MS = 60_000
    const MAX_BACKOFF_MS = 30_000
    let restartCount = 0
    let restartWindowStart = Date.now()

    // Spawn (and keep alive) the workers.
    function spawnWorker(): void {
      if (stopped)
        return
      const env: Record<string, string> = {
        ...process.env as Record<string, string>,
        RPX_DAEMON_WORKER: '1',
        RPX_WORKERS: '1', // the child must not recurse into coordinator mode
        RPX_WORKER_RPXDIR: rpxDir,
        RPX_WORKER_REGISTRYDIR: registryDir,
        RPX_WORKER_HTTPSPORT: String(httpsPort),
        RPX_WORKER_HOSTNAME: hostname,
        RPX_WORKER_VERBOSE: verbose ? '1' : '0',
      }
      const proc = Bun.spawn(workerSpawnCommand(), {
        env,
        stdout: 'inherit',
        stderr: 'inherit',
        stdin: 'ignore',
        onExit(exited, code) {
          if (stopped)
            return
          const idx = procs.indexOf(exited)
          if (idx !== -1)
            procs.splice(idx, 1)

          const now = Date.now()
          if (now - restartWindowStart > RESTART_WINDOW_MS) {
            restartWindowStart = now
            restartCount = 0
          }
          restartCount++
          if (restartCount > MAX_RESTARTS) {
            log.error(`rpx: worker keeps exiting (code ${code}); giving up after ${MAX_RESTARTS} restarts in ${Math.round(RESTART_WINDOW_MS / 1000)}s`)
            if (procs.length === 0) {
              log.error('rpx: all cluster workers are dead; shutting down coordinator so supervisor can restart')
              stop().finally(() => process.exit(1))
            }
            return
          }
          const backoff = Math.min(MAX_BACKOFF_MS, 100 * 2 ** Math.min(restartCount, 8))
          debugLog('daemon', `worker exited (code ${code}); respawning in ${backoff}ms (restart ${restartCount}/${MAX_RESTARTS})`, verbose)
          const t = setTimeout(() => {
            respawnTimers.delete(t)
            spawnWorker()
          }, backoff)
          respawnTimers.add(t)
          t.unref?.()
        },
      })
      procs.push(proc)
    }
    for (let i = 0; i < workers; i++)
      spawnWorker()

    if (verbose) {
      log.success(`rpx coordinator listening on https://${hostname}:${httpsPort} via ${workers} worker(s)${httpServer ? ` (http→https on :${httpPort})` : ''}`)
      log.info(`pid file: ${pidPath}`)
    }

    let resolveDone!: () => void
    const done = new Promise<void>((r) => { resolveDone = r })
    const onSignal = (sig: NodeJS.Signals): void => {
      debugLog('daemon', `coordinator received ${sig}, shutting down`, verbose)
      stop().catch(() => {})
    }

    async function stop(): Promise<void> {
      if (stopped)
        return done
      stopped = true
      detachSignal('SIGINT', onSignal)
      detachSignal('SIGTERM', onSignal)
      for (const t of respawnTimers)
        clearTimeout(t)
      respawnTimers.clear()
      if (gcInterval)
        clearInterval(gcInterval)
      watcher?.close()
      await drainServer(httpServer, 3000)
      signalWorkers('SIGTERM')
      await Promise.race([
        Promise.all(procs.map(p => p.exited)),
        new Promise(resolve => setTimeout(resolve, 3000)),
      ])
      signalWorkers('SIGKILL')
      await tearDownDevelopmentDns({ rpxDir, verbose }).catch((err) => {
        debugLog('daemon', `DNS teardown failed: ${err}`, verbose)
      })
      await releaseDaemonLock(rpxDir, process.pid)
      await fsp.unlink(clusterSniPath(rpxDir)).catch(() => {})
      if (verbose)
        log.info('rpx coordinator stopped')
      resolveDone()
      return done
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)

    return {
      stop,
      done,
      httpsPort,
      httpPort,
      pidPath,
      ensureCert: (host: string) => (onDemand ? onDemand.ensureCert(host) : Promise.resolve(false)),
      listSites: () => [],
    }
  }
  catch (err) {
    for (const t of respawnTimers)
      clearTimeout(t)
    respawnTimers.clear()
    if (gcInterval)
      clearInterval(gcInterval)
    watcher?.close()
    httpServer?.stop(true)
    for (const p of procs) {
      try { p.kill('SIGKILL') }
      catch { /* ignore */ }
    }
    await releaseDaemonLock(rpxDir, process.pid).catch(() => {})
    await fsp.unlink(clusterSniPath(rpxDir)).catch(() => {})
    throw err
  }
}

export interface EnsureDaemonOptions {
  /** Override `~/.stacks/rpx`. */
  rpxDir?: string
  /**
   * Argv to spawn if no daemon is running. Defaults to re-invoking the current
   * Bun script with `daemon start`. Library consumers (e.g. `./buddy dev`)
   * should pass an explicit command resolving to the `rpx` binary on PATH.
   */
  spawnCommand?: string[]
  /** Working directory for the spawned daemon. Defaults to `process.cwd()`. */
  spawnCwd?: string
  /** Extra env for the spawned daemon. Merged on top of `process.env`. */
  spawnEnv?: Record<string, string>
  /** Max ms to wait for the spawned daemon's pid file to appear. Default 5000. */
  startupTimeoutMs?: number
  /** Polling interval while waiting for the daemon to register. Default 50ms. */
  pollIntervalMs?: number
  verbose?: boolean
}

export interface EnsureDaemonResult {
  pid: number
  /** True if we spawned a new daemon; false if one was already running. */
  spawned: boolean
}

/**
 * Best-effort default for the spawn command used by lazy-spawn. Compiled
 * binaries (`bun build --compile`) self-invoke; source-mode executions invoke
 * the same Bun + script that's running now.
 *
 * Library consumers should not rely on this — pass `spawnCommand` explicitly.
 */
export function defaultDaemonSpawnCommand(): string[] {
  const exec = process.execPath
  const interpName = path.basename(exec).toLowerCase()
  const isInterpreter = interpName === 'bun' || interpName === 'node' || interpName.startsWith('bun-')
  if (isInterpreter && process.argv[1])
    return [exec, process.argv[1], 'daemon:start']
  return [exec, 'daemon:start']
}

/**
 * Make sure a daemon is running, starting one as a detached child if needed.
 *
 * - If the pid file exists and points at a live process, returns immediately
 *   with `spawned: false`.
 * - Otherwise cleans any stale pid file, spawns the configured command with
 *   `detached: true` + `stdio: 'ignore'` + `unref()` so it survives the caller
 *   exiting, and polls the pid file until the new daemon registers itself.
 *
 * Throws if the daemon never appears within `startupTimeoutMs`.
 */
export async function ensureDaemonRunning(opts: EnsureDaemonOptions = {}): Promise<EnsureDaemonResult> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  const verbose = opts.verbose ?? false

  await reconcileStaleDevelopmentDns({ rpxDir, verbose }).catch((err) => {
    debugLog('daemon', `DNS reconcile before ensureDaemonRunning: ${err}`, verbose)
  })

  const existingPid = await readDaemonPid(rpxDir)
  if (existingPid !== null && isPidAlive(existingPid)) {
    debugLog('daemon', `ensureDaemonRunning: already running pid=${existingPid}`, verbose)
    return { pid: existingPid, spawned: false }
  }
  if (existingPid !== null) {
    debugLog('daemon', `ensureDaemonRunning: clearing stale pid=${existingPid}`, verbose)
    await releaseDaemonLock(rpxDir)
  }

  await fsp.mkdir(rpxDir, { recursive: true })

  const command = opts.spawnCommand ?? defaultDaemonSpawnCommand()
  if (command.length === 0)
    throw new Error('ensureDaemonRunning: spawnCommand is empty')

  debugLog('daemon', `spawning daemon: ${command.join(' ')}`, verbose)
  const child = nodeSpawn(command[0]!, command.slice(1), {
    detached: true,
    stdio: 'ignore',
    cwd: opts.spawnCwd ?? process.cwd(),
    env: opts.spawnEnv ? { ...process.env, ...opts.spawnEnv } : process.env,
  })
  child.unref()

  // Surface synchronous spawn failures (ENOENT for the binary, etc.) so the
  // caller doesn't have to wait the full timeout to see them.
  let spawnError: Error | null = null
  child.once('error', (err) => { spawnError = err })

  const timeoutMs = opts.startupTimeoutMs ?? 5000
  const pollMs = opts.pollIntervalMs ?? 50
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    if (spawnError)
      throw spawnError
    const pid = await readDaemonPid(rpxDir)
    if (pid !== null && isPidAlive(pid)) {
      debugLog('daemon', `daemon registered with pid=${pid}`, verbose)
      return { pid, spawned: true }
    }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }

  if (spawnError)
    throw spawnError
  throw new Error(`rpx daemon failed to start within ${timeoutMs}ms (rpxDir=${rpxDir})`)
}

export interface StopDaemonOptions {
  rpxDir?: string
  /** Total ms to wait for the pid to die. Default 5000. */
  timeoutMs?: number
  /** Poll interval while waiting. Default 50ms. */
  pollIntervalMs?: number
  /** Send SIGKILL after `timeoutMs` if SIGTERM didn't take. Default true. */
  forceAfterTimeout?: boolean
  verbose?: boolean
}

export interface StopDaemonResult {
  /** True if a daemon was found and asked to stop. */
  stopped: boolean
  pid: number | null
  /** True if we had to escalate to SIGKILL. */
  forced: boolean
}

/**
 * Verify that `pid` appears to be an rpx/bun/node daemon process before sending
 * a signal (especially via `sudo kill`), mitigating PID-reuse hazards where a
 * stale `daemon.pid` points at an unrelated system process.
 */
function looksLikeRpxProcess(pid: number): boolean {
  if (process.platform === 'win32')
    return true
  try {
    const cmdline = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim()
    if (!cmdline)
      return false
    // Require an explicit rpx marker rather than generic `bun`/`node`/`daemon`
    // so PID reuse never kills an unrelated Node/Bun server or dbus-daemon.
    return /\brpx\b/i.test(cmdline) || cmdline.includes('daemon:start') || cmdline.includes('RPX_DAEMON')
  }
  catch {
    // If `ps` is unavailable, don't break stopping — fall back to allowing it.
    return true
  }
}

/**
 * Stop a running daemon by reading its pid and sending SIGTERM. Polls until
 * the process is gone (or escalates to SIGKILL if `forceAfterTimeout`). The
 * pid file is removed by the daemon's own SIGTERM handler — we clean up only
 * if we had to SIGKILL.
 */
export async function stopDaemon(opts: StopDaemonOptions = {}): Promise<StopDaemonResult> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  const verbose = opts.verbose ?? false
  const timeoutMs = opts.timeoutMs ?? 5000
  const pollMs = opts.pollIntervalMs ?? 50
  const force = opts.forceAfterTimeout ?? true

  const pid = await readDaemonPid(rpxDir)
  if (pid === null || !isPidAlive(pid)) {
    if (pid !== null)
      await releaseDaemonLock(rpxDir, pid)
    await reconcileStaleDevelopmentDns({ rpxDir, verbose }).catch(() => {})
    return { stopped: false, pid, forced: false }
  }

  if (!looksLikeRpxProcess(pid)) {
    debugLog('daemon', `refusing to signal pid=${pid}: process command line does not look like rpx; cleaning stale pid file`, verbose)
    await releaseDaemonLock(rpxDir, pid)
    return { stopped: false, pid, forced: false }
  }

  try {
    process.kill(pid, 'SIGTERM')
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') {
      await releaseDaemonLock(rpxDir, pid)
      return { stopped: false, pid, forced: false }
    }
    // The shared daemon re-execs through sudo to bind :443, so stopping it
    // from an unprivileged session needs sudo too (SUDO_PASSWORD or cached
    // credentials) rather than dying on EPERM.
    if (code === 'EPERM')
      execSudoFileSync('kill', ['-TERM', String(pid)])
    else
      throw err
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      debugLog('daemon', `daemon pid=${pid} stopped cleanly`, verbose)
      return { stopped: true, pid, forced: false }
    }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }

  if (!force)
    throw new Error(`rpx daemon (pid=${pid}) did not exit within ${timeoutMs}ms`)

  debugLog('daemon', `daemon pid=${pid} did not exit, escalating to SIGKILL`, verbose)
  try {
    process.kill(pid, 'SIGKILL')
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EPERM')
      execSudoFileSync('kill', ['-KILL', String(pid)])
    else if (code !== 'ESRCH')
      throw err
  }
  // Wait briefly for the kernel to reap the killed process before removing lock files.
  const killDeadline = Date.now() + 2000
  while (Date.now() < killDeadline && isPidAlive(pid))
    await new Promise(resolve => setTimeout(resolve, pollMs))
  // SIGKILL bypasses the cleanup handler, so remove the pid file & cluster-sni.json ourselves.
  await releaseDaemonLock(rpxDir, pid)
  await fsp.unlink(clusterSniPath(rpxDir)).catch(() => {})
  await tearDownDevelopmentDns({ rpxDir, verbose }).catch((err) => {
    debugLog('daemon', `DNS teardown after SIGKILL: ${err}`, verbose)
  })
  return { stopped: true, pid, forced: true }
}

/**
 * When the daemon is not running, ensure no stale macOS resolver overrides remain.
 */
export async function reconcileDevelopmentDnsOnIdle(opts: { rpxDir?: string, verbose?: boolean } = {}): Promise<void> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  if (await isDaemonRunning(rpxDir))
    return
  await reconcileStaleDevelopmentDns({ rpxDir, verbose: opts.verbose })
}
