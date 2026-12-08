import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseSha256HashesFromSecurityListing, readCertCommonName, readCertSha256Fingerprint } from './cert-inspect'
import { debugLog, execSudoFileSync } from './utils'

/** Chrome/Edge need SSL + basic trust policies — plain trustRoot often leaves "trust settings: 0". */
export const MACOS_CA_TRUST_FLAGS = '-d -r trustRoot -p ssl -p basic'
/** Trust args for the user's login keychain (omits `-d` admin store flag). */
export const MACOS_USER_CA_TRUST_ARGS: readonly string[] = ['-r', 'trustRoot', '-p', 'ssl', '-p', 'basic']
/** Trust args for the system keychain (includes `-d` admin store flag, requires sudo). */
export const MACOS_CA_TRUST_ARGS: readonly string[] = ['-d', ...MACOS_USER_CA_TRUST_ARGS]

export const MACOS_SYSTEM_KEYCHAIN = '/Library/Keychains/System.keychain'

/** Default CN label for the shared rpx Root CA in macOS keychain listings. */
export const RPX_ROOT_CA_COMMON_NAME = 'rpx.localhost'

export function getMacosLoginKeychainPath(): string {
  return join(homedir(), 'Library/Keychains/login.keychain-db')
}

export function getMacosTrustKeychains(): string[] {
  return [MACOS_SYSTEM_KEYCHAIN, getMacosLoginKeychainPath()]
}

export interface ListCertsByCommonNameOptions {
  keychain: string
  commonName?: string
}

export function listCertSha256HashesByCommonName(
  keychain: string,
  commonName: string = RPX_ROOT_CA_COMMON_NAME,
): string[] {
  if (process.platform !== 'darwin')
    return []
  try {
    const listing = execFileSync(
      'security',
      ['find-certificate', '-a', '-c', commonName, '-Z', keychain],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    return parseSha256HashesFromSecurityListing(listing)
  }
  catch {
    return []
  }
}

export interface PruneStaleRootCasOptions {
  caPath: string
  commonName?: string
  keychains?: string[]
  verbose?: boolean
}

/**
 * Remove older rpx Root CA copies from keychains, keeping only the fingerprint
 * that matches the on-disk `caPath` file.
 */
export function pruneStaleRootCas(options: PruneStaleRootCasOptions): void {
  if (process.platform !== 'darwin')
    return

  const keep = readCertSha256Fingerprint(options.caPath)
  if (!keep)
    return

  const commonName = options.commonName ?? readCertCommonName(options.caPath) ?? RPX_ROOT_CA_COMMON_NAME
  const keychains = options.keychains ?? getMacosTrustKeychains()

  for (const keychain of keychains) {
    for (const hash of listCertSha256HashesByCommonName(keychain, commonName)) {
      if (hash === keep)
        continue
      try {
        if (keychain.startsWith('/Library'))
          execSudoFileSync('security', ['delete-certificate', '-Z', hash, keychain])
        else
          execFileSync('security', ['delete-certificate', '-Z', hash, keychain], { stdio: 'ignore' })
        debugLog('ssl', `Removed stale Root CA ${hash} from ${keychain}`, options.verbose)
      }
      catch { /* already removed */ }
    }
  }
}

/**
 * True when the Root CA is trusted for SSL (macOS `security verify-cert -p ssl`).
 */
export function isRootCaTrustedForSsl(
  caPath: string,
  serverName = 'rpx.localhost',
  options?: { verbose?: boolean },
): boolean {
  if (process.platform !== 'darwin')
    return false

  try {
    // `-p ssl` selects the SSL evaluation policy (`-R offline` controls revocation).
    // Do not pass `-s <leafHost>` against a Root CA cert because the Root CA's CN
    // is the CA name, not the leaf domain.
    execFileSync(
      'security',
      ['verify-cert', '-c', caPath, '-p', 'ssl', '-l', '-L', '-R', 'offline'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    debugLog('ssl', `verify-cert (${serverName}): trusted`, options?.verbose)
    return true
  }
  catch {
    debugLog('ssl', `verify-cert (${serverName}): not trusted`, options?.verbose)
    return false
  }
}

export function isRootCaFingerprintInKeychains(
  caPath: string,
  options?: { verbose?: boolean },
): boolean {
  if (process.platform !== 'darwin')
    return false

  const fp = readCertSha256Fingerprint(caPath)
  if (!fp)
    return false

  const cn = readCertCommonName(caPath)
  for (const keychain of getMacosTrustKeychains()) {
    try {
      const args = cn
        ? ['find-certificate', '-a', '-c', cn, '-Z', keychain]
        : ['find-certificate', '-a', '-Z', keychain]
      const listing = execFileSync('security', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      if (parseSha256HashesFromSecurityListing(listing).includes(fp)) {
        debugLog('ssl', `Root CA fingerprint found in ${keychain}`, options?.verbose)
        return true
      }
    }
    catch { /* try next keychain */ }
  }

  return false
}

export interface TrustRootCaForBrowsersOptions {
  serverName: string
  commonName?: string
  verbose?: boolean
}

/**
 * Install the Root CA into login + system keychains with SSL/basic policies,
 * pruning stale copies first. Returns true when SSL verification succeeds or
 * the cert fingerprint is present in a keychain.
 */
export function trustRootCaForBrowsers(
  caPath: string,
  options: TrustRootCaForBrowsersOptions,
): boolean {
  if (process.platform !== 'darwin')
    return false

  const serverName = options.serverName
  pruneStaleRootCas({ caPath, commonName: options.commonName, verbose: options.verbose })

  const loginKeychain = getMacosLoginKeychainPath()
  try {
    execFileSync(
      'security',
      ['add-trusted-cert', ...MACOS_USER_CA_TRUST_ARGS, '-k', loginKeychain, caPath],
      { stdio: 'ignore' },
    )
  }
  catch { /* may already exist — re-apply trust below */ }

  try {
    execSudoFileSync('security', ['add-trusted-cert', ...MACOS_CA_TRUST_ARGS, '-k', MACOS_SYSTEM_KEYCHAIN, caPath])
  }
  catch {
    return false
  }

  return isRootCaTrustedForSsl(caPath, serverName, { verbose: options.verbose })
}
