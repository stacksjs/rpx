import type { BaseProxyConfig, OnDemandSitesConfig, ProxyOption, StartOptions } from '../src/types'
import { join } from 'node:path'
import * as process from 'node:process'
import { CLI } from '@stacksjs/clapp'
import { getConfig } from '../src/config'
import { listDiscoverableSites, siteIdForHost } from '../src/site-resolver'
import {
  ensureDaemonRunning,
  getDaemonPidPath,
  getDaemonRpxDir,
  isDaemonRunning,
  readDaemonPid,
  reconcileDevelopmentDnsOnIdle,
  runDaemon,
  stopDaemon,
} from '../src/daemon'
import { processManager } from '../src/process-manager'
import {
  getRegistryDir,
  isValidId,
  readAll,
  readEntry,
  removeEntry,
  writeEntry,
} from '../src/registry'
import { DEFAULT_GATEWAY_CERTS_DIR, DEFAULT_GATEWAY_SITES_DIR, startGateway } from '../src/gateway'
import { startProxies, startProxy } from '../src/start'
import { isMultiProxyConfig } from '../src/utils'
import { version } from '../src/version'

const invocationCwd = process.cwd()

const cli = new CLI('rpx')

// Define CLI options interface to match our core types
interface CLIOptions {
  from?: string
  to?: string
  keyPath?: string
  certPath?: string
  caCertPath?: string
  hostsCleanup?: boolean
  certsCleanup?: boolean
  startCommand?: string
  startCwd?: string
  startEnv?: string
  changeOrigin?: boolean
  singlePortMode?: boolean
  httpPort?: number
  httpsPort?: number
  verbose?: boolean
  viaDaemon?: boolean
  id?: string
  imgx?: boolean
}

cli
  .command('start', 'Start the Reverse Proxy Server')
  .option('--from <from>', 'The URL to proxy from')
  .option('--to <to>', 'The URL to proxy to')
  .option('--key-path <path>', 'Absolute path to the SSL key')
  .option('--cert-path <path>', 'Absolute path to the SSL certificate')
  .option('--ca-cert-path <path>', 'Absolute path to the SSL CA certificate')
  .option('--hosts-cleanup', 'Cleanup /etc/hosts on exit')
  .option('--certs-cleanup', 'Cleanup SSL certificates on exit')
  .option('--start-command <command>', 'Command to start the dev server')
  .option('--start-cwd <path>', 'Current working directory for the dev server')
  .option('--start-env <env>', 'Environment variables for the dev server')
  .option('--change-origin', 'Change the origin of the host header to the target URL')
  .option('--imgx', 'Transform image responses on the fly from imgix-style query params (?w=200&h=1200&q=80) via imgx')
  .option('--single-port-mode', 'Route all proxies through one shared listener (by Host header) instead of a port per proxy')
  .option('--http-port <port>', 'Port for the shared HTTP listener / redirect (default: 80)')
  .option('--https-port <port>', 'Port for the shared HTTPS listener (default: 443)')
  .option('--via-daemon', 'Route through the shared rpx daemon instead of binding :443 directly')
  .option('--id <id>', 'Stable id used when registering with the daemon (auto-derived from --to)')
  .option('--verbose', 'Enable verbose logging')
  .example('rpx start --from localhost:5173 --to my-project.localhost')
  .example('rpx start --from localhost:3000 --to my-project.localhost/api')
  .example('rpx start --from localhost:3000 --to localhost:3001')
  .example('rpx start --from localhost:5173 --to my-project.test --key-path /absolute/path/to/key --cert-path /absolute/path/to/cert')
  .example('rpx start --from localhost:5173 --to my-project.localhost --change-origin')
  .example('rpx start --single-port-mode --https-port 8443')
  .action(async (options?: CLIOptions) => {
    const userConfig = await getConfig(invocationCwd)
    let httpPort: number | undefined
    let httpsPort: number | undefined
    try {
      httpPort = parsePort(options?.httpPort)
      httpsPort = parsePort(options?.httpsPort)
    }
    catch (err) {
      console.error(`Invalid CLI option: ${(err as Error).message}`)
      process.exit(1)
    }

    // Parse optional --start-command into StartOptions
    let startOptions: StartOptions | undefined
    if (options?.startCommand) {
      startOptions = { command: options.startCommand }
      if (options.startCwd)
        startOptions.cwd = options.startCwd
      if (options.startEnv) {
        try {
          startOptions.env = JSON.parse(options.startEnv)
        }
        catch (err) {
          console.error('Failed to parse start-env JSON:', err)
          process.exit(1)
        }
      }
    }

    // Build explicit TLS override only when certificate paths were supplied on the CLI.
    const hasTlsPaths = Boolean(options?.keyPath || options?.certPath || options?.caCertPath)
    const httpsOpt = hasTlsPaths
      ? {
          keyPath: options?.keyPath,
          certPath: options?.certPath,
          caCertPath: options?.caCertPath,
        }
      : userConfig.https

    // Keep hostsManagement decoupled from --hosts-cleanup (omitting --hosts-cleanup
    // means "don't delete entries on exit", NOT "disable hosts management").
    const cleanupOpt = (options?.certsCleanup !== undefined || options?.hostsCleanup !== undefined)
      ? {
          certs: options?.certsCleanup ?? (typeof userConfig.cleanup === 'object' ? userConfig.cleanup?.certs : userConfig.cleanup) ?? false,
          hosts: options?.hostsCleanup ?? (typeof userConfig.cleanup === 'object' ? userConfig.cleanup?.hosts : userConfig.cleanup) ?? false,
        }
      : userConfig.cleanup

    if (!options?.from || !options.to) {
      return startProxies({
        ...userConfig,
        ...(options?.from ? { from: options.from } : {}),
        ...(options?.to ? { to: options.to } : {}),
        ...(hasTlsPaths ? { https: httpsOpt } : {}),
        ...(options?.certsCleanup !== undefined || options?.hostsCleanup !== undefined ? { cleanup: cleanupOpt } : {}),
        ...(options?.verbose !== undefined ? { verbose: options.verbose } : {}),
        ...(options?.changeOrigin !== undefined ? { changeOrigin: options.changeOrigin } : {}),
        ...(options?.imgx !== undefined ? { imgx: options.imgx } : {}),
        ...(options?.singlePortMode !== undefined ? { singlePortMode: options.singlePortMode } : {}),
        ...(httpPort !== undefined ? { httpPort } : {}),
        ...(httpsPort !== undefined ? { httpsPort } : {}),
        ...(options?.viaDaemon !== undefined ? { viaDaemon: options.viaDaemon } : {}),
        ...(options?.id !== undefined ? { id: options.id } : {}),
        ...(startOptions ? { start: startOptions } : {}),
      })
    }

    const proxyOptions: ProxyOption = {
      from: options.from,
      to: options.to,
      https: httpsOpt,
      cleanup: cleanupOpt,
      hostsManagement: userConfig.hostsManagement ?? true,
      verbose: options.verbose ?? userConfig.verbose ?? false,
      changeOrigin: options.changeOrigin ?? userConfig.changeOrigin ?? false,
      imgx: options.imgx ?? userConfig.imgx ?? false,
      trustedProxies: userConfig.trustedProxies,
      singlePortMode: options.singlePortMode ?? userConfig.singlePortMode ?? false,
      httpPort: httpPort ?? userConfig.httpPort,
      httpsPort: httpsPort ?? userConfig.httpsPort,
      viaDaemon: options.viaDaemon ?? userConfig.viaDaemon ?? false,
      id: options.id ?? userConfig.id,
      ...(startOptions ? { start: startOptions } : {}),
    }

    if (proxyOptions.singlePortMode)
      return startProxies(proxyOptions)

    return startProxy(proxyOptions)
  })

cli
  .command('watch:start <proxy>', 'Start the dev server for a specific proxy')
  .option('--verbose', 'Enable verbose logging')
  .action(async (proxyId: string, options: { verbose?: boolean }) => {
    const loadedConfig = await getConfig(invocationCwd)
    // Find the proxy configuration
    const proxyConfig = isMultiProxyConfig(loadedConfig)
      ? loadedConfig.proxies.find((p: BaseProxyConfig) => p.to === proxyId || `${p.from}-${p.to}` === proxyId)
      : loadedConfig.to === proxyId ? loadedConfig : null

    if (!proxyConfig?.start) {
      console.error(`No watch configuration found for proxy: ${proxyId}`)
      process.exit(1)
    }

    try {
      await processManager.startProcess(proxyId, proxyConfig.start, options.verbose)
      console.log(`Started dev server for ${proxyId}`)
    }
    catch (err) {
      console.error(`Failed to start dev server for ${proxyId}:`, err)
      process.exit(1)
    }
  })

cli
  .command('watch:stop <proxy>', 'Stop a dev server managed in the current rpx process')
  .option('--verbose', 'Enable verbose logging')
  .action(async (proxyId: string, options: { verbose?: boolean }) => {
    try {
      if (!processManager.isRunning(proxyId)) {
        console.log(`No running dev server tracked for "${proxyId}" in this CLI process.`)
        console.log('For background daemon routes, use `rpx unregister <id>` or `rpx daemon:stop`.')
        return
      }
      await processManager.stopProcess(proxyId, options.verbose)
      console.log(`Stopped dev server for ${proxyId}`)
    }
    catch (err) {
      console.error(`Failed to stop dev server for ${proxyId}:`, err)
      process.exit(1)
    }
  })

cli
  .command('watch:stopall', 'Stop all dev servers managed in the current rpx process')
  .option('--verbose', 'Enable verbose logging')
  .action(async (options: { verbose?: boolean }) => {
    try {
      await processManager.stopAll(options.verbose)
      console.log('Stopped all dev servers in this CLI process (for daemon routes, use `rpx daemon:stop`).')
    }
    catch (err) {
      console.error('Failed to stop all dev servers:', err)
      process.exit(1)
    }
  })

// ---------------------------------------------------------------------------
// gateway: the production entry a box runs from the prebuilt binary. Merges
// every per-app fragment under sites.d (what ts-cloud's generated assembler
// used to do after an on-box `bun build`) and serves :80/:443.
// ---------------------------------------------------------------------------

interface GatewayCliOptions {
  sitesDir?: string
  certsDir?: string
  https?: boolean
  httpPort?: number | string
  httpsPort?: number | string
  localCaDir?: string
  localCaHosts?: string
  localCaIps?: string
  installTrust?: boolean
  maxTlsContexts?: number | string
  verbose?: boolean
}

function parsePort(value: number | string | undefined): number | undefined {
  if (value === undefined)
    return undefined
  const port = typeof value === 'string' ? Number.parseInt(value, 10) : value
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`invalid port: ${JSON.stringify(value)}`)
  return port
}

function parsePositiveInt(value: number | string | undefined, flagName: string): number | undefined {
  if (value === undefined)
    return undefined
  const n = typeof value === 'string' ? Number.parseInt(value, 10) : value
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`invalid ${flagName}: ${JSON.stringify(value)} (expected a positive integer)`)
  return n
}

function formatRegistryTarget(entry: {
  from?: import('../src/types').ProxyFrom
  static?: string | import('../src/types').StaticRouteConfig
  redirect?: string | import('../src/redirect').RedirectRouteConfig
}): string {
  if (entry.redirect) {
    const to = typeof entry.redirect === 'string' ? entry.redirect : entry.redirect.to
    const status = typeof entry.redirect === 'string' ? 301 : (entry.redirect.status ?? 301)
    return `redirect ${status} → ${to}`
  }
  if (entry.static)
    return `static ${typeof entry.static === 'string' ? entry.static : entry.static.dir}`
  if (Array.isArray(entry.from))
    return entry.from.map(u => (typeof u === 'string' ? u : u.url)).join(', ')
  return entry.from ?? '<unknown>'
}

function parseList(value: string | undefined): string[] {
  return (value ?? '').split(',').map(entry => entry.trim()).filter(Boolean)
}

cli
  .command('gateway', 'Serve every app fragment under a sites.d directory on :80/:443 (production gateway)')
  .option('--sites-dir <path>', `Directory of per-app <slug>.json fragments (default ${DEFAULT_GATEWAY_SITES_DIR})`)
  .option('--certs-dir <path>', `Fallback directory of real PEM certs when no fragment names one (default ${DEFAULT_GATEWAY_CERTS_DIR})`)
  .option('--no-https', 'Serve plain HTTP on the http port only; bind nothing on the https port')
  .option('--http-port <port>', 'Shared HTTP port: redirect + ACME http-01, or the only listener with --no-https (default 80)')
  .option('--https-port <port>', 'Shared HTTPS port (default 443)')
  .option('--local-ca-dir <path>', 'LAN production mode: directory for a local Root CA and its leaf (enables localCa)')
  .option('--local-ca-hosts <hosts>', 'Comma-separated LAN hostnames the local leaf must cover (e.g. pi-stacks.local)')
  .option('--local-ca-ips <ips>', 'Comma-separated IP addresses the local leaf must cover (e.g. 192.168.1.20)')
  .option('--install-trust', 'Install the local Root CA into the system trust store on start (needs root)')
  .option('--max-tls-contexts <n>', 'Memory guard: most SNI certificates kept live (default 256)')
  .option('--verbose', 'Enable verbose logging (default on; RPX_VERBOSE=false turns it off)')
  .example('rpx gateway --sites-dir /etc/rpx/sites.d')
  .example('rpx gateway --sites-dir /etc/rpx/sites.d --no-https --http-port 8080')
  .example('rpx gateway --local-ca-dir /etc/rpx/local-ca --local-ca-hosts pi-stacks.local --local-ca-ips 192.168.1.20 --install-trust')
  .action(async (opts: GatewayCliOptions) => {
    try {
      const localCaHosts = parseList(opts.localCaHosts)
      const localCaIps = parseList(opts.localCaIps)
      if ((localCaHosts.length > 0 || localCaIps.length > 0 || opts.installTrust) && !opts.localCaDir)
        throw new Error('--local-ca-hosts / --local-ca-ips / --install-trust need --local-ca-dir')
      if (opts.localCaDir && localCaHosts.length === 0)
        throw new Error('--local-ca-dir needs at least one --local-ca-hosts entry')
      await startGateway({
        sitesDir: opts.sitesDir ?? DEFAULT_GATEWAY_SITES_DIR,
        certsDir: opts.certsDir,
        https: opts.https !== false,
        httpPort: parsePort(opts.httpPort),
        httpsPort: parsePort(opts.httpsPort),
        maxTlsContexts: parsePositiveInt(opts.maxTlsContexts, '--max-tls-contexts'),
        localCa: opts.localCaDir
          ? { dir: opts.localCaDir, hosts: localCaHosts, ips: localCaIps, installTrust: opts.installTrust === true }
          : undefined,
        verbose: opts.verbose === undefined ? undefined : opts.verbose,
      })
    }
    catch (err) {
      console.error(`Failed to start rpx gateway: ${(err as Error).message}`)
      process.exit(1)
    }
  })

// ---------------------------------------------------------------------------
// daemon — long-running shared :443 server. Multi-app dev (./buddy dev) talks
// to this through the registry under `~/.stacks/rpx/registry.d`.
// ---------------------------------------------------------------------------

interface DaemonStartOptions {
  rpxDir?: string
  registryDir?: string
  httpsPort?: number
  httpPort?: number
  hostname?: string
  certsDir?: string
  onDemand?: boolean
  roots?: string
  verbose?: boolean
}

/**
 * Build the on-demand sites config for the daemon. Starts from the user's
 * `rpx.config.ts` `onDemand` block, force-enables it (the `--on-demand` flag is
 * the opt-in), and lets `--roots a,b` override the scan roots from the CLI.
 */
async function resolveOnDemandSitesConfig(rootsCsv: string | undefined): Promise<OnDemandSitesConfig> {
  const loaded = await getConfig(invocationCwd).catch(() => null)
  const base: OnDemandSitesConfig = { ...(loaded?.onDemand ?? {}), enabled: true }
  if (rootsCsv) {
    const roots = rootsCsv.split(',').map(r => r.trim()).filter(Boolean)
    if (roots.length > 0)
      base.roots = roots
  }
  return base
}

cli
  .command('daemon:start', 'Start the rpx daemon in the foreground (binds :443 + :80)')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--registry-dir <path>', 'Override the registry dir (default <rpx-dir>/registry.d)')
  .option('--https-port <port>', 'HTTPS port (default 443)', { default: 443 })
  .option('--http-port <port>', 'HTTP redirect port; 0 to disable (default 80)', { default: 80 })
  .option('--hostname <host>', 'Bind address (default dual-stack ::, falling back to 0.0.0.0)')
  .option('--certs-dir <path>', 'Directory of real PEM certs for per-domain SNI (<domain>.crt/.key, _wildcard.<apex>.crt/.key)')
  .option('--workers <n>', 'Run as a multi-core cluster of N worker processes (default 1; also RPX_WORKERS)')
  .option('--on-demand', 'Lazily boot a project\'s dev server the first time its host is visited (reads config `onDemand`)')
  .option('--roots <dirs>', 'Comma-separated roots scanned for on-demand sites (overrides config; default ~/Code)')
  .option('--verbose', 'Enable verbose logging')
  .example('rpx daemon:start --on-demand')
  .example('rpx daemon:start --on-demand --roots ~/Code,~/work')
  .action(async (opts: DaemonStartOptions & { workers?: number | string }) => {
    try {
      const onDemandSites = opts.onDemand ? await resolveOnDemandSitesConfig(opts.roots) : undefined
      const handle = await runDaemon({
        rpxDir: opts.rpxDir,
        registryDir: opts.registryDir,
        httpsPort: parsePort(opts.httpsPort),
        httpPort: parsePort(opts.httpPort),
        hostname: opts.hostname,
        productionCerts: opts.certsDir ? { certsDir: opts.certsDir } : undefined,
        workers: parsePositiveInt(opts.workers, '--workers'),
        onDemandSites,
        verbose: opts.verbose ?? true,
      })
      // Block until the daemon shuts down (via SIGINT/SIGTERM).
      await handle.done
      process.exit(0)
    }
    catch (err) {
      console.error(`Failed to start rpx daemon: ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('daemon:stop', 'Stop the running rpx daemon (SIGTERM, escalates to SIGKILL)')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--timeout <ms>', 'Max ms to wait for graceful shutdown', { default: 5000 })
  .option('--no-force', 'Do not escalate to SIGKILL after timeout')
  .option('--verbose', 'Enable verbose logging')
  .action(async (opts: { rpxDir?: string, timeout?: number | string, force?: boolean, verbose?: boolean }) => {
    let timeoutMs: number | undefined
    try {
      timeoutMs = parsePositiveInt(opts.timeout, '--timeout')
    }
    catch (err) {
      console.error(`Invalid CLI option: ${(err as Error).message}`)
      process.exit(1)
    }
    const result = await stopDaemon({
      rpxDir: opts.rpxDir,
      timeoutMs,
      forceAfterTimeout: opts.force !== false,
      verbose: opts.verbose,
    })
    if (!result.stopped && result.pid === null) {
      console.log('rpx daemon is not running')
      return
    }
    if (!result.stopped) {
      console.log(`rpx daemon pid=${result.pid} was already gone (cleaned stale lock)`)
      return
    }
    console.log(`rpx daemon pid=${result.pid} stopped${result.forced ? ' (SIGKILL)' : ''}`)
  })

cli
  .command('daemon:status', 'Print daemon state and currently registered hosts')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--registry-dir <path>', 'Override the registry dir (default <rpx-dir>/registry.d)')
  .option('--json', 'Emit machine-readable JSON instead of a human summary')
  .action(async (opts: { rpxDir?: string, registryDir?: string, json?: boolean }) => {
    const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
    const pid = await readDaemonPid(rpxDir)
    const running = await isDaemonRunning(rpxDir)
    const registryDir = opts.registryDir ?? (opts.rpxDir ? join(opts.rpxDir, 'registry.d') : getRegistryDir())
    const entries = await readAll(registryDir).catch(() => [])

    if (opts.json) {
      console.log(JSON.stringify({
        running,
        pid,
        pidFile: getDaemonPidPath(rpxDir),
        rpxDir,
        registryDir,
        entries,
      }, null, 2))
      return
    }

    if (!running) {
      console.log('rpx daemon: not running')
      if (pid !== null)
        console.log(`(stale pid file at ${getDaemonPidPath(rpxDir)} → pid ${pid})`)
    }
    else {
      console.log(`rpx daemon: running (pid=${pid})`)
      console.log(`pid file: ${getDaemonPidPath(rpxDir)}`)
    }
    console.log(`registry: ${registryDir}`)
    if (entries.length === 0) {
      console.log('no registered hosts')
      return
    }
    console.log(`registered hosts (${entries.length}):`)
    for (const e of entries) {
      const ownerSuffix = e.pid !== undefined ? `, pid=${e.pid}` : ''
      console.log(`  https://${e.to}  →  ${formatRegistryTarget(e)}  (id=${e.id}${ownerSuffix})`)
    }
  })

// ---------------------------------------------------------------------------
// register / unregister — writer-side. Used by `./buddy dev` to advertise an
// app to the daemon. Lazy-spawns the daemon on first register.
// ---------------------------------------------------------------------------

interface RegisterOptions {
  id?: string
  from?: string
  to?: string
  cwd?: string
  cleanUrls?: boolean
  changeOrigin?: boolean
  rpxDir?: string
  registryDir?: string
  skipSpawn?: boolean
  verbose?: boolean
}

cli
  .command('register', 'Register an upstream app with the rpx daemon')
  .option('--id <id>', 'Unique id for this entry (a-z, 0-9, dot, dash, underscore)')
  .option('--from <host:port>', 'Upstream host:port (e.g. localhost:5173)')
  .option('--to <host>', 'Public hostname (e.g. pet-store.localhost)')
  .option('--cwd <path>', 'Working directory of the upstream (informational)')
  .option('--clean-urls', 'Strip .html and 301 to the clean URL')
  .option('--change-origin', 'Rewrite Origin to the upstream')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--registry-dir <path>', 'Override the registry dir (default <rpx-dir>/registry.d)')
  .option('--skip-spawn', 'Do not lazy-spawn the daemon if it is not already running')
  .option('--verbose', 'Enable verbose logging')
  .example('rpx register --id pet-store --from localhost:5173 --to pet-store.localhost')
  .action(async (opts: RegisterOptions) => {
    if (!opts.id || !opts.from || !opts.to) {
      console.error('rpx register requires --id, --from, and --to')
      process.exit(1)
    }
    if (!isValidId(opts.id)) {
      console.error(`invalid id: ${JSON.stringify(opts.id)} (must match /^[a-zA-Z0-9._-]+$/, ≤128 chars)`)
      process.exit(1)
    }

    const registryDir = opts.registryDir ?? (opts.rpxDir ? join(opts.rpxDir, 'registry.d') : undefined)
    try {
      // No pid: `rpx register` is a fire-and-forget CLI invocation. The entry
      // persists until explicit `rpx unregister`. Long-running consumers (e.g.
      // `./buddy dev`) that want PID-GC should use `runViaDaemon` from the
      // library, which keeps the parent alive for the entry's lifetime.
      await writeEntry({
        id: opts.id,
        from: opts.from,
        to: opts.to,
        cwd: opts.cwd,
        createdAt: new Date().toISOString(),
        cleanUrls: opts.cleanUrls,
        changeOrigin: opts.changeOrigin,
      }, registryDir, opts.verbose)
    }
    catch (err) {
      console.error(`failed to write registry entry: ${(err as Error).message}`)
      process.exit(1)
    }

    if (opts.skipSpawn) {
      console.log(`registered ${opts.to} → ${opts.from} (daemon spawn skipped)`)
      return
    }

    try {
      const result = await ensureDaemonRunning({
        rpxDir: opts.rpxDir,
        verbose: opts.verbose,
      })
      const action = result.spawned ? 'spawned' : 'attached to'
      console.log(`registered https://${opts.to} → ${opts.from} (${action} daemon pid=${result.pid})`)
    }
    catch (err) {
      console.error(`registered entry but daemon spawn failed: ${(err as Error).message}`)
      console.error('the entry remains in the registry; start the daemon manually with `rpx daemon:start`')
      process.exit(1)
    }
  })

cli
  .command('unregister <id>', 'Remove a previously registered app from the rpx daemon')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--registry-dir <path>', 'Override the registry dir (default <rpx-dir>/registry.d)')
  .option('--verbose', 'Enable verbose logging')
  .action(async (id: string, opts: { rpxDir?: string, registryDir?: string, verbose?: boolean }) => {
    if (!isValidId(id)) {
      console.error(`invalid id: ${JSON.stringify(id)}`)
      process.exit(1)
    }
    const registryDir = opts.registryDir ?? (opts.rpxDir ? join(opts.rpxDir, 'registry.d') : undefined)
    const existing = await readEntry(id, registryDir, opts.verbose)
    if (!existing) {
      console.log(`no registry entry for id=${id}`)
      return
    }
    await removeEntry(id, registryDir, opts.verbose)
    console.log(`unregistered ${existing.to} (id=${id})`)
  })

cli
  .command('dns:reconcile', 'Remove stale macOS DNS overrides left by crashed dev sessions')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--verbose', 'Enable verbose logging')
  .action(async (opts: { rpxDir?: string, verbose?: boolean }) => {
    const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
    if (await isDaemonRunning(rpxDir)) {
      console.log('rpx daemon is running — DNS overrides are managed by the daemon')
      return
    }
    await reconcileDevelopmentDnsOnIdle({ rpxDir, verbose: opts.verbose })
    console.log('DNS reconcile complete')
  })

cli
  .command('sites', 'List the on-demand sites rpx can boot (and which are currently live)')
  .option('--roots <dirs>', 'Comma-separated roots to scan (overrides config; default ~/Code)')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--registry-dir <path>', 'Override the registry dir (default <rpx-dir>/registry.d)')
  .option('--json', 'Emit machine-readable JSON')
  .action(async (opts: { roots?: string, rpxDir?: string, registryDir?: string, json?: boolean }) => {
    const onDemand = await resolveOnDemandSitesConfig(opts.roots)
    const sites = listDiscoverableSites(onDemand)
    const registryDir = opts.registryDir ?? (opts.rpxDir ? join(opts.rpxDir, 'registry.d') : undefined)
    const entries = await readAll(registryDir).catch(() => [])
    const liveHosts = new Set(entries.map(e => e.to.toLowerCase()))

    const rows = sites.map(s => ({
      host: s.host,
      dir: s.dir,
      command: s.command,
      source: s.source,
      live: liveHosts.has(s.host.toLowerCase()),
    }))

    if (opts.json) {
      console.log(JSON.stringify(rows, null, 2))
      return
    }

    const roots = onDemand.roots ?? ['~/Code']
    if (rows.length === 0) {
      console.log('no on-demand sites found')
      console.log(`scanned roots: ${roots.join(', ')}`)
      console.log('start the daemon with `rpx daemon:start --on-demand` to serve them')
      return
    }

    console.log(`on-demand sites (${rows.length}) — scanned ${roots.join(', ')}:`)
    for (const r of rows) {
      console.log(`  ${r.live ? '●' : '○'} https://${r.host}  ${r.live ? '(live)' : '(idle)'}`)
      console.log(`      ${r.command}  ${r.dir}`)
    }
  })

function normalizeLogHost(raw: string): string {
  const stripped = raw.trim().replace(/^https?:\/\//i, '').split('/')[0] ?? raw
  if (stripped.startsWith('[')) {
    const end = stripped.indexOf(']')
    return (end === -1 ? stripped : stripped.slice(0, end + 1)).toLowerCase()
  }
  const colon = stripped.indexOf(':')
  return (colon === -1 ? stripped : stripped.slice(0, colon)).toLowerCase()
}

cli
  .command('logs <host>', "Show an on-demand site's boot log (e.g. rpx logs myapp.localhost)")
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--lines <n>', 'Show only the last N lines (default: all)')
  .action(async (host: string, opts: { rpxDir?: string, lines?: number | string }) => {
    let n: number | undefined
    try {
      n = parsePositiveInt(opts.lines, '--lines')
    }
    catch (err) {
      console.error(`Invalid CLI option: ${(err as Error).message}`)
      process.exit(1)
    }

    const { createReadStream } = await import('node:fs')
    const { open } = await import('node:fs/promises')
    const { Buffer } = await import('node:buffer')
    const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
    const normalizedHost = normalizeLogHost(host)
    const logPath = join(rpxDir, 'sites', `${siteIdForHost(normalizedHost)}.log`)

    if (!n) {
      try {
        await new Promise<void>((resolve, reject) => {
          const stream = createReadStream(logPath)
          stream.on('error', reject)
          stream.on('end', resolve)
          stream.pipe(process.stdout, { end: false })
        })
      }
      catch {
        console.log(`no log for ${host} (it may not have been booted yet) — looked in ${logPath}`)
      }
      return
    }

    // Bounded tail read (at most 512 KiB from EOF) so `--lines` never loads a huge log into RAM.
    const MAX_TAIL_BYTES = 512 * 1024
    let fh: Awaited<ReturnType<typeof open>> | null = null
    try {
      fh = await open(logPath, 'r')
      const st = await fh.stat()
      if (st.size === 0)
        return
      const readLen = Math.min(st.size, MAX_TAIL_BYTES)
      const buf = Buffer.allocUnsafe(readLen)
      const { bytesRead } = await fh.read(buf, 0, readLen, st.size - readLen)
      const text = buf.toString('utf8', 0, bytesRead)
      const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n')
      const out = lines.slice(-n).join('\n')
      process.stdout.write(out.length > 0 ? `${out}\n` : '')
    }
    catch {
      console.log(`no log for ${host} (it may not have been booted yet) — looked in ${logPath}`)
    }
    finally {
      await fh?.close().catch(() => {})
    }
  })

cli.command('version', 'Show the version of the Reverse Proxy CLI').action(() => {
  console.log(version)
})

cli.version(version)
cli.help()
cli.run()
