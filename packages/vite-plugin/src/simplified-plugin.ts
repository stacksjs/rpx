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
  let proxyUrl: string | undefined
  let cleanupInFlight: Promise<void> | null = null

  const runCleanup = async (): Promise<void> => {
    if (!activeDomains?.length)
      return
    if (cleanupInFlight)
      return cleanupInFlight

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

    configResolved(config) {
      if (config.command === 'build')
        return

      // Prevent HMR port conflicts when HMR is not explicitly opted into
      if (!options.enableHmr && config.server) {
        if (config.server.hmr === true) {
          config.server.hmr = {
            port: 20000 + Math.floor(Math.random() * 10000),
          }
        }
      }
    },

    async configureServer(viteServer: ViteDevServer) {
      if (!enabled)
        return

      const colorUrl = (url: string) => colors.cyan(url.replace(/:(\d+)\//, (_, port) => `:${colors.bold(port)}/`))
      const originalPrintUrls = viteServer.printUrls

      viteServer.printUrls = () => {
        if (!viteServer.resolvedUrls)
          return
        if (typeof originalPrintUrls === 'function')
          originalPrintUrls.call(viteServer)

        if (proxyUrl) {
          const protocol = options.https ? 'https' : 'http'
          console.log(`  ${colors.green('➜')}  ${colors.bold('Proxied URL')}: ${colorUrl(`${protocol}://${proxyUrl}/`)}`)
        }
      }

      const startProxy = async () => {
        const serverUrl = resolveBoundTarget(viteServer)
        const proxyConfig = buildConfig(options, serverUrl)
        activeDomains = [proxyConfig.to]
        proxyUrl = proxyConfig.to
        await startProxiesFn({
          ...proxyConfig,
          vitePluginUsage: true,
        })
      }

      if (viteServer.httpServer) {
        viteServer.httpServer.once('close', () => {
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
      await runCleanup()
    },
  }
}
