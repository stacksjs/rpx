/**
 * Path-aware routing within a single host.
 *
 * `host-match.ts` answers "which host pattern owns this hostname?" (exact wins,
 * then most-specific wildcard). That is sufficient when every host maps to a
 * single backend. But a single domain often needs to serve several things at
 * once — e.g. `stacksjs.com/api/*` proxied to an app on `:3000`,
 * `stacksjs.com/docs*` served from `/var/www/docs`, and `stacksjs.com/` served
 * from `/var/www/public`. That requires a second routing dimension: the
 * request **path**.
 *
 * This module layers path routing on top of host routing without disturbing
 * host-only routing:
 *   - Each host pattern maps to a list of `(path, route)` entries.
 *   - Lookup first resolves the host (reusing `matchHost` semantics), then picks
 *     the entry whose `path` is the longest prefix of the request pathname.
 *   - A host with a single entry whose `path` is `'/'` (or empty) behaves
 *     exactly like the old host-only table — full backward compatibility.
 *
 * Kept dependency-free and pure so it's reusable from both the daemon and the
 * in-process multi-proxy path, and trivially unit-testable.
 */
import * as path from 'node:path'

/** One path-scoped route under a host. */
export interface PathRoute<T> {
  /**
   * Path prefix this route owns, e.g. `'/api'`. `'/'` (or `''`) is the host
   * default that catches everything not claimed by a more specific prefix.
   */
  path: string
  /** The route value (e.g. a {@link import('./proxy-handler').ProxyRoute}). */
  route: T
}

/**
 * A host-keyed routing table where each host owns an ordered set of
 * path-scoped routes. Build it with {@link buildHostRoutes}.
 */
export type HostRoutes<T> = Map<string, Array<PathRoute<T>>>

/**
 * Decode valid percent-encoded sequences even when the string also contains
 * malformed `%` escapes (e.g. `/%61dmin/%ZZ` -> `/admin/%ZZ`) so a trailing
 * invalid `%ZZ` can never defeat path canonicalization or route/auth matching.
 */
function lenientDecodePercent(input: string): string {
  try {
    return decodeURIComponent(input)
  }
  catch {
    return input.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq)
      }
      catch {
        // Fall back to byte-by-byte ASCII decoding for valid ASCII hex pairs.
        return seq.replace(/%[0-9A-Fa-f]{2}/g, (pair) => {
          const code = Number.parseInt(pair.slice(1), 16)
          return code < 0x80 ? String.fromCharCode(code) : pair
        })
      }
    })
  }
}

/**
 * Canonicalize an incoming URL pathname for route/auth matching so `//admin`,
 * `/%61dmin`, `/\admin`, `/%61dmin/%ZZ`, or `/foo/../admin` cannot bypass
 * path-scoped routing or auth.
 */
export function canonicalizeRoutePath(pathname: string): string {
  // Fast path for ordinary normalized paths without `%`, `\`, `//`, or `.` segments.
  if (
    pathname.length > 0
    && pathname.charCodeAt(0) === 47
    && !pathname.includes('%')
    && !pathname.includes('\\')
    && !pathname.includes('//')
    && !pathname.includes('/.')
  ) {
    return pathname
  }
  const decoded = lenientDecodePercent(pathname).replace(/\\/g, '/')
  const normalized = path.posix.normalize(`/${decoded}`)
  return normalized.replace(/^\/+/, '/')
}

/** Percent-encode a decoded path for a request line or `Location`, keeping `/` as the separator. */
function encodeCanonicalPath(canonical: string): string {
  return canonical.split('/').map(segment => encodeURIComponent(segment.toWellFormed())).join('/')
}

/**
 * The path to send onward for a request, still percent-encoded, with `prefix`
 * removed when given.
 *
 * {@link canonicalizeRoutePath} DECODES, which is right for matching and wrong
 * for forwarding: `/a%20b` became an invalid request line, `/what%3Fnow` grew a
 * query string, and `/@scope%2Fname` turned into two segments. So the client's
 * own encoding is forwarded untouched.
 *
 * The one exception is a path whose decoded form contains `.` or `..` segments
 * (`/admin/..%2fpublic`). The gateway authorized what that resolves to, and an
 * upstream may resolve it differently, so the resolved path is sent instead,
 * re-encoded. The same goes for a prefix that only matches once decoded across
 * a separator (`/docs%2Fguide`).
 */
export function forwardablePath(pathname: string, prefix?: string): string {
  const canonical = canonicalizeRoutePath(pathname)
  const from = normalizePathPrefix(prefix)
  const strip = from !== '/' && pathPrefixMatches(canonical, from)

  if (canonical === pathname)
    return strip ? canonical.slice(from.length) || '/' : canonical

  const hasDotSegments = lenientDecodePercent(pathname)
    .split(/[\\/]/)
    .some(segment => segment === '.' || segment === '..')
  if (!hasDotSegments) {
    if (!strip)
      return pathname
    // Cut at the first separator whose left side is the prefix. No dot segments
    // means each literal `/` only ever extends the canonical form.
    for (let end = pathname.indexOf('/', 1); ; end = pathname.indexOf('/', end + 1)) {
      const head = end === -1 ? pathname : pathname.slice(0, end)
      const seen = canonicalizeRoutePath(head)
      if (seen === from)
        return end === -1 ? '/' : pathname.slice(end)
      if (end === -1 || seen.length > from.length)
        break
    }
  }
  return encodeCanonicalPath(strip ? canonical.slice(from.length) || '/' : canonical)
}

/**
 * Normalize a path prefix to a leading-slash, no-trailing-slash form so prefix
 * comparisons are predictable. `''`/`undefined`/`'/'` all normalize to `'/'`
 * (the host default). `'/api/'` → `'/api'`, `'docs'` → `'/docs'`.
 */
export function normalizePathPrefix(pathInput: string | undefined): string {
  if (!pathInput || pathInput === '/')
    return '/'
  let p = pathInput.trim()
  if (!p.startsWith('/'))
    p = `/${p}`
  // Strip trailing slashes (but keep the root '/').
  p = p.replace(/\/+$/, '')
  return p === '' ? '/' : p
}

/**
 * True if `pathname` is matched by the prefix `prefix`. Zero-allocation check
 * on the hot path: exact match or followed immediately by `'/'` (charCode 47).
 */
export function pathPrefixMatches(pathname: string, prefix: string): boolean {
  if (prefix === '/')
    return true
  if (pathname.length < prefix.length || !pathname.startsWith(prefix))
    return false
  return pathname.length === prefix.length || pathname.charCodeAt(prefix.length) === 47
}

function normalizeHostKey(host: string): string {
  const lower = host.trim().toLowerCase()
  return lower.endsWith('.') ? lower.slice(0, -1) : lower
}

/**
 * Build a {@link HostRoutes} table from a flat list of entries. Entries are
 * grouped by lowercased host; within each host the path-routes are sorted
 * longest-prefix first so {@link matchHostRoute} can take the first match.
 */
export function buildHostRoutes<T>(
  entries: Array<{ host: string, path?: string, route: T }>,
): HostRoutes<T> {
  const byHost = new Map<string, Map<string, T>>()
  for (const e of entries) {
    const hostKey = normalizeHostKey(e.host)
    const prefix = normalizePathPrefix(e.path)
    let paths = byHost.get(hostKey)
    if (!paths) {
      paths = new Map<string, T>()
      byHost.set(hostKey, paths)
    }
    paths.set(prefix, e.route)
  }

  const table: HostRoutes<T> = new Map()
  for (const [host, paths] of byHost) {
    const list: Array<PathRoute<T>> = []
    for (const [p, route] of paths)
      list.push({ path: p, route })
    // Longest prefix first; '/' (length 1) naturally sorts last as the default.
    list.sort((a, b) => b.path.length - a.path.length)
    table.set(host, list)
  }
  return table
}

/**
 * Find the path-route list for `hostname` in a {@link HostRoutes} table in
 * O(labels) time. Exact host match wins; otherwise the most-specific wildcard.
 */
export function matchHostList<T>(table: HostRoutes<T>, hostname: string): Array<PathRoute<T>> | undefined {
  const h = normalizeHostKey(hostname)
  if (!h || h.startsWith('.') || h.includes('..') || h.includes('*'))
    return undefined
  const exact = table.get(h)
  if (exact !== undefined)
    return exact

  let dot = h.indexOf('.', 1)
  while (dot !== -1) {
    const found = table.get(`*${h.slice(dot)}`)
    if (found !== undefined)
      return found
    dot = h.indexOf('.', dot + 1)
  }
  return undefined
}

/**
 * Resolve a (hostname, pathname) pair to a single route value. Canonicalizes
 * `pathname` before matching so `//prefix` or `/%61dmin` cannot bypass a
 * path-scoped route.
 */
export function matchHostRoute<T>(table: HostRoutes<T>, hostname: string, pathname: string): T | undefined {
  const list = matchHostList(table, hostname)
  if (!list)
    return undefined
  const matchPath = list.length === 1 && list[0]!.path === '/'
    ? pathname
    : canonicalizeRoutePath(pathname)
  for (const entry of list) {
    if (pathPrefixMatches(matchPath, entry.path))
      return entry.route
  }
  return undefined
}
