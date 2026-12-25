import type { AddressInfo } from 'node:net'
import * as net from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { canonicalizeRoutePath, forwardablePath } from '../src/host-routes'
import { createProxyFetchHandler } from '../src/proxy-handler'
import { resolvePathRewrite } from '../src/utils'

describe('forwardablePath', () => {
  it.each([
    '/@scope%2Fname',
    '/search/what%3Fnow',
    '/tag/c%23',
    '/sale/100%25',
    '/caf%C3%A9/men%C3%BC',
    '/a%20b',
    '/x%2520y',
    '/a//b',
    '/n%0D%0Ax',
    '/p%5Cq',
    '/bad%ZZ',
    '/.well-known/x',
  ])('sends %s exactly as the client encoded it', (path) => {
    expect(forwardablePath(path)).toBe(path)
  })

  it('removes a prefix without decoding what follows it', () => {
    expect(forwardablePath('/docs/@scope%2Fname', '/docs')).toBe('/@scope%2Fname')
    expect(forwardablePath('/docs/a%20b/', '/docs')).toBe('/a%20b/')
    expect(forwardablePath('/docs', '/docs')).toBe('/')
    expect(forwardablePath('/docs/', '/docs')).toBe('/')
    expect(forwardablePath('/a/b/c%23', '/a/b')).toBe('/c%23')
    expect(forwardablePath('/docsearch/a%20b', '/docs')).toBe('/docsearch/a%20b')
  })

  it('removes a prefix however the client spelled it', () => {
    expect(forwardablePath('//docs/a%20b', '/docs')).toBe('/a%20b')
    expect(forwardablePath('/%64ocs/a%20b', '/docs')).toBe('/a%20b')
    expect(forwardablePath('/a//b/c%23', '/a/b')).toBe('/c%23')
    expect(forwardablePath('/%64ocs', '/docs')).toBe('/')
    expect(forwardablePath('/docs%2Fa%20b', '/docs')).toBe('/a%20b')
  })

  it('sends the resolved path when an encoded separator hides a dot segment', () => {
    expect(forwardablePath('/admin/..%2fpublic%20x')).toBe('/public%20x')
    expect(forwardablePath('/admin/..%5Cpublic')).toBe('/public')
    expect(forwardablePath('/docs/..%2f..%2fetc%3F', '/docs')).toBe('/etc%3F')
    expect(forwardablePath('/docs/x%2f..%2fy%0D%0A', '/docs')).toBe('/y%0D%0A')
  })

  it('always means the path the gateway matched on', () => {
    const parts = ['a', 'docs', '%64ocs', '..', '.', '%2e%2e', '..%2f', '%2F', '%5C', 'b%20c', '%25', '', 'é', '%ZZ']
    for (const a of parts) {
      for (const b of parts) {
        for (const c of parts) {
          const raw = `/${a}/${b}/${c}`
          // An invalid escape has no faithful encoding once its path is resolved.
          if (raw.includes('%ZZ'))
            continue
          expect(canonicalizeRoutePath(forwardablePath(raw)), raw).toBe(canonicalizeRoutePath(raw))
          const full = canonicalizeRoutePath(raw)
          const inside = full === '/docs' || full.startsWith('/docs/')
          expect(canonicalizeRoutePath(forwardablePath(raw, '/docs')), `${raw} under /docs`)
            .toBe(inside ? full.slice(5) || '/' : full)
        }
      }
    }
  })
})

describe('resolvePathRewrite', () => {
  it('keeps the encoding with and without stripPrefix', () => {
    expect(resolvePathRewrite('/api/a%20b%2Fc', [{ from: '/api', to: 'localhost:1' }])?.targetPath).toBe('/api/a%20b%2Fc')
    expect(resolvePathRewrite('/api/a%20b%2Fc', [{ from: '/api', to: 'localhost:1', stripPrefix: true }])?.targetPath).toBe('/a%20b%2Fc')
    expect(resolvePathRewrite('//%61pi/a%20b', [{ from: '/api', to: 'localhost:1', stripPrefix: true }])?.targetPath).toBe('/a%20b')
  })
})

describe('the request line an upstream receives', () => {
  const lines: string[] = []
  let upstream: net.Server
  let host = ''

  beforeAll(async () => {
    upstream = net.createServer((socket) => {
      socket.on('error', () => {})
      socket.on('data', (chunk) => {
        lines.push(chunk.toString('latin1').split('\r\n')[0]!)
        socket.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok')
      })
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    host = `127.0.0.1:${(upstream.address() as AddressInfo).port}`
  })
  afterAll(() => { upstream.close() })

  it.each([
    ['/a%20b?q=%2F', '/a%20b?q=%2F'],
    ['/what%3Fnow?q=1', '/what%3Fnow?q=1'],
    ['/@scope%2Fname', '/@scope%2Fname'],
    ['/100%25', '/100%25'],
    ['/n%0D%0Ax-injected:%201', '/n%0D%0Ax-injected:%201'],
  ])('%s', async (path, expected) => {
    lines.length = 0
    const handler = createProxyFetchHandler(() => ({ sourceHost: host }))
    const res = await handler(new Request(`http://app.test${path}`, { headers: { host: 'app.test' } }))
    expect(res?.status).toBe(200)
    expect(lines).toEqual([`GET ${expected} HTTP/1.1`])
  })

  it('keeps encoded characters out of a redirect header', async () => {
    const handler = createProxyFetchHandler(() => ({
      redirect: { to: 'https://new.test', status: 301, preservePath: true },
      basePath: '/old',
      stripBasePathPrefix: true,
    }))
    const res = await handler(new Request('http://app.test/old/a%20b%0D%0Ac?q=1', { headers: { host: 'app.test' } }))
    expect(res?.headers.get('location')).toBe('https://new.test/a%20b%0D%0Ac?q=1')
  })
})
