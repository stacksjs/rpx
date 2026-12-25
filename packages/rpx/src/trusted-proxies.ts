/**
 * The real client address behind a CDN or another proxy.
 *
 * rpx forwards the address of the socket's peer, because a header saying
 * otherwise is an unauthenticated claim. Behind a CDN that peer is the CDN, so
 * every visitor looks alike to the upstream. This is the opt-in exception: a
 * named header is believed, but only on a connection that comes from one of
 * the listed ranges. Everybody else gets the default behaviour and their copy
 * of the header is dropped, so an upstream cannot be misled by it either.
 */
import { BlockList, isIP } from 'node:net'

export interface TrustedProxiesConfig {
  /**
   * Addresses or CIDR ranges (IPv4 and IPv6) whose connections may name the
   * client, e.g. `['173.245.48.0/20', '2400:cb00::/32']`.
   */
  ranges: string[]
  /**
   * Request header holding the client's address (case-insensitive), e.g.
   * `CF-Connecting-IP`. It must hold exactly one address, and the trusted proxy
   * must overwrite whatever the client sent under that name.
   */
  header: string
}

export interface ResolvedTrustedProxies {
  /** Lowercased header name. */
  header: string
  /** Whether a connection from this address may name the client. */
  trusts: (address: string) => boolean
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/

/** An address without a zone id, which `isIP` accepts but no header should carry. */
function ipFamily(address: string): 'ipv4' | 'ipv6' | null {
  const version = address.includes('%') ? 0 : isIP(address)
  return version === 4 ? 'ipv4' : version === 6 ? 'ipv6' : null
}

function addRange(list: BlockList, range: unknown): void {
  const invalid = new Error(`trustedProxies: "${range}" is not an IP address or CIDR range`)
  if (typeof range !== 'string')
    throw invalid
  const [address, prefix, ...rest] = range.trim().split('/')
  const family = ipFamily(address)
  if (!family || rest.length > 0)
    throw invalid
  if (prefix === undefined) {
    list.addAddress(address, family)
    return
  }
  if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > (family === 'ipv4' ? 32 : 128))
    throw invalid
  list.addSubnet(address, Number(prefix), family)
}

/**
 * Validate and compile the setting. Throws on a mistake rather than skipping
 * it: a dropped range would quietly hand the CDN's address to the upstream.
 */
export function resolveTrustedProxies(config: TrustedProxiesConfig | false | undefined): ResolvedTrustedProxies | undefined {
  if (!config)
    return undefined
  const header = typeof config.header === 'string' ? config.header.trim().toLowerCase() : ''
  if (!HEADER_NAME.test(header))
    throw new Error('trustedProxies: `header` must name the request header that holds the client address')
  if (!Array.isArray(config.ranges) || config.ranges.length === 0)
    throw new Error('trustedProxies: `ranges` must list at least one IP address or CIDR range')

  const list = new BlockList()
  for (const range of config.ranges)
    addRange(list, range)

  return {
    header,
    // A dual-stack listener reports an IPv4 peer as `::ffff:a.b.c.d`, which
    // BlockList matches against IPv4 ranges.
    trusts: (address) => {
      const family = ipFamily(address)
      return family !== null && list.check(address, family)
    },
  }
}

/**
 * The client address a trusted peer vouches for, or `undefined` when the peer
 * is unknown or untrusted, or the header is missing or not exactly one address.
 */
export function trustedClientAddress(headers: Headers, peer: string | undefined, trusted: ResolvedTrustedProxies): string | undefined {
  if (peer === undefined || !trusted.trusts(peer))
    return undefined
  const value = headers.get(trusted.header)?.trim()
  return value && ipFamily(value) ? value : undefined
}
