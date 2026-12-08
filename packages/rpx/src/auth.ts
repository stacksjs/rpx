/**
 * HTTP Basic authentication for proxy/static routes.
 *
 * A route may declare `auth` (see {@link import('./types').BasicAuthConfig}); the
 * shared request handler then gates every transport (proxy, static, WebSocket)
 * for that route behind a `401`/`WWW-Authenticate` challenge until valid
 * credentials are supplied. This is how rpx serves password-protected sites — the
 * ts-cloud management dashboard, staging environments, internal tools — without
 * an extra auth proxy in front of it.
 *
 * Credentials come from inline `username`/`password`, an inline `users[]` list,
 * and/or an Apache-style `htpasswd` file (bcrypt, apr1, SHA1, or plaintext lines).
 * All comparisons are constant-time to avoid leaking credentials via timing.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { BasicAuthConfig } from './types'
import { log } from './logger'

/** A resolved, ready-to-enforce auth policy for one route. */
export interface ResolvedAuth {
  /** Realm string shown in the browser's auth prompt. */
  realm: string
  /** Constant-time credential check (synchronous). */
  verify: (username: string, password: string) => boolean
  /**
   * Async constant-time credential check that offloads bcrypt verification to
   * Bun's worker thread pool so expensive hashes never block the event loop.
   */
  verifyAsync?: (username: string, password: string) => Promise<boolean>
}

/**
 * Strict ACME http-01 challenge path matcher: single base64url token segment
 * with no slashes, dots, or percent-encoding so traversal payloads like
 * `/.well-known/acme-challenge/..%2f..%2fsecret` can never bypass auth.
 */
const ACME_CHALLENGE_PATH_RE = /^\/\.well-known\/acme-challenge\/[A-Za-z0-9_-]{1,256}$/

/** Cap base64 Authorization payload to prevent synchronous apr1/bcrypt CPU DoS. */
const MAX_AUTH_ENCODED_LEN = 4096

/** Process-scoped random key for fixed-length constant-time HMAC equality. */
const HMAC_KEY = randomBytes(32)

/** Constant-time string compare using fixed-length HMAC digests (no length leak). */
function safeEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', HMAC_KEY).update(a, 'utf8').digest()
  const hb = createHmac('sha256', HMAC_KEY).update(b, 'utf8').digest()
  return timingSafeEqual(ha, hb)
}

/**
 * Apache apr1 (`$apr1$`) MD5-based crypt — the format `openssl passwd -apr1` and
 * `htpasswd` (without `-B`) emit. Faithful port of the reference algorithm.
 */
function apr1Crypt(password: string, salt: string): string {
  const md5 = (buf: Buffer): Buffer => createHash('md5').update(buf).digest()
  const pw = Buffer.from(password, 'utf8')
  const saltBuf = Buffer.from(salt, 'utf8')

  const result = md5(Buffer.concat([pw, saltBuf, pw]))

  const ctx: Buffer[] = [pw, Buffer.from('$apr1$', 'utf8'), saltBuf]
  for (let i = pw.length; i > 0; i -= 16)
    ctx.push(result.subarray(0, Math.min(i, 16)))
  for (let i = pw.length; i > 0; i >>= 1)
    ctx.push(i & 1 ? Buffer.from([0]) : pw.subarray(0, 1))
  let final = md5(Buffer.concat(ctx))

  for (let i = 0; i < 1000; i++) {
    const round: Buffer[] = []
    round.push(i & 1 ? pw : final.subarray(0, 16))
    if (i % 3)
      round.push(saltBuf)
    if (i % 7)
      round.push(pw)
    round.push(i & 1 ? final.subarray(0, 16) : pw)
    final = md5(Buffer.concat(round))
  }

  // Custom base64 ("./0-9A-Za-z") with the apr1 byte interleaving.
  const itoa64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
  const to64 = (value: number, count: number): string => {
    let out = ''
    let v = value
    for (let i = 0; i < count; i++) {
      out += itoa64[v & 0x3F]
      v >>= 6
    }
    return out
  }
  const p = final
  let encoded = ''
  encoded += to64((p[0] << 16) | (p[6] << 8) | p[12], 4)
  encoded += to64((p[1] << 16) | (p[7] << 8) | p[13], 4)
  encoded += to64((p[2] << 16) | (p[8] << 8) | p[14], 4)
  encoded += to64((p[3] << 16) | (p[9] << 8) | p[15], 4)
  encoded += to64((p[4] << 16) | (p[10] << 8) | p[5], 4)
  encoded += to64(p[11], 2)
  return `$apr1$${salt}$${encoded}`
}

function isBcryptHash(hash: string): boolean {
  return /^\$2[aby]?\$/.test(hash)
}

/** Verify a plaintext password against a single htpasswd hash field (sync). */
function verifyHtpasswdHash(password: string, hash: string): boolean {
  // bcrypt ($2a/$2b/$2y) — htpasswd -B / modern default.
  if (isBcryptHash(hash)) {
    try {
      return Bun.password.verifySync(password, hash)
    }
    catch {
      return false
    }
  }
  // Apache apr1 MD5.
  if (hash.startsWith('$apr1$')) {
    const parts = hash.split('$') // ['', 'apr1', salt, digest]
    if (parts.length !== 4 || !parts[2] || parts[2].length > 8 || !parts[3])
      return false
    return safeEqual(apr1Crypt(password, parts[2]), hash)
  }
  // SHA1: {SHA}base64(sha1(password)).
  if (hash.startsWith('{SHA}')) {
    const digest = createHash('sha1').update(password, 'utf8').digest('base64')
    return safeEqual(`{SHA}${digest}`, hash)
  }
  // Reject unrecognized crypt/scheme hashes (e.g. $6$, $argon2id$, {SSHA})
  // instead of falling through to a literal plaintext comparison.
  if (hash.startsWith('$') || /^\{[A-Za-z0-9_-]+\}/.test(hash))
    return false
  // Plaintext htpasswd entry (no recognizable hash prefix).
  return safeEqual(password, hash)
}

/** Async variant that offloads bcrypt verification off the main event loop. */
async function verifyHtpasswdHashAsync(password: string, hash: string): Promise<boolean> {
  if (isBcryptHash(hash)) {
    try {
      return await Bun.password.verify(password, hash)
    }
    catch {
      return false
    }
  }
  return verifyHtpasswdHash(password, hash)
}

/** Parse an htpasswd file body into a `user → hash` map (last entry wins). */
export function parseHtpasswd(body: string): Map<string, string> {
  const entries = new Map<string, string>()
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#'))
      continue
    const idx = line.indexOf(':')
    if (idx <= 0)
      continue
    entries.set(line.slice(0, idx), line.slice(idx + 1))
  }
  return entries
}

/**
 * Resolve a {@link BasicAuthConfig} into an enforceable policy, or `undefined`
 * when no usable credentials are configured (treated as "no auth"). The htpasswd
 * file, when given, is read once here so request handling stays allocation-free.
 */
export function resolveAuth(cfg?: BasicAuthConfig): ResolvedAuth | undefined {
  if (!cfg)
    return undefined

  const realm = (cfg.realm ?? '').trim() || 'Restricted'
  const inline: Array<{ username: string, password: string }> = []
  if (cfg.username)
    inline.push({ username: cfg.username, password: cfg.password ?? '' })
  for (const user of cfg.users ?? []) {
    if (user?.username)
      inline.push({ username: user.username, password: user.password ?? '' })
  }

  let htpasswd: Map<string, string> | undefined
  let htpasswdConfigured = false
  if (cfg.htpasswdFile) {
    htpasswdConfigured = true
    try {
      htpasswd = parseHtpasswd(readFileSync(cfg.htpasswdFile, 'utf8'))
    }
    catch (err) {
      log.error(`Failed to read htpasswd file ${cfg.htpasswdFile}:`, err)
      htpasswd = undefined
    }
  }

  if (inline.length === 0 && (!htpasswd || htpasswd.size === 0)) {
    // Fail closed when an htpasswd file was explicitly configured but could
    // not be loaded or contained no entries — never silently expose the route.
    if (htpasswdConfigured) {
      log.error(`Auth configured with htpasswdFile "${cfg.htpasswdFile}" yielded no usable entries; failing closed`)
      return { realm, verify: () => false, verifyAsync: async () => false }
    }
    return undefined
  }

  // Pick a representative dummy hash from the htpasswd table so unknown
  // usernames spend comparable verification time (preventing user enumeration).
  let dummyHash: string | undefined
  if (htpasswd) {
    for (const h of htpasswd.values()) {
      if (/^\$2[aby]?\$/.test(h)) {
        dummyHash = h
        break
      }
      if (!dummyHash || h.startsWith('$apr1$'))
        dummyHash = h
    }
  }

  const needsEqualize = (hash: string): boolean => {
    if (!dummyHash)
      return false
    if (isBcryptHash(dummyHash) && !isBcryptHash(hash))
      return true
    if (dummyHash.startsWith('$apr1$') && !isBcryptHash(hash) && !hash.startsWith('$apr1$'))
      return true
    return false
  }

  const verify = (username: string, password: string): boolean => {
    let ok = false
    // Check every inline credential without short-circuiting (constant work).
    for (const cred of inline) {
      const userOk = safeEqual(username, cred.username)
      const passOk = safeEqual(password, cred.password)
      if (userOk && passOk)
        ok = true
    }
    if (htpasswd) {
      const hash = htpasswd.get(username)
      if (hash) {
        if (verifyHtpasswdHash(password, hash))
          ok = true
        else if (!ok && dummyHash && needsEqualize(hash))
          verifyHtpasswdHash(password, dummyHash)
      }
      else if (dummyHash) {
        verifyHtpasswdHash(password, dummyHash)
      }
    }
    return ok
  }

  const verifyAsync = async (username: string, password: string): Promise<boolean> => {
    let ok = false
    for (const cred of inline) {
      const userOk = safeEqual(username, cred.username)
      const passOk = safeEqual(password, cred.password)
      if (userOk && passOk)
        ok = true
    }
    if (htpasswd) {
      const hash = htpasswd.get(username)
      if (hash) {
        if (await verifyHtpasswdHashAsync(password, hash))
          ok = true
        else if (!ok && dummyHash && needsEqualize(hash))
          await verifyHtpasswdHashAsync(password, dummyHash)
      }
      else if (dummyHash) {
        await verifyHtpasswdHashAsync(password, dummyHash)
      }
    }
    return ok
  }

  return { realm, verify, verifyAsync }
}

function parseBasicCredentials(req: Request): { username: string, password: string } | null {
  const header = req.headers.get('authorization') ?? ''
  const sep = header.indexOf(' ')
  const scheme = sep === -1 ? header : header.slice(0, sep)
  const encoded = sep === -1 ? '' : header.slice(sep + 1).trim()

  if (scheme.toLowerCase() !== 'basic' || !encoded || encoded.length > MAX_AUTH_ENCODED_LEN)
    return null

  let decoded = ''
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8')
  }
  catch {
    return null
  }
  const idx = decoded.indexOf(':')
  if (idx < 0)
    return null
  return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) }
}

function unauthorizedChallenge(rawRealm: string): Response {
  // Keep only printable ASCII excluding `"` and `\` so non-Latin1 characters
  // or CTLs cannot throw TypeError or break out of WWW-Authenticate.
  const realm = rawRealm.replace(/[^\x20-\x7E]|["\\]/g, '') || 'Restricted'
  return new Response('401 Unauthorized', {
    status: 401,
    headers: {
      'www-authenticate': `Basic realm="${realm}", charset="UTF-8"`,
      'content-type': 'text/plain; charset=utf-8',
    },
  })
}

/**
 * Enforce a route's Basic auth policy against a request. Returns `undefined`
 * when the request is authorized (handling continues) or a `401` challenge
 * `Response` when it is not. ACME http-01 challenge GET/HEAD requests for a
 * single base64url token are exempt so on-demand TLS issuance still works.
 */
export function enforceBasicAuth(req: Request, pathname: string, auth: ResolvedAuth): Response | undefined {
  if ((req.method === 'GET' || req.method === 'HEAD') && ACME_CHALLENGE_PATH_RE.test(pathname))
    return undefined

  const creds = parseBasicCredentials(req)
  if (creds && auth.verify(creds.username, creds.password))
    return undefined

  return unauthorizedChallenge(auth.realm)
}

/**
 * Async variant of {@link enforceBasicAuth} that offloads bcrypt verification
 * off the main event loop. Preferred in async request handlers.
 */
export async function enforceBasicAuthAsync(req: Request, pathname: string, auth: ResolvedAuth): Promise<Response | undefined> {
  if ((req.method === 'GET' || req.method === 'HEAD') && ACME_CHALLENGE_PATH_RE.test(pathname))
    return undefined

  const creds = parseBasicCredentials(req)
  if (creds) {
    const ok = auth.verifyAsync
      ? await auth.verifyAsync(creds.username, creds.password)
      : auth.verify(creds.username, creds.password)
    if (ok)
      return undefined
  }

  return unauthorizedChallenge(auth.realm)
}
