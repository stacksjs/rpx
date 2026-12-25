import type { MultiProxyConfig, PathRewrite, ProxyConfigs, ProxyOption, ProxyOptions, SingleProxyConfig } from './types'
import { execFileSync, execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { Logger } from '@stacksjs/clarity'
import { canonicalizeRoutePath, forwardablePath, normalizePathPrefix } from './host-routes'

const logger = new Logger('rpx', {
  showTags: false,
})

/**
 * Get sudo password from environment variable if set
 */
export function getSudoPassword(): string | undefined {
  return process.env.SUDO_PASSWORD
}

/** True when the process can write system paths without `sudo` (e.g. rpx daemon started via sudo). */
export function isProcessElevated(): boolean {
  if (process.platform === 'win32')
    return false
  try {
    return typeof process.getuid === 'function' && process.getuid() === 0
  }
  catch {
    return false
  }
}

export interface SystemAuthorizationOptions {
  /** Prompt through sudo when cached credentials are unavailable. */
  interactive?: boolean
  /** Command runner override used by embedders and tests. */
  exec?: typeof execSync
}

/**
 * Ensure rpx may perform its privileged setup work without hiding a prompt in
 * daemon startup. Normal dev-server probes are non-interactive and return
 * false immediately. Explicit setup commands opt into one visible `sudo -v`
 * prompt, which also seeds sudo's credential cache for the daemon launch.
 */
export function authorizeSystemAccess(options: SystemAuthorizationOptions = {}): boolean {
  if (process.platform === 'win32')
    return true
  if (isProcessElevated() || !!getSudoPassword())
    return true

  const run = options.exec ?? execSync
  try {
    run('sudo -n true', { stdio: 'ignore' })
    return true
  }
  catch {
    if (!options.interactive)
      return false
  }

  try {
    run('sudo -v', { stdio: 'inherit' })
    return true
  }
  catch {
    return false
  }
}

function isSudoAuthError(err: unknown): boolean {
  const stderr = typeof err === 'object' && err !== null && 'stderr' in err
    ? String((err as { stderr?: unknown }).stderr ?? '')
    : ''
  const msg = err instanceof Error ? err.message : String(err)
  const combined = `${stderr}\n${msg}`.toLowerCase()
  return combined.includes('a password is required')
    || combined.includes('a terminal is required')
    || combined.includes('no tty present')
    || combined.includes('askpass')
    || combined.includes('incorrect password')
}

/**
 * Atomically write a UTF-8 file by writing to a sibling temp file, applying
 * permissions, and renaming. Always unlinks the temp file on failure so
 * private keys or partial configs are never leaked on disk.
 */
export async function writeFileAtomic(filePath: string, content: string, mode?: number): Promise<void> {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`
  try {
    await fs.writeFile(tmpPath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8')
    if (mode !== undefined)
      await fs.chmod(tmpPath, mode).catch(() => {})
    await fs.rename(tmpPath, filePath)
  }
  catch (err) {
    await fs.unlink(tmpPath).catch(() => {})
    throw err
  }
}

/**
 * Execute an executable directly with sudo (no shell interpolation).
 *
 * SECURITY: Never concatenate `SUDO_PASSWORD` with command `input` on stdin.
 * When sudo credentials are already cached (or NOPASSWD is set), `sudo -S`
 * does not consume a password line and forwards the raw password directly to
 * the target command (e.g. writing plaintext passwords into `/etc/hosts` or
 * `/etc/resolver/*`). Instead we try `sudo -n` first; if auth is required and
 * `SUDO_PASSWORD` is set, we validate credentials separately via `sudo -S -v`
 * (no command stdin) and then re-run `sudo -n` with `input` alone.
 */
export function execSudoFileSync(file: string, args: string[], input?: string): string {
  if (isProcessElevated()) {
    return execFileSync(file, args, {
      encoding: 'utf-8',
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  }

  try {
    return execFileSync('sudo', ['-n', '--', file, ...args], {
      encoding: 'utf-8',
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  }
  catch (err) {
    if (!isSudoAuthError(err))
      throw err

    const sudoPassword = getSudoPassword()
    if (!sudoPassword)
      throw new Error('sudo required but no cached credentials (set SUDO_PASSWORD in .env or run sudo -v)')

    // Authenticate sudo credentials separately with NO command stdin payload.
    execFileSync('sudo', ['-S', '-p', '', '-v'], {
      encoding: 'utf-8',
      input: `${sudoPassword}\n`,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    try {
      return execFileSync('sudo', ['-n', '--', file, ...args], {
        encoding: 'utf-8',
        input,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    }
    catch (retryErr) {
      // Only when no command stdin is passed (e.g. timestamp_timeout=0), allow
      // direct `sudo -S` with password-only stdin. Never mix password + input.
      if (input === undefined && isSudoAuthError(retryErr)) {
        return execFileSync('sudo', ['-S', '-p', '', '--', file, ...args], {
          encoding: 'utf-8',
          input: `${sudoPassword}\n`,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      }
      throw retryErr
    }
  }
}

/**
 * Execute a shell command with sudo, feeding SUDO_PASSWORD over stdin when
 * available (never interpolating it into shell argv).
 */
export function execSudoSync(command: string): string {
  if (isProcessElevated()) {
    return execFileSync('sh', ['-c', command], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] })
  }
  return execSudoFileSync('sh', ['-c', command])
}

export function debugLog(category: string, message: string, verbose?: boolean): void {
  if (verbose)
    logger.debug(`[rpx:${category}] ${message}`)
}

/**
 * Whether the proxy's listeners should set `reusePort`. Off by default: rpx is a
 * single-instance local-dev proxy, and one instance gains nothing from
 * `SO_REUSEPORT` while losing the helpful "port 443 already in use" guard.
 *
 * Opt in with `RPX_REUSE_PORT=1` when running **multiple** rpx instances behind a
 * process manager (systemd/pm2/k8s) on **Linux**, where the kernel load-balances
 * accepted connections across them for multi-core scaling. It is a no-op on
 * macOS/BSD, whose `SO_REUSEPORT` does not load-balance across processes — so
 * rpx never spawns a worker cluster itself; scaling is left to the OS + your
 * supervisor, which is where it belongs for a dev proxy.
 */
export function shouldReusePort(): boolean {
  const v = process.env.RPX_REUSE_PORT
  return v === '1' || v === 'true'
}

/**
 * Whether TLS listeners should also offer HTTP/2. Off by default while Bun
 * marks `Bun.serve({ http2 })` experimental. With it on, a browser that offers
 * "h2" over ALPN gets one multiplexed connection per origin instead of six
 * queued HTTP/1.1 sockets, and every other client (curl --http1.1, a
 * WebSocket upgrade, an old proxy) keeps HTTP/1.1 on the same port. Opt in
 * with `RPX_HTTP2=1`; plain-HTTP listeners never change.
 */
export function shouldServeHttp2(): boolean {
  const v = process.env.RPX_HTTP2
  return v === '1' || v === 'true'
}

/**
 * The `Bun.serve` options that turn HTTP/2 on for a listener, or none. Only a
 * TLS listener qualifies: without TLS, Bun would answer HTTP/2 "prior
 * knowledge" connections, which no browser opens.
 */
export function http2ServeOptions(tls: unknown): { http2?: true } {
  return tls && shouldServeHttp2() ? { http2: true } : {}
}

/**
 * How long, in seconds, a proxied request may go without a byte before the
 * listener closes it. Bun's own default is 10, which for a reverse proxy is
 * the time an upstream gets to *answer*: a sync, an import or a report that
 * took longer reached the browser as a dropped connection (Safari's "Load
 * failed") while the app behind it carried on. 120 by default, matching the
 * Stacks API server; `RPX_IDLE_TIMEOUT` overrides it, 0 disables it, and Bun
 * caps it at 255.
 */
export function proxyIdleTimeout(): number {
  const raw = process.env.RPX_IDLE_TIMEOUT
  const value = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw)
  if (!Number.isFinite(value) || value < 0)
    return 120
  return Math.min(255, Math.floor(value))
}

/**
 * A bounded transport ceiling for streamed uploads, including multipart framing.
 * Applications enforce their own file limits. Bun's 128 MiB default otherwise
 * rejects valid larger files before they reach the upstream application.
 * Operators may set RPX_MAX_REQUEST_BODY_SIZE to a positive safe integer of bytes.
 */
export function proxyMaxRequestBodySize(): number {
  const raw = process.env.RPX_MAX_REQUEST_BODY_SIZE
  if (raw === undefined || raw.trim() === '')
    return 512 * 1024 * 1024
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError('RPX_MAX_REQUEST_BODY_SIZE must be a positive safe integer of bytes')
  return value
}

const REDACTED = '[redacted]'
const SENSITIVE_KEYS = new Set([
  'certificate',
  'privatekey',
  'key',
  'cert',
  'ca',
  'rootca',
  'password',
  'passphrase',
  'sudo_password',
  'authorization',
  'cookie',
  'set-cookie',
  'apikey',
  'api_key',
])
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 -]+-----[\s\S]*?-----END [A-Z0-9 -]+-----/
const HTTP_SCHEME_RE = /^https?:\/\//i

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase()
  return SENSITIVE_KEYS.has(normalized)
    || normalized.endsWith('password')
    || normalized.endsWith('passphrase')
    || normalized.includes('secret')
    || normalized.includes('token')
}

export function redactSensitive(value: unknown, seen: WeakSet<object> = new WeakSet<object>()): unknown {
  if (typeof value === 'string')
    return PEM_BLOCK_RE.test(value) ? REDACTED : value

  if (!value || typeof value !== 'object')
    return value

  if (value instanceof Date)
    return value.toISOString()

  if (value instanceof Error) {
    return {
      name: value.name,
      message: PEM_BLOCK_RE.test(value.message) ? REDACTED : value.message,
    }
  }

  if (seen.has(value))
    return '[circular]'
  seen.add(value)

  if (Array.isArray(value))
    return value.map(item => redactSensitive(item, seen))

  const output: Record<string, unknown> = {}
  for (const [key, nested] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      output[key] = REDACTED
      continue
    }

    output[key] = redactSensitive(nested, seen)
  }

  return output
}

export function safeStringify(value: unknown, space?: number): string {
  return JSON.stringify(redactSensitive(value), null, space)
}

/**
 * Extracts hostnames from proxy configuration
 */
export function extractHostname(options: ProxyOption | ProxyOptions): string[] {
  if (isMultiProxyOptions(options)) {
    return options.proxies.map((proxy) => {
      const domain = proxy.to || 'stacks.localhost'
      return HTTP_SCHEME_RE.test(domain) ? new URL(domain).hostname : domain
    })
  }

  if (isSingleProxyOptions(options)) {
    const domain = options.to || 'stacks.localhost'
    return [HTTP_SCHEME_RE.test(domain) ? new URL(domain).hostname : domain]
  }

  return ['stacks.localhost']
}

interface RootCA {
  certificate: string
  privateKey: string
}

export function isValidRootCA(value: unknown): value is RootCA {
  return (
    typeof value === 'object'
    && value !== null
    && 'certificate' in value
    && 'privateKey' in value
    && typeof (value as RootCA).certificate === 'string'
    && typeof (value as RootCA).privateKey === 'string'
  )
}

export function getPrimaryDomain(options?: ProxyOption | ProxyOptions): string {
  if (!options)
    return 'stacks.localhost'

  if (isMultiProxyOptions(options) && options.proxies.length > 0)
    return options.proxies[0].to || 'stacks.localhost'

  if (isSingleProxyOptions(options))
    return options.to || 'stacks.localhost'

  return 'stacks.localhost'
}

/**
 * Type guard for multi-proxy configuration
 */
export function isMultiProxyConfig(options: ProxyConfigs | ProxyOptions): options is MultiProxyConfig {
  return !!(options && 'proxies' in options && Array.isArray((options as MultiProxyConfig).proxies))
}

/**
 * Type guard to check if options are for multi-proxy configuration
 */
export function isMultiProxyOptions(options: ProxyOption | ProxyOptions): options is MultiProxyConfig {
  return 'proxies' in options && Array.isArray((options as MultiProxyConfig).proxies)
}

/**
 * Type guard to check if options are for single-proxy configuration
 */
export function isSingleProxyOptions(options: ProxyOption | ProxyOptions): options is SingleProxyConfig {
  return 'to' in options && typeof (options as SingleProxyConfig).to === 'string'
}

export function isSingleProxyConfig(options: ProxyConfigs | ProxyOptions): options is SingleProxyConfig {
  return !!(options && 'to' in options && !('proxies' in options))
}

/**
 * Resolve a path against a list of `pathRewrites`.
 *
 * Returns `null` if no rewrite matches; otherwise returns `{ targetHost, targetPath }`
 * with the prefix preserved by default (or stripped when `stripPrefix === true`).
 *
 * Matching rule: rewrite matches if `pathname` is exactly `from` OR starts with
 * `from + '/'`. So `/api` matches `/api`, `/api/`, `/api/cart` — but not `/apidocs`.
 */
export function resolvePathRewrite(
  pathname: string,
  rewrites: PathRewrite[] | undefined,
): { targetHost: string, targetPath: string } | null {
  if (!rewrites || rewrites.length === 0)
    return null

  const canonical = canonicalizeRoutePath(pathname)
  for (const rewrite of rewrites) {
    const from = normalizePathPrefix(rewrite.from)
    const matched = from === '/'
      ? true
      : (canonical === from || canonical.startsWith(`${from}/`))
    if (matched) {
      const targetHost = HTTP_SCHEME_RE.test(rewrite.to) ? new URL(rewrite.to).host : rewrite.to
      const targetPath = rewrite.stripPrefix === true && from !== '/'
        ? forwardablePath(pathname, from)
        : forwardablePath(pathname)
      return { targetHost, targetPath }
    }
  }

  return null
}

/**
 * Safely delete a file if it exists
 */
export async function safeDeleteFile(filePath: string, verbose?: boolean): Promise<void> {
  try {
    // Try to delete the file directly without checking existence first
    await fs.unlink(filePath)
    debugLog('certificates', `Successfully deleted: ${filePath}`, verbose)
  }
  catch (err) {
    // Ignore errors where file doesn't exist
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLog('certificates', `Warning: Could not delete ${filePath}: ${err}`, verbose)
    }
  }
}
