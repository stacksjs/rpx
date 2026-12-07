/**
 * Local development DNS for macOS.
 *
 * Uses domain-scoped `/etc/resolver/<base-domain>` files (never whole-TLD hijacks like
 * `/etc/resolver/com`) so real sites keep working when the rpx DNS server is down.
 */
import dgram from 'node:dgram'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as process from 'node:process'
import type { RegistryEntry } from './registry'
import { getDaemonRpxDir } from './daemon'
import {
  type DnsState,
  DNS_STATE_VERSION,
  devDomainsFromHosts,
  LEGACY_TLD_RESOLVER_LABELS,
  loadDnsState,
  resolverBasenamesForDomains,
  saveDnsState,
  clearDnsState,
} from './dns-state'
import { isPidAlive } from './registry'
import { debugLog } from './utils'

/** High port — does not require root. */
export const DNS_PORT = 15353

export const RPX_RESOLVER_MARKER = '# managed-by: rpx'

const MACOS_RESOLVER_DIR = '/etc/resolver'

export interface DevelopmentDnsOptions {
  domains: string[]
  rpxDir?: string
  verbose?: boolean
  /** Defaults to `process.pid` — stored so stale state can be reconciled after crashes. */
  ownerPid?: number
  /** Replace active DNS domain set rather than merging (used by registry sync). */
  replace?: boolean
}

let dnsServer: dgram.Socket | null = null
let configuredDomains: Set<string> = new Set()

// ---------------------------------------------------------------------------
// DNS UDP server
// ---------------------------------------------------------------------------

interface DnsHeader {
  id: number
  flags: number
  qdcount: number
  ancount: number
  nscount: number
  arcount: number
}

interface DnsQuestion {
  name: string
  type: number
  class: number
}

function parseHeader(buffer: Buffer): DnsHeader | null {
  if (buffer.length < 12)
    return null
  return {
    id: buffer.readUInt16BE(0),
    flags: buffer.readUInt16BE(2),
    qdcount: buffer.readUInt16BE(4),
    ancount: buffer.readUInt16BE(6),
    nscount: buffer.readUInt16BE(8),
    arcount: buffer.readUInt16BE(10),
  }
}

function parseName(buffer: Buffer, offset: number, depth = 0): { name: string, newOffset: number } | null {
  const labels: string[] = []
  let currentOffset = offset
  let totalLen = 0
  let guard = 0

  while (true) {
    if (currentOffset >= buffer.length || ++guard > 128)
      return null
    const length = buffer[currentOffset]!

    if (length === 0) {
      currentOffset++
      break
    }

    const typeBits = length & 0xC0
    if (typeBits === 0xC0) {
      if (currentOffset + 1 >= buffer.length || depth >= 10)
        return null
      const pointer = buffer.readUInt16BE(currentOffset) & 0x3FFF
      // Only allow backward pointers to prevent cyclic compression loops.
      if (pointer >= currentOffset)
        return null
      const jumped = parseName(buffer, pointer, depth + 1)
      if (!jumped)
        return null
      if (jumped.name) {
        totalLen += jumped.name.length + (labels.length > 0 ? 1 : 0)
        if (totalLen > 255)
          return null
        labels.push(jumped.name)
      }
      currentOffset += 2
      break
    }

    // RFC 1035: label lengths must have upper two bits 00 (<= 63 bytes).
    if (typeBits !== 0)
      return null

    currentOffset++
    if (currentOffset + length > buffer.length)
      return null
    totalLen += length + (labels.length > 0 ? 1 : 0)
    if (totalLen > 255)
      return null
    labels.push(buffer.subarray(currentOffset, currentOffset + length).toString('ascii'))
    currentOffset += length
  }

  return { name: labels.join('.'), newOffset: currentOffset }
}

function parseQuestion(buffer: Buffer, offset: number): { question: DnsQuestion, newOffset: number } | null {
  const parsedName = parseName(buffer, offset)
  if (!parsedName || parsedName.newOffset + 4 > buffer.length)
    return null
  const { name, newOffset } = parsedName
  const type = buffer.readUInt16BE(newOffset)
  const qclass = buffer.readUInt16BE(newOffset + 2)

  return {
    question: { name, type, class: qclass },
    newOffset: newOffset + 4,
  }
}

function encodeName(name: string): Buffer {
  const labels = name.split('.').filter(Boolean)
  const parts: Buffer[] = []

  for (const label of labels) {
    const raw = Buffer.from(label, 'ascii')
    if (raw.length > 63)
      throw new Error(`DNS label exceeds 63 bytes: ${label}`)
    parts.push(Buffer.from([raw.length]))
    parts.push(raw)
  }
  parts.push(Buffer.from([0]))

  return Buffer.concat(parts)
}

/** Authoritative answer flags: QR=1, AA=1, mirroring query's RD bit. */
function responseFlags(queryFlags: number, rcode: number): number {
  return 0x8400 | (queryFlags & 0x0100) | (rcode & 0x000F)
}

function buildEmptyResponse(queryId: number, queryFlags: number, question: DnsQuestion, rcode: number): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(queryId, 0)
  header.writeUInt16BE(responseFlags(queryFlags, rcode), 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(0, 6)
  header.writeUInt16BE(0, 8)
  header.writeUInt16BE(0, 10)

  const qtype = Buffer.alloc(4)
  qtype.writeUInt16BE(question.type, 0)
  qtype.writeUInt16BE(question.class, 2)
  return Buffer.concat([header, encodeName(question.name), qtype])
}

function buildResponse(queryId: number, queryFlags: number, question: DnsQuestion, ip: string): Buffer {
  if (question.type !== 1 && question.type !== 28) {
    // Domain exists but has no records of this type (e.g. HTTPS/65, TXT, MX):
    // RFC 1035/4074 require NOERROR + ANCOUNT=0 (NODATA), NOT NXDOMAIN.
    return buildEmptyResponse(queryId, queryFlags, question, 0)
  }

  const parts: Buffer[] = []
  const header = Buffer.alloc(12)
  header.writeUInt16BE(queryId, 0)
  header.writeUInt16BE(responseFlags(queryFlags, 0), 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(1, 6)
  header.writeUInt16BE(0, 8)
  header.writeUInt16BE(0, 10)
  parts.push(header)

  const encodedName = encodeName(question.name)
  parts.push(encodedName)
  const qtype = Buffer.alloc(4)
  qtype.writeUInt16BE(question.type, 0)
  qtype.writeUInt16BE(question.class, 2)
  parts.push(qtype)

  parts.push(encodedName)

  const answer = Buffer.alloc(10)
  answer.writeUInt16BE(question.type, 0)
  answer.writeUInt16BE(1, 2)
  // Short TTL (10s) so stopping a dev server clears promptly from OS caches.
  answer.writeUInt32BE(10, 4)

  if (question.type === 1) {
    answer.writeUInt16BE(4, 8)
    parts.push(answer)
    const ipParts = ip.split('.').map(p => Number.parseInt(p, 10))
    parts.push(Buffer.from(ipParts))
  }
  else {
    answer.writeUInt16BE(16, 8)
    parts.push(answer)
    parts.push(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]))
  }

  return Buffer.concat(parts)
}

/** Exported for unit tests: handle a raw DNS query packet against `domains`. */
export function buildDnsReplyForPacket(msg: Buffer, domains: Iterable<string>): Buffer | null {
  const header = parseHeader(msg)
  if (!header || (header.flags & 0x8000) !== 0 || header.qdcount < 1)
    return null
  const parsed = parseQuestion(msg, 12)
  if (!parsed)
    return null

  const { question } = parsed
  const domainLower = question.name.toLowerCase()
  let shouldHandle = false
  for (const configured of domains) {
    if (domainLower === configured || domainLower.endsWith(`.${configured}`)) {
      shouldHandle = true
      break
    }
  }

  if (shouldHandle)
    return buildResponse(header.id, header.flags, question, '127.0.0.1')
  return buildEmptyResponse(header.id, header.flags, question, 3)
}

export async function startDnsServer(domains: string[], verbose?: boolean, replace = false): Promise<boolean> {
  if (process.platform !== 'darwin')
    return false

  const devDomains = devDomainsFromHosts(domains)
  if (devDomains.length === 0)
    return false

  if (dnsServer) {
    if (replace) {
      configuredDomains = new Set(devDomains)
    }
    else {
      for (const d of devDomains)
        configuredDomains.add(d)
    }
    debugLog('dns', replace ? 'DNS server already running — replaced domains' : 'DNS server already running — merged domains', verbose)
    return true
  }

  configuredDomains = new Set(devDomains)

  return new Promise((resolve) => {
    const server = dgram.createSocket('udp4')
    dnsServer = server

    server.on('error', (err) => {
      debugLog('dns', `DNS server error: ${err.message}`, verbose)
      try { server.close() }
      catch {}
      if (dnsServer === server)
        dnsServer = null
      resolve(false)
    })

    server.on('message', (msg, rinfo) => {
      try {
        const response = buildDnsReplyForPacket(msg, configuredDomains)
        if (!response)
          return
        dnsServer?.send(response, rinfo.port, rinfo.address)
      }
      catch (err) {
        debugLog('dns', `Error processing DNS query: ${err}`, verbose)
      }
    })

    server.on('listening', () => {
      const address = server.address()
      debugLog('dns', `DNS server listening on ${address.address}:${address.port}`, verbose)
      resolve(true)
    })

    try {
      server.bind(DNS_PORT, '127.0.0.1')
    }
    catch (err) {
      debugLog('dns', `Failed to bind DNS server: ${err}`, verbose)
      try { server.close() }
      catch {}
      if (dnsServer === server)
        dnsServer = null
      resolve(false)
    }
  })
}

export function stopDnsServer(verbose?: boolean): void {
  if (dnsServer) {
    debugLog('dns', 'Stopping DNS server', verbose)
    dnsServer.close()
    dnsServer = null
    configuredDomains = new Set()
  }
}

export function isDnsServerRunning(): boolean {
  return dnsServer !== null
}

/** True when something is answering A queries for `host` on the rpx dev DNS port. */
export async function isRpxDevelopmentDnsAnswering(host: string, timeoutMs = 500): Promise<boolean> {
  const domain = host.trim().toLowerCase().replace(/\.$/, '')
  if (!domain)
    return false

  const queryId = Math.floor(Math.random() * 0xFFFF) || 1

  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4')
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      try { socket.close() }
      catch {}
      resolve(ok)
    }

    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()

    socket.on('message', (msg) => {
      const header = parseHeader(msg)
      finish(header !== null && header.id === queryId && (header.flags & 0x0F) === 0 && header.ancount > 0)
    })

    socket.on('error', () => finish(false))

    let query: Buffer
    try {
      query = buildQuery(domain, 1, queryId)
    }
    catch {
      finish(false)
      return
    }
    socket.send(query, DNS_PORT, '127.0.0.1', (err) => {
      if (err)
        finish(false)
    })
  })
}

function buildQuery(name: string, type: number, id = 1): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(id, 0)
  header.writeUInt16BE(0x0100, 2)
  header.writeUInt16BE(1, 4)
  const question = Buffer.concat([encodeName(name), Buffer.from([0, type, 0, 1])])
  return Buffer.concat([header, question])
}

// ---------------------------------------------------------------------------
// macOS resolver files
// ---------------------------------------------------------------------------

function resolverFileContent(): string {
  return `${RPX_RESOLVER_MARKER}\nnameserver 127.0.0.1\nport ${DNS_PORT}\n`
}

export function resolverFilePath(basename: string): string {
  return path.join(MACOS_RESOLVER_DIR, basename)
}

/** True when a resolver file points at the rpx local DNS port. */
export function contentLooksLikeRpxResolver(content: string): boolean {
  return content.includes('127.0.0.1') && content.includes(String(DNS_PORT))
}

async function readResolverFile(basename: string): Promise<string | null> {
  try {
    return await fsp.readFile(resolverFilePath(basename), 'utf8')
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw err
  }
}

async function flushDnsCache(verbose?: boolean): Promise<void> {
  if (process.platform !== 'darwin')
    return

  const { authorizeSystemAccess, execSudoFileSync } = await import('./utils')

  if (!authorizeSystemAccess({ interactive: false })) {
    debugLog('dns', 'Cannot flush DNS cache without elevated or cached sudo credentials', verbose)
    return
  }

  try {
    execSudoFileSync('dscacheutil', ['-flushcache'])
    try {
      execSudoFileSync('killall', ['-HUP', 'mDNSResponder'])
    }
    catch {
      // mDNSResponder may not be running in minimal environments
    }
    debugLog('dns', 'DNS cache flushed', verbose)
  }
  catch (err) {
    debugLog('dns', `Could not flush DNS cache: ${err}`, verbose)
  }
}

const SAFE_RESOLVER_BASENAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

/** Validate that a resolver basename is a safe RFC 1123 label/hostname directly under `/etc/resolver`. */
function assertSafeBasename(basename: string): void {
  if (
    !basename
    || basename.length > 253
    || !SAFE_RESOLVER_BASENAME_RE.test(basename)
    || path.dirname(resolverFilePath(basename)) !== MACOS_RESOLVER_DIR
  ) {
    throw new Error(`refusing unsafe resolver basename: ${JSON.stringify(basename)}`)
  }
}

async function writeResolverFile(basename: string, verbose?: boolean): Promise<void> {
  assertSafeBasename(basename)
  const targetPath = resolverFilePath(basename)
  const content = resolverFileContent()
  const { execSudoFileSync, isProcessElevated } = await import('./utils')
  if (isProcessElevated()) {
    await fsp.mkdir(MACOS_RESOLVER_DIR, { recursive: true })
    await fsp.writeFile(targetPath, content, { encoding: 'utf8', mode: 0o644 })
  }
  else {
    execSudoFileSync('mkdir', ['-p', MACOS_RESOLVER_DIR])
    execSudoFileSync('tee', [targetPath], content)
  }
  debugLog('dns', `Created ${targetPath}`, verbose)
}

async function removeResolverFile(basename: string, verbose?: boolean): Promise<void> {
  assertSafeBasename(basename)
  const targetPath = resolverFilePath(basename)
  const { execSudoFileSync, isProcessElevated } = await import('./utils')
  if (isProcessElevated()) {
    await fsp.rm(targetPath, { force: true })
  }
  else {
    execSudoFileSync('rm', ['-f', '--', targetPath])
  }
  debugLog('dns', `Removed ${targetPath}`, verbose)
}

/**
 * @deprecated Use {@link setupDevelopmentDns}. Domain-scoped resolver files only.
 */
export async function setupResolver(verbose?: boolean, domains?: string[]): Promise<boolean> {
  return setupDevelopmentDns({ domains: domains ?? [], verbose })
}

async function installResolvers(basenames: string[], verbose?: boolean): Promise<boolean> {
  if (process.platform !== 'darwin')
    return true

  const { authorizeSystemAccess } = await import('./utils')
  if (!authorizeSystemAccess({ interactive: false })) {
    debugLog('dns', 'No elevated or cached sudo credentials, cannot create resolver files', verbose)
    return false
  }

  try {
    for (const basename of basenames)
      await writeResolverFile(basename, verbose)
    await flushDnsCache(verbose)
    return true
  }
  catch (err) {
    debugLog('dns', `Failed to create resolver file: ${err}`, verbose)
    return false
  }
}

async function uninstallResolvers(basenames: string[], verbose?: boolean): Promise<void> {
  if (process.platform !== 'darwin')
    return

  const { authorizeSystemAccess } = await import('./utils')
  if (!authorizeSystemAccess({ interactive: false }))
    return

  try {
    for (const basename of basenames)
      await removeResolverFile(basename, verbose)
    await flushDnsCache(verbose)
  }
  catch (err) {
    debugLog('dns', `Failed to remove resolver files: ${err}`, verbose)
  }
}

/** Remove legacy whole-TLD resolver files (e.g. `/etc/resolver/com`). */
export async function removeLegacyTldResolvers(verbose?: boolean): Promise<string[]> {
  if (process.platform !== 'darwin')
    return []

  const removed: string[] = []
  for (const label of LEGACY_TLD_RESOLVER_LABELS) {
    const content = await readResolverFile(label)
    if (content && contentLooksLikeRpxResolver(content)) {
      await uninstallResolvers([label], verbose)
      removed.push(label)
    }
  }
  return removed
}

/**
 * Start the local DNS server and install domain-scoped macOS resolver files.
 */
export async function setupDevelopmentDns(opts: DevelopmentDnsOptions): Promise<boolean> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  const domains = devDomainsFromHosts(opts.domains)
  if (domains.length === 0)
    return false

  const basenames = resolverBasenamesForDomains(domains)
  let started = await startDnsServer(domains, opts.verbose, opts.replace)
  if (!started) {
    const probeHost = domains[0]
    if (probeHost && await isRpxDevelopmentDnsAnswering(probeHost))
      started = true
    else
      debugLog('dns', 'Dev DNS server not available on 127.0.0.1:15353', opts.verbose)
  }

  if (!started)
    return false

  const installed = await installResolvers(basenames, opts.verbose)
  if (!installed)
    return false

  const state: DnsState = {
    version: DNS_STATE_VERSION,
    resolvers: basenames,
    domains,
    ownerPid: opts.ownerPid ?? process.pid,
    updatedAt: new Date().toISOString(),
  }
  await saveDnsState(rpxDir, state)
  return true
}

/**
 * Sync resolver + DNS state to the current set of registry hosts (daemon mode).
 */
export async function syncDevelopmentDnsFromRegistry(
  entries: RegistryEntry[],
  opts: { rpxDir?: string, verbose?: boolean, ownerPid?: number } = {},
): Promise<void> {
  const domains = entries.map(e => e.to).filter(Boolean)
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  const wanted = resolverBasenamesForDomains(domains)
  const state = await loadDnsState(rpxDir)
  const previous = state?.resolvers ?? []
  const toRemove = previous.filter(b => !wanted.includes(b))

  if (toRemove.length > 0)
    await uninstallResolvers(toRemove, opts.verbose)

  if (wanted.length === 0) {
    stopDnsServer(opts.verbose)
    await clearDnsState(rpxDir)
    return
  }

  await setupDevelopmentDns({
    domains,
    rpxDir,
    verbose: opts.verbose,
    ownerPid: opts.ownerPid ?? process.pid,
    replace: true,
  })
}

/**
 * Stop DNS and remove all resolver files recorded in state (plus legacy TLD files).
 */
export async function tearDownDevelopmentDns(opts: { rpxDir?: string, verbose?: boolean } = {}): Promise<void> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  stopDnsServer(opts.verbose)

  const state = await loadDnsState(rpxDir)
  const fromState = state?.resolvers ?? []
  await uninstallResolvers(fromState, opts.verbose)
  await removeLegacyTldResolvers(opts.verbose)
  await clearDnsState(rpxDir)
}

/**
 * @deprecated Use {@link tearDownDevelopmentDns}.
 */
export async function removeResolver(verbose?: boolean): Promise<void> {
  await tearDownDevelopmentDns({ verbose })
}

/**
 * Remove stale DNS overrides left after a crashed dev session or legacy TLD hijacks.
 * Safe to call before starting the daemon or `./buddy dev`.
 */
export async function reconcileStaleDevelopmentDns(opts: { rpxDir?: string, verbose?: boolean } = {}): Promise<void> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  const state = await loadDnsState(rpxDir)
  const ownerAlive = state?.ownerPid != null && isPidAlive(state.ownerPid)

  if (state && !ownerAlive) {
    debugLog('dns', `reconcile: owner pid ${state.ownerPid} is gone — tearing down DNS`, opts.verbose)
    await tearDownDevelopmentDns(opts)
    return
  }

  const legacyRemoved = await removeLegacyTldResolvers(opts.verbose)
  if (legacyRemoved.length > 0)
    debugLog('dns', `reconcile: removed legacy TLD resolvers: ${legacyRemoved.join(', ')}`, opts.verbose)

  await flushDnsCache(opts.verbose)
}
