/**
 * Redirect routes: a gateway host whose requests are answered with an HTTP
 * redirect (a `Location` response) instead of being proxied to an upstream or
 * served from disk. The canonical use is pointing an alternate/parked domain at
 * its primary host — e.g. `very-good-adblock.org` → `https://verygoodadblock.org`
 * — while preserving deep links: the request path + query are appended to the
 * target by default.
 *
 * Kept transport-agnostic and dependency-free so both the shared `:443` handler
 * and tests can use it directly.
 */

/**
 * Public redirect config for a route. A bare string is shorthand for a
 * permanent (301) redirect to that URL, path-preserving.
 */
export interface RedirectRouteConfig {
  /** Target base URL, e.g. `https://example.com` (a path prefix is allowed). */
  to: string
  /** HTTP status. Default `301` (permanent). */
  status?: 301 | 302 | 307 | 308
  /** Append the request path + query to `to`. Default `true`. */
  preservePath?: boolean
}

/** A normalized redirect, ready to serve. */
export interface ResolvedRedirect {
  to: string
  status: 301 | 302 | 307 | 308
  preservePath: boolean
}

const DEFAULT_REDIRECT_STATUS = 301 as const
// eslint-disable-next-line no-control-regex
const CTL_RE = /[\x00-\x1F\x7F]/

/**
 * Normalize a `redirect` config (string shorthand or object) into a
 * {@link ResolvedRedirect}. A `to` without a scheme is treated as `https://<to>`
 * (a public redirect should land on TLS), and any trailing slash on the path is
 * trimmed so appending the request path joins cleanly.
 */
export function resolveRedirect(input: string | RedirectRouteConfig): ResolvedRedirect {
  const cfg = typeof input === 'string' ? { to: input } : input
  let to = (cfg.to ?? '').trim()
  if (CTL_RE.test(to))
    throw new Error(`Invalid control characters in redirect target ${JSON.stringify(to)}`)

  if (to) {
    if (to.startsWith('//')) {
      to = `https://${to.replace(/^\/+/, '')}`
    }
    else if (/^[a-z][\w+.-]*:/i.test(to)) {
      if (!/^https?:\/\//i.test(to))
        throw new Error(`Unsupported redirect URL scheme in ${JSON.stringify(to)} (only http:// and https:// are allowed)`)
    }
    else {
      to = `https://${to}`
    }

    let parsed: URL
    try {
      parsed = new URL(to)
    }
    catch {
      throw new Error(`Invalid redirect URL ${JSON.stringify(to)}`)
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname)
      throw new Error(`Invalid redirect URL ${JSON.stringify(to)} (must have http:// or https:// and a hostname)`)

    // Trim trailing slashes only from the path portion so `https://` is never mangled
    // and query/fragment portions remain intact.
    const hashIdx = to.indexOf('#')
    const fragment = hashIdx !== -1 ? to.slice(hashIdx) : ''
    const beforeHash = hashIdx !== -1 ? to.slice(0, hashIdx) : to
    const qIdx = beforeHash.indexOf('?')
    const query = qIdx !== -1 ? beforeHash.slice(qIdx) : ''
    const basePart = qIdx !== -1 ? beforeHash.slice(0, qIdx) : beforeHash
    const schemeEnd = basePart.indexOf('://') + 3
    const originAndPath = basePart.slice(schemeEnd).replace(/\/+$/, '')
    to = `${basePart.slice(0, schemeEnd)}${originAndPath}${query}${fragment}`
  }

  return {
    to,
    status: cfg.status ?? DEFAULT_REDIRECT_STATUS,
    preservePath: cfg.preservePath ?? true,
  }
}

/**
 * Build the `Location` value for a redirect route. With `preservePath` the
 * request `pathname` + `search` (e.g. `/a/b?x=1`) is appended cleanly to the
 * target base (merging query strings and keeping `#fragment` at the end);
 * otherwise the bare target is used.
 */
export function buildRedirectLocation(redirect: ResolvedRedirect, pathname: string, search: string): string {
  if (!redirect.preservePath)
    return redirect.to || '/'

  // Normalize leading slashes/backslashes so `/\evil.com` or `foo` cannot cause
  // open redirects or hostname concatenation.
  let safePath = pathname.replace(/^[\/\\]+/, '/')
  if (!safePath.startsWith('/'))
    safePath = `/${safePath}`

  const hashIdx = redirect.to.indexOf('#')
  const fragment = hashIdx !== -1 ? redirect.to.slice(hashIdx) : ''
  const toWithoutHash = hashIdx !== -1 ? redirect.to.slice(0, hashIdx) : redirect.to

  const qIdx = toWithoutHash.indexOf('?')
  if (qIdx !== -1) {
    const baseWithoutQuery = toWithoutHash.slice(0, qIdx).replace(/\/+$/, '')
    const baseQuery = toWithoutHash.slice(qIdx + 1)
    const reqQuery = search.startsWith('?') ? search.slice(1) : search
    const mergedQuery = [baseQuery, reqQuery].filter(Boolean).join('&')
    const suffix = safePath === '/' ? '/' : safePath
    return `${baseWithoutQuery}${suffix}${mergedQuery ? `?${mergedQuery}` : ''}${fragment}`
  }

  const tail = `${safePath}${search}`
  if (!toWithoutHash)
    return `${tail}${fragment}`
  return tail === '/' ? `${toWithoutHash}/${fragment}` : `${toWithoutHash}${tail}${fragment}`
}
