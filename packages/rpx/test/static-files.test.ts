import { describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  cacheControlFor,
  cleanUrl,
  contentTypeFor,
  IMMUTABLE_CACHE_CONTROL,
  isFingerprinted,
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
      immutable: true,
      cleanUrls: false,
    })
  })

  it('preserves explicit config and threads cleanUrls', () => {
    expect(resolveStaticRoute({ dir: '/srv/site', spa: true, pathRewriteStyle: 'flat', maxAge: 3600 }, true)).toEqual({
      dir: '/srv/site',
      spa: true,
      pathRewriteStyle: 'flat',
      maxAge: 3600,
      immutable: true,
      cleanUrls: true,
    })
  })

  it('carries the immutable opt-out', () => {
    expect(resolveStaticRoute({ dir: '/srv/site', immutable: false }, false).immutable).toBe(false)
  })
})

describe('isFingerprinted', () => {
  it('recognises a short hex hash after a dot, right before the extension', () => {
    for (const name of [
      'runtime.74fd0096.js',
      'css.b163766b.css',
      'chunk.3b6e38bf.js',
      'site.1b80b60bb64c.css',
      'geist-latin.19f9c925.woff2',
      '/_stx/router.83514a6d.js',
    ])
      expect([name, isFingerprinted(name)]).toEqual([name, true])
  })

  it('recognises a hash of 16 or more hex characters anywhere in the name', () => {
    for (const name of [
      'modules.8f7da24a224231bd.js',
      'logo.stx-0f3a9c1d2b4e5f60.svg',
      '52ab09cd31ef7786.js',
      'main-0a1b2c3d4e5f6071.js',
      'application-6f1d2c3b4a5968778695a4b3c2d1e0f96f1d2c3b4a5968778695a4b3c2d1e0f9.css',
      'assets-social-20e2b1dc-fe6fcbc823ccc340-960.webp',
      'app.0a1b2c3d4e5f6071.js.map',
    ])
      expect([name, isFingerprinted(name)]).toEqual([name, true])
  })

  it('leaves plain names alone', () => {
    for (const name of [
      'app.js',
      'styles.css',
      'favicon.ico',
      'og-image.png',
      'jquery-3.7.1.min.js',
      'search-index.json',
      'LICENSE',
      'archive.tar.gz',
    ])
      expect([name, isFingerprinted(name)]).toEqual([name, false])
  })

  it('does not take a date, a number or a word for a hash', () => {
    for (const name of [
      // Digits only: dates, timestamps, order numbers.
      'report-20261208.pdf',
      'access.20261208.log',
      'export.1733650000000.csv',
      'invoice-2026120800001234.pdf',
      // Letters only.
      'logo.deadbeef.svg',
      'notes-deadbeefdeadbeef.txt',
      // A digit and a letter, but short and after a dash.
      'menu-cafe2024.pdf',
      'flyer-2026dec08.pdf',
      'sheet-a1234567.pdf',
      // The two month abbreviations that are hex letters.
      'minutes.2026dec08.pdf',
      'minutes.08feb2026.pdf',
      // Upper case is product and camera codes, not bundler output.
      'IMG.0A1B2C3D.JPG',
      'app.3B6E38BF.js',
    ])
      expect([name, isFingerprinted(name)]).toEqual([name, false])
  })

  it('does not take a 12-character id for a hash', () => {
    for (const name of [
      'photo-1522202176988-66273c2fd55f.jpg',
      'photo-1542838132-92c53300491e-md.jpg',
      '550e8400-e29b-41d4-a716-4466554400ab.pdf',
      'hero-1080-640w-18a5be9d708d.webp',
    ])
      expect([name, isFingerprinted(name)]).toEqual([name, false])
  })

  it('does not recognise hashes that are not hex (Bun, esbuild, Vite)', () => {
    for (const name of [
      'a-yx502bp2.js',
      'index-wdzrf9eg.css',
      'logo-wqx7y704.svg',
      'chunk-K7QZ3M2A.js',
      'index-BSbC0ByJ.js',
      // ...which is what keeps these plain names plain.
      'og-1200x630.png',
      'team2024.jpg',
    ])
      expect([name, isFingerprinted(name)]).toEqual([name, false])
  })

  it('never treats HTML as fingerprinted', () => {
    for (const name of [
      'index.html',
      'page.3b6e38bf.html',
      'page.8f7da24a224231bd.html',
      'post-0a1b2c3d4e5f6071.htm',
      'PAGE.8f7da24a224231bd.HTML',
    ])
      expect([name, isFingerprinted(name)]).toEqual([name, false])
  })

  it('needs an extension, and judges the file name only, not its directories', () => {
    expect(isFingerprinted('8f7da24a224231bd')).toBe(false)
    expect(isFingerprinted('/builds/8f7da24a224231bd/app.js')).toBe(false)
    expect(isFingerprinted('/releases.3b6e38bf.d/logo.svg')).toBe(false)
  })
})

describe('cacheControlFor', () => {
  it('gives a fingerprinted file a year and immutable, whatever maxAge is', () => {
    expect(cacheControlFor('/srv/site/app.3b6e38bf.js', { maxAge: 0, immutable: true })).toBe('public, max-age=31536000, immutable')
    expect(cacheControlFor('/srv/site/app.3b6e38bf.js', { maxAge: 3600, immutable: true })).toBe('public, max-age=31536000, immutable')
    expect(IMMUTABLE_CACHE_CONTROL).toBe('public, max-age=31536000, immutable')
  })

  it('keeps maxAge / no-cache for everything else', () => {
    expect(cacheControlFor('/srv/site/app.js', { maxAge: 0, immutable: true })).toBe('no-cache')
    expect(cacheControlFor('/srv/site/app.js', { maxAge: 3600, immutable: true })).toBe('public, max-age=3600')
    expect(cacheControlFor('/srv/site/index.html', { maxAge: 3600, immutable: true })).toBe('public, max-age=3600')
  })

  it('treats every file alike when the route opts out', () => {
    expect(cacheControlFor('/srv/site/app.3b6e38bf.js', { maxAge: 0, immutable: false })).toBe('no-cache')
    expect(cacheControlFor('/srv/site/app.3b6e38bf.js', { maxAge: 600, immutable: false })).toBe('public, max-age=600')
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
    ({ dir: ROOT, spa: false, pathRewriteStyle: 'directory' as const, maxAge: 0, immutable: true, cleanUrls: false, ...over })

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

describe('serveStaticFile Cache-Control', () => {
  const HASHED = 'app.3b6e38bf.js'
  const IMMUTABLE = 'public, max-age=31536000, immutable'

  async function withSite(fn: (dir: string) => Promise<void>): Promise<void> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-static-cache-'))
    try {
      await fsp.mkdir(path.join(dir, 'docs.3b6e38bf'), { recursive: true })
      await Promise.all([
        fsp.writeFile(path.join(dir, HASHED), 'console.log(1)'),
        fsp.writeFile(path.join(dir, 'app.js'), 'console.log(2)'),
        fsp.writeFile(path.join(dir, 'report-20261208.pdf'), '%PDF-1.7'),
        fsp.writeFile(path.join(dir, 'index.html'), '<h1>home</h1>'),
        fsp.writeFile(path.join(dir, 'page.3b6e38bf.html'), '<h1>page</h1>'),
        fsp.writeFile(path.join(dir, 'docs.3b6e38bf', 'index.html'), '<h1>docs</h1>'),
      ])
      await fn(dir)
    }
    finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  const get = (pathname: string, route: ReturnType<typeof resolveStaticRoute>, headers: Record<string, string> = {}, method = 'GET') =>
    serveStaticFile(pathname, route, { req: new Request(`https://s.test${pathname}`, { method, headers }) })

  it('answers a hashed name with a year and immutable', async () => {
    await withSite(async (dir) => {
      const res = await get(`/${HASHED}`, resolveStaticRoute(dir, false))
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe(IMMUTABLE)
    })
  })

  it('keeps no-cache for a plain name and for a date-like name', async () => {
    await withSite(async (dir) => {
      const route = resolveStaticRoute(dir, false)
      expect((await get('/app.js', route)).headers.get('cache-control')).toBe('no-cache')
      expect((await get('/report-20261208.pdf', route)).headers.get('cache-control')).toBe('no-cache')
    })
  })

  it('never gives HTML the long lifetime, however it is named or reached', async () => {
    await withSite(async (dir) => {
      const route = resolveStaticRoute(dir, false)
      for (const pathname of ['/', '/index.html', '/page.3b6e38bf.html', '/docs.3b6e38bf', '/docs.3b6e38bf/']) {
        const res = await get(pathname, route)
        expect([pathname, res.status, res.headers.get('cache-control')]).toEqual([pathname, 200, 'no-cache'])
      }

      // The SPA fallback answers a missing hashed URL with index.html: the
      // lifetime follows the file served, not the name asked for.
      const spa = await get('/gone.3b6e38bf.js', resolveStaticRoute({ dir, spa: true }, false))
      expect(spa.status).toBe(200)
      expect(await spa.text()).toBe('<h1>home</h1>')
      expect(spa.headers.get('cache-control')).toBe('no-cache')
    })
  })

  it('repeats the header on 304, HEAD and 206', async () => {
    await withSite(async (dir) => {
      const route = resolveStaticRoute(dir, false)
      for (const [pathname, expected] of [[`/${HASHED}`, IMMUTABLE], ['/app.js', 'no-cache']] as const) {
        const first = await get(pathname, route)
        const etag = first.headers.get('etag')!
        const lastModified = first.headers.get('last-modified')!

        const byEtag = await get(pathname, route, { 'if-none-match': etag })
        expect([pathname, byEtag.status, byEtag.headers.get('cache-control')]).toEqual([pathname, 304, expected])

        const byDate = await get(pathname, route, { 'if-modified-since': lastModified })
        expect([pathname, byDate.status, byDate.headers.get('cache-control')]).toEqual([pathname, 304, expected])

        const head = await get(pathname, route, {}, 'HEAD')
        expect([pathname, head.status, head.headers.get('cache-control')]).toEqual([pathname, 200, expected])

        const range = await get(pathname, route, { range: 'bytes=0-3' })
        expect([pathname, range.status, range.headers.get('cache-control')]).toEqual([pathname, 206, expected])
      }
    })
  })

  it('applies maxAge to plain files and HTML, and still a year to hashed ones', async () => {
    await withSite(async (dir) => {
      const route = resolveStaticRoute({ dir, maxAge: 3600 }, false)
      expect((await get('/app.js', route)).headers.get('cache-control')).toBe('public, max-age=3600')
      expect((await get('/index.html', route)).headers.get('cache-control')).toBe('public, max-age=3600')
      expect((await get('/page.3b6e38bf.html', route)).headers.get('cache-control')).toBe('public, max-age=3600')
      expect((await get(`/${HASHED}`, route)).headers.get('cache-control')).toBe(IMMUTABLE)

      const notModified = await get('/app.js', route, { 'if-none-match': (await get('/app.js', route)).headers.get('etag')! })
      expect([notModified.status, notModified.headers.get('cache-control')]).toEqual([304, 'public, max-age=3600'])
    })
  })

  it('immutable: false puts hashed files back on the route default', async () => {
    await withSite(async (dir) => {
      expect((await get(`/${HASHED}`, resolveStaticRoute({ dir, immutable: false }, false))).headers.get('cache-control')).toBe('no-cache')
      expect((await get(`/${HASHED}`, resolveStaticRoute({ dir, immutable: false, maxAge: 600 }, false))).headers.get('cache-control')).toBe('public, max-age=600')
    })
  })

  it('judges a symlink by the name it is served under', async () => {
    await withSite(async (dir) => {
      await fsp.symlink(path.join(dir, 'app.js'), path.join(dir, 'vendor.8f7da24a224231bd.js'))
      await fsp.symlink(path.join(dir, HASHED), path.join(dir, 'latest.js'))
      const route = resolveStaticRoute(dir, false)
      expect((await get('/vendor.8f7da24a224231bd.js', route)).headers.get('cache-control')).toBe(IMMUTABLE)
      expect((await get('/latest.js', route)).headers.get('cache-control')).toBe('no-cache')
    })
  })
})
