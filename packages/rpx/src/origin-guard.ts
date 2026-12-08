/**
 * Origin verification guard for "CDN in front of rpx" topologies.
 *
 * When rpx is the origin behind a CDN (e.g. CloudFront → rpx), the origin host
 * is publicly resolvable, so a client could resolve it and hit rpx directly,
 * bypassing the CDN's caching/WAF. The standard mitigation is a shared secret:
 * the CDN injects a secret request header on the origin fetch, and the origin
 * rejects any request to the protected hosts that lacks it.
 *
 * `createOriginGuard` returns a tiny pre-router gate you place in front of your
 * fetch handler. It only guards the listed hosts (exact or `*.wildcard`) — every
 * other host (e.g. apps served directly, not via the CDN) passes through
 * untouched. ACME HTTP-01 challenge paths are exempt by default so cert renewal
 * keeps working on the open `:80` listener.
 *
 * @example
 * const guard = createOriginGuard({
 *   header: 'x-origin-verify',
 *   value: process.env.ORIGIN_SECRET!,
 *   hosts: ['stacksjs.com', 'www.stacksjs.com', 'origin.stacksjs.com'],
 * })
 * Bun.serve({ fetch: req => guard(req) ?? handler(req, server) })
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { matchesWildcard } from './host-match'

const HMAC_KEY = randomBytes(32)

function hmacDigest(value: string): Buffer {
  return createHmac('sha256', HMAC_KEY).update(value, 'utf8').digest()
}

/** Lowercase, trim, and strip a single trailing FQDN dot so `example.com.` ≡ `example.com`. */
function normalizeHost(host: string): string {
  const lower = host.trim().toLowerCase()
  return lower.endsWith('.') ? lower.slice(0, -1) : lower
}

/**
 * Strict ACME http-01 challenge path matcher: single base64url token segment
 * with no slashes, dots, or percent-encoding.
 */
const ACME_CHALLENGE_PREFIX = '/.well-known/acme-challenge/'
const ACME_CHALLENGE_PREFIX_NO_SLASH = '/.well-known/acme-challenge'
const ACME_CHALLENGE_PATH_RE = /^\/\.well-known\/acme-challenge\/[A-Za-z0-9_-]{1,256}$/
const TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)|%2e|%2f|%5c|%25|\\|;/i

export interface OriginGuardOptions {
  /** Header the CDN injects on the origin hop (case-insensitive), e.g. `x-origin-verify`. */
  header: string
  /** Expected secret value. Requests to protected hosts must carry `header: value`. */
  value: string
  /** Hosts to protect — exact (`stacksjs.com`) or wildcard (`*.stacksjs.com`). Others pass through. */
  hosts: string[]
  /**
   * Request paths exempt from the check (prefix match). Defaults to the ACME
   * HTTP-01 challenge prefix so cert issuance/renewal is never blocked.
   */
  exemptPaths?: string[]
  /** Body returned on rejection. Defaults to a short plain-text message. */
  forbiddenMessage?: string
}

export interface OriginGuard {
  /** Returns a 403 Response to short-circuit, or `undefined` to let the request proceed. */
  (req: Request): Response | undefined
  /** Whether a given hostname is in the protected set. */
  protects: (hostname: string) => boolean
  /** Lowercased secret header name so callers can strip it before proxying upstream. */
  header: string
}

const DEFAULT_EXEMPT = [ACME_CHALLENGE_PREFIX]

function hostnameOf(req: Request): string {
  const hostHeader = req.headers.get('host')?.trim()
  if (hostHeader) {
    if (hostHeader.startsWith('[')) {
      const end = hostHeader.indexOf(']')
      return normalizeHost(end !== -1 ? hostHeader.slice(0, end + 1) : hostHeader)
    }
    const colon = hostHeader.indexOf(':')
    return normalizeHost(colon === -1 ? hostHeader : hostHeader.slice(0, colon))
  }
  try {
    return normalizeHost(new URL(req.url).hostname)
  }
  catch {
    return ''
  }
}

function rawPathnameOf(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf('://')
  const pathStart = schemeEnd === -1 ? rawUrl.indexOf('/') : rawUrl.indexOf('/', schemeEnd + 3)
  if (pathStart === -1)
    return '/'
  const q = rawUrl.indexOf('?', pathStart)
  return q === -1 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, q)
}

function isExemptPath(req: Request, pathname: string, exemptPaths: string[]): boolean {
  for (const rawPrefix of exemptPaths) {
    const prefix = rawPrefix.trim()
    if (!prefix)
      continue
    if (prefix === ACME_CHALLENGE_PREFIX || prefix === ACME_CHALLENGE_PREFIX_NO_SLASH) {
      if ((req.method === 'GET' || req.method === 'HEAD') && ACME_CHALLENGE_PATH_RE.test(pathname))
        return true
      continue
    }
    if (TRAVERSAL_RE.test(pathname))
      continue
    if (prefix.endsWith('/')) {
      if (pathname.startsWith(prefix))
        return true
    }
    else if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true
    }
  }
  return false
}

export function createOriginGuard(options: OriginGuardOptions): OriginGuard {
  if (!options.value)
    throw new Error('OriginGuard requires a non-empty value')
  const header = options.header.trim().toLowerCase()
  if (!header)
    throw new Error('OriginGuard requires a non-empty header name')

  const expectedDigest = hmacDigest(options.value)
  const exact = new Set<string>()
  const wildcards: string[] = []
  for (const h of options.hosts) {
    const host = normalizeHost(h)
    if (host.startsWith('*.'))
      wildcards.push(host)
    else if (host)
      exact.add(host)
  }
  const exemptPaths = options.exemptPaths ?? DEFAULT_EXEMPT
  const forbidden = options.forbiddenMessage
    ?? 'Forbidden: direct origin access is not allowed; requests must arrive via the CDN.\n'

  const protects = (hostname: string): boolean => {
    const h = normalizeHost(hostname)
    return exact.has(h) || wildcards.some(w => matchesWildcard(h, w))
  }

  const guard: OriginGuard = ((req: Request): Response | undefined => {
    const host = hostnameOf(req)
    if (!protects(host))
      return undefined

    const pathname = rawPathnameOf(req.url)
    if (isExemptPath(req, pathname, exemptPaths))
      return undefined

    const provided = req.headers.get(header)
    if (provided !== null && timingSafeEqual(hmacDigest(provided), expectedDigest))
      return undefined

    return new Response(forbidden, { status: 403, headers: { 'content-type': 'text/plain' } })
  }) as OriginGuard
  guard.protects = protects
  guard.header = header
  return guard
}
