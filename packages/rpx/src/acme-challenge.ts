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

export function readAcmeChallenge(webroot: string, pathname: string): string | null {
  if (!webroot || !pathname.startsWith(ACME_CHALLENGE_PREFIX))
    return null
  const token = pathname.slice(ACME_CHALLENGE_PREFIX.length)
  if (!token || token.length > MAX_ACME_TOKEN_LEN || !/^[A-Za-z0-9_-]+$/.test(token))
    return null
  try {
    const filePath = path.join(webroot, token)
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_ACME_FILE_BYTES)
      return null
    const realRoot = fs.realpathSync(webroot)
    const realFile = fs.realpathSync(filePath)
    if (!realFile.startsWith(`${realRoot}${path.sep}`))
      return null
    return fs.readFileSync(realFile, 'utf8')
  }
  catch {
    return null
  }
}
