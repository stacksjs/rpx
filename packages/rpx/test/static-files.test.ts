import { describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  cleanUrl,
  contentTypeFor,
  resolveStaticFile,
  resolveStaticRoute,
  safeRelativePath,
  serveStaticFile,
} from '../src/static-files'

const ROOT = '/srv/site'

describe('resolveStaticRoute', () => {
  it('expands a string shorthand to defaults', () => {
    expect(resolveStaticRoute('/srv/site', false)).toEqual({
      dir: '/srv/site',
      spa: false,
      pathRewriteStyle: 'directory',
      maxAge: 0,
      cleanUrls: false,
    })
  })

  it('preserves explicit config and threads cleanUrls', () => {
    expect(resolveStaticRoute({ dir: '/srv/site', spa: true, pathRewriteStyle: 'flat', maxAge: 3600 }, true)).toEqual({
      dir: '/srv/site',
      spa: true,
      pathRewriteStyle: 'flat',
      maxAge: 3600,
      cleanUrls: true,
    })
  })
})

describe('contentTypeFor', () => {
  it('maps common extensions', () => {
    expect(contentTypeFor('/x/index.html')).toBe('text/html; charset=utf-8')
    expect(contentTypeFor('/x/app.js')).toBe('text/javascript; charset=utf-8')
    expect(contentTypeFor('/x/styles.css')).toBe('text/css; charset=utf-8')
    expect(contentTypeFor('/x/logo.svg')).toBe('image/svg+xml')
    expect(contentTypeFor('/x/pic.PNG')).toBe('image/png')
  })

  it('falls back to octet-stream for unknown', () => {
    expect(contentTypeFor('/x/file.unknownext')).toBe('application/octet-stream')
    expect(contentTypeFor('/x/noext')).toBe('application/octet-stream')
  })
})

describe('safeRelativePath', () => {
  it('strips the leading slash', () => {
    expect(safeRelativePath('/about')).toBe('about')
    expect(safeRelativePath('/assets/app.js')).toBe('assets/app.js')
  })

  it('decodes percent-encoding', () => {
    expect(safeRelativePath('/a%20b')).toBe('a b')
  })

  it('clamps .. against the root so it cannot escape', () => {
    // A rooted path collapses `..` segments, keeping the result inside root.
    expect(safeRelativePath('/../etc/passwd')).toBe('etc/passwd')
    expect(safeRelativePath('/a/../../etc/passwd')).toBe('etc/passwd')
    expect(safeRelativePath('/%2e%2e/secret')).toBe('secret')
  })

  it('allows a filename that merely contains .. (not a traversal segment)', () => {
    // Regression: bundlers emit chunk names like `_...grid_.BSbC0ByJ.js`. The
    // `..` is inside a single segment, not a `..` path segment, so it must serve
    // (a substring `includes('..')` guard wrongly 403'd these valid assets).
    expect(safeRelativePath('/_nuxt/chunks/_...grid_.BSbC0ByJ.js')).toBe('_nuxt/chunks/_...grid_.BSbC0ByJ.js')
    expect(safeRelativePath('/assets/foo..bar.js')).toBe('assets/foo..bar.js')
    // A real `..` segment is still rejected/clamped, never escaping root.
    expect(safeRelativePath('/a/../b')).toBe('b')
  })

  it('rejects backslash and NUL escapes', () => {
    expect(safeRelativePath('/a\\b')).toBeNull()
    expect(safeRelativePath('/a\0b')).toBeNull()
  })

  it('rejects malformed percent-encoding', () => {
    expect(safeRelativePath('/%')).toBeNull()
  })
})

describe('resolveStaticFile', () => {
  const dir = (over: Partial<ReturnType<typeof resolveStaticRoute>> = {}) =>
    ({ dir: ROOT, spa: false, pathRewriteStyle: 'directory' as const, maxAge: 0, cleanUrls: false, ...over })

  it('root maps to index.html', () => {
    expect(resolveStaticFile('/', dir())).toEqual({ filePath: '/srv/site/index.html' })
  })

  it('trailing slash maps to that dir index.html', () => {
    expect(resolveStaticFile('/blog/', dir())).toEqual({ filePath: '/srv/site/blog/index.html' })
  })

  it('asset with a real extension maps straight through', () => {
    expect(resolveStaticFile('/assets/app.css', dir())).toEqual({ filePath: '/srv/site/assets/app.css' })
  })

  it('extensionless directory style → <path>/index.html', () => {
    expect(resolveStaticFile('/about', dir())).toEqual({ filePath: '/srv/site/about/index.html' })
  })

  it('extensionless flat style → <path>.html', () => {
    expect(resolveStaticFile('/about', dir({ pathRewriteStyle: 'flat' }))).toEqual({ filePath: '/srv/site/about.html' })
  })

  it('cleanUrls redirects explicit .html to the clean path', () => {
    expect(resolveStaticFile('/about.html', dir({ cleanUrls: true }))).toEqual({
      filePath: '/srv/site/about.html',
      redirectTo: '/about',
    })
  })

  it('cleanUrls redirects /dir/index.html to /dir/', () => {
    expect(resolveStaticFile('/blog/index.html', dir({ cleanUrls: true }))).toEqual({
      filePath: '/srv/site/blog/index.html',
      redirectTo: '/blog/',
    })
  })

  // The mount prefix is stripped before this module sees the path, so a
  // redirect built from it alone leaves the mount: `/docs/x.html` pointed at
  // `/x`, served by whatever owns the host root, and 301s are cached.
  it('cleanUrls keeps the mount prefix on the redirect', () => {
    expect(resolveStaticFile('/diagrams/x.html', dir({ cleanUrls: true }), { mountPath: '/docs' })).toEqual({
      filePath: '/srv/site/diagrams/x.html',
      redirectTo: '/docs/diagrams/x',
    })
  })

  it('cleanUrls redirects a mounted root index.html to the mount with a trailing slash', () => {
    expect(resolveStaticFile('/index.html', dir({ cleanUrls: true }), { mountPath: '/docs' })).toEqual({
      filePath: '/srv/site/index.html',
      redirectTo: '/docs/',
    })
  })

  it('cleanUrls keeps the query string on the redirect', () => {
    expect(resolveStaticFile('/about.html', dir({ cleanUrls: true }), { search: '?ref=nav' })).toEqual({
      filePath: '/srv/site/about.html',
      redirectTo: '/about?ref=nav',
    })
  })

  it('clamps traversal so it stays inside the root dir', () => {
    expect(resolveStaticFile('/a/../../assets/x.css', dir())).toEqual({ filePath: '/srv/site/assets/x.css' })
  })

  it('returns null on a backslash escape', () => {
    expect(resolveStaticFile('/a\\b', dir())).toBeNull()
  })
})

describe('cleanUrl', () => {
  it('strips .html', () => {
    expect(cleanUrl('/about.html')).toBe('/about')
  })

  it('turns a directory index into a trailing slash', () => {
    expect(cleanUrl('/blog/index.html')).toBe('/blog/')
  })

  it('restores the mount prefix, tolerating a trailing slash on it', () => {
    expect(cleanUrl('/guide/x.html', { mountPath: '/docs' })).toBe('/docs/guide/x')
    expect(cleanUrl('/guide/x.html', { mountPath: '/docs/' })).toBe('/docs/guide/x')
  })

  it('treats a root mount as no prefix', () => {
    expect(cleanUrl('/about.html', { mountPath: '/' })).toBe('/about')
  })

  it('appends the query string last, after the prefix', () => {
    expect(cleanUrl('/x.html', { mountPath: '/docs', search: '?a=1&b=2' })).toBe('/docs/x?a=1&b=2')
  })

  it('collapses leading slashes to prevent protocol-relative open redirects', () => {
    expect(cleanUrl('//evil.com/page.html')).toBe('/evil.com/page')
    expect(resolveStaticFile('//evil.com/page.html', resolveStaticRoute(ROOT, true))?.redirectTo).toBe('/evil.com/page')
  })
})

describe('serveStaticFile security and HTTP compliance', () => {
  async function withSiteDir(fn: (dir: string) => Promise<void>): Promise<void> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-static-test-'))
    try {
      await fn(dir)
    }
    finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  it('serves the new release after a deploy moves the root symlink', async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-static-release-'))
    const current = path.join(base, 'current')
    const release = async (id: string) => {
      const dir = path.join(base, 'releases', id)
      await fsp.mkdir(path.join(dir, 'guide'), { recursive: true })
      await fsp.writeFile(path.join(dir, 'index.html'), id)
      await fsp.writeFile(path.join(dir, 'guide', 'index.html'), `guide ${id}`)
      await fsp.symlink(dir, `${current}.tmp`)
      await fsp.rename(`${current}.tmp`, current)
    }
    try {
      await release('a')
      // One route object for the life of the gateway, as in production.
      const route = resolveStaticRoute({ dir: current, spa: true }, false)
      const read = async (pathname: string) => {
        const res = await serveStaticFile(pathname, route)
        return `${res.status} ${await res.text()}`
      }
      expect(await read('/')).toBe('200 a')

      await release('b')
      expect(await read('/')).toBe('200 b')
      expect(await read('/guide')).toBe('200 guide b')
      expect(await read('/no/such/page')).toBe('200 b')

      // Moving the root does not widen it: the previous release is outside now.
      await fsp.symlink(path.join(base, 'releases', 'a', 'index.html'), path.join(base, 'releases', 'b', 'old.html'))
      expect(await read('/old.html')).toBe('403 Forbidden')
    }
    finally {
      await fsp.rm(base, { recursive: true, force: true })
    }
  })

  it('never refuses a request that a deploy overlaps', async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-static-overlap-'))
    const current = path.join(base, 'current')
    try {
      for (const id of ['a', 'b']) {
        await fsp.mkdir(path.join(base, id))
        await fsp.writeFile(path.join(base, id, 'index.html'), id)
      }
      await fsp.symlink(path.join(base, 'a'), current)
      const route = resolveStaticRoute(current, false)
      const statuses = new Set<number>()
      let switching = true
      const reader = async () => {
        while (switching)
          statuses.add((await serveStaticFile('/', route)).status)
      }
      const readers = Array.from({ length: 8 }, reader)
      for (let n = 0; n < 200; n++) {
        await fsp.symlink(path.join(base, n % 2 ? 'a' : 'b'), `${current}.tmp`)
        await fsp.rename(`${current}.tmp`, current)
      }
      switching = false
      await Promise.all(readers)
      expect([...statuses]).toEqual([200])
    }
    finally {
      await fsp.rm(base, { recursive: true, force: true })
    }
  })

  it('refuses symlinks pointing outside the static root with 403', async () => {
    await withSiteDir(async (dir) => {
      const outside = path.join(os.tmpdir(), `rpx-outside-${Date.now()}.txt`)
      await fsp.writeFile(outside, 'top secret')
      try {
        await fsp.symlink(outside, path.join(dir, 'leak.txt'))
        const res = await serveStaticFile('/leak.txt', resolveStaticRoute(dir, false))
        expect(res.status).toBe(403)
      }
      finally {
        await fsp.rm(outside, { force: true }).catch(() => {})
      }
    })
  })

  it('enforces GET/HEAD (405 for POST), sets Content-Length/ETag/Accept-Ranges, supports 304 and 206 Range', async () => {
    await withSiteDir(async (dir) => {
      await fsp.writeFile(path.join(dir, 'data.txt'), '0123456789abcdef')
      const route = resolveStaticRoute(dir, false)

      const postRes = await serveStaticFile('/data.txt', route, { req: new Request('https://s.test/data.txt', { method: 'POST' }) })
      expect(postRes.status).toBe(405)
      expect(postRes.headers.get('allow')).toBe('GET, HEAD')

      const getRes = await serveStaticFile('/data.txt', route, { req: new Request('https://s.test/data.txt') })
      expect(getRes.status).toBe(200)
      expect(getRes.headers.get('content-length')).toBe('16')
      expect(getRes.headers.get('accept-ranges')).toBe('bytes')
      const etag = getRes.headers.get('etag')
      expect(etag).toBeTruthy()
      expect(await getRes.text()).toBe('0123456789abcdef')

      const headRes = await serveStaticFile('/data.txt', route, { req: new Request('https://s.test/data.txt', { method: 'HEAD' }) })
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('content-length')).toBe('16')
      expect(await headRes.text()).toBe('')

      const notMod = await serveStaticFile('/data.txt', route, {
        req: new Request('https://s.test/data.txt', { headers: { 'if-none-match': etag! } }),
      })
      expect(notMod.status).toBe(304)

      const rangeRes = await serveStaticFile('/data.txt', route, {
        req: new Request('https://s.test/data.txt', { headers: { range: 'bytes=4-7' } }),
      })
      expect(rangeRes.status).toBe(206)
      expect(rangeRes.headers.get('content-range')).toBe('bytes 4-7/16')
      expect(rangeRes.headers.get('content-length')).toBe('4')
      expect(await rangeRes.text()).toBe('4567')

      const badRange = await serveStaticFile('/data.txt', route, {
        req: new Request('https://s.test/data.txt', { headers: { range: 'bytes=100-200' } }),
      })
      expect(badRange.status).toBe(416)
      expect(badRange.headers.get('content-range')).toBe('bytes */16')
    })
  })

  it('serves extensionless files and dot-named directories', async () => {
    await withSiteDir(async (dir) => {
      await fsp.writeFile(path.join(dir, 'LICENSE'), 'MIT License')
      await fsp.mkdir(path.join(dir, 'v1.0'), { recursive: true })
      await fsp.writeFile(path.join(dir, 'v1.0', 'index.html'), '<h1>v1.0</h1>')
      const route = resolveStaticRoute(dir, false)

      const lic = await serveStaticFile('/LICENSE', route)
      expect(lic.status).toBe(200)
      expect(await lic.text()).toBe('MIT License')

      const v1 = await serveStaticFile('/v1.0', route)
      expect(v1.status).toBe(200)
      expect(await v1.text()).toBe('<h1>v1.0</h1>')
    })
  })
})
