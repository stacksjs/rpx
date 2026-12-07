import type { BunPlugin } from 'bun'
import type { PluginBuilder, RpxPluginOptions } from './types'
import * as fsp from 'node:fs/promises'
import path from 'node:path'
import * as process from 'node:process'
import {
  cleanup as defaultCleanup,
  colors,
  startProxies as defaultStartProxies,
} from '@stacksjs/rpx'
import { execFileAsync, needsSudoAccess, resolvePluginHttps, sanitizeDomainLabel } from './utils'

async function resolveDefaultDomain(userDomain?: string): Promise<string> {
  if (userDomain)
    return userDomain

  try {
    const pkgPath = path.join(process.cwd(), 'package.json')
    const raw = await fsp.readFile(pkgPath, 'utf8')
    const pkg = JSON.parse(raw) as { name?: unknown }
    const label = typeof pkg.name === 'string' ? sanitizeDomainLabel(pkg.name) : 'app'
    return `${label}.localhost`
  }
  catch {
    return 'app.localhost'
  }
}

export interface RpxServeHandle<TServer extends { port?: number, stop: (closeActiveConnections?: boolean) => void | Promise<void> } = ReturnType<typeof Bun.serve>> {
  server: TServer
  domain: string
  stop: (closeActiveConnections?: boolean) => Promise<void>
}

/**
 * Start a `Bun.serve` server and front it with `rpx` on a custom local domain.
 * Detects the actual bound port (including ephemeral `port: 0`), preserves any
 * custom `TlsConfig`, and tears down both the Bun server and rpx on `stop()`.
 */
export async function serveWithRpx(
  serveOptions: Parameters<typeof Bun.serve>[0],
  rpxOptions: RpxPluginOptions = {},
): Promise<RpxServeHandle> {
  const {
    enabled = true,
    domain: userDomain,
    https = false,
    verbose = false,
    cleanUrls = false,
    changeOrigin = false,
    cleanup: cleanupOpts = { hosts: true, certs: false },
    _deps,
  } = rpxOptions

  const startProxiesFn = _deps?.startProxies ?? defaultStartProxies
  const cleanupFn = _deps?.cleanup ?? defaultCleanup

  const server = Bun.serve(serveOptions)
  const domain = await resolveDefaultDomain(userDomain)

  if (enabled && typeof server.port === 'number' && server.port > 0) {
    await startProxiesFn({
      from: `localhost:${server.port}`,
      to: domain,
      https: resolvePluginHttps(https, domain),
      cleanup: cleanupOpts,
      cleanUrls,
      changeOrigin,
      verbose,
      vitePluginUsage: true,
    })
  }

  let stopped = false
  const stop = async (closeActiveConnections = true): Promise<void> => {
    if (stopped)
      return
    stopped = true
    server.stop(closeActiveConnections)
    if (enabled) {
      await cleanupFn({
        domains: [domain],
        hosts: typeof cleanupOpts === 'boolean' ? cleanupOpts : cleanupOpts?.hosts,
        certs: typeof cleanupOpts === 'boolean' ? cleanupOpts : cleanupOpts?.certs,
        verbose,
        vitePluginUsage: true,
      })
    }
  }

  return { server, domain, stop }
}

/**
 * A Bun plugin to provide custom domain names for local development
 * instead of using localhost:port.
 *
 * When passed a `port` option (or used with a custom builder exposing `.serve`),
 * it starts rpx and registers clean signal teardown without calling `process.exit`
 * or installing broken `async` `'exit'` listeners. For direct `Bun.serve` apps,
 * prefer {@link serveWithRpx}.
 */
function RpxBunPlugin(options: RpxPluginOptions = {}): BunPlugin {
  const {
    enabled = true,
    domain: userDomain,
    port: configuredPort,
    https = false,
    verbose = false,
    cleanUrls = false,
    changeOrigin = false,
    cleanup: cleanupOpts = {
      hosts: true,
      certs: false,
    },
    _deps,
  } = options

  const startProxiesFn = _deps?.startProxies ?? defaultStartProxies
  const cleanupFn = _deps?.cleanup ?? defaultCleanup

  let serverPort: number | null = configuredPort ?? null
  let domain = ''
  let isProxyStarted = false
  let isCleaningUp = false
  let cleanupPromise: Promise<void> | null = null

  const debug = (...args: unknown[]) => {
    if (verbose)
      console.error('[bun-plugin-rpx]', ...args)
  }

  const exitHandler = async () => {
    if (!domain || !isProxyStarted || isCleaningUp) {
      debug('Skipping cleanup - proxy not started or already cleaning')
      return cleanupPromise ?? undefined
    }

    isCleaningUp = true
    debug('Starting cleanup process')

    try {
      cleanupPromise = cleanupFn({
        domains: [domain],
        hosts: typeof cleanupOpts === 'boolean' ? cleanupOpts : cleanupOpts?.hosts,
        certs: typeof cleanupOpts === 'boolean' ? cleanupOpts : cleanupOpts?.certs,
        verbose,
        vitePluginUsage: true,
      })

      await cleanupPromise
      isProxyStarted = false
      debug('Cleanup completed successfully')
    }
    catch (error) {
      console.error('Error during cleanup:', error)
    }
    finally {
      isCleaningUp = false
      cleanupPromise = null
    }
  }

  async function startRpx(port: number): Promise<void> {
    if (!port) {
      debug('No port provided, cannot start proxy')
      return
    }

    debug(`Starting RPX: ${domain} -> localhost:${port}`)

    const config = {
      from: `localhost:${port}`,
      to: domain,
      https: resolvePluginHttps(https, domain),
      cleanup: cleanupOpts,
      cleanUrls,
      changeOrigin,
      verbose,
      vitePluginUsage: true,
    }

    const colorUrl = (url: string) => colors.cyan(url.replace(/:(\d+)\//, (_, p) => `:${colors.bold(p)}/`))

    await startProxiesFn(config)
    isProxyStarted = true

    if (verbose) {
      const protocol = https ? 'https' : 'http'
      const proxiedUrl = `${protocol}://${domain}/`

      console.error(`\n  ${colors.green('➜')}  ${colors.bold('Local')}:   http://localhost:${port}`)
      console.error(`  ${colors.green('➜')}  ${colors.bold('Proxied URL')}: ${colorUrl(proxiedUrl)}`)

      if (https)
        console.error(`  ${colors.green('➜')}  ${colors.bold('SSL')}: ${colors.dim('TLS 1.2/1.3, HTTP/2')}`)
    }
  }

  return {
    name: 'bun-plugin-rpx',
    async setup(build) {
      if (!enabled) {
        debug('Plugin is disabled, skipping setup')
        return
      }

      domain = await resolveDefaultDomain(userDomain)

      // Only check/acquire sudo interactively when running in a TTY with no injected test deps
      if (!_deps && process.stdin.isTTY && (https || (!domain.includes('localhost') && !domain.includes('127.0.0.1')))) {
        try {
          const needsSudo = await needsSudoAccess({
            domain,
            https,
            verbose,
          })

          if (needsSudo) {
            debug('Sudo access required for setup')
            let hasSudoAccess = await checkInitialSudo()

            if (!hasSudoAccess) {
              process.stdout.write('\nSudo access required for proxy setup.\n')

              const sudo = Bun.spawn(['sudo', 'true'], {
                stdio: ['inherit', 'inherit', 'inherit'],
              })

              const exitCode = await sudo.exited
              hasSudoAccess = exitCode === 0

              if (!hasSudoAccess) {
                throw new Error('Failed to get sudo access. Please try again.')
              }
            }
          }
        }
        catch (error) {
          console.error('Error checking sudo requirements:', error)
        }
      }

      // If a custom builder exposes `.serve()`, wrap it safely; otherwise if an
      // explicit `port` was configured, start rpx directly.
      const buildWithServe = build as unknown as PluginBuilder
      if (typeof buildWithServe.serve === 'function') {
        const originalServe = buildWithServe.serve
        buildWithServe.serve = (serveOpts?) => {
          const server = originalServe(serveOpts)
          const originalStart = server.start

          server.start = async (...args) => {
            const result = await originalStart.apply(server, args)
            serverPort = result.port

            if (serverPort && !isProxyStarted) {
              await startRpx(serverPort)
            }

            return result
          }

          return server
        }
      }
      else if (serverPort && !isProxyStarted) {
        await startRpx(serverPort)
      }

      // Register async cleanup on SIGINT/SIGTERM/beforeExit only (never an async 'exit' listener).
      process.once('SIGINT', () => { void exitHandler() })
      process.once('SIGTERM', () => { void exitHandler() })
      process.once('beforeExit', () => { void exitHandler() })
    },
  }
}

async function checkInitialSudo(): Promise<boolean> {
  try {
    await execFileAsync('sudo', ['-n', 'true'])
    return true
  }
  catch {
    return false
  }
}

export { resolvePluginHttps, RpxBunPlugin, sanitizeDomainLabel }
export type { RpxPluginDeps, RpxPluginOptions } from './types'
export default RpxBunPlugin
