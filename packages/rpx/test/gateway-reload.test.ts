/**
 * A shared gateway takes new routes without closing its listener. These run a
 * real listener with real upstreams, because the promise under test is about
 * connections: no request may fail while another tenant's routes change.
 */
import type { ProxyOptions } from '../src/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { listenerChange, missingCertificate } from '../src/gateway-reload'
import { OnDemandCertManager } from '../src/on-demand'
import { cleanup, startProxies } from '../src/start'

const HTTPS_PORT = 49543
const HTTP_PORT = 49580

describe('startProxies reload', () => {
  let dir: string
  const upstreams: Array<ReturnType<typeof Bun.serve>> = []

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-reload-'))
  })

  afterEach(async () => {
    await cleanup({ hosts: false, certs: false, domains: [] })
    for (const server of upstreams.splice(0))
      await server.stop(true)
    await fsp.rm(dir, { recursive: true, force: true })
  })

  function upstream(name: string, delay = 0): string {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        await Bun.sleep(delay)
        return new Response(name)
      },
    })
    upstreams.push(server)
    return `localhost:${server.port}`
  }

  async function certificate(host: string): Promise<void> {
    const made = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-keyout', path.join(dir, `${host}.key`), '-out', path.join(dir, `${host}.crt`), '-days', '30', '-nodes', '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`])
    expect(made.exitCode).toBe(0)
  }

  function options(routes: Record<string, string>, extra: Partial<ProxyOptions> = {}): ProxyOptions {
    return {
      proxies: Object.entries(routes).map(([to, from]) => ({ to, from })),
      https: true,
      httpsPort: HTTPS_PORT,
      httpPort: HTTP_PORT,
      productionCerts: { certsDir: dir, certsDirServerNames: Object.keys(routes) },
      hostsManagement: false,
      cleanup: { hosts: false, certs: false },
      ...extra,
    } as ProxyOptions
  }

  async function get(host: string, headers: Record<string, string> = {}): Promise<string> {
    const response = await fetch(`https://localhost:${HTTPS_PORT}/`, {
      headers: { host, ...headers },
      keepalive: false,
      tls: { rejectUnauthorized: false },
    } as RequestInit)
    return `${response.status} ${await response.text()}`
  }

  it('moves one site to a new upstream without failing a single request to another', async () => {
    await certificate('a.example.com')
    await certificate('b.example.com')
    const steady = upstream('steady')
    const gateway = await startProxies(options({ 'a.example.com': steady, 'b.example.com': upstream('old') }))
    expect(gateway).not.toBeNull()
    expect(await get('b.example.com')).toBe('200 old')

    let running = true
    const seen: string[] = []
    const traffic = Promise.all(Array.from({ length: 4 }, async () => {
      while (running)
        seen.push(await get('a.example.com').catch(error => String(error)))
    }))
    for (const name of ['one', 'two', 'three', 'four', 'five']) {
      expect(await gateway!.reload(options({ 'a.example.com': steady, 'b.example.com': upstream(name) }))).toEqual({ status: 'applied' })
      expect(await get('b.example.com')).toBe(`200 ${name}`)
    }
    running = false
    await traffic

    expect(seen.length).toBeGreaterThan(10)
    expect(seen.filter(result => result !== '200 steady')).toEqual([])
  })

  it('lets a request in flight finish against the upstream it started with', async () => {
    await certificate('a.example.com')
    const gateway = await startProxies(options({ 'a.example.com': upstream('before', 300) }))
    const pending = get('a.example.com')
    await Bun.sleep(100)
    await gateway!.reload(options({ 'a.example.com': upstream('after') }))
    expect(await get('a.example.com')).toBe('200 after')
    expect(await pending).toBe('200 before')
  })

  it('adds and removes sites, and applies a changed origin guard', async () => {
    await certificate('a.example.com')
    const a = upstream('a')
    const gateway = await startProxies(options({ 'a.example.com': a }))
    // Not issued yet: the route serves while the certificate is requested.
    expect(await gateway!.reload(options({ 'a.example.com': a, 'new.example.com': upstream('new') }))).toEqual({ status: 'applied' })
    expect(await get('new.example.com')).toBe('200 new')

    const guarded = options({ 'a.example.com': a }, { originGuard: { header: 'x-origin', value: 'secret', hosts: ['a.example.com'] } })
    expect(await gateway!.reload(guarded)).toEqual({ status: 'applied' })
    expect(await get('new.example.com')).toStartWith('404')
    expect(await get('a.example.com')).toStartWith('403')
    expect(await get('a.example.com', { 'x-origin': 'secret' })).toBe('200 a')
  })

  it('asks for a restart, and changes nothing, when a site needs a certificate it is not serving', async () => {
    await certificate('a.example.com')
    const a = upstream('a')
    const gateway = await startProxies(options({ 'a.example.com': a }))
    await certificate('b.example.com')
    expect(await gateway!.reload(options({ 'a.example.com': upstream('moved'), 'b.example.com': upstream('b') }))).toEqual({ status: 'restart', reason: 'new certificate for b.example.com' })
    expect(await get('a.example.com')).toBe('200 a')
    expect(await get('b.example.com')).toStartWith('404')
  })

  it('keeps the current routes when the new configuration is invalid', async () => {
    await certificate('a.example.com')
    const gateway = await startProxies(options({ 'a.example.com': upstream('a') }))
    await expect(gateway!.reload(options({ 'a.example.com': 'http://[not a host' }))).rejects.toThrow()
    expect(await get('a.example.com')).toBe('200 a')
    expect(await gateway!.reload(options({ 'a.example.com': upstream('fixed') }))).toEqual({ status: 'applied' })
    expect(await get('a.example.com')).toBe('200 fixed')
  })

  it('reloads a plain HTTP gateway too', async () => {
    const plain = (routes: Record<string, string>) => options(routes, { https: false, singlePortMode: true })
    const gateway = await startProxies(plain({ 'a.example.com': upstream('old') }))
    expect(await gateway!.reload(plain({ 'a.example.com': upstream('new') }))).toEqual({ status: 'applied' })
    const response = await fetch(`http://localhost:${HTTP_PORT}/`, { headers: { host: 'a.example.com' } })
    expect(await response.text()).toBe('new')
  })
})

describe('reload rules', () => {
  const base = { https: true, onDemandTls: { enabled: true, allowedSuffixes: ['a.com'], certsDir: '/certs' } }

  it('takes routes and issuance policy live, and leaves listener settings to a restart', () => {
    expect(listenerChange(base, { ...base, proxies: [{ from: 'x', to: 'y' }] })).toBeNull()
    expect(listenerChange(base, { ...base, onDemandTls: { ...base.onDemandTls, allowedSuffixes: ['b.com'] } })).toBeNull()
    expect(listenerChange(base, { ...base, https: false })).toBe('https changed')
    expect(listenerChange(base, { ...base, onDemandTls: { ...base.onDemandTls, staging: true } })).toBe('onDemandTls changed')
    expect(listenerChange(base, { ...base, onDemandTls: undefined })).toBe('onDemandTls changed')
    expect(listenerChange(base, { ...base, proxies: [{ start: { command: 'x' } }] })).toContain('command')
  })

  it('needs a restart for a new or renewed certificate, not for one no longer routed', () => {
    const a = { serverName: 'a.com', cert: '1', key: '1' }
    const b = { serverName: 'b.com', cert: '2', key: '2' }
    expect(missingCertificate([a, b], [a])).toBeNull()
    expect(missingCertificate([a], [a, b])).toBe('b.com')
    expect(missingCertificate([a], [{ ...a, cert: 'renewed' }])).toBe('a.com')
  })

  it('forgets refusals when the issuance policy changes', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-policy-'))
    try {
      let issued = 0
      const manager = new OnDemandCertManager({
        config: { enabled: true, allowedSuffixes: ['a.com'] },
        certsDir: dir,
        issuer: async () => {
          issued++
          throw new Error('no ACME in tests')
        },
      })
      await manager.ensureCert('b.com')
      expect(issued).toBe(0)
      manager.updatePolicy({ allowedSuffixes: ['b.com'] })
      await manager.ensureCert('b.com')
      expect(issued).toBe(1)
      manager.updatePolicy({ allowedSuffixes: ['b.com'] })
      await manager.ensureCert('b.com')
      expect(issued).toBe(1)
    }
    finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })
})
