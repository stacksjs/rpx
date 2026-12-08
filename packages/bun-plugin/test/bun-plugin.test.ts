import type { CleanupOptions, ProxyOptions } from '@stacksjs/rpx'
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import DefaultPlugin, { resolvePluginHttps, RpxBunPlugin, sanitizeDomainLabel, serveWithRpx } from '../src/index'

describe('bun-plugin-rpx', () => {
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

  it('sanitizes scoped and invalid npm package names into valid DNS labels', () => {
    expect(sanitizeDomainLabel('@stacksjs/rpx')).toBe('stacksjs-rpx')
    expect(sanitizeDomainLabel('@my-org/Web_App.v2')).toBe('my-org-web-app-v2')
    expect(sanitizeDomainLabel('   ')).toBe('app')
    expect(sanitizeDomainLabel('a'.repeat(100)).length).toBeLessThanOrEqual(63)
  })

  it('preserves custom TlsConfig objects in resolvePluginHttps', () => {
    expect(resolvePluginHttps(false, 'app.localhost')).toBe(false)
    const defaultTls = resolvePluginHttps(true, 'app.localhost')
    expect(defaultTls).toBeTruthy()
    expect(typeof defaultTls).toBe('object')

    const custom = resolvePluginHttps({
      certPath: '/custom/cert.pem',
      keyPath: '/custom/key.pem',
    }, 'app.localhost')
    expect(custom).toMatchObject({
      certPath: '/custom/cert.pem',
      keyPath: '/custom/key.pem',
    })
  })

  it('skips setup when disabled and handles builders without .serve cleanly', async () => {
    expect(DefaultPlugin).toBe(RpxBunPlugin)

    const disabled = RpxBunPlugin({
      enabled: false,
      port: 3000,
      _deps: { startProxies: startProxiesMock, cleanup: cleanupMock },
    })
    await disabled.setup({} as any)
    expect(startProxiesMock).toHaveBeenCalledTimes(0)

    // Standard Bun.build plugin builder has no `.serve`; explicit `port` starts rpx cleanly
    const withPort = RpxBunPlugin({
      domain: 'api.localhost',
      port: 4321,
      https: { certPath: '/x/c.pem', keyPath: '/x/k.pem' },
      changeOrigin: true,
      _deps: { startProxies: startProxiesMock, cleanup: cleanupMock },
    })
    await withPort.setup({} as any)
    expect(startProxiesMock).toHaveBeenCalledTimes(1)
    expect(startedWith[0]).toMatchObject({
      from: 'localhost:4321',
      to: 'api.localhost',
      changeOrigin: true,
      https: expect.objectContaining({ certPath: '/x/c.pem', keyPath: '/x/k.pem' }),
    })
  })

  it('wraps Bun.serve via serveWithRpx using the actual bound ephemeral port and cleans up on stop()', async () => {
    const handle = await serveWithRpx(
      {
        port: 0,
        hostname: '127.0.0.1',
        fetch: () => new Response('ok'),
      },
      {
        domain: 'bun-app.localhost',
        cleanUrls: true,
        _deps: { startProxies: startProxiesMock, cleanup: cleanupMock },
      },
    )

    try {
      expect(handle.domain).toBe('bun-app.localhost')
      expect(typeof handle.server.port).toBe('number')
      expect(handle.server.port!).toBeGreaterThan(0)
      expect(startProxiesMock).toHaveBeenCalledTimes(1)
      expect(startedWith[0]).toMatchObject({
        from: `127.0.0.1:${handle.server.port}`,
        to: 'bun-app.localhost',
        cleanUrls: true,
        vitePluginUsage: true,
      })

      const res = await fetch(`http://127.0.0.1:${handle.server.port}/`)
      expect(await res.text()).toBe('ok')
    }
    finally {
      await handle.stop(true)
    }

    expect(cleanupMock).toHaveBeenCalledTimes(1)
    expect(cleanedWith[0]).toMatchObject({
      domains: ['bun-app.localhost'],
      vitePluginUsage: true,
    })
  })
})
