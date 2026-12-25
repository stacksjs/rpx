import type { ProxyRoute, ProxyServer } from '../src/proxy-handler'
import type { TrustedProxiesConfig } from '../src/trusted-proxies'
import type { ProxyOptions } from '../src/types'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { entryToRoute } from '../src/daemon'
import { mergeGatewayFragments } from '../src/gateway'
import { stopHealthChecks } from '../src/load-balancer'
import { createProxyFetchHandler } from '../src/proxy-handler'
import { cleanup, startProxies, startServer } from '../src/start'
import { resolveTrustedProxies } from '../src/trusted-proxies'

/** Two of Cloudflare's published ranges. */
const CLOUDFLARE: TrustedProxiesConfig = {
  ranges: ['173.245.48.0/20', '2400:cb00::/32'],
  header: 'CF-Connecting-IP',
}
const CDN_V4 = '173.245.50.9'
const CDN_V6 = '2400:cb00:12::9'
const STRANGER_V4 = '198.51.100.42'
const STRANGER_V6 = '2001:db8:ffff::42'
const VISITOR_V4 = '203.0.113.7'
const VISITOR_V6 = '2001:db8::7'

const HTTP_PORT = 49680

interface Seen {
  xff: string | null
  real: string | null
  cf: string | null
}

const seenBy = (headers: Headers): Seen => ({
  xff: headers.get('x-forwarded-for'),
  real: headers.get('x-real-ip'),
  cf: headers.get('cf-connecting-ip'),
})

describe('resolveTrustedProxies', () => {
  it('is off when unset or false', () => {
    expect(resolveTrustedProxies(undefined)).toBeUndefined()
    expect(resolveTrustedProxies(false)).toBeUndefined()
  })

  it('matches IPv4 and IPv6 ranges, single addresses and IPv4-mapped peers', () => {
    const trusted = resolveTrustedProxies({ ranges: [...CLOUDFLARE.ranges, '10.0.0.5', '::1'], header: ' CF-Connecting-IP ' })!
    expect(trusted.header).toBe('cf-connecting-ip')
    for (const address of ['173.245.48.0', '173.245.63.255', '::ffff:173.245.50.9', CDN_V6, '10.0.0.5', '::1'])
      expect([address, trusted.trusts(address)]).toEqual([address, true])
    for (const address of ['173.245.47.255', '173.245.64.0', '::ffff:173.245.64.0', '2400:cb01::1', '10.0.0.6', '::2', 'nonsense', ''])
      expect([address, trusted.trusts(address)]).toEqual([address, false])
  })

  it('refuses a configuration it cannot honour', () => {
    for (const range of ['173.245.48.0/33', '2400:cb00::/129', '1.2.3', '1.2.3.4/', '1.2.3.4/8/8', '1.2.3.4/-1', 'cloudflare', '', 'fe80::1%en0', 7 as unknown as string])
      expect(() => resolveTrustedProxies({ ...CLOUDFLARE, ranges: [range] })).toThrow('not an IP address or CIDR range')
    expect(() => resolveTrustedProxies({ ...CLOUDFLARE, ranges: [] })).toThrow('ranges')
    expect(() => resolveTrustedProxies({ header: 'CF-Connecting-IP' } as TrustedProxiesConfig)).toThrow('ranges')
    for (const header of ['', 'two words', 'a:b', undefined as unknown as string])
      expect(() => resolveTrustedProxies({ ...CLOUDFLARE, header })).toThrow('header')
  })
})

describe('forwarding the client behind a trusted proxy', () => {
  let upstream: ReturnType<typeof Bun.serve>

  beforeAll(() => {
    upstream = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => Response.json(seenBy(req.headers)) })
  })
  afterAll(() => {
    upstream.stop(true)
  })

  type Send = (peer: string | null, headers: Record<string, string>, trustedProxies?: TrustedProxiesConfig) => Promise<Seen>

  function route(trustedProxies?: TrustedProxiesConfig): ProxyRoute {
    return { sourceHost: `127.0.0.1:${upstream.port}`, trustedProxies: resolveTrustedProxies(trustedProxies) }
  }

  const request = (headers: Record<string, string>): Request =>
    new Request('https://pool.test/', { headers: { host: 'pool.test', ...headers } })

  const overHttp = (extra: Record<string, string>): Send => async (peer, headers, trustedProxies) => {
    const server: ProxyServer = { upgrade: () => false, requestIP: () => peer === null ? null : { address: peer } }
    const res = await createProxyFetchHandler(() => route(trustedProxies))(request({ ...headers, ...extra }), server)
    return await res!.json() as Seen
  }

  const overWebSocket: Send = async (peer, headers, trustedProxies) => {
    let data: any
    const server: ProxyServer = {
      upgrade(_req, options) {
        data = options?.data
        return true
      },
      requestIP: () => peer === null ? null : { address: peer },
    }
    const res = await createProxyFetchHandler(() => route(trustedProxies))(request({ ...headers, upgrade: 'websocket', connection: 'Upgrade' }), server)
    expect(res).toBeUndefined()
    return seenBy(new Headers(data.forwardHeaders))
  }

  // The transports write the forwarded headers separately. The pool declines
  // an event stream, which is what sends it through the fetch fallback.
  const paths: Array<[string, Send]> = [
    ['pooled HTTP', overHttp({})],
    ['fetch fallback', overHttp({ accept: 'text/event-stream' })],
    ['WebSocket', overWebSocket],
  ]

  for (const [name, send] of paths) {
    describe(name, () => {
      it('names the visitor when the peer is trusted', async () => {
        for (const peer of [CDN_V4, `::ffff:${CDN_V4}`, CDN_V6]) {
          for (const visitor of [VISITOR_V4, VISITOR_V6]) {
            expect(await send(peer, { 'cf-connecting-ip': visitor, 'x-forwarded-for': '9.9.9.9', 'x-real-ip': '9.9.9.9' }, CLOUDFLARE))
              .toEqual({ xff: visitor, real: visitor, cf: visitor })
          }
        }
      })

      it('ignores and drops the header from anybody else', async () => {
        for (const peer of [STRANGER_V4, `::ffff:${STRANGER_V4}`, STRANGER_V6]) {
          expect(await send(peer, { 'cf-connecting-ip': VISITOR_V4, 'x-forwarded-for': CDN_V4 }, CLOUDFLARE))
            .toEqual({ xff: peer, real: peer, cf: null })
        }
      })

      it('falls back to the peer when the header is missing or malformed', async () => {
        expect(await send(CDN_V4, {}, CLOUDFLARE)).toEqual({ xff: CDN_V4, real: CDN_V4, cf: null })
        for (const value of ['', 'unknown', '1.2.3', '999.1.1.1', `${VISITOR_V4}, ${STRANGER_V4}`, `${VISITOR_V4}:443`, `[${VISITOR_V6}]`, 'fe80::1%en0'])
          expect(await send(CDN_V6, { 'cf-connecting-ip': value }, CLOUDFLARE)).toEqual({ xff: CDN_V6, real: CDN_V6, cf: null })
      })

      it('trusts nobody when the peer is unknown, even if loopback is trusted', async () => {
        expect(await send(null, { 'cf-connecting-ip': VISITOR_V4 }, { ...CLOUDFLARE, ranges: ['127.0.0.1'] }))
          .toEqual({ xff: '127.0.0.1', real: '127.0.0.1', cf: null })
      })

      it('changes nothing when the setting is absent', async () => {
        expect(await send(CDN_V4, { 'cf-connecting-ip': VISITOR_V4, 'x-forwarded-for': '9.9.9.9' }))
          .toEqual({ xff: CDN_V4, real: CDN_V4, cf: VISITOR_V4 })
      })
    })
  }
})

describe('trustedProxies through a running listener', () => {
  let upstream: ReturnType<typeof Bun.serve>
  const LOOPBACK: TrustedProxiesConfig = { ranges: ['127.0.0.0/8', '::1'], header: 'CF-Connecting-IP' }

  beforeAll(() => {
    upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, server) {
        const seen = JSON.stringify(seenBy(req.headers))
        return server.upgrade(req, { data: seen as any }) ? undefined : new Response(seen)
      },
      websocket: {
        open: (ws) => { ws.send(ws.data as unknown as string) },
        message() {},
      },
    })
  })
  afterAll(() => {
    upstream.stop(true)
  })
  afterEach(async () => {
    await cleanup({ hosts: false, certs: false, domains: [] })
  })

  const options = (proxies: Array<Record<string, unknown>>, extra: Partial<ProxyOptions> = {}): ProxyOptions => ({
    proxies: proxies.map(proxy => ({ from: `127.0.0.1:${upstream.port}`, ...proxy })),
    https: false,
    singlePortMode: true,
    httpPort: HTTP_PORT,
    hostsManagement: false,
    cleanup: { hosts: false, certs: false },
    ...extra,
  } as ProxyOptions)

  async function get(host: string): Promise<Seen> {
    const res = await fetch(`http://127.0.0.1:${HTTP_PORT}/`, { headers: { host, 'cf-connecting-ip': VISITOR_V4 }, keepalive: false })
    return await res.json() as Seen
  }

  function openSocket(host: string): Promise<Seen> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${HTTP_PORT}/`, { headers: { host, 'cf-connecting-ip': VISITOR_V6 } } as any)
      ws.addEventListener('message', (event) => {
        resolve(JSON.parse(String(event.data)))
        ws.close()
      })
      ws.addEventListener('error', () => reject(new Error('websocket failed')))
    })
  }

  it('applies the shared setting to every proxy except one that turns it off', async () => {
    await startProxies(options([{ to: 'a.test' }, { to: 'b.test', trustedProxies: false }], { trustedProxies: LOOPBACK }))
    expect((await get('a.test')).xff).toBe(VISITOR_V4)
    expect(await openSocket('a.test')).toEqual({ xff: VISITOR_V6, real: VISITOR_V6, cf: VISITOR_V6 })
    expect((await get('b.test')).xff).toEndWith('127.0.0.1')
    expect((await openSocket('b.test')).xff).toEndWith('127.0.0.1')
  })

  it('takes a changed setting on reload', async () => {
    const gateway = await startProxies(options([{ to: 'a.test' }]))
    expect((await get('a.test')).xff).toEndWith('127.0.0.1')
    expect(await gateway!.reload(options([{ to: 'a.test', trustedProxies: LOOPBACK }]))).toEqual({ status: 'applied' })
    expect((await get('a.test')).xff).toBe(VISITOR_V4)
    await expect(gateway!.reload(options([{ to: 'a.test', trustedProxies: { ...LOOPBACK, ranges: ['nope'] } }]))).rejects.toThrow('nope')
    expect((await get('a.test')).xff).toBe(VISITOR_V4)
  })

  it('reaches a proxy with a listener of its own', async () => {
    await startServer({
      from: `127.0.0.1:${upstream.port}`,
      to: 'localhost',
      https: false,
      httpPort: HTTP_PORT,
      hostsManagement: false,
      cleanup: false,
      cleanUrls: false,
      vitePluginUsage: false,
      verbose: false,
      trustedProxies: LOOPBACK,
    })
    expect((await get('localhost')).xff).toBe(VISITOR_V4)
  })
})

describe('trustedProxies in stored routes', () => {
  it('reaches a daemon route', () => {
    const entry = { id: 'a', from: 'localhost:3000', to: 'a.test', createdAt: new Date().toISOString(), trustedProxies: CLOUDFLARE }
    const route = entryToRoute(entry, new Map())
    stopHealthChecks(route.upstreamPool!)
    expect(route.trustedProxies?.trusts(CDN_V4)).toBe(true)
  })

  it('keeps a gateway fragment to its own routes, and reports an invalid one', () => {
    const warnings: string[] = []
    const own: TrustedProxiesConfig = { ranges: ['10.0.0.0/8'], header: 'X-Client' }
    const merged = mergeGatewayFragments([
      { file: 'a.json', fragment: { trustedProxies: CLOUDFLARE, proxies: [{ to: 'a.test', from: 'localhost:1' }, { to: 'a2.test', from: 'localhost:1', trustedProxies: own }, { to: 'a3.test', from: 'localhost:1', trustedProxies: false }] } },
      { file: 'b.json', fragment: { proxies: [{ to: 'b.test', from: 'localhost:2' }] } },
      { file: 'c.json', fragment: { trustedProxies: { ...CLOUDFLARE, ranges: ['bad'] }, proxies: [{ to: 'c.test', from: 'localhost:3' }] } },
    ], { onWarning: message => warnings.push(message) }) as { proxies: Array<{ to: string, trustedProxies?: unknown }> }
    expect(merged.proxies.map(proxy => [proxy.to, proxy.trustedProxies || undefined])).toEqual([
      ['a.test', CLOUDFLARE],
      ['a2.test', own],
      ['a3.test', undefined],
      ['b.test', undefined],
      ['c.test', undefined],
    ])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('c.json')
  })
})
