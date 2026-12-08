import type { CleanupOptions, ProxyOptions } from '@stacksjs/rpx'
import type { ViteDevServer } from 'vite'
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import DefaultPlugin, { SimplifiedVitePlugin, VitePluginRpx } from '../src/index'
import { buildConfig, getDefaultSSLConfig } from '../src/utils'

function createFakeViteServer(opts: { port?: number, host?: string | boolean, listening?: boolean } = {}) {
  const emitter = new EventEmitter()
  const port = opts.port ?? 5174
  const httpServer = Object.assign(emitter, {
    listening: opts.listening ?? true,
    address: () => ({ address: '127.0.0.1', family: 'IPv4', port }),
    close: mock((cb?: () => void) => {
      cb?.()
    }),
  })
  const printUrls = mock(() => {})
  const server = {
    httpServer,
    printUrls,
    config: {
      server: {
        host: opts.host ?? 'localhost',
        port: 5173, // intentionally different from bound port to verify address() is preferred
      },
    },
    resolvedUrls: {
      local: [`http://localhost:${port}/`],
      network: [],
    },
  } as unknown as ViteDevServer
  return { server, httpServer, printUrls }
}

describe('vite-plugin-rpx', () => {
  const startedWith: ProxyOptions[] = []
  const cleanedWith: CleanupOptions[] = []
  const startProxiesMock = mock(async (opts?: ProxyOptions) => {
    if (opts)
      startedWith.push(opts)
  })
  const cleanupMock = mock(async (opts?: CleanupOptions) => {
    if (opts)
      cleanedWith.push(opts)
  })

  beforeEach(() => {
    startedWith.length = 0
    cleanedWith.length = 0
    startProxiesMock.mockClear()
    cleanupMock.mockClear()
  })

  it('default-exports SimplifiedVitePlugin with the expected Vite hook shape', () => {
    expect(DefaultPlugin).toBe(SimplifiedVitePlugin)
    const plugin = SimplifiedVitePlugin({ domain: 'app.localhost' })
    expect(plugin.name).toBe('vite-plugin-rpx')
    expect(plugin.enforce).toBe('pre')
    expect(plugin.apply).toBe('serve')
    expect(typeof plugin.config).toBe('function')
    expect(typeof plugin.configureServer).toBe('function')
    expect(typeof plugin.closeBundle).toBe('function')
  })

  it('builds a full SingleProxyConfig with defaults and forwards changeOrigin + regenerateUntrustedCerts', () => {
    const cfg = buildConfig({
      domain: 'my-app.localhost',
      cleanUrls: true,
      changeOrigin: true,
      regenerateUntrustedCerts: true,
      verbose: true,
    }, '127.0.0.1:5174')

    expect(cfg.from).toBe('127.0.0.1:5174')
    expect(cfg.to).toBe('my-app.localhost')
    expect(cfg.cleanUrls).toBe(true)
    expect(cfg.changeOrigin).toBe(true)
    expect(cfg.regenerateUntrustedCerts).toBe(true)
    expect(cfg.vitePluginUsage).toBe(true)
    expect(cfg.https).toBe(false)

    // Missing domain falls back safely to rpx.localhost instead of undefined
    expect(buildConfig({}).to).toBe('rpx.localhost')
    expect(getDefaultSSLConfig().certPath).toContain('stacks.localhost.crt')
  })

  it('starts the reverse proxy using the actual bound httpServer port and cleans up on close', async () => {
    const plugin = SimplifiedVitePlugin({
      domain: 'demo.localhost',
      https: false,
      changeOrigin: true,
      _deps: { startProxies: startProxiesMock, cleanup: cleanupMock },
    })

    const { server, httpServer } = createFakeViteServer({ port: 5179, listening: true })
    await (plugin.configureServer as (s: ViteDevServer) => Promise<void>)(server)

    expect(startProxiesMock).toHaveBeenCalledTimes(1)
    expect(startedWith[0]).toMatchObject({
      from: '127.0.0.1:5179',
      to: 'demo.localhost',
      changeOrigin: true,
      vitePluginUsage: true,
    })

    // Closing the Vite httpServer triggers idempotent cleanup with vitePluginUsage: true
    httpServer.emit('close')
    await (plugin.closeBundle as () => Promise<void>)()
    expect(cleanupMock).toHaveBeenCalledTimes(1)
    expect(cleanedWith[0]).toMatchObject({
      domains: ['demo.localhost'],
      vitePluginUsage: true,
    })
  })

  it('waits for httpServer listening event when not yet listening', async () => {
    const plugin = SimplifiedVitePlugin({
      domain: 'late.localhost',
      _deps: { startProxies: startProxiesMock, cleanup: cleanupMock },
    })

    const { server, httpServer } = createFakeViteServer({ port: 5188, listening: false })
    await (plugin.configureServer as (s: ViteDevServer) => Promise<void>)(server)
    expect(startProxiesMock).toHaveBeenCalledTimes(0)

    httpServer.emit('listening')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(startProxiesMock).toHaveBeenCalledTimes(1)
    expect(startedWith[0]).toMatchObject({ from: '127.0.0.1:5188', to: 'late.localhost' })
  })

  it('does nothing when disabled', async () => {
    const plugin = SimplifiedVitePlugin({
      enabled: false,
      domain: 'disabled.localhost',
      _deps: { startProxies: startProxiesMock, cleanup: cleanupMock },
    })
    const { server } = createFakeViteServer()
    await (plugin.configureServer as (s: ViteDevServer) => Promise<void>)(server)
    expect(startProxiesMock).toHaveBeenCalledTimes(0)
  })

  it('respects enableHmr in both SimplifiedVitePlugin and legacy VitePluginRpx', () => {
    const simplified = SimplifiedVitePlugin({ enableHmr: false })
    const configResult = (simplified.config as (c: any, env: any) => any)({ server: {} }, { command: 'serve' })
    expect(configResult).toEqual({ server: { hmr: false } })

    const simplifiedKeepHmr = SimplifiedVitePlugin({ enableHmr: true })
    expect((simplifiedKeepHmr.config as (c: any, env: any) => any)({ server: {} }, { command: 'serve' })).toBeUndefined()

    const legacyKeepHmr = VitePluginRpx({ domain: 'hmr.localhost', enableHmr: true })
    const cfg2 = { command: 'serve', server: { hmr: true as boolean | Record<string, unknown> } }
    ;(legacyKeepHmr.configResolved as (c: any) => void)(cfg2)
    expect(cfg2.server.hmr).toBe(true)
  })
})
