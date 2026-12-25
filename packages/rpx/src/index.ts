import { startProxies as startProxiesFunc } from './start'

export { colors } from './colors'

export { config, config as defaultConfig, getConfig } from './config'

export {
  addHosts,
  checkHosts,
  dropStaleRpxHostsLines,
  filterRpxHostsEntries,
  findStaleRpxHosts,
  hostsLineMapsHost,
  parseHostsLine,
  removeHosts,
  removeStaleRpxHosts,
  RPX_HOSTS_MARKER,
} from './hosts'

export type { HostsFilterResult, HostsLine, StaleRpxHostsResult } from './hosts'

export {
  SHARED_DEV_HOST_CERT_PATH,
  buildRegistryTlsProxyOptions,
  checkExistingCertificates,
  cleanupCertificates,
  clearSslConfigCache,
  devSslToSniEntries,
  ensureRootCA,
  forceTrustCertificate,
  generateCertificate,
  getRootCAPaths,
  getSharedDaemonCertPaths,
  httpsConfig,
  isCertTrusted,
  loadSSLConfig,
} from './https'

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

export { DefaultPortManager, findAvailablePort, isPortClaimable, isPortInUse, portManager } from './port-manager'

export {
  gcStaleEntries,
  getRegistryDir,
  isPidAlive,
  isValidId,
  readAll,
  readEntry,
  removeEntry,
  watchRegistry,
  writeEntry,
} from './registry'

export type { RegistryEntry, WatchHandle, WatchOptions } from './registry'

export {
  DNS_PORT,
  RPX_RESOLVER_MARKER,
  contentLooksLikeRpxResolver,
  isDnsServerRunning,
  reconcileStaleDevelopmentDns,
  removeLegacyTldResolvers,
  removeResolver,
  resolverFilePath,
  setupDevelopmentDns,
  setupResolver,
  startDnsServer,
  stopDnsServer,
  syncDevelopmentDnsFromRegistry,
  tearDownDevelopmentDns,
} from './dns'

export type { DevelopmentDnsOptions } from './dns'

export {
  DNS_STATE_VERSION,
  LEGACY_TLD_RESOLVER_LABELS,
  devDomainsFromHosts,
  normalizeDevDomain,
  resolverBasenameForDomain,
  resolverBasenamesForDomains,
} from './dns-state'

export {
  acquireDaemonLock,
  defaultDaemonSpawnCommand,
  ensureDaemonRunning,
  getDaemonPidPath,
  getDaemonRpxDir,
  isDaemonRunning,
  readDaemonPid,
  reconcileDevelopmentDnsOnIdle,
  releaseDaemonLock,
  runDaemon,
  stopDaemon,
} from './daemon'

export type {
  DaemonHandle,
  DaemonOptions,
  EnsureDaemonOptions,
  EnsureDaemonResult,
  StopDaemonOptions,
  StopDaemonResult,
} from './daemon'

export { applyImgxTransform, hasImgxParams, parseImgxParams, resolveImgx } from './imgx'
export {
  createZavdSocketScanner,
  DEFAULT_SCAN_CONTENT_TYPES,
  DEFAULT_SCAN_MAX_BYTES,
  extractMultipartBoundary,
  getScanMetrics,
  parseInstreamReply,
  parseMultipartParts,
  resetScanMetrics,
  resolveScan,
  scanRequestBody,
  shouldInspectContentType,
} from './scan'
export type {
  BodyScanner,
  MultipartPart,
  ResolvedScanOptions,
  ScanMetrics,
  ScanOptions,
  ScanRequestOutcome,
  ScanVerdict,
  ScanVerdictKind,
  StreamingScanSession,
} from './scan'
export type { ImgxTransform, ResolvedImgxOptions } from './imgx'

export { createProxyFetchHandler, createProxyWebSocketHandler, stripBasePath } from './proxy-handler'
export type { GetRoute, NoRouteOutcome, OnNoRoute, ProxyFetchHandler, ProxyRoute, ProxyServer } from './proxy-handler'

export {
  createUpstreamPool,
  markFailure,
  markSuccess,
  primaryUpstreamUrl,
  selectUpstream,
  startHealthChecks,
  stopHealthChecks,
} from './load-balancer'
export type { UpstreamPool, UpstreamState } from './load-balancer'

export { buildRedirectLocation, resolveRedirect } from './redirect'
export type { RedirectRouteConfig, ResolvedRedirect } from './redirect'
export { ACME_CHALLENGE_PREFIX, readAcmeChallenge, readAcmeChallengeAsync } from './acme-challenge'

export { isWildcardPattern, matchesWildcard, matchHost } from './host-match'

export { createOriginGuard } from './origin-guard'
export type { OriginGuard, OriginGuardOptions } from './origin-guard'

export { resolveTrustedProxies } from './trusted-proxies'
export type { ResolvedTrustedProxies, TrustedProxiesConfig } from './trusted-proxies'

export { enforceBasicAuth, enforceBasicAuthAsync, parseHtpasswd, resolveAuth } from './auth'
export type { ResolvedAuth } from './auth'

export {
  buildHostRoutes,
  matchHostList,
  matchHostRoute,
  normalizePathPrefix,
  pathPrefixMatches,
} from './host-routes'
export type { HostRoutes, PathRoute } from './host-routes'

export {
  cleanUrl,
  contentTypeFor,
  resolveStaticFile,
  resolveStaticRoute,
  safeRelativePath,
  serveStaticFile,
} from './static-files'
export type { ResolvedStaticRoute, StaticRequestContext, StaticResolution } from './static-files'

export { buildListenerTls, buildSniTlsConfig, capTlsContexts, deepWildcardAliases, DEFAULT_MAX_TLS_CONTEXTS, FALLBACK_TLS_COMMON_NAME, fallbackTlsContext, serverNameFromCertFilename, withLowMemoryTls } from './sni'
export type { DefaultTlsContext, SniTlsEntry } from './sni'

export {
  DEFAULT_LOCAL_CA_RENEW_BEFORE_DAYS,
  DEFAULT_LOCAL_CA_VALIDITY_DAYS,
  ensureLocalCa,
  installLocalCaTrust,
  leafRenewalReason,
  LOCAL_CA_COMMON_NAME,
  LOCAL_CA_LEAF_CERT_FILENAME,
  LOCAL_CA_LEAF_KEY_FILENAME,
  localCaPaths,
  parseSanNames,
  resolveLocalCaConfig,
} from './local-ca'
export type { EnsureLocalCaOptions, LocalCaMaterial, LocalCaPaths, ResolvedLocalCaConfig } from './local-ca'

export {
  DEFAULT_GATEWAY_CERTS_DIR,
  DEFAULT_GATEWAY_SITES_DIR,
  mergeGatewayFragments,
  readGatewayFragments,
  resolveGatewayOptions,
  startGateway,
} from './gateway'
export type { GatewayFragment, GatewayFragmentFile, GatewayOptions, GatewayRoute, MergeGatewayOptions } from './gateway'

export { isLikelyHostname, matchesAllowedSuffix, OnDemandCertManager } from './on-demand'
export type { CertIssuer, OnDemandCertManagerOptions } from './on-demand'

export {
  createSiteResolver,
  detectProjectPreset,
  expandHome,
  listDiscoverableSites,
  projectNameFromHost,
  readSiteManifest,
  siteIdForHost,
} from './site-resolver'
export type {
  ResolvedSite,
  ResolverProbes,
  SiteDetector,
  SiteManifest,
  SitePreset,
  SiteResolver,
  SiteResolverDeps,
} from './site-resolver'

export { SiteSupervisor } from './site-supervisor'
export type {
  SiteLauncher,
  SiteProcessHandle,
  SiteRequestStatus,
  SiteSnapshot,
  SiteSupervisorOptions,
} from './site-supervisor'

export { escapeHtml, renderFailedPage, renderStartingPage } from './site-splash'

export { deriveIdFromTarget, runViaDaemon } from './daemon-runner'
export type { DaemonRunnerOptions, DaemonRunnerProxy } from './daemon-runner'

export { cleanup } from './start'

export { startProxies, startProxy, startServer } from './start'
export type { GatewayHandle, GatewayReloadResult } from './gateway-reload'

export * from './types'

export * from './utils'

export default startProxiesFunc
