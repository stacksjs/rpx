/* eslint-disable no-console */
import type { CleanupOptions, ProxyOptions } from '@stacksjs/rpx'
import type { AddressInfo } from 'node:net'
import type { Plugin, ViteDevServer } from 'vite'
import type { VitePluginRpxOptions } from './types'
import { cleanup as defaultCleanup, colors, startProxies as defaultStartProxies } from '@stacksjs/rpx'
import { buildConfig } from './utils'

export interface SimplifiedPluginDeps {
  startProxies?: (options?: ProxyOptions) => Promise<void>
  cleanup?: (options?: CleanupOptions) => Promise<void>
}

export interface SimplifiedPluginOptions extends VitePluginRpxOptions {
  /** Optional dependency injection hooks (primarily for testing). */
  _deps?: SimplifiedPluginDeps
}

function resolveBoundTarget(server: ViteDevServer): string {
  const address = server.httpServer?.address()
  const configHost = typeof server.config.server.host === 'string' && server.config.server.host !== '0.0.0.0' && server.config.server.host !== '::'
    ? server.config.server.host
    : 'localhost'

  if (address && typeof address === 'object') {
    const info = address as AddressInfo
    const host = info.address && info.address !== '0.0.0.0' && info.address !== '::'
      ? (info.address.includes(':') ? `[${info.address}]` : info.address)
      : configHost
    return `${host}:${info.port}`
  }

  const fallbackPort = server.config.server.port || 5173
  return `${configHost}:${fallbackPort}`
}

// eslint-disable-next-line pickier/no-unused-vars
export function SimplifiedVitePlugin(options: SimplifiedPluginOptions = {}): Plugin {
  const {
    enabled = true,
    verbose = false,
    cleanup: cleanupOpts = { hosts: true, certs: false },
    _deps,
  } = options

  const startProxiesFn = _deps?.startProxies ?? defaultStartProxies
  const cleanupFn = _deps?.cleanup ?? defaultCleanup

  let activeDomains: string[] | null = null
  let proxyUrl: string = options.domain || 'rpx.localhost'
  let closed = false
  let startInFlight: Promise<void> | null = null
  let cleanupInFlight: Promise<void> | null = null

  const runCleanup = async (): Promise<void> => {
    if (cleanupInFlight)
      return cleanupInFlight
    // Wait for any in-flight startup to settle so a Bun listener created mid-close is torn down too.
    if (startInFlight)
      await startInFlight.catch(() => {})
    if (!activeDomains?.length)
      return

    const domainsToClean = activeDomains
    activeDomains = null
    cleanupInFlight = cleanupFn({
      domains: domainsToClean,
      hosts: typeof cleanupOpts === 'boolean' ? cleanupOpts : cleanupOpts?.hosts,
      certs: typeof cleanupOpts === 'boolean' ? cleanupOpts : cleanupOpts?.certs,
      verbose,
      vitePluginUsage: true,
    }).finally(() => {
      cleanupInFlight = null
    })
    return cleanupInFlight
  }

  return {
    name: 'vite-plugin-rpx',
    enforce: 'pre',
    apply: 'serve',

    config(userConfig, { command }) {
      if (command === 'build' || !enabled)
        return
      // In Vite 5–8, `server.hmr` defaults to `undefined` (enabled). Disable HMR
      // cleanly via the `config` hook (rather than mutating read-only `configResolved`
      // or picking a random plain-WS port that breaks HTTPS) when `enableHmr` is off.
      if (!options.enableHmr && userConfig.server?.hmr !== false) {
        return {
          server: {
            hmr: false,
          },
        }
      }
    },

    async configureServer(viteServer: ViteDevServer) {
      if (!enabled)
        return

      closed = false
      const colorUrl = (url: string) => colors.cyan(url.replace(/:(\d+)\//, (_, port) => `:${colors.bold(port)}/`))
      const originalPrintUrls = viteServer.printUrls

      viteServer.printUrls = () => {
        if (!viteServer.resolvedUrls)
          return
        if (typeof originalPrintUrls === 'function')
          originalPrintUrls.call(viteServer)

        if (proxyUrl) {
          const protocol = options.https ? 'https' : 'http'
          const rawBase = viteServer.config?.base || '/'
          const basePath = rawBase.startsWith('/') ? rawBase : `/${rawBase}`
          console.log(`  ${colors.green('➜')}  ${colors.bold('Proxied URL')}: ${colorUrl(`${protocol}://${proxyUrl}${basePath}`)}`)
        }
      }

      const startProxy = async () => {
        if (closed)
          return
        const run = (async () => {
          const serverUrl = resolveBoundTarget(viteServer)
          const proxyConfig = buildConfig(options, serverUrl)
          proxyUrl = proxyConfig.to
          if (closed)
            return
          activeDomains = [proxyConfig.to]
          await startProxiesFn({
            ...proxyConfig,
            vitePluginUsage: true,
          })
        })()
        startInFlight = run
        try {
          await run
        }
        finally {
          if (startInFlight === run)
            startInFlight = null
        }
        if (closed)
          await runCleanup()
      }

      if (viteServer.httpServer) {
        viteServer.httpServer.once('close', () => {
          closed = true
          void runCleanup().catch(err => console.error('[vite-plugin-rpx] cleanup failed:', err))
        })

        if (viteServer.httpServer.listening) {
          await startProxy()
        }
        else {
          viteServer.httpServer.once('listening', () => {
            void startProxy().catch(err => console.error('[vite-plugin-rpx] failed to start proxy:', err))
          })
        }
      }
      else {
        await startProxy()
      }
    },

    async closeBundle() {
      closed = true
      await runCleanup()
    },
  }
}
