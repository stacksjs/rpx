/**
 * Host-based route matching with wildcard support.
 *
 * The routing table is keyed by host pattern. A pattern is either an exact
 * hostname (`api.example.com`) or a wildcard (`*.example.com`). Lookup prefers
 * an exact match, then the most-specific (deepest-suffix) wildcard.
 *
 * Kept dependency-free and pure so it's reusable from both the daemon and the
 * in-process multi-proxy path, and trivially unit-testable.
 */

export function isWildcardPattern(pattern: string): boolean {
  return pattern.startsWith('*.')
}

function normalizeHostname(host: string): string {
  const lower = host.trim().toLowerCase()
  return lower.endsWith('.') ? lower.slice(0, -1) : lower
}

/** True when a concrete request hostname has valid non-empty labels and no wildcards. */
function isValidConcreteHostname(h: string): boolean {
  if (!h || h.startsWith('.') || h.includes('..') || h.includes('*'))
    return false
  return true
}

/** Strict RFC 1035/1123 hostname syntax check for reactive ACME issuance. */
const VALID_ACME_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

/**
 * True if `hostname` matches the wildcard `pattern` (`*.suffix`). A wildcard
 * matches one or more leading labels — `*.example.com` matches `a.example.com`
 * and `a.b.example.com`, but NOT the bare apex `example.com`, `.example.com`,
 * or malformed labels like `a..example.com`.
 */
export function matchesWildcard(hostname: string, pattern: string): boolean {
  if (!isWildcardPattern(pattern))
    return false
  const h = normalizeHostname(hostname)
  if (!isValidConcreteHostname(h))
    return false
  const suffix = normalizeHostname(pattern).slice(1) // '*.example.com' → '.example.com'
  return h.length > suffix.length && h.endsWith(suffix)
}

/**
 * Find the route value for `hostname` in a host-keyed map in O(labels) time.
 * Exact match wins; otherwise the matching wildcard with the longest
 * (most-specific) suffix wins.
 */
export function matchHost<T>(table: Map<string, T>, hostname: string): T | undefined {
  const h = normalizeHostname(hostname)
  if (!isValidConcreteHostname(h))
    return undefined
  const exact = table.get(h)
  if (exact !== undefined)
    return exact

  // Walk dots left-to-right: first hit is guaranteed to be the longest suffix.
  let dot = h.indexOf('.', 1)
  while (dot !== -1) {
    const candidate = `*${h.slice(dot)}`
    const found = table.get(candidate)
    if (found !== undefined)
      return found
    dot = h.indexOf('.', dot + 1)
  }
  return undefined
}

/**
 * May a plaintext hit for `hostname` start on-demand issuance?
 *
 * Only for a valid concrete hostname the gateway routes: an exact route, or
 * the most-specific matching wildcard route. Checking only the winning wildcard
 * avoids issuing per-subdomain certs when a shadowed broader wildcard lacks a cert.
 */
export function reactiveIssuanceAllowed(hostname: string, routeHosts: Set<string>, hasServerName: (name: string) => boolean): boolean {
  const h = normalizeHostname(hostname)
  if (!isValidConcreteHostname(h) || !VALID_ACME_HOST_RE.test(h))
    return false
  if (routeHosts.has(h))
    return true
  let bestPattern: string | undefined
  let bestLen = -1
  for (const pattern of routeHosts) {
    if (matchesWildcard(h, pattern)) {
      const len = pattern.length - 1
      if (len > bestLen) {
        bestLen = len
        bestPattern = pattern
      }
    }
  }
  if (!bestPattern)
    return false
  return !hasServerName(bestPattern)
}
