/**
 * Static-file serving for proxy routes.
 *
 * A route configured with `static` serves files from a local directory instead
 * of forwarding to an upstream. Path resolution is split into a pure function
 * (`resolveStaticFile`) so it's trivially unit-testable, and a thin `Bun.file`
 * wrapper (`serveStaticFile`) that does the actual I/O.
 */
import type { PathRewriteStyle, StaticRouteConfig } from './types'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

/** Normalized static-route config (shorthand string already expanded). */
export interface ResolvedStaticRoute {
  dir: string
  spa: boolean
  pathRewriteStyle: PathRewriteStyle
  maxAge: number
  /** Whether fingerprinted files get {@link IMMUTABLE_CACHE_CONTROL}. */
  immutable: boolean
  cleanUrls: boolean
  dotfiles?: 'deny' | 'allow'
}

export function resolveStaticRoute(
  cfg: string | StaticRouteConfig,
  cleanUrls: boolean,
): ResolvedStaticRoute {
  if (typeof cfg === 'string')
    return { dir: cfg, spa: false, pathRewriteStyle: 'directory', maxAge: 0, immutable: true, cleanUrls }
  const resolved: ResolvedStaticRoute = {
    dir: cfg.dir,
    spa: cfg.spa ?? false,
    pathRewriteStyle: cfg.pathRewriteStyle ?? 'directory',
    maxAge: cfg.maxAge ?? 0,
    immutable: cfg.immutable ?? true,
    cleanUrls,
  }
  if (cfg.dotfiles !== undefined)
    resolved.dotfiles = cfg.dotfiles
  return resolved
}

/** A minimal extension → MIME map covering the common web asset types. */
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
}

export function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return MIME_TYPES[ext] ?? 'application/octet-stream'
}

/** What a fingerprinted file is answered with: a year, and no revalidation. */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'

/**
 * Does this file name carry a content hash?
 *
 * A yes pins the file in every browser that fetched it for a year, with no
 * revalidation, so a wrong yes is the expensive mistake: a file that is edited
 * in place under a name that merely looks hashed stays stale for returning
 * visitors, and nothing the site does afterwards can reach them. A wrong no
 * only costs a conditional request. The test therefore prefers missing a real
 * hash to matching a plain name.
 *
 * A hash is a run of lower-case hex characters that holds BOTH a digit and a
 * letter, in one of two positions:
 *
 *  - 16 or more characters, anywhere in the name, with the start of the name,
 *    `.` or `-` before it and `.` or `-` after it. Covers
 *    `modules.8f7da24a224231bd.js`, `logo.stx-0f3a9c1d2b4e5f60.svg`,
 *    `52ab09cd31ef7786.js`, `main-0a1b2c3d4e5f6071.js` and stx image variants
 *    such as `social-20e2b1dc-fe6fcbc823ccc340-960.webp`, where a width
 *    follows the hash. Sixteen, not twelve, because twelve hex characters is
 *    the length of identifiers: the last group of a UUID, and the photo id in
 *    `photo-1522202176988-66273c2fd55f.jpg`. An id names a thing, not its
 *    bytes, and the file behind it can be re-encoded under the same name.
 *  - 8 to 15 characters, only as the last part before the extension and only
 *    after a `.`: `runtime.74fd0096.js`, `css.b163766b.css`,
 *    `site.1b80b60bb64c.css`. A run that short after a `-` is NOT a hash,
 *    because that is where plain names put a word or an id:
 *    `menu-cafe2024.pdf`, `flyer-2026dec08.pdf` and `sheet-a1234567.pdf` are
 *    all 8 or 9 hex characters with a digit and a letter.
 *
 * What the remaining conditions rule out:
 *
 *  - digit AND letter: `report-20261208.pdf`, `access.20261208.log`, epoch
 *    timestamps and order numbers are digits only; `deadbeef` and `facade` are
 *    letters only. A real 8-character hash is all digits about 1 time in 40.
 *  - lower case: every bundler that writes hex writes it lower case; upper
 *    case is camera and product codes (`IMG.0A1B2C3D.JPG`).
 *  - a short run that spells `dec` or `feb`, the two month abbreviations made
 *    of hex letters (`minutes.2026dec08.pdf`). Costs about 1 real 8-character hash in 340.
 *  - `.html` and `.htm` are never fingerprinted, whatever the name: a page is
 *    the entry point that names the hashed files, so it has to stay fresh.
 *
 * stx and Stacks use a looser `[.-]<8+ hex>.<ext>` for their own servers,
 * where they wrote every file being served. rpx serves directories it knows
 * nothing about, hence the tighter rule here.
 *
 * Deliberately NOT recognised: hashes that are not hex. Bun's bundler writes
 * `[name]-[hash]` with 8 characters of a 32-letter alphabet (`a-yx502bp2.js`),
 * esbuild 8 of upper-case base32 (`chunk-K7QZ3M2A.js`), and Vite and Rollup 8
 * of base64url (`index-BSbC0ByJ.js`). Eight characters of an alphabet that
 * wide also spell `og-1200x630.png`, `team2024` and `chapter1` (all three are
 * valid Bun and Vite hashes), so a name test cannot tell those from plain
 * files. They keep the route's `maxAge` behaviour.
 */
const LONG_HASH_RE = /(?:^|[.-])([0-9a-f]{16,})(?=[.-])/g
const SHORT_HASH_RE = /\.([0-9a-f]{8,15})\.[^.]+$/
const HEX_MONTH_RE = /dec|feb/

function mixesDigitsAndLetters(run: string): boolean {
  return /\d/.test(run) && /[a-f]/.test(run)
}

export function isFingerprinted(filePath: string): boolean {
  const name = path.basename(filePath)
  const ext = path.extname(name).toLowerCase()
  if (ext === '' || ext === '.html' || ext === '.htm')
    return false

  for (const match of name.matchAll(LONG_HASH_RE)) {
    if (mixesDigitsAndLetters(match[1]!))
      return true
  }

  const short = SHORT_HASH_RE.exec(name)?.[1]
  return short !== undefined && mixesDigitsAndLetters(short) && !HEX_MONTH_RE.test(short)
}

/**
 * `Cache-Control` for one served file. Fingerprinted files get a year and
 * `immutable` unless the route opted out; everything else gets the route's
 * `maxAge`, or `no-cache` when that is 0.
 */
export function cacheControlFor(filePath: string, route: Pick<ResolvedStaticRoute, 'maxAge' | 'immutable'>): string {
  if (route.immutable && isFingerprinted(filePath))
    return IMMUTABLE_CACHE_CONTROL
  return route.maxAge > 0 ? `public, max-age=${route.maxAge}` : 'no-cache'
}

/**
 * Decode + normalize a URL pathname into a safe relative path.
 *
 * Traversal safety: normalizing against a leading `/` collapses every `..`
 * segment and clamps at the root, so the returned relative path never contains
 * `..` and `path.join(root, rel)` can't escape `root`. Backslash, NUL and
 * malformed percent-encoding are rejected outright (return `null`); the
 * residual `..` guard is belt-and-suspenders.
 */
// eslint-disable-next-line no-control-regex
const STATIC_CTL_RE = /[\x00-\x1F\x7F]/

export function safeRelativePath(pathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  }
  catch {
    return null
  }
  // Reject NUL, ASCII control chars (CR/LF/etc.), and backslash escapes outright.
  if (STATIC_CTL_RE.test(decoded) || decoded.includes('\\'))
    return null

  // `path.posix.normalize` collapses `..`/`.`; a leading `/` keeps it rooted so
  // any real traversal above root is already clamped away. The residual guard is
  // belt-and-suspenders: reject only a literal `..` *segment*, NOT any substring.
  // A filename can legitimately contain `..` (e.g. a bundler chunk named
  // `_...grid_.BSbC0ByJ.js`); a naive `includes('..')` 403s those valid assets.
  const normalized = path.posix.normalize(`/${decoded}`)
  if (normalized.split('/').includes('..'))
    return null
  // Strip the leading slash to get a path relative to the static root.
  return normalized.replace(/^\/+/, '')
}

function hasHiddenDotSegment(rel: string): boolean {
  if (!rel)
    return false
  for (const segment of rel.split('/')) {
    if (segment.startsWith('.') && segment !== '.well-known')
      return true
  }
  return false
}

export interface StaticResolution {
  /** Absolute file path to attempt to serve. */
  filePath: string
  /** When set, the request should 301-redirect to this clean URL. */
  redirectTo?: string
}

/**
 * What the resolver needs about the REQUEST, as opposed to the route: the two
 * pieces of the original URL that `pathname` alone no longer carries.
 *
 * Both exist for the clean-URL redirect, which is the only thing here that has
 * to name a URL rather than a file. `pathname` reaches this module already
 * stripped of the route's mount prefix (a directory mounted at `/docs` resolves
 * `/docs/guide` against `<dir>/guide`), and without its query string — so a
 * redirect built from `pathname` alone sends the client somewhere else
 * entirely. See {@link cleanUrl}.
 */
export interface StaticRequestContext {
  /** Mount prefix stripped from `pathname` (e.g. `/docs`), to put back on a redirect. */
  mountPath?: string
  /** Query string including `?`, preserved across a redirect. */
  search?: string
  /** Original incoming request (for method validation, conditional 304, and Range requests). */
  req?: Request
}

/**
 * The clean URL to redirect a `.html` request to: mount prefix restored, query
 * string kept.
 *
 * Restoring the prefix is the whole point. Without it, `/docs/x.html` on a site
 * mounted at `/docs` redirected to `/x` — outside the mount, so whatever owns
 * the host root answered, and on stacksjs.com that was a 404 page. The redirect
 * is a 301, so browsers cached the wrong destination. A mounted root
 * (`/docs/index.html`) redirects to `/docs/`, keeping the trailing slash that
 * the unmounted case has always produced, so relative links inside the page
 * still resolve under the mount.
 */
export function cleanUrl(pathname: string, context: StaticRequestContext = {}): string {
  const normalized = pathname.replace(/^[\/\\]+/, '/')
  const clean = normalized.replace(/\/index\.html$/i, '/').replace(/\.html$/i, '') || '/'
  const encoded = clean.split('/').map(seg => encodeURIComponent(seg)).join('/')
  const base = (context.mountPath ?? '/').replace(/\/+$/, '')
  return `${base}${encoded}${context.search ?? ''}`
}

function resolveStaticFileInternal(
  pathname: string,
  route: ResolvedStaticRoute,
  context: StaticRequestContext = {},
): { resolution: StaticResolution, rel: string } | null {
  const rel = safeRelativePath(pathname)
  if (rel === null)
    return null
  if (route.dotfiles !== 'allow' && hasHiddenDotSegment(rel))
    return null

  const ext = path.posix.extname(rel).toLowerCase()

  // `cleanUrls`: redirect explicit `.html` requests to the clean URL (built from
  // the normalized relative path so `//evil.com/x.html` can never open-redirect).
  if (route.cleanUrls && ext === '.html')
    return { resolution: { filePath: path.join(route.dir, rel), redirectTo: cleanUrl(`/${rel}`, context) }, rel }

  // Directory or root request → index.html.
  if (rel === '' || pathname.endsWith('/'))
    return { resolution: { filePath: path.join(route.dir, rel, 'index.html') }, rel }

  // Asset with a concrete extension → serve directly.
  if (ext !== '')
    return { resolution: { filePath: path.join(route.dir, rel) }, rel }

  // Extensionless route → resolve by SSG style.
  if (route.pathRewriteStyle === 'flat')
    return { resolution: { filePath: path.join(route.dir, `${rel}.html`) }, rel }
  return { resolution: { filePath: path.join(route.dir, rel, 'index.html') }, rel }
}

export function resolveStaticFile(
  pathname: string,
  route: ResolvedStaticRoute,
  context: StaticRequestContext = {},
): StaticResolution | null {
  return resolveStaticFileInternal(pathname, route, context)?.resolution ?? null
}

interface VerifiedFile {
  realPath: string
  size: number
  mtimeMs: number
}

async function resolveSafeRegularFile(
  candidatePath: string,
  realRoot: string,
): Promise<{ status: 'ok', file: VerifiedFile } | { status: 'forbidden' } | { status: 'missing' }> {
  let realPath: string
  try {
    realPath = await fsp.realpath(candidatePath)
  }
  catch {
    return { status: 'missing' }
  }
  if (realPath !== realRoot && !realPath.startsWith(`${realRoot}${path.sep}`))
    return { status: 'forbidden' }
  try {
    const stat = await fsp.stat(realPath)
    if (stat.isFile())
      return { status: 'ok', file: { realPath, size: stat.size, mtimeMs: stat.mtimeMs } }
    return { status: 'missing' }
  }
  catch {
    return { status: 'missing' }
  }
}

function parseSingleByteRange(rangeHeader: string, size: number): { start: number, end: number } | 'unsatisfiable' | null {
  const trimmed = rangeHeader.trim()
  if (!/^bytes=/i.test(trimmed))
    return null
  const spec = trimmed.slice(6).trim()
  // Only handle a single byte range; multi-range requests fall back to full 200.
  if (!spec || spec.includes(','))
    return null
  const dash = spec.indexOf('-')
  if (dash === -1)
    return null
  const startStr = spec.slice(0, dash).trim()
  const endStr = spec.slice(dash + 1).trim()
  // Per RFC 9110 §14.2, syntactically invalid range specs are ignored (200 OK).
  if (startStr === '' && endStr === '')
    return null
  if (startStr !== '' && !/^\d+$/.test(startStr))
    return null
  if (endStr !== '' && !/^\d+$/.test(endStr))
    return null
  if (size === 0)
    return 'unsatisfiable'

  let start: number
  let end: number
  if (startStr === '') {
    const suffix = Number(endStr)
    if (!Number.isSafeInteger(suffix) || suffix <= 0)
      return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  }
  else {
    start = Number(startStr)
    if (!Number.isSafeInteger(start))
      return 'unsatisfiable'
    if (endStr === '') {
      end = size - 1
    }
    else {
      const parsedEnd = Number(endStr)
      if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start)
        return null
      end = Math.min(parsedEnd, size - 1)
    }
  }
  if (start > end || start >= size)
    return 'unsatisfiable'
  return { start, end }
}

/**
 * RFC 9110 §13.1.5 `If-Range` check: weak ETags never satisfy `If-Range`; only
 * an exact HTTP-date matching `Last-Modified` (or a strong ETag, which we do
 * not emit) permits `206 Partial Content`.
 */
function ifRangeAllowsPartial(ifRange: string | null, lastModified: string, mtimeMs: number): boolean {
  if (!ifRange)
    return true
  const val = ifRange.trim()
  if (!val)
    return true
  // Entity-tag form: our ETag is weak (`W/"..."`), so strong comparison always fails.
  if (val.startsWith('"') || val.startsWith('W/"'))
    return false
  if (val === lastModified)
    return true
  const parsed = Date.parse(val)
  return Number.isFinite(parsed) && Math.floor(mtimeMs / 1000) * 1000 === parsed
}

function buildStaticFileResponse(
  fileInfo: VerifiedFile,
  cacheControl: string,
  req?: Request,
  candidatePath?: string,
): Response {
  const etag = `W/"${fileInfo.size.toString(16)}-${Math.floor(fileInfo.mtimeMs).toString(16)}"`
  const lastModified = new Date(fileInfo.mtimeMs).toUTCString()
  // Derive MIME type from the requested candidate path first (so content-addressed
  // symlink targets like Nix/pnpm blobs still serve the right Content-Type).
  const mimeFromCandidate = candidatePath && path.extname(candidatePath) ? contentTypeFor(candidatePath) : null
  const baseHeaders: Record<string, string> = {
    'Content-Type': mimeFromCandidate && mimeFromCandidate !== 'application/octet-stream'
      ? mimeFromCandidate
      : contentTypeFor(fileInfo.realPath),
    'Cache-Control': cacheControl,
    'Content-Length': String(fileInfo.size),
    'ETag': etag,
    'Last-Modified': lastModified,
    'Accept-Ranges': 'bytes',
  }

  const isHead = req?.method === 'HEAD'

  if (req) {
    const inm = req.headers.get('if-none-match')
    if (inm) {
      const tags = inm.split(',').map(t => t.trim())
      if (tags.includes('*') || tags.includes(etag) || tags.includes(etag.slice(2)))
        return new Response(null, { status: 304, headers: { 'ETag': etag, 'Last-Modified': lastModified, 'Cache-Control': cacheControl } })
    }
    else {
      const ims = req.headers.get('if-modified-since')
      if (ims) {
        const imsTime = Date.parse(ims)
        if (Number.isFinite(imsTime) && Math.floor(fileInfo.mtimeMs / 1000) * 1000 <= imsTime)
          return new Response(null, { status: 304, headers: { 'ETag': etag, 'Last-Modified': lastModified, 'Cache-Control': cacheControl } })
      }
    }

    const rangeHeader = req.headers.get('range')
    if (rangeHeader && ifRangeAllowsPartial(req.headers.get('if-range'), lastModified, fileInfo.mtimeMs)) {
      const parsed = parseSingleByteRange(rangeHeader, fileInfo.size)
      if (parsed === 'unsatisfiable') {
        return new Response(isHead ? null : 'Range Not Satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${fileInfo.size}` },
        })
      }
      if (parsed) {
        const sliceLen = parsed.end - parsed.start + 1
        const headers: Record<string, string> = {
          ...baseHeaders,
          'Content-Length': String(sliceLen),
          'Content-Range': `bytes ${parsed.start}-${parsed.end}/${fileInfo.size}`,
        }
        return new Response(isHead ? null : Bun.file(fileInfo.realPath).slice(parsed.start, parsed.end + 1), {
          status: 206,
          headers,
        })
      }
    }
  }

  return new Response(isHead ? null : Bun.file(fileInfo.realPath), {
    status: 200,
    headers: baseHeaders,
  })
}

export async function serveStaticFile(
  pathname: string,
  route: ResolvedStaticRoute,
  context: StaticRequestContext = {},
): Promise<Response> {
  const req = context.req
  const isHead = req?.method === 'HEAD'
  if (req && req.method !== 'GET' && !isHead) {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    })
  }

  const resolved = resolveStaticFileInternal(pathname, route, context)
  if (!resolved)
    return new Response(isHead ? null : 'Forbidden', { status: 403 })

  const { resolution, rel } = resolved
  if (resolution.redirectTo)
    return new Response(null, { status: 301, headers: { Location: resolution.redirectTo } })

  // Resolved per request, never remembered: a deploy publishes by moving the
  // root symlink to a new release, and a remembered target would make every file
  // of that release look like an escape from the old one, a 403 for the whole
  // site until the gateway restarts. Files are then read under this one target,
  // so a deploy landing mid-request cannot split the root from its file.
  let realRoot: string
  try {
    realRoot = await fsp.realpath(route.dir)
  }
  catch {
    return new Response(isHead ? null : 'Not Found', { status: 404 })
  }
  const underRealRoot = (filePath: string): string => path.join(realRoot, path.relative(route.dir, filePath))

  // Try the primary resolved candidate first, then fallback to:
  //  - `<candidate>/index.html` (handles dot-named directories like `/v1.0`),
  //  - exact extensionless file `<dir>/<rel>` (e.g. `/.well-known/apple-app-site-association`, `/LICENSE`).
  const candidates = [resolution.filePath]
  if (rel && !pathname.endsWith('/')) {
    const directPath = path.join(route.dir, rel)
    if (directPath !== resolution.filePath)
      candidates.push(directPath)
    const dirIndexPath = path.join(directPath, 'index.html')
    if (dirIndexPath !== resolution.filePath)
      candidates.push(dirIndexPath)
  }

  for (const candidate of candidates) {
    const checked = await resolveSafeRegularFile(underRealRoot(candidate), realRoot)
    if (checked.status === 'forbidden')
      return new Response(isHead ? null : 'Forbidden', { status: 403 })
    if (checked.status === 'ok')
      // Judged by the name the URL resolved to, not the symlink target: that is
      // the name the browser caches under.
      return buildStaticFileResponse(checked.file, cacheControlFor(candidate, route), req, candidate)
  }

  // SPA fallback: serve the root index.html so client-side routing works.
  if (route.spa) {
    const spaPath = path.join(route.dir, 'index.html')
    const spaChecked = await resolveSafeRegularFile(underRealRoot(spaPath), realRoot)
    if (spaChecked.status === 'forbidden')
      return new Response(isHead ? null : 'Forbidden', { status: 403 })
    if (spaChecked.status === 'ok')
      return buildStaticFileResponse(spaChecked.file, 'no-cache', req, spaPath)
  }

  return new Response(isHead ? null : 'Not Found', { status: 404 })
}
