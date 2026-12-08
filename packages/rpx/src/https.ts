import type { CAOptions } from '@stacksjs/tlsx'
import type { ProxyConfigs, ProxyOption, ProxyOptions, SingleProxyConfig, SSLConfig, TlsConfig } from './types'
import { execFileSync } from 'node:child_process'
import { X509Certificate, createPrivateKey } from 'node:crypto'
import * as fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { join } from 'node:path'
import * as process from 'node:process'
import {
  addCertToSystemTrustStoreAndSaveCert,
  createRootCA,
  generateCertificate as generateCert,
} from '@stacksjs/tlsx'
import { log } from './logger'
import { config } from './config'
import {
  MACOS_CA_TRUST_ARGS,
  MACOS_CA_TRUST_FLAGS,
  MACOS_SYSTEM_KEYCHAIN,
  MACOS_USER_CA_TRUST_ARGS,
  getMacosLoginKeychainPath,
  isRootCaTrustedForSsl,
  pruneStaleRootCas,
  trustRootCaForBrowsers,
} from './macos-trust'
import { debugLog, execSudoFileSync, getPrimaryDomain, isMultiProxyConfig, isMultiProxyOptions, isSingleProxyOptions, isValidRootCA, safeDeleteFile, writeFileAtomic } from './utils'

export {
  MACOS_CA_TRUST_FLAGS,
  MACOS_SYSTEM_KEYCHAIN,
  RPX_ROOT_CA_COMMON_NAME,
  getMacosLoginKeychainPath,
  getMacosTrustKeychains,
  isRootCaFingerprintInKeychains,
  isRootCaTrustedForSsl,
  listCertSha256HashesByCommonName,
  pruneStaleRootCas,
  trustRootCaForBrowsers,
} from './macos-trust'

export {
  certIncludesSanHostnames,
  normalizeSha256Fingerprint,
  parseSha256HashesFromSecurityListing,
  readCertCommonName,
  readCertSha256Fingerprint,
  verifyHttpsChain,
} from './cert-inspect'
// Local bindings for use below (cert inspection via tlsx — never openssl).
import { readCertSha256Fingerprint } from './cert-inspect'

let cachedSSLConfig: { key: string, cert: string, ca?: string } | null = null
let cachedSSLKey = ''

function isPidAliveSimple(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0)
    return false
  try {
    process.kill(pid, 0)
    return true
  }
  catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/**
 * Acquire a short-lived exclusive lockfile around Root CA creation so two
 * parallel starts on a fresh machine never pair CA cert A with CA key B.
 */
async function withRootCaLock<T>(sslDir: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = join(sslDir, '.rpx-root-ca.lock')
  const deadline = Date.now() + 10_000
  let acquired = false
  while (!acquired) {
    try {
      const fh = await fs.open(lockPath, 'wx', 0o600)
      try {
        await fh.writeFile(`${process.pid}\n`, 'utf8')
      }
      finally {
        await fh.close().catch(() => {})
      }
      acquired = true
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST')
        throw err
      // Check for stale lock (dead PID or older than 30s).
      try {
        const stat = await fs.stat(lockPath)
        const raw = await fs.readFile(lockPath, 'utf8').catch(() => '')
        const pid = Number.parseInt(raw.trim(), 10)
        if ((Number.isInteger(pid) && !isPidAliveSimple(pid)) || Date.now() - stat.mtimeMs > 30_000) {
          await fs.unlink(lockPath).catch(() => {})
          continue
        }
      }
      catch {
        continue
      }
      if (Date.now() >= deadline)
        throw new Error(`Timed out waiting for Root CA lock at ${lockPath}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  try {
    return await fn()
  }
  finally {
    await fs.unlink(lockPath).catch(() => {})
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Shared dev host cert path used by the rpx daemon and `./buddy dev`. */
export const SHARED_DEV_HOST_CERT_PATH: string = join(homedir(), '.stacks', 'ssl', 'rpx.localhost.crt')

/**
 * Bun needs one `tls[]` entry per SNI name even when a single PEM covers every SAN.
 * Without this, :443 serves the default cert (wrong CN → ERR_CERT_COMMON_NAME_INVALID).
 */
export function devSslToSniEntries(
  hosts: string[],
  ssl: SSLConfig,
): Array<{ serverName: string, cert: string, key: string }> {
  return [...new Set(hosts.filter(Boolean))].map(serverName => ({
    serverName,
    cert: ssl.cert,
    key: ssl.key,
  }))
}

/** ProxyOptions for the shared multi-app dev certificate (all registry hosts as SANs). */
export function buildRegistryTlsProxyOptions(
  registryHosts: string[],
  primary: string,
  verbose?: boolean,
): ProxyOptions {
  const sslDir = join(homedir(), '.stacks', 'ssl')
  const hostnames = [...new Set([primary, ...registryHosts, 'rpx.localhost'])]
  return {
    https: {
      certPath: SHARED_DEV_HOST_CERT_PATH,
      keyPath: join(sslDir, 'rpx.localhost.key'),
      caCertPath: join(sslDir, 'rpx.localhost.ca.crt'),
      commonName: primary,
    },
    verbose,
    regenerateUntrustedCerts: true,
    proxies: hostnames.map(to => ({ from: 'localhost:1', to, cleanUrls: false })),
  }
}

// Canonical filenames for the shared Root CA. The CA is a singleton across all
// rpx-managed domains so that browsers only need to trust it once. Host certs
// for individual domains are issued from this CA on demand.
const ROOT_CA_CERT_FILENAME = 'rpx-root-ca.crt'
const ROOT_CA_KEY_FILENAME = 'rpx-root-ca.key'

export interface RootCAPaths {
  caCertPath: string
  caKeyPath: string
}

/**
 * Returns the canonical Root CA cert + key paths inside `basePath`.
 */
export function getRootCAPaths(basePath: string): RootCAPaths {
  return {
    caCertPath: join(basePath, ROOT_CA_CERT_FILENAME),
    caKeyPath: join(basePath, ROOT_CA_KEY_FILENAME),
  }
}

/** Paths for the shared multi-host daemon cert under `~/.stacks/ssl`. */
export function getSharedDaemonCertPaths(sslDir: string): {
  certPath: string
  keyPath: string
  caCertPath: string
  rootCA: RootCAPaths
} {
  return {
    certPath: join(sslDir, 'rpx.localhost.crt'),
    keyPath: join(sslDir, 'rpx.localhost.key'),
    caCertPath: join(sslDir, 'rpx.localhost.ca.crt'),
    rootCA: getRootCAPaths(sslDir),
  }
}

/**
 * Load a previously-persisted Root CA (cert + private key). Returns `null` if
 * either file is missing or unreadable, signalling that a fresh CA needs to be
 * created.
 */
async function loadRootCA(paths: RootCAPaths, verbose?: boolean): Promise<{ certificate: string, privateKey: string } | null> {
  try {
    const [certificate, privateKey] = await Promise.all([
      fs.readFile(paths.caCertPath, 'utf8'),
      fs.readFile(paths.caKeyPath, 'utf8'),
    ])
    const x509 = new X509Certificate(certificate)
    const keyObj = createPrivateKey(privateKey)
    if (!x509.checkPrivateKey(keyObj)) {
      debugLog('ssl', `Root CA key at ${paths.caKeyPath} does not match certificate, will regenerate`, verbose)
      return null
    }
    const notAfter = new Date(x509.validTo).getTime()
    if (Number.isNaN(notAfter) || notAfter <= Date.now()) {
      debugLog('ssl', `Root CA at ${paths.caCertPath} is expired, will regenerate`, verbose)
      return null
    }
    return { certificate, privateKey }
  }
  catch (err) {
    debugLog('ssl', `No valid existing Root CA at ${paths.caCertPath} (${(err as NodeJS.ErrnoException).code || err}), will create one`, verbose)
    return null
  }
}

/**
 * Load the persisted Root CA under `sslDir`, or create and persist a fresh one
 * (cert 0644, private key 0600). The one load-or-create used for the dev cert
 * flow (`~/.stacks/ssl`) and the LAN local-CA flow alike, so a CA is only ever
 * minted once per directory and browsers trust it once.
 */
export async function ensureRootCA(
  sslDir: string,
  options: { caOptions?: CAOptions, verbose?: boolean } = {},
): Promise<{ certificate: string, privateKey: string, created: boolean, paths: RootCAPaths }> {
  await fs.mkdir(sslDir, { recursive: true })
  const paths = getRootCAPaths(sslDir)
  const existing = await loadRootCA(paths, options.verbose)
  if (existing) {
    debugLog('ssl', `Reusing existing Root CA from ${paths.caCertPath}`, options.verbose)
    return { ...existing, created: false, paths }
  }

  return withRootCaLock(sslDir, async () => {
    // Re-check inside lock in case a concurrent process just minted the CA.
    const existingAfterLock = await loadRootCA(paths, options.verbose)
    if (existingAfterLock) {
      debugLog('ssl', `Reusing existing Root CA from ${paths.caCertPath}`, options.verbose)
      return { ...existingAfterLock, created: false, paths }
    }

    if (options.verbose)
      log.info('Generating Root CA certificate (one-time)...')
    const ca = await createRootCA(options.caOptions ?? {})
    try {
      await Promise.all([
        writeFileAtomic(paths.caCertPath, ca.certificate, 0o644),
        writeFileAtomic(paths.caKeyPath, ca.privateKey, 0o600),
      ])
      debugLog('ssl', `Persisted Root CA at ${paths.caCertPath}`, options.verbose)
    }
    catch (err) {
      debugLog('ssl', `Error saving Root CA files: ${err}`, options.verbose)
      throw new Error(`Failed to save Root CA files: ${err}`)
    }
    return { certificate: ca.certificate, privateKey: ca.privateKey, created: true, paths }
  })
}

/**
 * Resolves SSL paths based on configuration
 */
export function resolveSSLPaths(options: ProxyConfigs, defaultConfig: typeof config): TlsConfig {
  const domain = isMultiProxyConfig(options)
    ? options.proxies[0].to || 'rpx.localhost'
    : options.to || 'rpx.localhost'

  // If HTTPS is an object and has explicit paths defined, use those
  if (typeof options.https === 'object' && typeof defaultConfig.https === 'object') {
    const hasAllPaths = options.https.caCertPath && options.https.certPath && options.https.keyPath
    if (hasAllPaths) {
      // Create base TLS config
      const baseConfig = httpsConfig({
        ...options,
        to: domain,
        https: defaultConfig.https,
      })

      // Filter out undefined values from arrays
      const altNameIPs = options.https.altNameIPs?.filter((ip: string | undefined): ip is string => ip !== undefined) || baseConfig.altNameIPs
      const altNameURIs = options.https.altNameURIs?.filter((uri: string | undefined): uri is string => uri !== undefined) || baseConfig.altNameURIs

      // Override with provided paths
      return {
        ...baseConfig,
        caCertPath: options.https.caCertPath || baseConfig.caCertPath,
        certPath: options.https.certPath || baseConfig.certPath,
        keyPath: options.https.keyPath || baseConfig.keyPath,
        basePath: options.https.basePath || baseConfig.basePath,
        commonName: options.https.commonName || baseConfig.commonName,
        organizationName: options.https.organizationName || baseConfig.organizationName,
        countryName: options.https.countryName || baseConfig.countryName,
        stateName: options.https.stateName || baseConfig.stateName,
        localityName: options.https.localityName || baseConfig.localityName,
        validityDays: options.https.validityDays || baseConfig.validityDays,
        altNameIPs,
        altNameURIs,
        verbose: options.verbose || baseConfig.verbose,
      }
    }
  }

  // Otherwise, generate paths based on the domain
  return httpsConfig({
    ...options,
    to: domain,
  })
}

// Generate wildcard patterns for a domain
export function generateWildcardPatterns(domain: string): string[] {
  const normalized = domain.trim().toLowerCase()
  const patterns = new Set<string>()
  patterns.add(normalized)

  // Only wildcard real subdomains: `api.example.com` → `*.example.com`. A
  // two-label domain must stay bare — `example.com` → `*.com` wildcards an
  // entire public suffix, which modern system verifiers (macOS 26 Secure
  // Transport) reject as CSSMERR_TP_CERT_SUSPENDED, and which would let this
  // dev cert impersonate every site under the TLD. The same applies when the
  // wildcard base itself is a second-level public suffix: `example.co.uk`
  // must not produce `*.co.uk` — while a deeper subdomain like
  // `api.example.co.uk` still gets `*.example.co.uk`.
  const parts = normalized.split('.')
  if (parts.length >= 3) {
    const tld = parts[parts.length - 1]
    const sld = parts[parts.length - 2]
    const secondLevelSuffixes = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu', 'ne', 'or', 'go', 'me', 'mil', 'id'])
    const baseIsPublicSuffix = parts.length === 3 && tld.length === 2 && secondLevelSuffixes.has(sld)
    if (!baseIsPublicSuffix)
      patterns.add(`*.${parts.slice(1).join('.')}`)
  }

  return Array.from(patterns)
}

/**
 * Generates SSL file paths based on domain
 */
export function generateSSLPaths(options?: ProxyOptions): {
  caCertPath: string
  certPath: string
  keyPath: string
} {
  const domain = getPrimaryDomain(options)
  const sanitizedDomain = domain
    .replace(/\*/g, 'wildcard')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_') || 'rpx.localhost'

  // Get basePath from options or use default
  const defaultBasePath = join(homedir(), '.stacks', 'ssl')
  let basePath = defaultBasePath

  if (typeof options?.https === 'object') {
    // Only use options.https.basePath if it's a non-empty string
    basePath = options.https.basePath && options.https.basePath.trim() !== ''
      ? options.https.basePath
      : defaultBasePath

    return {
      caCertPath: options.https.caCertPath || join(basePath, `${sanitizedDomain}.ca.crt`),
      certPath: options.https.certPath || join(basePath, `${sanitizedDomain}.crt`),
      keyPath: options.https.keyPath || join(basePath, `${sanitizedDomain}.key`),
    }
  }

  return {
    caCertPath: join(basePath, `${sanitizedDomain}.ca.crt`),
    certPath: join(basePath, `${sanitizedDomain}.crt`),
    keyPath: join(basePath, `${sanitizedDomain}.key`),
  }
}

export function getAllDomains(options: ProxyOption | ProxyOptions): Set<string> {
  const domains = new Set<string>()

  if (isMultiProxyOptions(options)) {
    options.proxies.forEach((proxy) => {
      const domain = proxy.to || 'rpx.localhost'
      generateWildcardPatterns(domain).forEach(pattern => domains.add(pattern))
    })
  }
  else if (isSingleProxyOptions(options)) {
    const domain = options.to || 'rpx.localhost'
    generateWildcardPatterns(domain).forEach(pattern => domains.add(pattern))
  }
  else {
    domains.add('rpx.localhost')
  }

  // Add localhost patterns
  domains.add('localhost')
  domains.add('*.localhost')

  return domains
}

/**
 * Load SSL certificates from files or use provided strings
 */
export async function loadSSLConfig(options: ProxyOption): Promise<SSLConfig | null> {
  debugLog('ssl', `Loading SSL configuration`, options.verbose)

  const mergedOptions = {
    ...config,
    ...options,
  }

  options.https = httpsConfig(mergedOptions)

  // Early return for non-SSL configuration
  if (!options.https?.keyPath && !options.https?.certPath) {
    debugLog('ssl', 'No SSL configuration provided', options.verbose)
    return null
  }

  if ((options.https?.keyPath && !options.https?.certPath) || (!options.https?.keyPath && options.https?.certPath)) {
    const missing = !options.https?.keyPath ? 'keyPath' : 'certPath'
    debugLog('ssl', `Invalid SSL configuration - missing ${missing}`, options.verbose)
    throw new Error(`SSL Configuration requires both keyPath and certPath. Missing: ${missing}`)
  }

  try {
    if (!options.https?.keyPath || !options.https?.certPath)
      return null

    // Try to read existing certificates
    try {
      debugLog('ssl', 'Reading SSL certificate files', options.verbose)
      const key = await fs.readFile(options.https?.keyPath, 'utf8')
      const cert = await fs.readFile(options.https?.certPath, 'utf8')

      debugLog('ssl', 'SSL configuration loaded successfully', options.verbose)
      return { key, cert }
    }
    catch (error) {
      debugLog('ssl', `Failed to read certificates: ${error}`, options.verbose)
      return null
    }
  }
  catch (err) {
    debugLog('ssl', `SSL configuration error: ${err}`, options.verbose)
    throw err
  }
}

/**
 * Force trust a certificate - exposing for direct use
 */
export async function forceTrustCertificate(
  certPath: string,
  options?: { serverName?: string, verbose?: boolean },
): Promise<boolean> {
  if (process.platform === 'darwin')
    return forceTrustCertificateMacOS(certPath, options)

  if (process.platform === 'linux') {
    const targetName = path.basename(certPath).endsWith('.crt')
      ? path.basename(certPath)
      : `${path.basename(certPath, path.extname(certPath))}.crt`
    // Check which system CA updater is installed BEFORE copying so we never
    // leave a stray uncompiled cert behind that falsely satisfies trust checks.
    const hasDebianUpdater = fsSync.existsSync('/usr/sbin/update-ca-certificates') || fsSync.existsSync('/usr/bin/update-ca-certificates')
    if (hasDebianUpdater) {
      const dest = path.join('/usr/local/share/ca-certificates/rpx', targetName)
      try {
        execSudoFileSync('mkdir', ['-p', '/usr/local/share/ca-certificates/rpx'])
        execSudoFileSync('cp', ['--', certPath, dest])
        execSudoFileSync('update-ca-certificates', [])
        return true
      }
      catch {
        try {
          execSudoFileSync('rm', ['-f', '--', dest])
        }
        catch {}
      }
    }
    const hasRhelUpdater = fsSync.existsSync('/usr/bin/update-ca-trust') || fsSync.existsSync('/usr/sbin/update-ca-trust')
    if (hasRhelUpdater) {
      const dest = path.join('/etc/pki/ca-trust/source/anchors', targetName)
      try {
        execSudoFileSync('cp', ['--', certPath, dest])
        execSudoFileSync('update-ca-trust', ['extract'])
        return true
      }
      catch {
        try {
          execSudoFileSync('rm', ['-f', '--', dest])
        }
        catch {}
      }
    }
    return false
  }

  return false
}

/**
 * Force trust a certificate on macOS using direct security command
 * This function first checks if the certificate is already trusted to avoid unnecessary sudo prompts
 */
async function forceTrustCertificateMacOS(
  certPath: string,
  options?: { serverName?: string, verbose?: boolean },
): Promise<boolean> {
  if (process.platform !== 'darwin')
    return false

  const serverName = options?.serverName ?? 'rpx.localhost'
  const verbose = options?.verbose ?? false

  try {
    if (isRootCaTrustedForSsl(certPath, serverName, { verbose })) {
      debugLog('ssl', 'Root CA already trusted for SSL, skipping trust operation', verbose)
      return true
    }

    debugLog('ssl', 'Trusting Root CA for browsers (login + system keychains)', verbose)
    return trustRootCaForBrowsers(certPath, { serverName, verbose })
  }
  catch {
    return false
  }
}

export async function generateCertificate(options: ProxyOptions): Promise<void> {
  const hostConfig = httpsConfig(options, options.verbose)
  const cacheKey = `${hostConfig.certPath}::${hostConfig.keyPath}`
  const requiredDomains = requiredDomainsForOptions(options)
  if (
    cachedSSLConfig
    && !(options as { forceRegenerate?: boolean }).forceRegenerate
    && cachedSSLKey === cacheKey
    && validateCertMaterial(cachedSSLConfig.cert, cachedSSLConfig.key, requiredDomains, cachedSSLConfig.ca) === null
  ) {
    debugLog('ssl', 'Using cached SSL configuration', options.verbose)
    return
  }
  clearSslConfigCache()

  // Get all unique domains from the configuration
  const domains: string[] = isMultiProxyOptions(options)
    ? options.proxies.map(proxy => proxy.to)
    : [(options as SingleProxyConfig).to]

  debugLog('ssl', `Generating certificate for domains: ${domains.join(', ')}`, options.verbose)

  const sslDir = hostConfig.basePath || join(homedir(), '.stacks', 'ssl')

  // Reuse the persisted Root CA when present so the user only has to trust it
  // once. A fresh CA gets created (and persisted) on first run.
  const rootCA = await ensureRootCA(sslDir, { caOptions: hostConfig, verbose: options.verbose })
  const caCert = { certificate: rootCA.certificate, privateKey: rootCA.privateKey }
  const caIsNew = rootCA.created
  const rootCAPaths = rootCA.paths

  // Issue the host cert with all SANs from the (possibly reused) CA.
  if (options.verbose)
    log.info(`Generating host certificate for: ${domains.join(', ')}`)

  const hostCert = await generateCert({
    ...hostConfig,
    rootCA: {
      certificate: caCert.certificate,
      privateKey: caCert.privateKey,
    },
  })

  // Persist host cert + key atomically (0600 for private key). Also write a
  // copy of the CA cert at the per-domain `caCertPath` for back-compat.
  try {
    await Promise.all([
      writeFileAtomic(hostConfig.certPath, hostCert.certificate, 0o644),
      writeFileAtomic(hostConfig.keyPath, hostCert.privateKey, 0o600),
      writeFileAtomic(hostConfig.caCertPath, caCert.certificate, 0o644),
    ])

    debugLog('ssl', 'Certificate files saved successfully', options.verbose)
  }
  catch (err) {
    debugLog('ssl', `Error saving certificate files: ${err}`, options.verbose)
    throw new Error(`Failed to save certificate files: ${err}`)
  }

  // The CA is the trust anchor — only it needs to live in the trust store.
  // Skip the install step when the CA is already trusted (a freshly minted CA
  // is never trusted yet; a reused one might still need a one-time install if
  // someone wiped their keychain).
  const caTrusted = caIsNew
    ? false
    : await isCertTrusted(rootCAPaths.caCertPath, { verbose: options.verbose, regenerateUntrustedCerts: true })

  if (caTrusted) {
    debugLog('ssl', 'Root CA already trusted, skipping trust store update', options.verbose)
    if (options.verbose)
      log.success('Root CA is already trusted in system trust store')

    cachedSSLConfig = {
      key: hostCert.privateKey,
      cert: hostCert.certificate,
      ca: caCert.certificate,
    }
    cachedSSLKey = `${hostConfig.certPath}::${hostConfig.keyPath}`

    if (options.verbose)
      log.success(`Certificate generated successfully for ${domains.length} domain${domains.length > 1 ? 's' : ''}`)
    return
  }

  // Now add to system trust store with a single operation
  // This will require only one sudo password prompt
  if (options.verbose)
    log.info('Adding certificate to system trust store (may require sudo permission)...')

  let isTrusted = false

  // We install only the Root CA — host certs derive their trust from it.
  if (process.platform === 'darwin') {
    const quotedCaPath = shellSingleQuote(rootCAPaths.caCertPath)
    const scriptPath = join(sslDir, 'trust-rpx-cert.sh')
    const scriptContent = `#!/bin/bash
echo "Trusting RPX Root CA"
# SUDO_PASSWORD (e.g. from a Stacks app's .env) makes the trust step
# non-interactive. Without it, fall back to a normal sudo prompt.
if [ -n "$SUDO_PASSWORD" ]
then
  printf '%s\\n' "$SUDO_PASSWORD" | sudo -S -p '' security add-trusted-cert ${MACOS_CA_TRUST_FLAGS} -k ${MACOS_SYSTEM_KEYCHAIN} ${quotedCaPath}
else
  sudo security add-trusted-cert ${MACOS_CA_TRUST_FLAGS} -k ${MACOS_SYSTEM_KEYCHAIN} ${quotedCaPath}
fi
echo "Root CA trusted! Please restart your browser."
echo "If you still see certificate warnings, type 'thisisunsafe' on the warning page in Chrome/Arc browsers."
`
    try {
      pruneStaleRootCas({ caPath: rootCAPaths.caCertPath, verbose: options.verbose })
      const loginKeychain = getMacosLoginKeychainPath()
      try {
        execFileSync('security', ['add-trusted-cert', ...MACOS_USER_CA_TRUST_ARGS, '-k', loginKeychain, rootCAPaths.caCertPath], { stdio: 'ignore' })
      }
      catch { /* login keychain optional */ }
      execSudoFileSync('security', ['add-trusted-cert', ...MACOS_CA_TRUST_ARGS, '-k', MACOS_SYSTEM_KEYCHAIN, rootCAPaths.caCertPath])
      if (options.verbose)
        log.success('Successfully added Root CA to system trust store')

      isTrusted = true
      await fs.writeFile(scriptPath, scriptContent, { mode: 0o755 })
    }
    catch (err) {
      if (options.verbose)
        log.warn(`Could not add Root CA to trust store automatically: ${err}`)

      await fs.writeFile(scriptPath, scriptContent, { mode: 0o755 })
      if (options.verbose) {
        log.info(`Created a trust helper script at: ${scriptPath}`)
        log.info(`If you're still having certificate issues, run: sh ${scriptPath}`)
      }
    }
  }
  else if (process.platform === 'linux') {
    isTrusted = await forceTrustCertificate(rootCAPaths.caCertPath, { verbose: options.verbose })
    if (options.verbose) {
      if (isTrusted)
        log.success('Successfully added certificates to system trust store')
      else
        log.warn('Could not trust certificates automatically on Linux')
    }
  }
  else if (process.platform === 'win32') {
    try {
      execFileSync('certutil', ['-addstore', '-f', 'ROOT', rootCAPaths.caCertPath], { stdio: 'ignore' })
      if (options.verbose)
        log.success('Successfully added certificate to Windows trust store')
      isTrusted = true
    }
    catch (error) {
      if (options.verbose)
        log.warn(`Could not trust certificate: ${error}`)
    }
  }
  else {
    // Use the built-in trust mechanism for other platforms
    try {
      await addCertToSystemTrustStoreAndSaveCert(hostCert, caCert.certificate, hostConfig)
      // Assume this worked for now
      isTrusted = true
    }
    catch (err) {
      if (options.verbose)
        log.warn(`Could not add certificate to trust store: ${err}`)
    }
  }

  // Cache the SSL config for reuse
  cachedSSLConfig = {
    key: hostCert.privateKey,
    cert: hostCert.certificate,
    ca: caCert.certificate,
  }
  cachedSSLKey = `${hostConfig.certPath}::${hostConfig.keyPath}`

  if (options.verbose)
    log.success(`Certificate generated successfully for ${domains.length} domain${domains.length > 1 ? 's' : ''}`)

  // Show Chrome bypass tip if trust might have issues
  if (!isTrusted && options.verbose) {
    log.warn('If you see certificate warnings in Chrome/Arc, type "thisisunsafe" on the warning page')
    log.warn('This will bypass the warning and you should only need to do it once')
  }
}

export function getSSLConfig(): { key: string, cert: string, ca?: string } | null {
  return cachedSSLConfig
}

/** Clear in-process TLS cache so the next generate/load picks up new files on disk. */
export function clearSslConfigCache(): void {
  cachedSSLConfig = null
  cachedSSLKey = ''
}

function requiredDomainsForOptions(options: ProxyOptions): string[] {
  if (isMultiProxyOptions(options))
    return options.proxies.map(p => p.to).filter(Boolean)
  if (isSingleProxyOptions(options) && options.to)
    return [options.to]
  return []
}

function validateCertMaterial(
  cert: string,
  key: string,
  requiredDomains: string[],
  ca?: string,
): string | null {
  try {
    const x509 = new X509Certificate(cert)
    const now = Date.now()
    const notBefore = new Date(x509.validFrom).getTime()
    if (Number.isNaN(notBefore) || notBefore > now)
      return 'certificate not yet valid'
    const notAfter = new Date(x509.validTo).getTime()
    if (Number.isNaN(notAfter) || notAfter <= now)
      return 'certificate expired'
    if (!x509.checkPrivateKey(createPrivateKey(key)))
      return 'private key does not match certificate'
    if (ca) {
      const caX509 = new X509Certificate(ca)
      if (!x509.verify(caX509.publicKey))
        return 'certificate not signed by CA'
    }
    const missing = requiredDomains.filter(d => !x509.checkHost(d, { wildcards: !d.endsWith('.localhost') }))
    if (missing.length > 0)
      return `certificate missing SANs for: ${missing.join(', ')}`
    return null
  }
  catch (err) {
    return `unparseable certificate/key: ${(err as Error).message}`
  }
}

// needs to accept the options
export async function checkExistingCertificates(options?: ProxyOptions): Promise<SSLConfig | null> {
  if (!options)
    return null

  // Use httpsConfig to get the path configuration
  const sslConfig = httpsConfig(options)
  const cacheKey = `${sslConfig.certPath}::${sslConfig.keyPath}`
  const requiredDomains = requiredDomainsForOptions(options)

  if (cachedSSLConfig && cachedSSLKey === cacheKey) {
    if (!validateCertMaterial(cachedSSLConfig.cert, cachedSSLConfig.key, requiredDomains, cachedSSLConfig.ca))
      return cachedSSLConfig
  }

  try {
    // Check if certificate files exist
    const [keyExists, certExists, caExists] = await Promise.all([
      fs.access(sslConfig.keyPath).then(() => true).catch(() => false),
      fs.access(sslConfig.certPath).then(() => true).catch(() => false),
      sslConfig.caCertPath ? fs.access(sslConfig.caCertPath).then(() => true).catch(() => false) : Promise.resolve(false),
    ])

    if (!keyExists || !certExists) {
      debugLog('ssl', `Certificate files don't exist: key=${keyExists}, cert=${certExists}, paths: ${sslConfig.keyPath}, ${sslConfig.certPath}`, options.verbose)
      return null
    }

    // Check if certificate is trusted
    // But only if regenerateUntrustedCerts is enabled (default is true)
    const hasFlag = 'regenerateUntrustedCerts' in options
    const flagValue = options.regenerateUntrustedCerts
    const shouldCheckTrust = hasFlag ? flagValue !== false : true
    debugLog('ssl', `Trust check: hasFlag=${hasFlag}, flagValue=${flagValue}, shouldCheckTrust=${shouldCheckTrust}`, options.verbose)
    // Trust anchor is the shared Root CA — host certs are not installed individually.
    const sslDir = sslConfig.basePath || join(homedir(), '.stacks', 'ssl')
    const rootCAPaths = getRootCAPaths(sslDir)
    const caIsTrusted = shouldCheckTrust
      ? await isCertTrusted(rootCAPaths.caCertPath, options)
      : true

    if (!caIsTrusted) {
      debugLog('ssl', 'Root CA exists but is not trusted, will regenerate', options.verbose)
      // Don't attempt to trust here - let generateCertificate handle it in one place
      // This avoids multiple sudo prompts
      return null
    }

    // Load the certificates, preferring the current shared Root CA as the
    // verification anchor so rotating rpx-root-ca.crt invalidates stale leaves.
    const rootCaExists = await fs.access(rootCAPaths.caCertPath).then(() => true).catch(() => false)
    const [key, cert, ca] = await Promise.all([
      fs.readFile(sslConfig.keyPath, 'utf8'),
      fs.readFile(sslConfig.certPath, 'utf8'),
      rootCaExists
        ? fs.readFile(rootCAPaths.caCertPath, 'utf8')
        : (caExists && sslConfig.caCertPath ? fs.readFile(sslConfig.caCertPath, 'utf8') : Promise.resolve(undefined)),
    ])

    const invalidReason = validateCertMaterial(cert, key, requiredDomains, ca)
    if (invalidReason) {
      debugLog('ssl', `${invalidReason}, will regenerate`, options.verbose)
      return null
    }

    debugLog('ssl', 'Successfully loaded existing certificates', options.verbose)

    // Cache the result keyed by cert+key paths
    cachedSSLConfig = { key, cert, ca }
    cachedSSLKey = cacheKey
    return cachedSSLConfig
  }
  catch (err) {
    debugLog('ssl', `Error checking existing certificates: ${err}`, options.verbose)
    return null
  }
}

export function httpsConfig(options: ProxyOption | ProxyOptions, verbose?: boolean): TlsConfig {
  const primaryDomain = getPrimaryDomain(options)
  debugLog('ssl', `Primary domain: ${primaryDomain}`, verbose)

  // Generate paths based on domain if not explicitly provided
  const defaultPaths = generateSSLPaths(options)
  const defaultBasePath = join(homedir(), '.stacks', 'ssl')

  // If HTTPS paths are explicitly provided, use those
  if (typeof options.https === 'object') {
    // Use provided basePath if non-empty, otherwise use default
    const basePath = options.https.basePath && options.https.basePath.trim() !== ''
      ? options.https.basePath
      : defaultBasePath

    // IP SANs: the caller's `altNameIPs` (a LAN address the cert must also
    // answer for) or the loopback pair. tlsx turns each into an iPAddress
    // (type 7) SAN; the dNSName SANs below come from the routed hostnames.
    const altNameIPs = options.https.altNameIPs?.filter((ip): ip is string => typeof ip === 'string' && ip.length > 0)
    const config: TlsConfig = {
      domain: primaryDomain,
      hostCertCN: primaryDomain,
      basePath,
      caCertPath: options.https.caCertPath || defaultPaths.caCertPath,
      certPath: options.https.certPath || defaultPaths.certPath,
      keyPath: options.https.keyPath || defaultPaths.keyPath,
      altNameIPs: altNameIPs && altNameIPs.length > 0 ? altNameIPs : ['127.0.0.1', '::1'],
      altNameURIs: [],
      commonName: options.https.commonName || primaryDomain,
      organizationName: options.https.organizationName || 'Local Development',
      countryName: options.https.countryName || 'US',
      stateName: options.https.stateName || 'California',
      localityName: options.https.localityName || 'Playa Vista',
      validityDays: options.https.validityDays || 825,
      verbose: verbose || false,
      subjectAltNames: Array.from(getAllDomains(options)).map(domain => ({
        type: 2,
        value: domain,
      })),
    }

    // Add optional properties if they exist and are valid
    if (isValidRootCA(options.https.rootCA)) {
      config.rootCA = options.https.rootCA
    }

    return config
  }

  // Return default configuration
  return {
    domain: primaryDomain,
    hostCertCN: primaryDomain,
    basePath: defaultBasePath,
    ...defaultPaths,
    altNameIPs: ['127.0.0.1', '::1'],
    altNameURIs: [],
    commonName: primaryDomain,
    organizationName: 'Local Development',
    countryName: 'US',
    stateName: 'California',
    localityName: 'Playa Vista',
    validityDays: 825,
    verbose: verbose || false,
    subjectAltNames: Array.from(getAllDomains(options)).map(domain => ({
      type: 2,
      value: domain,
    })),
  }
}

/**
 * Clean up SSL certificates for a specific domain
 */
export async function cleanupCertificates(domain: string, verbose?: boolean): Promise<void> {
  const certPaths = generateSSLPaths({ to: domain, verbose })

  // Define all possible certificate files
  const filesToDelete = [
    certPaths.caCertPath,
    certPaths.certPath,
    certPaths.keyPath,
  ]

  debugLog('certificates', `Attempting to clean up relating certificates`, verbose)

  // Delete all files concurrently
  await Promise.all(filesToDelete.map(file => safeDeleteFile(file, verbose)))
}

/**
 * Checks if a certificate is trusted by the system (macOS only for now)
 * If options.regenerateUntrustedCerts is false, always returns true (skips trust check)
 */
export async function isCertTrusted(
  certPath: string,
  options?: { verbose?: boolean, regenerateUntrustedCerts?: boolean, serverName?: string },
): Promise<boolean> {
  if (options?.regenerateUntrustedCerts === false)
    return true

  try {
    debugLog('ssl', `Checking if certificate is trusted: ${certPath}`, options?.verbose)

    // Different check methods per platform
    if (process.platform === 'darwin') {
      return isRootCaTrustedForSsl(certPath, options?.serverName ?? 'rpx.localhost', { verbose: options?.verbose })
    }
    else if (process.platform === 'win32') {
      try {
        // Match exact SHA-1/SHA-256 thumbprint via env var — never interpolate CN into PowerShell!
        const x509 = new X509Certificate(await fs.readFile(certPath))
        const sha1Thumbprint = x509.fingerprint.replace(/:/g, '').toUpperCase()
        if (!/^[A-F0-9]{40}$/.test(sha1Thumbprint))
          return false
        const storeOutput = execFileSync(
          'powershell',
          ['-NoProfile', '-Command', 'Get-ChildItem -Path Cert:\\LocalMachine\\Root | Where-Object { $_.Thumbprint -eq $env:RPX_CERT_THUMBPRINT } | Select-Object -ExpandProperty Thumbprint'],
          { encoding: 'utf8', env: { ...process.env, RPX_CERT_THUMBPRINT: sha1Thumbprint }, stdio: ['ignore', 'pipe', 'ignore'] },
        )
        const found = storeOutput.toUpperCase().includes(sha1Thumbprint)
        debugLog('ssl', found ? 'Certificate found in trusted root store' : 'Certificate not found in trusted root store', options?.verbose)
        return found
      }
      catch (error) {
        debugLog('ssl', `Error checking certificate trust on Windows: ${error}`, options?.verbose)
        return false
      }
    }
    else if (process.platform === 'linux') {
      try {
        const fingerprintValue = readCertSha256Fingerprint(certPath)
        if (!fingerprintValue) {
          debugLog('ssl', 'Could not extract certificate fingerprint', options?.verbose)
          return false
        }

        // Check compiled system CA bundles first (avoids false positives from
        // uncompiled staging dirs when update-ca-certificates failed).
        const compiledBundles = [
          '/etc/ssl/certs/ca-certificates.crt',
          '/etc/pki/tls/certs/ca-bundle.crt',
          '/etc/ssl/cert.pem',
          '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
        ]
        const pemBlockRe = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g
        for (const bundlePath of compiledBundles) {
          let raw: string
          try {
            raw = await fs.readFile(bundlePath, 'utf8')
          }
          catch {
            continue
          }
          const blocks = raw.match(pemBlockRe)
          if (!blocks)
            continue
          for (const block of blocks) {
            try {
              const fp = new X509Certificate(block).fingerprint256.replace(/:/g, '').toUpperCase()
              if (fp === fingerprintValue) {
                debugLog('ssl', `Certificate fingerprint found in ${bundlePath}`, options?.verbose)
                return true
              }
            }
            catch { /* skip invalid block */ }
          }
        }

        debugLog('ssl', 'Certificate not found in system trust stores', options?.verbose)
        return false
      }
      catch (error) {
        debugLog('ssl', `Error checking certificate trust on Linux: ${error}`, options?.verbose)
        return false
      }
    }

    // Default to false for unsupported platforms
    debugLog('ssl', `Platform ${process.platform} not supported for certificate trust check`, options?.verbose)
    return false
  }
  catch (err) {
    debugLog('ssl', `Error checking if certificate is trusted: ${err}`, options?.verbose)
    return false
  }
}
