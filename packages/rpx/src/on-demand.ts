/**
 * On-demand TLS for rpx: issue a real (Let's Encrypt, http-01) certificate for
 * an unknown host the first time it's needed, gated by an `ask` callback and/or
 * an `allowedSuffixes` allowlist.
 *
 * ## The Bun limitation this works around (verified on Bun 1.3.14 + 1.4.0)
 *
 * Bun.serve has **no working `SNICallback`**, and `server.reload({ tls })` does
 * **NOT** update certificates at runtime. So rpx cannot mint a cert *during* the
 * TLS handshake (the way Caddy's on-demand TLS does). Instead this manager
 * implements on-demand as **ask-gated issuance + TLS process reload**:
 *
 *   - rpx serves the ACME `http-01` challenge from its own `:80` listener (same
 *     process, so the challenge token is reachable the instant we register it).
 *   - issuance is triggered before the HTTPS request — either reactively from
 *     the `:80` handler (first plaintext hit for the host), or programmatically
 *     via {@link OnDemandCertManager.ensureCert} (e.g. a tunnel server
 *     pre-warming a subdomain's cert at registration time).
 *   - once a cert is issued it's written to `certsDir` and added to the live SNI
 *     set. Supervised production gateways restart cleanly from the persisted
 *     PEMs; local foreground gateways use a sub-second listener recreate.
 *
 * Concurrency: per-host in-flight de-dupe means N concurrent `ensureCert(host)`
 * calls drive exactly one ACME order. Failures are logged and negatively cached
 * for a short window so we don't hammer Let's Encrypt (which is rate-limited).
 */
import type { Http01Store, ObtainCertificateOptions, ObtainCertificateResult } from '@stacksjs/tlsx'
import type { OnDemandTlsConfig } from './types'
import type { SniTlsEntry } from './sni'
import { X509Certificate, createPrivateKey } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { defaultHttp01Store, obtainCertificate } from '@stacksjs/tlsx'
import { debugLog, writeFileAtomic } from './utils'

export type CertificateReloadStrategy = 'rebind' | 'restart'

/**
 * Bun cannot hot-reload TLS. A local foreground process can recreate its
 * listener, while a supervised production process should restart after the
 * certificate is persisted and let its supervisor bring it back with the new
 * SNI set. This avoids a Bun 1.3.x Linux crash in stop-and-rebind.
 */
export function resolveCertificateReloadStrategy(
  env: Record<string, string | undefined> = process.env,
): CertificateReloadStrategy {
  const explicit = env.RPX_TLS_RELOAD_STRATEGY?.trim().toLowerCase()
  if (explicit === 'restart' || explicit === 'rebind')
    return explicit
  return env.INVOCATION_ID ? 'restart' : 'rebind'
}

/**
 * The issuance function the manager calls. Defaults to tlsx's
 * {@link obtainCertificate}; tests inject a stub so the suite never touches
 * Let's Encrypt.
 */
export type CertIssuer = (options: ObtainCertificateOptions) => Promise<ObtainCertificateResult>

export interface OnDemandCertManagerOptions {
  /** Resolved on-demand config (already merged with defaults). */
  config: OnDemandTlsConfig
  /** Where issued PEMs are written / read. Required (resolved by the caller). */
  certsDir: string
  /** Initial SNI set to seed from (e.g. productionCerts already on disk). */
  initial?: SniTlsEntry[]
  /**
   * Called after a new cert is added to the SNI set so the host can rebuild its
   * `:443` listener (Bun can't hot-update tls — see file header).
   */
  onCertAdded?: (entries: SniTlsEntry[]) => void | Promise<void>
  /** http-01 challenge store rpx's `:80` listener serves from. */
  http01Store?: Http01Store
  /** Inject the issuer (tests stub this). Defaults to tlsx `obtainCertificate`. */
  issuer?: CertIssuer
  verbose?: boolean
  /** How long to negatively-cache a failed host before retrying. Default 60s. */
  negativeCacheMs?: number
}

/**
 * Filename of the shared ACME account key inside `certsDir`. Matches the
 * default `tlsx acme:issue --account-key` path so the CLI and the gateway
 * share ONE registered account rather than two.
 */
const ACCOUNT_KEY_FILE = 'acme-account.key'

const DEFAULT_NEGATIVE_CACHE_MS = 60_000
/**
 * Hard ceiling on the negative-cache map. An attacker can hit `:80` with endless
 * distinct Host values; without a bound the failure cache would grow forever
 * (memory DoS). At the cap we sweep expired entries, then evict oldest-first.
 */
const MAX_NEGATIVE_CACHE = 4096

/**
 * True if `host` is covered by the `allowedSuffixes` allowlist: it equals a
 * suffix, or is a subdomain of one (`a.example.com` for suffix `example.com`).
 */
/** Trigger background/on-demand renewal once a cert has fewer than 14 days left. */
const DEFAULT_RENEW_BEFORE_MS = 14 * 24 * 60 * 60 * 1000

function normalizeHost(host: string): string {
  const lower = host.trim().toLowerCase()
  return lower.endsWith('.') ? lower.slice(0, -1) : lower
}

export function matchesAllowedSuffix(host: string, suffixes: string[] | undefined): boolean {
  if (!suffixes || suffixes.length === 0)
    return false
  const normalizedHost = normalizeHost(host)
  return suffixes.some((s) => {
    const trimmed = normalizeHost(s)
    const suffix = trimmed.startsWith('.') ? trimmed.slice(1) : trimmed
    return suffix.length > 0 && (normalizedHost === suffix || normalizedHost.endsWith(`.${suffix}`))
  })
}

/** Strict-ish hostname guard so we never feed junk Host headers into ACME. */
export function isLikelyHostname(host: string): boolean {
  const normalized = normalizeHost(host)
  if (!normalized || normalized.length > 253)
    return false
  if (normalized.includes('/') || normalized.includes(':') || normalized.includes(' '))
    return false
  // No wildcards (http-01 can't do them) and must contain a dot (a real FQDN).
  if (normalized.startsWith('*'))
    return false
  // Allow ASCII TLDs as well as punycode IDN TLDs (`xn--...`).
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9-]{2,59})$/i.test(normalized)
}

function parseCertWindow(certPem: string): { notAfter: number, renewAt: number } | null {
  try {
    const x509 = new X509Certificate(certPem)
    const notBefore = new Date(x509.validFrom).getTime()
    const notAfter = new Date(x509.validTo).getTime()
    if (Number.isNaN(notAfter))
      return null
    const lifetime = !Number.isNaN(notBefore) && notAfter > notBefore
      ? notAfter - notBefore
      : DEFAULT_RENEW_BEFORE_MS * 3
    // Renew in the final 1/3 of the cert's lifetime, capped at 14 days (ACME convention).
    const renewWindow = Math.min(DEFAULT_RENEW_BEFORE_MS, Math.floor(lifetime / 3))
    return { notAfter, renewAt: notAfter - renewWindow }
  }
  catch {
    return null
  }
}

/**
 * Holds the live SNI cert set and lazily issues certs for approved hosts.
 *
 * The set is keyed by SNI server name; `ensureCert(host)` is the entry point for
 * both the reactive `:80` path and programmatic pre-warming.
 */
export class OnDemandCertManager {
  private config: OnDemandTlsConfig
  private readonly certsDir: string
  private readonly onCertAdded?: (entries: SniTlsEntry[]) => void | Promise<void>
  private readonly http01Store: Http01Store
  private readonly issuer: CertIssuer
  private readonly verbose: boolean
  private readonly negativeCacheMs: number

  /** Live SNI set, keyed by normalized server name. */
  private readonly certs = new Map<string, SniTlsEntry>()
  /** Parsed validity windows for live certs (absent for test-stubbed non-X509 PEMs). */
  private readonly certExpiry = new Map<string, { notAfter: number, renewAt: number }>()
  /** In-flight issuances/loads, keyed by normalized host — de-dupes concurrent ensureCert calls. */
  private readonly inFlight = new Map<string, Promise<boolean>>()
  /** host → expiry + whether host was refused (unapproved) vs failed ACME issuance. */
  private readonly negativeCache = new Map<string, { until: number, refused: boolean }>()
  /** Shared ACME account key + single-flight loader + first-registration lock. */
  private accountKeyPem?: string
  private accountKeyLoadPromise: Promise<string | undefined> | null = null
  private firstAccountRegistration: Promise<void> | null = null

  constructor(opts: OnDemandCertManagerOptions) {
    this.config = opts.config
    this.certsDir = opts.certsDir
    this.onCertAdded = opts.onCertAdded
    this.http01Store = opts.http01Store ?? defaultHttp01Store
    this.issuer = opts.issuer ?? obtainCertificate
    this.verbose = opts.verbose ?? false
    this.negativeCacheMs = opts.negativeCacheMs ?? DEFAULT_NEGATIVE_CACHE_MS
    for (const e of opts.initial ?? []) {
      const serverName = normalizeHost(e.serverName)
      if (serverName) {
        this.certs.set(serverName, { ...e, serverName })
        const win = parseCertWindow(e.cert)
        if (win !== null)
          this.certExpiry.set(serverName, win)
      }
    }
  }

  /**
   * Replace which hosts may be issued a certificate. Remembered refusals were
   * decided by the old policy, so they are forgotten; failed issuances keep
   * their back-off, which protects the ACME rate limit.
   */
  updatePolicy(policy: Pick<OnDemandTlsConfig, 'allowedSuffixes' | 'ask'>): void {
    this.config = { ...this.config, allowedSuffixes: policy.allowedSuffixes, ask: policy.ask }
    for (const [host, entry] of this.negativeCache) {
      if (entry.refused)
        this.negativeCache.delete(host)
    }
  }

  /** The http-01 store rpx's `:80` listener must serve challenge tokens from. */
  get challengeStore(): Http01Store {
    return this.http01Store
  }

  /** A snapshot of the current SNI set for `Bun.serve({ tls })`. */
  sniEntries(): SniTlsEntry[] {
    return Array.from(this.certs.values())
  }

  /**
   * The loaded server name that serves `host`: its own certificate, or a
   * wildcard one label up (`*.example.com` for `a.example.com`, which is all a
   * wildcard covers - and what the TLS listener's SNI match agrees with).
   */
  private isValidLoaded(serverName: string, requireFresh: boolean): boolean {
    const win = this.certExpiry.get(serverName)
    if (win === undefined)
      return true
    const now = Date.now()
    return requireFresh ? now < win.renewAt : now < win.notAfter
  }

  private covering(host: string, requireFresh = false): string | undefined {
    const normalized = normalizeHost(host)
    if (this.certs.has(normalized) && this.isValidLoaded(normalized, requireFresh))
      return normalized
    const dot = normalized.indexOf('.')
    if (dot > 0) {
      const wildcard = `*${normalized.slice(dot)}`
      if (this.certs.has(wildcard) && this.isValidLoaded(wildcard, requireFresh))
        return wildcard
    }
    return undefined
  }

  /** True if a certificate is loaded under exactly this server name (e.g. `*.example.com`). */
  hasServerName(name: string): boolean {
    return this.certs.has(normalizeHost(name))
  }

  /**
   * True if a usable cert for `host` is already loaded in the live set,
   * including a wildcard that covers it. Without the wildcard case every
   * subdomain under a loaded `*.example.com` was issued a certificate of its
   * own on first visit - so with wildcard DNS, anyone could spend the
   * domain's Let's Encrypt quota by asking for made-up names.
   */
  hasCert(host: string): boolean {
    return this.covering(host) !== undefined
  }

  /**
   * Decide whether rpx may issue a cert for `host`. A host is approved when the
   * `allowedSuffixes` allowlist matches OR `ask(host)` resolves truthy. With
   * neither configured, every host is refused (fail-closed, anti-abuse).
   */
  async isApproved(rawHost: string): Promise<boolean> {
    const host = normalizeHost(rawHost)
    if (!isLikelyHostname(host))
      return false
    if (matchesAllowedSuffix(host, this.config.allowedSuffixes))
      return true
    if (this.config.ask) {
      try {
        return await this.config.ask(host)
      }
      catch (err) {
        debugLog('on-demand', `ask(${host}) threw: ${(err as Error).message}`, this.verbose)
        return false
      }
    }
    return false
  }

  /**
   * Ensure a cert exists for `host`, issuing one via ACME http-01 if needed.
   *
   * No-ops (resolves `true`) when a cert is already loaded. Otherwise checks
   * approval, then drives issuance — de-duping concurrent calls for the same
   * host so only one ACME order runs. Resolves `false` when refused or on a
   * negatively-cached failure. Never throws; errors are logged + cached.
   */
  async ensureCert(rawHost: string): Promise<boolean> {
    if (!this.config.enabled)
      return false
    const host = normalizeHost(rawHost)
    if (this.covering(host, true))
      return true
    // Cheap pre-filter: reject anything that isn't a plausible hostname before
    // touching the disk or the `ask` callback, so a flood of junk Host headers on
    // the public `:80` path can't drive per-request fs reads / ask amplification.
    if (!isLikelyHostname(host))
      return false

    const inFlight = this.inFlight.get(host)
    if (inFlight)
      return inFlight

    const neg = this.negativeCache.get(host)
    if (neg !== undefined && Date.now() < neg.until) {
      // Unapproved hosts are rejected in O(1) memory with zero disk I/O.
      if (neg.refused)
        return false
      // For approved hosts that failed ACME, check once (single-flight) whether
      // an operator placed a cert on disk externally since the failure.
      const diskCheck = this.loadFromDisk(host).then((adopted) => {
        if (adopted)
          this.negativeCache.delete(host)
        else
          debugLog('on-demand', `${host} negatively cached for ${neg.until - Date.now()}ms`, this.verbose)
        return adopted
      }).finally(() => {
        this.inFlight.delete(host)
      })
      this.inFlight.set(host, diskCheck)
      return diskCheck
    }

    const promise = this.issue(host).finally(() => {
      this.inFlight.delete(host)
    })
    this.inFlight.set(host, promise)
    return promise
  }

  private async issue(host: string): Promise<boolean> {
    // A concurrent caller may have already loaded it while we were queued.
    if (this.covering(host, true))
      return true

    // Always enforce approval BEFORE touching disk so unapproved hosts cannot
    // adopt retired/foreign PEMs sitting in a shared certsDir or drive disk I/O.
    if (!(await this.isApproved(host))) {
      debugLog('on-demand', `refused issuance for ${host} (not approved)`, this.verbose)
      this.cacheNegative(host, true)
      return false
    }

    // Maybe a valid, unexpired cert is already on disk — adopt without ACME.
    if (await this.loadFromDisk(host))
      return true

    try {
      debugLog('on-demand', `issuing cert for ${host} (staging=${this.config.staging ?? false})`, this.verbose)
      // Serialize the very first ACME order when no account key exists yet so
      // concurrent cold-start requests don't register N duplicate accounts.
      if (this.firstAccountRegistration)
        await this.firstAccountRegistration.catch(() => {})

      let accountKeyPem = await this.getAccountKey()
      let releaseAccountInit: (() => void) | undefined
      if (!accountKeyPem && !this.firstAccountRegistration) {
        this.firstAccountRegistration = new Promise<void>((resolve) => {
          releaseAccountInit = resolve
        })
      }

      let result: ObtainCertificateResult
      try {
        result = await this.issuer({
          domains: [host],
          method: 'http-01',
          http01Store: this.http01Store,
          email: this.config.email,
          accountKeyPem,
          staging: this.config.staging ?? false,
        })
        await this.saveAccountKey(result.accountKeyPem)
      }
      finally {
        if (releaseAccountInit) {
          releaseAccountInit()
          this.firstAccountRegistration = null
        }
      }

      await this.persist(host, result.fullChainPem, result.keyPem)
      const entry: SniTlsEntry = { serverName: host, cert: result.fullChainPem, key: result.keyPem }
      const prev = this.certs.get(host)
      const prevExpiry = this.certExpiry.get(host)
      this.certs.set(host, entry)
      const win = parseCertWindow(result.fullChainPem)
      if (win !== null)
        this.certExpiry.set(host, win)
      else
        this.certExpiry.delete(host)
      this.negativeCache.delete(host)
      debugLog('on-demand', `issued + installed cert for ${host}`, this.verbose)
      try {
        await this.onCertAdded?.(this.sniEntries())
      }
      catch (reloadErr) {
        if (prev)
          this.certs.set(host, prev)
        else
          this.certs.delete(host)
        if (prevExpiry !== undefined)
          this.certExpiry.set(host, prevExpiry)
        else
          this.certExpiry.delete(host)
        throw reloadErr
      }
      return true
    }
    catch (err) {
      this.cacheNegative(host, false)
      debugLog('on-demand', `issuance for ${host} failed: ${(err as Error).message}`, this.verbose)
      return false
    }
  }

  /** Record a negative-cache entry for `host`, sweeping expired entries and
   *  bounding the map so it can never grow without limit. */
  private cacheNegative(host: string, refused: boolean): void {
    if (this.negativeCache.size >= MAX_NEGATIVE_CACHE) {
      const now = Date.now()
      for (const [h, entry] of this.negativeCache) {
        if (entry.until <= now)
          this.negativeCache.delete(h)
      }
      // Still full (all entries live)? Drop the oldest-inserted one.
      if (this.negativeCache.size >= MAX_NEGATIVE_CACHE) {
        const oldest = this.negativeCache.keys().next().value
        if (oldest !== undefined)
          this.negativeCache.delete(oldest)
      }
    }
    this.negativeCache.set(host, { until: Date.now() + this.negativeCacheMs, refused })
  }

  /** Try to load an already-present, valid `<host>.{crt,key}` pair from `certsDir`. */
  private async loadFromDisk(host: string): Promise<boolean> {
    const { certPath, keyPath } = this.pathsFor(host)
    let cert: string
    let key: string
    try {
      ;[cert, key] = await Promise.all([
        fsp.readFile(certPath, 'utf8'),
        fsp.readFile(keyPath, 'utf8'),
      ])
    }
    catch {
      return false
    }

    // Validate PEM integrity, key match, leaf (non-CA), host coverage, and expiry
    // when the file looks like an X.509 certificate (also tolerating non-PEM unit-test stubs).
    let win: { notAfter: number, renewAt: number } | null = null
    if (cert.includes('-----BEGIN CERTIFICATE-----')) {
      try {
        const x509 = new X509Certificate(cert)
        if (x509.ca && !x509.checkHost(host))
          return false
        if (!x509.checkPrivateKey(createPrivateKey(key)))
          return false
        if (!x509.checkHost(host))
          return false
        win = parseCertWindow(cert)
        if (!win || Date.now() >= win.renewAt)
          return false
      }
      catch {
        return false
      }
    }
    else if (!cert.trim() || !key.trim()) {
      return false
    }

    const prev = this.certs.get(host)
    const prevExpiry = this.certExpiry.get(host)
    const entry: SniTlsEntry = { serverName: host, cert, key }
    this.certs.set(host, entry)
    if (win !== null)
      this.certExpiry.set(host, win)
    else
      this.certExpiry.delete(host)
    debugLog('on-demand', `adopted existing on-disk cert for ${host}`, this.verbose)
    try {
      await this.onCertAdded?.(this.sniEntries())
      return true
    }
    catch {
      if (prev)
        this.certs.set(host, prev)
      else
        this.certs.delete(host)
      if (prevExpiry !== undefined)
        this.certExpiry.set(host, prevExpiry)
      else
        this.certExpiry.delete(host)
      return false
    }
  }

  private pathsFor(host: string): { certPath: string, keyPath: string } {
    return {
      certPath: path.join(this.certsDir, `${host}.crt`),
      keyPath: path.join(this.certsDir, `${host}.key`),
    }
  }

  private async persist(host: string, certPem: string, keyPem: string): Promise<void> {
    await fsp.mkdir(this.certsDir, { recursive: true }).catch(() => {})
    const { certPath, keyPath } = this.pathsFor(host)
    await Promise.all([
      writeFileAtomic(certPath, certPem, 0o644),
      writeFileAtomic(keyPath, keyPem, 0o600),
    ])
  }

  /** Where the shared ACME account key lives, beside the issued certs. */
  private get accountKeyPath(): string {
    return path.join(this.certsDir, ACCOUNT_KEY_FILE)
  }

  /** Single-flight loader for the persisted ACME account key. */
  private async getAccountKey(): Promise<string | undefined> {
    if (this.accountKeyPem !== undefined)
      return this.accountKeyPem
    if (!this.accountKeyLoadPromise) {
      this.accountKeyLoadPromise = this.loadAccountKey().then((pem) => {
        if (pem)
          this.accountKeyPem = pem
        return pem
      }).finally(() => {
        this.accountKeyLoadPromise = null
      })
    }
    return this.accountKeyLoadPromise
  }

  /**
   * Read the ACME account key written by a previous run (or by `tlsx acme:issue`,
   * which defaults to the same filename in the same directory), so a gateway
   * restart does not start registering fresh accounts again.
   */
  private async loadAccountKey(): Promise<string | undefined> {
    try {
      return await fsp.readFile(this.accountKeyPath, 'utf8')
    }
    catch {
      return undefined
    }
  }

  /** Persist the account key the first time ACME hands us one. */
  private async saveAccountKey(pem: string | undefined): Promise<void> {
    if (!pem || this.accountKeyPem === pem)
      return
    this.accountKeyPem = pem
    await fsp.mkdir(this.certsDir, { recursive: true }).catch(() => {})
    await writeFileAtomic(this.accountKeyPath, pem, 0o600).catch(() => {})
  }
}
