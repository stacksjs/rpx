/**
 * Live configuration reload for a shared gateway.
 *
 * Restarting a gateway to change one site's routes takes every other site on
 * the host down with it. Routes live in the request handler, not the socket, so
 * they can be replaced while the listener keeps accepting. Whatever belongs to
 * the listener itself (ports, TLS contexts) still needs a new process: Bun
 * cannot change a listener's certificates in place, and stop-and-rebind has
 * crashed on Linux (see `resolveCertificateReloadStrategy`).
 */
import type { SniTlsEntry } from './sni'
import type { ProxyOptions } from './types'

export type GatewayReloadResult =
  /** The new configuration is serving. */
  | { status: 'applied' }
  /** Nothing changed. Only a new process can serve this configuration. */
  | { status: 'restart', reason: string }

/** A running shared gateway, as returned by `startProxies`. */
export interface GatewayHandle {
  /**
   * Serve `options` instead of the current configuration without closing the
   * listener. It is all or nothing: a rejected promise or a `restart` result
   * leaves the current routes serving. Concurrent calls run in order.
   */
  reload: (options: ProxyOptions) => Promise<GatewayReloadResult>
}

/** Options read once, when the listeners and their helpers are created. */
const LISTENER_OPTIONS = [
  'https',
  'httpsPort',
  'httpPort',
  'singlePortMode',
  'maxTlsContexts',
  'acmeChallengeWebroot',
  'hostsManagement',
  'viaDaemon',
] as const

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

/** The listener-level difference between two configurations, or `null`. */
export function listenerChange(current: Record<string, any>, next: Record<string, any>): string | null {
  for (const key of LISTENER_OPTIONS) {
    if (!same(current[key], next[key]))
      return `${key} changed`
  }
  // Which names are approved is a policy the manager can take live. Where and
  // how certificates are issued is fixed when the manager is built.
  const issuance = (o: Record<string, any>) => o.onDemandTls?.enabled
    ? { email: o.onDemandTls.email, staging: o.onDemandTls.staging ?? false, certsDir: o.onDemandTls.certsDir }
    : null
  if (!same(issuance(current), issuance(next)))
    return 'onDemandTls changed'
  if (Array.isArray(next.proxies) && next.proxies.some((proxy: { start?: unknown }) => proxy.start))
    return 'a route starts its own command'
  return null
}

/**
 * The first certificate the new configuration needs that the listener is not
 * already serving. A certificate nothing routes to any more is harmless.
 */
export function missingCertificate(live: SniTlsEntry[], needed: SniTlsEntry[]): string | null {
  const byName = new Map(live.map(entry => [entry.serverName.toLowerCase(), entry]))
  for (const entry of needed) {
    const served = byName.get(entry.serverName.toLowerCase())
    if (!served || served.cert !== entry.cert || served.key !== entry.key)
      return entry.serverName
  }
  return null
}
