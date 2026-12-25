/**
 * Bridges the `startProxy` / `startProxies` entrypoints to the long-running
 * rpx daemon. When `viaDaemon: true` is set on a proxy config (or
 * `--via-daemon` is passed to the CLI), we don't bind our own `:443` —
 * instead we:
 *
 *   1. Write a registry entry per proxy under `~/.stacks/rpx/registry.d`.
 *   2. Ensure the daemon is running (lazy-spawn if needed).
 *   3. Block until SIGINT/SIGTERM, then unregister our entries.
 *
 * The daemon's PID-GC reaps anything we miss if this process dies `kill -9`.
 */
import type { BasicAuthConfig, ImgxOptions, LoadBalancerConfig, PathRewrite, ProxyFrom, StaticRouteConfig } from './types'
import type { RedirectRouteConfig } from './redirect'
import type { TrustedProxiesConfig } from './trusted-proxies'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as process from 'node:process'
import { ensureDaemonRunning } from './daemon'
import { log } from './logger'
import { getRegistryDir, isValidId, removeEntry, writeEntry } from './registry'
import { debugLog } from './utils'

export interface DaemonRunnerProxy {
  id?: string
  /**
   * Upstream `host:port`. Optional when `static` is set. May be an array of
   * upstreams (see {@link ProxyFrom}) to load-balance across for this route.
   */
  from?: ProxyFrom
  to: string
  /**
   * Optional path prefix this route owns under the host `to` (e.g. `'/api'`).
   * Lets several routes share one host on different paths. When two proxies
   * share `to` but differ by `path`, give each an explicit `id` (or rely on the
   * path being folded into the derived id).
   */
  path?: string
  cleanUrls?: boolean
  changeOrigin?: boolean
  /** Transform image responses from imgix-style query params — see {@link ImgxOptions}. */
  imgx?: boolean | ImgxOptions
  /** Per-route request body malware scanning options. */
  scan?: boolean | import('./scan').ScanOptions
  /** Proxies allowed to name the client in a header; see {@link TrustedProxiesConfig}. */
  trustedProxies?: TrustedProxiesConfig | false
  /** Optional HTTP Basic auth gate for this route. */
  auth?: BasicAuthConfig
  pathRewrites?: PathRewrite[]
  /** Serve a local directory for this route instead of proxying. */
  static?: string | StaticRouteConfig
  /** Answer with an HTTP redirect instead of proxying or serving files. */
  redirect?: string | RedirectRouteConfig
  /** Load-balancing strategy/health-check config when `from` is a multi-upstream pool. */
  loadBalancer?: LoadBalancerConfig
}

export interface DaemonRunnerOptions {
  proxies: DaemonRunnerProxy[]
  verbose?: boolean
  /** Override the registry dir (tests). Defaults to `~/.stacks/rpx/registry.d`. */
  registryDir?: string
  /** Override the rpx state dir (tests). Defaults to `~/.stacks/rpx`. */
  rpxDir?: string
  /**
   * Skip the blocking await + signal handlers. Tests use this to register
   * entries, verify, and tear down without keeping the test runner alive.
   */
  detached?: boolean
  /** Override the daemon spawn command (tests). */
  spawnCommand?: string[]
  /** Passed through to `ensureDaemonRunning` (default 5000ms). */
  startupTimeoutMs?: number
  /** Extra env for the daemon child (e.g. `SUDO_PASSWORD`). */
  spawnEnv?: Record<string, string>
  /**
   * When true, registry entries omit `pid` so they persist until
   * `rpx unregister` — avoids PID-GC dropping routes when the registering
   * process is short-lived (e.g. a CLI wrapper).
   */
  persistent?: boolean
}

/**
 * Sanitize an arbitrary `to` host into a valid registry id. Drops anything
 * that isn't `[a-zA-Z0-9._-]`, collapses runs to a single dash, and trims
 * leading/trailing dashes. Falls back to `'rpx'` if nothing's left.
 */
export function deriveIdFromTarget(to: string, routePath?: string): string {
  // Fold the path into the id so several routes on the same host don't collide
  // (e.g. `stacksjs.com` + `/api` and `stacksjs.com` + `/docs`).
  const base = routePath && routePath !== '/' ? `${to}${routePath}` : to
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128)
  return cleaned.length > 0 ? cleaned : 'rpx'
}

/**
 * Register every proxy with the daemon and (unless `detached`) block until a
 * shutdown signal arrives. Throws if any id collides or the daemon fails to
 * spawn.
 */
export async function runViaDaemon(opts: DaemonRunnerOptions): Promise<void> {
  if (opts.proxies.length === 0)
    throw new Error('runViaDaemon: no proxies provided')

  const verbose = opts.verbose ?? false
  const registryDir = opts.registryDir
  const ids = new Set<string>()

  // Resolve and validate all ids up front so we don't half-register and bail.
  const resolved = opts.proxies.map((p) => {
    const id = p.id ?? deriveIdFromTarget(p.to, p.path)
    if (!isValidId(id))
      throw new Error(`invalid registry id "${id}" derived from to="${p.to}"`)
    if (ids.has(id))
      throw new Error(`duplicate registry id "${id}" — set an explicit \`id\` on one of the proxies`)
    ids.add(id)
    return { ...p, id }
  })

  const createdAt = new Date().toISOString()
  const writtenIds: string[] = []
  let result: Awaited<ReturnType<typeof ensureDaemonRunning>>
  try {
    for (const p of resolved) {
      await writeEntry({
        id: p.id,
        from: p.from,
        to: p.to,
        path: p.path,
        pid: opts.persistent ? undefined : process.pid,
        cwd: process.cwd(),
        createdAt,
        cleanUrls: p.cleanUrls,
        changeOrigin: p.changeOrigin,
        imgx: p.imgx,
        scan: p.scan,
        trustedProxies: p.trustedProxies,
        auth: p.auth,
        pathRewrites: p.pathRewrites,
        static: p.static,
        redirect: p.redirect,
        loadBalancer: p.loadBalancer,
      }, registryDir, verbose)
      writtenIds.push(p.id)
    }

    result = await ensureDaemonRunning({
      rpxDir: opts.rpxDir,
      verbose,
      spawnCommand: opts.spawnCommand,
      startupTimeoutMs: opts.startupTimeoutMs,
      spawnEnv: opts.spawnEnv,
    })
  }
  catch (err) {
    // Roll back any registry entries already written if a later write or daemon
    // startup fails (critical when persistent=true omits pid).
    for (const id of writtenIds)
      await removeEntry(id, registryDir, verbose).catch(() => {})
    throw err
  }

  for (const p of resolved) {
    const target = p.redirect
      ? `redirect ${typeof p.redirect === 'string' ? p.redirect : p.redirect.to}`
      : p.static
        ? `static ${typeof p.static === 'string' ? p.static : p.static.dir}`
        : Array.isArray(p.from)
          ? p.from.map(u => (typeof u === 'string' ? u : u.url)).join(', ')
          : p.from
    log.success(`https://${p.to}  →  ${target}`)
  }
  log.info(`(via rpx daemon pid=${result.pid}; \`rpx daemon:status\` to inspect)`)

  if (opts.detached)
    return

  // Cleanup registry entries on shutdown so the daemon's routing table reflects
  // reality immediately (its PID-GC would catch us eventually, but this is
  // faster and avoids a stale-route window).
  const dirForCleanup = registryDir ?? getRegistryDir()
  const remainingIds = new Set(resolved.map(p => p.id))
  let cleanupPromise: Promise<void> | null = null

  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        for (const id of [...remainingIds]) {
          await removeEntry(id, registryDir, verbose).catch((err) => {
            debugLog('runner', `removeEntry(${id}) failed: ${err}`, verbose)
          })
          remainingIds.delete(id)
        }
      })()
    }
    return cleanupPromise
  }

  const onSignal = (sig: NodeJS.Signals): void => {
    debugLog('runner', `received ${sig}, unregistering ${remainingIds.size} entries`, verbose)
    cleanup().finally(() => process.exit(0))
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  // Last-resort sync cleanup if the process exits without our signal handlers
  // finishing (e.g. a thrown uncaught exception or overlapping signals).
  process.once('exit', () => {
    for (const id of remainingIds) {
      try {
        fs.unlinkSync(path.join(dirForCleanup, `${id}.json`))
      }
      catch {}
    }
    remainingIds.clear()
  })

  // Park forever; signal handlers do the actual exiting.
  await new Promise<void>(() => {})
}
