import type { TlsConfig, TlsOption } from '@stacksjs/tlsx'
import type { OriginGuardOptions } from './origin-guard'
import type { RedirectRouteConfig } from './redirect'
import type { TrustedProxiesConfig } from './trusted-proxies'

export interface StartOptions {
  command: string
  cwd?: string
  env?: Record<string, string>
}

export interface PathRewrite {
  /** Path prefix to match, e.g. '/api' */
  from: string
  /** Target backend to route to, e.g. 'localhost:3008' */
  to: string
  /**
   * Strip the matched prefix before forwarding. Default: `false` (preserve path).
   *
   * Matches the behavior of Vite's `server.proxy`, nginx `proxy_pass http://host:port`
   * (no trailing slash), and http-proxy-middleware's default. Most upstreams that own
   * a `/api` namespace expect the prefix to remain on the request URL.
   *
   * Set to `true` only when the upstream registers routes WITHOUT the prefix
   * (e.g., upstream serves `/cart/add` and you want `/api/cart/add` to reach it).
   */
  stripPrefix?: boolean
}

/**
 * How a static-file route maps request paths to files on disk.
 *
 * - `directory` (default): `/about` → `<root>/about/index.html` (SSG dir style).
 * - `flat`: `/about` → `<root>/about.html` (flat-file style).
 */
export type PathRewriteStyle = 'directory' | 'flat'

export interface StaticRouteConfig {
  /** Absolute path to the directory served for this route. */
  dir: string
  /**
   * Single-page-app fallback: serve `index.html` for any path that doesn't
   * resolve to a real file (so client-side routing works). Default: `false`.
   */
  spa?: boolean
  /**
   * Extensionless-URL resolution style for `.html` files. Default: `directory`.
   */
  pathRewriteStyle?: PathRewriteStyle
  /**
   * `Cache-Control` max-age (seconds) for served files. Default: `0`, which
   * sends `no-cache` (browsers keep a copy but revalidate it on every use).
   * Fingerprinted files are answered separately, see {@link immutable}.
   */
  maxAge?: number
  /**
   * Answer files whose name carries a content hash (`app.3b6e38bf.js`,
   * `modules.8f7da24a224231bd.js`) with
   * `Cache-Control: public, max-age=31536000, immutable`, whatever `maxAge`
   * says. HTML never qualifies. Set to `false` when a directory holds files
   * that look hashed but are edited in place. Default: `true`.
   */
  immutable?: boolean
  /**
   * Whether hidden dot-prefixed segments (e.g. `.env`, `.git`) may be served.
   * `.well-known` is always allowed. Default: `'deny'`.
   */
  dotfiles?: 'deny' | 'allow'
}

/**
 * HTTP Basic auth for a single route. When set, rpx challenges every request to
 * the route with `401`/`WWW-Authenticate` until valid credentials are supplied
 * (proxy, static, and WebSocket transports are all gated). Credentials may be
 * given inline, as a `users[]` list, and/or via an Apache `htpasswd` file.
 */
export interface BasicAuthConfig {
  /** Realm shown in the browser's auth prompt. Default: `Restricted`. */
  realm?: string
  /** A single allowed username (paired with {@link password}). */
  username?: string
  /** Password for {@link username}. */
  password?: string
  /** Additional allowed credentials. */
  users?: Array<{ username: string, password: string }>
  /**
   * Path to an Apache `htpasswd` file. Recognized hash schemes: bcrypt
   * (`$2a$`/`$2b$`/`$2y$`), apr1 (`$apr1$`), SHA1 (`{SHA}`), and plaintext.
   */
  htpasswdFile?: string
}

/**
 * One upstream in a load-balanced pool, with an optional relative weight.
 */
export interface UpstreamTarget {
  /** Upstream `host:port`, e.g. `'localhost:3001'` or `'10.0.0.5:3000'`. */
  url: string
  /** Relative weight for weighted strategies. @default 1 */
  weight?: number
}

/**
 * Upstream `host:port` to forward to. Either a single string (backward
 * compatible, degenerate one-item pool) or an array of upstreams — either
 * plain `host:port` strings or {@link UpstreamTarget} objects with a weight —
 * to load-balance across.
 */
export type ProxyFrom = string | Array<string | UpstreamTarget>

/** How {@link selectUpstream} picks the next upstream from a healthy pool. */
export type LoadBalancerStrategy = 'round-robin' | 'weighted-round-robin' | 'least-connections'

/**
 * Health checking for a load-balanced pool. Passive checks (derived from live
 * traffic outcomes) are always on; active checks (periodic out-of-band probes)
 * are opt-in via {@link enabled}.
 */
export interface HealthCheckConfig {
  /** Enable active health checks (periodic probing). @default false (passive only) */
  enabled?: boolean
  /** HTTP path to probe for active checks. @default '/' */
  path?: string
  /** Probe interval ms. @default 10000 */
  interval?: number
  /** Probe timeout ms. @default 2000 */
  timeout?: number
  /** Consecutive successes to mark healthy again. @default 2 */
  healthyThreshold?: number
  /** Consecutive failures to mark unhealthy. @default 3 */
  unhealthyThreshold?: number
}

/** Per-route load-balancing configuration. */
export interface LoadBalancerConfig {
  /** Upstream-selection strategy. @default 'round-robin' */
  strategy?: LoadBalancerStrategy
  /** Health checking behavior for this route's upstream pool. */
  healthCheck?: HealthCheckConfig
}

export interface BaseProxyConfig {
  /**
   * Upstream `host:port` to forward to (e.g. `localhost:5173`). Optional when
   * `static` is set (the route serves files from disk instead of proxying).
   * Provide an array to load-balance across multiple upstreams — see
   * {@link ProxyFrom}.
   */
  from?: ProxyFrom // localhost:5173
  to: string // stacks.localhost
  /**
   * Load-balancing strategy and health-check behavior when {@link from} is an
   * array of more than one upstream. Ignored for a single-upstream `from`.
   */
  loadBalancer?: LoadBalancerConfig
  /**
   * Optional HTTP Basic auth gate for this route. Omit for a public route.
   */
  auth?: BasicAuthConfig
  /**
   * Optional path prefix this route owns under the host `to` (e.g. `'/api'`).
   * Lets multiple routes share one host, each serving a different path —
   * `/api` proxied to an app, `/docs` from a static dir, `/` from another.
   * The longest matching prefix wins; omit (or `'/'`) for the host default.
   */
  path?: string
  start?: StartOptions
  pathRewrites?: PathRewrite[]
  /**
   * Serve a local directory for this route instead of proxying to `from`.
   * Provide an absolute directory path (shorthand) or a {@link StaticRouteConfig}.
   * When set, `from` is optional; exactly one of `from`/`static`/`redirect` must
   * be present.
   */
  static?: string | StaticRouteConfig
  /**
   * Answer this route with an HTTP redirect instead of proxying or serving
   * files — point an alternate/parked domain at its canonical host (e.g.
   * `very-good-adblock.org` → `https://verygoodadblock.org`). The request path +
   * query are appended to the target by default so deep links survive. Provide a
   * target URL string (permanent 301) or a {@link RedirectRouteConfig}. Mutually
   * exclusive with `from`/`static`.
   */
  redirect?: string | RedirectRouteConfig
  /**
   * Stable id used when registering this proxy with the rpx daemon. Derived
   * from `to` if omitted. Must match `/^[a-zA-Z0-9._-]+$/` and be ≤128 chars.
   */
  id?: string
  /**
   * CDN or proxy ranges allowed to name the client in a header, so the upstream
   * sees the visitor instead of the CDN. In a multi-proxy config this overrides
   * the top-level value, and `false` turns it off for one proxy. Default: unset,
   * the socket's peer is the client. See {@link TrustedProxiesConfig}.
   */
  trustedProxies?: TrustedProxiesConfig | false
}

export type BaseProxyOptions = Partial<BaseProxyConfig>

export interface CleanupConfig {
  domains: string[] // default: [], if only specific domain/s should be cleaned up
  hosts: boolean // default: true, if hosts file should be cleaned up
  certs: boolean // default: false, if certificates should be cleaned up
  verbose: boolean // default: false
  vitePluginUsage?: boolean // default: false, if cleanup was initiated by the Vite plugin
}

export type CleanupOptions = Partial<CleanupConfig>

/**
 * A real PEM cert+key pair on disk for one SNI server name.
 */
export interface DomainCert {
  /** Absolute path to the PEM certificate (fullchain). */
  certPath: string
  /** Absolute path to the PEM private key. */
  keyPath: string
}

/**
 * Production TLS using real certs (e.g. Let's Encrypt) served per-domain via
 * SNI on a single listener. Provide either an explicit `domains` map or a
 * `certsDir` convention.
 */
export interface ProductionTlsConfig {
  /**
   * Explicit per-domain cert/key files keyed by SNI server name. Use
   * `*.example.com` for a wildcard server name.
   */
  domains?: Record<string, DomainCert>
  /**
   * Directory of PEM files following the convention `<domain>.crt` /
   * `<domain>.key`. A wildcard pair `_wildcard.<apex>.crt` /
   * `_wildcard.<apex>.key` is registered under server name `*.<apex>`.
   */
  certsDir?: string
  /**
   * Optional allowlist for certificates discovered through {@link certsDir}.
   * Explicit {@link domains} entries are always retained.
   *
   * Shared hosts often keep unrelated mail and retired-site PEMs in the same
   * directory. Restricting discovery to routed server names avoids creating
   * unused OpenSSL SNI contexts for every one of those files.
   */
  certsDirServerNames?: string[]
}

/**
 * On-demand TLS: issue a real (Let's Encrypt, http-01) certificate for an
 * unknown host the first time it's needed, gated by an `ask` callback and/or an
 * `allowedSuffixes` allowlist to prevent abuse.
 *
 * ## Why this is "ask-gated issuance + listener recreate", not at-handshake
 *
 * Bun (verified on 1.3.14 + 1.4.0) has **no working SNICallback** and
 * `server.reload({ tls })` does **not** update certs at runtime. So rpx cannot
 * mint a cert during the TLS handshake the way Caddy's on-demand TLS does.
 * Instead rpx:
 *   1. Sees the first plaintext request for the host on its `:80` listener.
 *   2. Asks `ask(host)` / checks `allowedSuffixes`; if approved, drives the
 *      ACME http-01 flow (serving the challenge from its own `:80`).
 *   3. Writes the PEMs into `certsDir` and rebuilds the `:443` listener with the
 *      augmented SNI cert set (a sub-second `server.stop()` + re-`Bun.serve`).
 * The subsequent HTTPS request then finds the freshly-issued cert.
 *
 * Issuance can also be triggered programmatically via the manager's
 * `ensureCert(host)` (e.g. a tunnel server pre-warming a subdomain's cert on
 * registration) so the cert exists before the first browser hit.
 */
export interface OnDemandTlsConfig {
  /** Master switch. On-demand TLS is opt-in; default `false`. */
  enabled?: boolean
  /**
   * Gate issuance for a given hostname. Return `true` to allow rpx to obtain a
   * cert, `false` to refuse. Combined with {@link allowedSuffixes} (a host is
   * approved if either the suffix allowlist matches OR `ask` returns true). If
   * neither is provided, on-demand issuance refuses every host.
   */
  ask?: (host: string) => boolean | Promise<boolean>
  /**
   * Allowlist of domain suffixes that may be auto-issued without consulting
   * `ask`. A host matches a suffix when it equals it or ends with `.<suffix>`
   * (so `example.com` allows `example.com` and `a.example.com`).
   */
  allowedSuffixes?: string[]
  /** Contact email for the ACME account (recommended by Let's Encrypt). */
  email?: string
  /**
   * Use Let's Encrypt **staging** (untrusted but un-rate-limited) instead of
   * production. Default `false` (real, trusted, rate-limited certs).
   */
  staging?: boolean
  /**
   * Directory where issued PEMs are written (`<host>.crt` / `<host>.key`) and
   * from which existing certs are loaded. Should match the SNI `certsDir` so
   * issued certs survive restarts. Defaults to the daemon's productionCerts
   * `certsDir` when wired through the daemon.
   */
  certsDir?: string
}

/**
 * One backend a site exposes, mapped to a request path. rpx picks a free port,
 * exports it to the dev command via {@link portEnv}, and proxies {@link path}
 * (under the site host) to `localhost:<port>`.
 *
 * A Stacks app, for example, has three: the frontend at `/` (env `PORT`), the
 * API at `/api` (env `PORT_API`), and the docs at `/docs` (env `PORT_DOCS`).
 */
export interface SiteRouteTemplate {
  /**
   * Path prefix this backend owns under the site host (e.g. `'/api'`). Omit (or
   * `'/'`) for the host default that catches everything else.
   */
  path?: string
  /**
   * Env var rpx sets to the chosen port, which the dev command reads to bind
   * (e.g. `'PORT'`, `'PORT_API'`). rpx searches for a free port near
   * {@link defaultPort}, exports it under this name, and routes {@link path} to it.
   */
  portEnv: string
  /** Port to try first before searching for a free one. */
  defaultPort?: number
  /**
   * Strip {@link path} before forwarding (see {@link PathRewrite.stripPrefix}).
   * Defaults to `false` for proxied backends (most apps own their namespace).
   */
  stripPrefix?: boolean
  /**
   * Gate "ready" on this backend's port answering. The site is considered booted
   * once every `readyGate: true` backend accepts a connection — that's when rpx
   * publishes the routes and starts proxying. Defaults to `true` for the host
   * default (`'/'`) backend and `false` for the rest, so a slow docs build never
   * holds the frontend behind the splash.
   */
  readyGate?: boolean
}

/**
 * A lazily-booted project. The first request to {@link to} starts {@link command}
 * in {@link dir}; rpx holds the request behind a "starting…" splash until the
 * site's ready gate passes, then proxies it. After {@link idleTimeoutMs} with no
 * traffic the process is stopped again — so a machine can "have" dozens of sites
 * but only run the ones in active use.
 */
export interface SiteConfig {
  /** Public host (or `*.suffix` wildcard) this site answers, e.g. `'myapp.localhost'`. */
  to: string
  /** Project directory the dev command runs in. `~` is expanded. */
  dir: string
  /** Dev command to spawn (e.g. `'./buddy dev'` or `'bun run dev'`). */
  command: string
  /** Extra env for the command, merged over `process.env` and the injected ports. */
  env?: Record<string, string>
  /**
   * Backends rpx manages for this site (port injection + routing). When omitted,
   * {@link selfRegisters} must be set — rpx then only boots the command and waits
   * for it to register its own route for {@link to}.
   */
  routes?: SiteRouteTemplate[]
  /**
   * The command writes its own rpx registry entries (so rpx should not inject
   * ports or publish routes — only spawn it and reap it on idle). Default `false`.
   */
  selfRegisters?: boolean
  /** Idle period (ms) with no traffic before rpx stops the site. `0` disables. */
  idleTimeoutMs?: number
}

/**
 * On-demand sites: lazily boot a project's dev server the first time its host is
 * visited, then proxy to it (Valet/puma-dev style). Opt-in via {@link enabled}.
 */
export interface OnDemandSitesConfig {
  /** Master switch. Default `false`. */
  enabled?: boolean
  /** Explicit sites, matched (exact host, then wildcard) before convention discovery. */
  sites?: SiteConfig[]
  /**
   * Roots scanned by convention: a request for `<name>.<tld>` resolves to
   * `<root>/<name>` when that directory exists and looks like a dev project.
   * `~` is expanded. Default `['~/Code']`.
   */
  roots?: string[]
  /**
   * Dev TLDs stripped to derive `<name>` from a host. Default `['localhost', 'test']`.
   */
  tlds?: string[]
  /** Default idle timeout (ms) for sites that don't set their own. Default 30 min. */
  idleTimeoutMs?: number
  /** Max ms to wait for a site's ready gate before showing the failure page. Default 120s. */
  startupTimeoutMs?: number
}

/**
 * LAN production mode: serve HTTPS for hosts that public ACME can never
 * certify (`pi-stacks.local`, a private IP) from a Root CA rpx owns.
 *
 * On start rpx loads or creates the CA under {@link dir}, mints ONE leaf whose
 * SANs name every entry of {@link hosts} (dNSName) and {@link ips} (iPAddress),
 * registers it under each host's SNI name AND as the listener's default TLS
 * context, so a connection that sends no SNI at all (an IP-literal URL) still
 * gets it. The leaf is re-minted when its SAN set no longer matches or fewer
 * than {@link renewBeforeDays} remain. Public on-demand ACME and
 * `productionCerts` keep working alongside it; a host may not appear in both
 * `hosts` and `onDemandTls.allowedSuffixes` (that is a config error).
 */
export interface LocalCaConfig {
  /**
   * Directory holding the CA (`rpx-root-ca.crt` / `.key`, key mode 0600) and
   * the minted leaf (`rpx-local-host.crt` / `.key`).
   */
  dir: string
  /** Hostnames the leaf must cover, e.g. `['pi-stacks.local']`. */
  hosts: string[]
  /** IP addresses the leaf must cover as iPAddress SANs, e.g. `['192.168.1.20']`. */
  ips?: string[]
  /**
   * Install the CA into the system trust store on start (tlsx `installCA`),
   * skipped when it is already trusted. Needs root or sudo. Default `false`.
   */
  installTrust?: boolean
  /** Leaf validity in days. Default `825` (the longest Apple platforms accept). */
  validityDays?: number
  /** Re-mint the leaf on start when fewer than this many days remain. Default `30`. */
  renewBeforeDays?: number
}

/**
 * imgx integration: serve on-the-fly image transforms driven by
 * imgix/meema-style query params (`?w=200&h=1200&q=80&format=webp`), powered by
 * the pure-TypeScript `ts-images` pipeline. `true` enables the defaults; an
 * object tunes them. Enabled globally or per proxy; transformed variants are
 * cached in memory keyed by the upstream bytes, so an unchanged image is never
 * re-encoded twice.
 */
export interface ImgxOptions {
  /** Encode quality used when the request has no `q` param. @default 80 */
  quality?: number
  /** Upper clamp for the requested output width. @default 8192 */
  maxWidth?: number
  /** Upper clamp for the requested output height. @default 8192 */
  maxHeight?: number
  /**
   * Responses larger than this many bytes pass through untransformed (they
   * keep streaming; nothing is buffered past the cap). @default 33554432 (32 MiB)
   */
  maxInputBytes?: number
  /** Cache transformed variants in memory. @default true */
  cache?: boolean
  /** Total byte budget for the transform cache. @default 67108864 (64 MiB) */
  cacheMaxBytes?: number
  /** Max entries in the transform cache. @default 500 */
  cacheMaxEntries?: number
}

export interface SharedProxyConfig {
  /**
   * `true` mints and trusts a local dev certificate, a {@link TlsOption} points
   * at your own PEMs, and `false` serves plain HTTP only: in shared / gateway /
   * daemon mode rpx then binds nothing but {@link httpPort} (no `:443`, no
   * HTTP to HTTPS redirect), even when `productionCerts` or `localCa` are set.
   */
  https: boolean | TlsOption
  cleanup: boolean | CleanupOptions
  vitePluginUsage: boolean
  verbose: boolean
  _cachedSSLConfig?: SSLConfig | null
  start?: StartOptions
  cleanUrls: boolean
  changeOrigin?: boolean // default: false - changes the origin of the host header to the target URL
  /**
   * Transform image responses on the fly from imgix/meema-style query params
   * (`?w=200&h=1200&q=80`) via the imgx (ts-images) pipeline — see {@link ImgxOptions}.
   * Default: `false`. Overridable per proxy in multi-proxy configs.
   */
  imgx?: boolean | ImgxOptions
  /**
   * Per-route request body malware scanning via `@zig-utils/anti-virus` or a
   * `zavd` socket. Default: `false`. Overridable per proxy in multi-proxy configs.
   */
  scan?: boolean | import('./scan').ScanOptions
  regenerateUntrustedCerts?: boolean // If true, will regenerate and re-trust certs that exist but are not trusted by the system.
  /**
   * Route every proxy through a single shared listener instead of binding a
   * separate port per proxy. All traffic arrives on one port (the configured
   * {@link httpsPort} when HTTPS is enabled, otherwise {@link httpPort}) and is
   * routed to the correct upstream by the request `Host` header (and path).
   *
   * Without this, rpx binds one `:443` (or `:80`) listener per proxy, falling
   * back to `:8443`, `:8444`, … when the port is taken — so each domain ends up
   * on a different port. Single-port mode collapses them onto one.
   *
   * Note: when HTTPS is enabled and more than one proxy is configured, rpx
   * already shares a single `:443` listener; `singlePortMode` additionally
   * enables the shared listener for the HTTP-only and single-proxy cases, and
   * makes the listening port configurable. Default: `false`.
   */
  singlePortMode?: boolean
  /**
   * Port for the shared HTTP listener (single-port HTTP mode) and the
   * HTTP→HTTPS redirect server. Default: `80`.
   */
  httpPort?: number
  /**
   * Port for the shared HTTPS listener. Default: `443`.
   */
  httpsPort?: number
  /**
   * Directory the `:80` redirect server serves ACME http-01 challenge tokens
   * from (under `<webroot>/.well-known/acme-challenge/`) before redirecting
   * everything else to HTTPS. Set this on a real gateway so certs can be
   * issued/renewed via http-01 without taking the gateway down to free `:80`
   * (e.g. a `tlsx acme:renew --webroot <dir>` cron). Omit to disable (every
   * `:80` request is redirected). Only an exact challenge path is served.
   */
  acmeChallengeWebroot?: string
  /**
   * Route this proxy through the long-running rpx daemon instead of binding
   * its own :443. Lets multiple `rpx start` invocations coexist on shared
   * `:443` (Valet-style). Default: `false` for backward compatibility.
   */
  viaDaemon?: boolean
  /**
   * Master switch for all `/etc/hosts` reads/writes. Set to `false` on a real
   * server with real DNS so rpx never touches `/etc/hosts`. When omitted, the
   * legacy behavior applies (driven by `cleanup.hosts`). `cleanup: { hosts:
   * false }` also disables hosts management.
   */
  hostsManagement?: boolean
  /**
   * Production per-domain SNI certs (Let's Encrypt PEMs already on disk). When
   * provided, the listener serves a different real cert per SNI server name
   * instead of the dev self-signed shared cert.
   */
  productionCerts?: ProductionTlsConfig
  /**
   * On-demand TLS: lazily issue a real cert for an unknown (but approved) host
   * the first time it's needed. Opt-in — see {@link OnDemandTlsConfig}.
   */
  onDemandTls?: OnDemandTlsConfig
  /**
   * LAN production mode: a local Root CA under `dir` signs one leaf for the
   * given `hosts` / `ips`, served per SNI name and as the default TLS context.
   * See {@link LocalCaConfig}.
   */
  localCa?: LocalCaConfig
  /**
   * Memory guard: the most TLS contexts (SNI entries) the shared listener keeps
   * alive. Every entry costs OpenSSL a parsed cert + key for the lifetime of
   * the listener, so a certs directory with hundreds of PEMs on a 4 GB box is
   * a real cost. When the assembled set exceeds this, the first N entries are
   * kept and one warning names the dropped hosts. Default `256`.
   */
  maxTlsContexts?: number
  /**
   * On-demand sites: lazily boot a project's dev server the first time its host
   * is visited and proxy to it (Valet/puma-dev style). Read by the daemon when
   * started with `--on-demand`. Opt-in — see {@link OnDemandSitesConfig}.
   */
  onDemand?: OnDemandSitesConfig
  /**
   * Origin lockdown for "CDN in front of rpx" setups. When set, the shared
   * HTTPS handler rejects requests to the listed hosts that lack the CDN's
   * shared-secret header — so the publicly-resolvable origin can't be used to
   * bypass the CDN. See {@link createOriginGuard}.
   */
  originGuard?: OriginGuardOptions
  /** Default for every proxy; see {@link BaseProxyConfig.trustedProxies}. */
  trustedProxies?: TrustedProxiesConfig | false
}

export type SharedProxyOptions = Partial<SharedProxyConfig>

export interface SingleProxyConfig extends BaseProxyConfig, SharedProxyConfig {}

export interface MultiProxyConfig extends SharedProxyConfig {
  proxies: Array<BaseProxyConfig & {
    cleanUrls?: boolean
    changeOrigin?: boolean
    hostsManagement?: boolean
    pathRewrites?: PathRewrite[]
    imgx?: boolean | ImgxOptions
    scan?: boolean | import('./scan').ScanOptions
  }>
}

export type ProxyConfig = SingleProxyConfig
export type ProxyConfigs = SingleProxyConfig | MultiProxyConfig

export type BaseProxyOption = Partial<BaseProxyConfig>
export type ProxyOption = Partial<SingleProxyConfig>
export type ProxyOptions = Partial<SingleProxyConfig> | Partial<MultiProxyConfig>

/**
 * Internal shape used by `startProxies` after merging the built-in defaults with
 * the caller's single- or multi-proxy options. Every field is optional, and the
 * `proxies` array elements tolerate the per-proxy `cleanUrls`/`changeOrigin`
 * overrides the runtime reads — so the merged object can be accessed across both
 * single and multi shapes without falling back to `any`.
 */
export type ResolvedProxyOptions = Partial<SingleProxyConfig> & {
  proxies?: Array<BaseProxyConfig & { cleanUrls?: boolean, changeOrigin?: boolean, pathRewrites?: PathRewrite[], imgx?: boolean | ImgxOptions, scan?: boolean | import('./scan').ScanOptions }>
}

export interface SSLConfig {
  key: string
  cert: string
  ca?: string | string[]
}

export interface ProxySetupOptions extends Omit<ProxyOption, 'from'> {
  fromPort: number
  sourceUrl: Pick<URL, 'hostname' | 'host'>
  ssl: SSLConfig | null
  /** Primary upstream `host:port`, resolved from {@link originalFrom} for display/logging and the legacy single-upstream path. */
  from: string
  /** The original (possibly multi-upstream) `from` as configured, for load-balancer pool construction. Falls back to {@link from} when unset. */
  originalFrom?: ProxyFrom
  to: string
  portManager?: PortManager
}

export interface PortManager {
  usedPorts: Set<number>
  getNextAvailablePort: (startPort: number, verifyClaim?: boolean, hostnameOverride?: string) => Promise<number>
  releasePort?: (port: number) => void
  clear?: () => void
}

export type { TlsConfig, TlsOption }
