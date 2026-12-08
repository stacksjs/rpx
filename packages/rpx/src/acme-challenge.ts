/**
 * ACME http-01 challenge serving for the gateway's `:80` listener.
 *
 * A production gateway holds `:80` (it redirects to HTTPS), so an ACME client
 * can't bind `:80` itself to answer a Let's Encrypt http-01 challenge without
 * taking the gateway down. Instead the client (e.g. `tlsx acme:renew --webroot`)
 * drops the challenge token into the webroot and the gateway serves it — so
 * certs for origin/CDN domains that can't use dns-01 can be issued and renewed
 * with zero downtime.
 *
 * The webroot directory **maps to** `/.well-known/acme-challenge/`: the token
 * file for `<token>` lives at `<webroot>/<token>` (flat), matching tlsx's
 * `FileHttp01Store` and the convention nginx/Caddy webroots use. So a request
 * for `/.well-known/acme-challenge/<token>` is answered from `<webroot>/<token>`.
 */
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

/** The fixed request prefix Let's Encrypt fetches an http-01 token from. */
export const ACME_CHALLENGE_PREFIX = '/.well-known/acme-challenge/'

/**
 * If `pathname` is an ACME http-01 challenge request, return the token's
 * key-authorization contents from `<webroot>/<token>`; otherwise (or on any
 * unsafe/missing token) return `null` so the caller falls through to its normal
 * handling.
 *
 * The token must be a single path segment of ACME's `base64url` alphabet — this
 * never rejects a real Let's Encrypt token, but refuses slashes, `..`, and other
 * traversal so a crafted request can't read outside the challenge directory.
 */
/** Maximum ACME http-01 token length (RFC 8555 tokens are ~43 chars). */
const MAX_ACME_TOKEN_LEN = 256
/** Maximum key-authorization file size in bytes (token + thumbprint is ~87 bytes). */
const MAX_ACME_FILE_BYTES = 4096

function isContainedPath(realRoot: string, realFile: string): boolean {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`
  return realFile.startsWith(prefix)
}

function openFlagsNoFollow(): number {
  return fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
}

export function readAcmeChallenge(webroot: string, pathname: string): string | null {
  if (!webroot || !pathname.startsWith(ACME_CHALLENGE_PREFIX))
    return null
  const token = pathname.slice(ACME_CHALLENGE_PREFIX.length)
  if (!token || token.length > MAX_ACME_TOKEN_LEN || !/^[A-Za-z0-9_-]+$/.test(token))
    return null
  let fd: number | undefined
  try {
    const filePath = path.join(webroot, token)
    const realRoot = fs.realpathSync(webroot)
    fd = fs.openSync(filePath, openFlagsNoFollow())
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_ACME_FILE_BYTES)
      return null
    const realFile = fs.realpathSync(filePath)
    if (!isContainedPath(realRoot, realFile))
      return null
    const buf = Buffer.allocUnsafe(MAX_ACME_FILE_BYTES + 1)
    let total = 0
    while (total <= MAX_ACME_FILE_BYTES) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null)
      if (n <= 0)
        break
      total += n
    }
    if (total > MAX_ACME_FILE_BYTES)
      return null
    return buf.subarray(0, total).toString('utf8')
  }
  catch {
    return null
  }
  finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      }
      catch {}
    }
  }
}

/**
 * Non-blocking variant of {@link readAcmeChallenge} for async HTTP `:80`
 * handlers. Opens once with `O_NOFOLLOW`, fstats the fd, and reads bounded bytes.
 */
export async function readAcmeChallengeAsync(webroot: string, pathname: string): Promise<string | null> {
  if (!webroot || !pathname.startsWith(ACME_CHALLENGE_PREFIX))
    return null
  const token = pathname.slice(ACME_CHALLENGE_PREFIX.length)
  if (!token || token.length > MAX_ACME_TOKEN_LEN || !/^[A-Za-z0-9_-]+$/.test(token))
    return null
  let handle: fsp.FileHandle | undefined
  try {
    const filePath = path.join(webroot, token)
    const realRoot = await fsp.realpath(webroot)
    handle = await fsp.open(filePath, openFlagsNoFollow())
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_ACME_FILE_BYTES)
      return null
    const realFile = await fsp.realpath(filePath)
    if (!isContainedPath(realRoot, realFile))
      return null
    const buf = Buffer.allocUnsafe(MAX_ACME_FILE_BYTES + 1)
    let total = 0
    while (total <= MAX_ACME_FILE_BYTES) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, null)
      if (bytesRead <= 0)
        break
      total += bytesRead
    }
    if (total > MAX_ACME_FILE_BYTES)
      return null
    return buf.subarray(0, total).toString('utf8')
  }
  catch {
    return null
  }
  finally {
    if (handle)
      await handle.close().catch(() => {})
  }
}
